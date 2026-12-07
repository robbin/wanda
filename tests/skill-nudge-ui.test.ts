import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mockTelegram } from "./telegram-helpers.js";
import { until } from "./helpers.js";
import { t as text } from "../src/i18n.js";

type H = ReturnType<typeof mockTelegram>;
const prompts = (h: H) => h.sent.filter(f => f.method === "session/prompt");
const sends = (h: H) => h.calls.filter(c => c.method === "sendMessage");
function nudge(h: H, skillName?: string, chatKey = "1") {
  h.manager["emit"]({ kind: "skill-nudge", chatKey, sessionId: h.manager.snapshot(chatKey).state.activeSessionId!,
    reason: skillName ? "skill_friction" : "complex_workflow", skillName, completedTools: 12, failedTools: skillName ? 1 : 0 });
}
function buttons(payload: Record<string, unknown>): string[] {
  return (payload.reply_markup as { inline_keyboard?: Array<Array<{ callback_data?: string }>> })?.inline_keyboard?.flatMap(row => row.map(b => b.callback_data ?? "")) ?? [];
}
async function card(h: H, skill?: string, chatKey = "1") {
  const before = sends(h).filter(c => buttons(c.payload).some(b => b.startsWith("sn:"))).length;
  nudge(h, skill, chatKey);
  await until(() => sends(h).filter(c => buttons(c.payload).some(b => b.startsWith("sn:"))).length > before && h.ui.outputQueueStats().pending === 0);
  const message = sends(h).filter(c => buttons(c.payload).some(b => b.startsWith("sn:"))).at(-1)!;
  return { id: h.lastId(), data: buttons(message.payload), payload: message.payload };
}
const cleared = (h: H, id: number) => h.calls.some(c => c.method === "editMessageReplyMarkup" && c.payload.message_id === id && buttons(c.payload).length === 0);
const acks = (h: H) => h.calls.filter(c => c.method === "answerCallbackQuery").map(c => c.payload.text);

for (const locale of ["en", "zh"] as const) {
  test("nudge draft/revise is one-shot and leaves skill approval separate: " + locale, async t => {
    const h = mockTelegram(t, {}, "normal", { languageCode: locale }); await h.manager.newSession("1");
    h.manager.setLocale("1", locale);
    const c = await card(h, "demo"), state = readFileSync(h.stateFile);
    assert.equal(c.payload.text, text(locale, "skillNudgeFriction", { name: "demo", completed: 12, failed: 1 }));
    await Promise.all([h.callback(c.data[0]!, c.id), h.callback(c.data[0]!, c.id)]);
    await until(() => !h.manager.snapshot("1").turn);
    assert.equal(prompts(h).length, 1); assert.ok(cleared(h, c.id));
    const prompt = JSON.stringify(prompts(h)[0]!.params);
    assert.match(prompt, /demo/); assert.match(prompt, /wanda skills propose/); assert.match(prompt, /files/);
    assert.deepEqual(readFileSync(h.stateFile), state); // No locale write on callbacks.
    await h.callback(c.data[1]!, c.id); assert.equal(prompts(h).length, 1);
  });
  test("nudge dismiss is local, consumes draft sibling and does not write state: " + locale, async t => {
    const h = mockTelegram(t, {}, "normal", { languageCode: locale }); await h.manager.newSession("1");
    const c = await card(h), before = h.sent.length, state = readFileSync(h.stateFile);
    await h.callback(c.data[1]!, c.id); await h.callback(c.data[0]!, c.id);
    assert.ok(acks(h).includes(text(locale, "skillNudgeDismissed"))); assert.equal(h.sent.length, before);
    assert.deepEqual(readFileSync(h.stateFile), state); assert.ok(cleared(h, c.id));
  });
  test("busy nudge refusal never steers/cancels task: " + locale, async t => {
    const h = mockTelegram(t, {}, "normal", { languageCode: locale }); await h.manager.newSession("1");
    const c = await card(h); await h.manager.prompt("1", "silent-hold"); const turn = h.manager.snapshot("1").turn;
    await h.callback(c.data[0]!, c.id);
    assert.ok(acks(h).includes(text(locale, "skillDraftBusy"))); assert.equal(prompts(h).length, 1);
    assert.equal(h.manager.snapshot("1").turn, turn); assert.equal(turn!.canceling, false); assert.ok(cleared(h, c.id));
  });
}

test("nudge binds both chat/topic and message before consumption", async t => {
  const h = mockTelegram(t, {}, "normal", { hasTopicsEnabled: true }); await h.manager.newSession("1:10");
  const c = await card(h, undefined, "1:10");
  await h.callback(c.data[0]!, c.id, 1, undefined, 20); await h.callback(c.data[0]!, c.id + 1, 1, undefined, 10);
  assert.equal(prompts(h).length, 0); assert.equal(cleared(h, c.id), false);
  await h.callback(c.data[0]!, c.id, 1, undefined, 10); assert.equal(prompts(h).length, 1);
});

test("nudge session replacement and TTL refuse and remove buttons", async t => {
  const h = mockTelegram(t, {}, "normal"); await h.manager.newSession("1");
  const old = await card(h); await h.manager.newSession("1"); await h.callback(old.data[0]!, old.id);
  assert.equal(prompts(h).length, 0); assert.ok(cleared(h, old.id));
  const expired = await card(h), now = Date.now;
  t.mock.method(Date, "now", () => now() + 30 * 60 * 1000 + 10);
  await h.callback(expired.data[0]!, expired.id); assert.equal(prompts(h).length, 0); assert.ok(cleared(h, expired.id));
});

test("nudge flushes queued input then rejects busy without steering", async t => {
  const h = mockTelegram(t, {}, "normal", { messageBatchMs: 60_000 }); await h.manager.newSession("1");
  const c = await card(h); await h.message("silent-hold"); await h.callback(c.data[0]!, c.id);
  assert.equal(prompts(h).length, 1); assert.equal(h.manager.snapshot("1").turn!.steerCount, 0);
  assert.ok(sends(h).some(c => c.payload.text === text("zh", "skillDraftBusy")));
});

test("nudge revalidates after awaited callback ack before starting ACP", async t => {
  let release!: () => void, entered = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const h = mockTelegram(t, {}, "normal", { api: async method => { if (method === "answerCallbackQuery" && !entered) { entered = true; await gate; } } });
  await h.manager.newSession("1"); const c = await card(h), click = h.callback(c.data[0]!, c.id);
  await until(() => entered); await h.manager.newSession("1"); release(); await click;
  assert.equal(prompts(h).length, 0);
});

for (const invalidation of ["switch", "delete"] as const) test("nudge invalidated during send clears markup: " + invalidation, async t => {
  let release!: () => void, entered = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const h = mockTelegram(t, {}, "normal", { api: async (method, payload) => {
    if (method === "sendMessage" && buttons(payload).some(b => b.startsWith("sn:"))) { entered = true; await gate; }
  } });
  await h.manager.newSession("1"); nudge(h); await until(() => entered);
  if (invalidation === "switch") await h.manager.newSession("1"); else await h.manager.deleteChat("1");
  release(); await until(() => h.calls.some(c => c.method === "editMessageReplyMarkup"));
  const c = sends(h).find(c => buttons(c.payload).some(b => b.startsWith("sn:")))!;
  await h.callback(buttons(c.payload)[0]!, h.lastId()); assert.equal(prompts(h).length, 0);
});

test("nudge waits for complete final reply and rechecks session before send", async t => {
  let release!: () => void, entered = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const h = mockTelegram(t, {}, "normal", { api: async (method, payload) => {
    if ((method === "sendMessage" || method === "editMessageText") && String(payload.text).includes("FINAL_SENTINEL")) { entered = true; await gate; }
  } });
  await h.manager.newSession("1");
  const r = h.manager["runtimes"].get("1")!, turn = r.tracker.register(r.state.activeSessionId!, "final");
  turn.currentSegmentText = "FINAL_SENTINEL"; turn.completedTools = 12; r.tracker.settle("final");
  await until(() => entered);
  assert.equal(sends(h).filter(c => buttons(c.payload).some(b => b.startsWith("sn:"))).length, 0);
  await h.manager.newSession("1"); release();
  await until(() => h.ui.outputQueueStats().pending === 0); await h.ui.dispose();
  assert.equal(sends(h).filter(c => buttons(c.payload).some(b => b.startsWith("sn:"))).length, 0);
});

test("nudge action cap is 64 and chat-deleted clears valid actions", async t => {
  const h = mockTelegram(t, {}, "normal"); await h.manager.newSession("1");
  const first = await card(h); let last = first;
  for (let i = 0; i < 64; i++) last = await card(h);
  await h.callback(first.data[0]!, first.id); assert.equal(prompts(h).length, 0);
  await h.callback(last.data[1]!, last.id); assert.ok(acks(h).includes(text("zh", "skillNudgeDismissed")));
  const live = await card(h); await h.manager.deleteChat("1"); await h.callback(live.data[0]!, live.id);
  assert.equal(prompts(h).length, 0);
});
