import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Bot } from "grammy";
import type { Update } from "grammy/types";
import { createTelegramBot } from "../src/telegram/bot.js";
import { registerSecret } from "../src/logger.js";
import { busySetup } from "./busy-helpers.js";
import { until } from "./helpers.js";
function uiSetup(t: TestContext, kind: "agy" | "pi") {
  const h = busySetup(t, kind), calls: Array<{ method: string; payload: Record<string, unknown> }> = [];
  const ui = createTelegramBot({ token: "42:offline-test-only", allowedIds: new Set([1]), locale: "en" }, h.manager,
    () => ({ version: "fixture", connected: true }));
  ui.bot.botInfo = { id: 42, is_bot: true, username: "fixture_bot", first_name: "fixture" } as Bot["botInfo"];
  let id = 100;
  ui.bot.api.config.use(async (_prev, method, payload) => {
    const p = payload as unknown as Record<string, unknown>; calls.push({ method, payload: structuredClone(p) });
    return { ok: true, result: { message_id: ++id, date: 0, chat: { id: 1, type: "private" }, text: p.text } } as Awaited<ReturnType<typeof _prev>>;
  });
  t.after(() => ui.dispose());
  const message = (text: string, thread = 7, user = 1) => ui.bot.handleUpdate({ update_id: ++id, message: {
    message_id: id, date: 0, chat: { id: user, type: "private" }, from: { id: user, is_bot: false, first_name: "test", language_code: "en" },
    text, message_thread_id: thread, is_topic_message: true, entities: [{ type: "bot_command", offset: 0, length: text.split(/\s/)[0]!.length }],
  } } as Update);
  const callback = (data: string, thread = 7) => ui.bot.handleUpdate({ update_id: ++id, callback_query: { id: String(id), chat_instance: "test", data,
    from: { id: 1, is_bot: false, first_name: "test" }, message: { message_id: 1, date: 0, chat: { id: 1, type: "private" }, text: "card", message_thread_id: thread, is_topic_message: true } } } as Update);
  return { ...h, ui, calls, message, callback };
}
for (const kind of ["agy", "pi"] as const) {
  test(`${kind}: bg confirms with cancel card, redacts and sends artifact from captured cwd to original topic`, async t => {
    const h = uiSetup(t, kind); registerSecret("BUSY_UI_SYNTHETIC_SECRET");
    writeFileSync(resolve(h.cwd, "artifact.txt"), "artifact");
    await h.message("/bg make artifact"); await until(() => h.prompts.length === 1);
    assert.ok(h.calls.some(c => String(c.payload.text).includes("Started:")));
    assert.match(JSON.stringify(h.calls), /bg:c:[a-f0-9]{4}/);
    const other = resolve(h.root, "other"); mkdirSync(other); await h.manager.setCwd("1:7", other);
    h.update(h.prompts[0]!.id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done BUSY_UI_SYNTHETIC_SECRET\n[[send-file: artifact.txt]]" } });
    h.prompts[0]!.resolve({ stopReason: "end_turn" });
    await until(() => h.calls.some(c => c.method === "sendDocument"));
    assert.ok(h.calls.filter(c => c.method === "sendMessage" || c.method === "sendDocument").every(c => c.payload.message_thread_id === 7));
    assert.ok(!JSON.stringify(h.calls).includes("BUSY_UI_SYNTHETIC_SECRET"));
    assert.ok(!h.calls.some(c => String(c.payload.text).includes("[[send-file:")));
    assert.equal(h.manager.snapshot("1:7").state.activeSessionId, undefined);
  });
  test(`${kind}: btw is tagged, authorization protected; queue callbacks are topic scoped`, async t => {
    const h = uiSetup(t, kind);
    await h.message("/bg unauthorized", 7, 2); assert.equal(h.sessions.length, 0);
    const asking = h.message("/btw quick question"); await until(() => h.prompts.length === 1);
    h.update(h.prompts[0]!.id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "answer" } });
    h.prompts[0]!.resolve({ stopReason: "end_turn" }); await asking;
    assert.ok(h.calls.some(c => String(c.payload.text).includes("[Quick Ask]")));
    await h.manager.prompt("1:7", "main");
    await h.message("/queue followup"); const item = h.manager.listQueue("1:7").items[0]!;
    assert.ok(h.calls.some(c => String(c.payload.text).includes("Queued #1")));
    await h.callback("qu:d:" + item.id, 8); assert.equal(h.manager.listQueue("1:7").items.length, 1);
    await h.callback("qu:d:" + item.id); assert.equal(h.manager.listQueue("1:7").items.length, 0);
  });
  test(`${kind}: bg approval cards carry job label and inline cancellation only cancels that job`, async t => {
    const h = uiSetup(t, kind); await h.manager.prompt("1:7", "main"); await h.message("/bg job");
    await until(() => h.prompts.length === 2);
    const task = h.manager.listBackgroundTasks("1:7")[0]!;
    h.permission({ sessionId: h.prompts[1]!.id, rpcId: 99, toolCall: { title: "bash", kind: "execute", rawInput: {} }, options: [{ optionId: "yes", kind: "allow_once", name: "Allow" }] });
    await until(() => h.calls.some(c => String(c.payload.text).includes(`[Background Task #${task.id}]\nbash`)));
    await h.callback("bg:c:" + task.id);
    await until(() => h.manager.listBackgroundTasks("1:7").length === 0);
    assert.ok(h.calls.some(c => c.method === "editMessageText" && String(c.payload.text).includes(`[Background Task #${task.id}]\nbash`)));
    assert.ok(h.manager.snapshot("1:7").turn); assert.deepEqual(h.cancelled, [h.prompts[1]!.id]);
  });
  test(`${kind}: /compact --skip-flush with instructions skips flush and forwards instructions`, async t => {
    const h = uiSetup(t, kind);
    await h.manager.resumeSession("1:7", { sessionId: "existing", cwd: h.cwd });
    await h.message("/compact --skip-flush keep API decisions");
    assert.ok(!h.prompts.some(p => p.text.includes("Memory Flush")));
    if (kind === "pi") assert.deepEqual(h.compacts, ["keep API decisions"]);
    else assert.equal(h.prompts[0]!.text, "/compact keep API decisions");
  });
}
test("pi: skipped /compact shows friendly status without pausing queue, and Pi errors never reference agy", async t => {
  const h = uiSetup(t, "pi");
  await h.manager.resumeSession("1:7", { sessionId: "existing", cwd: h.cwd });
  let skipped: "nothing_to_compact" | "already_compacted" = "nothing_to_compact";
  h.client.compact = async () => ({ skippedReason: skipped });
  await h.message("/compact --skip-flush");
  assert.ok(h.calls.some(c => String(c.payload.text).includes("Nothing to compact")));
  assert.equal(h.manager.listQueue("1:7").paused, false);
  skipped = "already_compacted";
  await h.message("/compact --skip-flush");
  assert.ok(h.calls.some(c => String(c.payload.text).includes("just compacted")));
  h.client.compact = async () => { throw new Error("unexpected"); };
  await h.message("/compact --skip-flush");
  const errorText = String(h.calls.at(-1)?.payload.text ?? "");
  assert.match(errorText, /Pi configuration/);
  assert.doesNotMatch(errorText, /agy/i);
  for (const reason of ["authentication_required", "pipe_closed"]) {
    const before = h.calls.length;
    h.disconnect(undefined, reason);
    await until(() => h.calls.length > before);
    const noticeText = String(h.calls.at(-1)?.payload.text ?? "");
    assert.match(noticeText, /Pi/);
    assert.doesNotMatch(noticeText, /agy/i);
  }
});
