import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mockTelegram } from "./telegram-helpers.js";
import { idleClock } from "./hibernation-helpers.js";
import { until } from "./helpers.js";
import { t as text } from "../src/i18n.js";

type H = ReturnType<typeof mockTelegram>;
const prompts = (h: H) => h.sent.filter(f => f.method === "session/prompt");
const buttons = (payload: Record<string, unknown>) =>
  (payload.reply_markup as { inline_keyboard?: Array<Array<{ callback_data?: string }>> })?.inline_keyboard?.flatMap(row => row.map(b => b.callback_data ?? "")) ?? [];
const lastText = (h: H) => String(h.calls.findLast(c => c.method === "sendMessage")?.payload.text ?? "");
async function card(h: H, type: "skill" | "memory") {
  const sessionId = h.manager.snapshot("1").state.activeSessionId!;
  if (type === "skill") h.manager["emit"]({ kind: "skill-nudge", chatKey: "1", sessionId, reason: "complex_workflow", completedTools: 12, failedTools: 0 });
  else h.manager["emit"]({ kind: "context-warning", chatKey: "1", sessionId, tier: 1, usage: { used: 8000, size: 10000, percent: 80 } });
  const prefix = type === "skill" ? "sn:d:" : "mem:";
  await until(() => h.calls.some(c => c.method === "sendMessage" && buttons(c.payload).some(b => b.startsWith(prefix))) && h.ui.outputQueueStats().pending === 0);
  const payload = h.calls.findLast(c => c.method === "sendMessage" && buttons(c.payload).some(b => b.startsWith(prefix)))!.payload;
  return { data: buttons(payload).find(b => b.startsWith(prefix))!, id: h.lastId() };
}

for (const locale of ["en", "zh"] as const) for (const action of ["command", "skill", "memory"] as const) for (const fail of [false, true])
  test(`hibernated ${action} ${locale}: ${fail ? "explicit wake error, no false success" : "resumes the saved session"}`, async t => {
    const h = mockTelegram(t, {}, "normal", { languageCode: locale }); const idle = idleClock(h.manager);
    await h.message("/new"); const id = h.manager.snapshot("1").state.activeSessionId!;
    const c = action === "command" ? undefined : await card(h, action);
    const disk = readFileSync(h.stateFile); await idle();
    assert.equal(h.manager.snapshot("1").sessionStatus, "hibernated"); assert.deepEqual(readFileSync(h.stateFile), disk);
    if (fail) t.mock.method(h.client, "resumeSession", async () => { throw new Error("PRIVATE_WAKE_FAILURE"); });
    if (c) await h.callback(c.data, c.id); else await h.message("/skills draft workflow");
    if (fail) {
      assert.equal(prompts(h).length, 0); assert.equal(h.manager.snapshot("1").sessionStatus, "hibernated");
      assert.equal(lastText(h), text(locale, action === "memory" ? "memoryFailed" : "genericError"));
      assert.doesNotMatch(JSON.stringify(h.calls), /PRIVATE_WAKE_FAILURE/);
      if (action === "memory") {
        const edits = h.calls.filter(call => call.method === "editMessageText" && call.payload.message_id === c!.id);
        assert.ok(String(edits.at(-1)!.payload.text).includes(text(locale, "memoryFailed")));
        assert.equal(edits.some(call => String(call.payload.text).includes(text(locale, "memoryTriggered"))), false);
      }
    } else {
      assert.equal(prompts(h).length, 1);
      assert.equal((prompts(h)[0]!.params as { sessionId: string }).sessionId, id);
      assert.equal(h.sent.filter(f => f.method === "session/resume").length, 1);
      await until(() => !h.manager.snapshot("1").turn);
    }
    assert.equal(h.sent.filter(f => f.method === "session/new").length, 1);
    assert.equal(h.manager.snapshot("1").state.activeSessionId, id);
    if (c) { await h.callback(c.data, c.id); assert.equal(prompts(h).length, fail ? 0 : 1); }
  });
for (const action of ["command", "skill", "memory"] as const) for (const owner of ["backend", "provider"] as const)
  test(`hibernated ${action} refuses stale ${owner} ownership`, async t => {
    const h = mockTelegram(t, {}, "normal"), idle = idleClock(h.manager);
    await h.message("/new"); const c = action === "command" ? undefined : await card(h, action);
    await idle();
    const r = h.manager["runtimes"].get("1")!;
    if (owner === "backend") r.state.activeSessionBackend = "pi";
    else r.state.activeSessionProvider = "gemini_api";
    if (c) await h.callback(c.data, c.id); else await h.message("/skills draft");
    assert.equal(prompts(h).length, 0); assert.equal(h.sent.filter(f => f.method === "session/resume").length, 0);
  });
for (const locale of ["en", "zh"] as const) for (const stale of ["backend", "provider", "missing-id"] as const)
  test(`/status ${locale} hides the cwd of a ${stale} binding`, async t => {
    const h = mockTelegram(t, {}, "normal", { languageCode: locale });
    h.store.set("1", { defaultCwd: h.cwd, activeSessionCwd: h.other,
      ...(stale === "missing-id" ? {} : { activeSessionId: "stale-session" }),
      activeSessionBackend: stale === "backend" ? "pi" : "agy",
      activeSessionProvider: stale === "provider" ? "gemini_api" : "subscription", updatedAt: "2026-01-01" });
    await h.message("/status");
    assert.equal(h.manager.snapshot("1").sessionStatus, "none");
    assert.ok(lastText(h).includes((locale === "zh" ? "cwd：" : "cwd: ") + text(locale, "notCreated")));
    assert.ok(!lastText(h).includes(h.other)); assert.ok(!lastText(h).includes("stale-session"));
    assert.equal(h.launches(), 0);
  });
for (const locale of ["en", "zh"] as const) test(`agy /status ${locale}: none, running, hibernated and restart are read-only`, async t => {
  const h = mockTelegram(t, {}, "normal", { languageCode: locale }); const idle = idleClock(h.manager);
  await h.message("/status"); assert.ok(lastText(h).includes(text(locale, "notLoaded"))); assert.equal(h.launches(), 0);
  await h.manager.newSession("1", h.other); await idle(1);
  await h.message("/status");
  const id = h.manager.snapshot("1").state.activeSessionId!.slice(0, 8);
  const sessionLabel = (status: string) => locale === "zh" ? `${id}（${status}）` : `${id} (${status})`;
  assert.ok(lastText(h).includes(sessionLabel(text(locale, "sessionRunning"))));
  assert.equal(h.manager["runtimes"].get("1")!.idleMs, 1000);
  await idle(2); const before = h.sent.length;
  await h.message("/status");
  assert.ok(lastText(h).includes(sessionLabel(text(locale, "sessionHibernated")))); assert.ok(lastText(h).includes(text(locale, "hibernatedOptions")));
  assert.ok(!lastText(h).includes(text(locale, "notLoaded"))); assert.equal(h.sent.length, before);
  assert.equal(h.manager.outboundBaseCwd("1"), h.other);
  h.manager["runtimes"].delete("1"); await h.message("/status");
  assert.ok(lastText(h).includes(text(locale, "sessionHibernated"))); assert.equal(h.sent.length, before);
});
