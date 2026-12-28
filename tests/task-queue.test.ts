import test from "node:test";
import assert from "node:assert/strict";
import { busySetup } from "./busy-helpers.js";
import { until } from "./fixture-helpers.js";
import { UiErrorCode } from "../src/i18n.js";
import { existsSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { idleClock } from "./hibernation-helpers.js";
import { ToolLoopGuard } from "../src/bridge/session/tool-loop-guard.js";
import { loadConfig } from "../src/config.js";
for (const kind of ["agy", "pi"] as const) {
  test(`${kind}: immediately completed queued turns continue draining; listener cancellation cannot dispatch stale work`, async t => {
    const h = busySetup(t, kind); await h.manager.prompt("1", "first");
    for (let i = 0; i < 3; i++) await h.manager.enqueueTask("1", `queued ${i}`);
    const original = h.client.prompt.bind(h.client);
    t.mock.method(h.client, "prompt", (...args: Parameters<typeof h.client.prompt>) => {
      const request = original(...args); h.prompts.at(-1)!.resolve({ stopReason: "end_turn" }); return request;
    });
    h.prompts[0]!.resolve({ stopReason: "end_turn" }); await until(() => h.prompts.length === 4);
    await until(() => !h.manager.snapshot("1").turn);
    assert.equal(h.manager.listQueue("1").items.length, 0);
  });
  test(`${kind}: queue-dispatched reentrancy cannot override a synchronous cancel`, async t => {
    const h = busySetup(t, kind); await h.manager.prompt("1", "first"); await h.manager.enqueueTask("1", "next");
    let cancellation: Promise<boolean> | undefined;
    h.manager.onEvent(e => { if (e.kind === "queue-dispatched") cancellation = h.manager.cancel("1"); });
    h.prompts[0]!.resolve({ stopReason: "end_turn" }); await until(() => !!cancellation); await cancellation;
    assert.equal(h.prompts.length, 1); assert.equal(h.manager.listQueue("1").paused, true);
    assert.equal(h.manager.listQueue("1").items.length, 1);
  });
  test(`${kind}: idle queue starts normally, busy queue is bounded FIFO and never steers`, async t => {
    const h = busySetup(t, kind);
    assert.equal((await h.manager.enqueueTask("1", "first"))?.position, 0);
    const revision = h.manager["runtimes"].get("1")!.inputRevision;
    for (let i = 0; i < 10; i++) assert.equal((await h.manager.enqueueTask("1", `next ${i}`))?.position, i + 1);
    assert.equal(h.manager["runtimes"].get("1")!.inputRevision, revision);
    await assert.rejects(h.manager.enqueueTask("1", "overflow"), { code: UiErrorCode.QueueFull });
    assert.equal(h.prompts.length, 1); assert.equal(h.steers.length, 0);
    h.prompts[0]!.resolve({ stopReason: "end_turn" }); await until(() => h.prompts.length === 2);
    assert.equal(h.prompts[1]!.text, "next 0"); assert.equal(h.manager.listQueue("1").items.length, 9);
  });
  for (const cause of ["cancel", "error", "disconnect", "loop"] as const) test(`${kind}: ${cause} pauses, explicit resume drains exactly once`, async t => {
    const h = busySetup(t, kind); await h.manager.prompt("1", "task"); await h.manager.enqueueTask("1", "followup");
    if (cause === "cancel") await h.manager.cancel("1");
    else if (cause === "error") h.prompts[0]!.reject(new Error("failure"));
    else if (cause === "disconnect") h.disconnect(h.prompts[0]!.id);
    else for (let i = 0; i < 5; i++) h.update(h.prompts[0]!.id, { sessionUpdate: "tool_call", toolCallId: String(i), name: "read", rawInput: {} });
    await until(() => !h.manager.snapshot("1").turn);
    assert.equal(h.manager.listQueue("1").paused, true); assert.equal(h.manager.listQueue("1").items.length, 1);
    const before = h.prompts.length;
    h.manager.resumeQueue("1"); h.manager.resumeQueue("1"); await until(() => h.prompts.length > before);
    assert.equal(h.prompts.length, before + 1); assert.equal(h.manager.listQueue("1").items.length, 0);
  });
  test(`${kind}: list never wakes, stable deletes scoped to chat, new/resume clear queue`, async t => {
    const h = busySetup(t, kind); assert.deepEqual(h.manager.listQueue("none"), { items: [], paused: false });
    assert.equal(h.sessions.length, 0);
    await h.manager.prompt("1", "task"); const queued = await h.manager.enqueueTask("1", "next");
    assert.equal(h.manager.removeQueuedTask("2", queued!.item!.id), false);
    assert.equal(h.manager.removeQueuedTask("1", queued!.item!.id), true);
    await h.manager.enqueueTask("1", "next"); await h.manager.cancel("1");
    assert.equal(h.manager.listQueue("1").paused, true);
    assert.equal(h.manager.removeQueuedTask("1", 1), true);
    assert.deepEqual(h.manager.listQueue("1"), { items: [], paused: false });
    assert.equal((await h.manager.enqueueTask("1", "immediate after delete"))?.position, 0);
    await h.manager.cancel("1");
    await h.manager.newSession("1"); assert.equal(h.manager.listQueue("1").items.length, 0);
    await h.manager.prompt("1", "task"); await h.manager.enqueueTask("1", "next"); await h.manager.cancel("1");
    await h.manager.resumeSession("1", { sessionId: "older", cwd: h.cwd }); assert.equal(h.manager.listQueue("1").items.length, 0);
  });
}

for (const kind of ["agy", "pi"] as const) {
  test(`${kind}: pending flush blocks hibernation and queue waits for actual compaction`, async t => {
    const h = busySetup(t, kind), idle = idleClock(h.manager);
    await h.manager.resumeSession("1", { sessionId: "existing", cwd: h.cwd });
    const done = h.manager.compact("1"); await until(() => h.prompts.length === 1);
    await h.manager.enqueueTask("1", "after compact"); await idle(4);
    assert.equal(h.manager.snapshot("1").loaded, true); assert.equal(h.prompts.length, 1);
    writeFileSync(resolve(h.cwd, "MEMORY.md"), "Remember this flushed fact");
    h.prompts[0]!.resolve({ stopReason: "end_turn" }); await done;
    if (kind === "agy") { assert.equal(h.prompts[1]!.text, "/compact"); h.prompts[1]!.resolve({ stopReason: "end_turn" }); }
    await until(() => h.prompts.at(-1)!.text.endsWith("after compact"));
    assert.match(h.prompts.at(-1)!.text, /Telegram Bridge Session Instructions[\s\S]+Remember this flushed fact/);
    assert.equal(h.manager.snapshot("1").state.sessionInstructionsPending, undefined);
    await h.manager.enqueueTask("1", "ordinary");
    h.prompts.at(-1)!.resolve({ stopReason: "end_turn" });
    await until(() => h.prompts.at(-1)!.text === "ordinary");
  });
  test(`${kind}: tool loop during flush aborts entire compaction`, async t => {
    const h = busySetup(t, kind); await h.manager.resumeSession("1", { sessionId: "existing", cwd: h.cwd });
    const done = h.manager.compact("1"); await until(() => h.prompts.length === 1);
    for (let i = 0; i < 5; i++) h.update("existing", { sessionUpdate: "tool_call", toolCallId: String(i), name: "memory_write", rawInput: { changes: [] } });
    await done; assert.equal(h.compacts.length, 0); assert.ok(!h.prompts.some(p => p.text.startsWith("/compact")));
  });
  test(`${kind}: compact flush awaits outside lock and then compacts, without archive`, async t => {
    const h = busySetup(t, kind);
    await h.manager.resumeSession("1", { sessionId: "existing", cwd: h.cwd });
    const done = h.manager.compact("1", "keep facts");
    await until(() => h.prompts.length);
    assert.match(h.prompts[0]!.text, /Memory Flush/);
    h.prompts[0]!.resolve({ stopReason: "end_turn" }); await done;
    if (kind === "pi") assert.deepEqual(h.compacts, ["keep facts"]);
    else assert.equal(h.prompts[1]!.text, "/compact keep facts");
    assert.equal(existsSync(resolve(h.cwd, "history")), false);
  });
  for (const stop of ["cancel", "error", "delete", "input"] as const) test(`${kind}: ${stop} fences flush continuation`, async t => {
    const h = busySetup(t, kind);
    await h.manager.resumeSession("1", { sessionId: "existing", cwd: h.cwd });
    const done = h.manager.compact("1"); await until(() => h.prompts.length);
    if (stop === "cancel") await h.manager.cancel("1");
    else if (stop === "delete") await h.manager.deleteChat("1", true);
    else if (stop === "error") h.prompts[0]!.reject(new Error("failure"));
    else { h.manager.userInput("1"); h.prompts[0]!.resolve({ stopReason: "end_turn" }); }
    await done; assert.equal(h.compacts.length, 0); assert.equal(h.prompts.length, 1);
  });
  test(`${kind}: busy rejected; fresh sessions and explicit skip bypass flush`, async t => {
    const h = busySetup(t, kind); await h.manager.prompt("1", "task");
    await assert.rejects(h.manager.compact("1"), { code: UiErrorCode.CompactBusy });
    await h.manager.compact("2");
    assert.ok(!h.prompts.some(p => p.text.includes("Memory Flush")));
    await h.manager.resumeSession("3", { sessionId: "existing", cwd: h.cwd });
    await h.manager.compact("3", undefined, { skipFlush: true });
    assert.ok(!h.prompts.some(p => p.text.includes("Memory Flush")));
  });
}

const call = (id: string, rawInput: unknown = { b: 2, a: { y: "a\r\nb", x: 1 } }) => ({ sessionUpdate: "tool_call", toolCallId: id, name: "read", rawInput });
test("guard normalizes recursively, deduplicates, ignores incomplete frames and retains only digests", () => {
  const g = new ToolLoopGuard();
  assert.equal(g.observe({ sessionUpdate: "tool_call_update", toolCallId: "1", name: "read" }), undefined);
  assert.equal(g.observe(call("1")), undefined); assert.equal(g.observe(call("1")), undefined);
  assert.equal(g.observe(call("2", { a: { x: 1, y: "a\nb" }, b: 2 })), undefined);
  assert.equal(g.observe(call("3"))?.action, "hint");
  g.observe({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "trying" } });
  assert.equal(g.observe(call("4")), undefined); assert.equal(g.observe(call("5"))?.action, "abort");
  assert.equal(g.observe(call("6")), undefined);
  assert.equal(g.observe(call("7", { different: true })), undefined);
  g.observe(call("secret", { password: "raw-sensitive-value" }));
  assert.ok(!JSON.stringify(g).includes("raw-sensitive-value"));
  for (let i = 0; i < 3000; i++) g.observe(call(String(i)));
  assert.equal(g["seen"].size, 2048);
});
test("runtime env defaults and strict ranges; disabled guard has no effect", async t => {
  const h = busySetup(t);
  const env = { TELEGRAM_BOT_TOKEN: "offline-token", TELEGRAM_ALLOWED_USER_IDS: "1", DEFAULT_CWD: h.cwd, ALLOWED_CWD_ROOTS: h.root, STATE_FILE: h.stateFile };
  const config = loadConfig(env); assert.equal(config.toolLoopGuardEnabled, true); assert.equal(config.bgTimeoutSeconds, 1200);
  assert.equal(loadConfig({ ...env, TOOL_LOOP_GUARD_ENABLED: "false", BG_TIMEOUT_SECONDS: "60" }).bgTimeoutSeconds, 60);
  for (const value of ["0", "-1", "86401", "1.5", "invalid"]) assert.throws(() => loadConfig({ ...env, BG_TIMEOUT_SECONDS: value }));
  h.manager["config"].toolLoopGuardEnabled = false; await h.manager.prompt("1", "task");
  for (let i = 0; i < 7; i++) h.update(h.prompts[0]!.id, call(String(i)));
  assert.equal(h.prompts.length, 1); assert.equal(h.cancelled.length, 0);
});
for (const kind of ["agy", "pi"] as const) test(`${kind}: foreground hint does not steer/archive; fifth call aborts without recovery`, async t => {
  const h = busySetup(t, kind); await h.manager.prompt("1", "task");
  const turn = h.manager.snapshot("1").turn!;
  for (let i = 0; i < 3; i++) h.update(turn.sessionId, call(String(i)));
  assert.equal(turn.steerCount, 0);
  assert.match(kind === "pi" ? h.steers[0]! : h.prompts[1]!.text, /Runtime Guard/);
  for (let i = 3; i < 5; i++) h.update(turn.sessionId, call(String(i)));
  await until(() => !h.manager.snapshot("1").turn);
  assert.equal(turn.loopAborted, true); assert.deepEqual(h.cancelled, [turn.sessionId]);
  assert.ok(h.events.some(e => e.kind === "notice" && e.code === "toolLoopAborted"));
});
for (const kind of ["agy", "pi"] as const) test(`${kind}: cron loop abort is typed and closes isolated session`, async t => {
  const h = busySetup(t, kind);
  const done = h.manager.runIsolatedTask({ id: "job", name: "Job", prompt: "task", cwd: h.cwd, mode: "full", timeoutSeconds: 10, source: "manual" });
  await until(() => h.prompts.length);
  for (let i = 0; i < 5; i++) h.update(h.prompts[0]!.id, call(String(i)));
  const result = await done; assert.equal(result.status, "error"); assert.equal(result.errorKind, "tool_loop");
  assert.deepEqual(h.closed, [result.sessionId]);
});
