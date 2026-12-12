import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { existsSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { RpcAcpClient, MAX_LATE_HANDLERS } from "../src/backend/agy/client.js";
import type { OwnedTransport } from "../src/backend/agy/transport.js";
import type { JsonRpcMessage, SessionUpdate } from "../src/backend/types.js";
import { StateStore } from "../src/bridge/state-store.js";
import { SessionManager, type IsolatedTaskOptions } from "../src/bridge/session/manager.js";
import { MAX_TURN_TEXT_CHARS, TurnTracker, turnText } from "../src/bridge/session/turn-tracker.js";
import { AsyncOutputBuffer, MAX_ASYNC_ACTIVE_TOOLS } from "../src/bridge/session/async-output.js";
import { InboundBatcher } from "../src/telegram/inbound-batcher.js";
import { telegramRetry } from "../src/telegram/formatter.js";
import { setup, sleep, temp, until } from "./helpers.js";
import { emitUpdate, mockTelegram } from "./telegram-helpers.js";

// A real RpcAcpClient over an offline, controllable wire. Cancellation intentionally gets no response.
class Wire implements OwnedTransport {
  pid = undefined;
  usable = true;
  sent: JsonRpcMessage[] = [];
  hang = new Set<string>();
  listeners = new Set<(frame: JsonRpcMessage) => void>();
  nextSession = 0;
  session = () => ({ sessionId: "s" + (++this.nextSession), configOptions: [
    { id: "mode", name: "Mode", type: "select", currentValue: "default", options: [{ name: "Auto", value: "auto" }] },
  ] });
  reply(frame: JsonRpcMessage, result: unknown): void { this.emit({ jsonrpc: "2.0", id: frame.id, result }); }
  emit(frame: JsonRpcMessage): void { for (const listener of this.listeners) listener(frame); }
  update(sessionId: string, update: SessionUpdate): void { this.emit({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } }); }
  async send(frame: JsonRpcMessage): Promise<void> {
    this.sent.push(frame);
    if (this.hang.has(frame.method!)) return;
    if (frame.method === "initialize") this.reply(frame, { protocolVersion: 1 });
    if (frame.method === "session/new") this.reply(frame, this.session());
    if (frame.method === "session/resume") this.reply(frame, { configOptions: [] });
    if (frame.method === "session/close") this.reply(frame, {});
    if (frame.method === "session/set_config_option") this.reply(frame, { configOptions: this.session().configOptions });
  }
  onMessage(handler: (frame: JsonRpcMessage) => void) { this.listeners.add(handler); return () => { this.listeners.delete(handler); }; }
  onError() { return () => {}; }
  async close() { this.usable = false; }
}
function offline(t: TestContext) {
  const root = temp(t), cwd = resolve(root, "work"), stateFile = resolve(root, "state", "state.json"); mkdirSync(cwd);
  const wire = new Wire(), client = new RpcAcpClient(() => wire, 100), store = new StateStore(stateFile);
  const manager = new SessionManager(client, store, { defaultCwd: cwd, allowedCwdRoots: [root], stateFile,
    cancelTimeoutMs: 20, quietNoticeMs: 0, sessionInstructions: false });
  const keepAlive = setInterval(() => {}, 1000);
  t.after(async () => { try { await manager.dispose(); } finally { clearInterval(keepAlive); } });
  const options: IsolatedTaskOptions = { id: "test", name: "Test", cwd, prompt: "work", mode: "full", source: "manual", timeoutSeconds: 0.03 };
  return { root, cwd, stateFile, wire, client, store, manager, options };
}
const message = (text: string): SessionUpdate => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });

test("RPC pre-abort and microtask abort never enter/write transport; all settlement paths remove listeners", async t => {
  const h = offline(t); await h.client.ensureConnected();
  const aborted = new AbortController(); aborted.abort(); const before = h.wire.sent.length;
  await assert.rejects(h.client.newSession(h.cwd, { signal: aborted.signal }), /rpc_aborted/);
  await assert.rejects(h.client.prompt("s", "no", { signal: aborted.signal }).promise, /rpc_aborted/);
  assert.equal(h.client["pending"].size, 0); assert.equal(h.wire.sent.length, before);
  const immediate = new AbortController(), pending = h.client.prompt("s", "no", { signal: immediate.signal });
  immediate.abort(); await assert.rejects(pending.promise, /rpc_aborted/);
  assert.equal(h.wire.sent.length, before); assert.equal(getEventListeners(immediate.signal, "abort").length, 0);
  for (const kind of ["resolve", "reject", "disconnect"] as const) {
    const controller = new AbortController();
    const request = h.client["request"]("hold", {}, { signal: controller.signal, timeout: 0 });
    const settled = kind === "resolve" ? request.promise : assert.rejects(request.promise);
    assert.equal(getEventListeners(controller.signal, "abort").length, 1);
    if (kind === "resolve") h.wire.emit({ jsonrpc: "2.0", id: request.rpcId, result: {} });
    if (kind === "reject") h.wire.emit({ jsonrpc: "2.0", id: request.rpcId, error: { code: -1, message: "PRIVATE" } });
    if (kind === "disconnect") await h.client.forceReset("test");
    await settled;
    assert.equal(getEventListeners(controller.signal, "abort").length, 0); assert.equal(h.client["pending"].size, 0);
  }
});
test("RPC resetOnTimeout false rejects only its RPC; default timeout still resets", async t => {
  const h = offline(t); await h.client.ensureConnected();
  const reset = t.mock.method(h.client, "forceReset"), controller = new AbortController();
  await assert.rejects(h.client["request"]("hold", {}, { timeout: 10, resetOnTimeout: false, signal: controller.signal }).promise, /rpc_timeout/);
  assert.equal(h.client["pending"].size, 0); assert.equal(reset.mock.callCount(), 0); assert.equal(h.client.connected, true);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  await assert.rejects(h.client["request"]("hold", {}, { timeout: 10 }).promise, /backend_reset/);
  assert.equal(reset.mock.callCount(), 1);
});
for (const stage of ["session/new", "session/set_config_option", "session/prompt"]) test("three isolated timeouts unregister all RPCs at " + stage, async t => {
  const h = offline(t), reset = t.mock.method(h.client, "forceReset"); h.wire.hang.add(stage);
  for (let i = 0; i < 3; i++) {
    const result = await h.manager.runIsolatedTask(h.options);
    assert.equal(result.status, "timeout"); assert.equal(h.client["pending"].size, 0);
    assert.equal(h.manager["isolated"].size, 0); assert.equal(h.manager["isolatedPending"].size, 0);
  }
  await sleep(120); assert.equal(reset.mock.callCount(), 0); assert.equal(h.client.connected, true);
});
for (const completion of ["timeout", "ok"] as const) test("hanging isolated close preserves normal chat after " + completion, async t => {
  const h = offline(t); await h.manager.prompt("1", "normal");
  const normal = h.manager.snapshot("1").turn!, reset = t.mock.method(h.client, "forceReset");
  h.wire.hang.add("session/close");
  const run = h.manager.runIsolatedTask({ ...h.options, timeoutSeconds: completion === "ok" ? 30 : h.options.timeoutSeconds });
  if (completion === "ok") {
    await until(() => h.wire.sent.filter(f => f.method === "session/prompt").length === 2);
    h.wire.reply(h.wire.sent.filter(f => f.method === "session/prompt")[1]!, { stopReason: "end_turn" });
  }
  const result = await run; assert.equal(result.status, completion);
  assert.equal(h.client["pending"].size, 1); assert.ok(h.client["pending"].has([...normal.inFlightPrompts][0]!));
  await sleep(150); assert.equal(reset.mock.callCount(), 0); assert.equal(h.manager.snapshot("1").turn, normal);
  h.wire.emit({ jsonrpc: "2.0", id: [...normal.inFlightPrompts][0]!, result: { stopReason: "end_turn" } });
  await until(() => !h.manager.snapshot("1").turn); assert.equal(h.client["pending"].size, 0);
});
for (const command of ["new", "resume"]) test(`/${command} with a hanging session/close preserves another topic's live prompt`, async t => {
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.now() });
  const h = offline(t);
  await h.manager.ensureSession("1:10");
  const oldId = h.manager.snapshot("1:10").state.activeSessionId;
  await h.manager.prompt("1:20", "keep working");
  const sibling = h.manager.snapshot("1:20").turn!;
  const prompt = h.wire.sent.find(f => f.method === "session/prompt")!;
  h.wire.hang.add("session/close");
  const outcomes: string[] = [];
  h.manager.onEvent(e => { if (e.kind === "turn-end" && e.chatKey === "1:20") outcomes.push(e.outcome); });
  const switching = command === "new" ? h.manager.newSession("1:10")
    : h.manager.resumeSession("1:10", { sessionId: "saved", cwd: h.cwd });
  await new Promise<void>(resolve => setImmediate(resolve));
  const close = h.wire.sent.find(f => f.method === "session/close")!;
  assert.deepEqual(close.params, { sessionId: oldId });
  t.mock.timers.tick(99); // Keep the wire's 100 ms control timeout, not the 20 ms cancel timeout.
  assert.ok(h.client["pending"].has(close.id!));
  t.mock.timers.tick(1);
  await switching;
  const current = h.manager.snapshot("1:10");
  assert.ok(current.loaded);
  assert.notEqual(current.state.activeSessionId, oldId);
  if (command === "resume") assert.equal(current.state.activeSessionId, "saved");
  assert.ok(!h.client["pending"].has(close.id!));
  h.wire.reply(close, {}); // A late close acknowledgement cannot settle a different RPC.
  assert.equal(h.manager.snapshot("1:20").turn, sibling);
  assert.ok(h.client["pending"].has(prompt.id!));
  h.wire.reply(prompt, { stopReason: "end_turn" });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(outcomes, ["completed"]);
  assert.equal(h.client["pending"].size, 0);
});
test("external isolated cancellation unregisters pending prompt immediately", async t => {
  const h = offline(t), controller = new AbortController();
  const run = h.manager.runIsolatedTask({ ...h.options, timeoutSeconds: 30, signal: controller.signal });
  await until(() => h.wire.sent.some(f => f.method === "session/prompt"));
  controller.abort(); assert.equal(h.client["pending"].size, 0);
  assert.equal((await run).status, "cancelled"); assert.equal(h.client["pending"].size, 0);
});

for (const kind of ["prompt", "document", "batch", "native", "new", "resume", "config"] as const)
  test("confirmed /topic delete fences late session acquisition: " + kind, async t => {
    const order: string[] = [], h = mockTelegram(t, {}, "normal", { hasTopicsEnabled: true, api: method => {
      if (method === "deleteForumTopic") order.push("deleteForumTopic");
    } });
    let release!: () => void;
    const gate = new Promise<void>(done => { release = done; }); t.after(() => release());
    const open = h.client.newSession.bind(h.client), resume = h.client.resumeSession.bind(h.client);
    let sessionId: string | undefined;
    const delayed = async (result: Awaited<ReturnType<typeof open>>) => { sessionId = result.sessionId; await gate; order.push("late session"); return result; };
    t.mock.method(h.client, "newSession", async (...args: Parameters<typeof open>) => delayed(await open(...args)));
    t.mock.method(h.client, "resumeSession", async (...args: Parameters<typeof resume>) => delayed(await resume(...args)));
    const close = h.client.closeSession.bind(h.client);
    t.mock.method(h.client, "closeSession", (...args: Parameters<typeof close>) => {
      assert.equal(args[1]?.resetOnTimeout, false); order.push("close"); return close(...args);
    });
    const key = "1:10";
    const operation = kind === "prompt" ? h.manager.prompt(key, "never") : kind === "document"
      ? h.manager.document(key, Buffer.from("private"), "input.txt", "text/plain") : kind === "batch"
      ? h.manager.submitBatch(key, { images: [], documents: [{ data: Buffer.from("private"), name: "input.txt", mimeType: "text/plain" }] }) : kind === "native"
      ? h.manager.nativeCommand(key, "/compact") : kind === "new" ? h.manager.newSession(key) : kind === "resume"
      ? h.manager.resumeSession(key, { sessionId: "history-1", cwd: h.cwd }) : h.manager.setConfig(key, "model", "carbon");
    await until(() => sessionId);
    const writes = t.mock.method(h.store, "set"), adopt = t.mock.method(h.manager as unknown as { adopt: SessionManager["adopt"] }, "adopt");
    const deletion = h.message("/topic delete", 1, "private", 10);
    await until(() => h.manager["chatGenerations"].get(key));
    release(); await Promise.all([operation, deletion]);
    await until(() => h.sent.some(f => f.method === "session/close" && (f.params as { sessionId: string }).sessionId === sessionId));
    assert.deepEqual(order, ["deleteForumTopic", "late session", "close"]);
    assert.equal(h.sent.filter(f => f.method === "session/prompt" || f.method === "session/cancel").length, 0);
    assert.equal(writes.mock.callCount(), 0); assert.equal(adopt.mock.callCount(), 0);
    assert.equal(h.store.get(key), undefined); assert.equal(h.manager["runtimes"].has(key), false);
    assert.equal(existsSync(resolve(h.cwd, ".telegram-uploads")), false);
  });
test("delete fences queued memory/input work and bounds idle generation tombstones", async t => {
  const h = offline(t); await h.manager.ensureSession("1"); const id = h.manager.snapshot("1").state.activeSessionId!;
  let release!: () => void;
  const gate = h.manager["control"]("1", () => new Promise<void>(done => { release = done; }));
  await until(() => release);
  const memory = h.manager.promptMemory("1", id, "no"), queued = h.manager.prompt("1", "no");
  const deletion = h.manager.deleteChat("1"); release();
  assert.equal(await memory, "expired"); await Promise.all([gate, queued, deletion]);
  assert.equal(h.wire.sent.filter(f => f.method === "session/prompt").length, 0);
  for (let i = 0; i < 1100; i++) await h.manager.deleteChat("idle-" + i);
  assert.ok(h.manager["chatGenerations"].size <= 1024);
});
test("delete during preference replay closes session without persisting or starting prompt", async t => {
  const h = offline(t); h.manager["runtime"]("1").state.preferredMode = "auto"; h.wire.hang.add("session/set_config_option");
  const operation = h.manager.document("1", Buffer.from("private"), "input.txt", "text/plain");
  await until(() => h.wire.sent.some(f => f.method === "session/set_config_option"));
  const deletion = h.manager.deleteChat("1"), config = h.wire.sent.find(f => f.method === "session/set_config_option")!;
  h.wire.reply(config, { configOptions: h.wire.session().configOptions });
  await Promise.all([operation, deletion]);
  assert.equal(existsSync(h.stateFile), false); assert.equal(existsSync(resolve(h.cwd, ".telegram-uploads")), false);
  assert.equal(h.wire.sent.filter(f => f.method === "session/prompt").length, 0);
  assert.equal(h.wire.sent.filter(f => f.method === "session/close").length, 1);
});
test("delete during connection acquisition cannot send session/new or persist an upload", async t => {
  const h = offline(t); let release!: () => void;
  t.mock.method(h.client, "ensureConnected", () => new Promise<void>(done => { release = done; }));
  const pending = h.manager.document("1", Buffer.from("private"), "upload.txt", "text/plain");
  await until(() => release); const deletion = h.manager.deleteChat("1"); release();
  await Promise.all([pending, deletion]);
  assert.equal(h.wire.sent.length, 0); assert.equal(existsSync(h.stateFile), false);
  assert.equal(existsSync(resolve(h.cwd, ".telegram-uploads")), false);
});
test("delete during config update does not persist returned preferences", async t => {
  const h = offline(t); await h.manager.ensureSession("1");
  const writes = t.mock.method(h.store, "set"); h.wire.hang.add("session/set_config_option");
  const pending = h.manager.setConfig("1", "mode", "auto");
  await until(() => h.wire.sent.some(f => f.method === "session/set_config_option"));
  const deletion = h.manager.deleteChat("1");
  h.wire.reply(h.wire.sent.find(f => f.method === "session/set_config_option")!, { configOptions: h.wire.session().configOptions });
  await Promise.all([pending, deletion]); assert.equal(writes.mock.callCount(), 0); assert.equal(h.store.get("1"), undefined);
});
test("delete during native-command metadata wait cannot send a prompt", async t => {
  const h = offline(t); await h.manager.ensureSession("1");
  const pending = h.manager.nativeCommand("1", "/teamwork");
  await until(() => h.manager["runtimes"].get("1")!.commandsWaiters.size > 0);
  const deletion = h.manager.deleteChat("1"), id = h.manager.snapshot("1").state.activeSessionId!;
  h.wire.update(id, { sessionUpdate: "available_commands_update", availableCommands: [{ name: "teamwork" }] });
  assert.equal(await pending, false); await deletion;
  assert.equal(h.wire.sent.filter(f => f.method === "session/prompt").length, 0);
});
for (const status of ["in_progress", "running", "pending"]) test("Recovery aborts at backoff expiry while background tool is " + status, async t => {
  const h = setup(t, { stallRecoveryEnabled: true, stallTimeoutMs: 1000, stallBackoffBaseMs: 200, asyncOutput: { maxBufferChars: 8 } });
  await h.manager.prompt("1", "silent-hold"); const watch = h.manager["watch"];
  let now = Date.now(); watch["now"] = () => now; now += 1000; watch.tick();
  await until(() => !h.manager.snapshot("1").turn);
  const id = h.manager.snapshot("1").state.activeSessionId!;
  await emitUpdate(h, { sessionUpdate: "tool_call_update", toolCallId: "background", status });
  await emitUpdate(h, message("text exceeds maxBufferChars"));
  assert.equal(h.manager["asyncOutput"]["pending"].has("1"), false);
  assert.equal(h.manager["asyncOutput"].hasActiveTools("1", id), true);
  assert.equal(h.manager["asyncOutput"].hasActiveTools("1", "other"), false);
  await until(() => h.manager["recovery"]["chains"].size === 0);
  assert.equal(h.sent.filter(f => f.method === "session/prompt").length, 1);
  assert.ok(h.events.some(e => e.kind === "notice" && e.code === "stallAborted"));
});

test("turn output has a cumulative hard cap across chunks, segments and steering, reset only on next turn", () => {
  assert.equal(MAX_TURN_TEXT_CHARS, 512 * 1024);
  const tracker = new TurnTracker(() => {}, () => {}, { maxOutputChars: 12 }), turn = tracker.register("s", 1);
  tracker.update(message("12345")); tracker.update({ sessionUpdate: "usage_update" }); tracker.register("s", 2);
  tracker.update(message("67890EXCESS")); tracker.update({ sessionUpdate: "usage_update" });
  for (let i = 0; i < 100; i++) { tracker.update(message("x".repeat(1000))); tracker.update({ sessionUpdate: "usage_update" }); }
  assert.equal(turn.textChars, 12); assert.equal(turn.textTruncated, true);
  assert.equal(turnText(turn), "12345\n\n67890\n\n[output truncated]"); assert.equal(turn.completedSegments.length, 2);
  tracker.settle(1); tracker.settle(2); const next = tracker.register("s", 3); tracker.update(message("fresh"));
  assert.equal(turnText(next), "fresh"); assert.equal(next.textTruncated, false);
  const defaults = new TurnTracker(() => {}, () => {}), large = defaults.register("s", 1);
  defaults.update(message("x".repeat(MAX_TURN_TEXT_CHARS + 100)));
  assert.equal(large.currentSegmentText.length, MAX_TURN_TEXT_CHARS); assert.equal(large.textTruncated, true);
});
test("turn tool bookkeeping remains bounded and overflow is fail-closed", () => {
  const tracker = new TurnTracker(() => {}, () => {}), turn = tracker.register("s", 1);
  for (let i = 0; i < 5000; i++) tracker.update({ sessionUpdate: "tool_call", toolCallId: "t" + i, title: "invoke_subagent", status: "in_progress" });
  assert.equal(turn.activeTools.size, 2048); assert.equal(turn.activeToolsOverflow, true); assert.equal(tracker["agentToolIds"].size, 2048);
  for (let i = 0; i < 5000; i++) tracker.update({ sessionUpdate: "tool_call_update", toolCallId: "t" + i, status: "completed" });
  assert.equal(turn.activeTools.size, 0); assert.equal(tracker["finishedToolIds"].size, 2048);
});
test("isolated output cap does not turn a truncated NO_NOTIFY prefix into silence", async t => {
  const h = offline(t), prefix = "[[NO_NOTIFY]]";
  const pending = h.manager.runIsolatedTask({ ...h.options, timeoutSeconds: 30, heartbeat: true, maxOutputChars: prefix.length });
  await until(() => h.wire.sent.some(f => f.method === "session/prompt"));
  const frame = h.wire.sent.find(f => f.method === "session/prompt")!, id = (frame.params as { sessionId: string }).sessionId;
  h.wire.update(id, message(prefix)); h.wire.update(id, message("additional result".repeat(10000)));
  for (let i = 0; i < 10; i++) h.wire.update(id, message("x".repeat(10000)));
  assert.equal(h.manager["isolatedRun"](h.manager.subscriptionClient, id)!.text.length, prefix.length);
  h.wire.reply(frame, { stopReason: "end_turn" }); const result = await pending;
  assert.equal(result.status, "ok"); assert.equal(result.text, prefix + "\n\n[output truncated]");
});
test("isolated default output cap bounds all accumulated chunks", async t => {
  const h = offline(t), run = h.manager.runIsolatedTask({ ...h.options, timeoutSeconds: 30 });
  await until(() => h.wire.sent.some(f => f.method === "session/prompt"));
  const frame = h.wire.sent.find(f => f.method === "session/prompt")!, id = (frame.params as { sessionId: string }).sessionId;
  for (let i = 0; i < 20; i++) h.wire.update(id, message("x".repeat(100000)));
  assert.equal(h.manager["isolatedRun"](h.manager.subscriptionClient, id)!.text.length, MAX_TURN_TEXT_CHARS);
  h.wire.reply(frame, { stopReason: "end_turn" }); const result = await run;
  assert.equal(result.text, "x".repeat(MAX_TURN_TEXT_CHARS) + "\n\n[output truncated]");
});
test("typing cache expires entries, evicts oldest at 512, clearChat cancels pending flush", t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  let flushed = 0;
  const b = new InboundBatcher({ messageBatchMs: 1000, albumDebounceMs: 1000, onFlush: () => { flushed++; } }); t.after(() => b.dispose());
  const item = { messageId: 1, textLength: 1 };
  for (let i = 0; i < 600; i++) { b.enqueue(String(i), item); b.drop(String(i)); }
  assert.equal(b["typing"].size, 512); assert.equal(b["typing"].has("0"), false); assert.equal(b["typing"].has("599"), true);
  t.mock.timers.tick(60_001); b.enqueue("fresh", item);
  assert.deepEqual([...b["typing"].keys()], ["fresh"]); b.clearChat("fresh");
  t.mock.timers.tick(10000); assert.equal(flushed, 0); assert.equal(b["pending"].size, 0); assert.equal(b["typing"].size, 0);
});
test("Telegram long retry sleeps are unref'd and abort immediately without retrying", async t => {
  const controller = new AbortController(), logs: unknown[] = [];
  t.mock.method(console, "log", (...args: unknown[]) => logs.push(args));
  let attempts = 0;
  const timers = t.mock.method(globalThis, "setTimeout"), clears = t.mock.method(globalThis, "clearTimeout");
  const promise = telegramRetry(async () => { attempts++; throw { error_code: 429, parameters: { retry_after: 3600 } }; }, undefined, controller.signal);
  const rejection = assert.rejects(promise, { name: "AbortError" }); await sleep(5);
  const timer = timers.mock.calls.find(call => call.arguments[1] === 3_600_000)!.result!;
  assert.equal(timer.hasRef(), false);
  controller.abort(); await rejection; assert.equal(attempts, 1); assert.deepEqual(logs, []);
  assert.ok(clears.mock.calls.some(call => call.arguments[0] === timer));
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  let called = false;
  await assert.rejects(telegramRetry(async () => { called = true; }, undefined, controller.signal), { name: "AbortError" });
  assert.equal(called, false);
});

test("three abandoned session/new responses close three orphans, even when close hangs, without global reset", async t => {
  const h = offline(t), reset = t.mock.method(h.client, "forceReset");
  h.wire.hang.add("session/new"); h.wire.hang.add("session/close");
  for (let i = 0; i < 3; i++) assert.equal((await h.manager.runIsolatedTask(h.options)).status, "timeout");
  assert.equal(h.client["pending"].size, 0); assert.equal(h.client["lateHandlers"].size, 3);
  const frames = h.wire.sent.filter(f => f.method === "session/new");
  for (let i = 0; i < 3; i++) {
    const sessionId = "orphan" + i;
    h.manager["earlyMetadata"].set(sessionId, new Map());
    h.wire.reply(frames[i]!, { sessionId });
  }
  await until(() => h.wire.sent.filter(f => f.method === "session/close").length === 3);
  await until(() => h.client["pending"].size === 0);
  assert.deepEqual(h.wire.sent.filter(f => f.method === "session/close").map(f => (f.params as { sessionId: string }).sessionId), ["orphan0", "orphan1", "orphan2"]);
  assert.equal(h.client["lateHandlers"].size, 0); assert.equal(h.manager["earlyMetadata"].size, 0);
  await sleep(120); assert.equal(reset.mock.callCount(), 0); assert.equal(h.client.connected, true);
  for (const frame of frames) h.wire.reply(frame, { sessionId: "duplicate" });
  assert.equal(h.wire.sent.filter(f => f.method === "session/close").length, 3);
});
test("late result handlers are bounded, one-shot, error-safe and cleared on reset", async t => {
  const h = offline(t); await h.client.ensureConnected();
  let invoked = 0;
  for (let i = 0; i < MAX_LATE_HANDLERS; i++) {
    const controller = new AbortController();
    const call = h.client["request"]("hold", {}, { timeout: 0, signal: controller.signal, onLateResult: () => { invoked++; throw new Error("cleanup"); } });
    await Promise.resolve(); controller.abort(); await assert.rejects(call.promise);
  }
  assert.equal(h.client["lateHandlers"].size, MAX_LATE_HANDLERS); assert.equal(h.client["pending"].size, 0);
  assert.equal(h.client["reservedLateSlots"], 0);
  const before = [...h.client["lateHandlers"].keys()], sent = h.wire.sent.length;
  await assert.rejects(h.client["request"]("hold", {}, { onLateResult: () => {} }).promise, /late_cleanup_capacity_exceeded/);
  assert.deepEqual([...h.client["lateHandlers"].keys()], before); assert.equal(h.wire.sent.length, sent);
  const id = h.client["lateHandlers"].keys().next().value!;
  h.wire.emit({ jsonrpc: "2.0", id, error: { code: -1, message: "private" } });
  assert.equal(invoked, 0); assert.equal(h.client["lateHandlers"].size, 255);
  const next = h.client["lateHandlers"].keys().next().value!;
  h.wire.emit({ jsonrpc: "2.0", id: next, result: {} });
  h.wire.emit({ jsonrpc: "2.0", id: next, result: {} });
  assert.equal(invoked, 1); assert.equal(h.client.connected, true);
  await h.client.forceReset("test"); assert.equal(h.client["lateHandlers"].size, 0);
});
test("async tool overflow is bounded and remains fail-closed through flush and terminal updates", () => {
  const output: string[] = [], buffer = new AsyncOutputBuffer({ onOutput: (_chat, _session, text) => output.push(text) }, { maxBufferChars: 8 });
  for (let i = 0; i < 600; i++) buffer.observe("1", "s", { sessionUpdate: "tool_call", toolCallId: "t" + i, status: "in_progress" });
  const memory = buffer["sessions"].get("1")!;
  assert.equal(memory.activeTools.size, MAX_ASYNC_ACTIVE_TOOLS); assert.equal(memory.toolsOverflowed, true);
  buffer.observe("1", "s", message("long background text"));
  assert.equal(output.length, 1); assert.equal(buffer["pending"].size, 0); assert.equal(buffer.hasActiveTools("1", "s"), true);
  for (let i = 0; i < 600; i++) buffer.observe("1", "s", { sessionUpdate: "tool_call_update", toolCallId: "t" + i, status: "completed" });
  assert.equal(memory.activeTools.size, 0); assert.equal(memory.retiredToolIds.size, 512);
  buffer.flush("1"); assert.equal(buffer.hasActiveTools("1", "s"), true);
  buffer.resetSession("1"); assert.equal(buffer.hasActiveTools("1", "s"), false); buffer.dispose();
});

test("a background tool completing during a foreground turn also retires the retained tool state", () => {
  const buffer = new AsyncOutputBuffer({ onOutput: () => {} });
  buffer.observe("1", "s", { sessionUpdate: "tool_call", toolCallId: "background", status: "in_progress" });
  buffer.flush("1"); assert.equal(buffer.hasActiveTools("1", "s"), true);
  buffer.recordTurnUpdate("1", "s", { sessionUpdate: "tool_call_update", toolCallId: "background", status: "completed" });
  assert.equal(buffer.hasActiveTools("1", "s"), false);
  buffer.observe("1", "s", { sessionUpdate: "tool_call_update", toolCallId: "background", status: "in_progress" });
  assert.equal(buffer.hasActiveTools("1", "s"), false); buffer.dispose();
});

test("256 cancelled session/new requests retain every orphan cleanup; the 257th is refused until capacity is freed", async t => {
  const h = offline(t), reset = t.mock.method(h.client, "forceReset");
  h.wire.hang.add("session/new");
  for (let i = 0; i < MAX_LATE_HANDLERS; i++) {
    const controller = new AbortController();
    const run = h.manager.runIsolatedTask({ ...h.options, timeoutSeconds: 30, signal: controller.signal });
    await until(() => h.wire.sent.filter(f => f.method === "session/new").length === i + 1);
    assert.equal(h.client["reservedLateSlots"], 1);
    controller.abort(); assert.equal((await run).status, "cancelled");
    assert.equal(h.client["reservedLateSlots"], 0);
    assert.equal(h.client["lateHandlers"].size, i + 1);
  }
  const frames = h.wire.sent.filter(f => f.method === "session/new"), firstId = frames[0]!.id!;
  assert.equal(frames.length, 256); assert.equal(h.client["pending"].size, 0);
  await assert.rejects(h.client.newSession(h.cwd, { onLateResult: () => assert.fail("rejected request must not register cleanup") }),
    /late_cleanup_capacity_exceeded/);
  assert.equal((await h.manager.runIsolatedTask({ ...h.options, timeoutSeconds: 30 })).status, "error");
  assert.equal(h.wire.sent.filter(f => f.method === "session/new").length, 256);
  assert.equal(h.client["lateHandlers"].size, 256); assert.equal(h.client["lateHandlers"].has(firstId), true);
  assert.equal(h.client["reservedLateSlots"], 0);
  for (let i = 0; i < frames.length; i++) h.wire.reply(frames[i]!, { sessionId: "late-orphan-" + i });
  await until(() => h.wire.sent.filter(f => f.method === "session/close").length === 256 && h.client["pending"].size === 0);
  const closed = h.wire.sent.filter(f => f.method === "session/close").map(f => (f.params as { sessionId: string }).sessionId);
  assert.deepEqual(closed, frames.map((_f, i) => "late-orphan-" + i));
  assert.equal(h.client["lateHandlers"].size, 0); assert.equal(h.client["reservedLateSlots"], 0);
  h.wire.hang.delete("session/new");
  const fresh = await h.client.newSession(h.cwd, { onLateResult: () => assert.fail("normal result is not late") });
  assert.ok(fresh.sessionId); assert.equal(h.wire.sent.filter(f => f.method === "session/new").length, 257);
  await h.client.closeSession(fresh.sessionId);
  assert.equal(h.client["pending"].size, 0); assert.equal(h.client["reservedLateSlots"], 0);
  assert.equal(reset.mock.callCount(), 0);
});
test("pending cleanup reservations and late handlers share one conserved capacity budget", async t => {
  const h = offline(t); await h.client.ensureConnected();
  let late = 0;
  const requests = Array.from({ length: MAX_LATE_HANDLERS }, () => {
    const controller = new AbortController();
    const call = h.client["request"]("hold", {}, { signal: controller.signal, timeout: 0, onLateResult: () => { late++; } });
    return { ...call, controller, settled: call.promise.catch(() => {}) };
  });
  assert.equal(h.client["reservedLateSlots"], 256); assert.equal(h.client["lateHandlers"].size, 0);
  const rejected = h.client["request"]("hold", {}, { onLateResult: () => {} });
  await assert.rejects(rejected.promise, /late_cleanup_capacity_exceeded/);
  assert.ok(!h.wire.sent.some(f => f.id === rejected.rpcId));
  for (const request of requests.slice(0, 128)) request.controller.abort();
  assert.equal(h.client["reservedLateSlots"], 128); assert.equal(h.client["lateHandlers"].size, 128);
  await assert.rejects(h.client["request"]("hold", {}, { onLateResult: () => {} }).promise, /late_cleanup_capacity_exceeded/);
  for (const request of requests.slice(128)) h.wire.emit({ jsonrpc: "2.0", id: request.rpcId, result: {} });
  assert.equal(h.client["reservedLateSlots"], 0); assert.equal(h.client["lateHandlers"].size, 128); assert.equal(late, 0);
  for (const request of requests.slice(0, 128)) h.wire.emit({ jsonrpc: "2.0", id: request.rpcId, result: {} });
  await Promise.all(requests.map(request => request.settled));
  assert.equal(late, 128); assert.equal(h.client["lateHandlers"].size, 0); assert.equal(h.client["pending"].size, 0);
});
for (const path of ["pre-abort", "queued-abort", "unavailable", "rpc-error", "send-error", "timeout", "reset", "dispose"] as const)
  test("cleanup reservation is released exactly once on " + path, async t => {
    const h = offline(t); await h.client.ensureConnected();
    const controller = new AbortController(); let late = 0;
    if (path === "pre-abort") controller.abort();
    if (path === "unavailable") h.wire.usable = false;
    if (path === "send-error") t.mock.method(h.wire, "send", async () => { throw new Error("offline pipe"); });
    const call = h.client["request"]("hold", {}, { signal: controller.signal, timeout: path === "timeout" ? 10 : 0,
      resetOnTimeout: false, onLateResult: () => { late++; } });
    const settled = assert.rejects(call.promise);
    assert.equal(h.client["reservedLateSlots"], path === "pre-abort" ? 0 : 1);
    if (path === "queued-abort") controller.abort();
    if (path === "reset") await h.client.forceReset("test");
    if (path === "dispose") await h.client.dispose();
    if (path === "rpc-error") h.wire.emit({ jsonrpc: "2.0", id: call.rpcId, error: { code: -1, message: "offline" } });
    await settled;
    assert.equal(h.client["reservedLateSlots"], 0); assert.equal(h.client["pending"].size, 0);
    assert.equal(h.client["lateHandlers"].size, path === "timeout" ? 1 : 0);
    h.wire.emit({ jsonrpc: "2.0", id: call.rpcId, result: {} }); controller.abort();
    assert.equal(late, path === "timeout" ? 1 : 0); assert.equal(h.client["lateHandlers"].size, 0);
    assert.equal(h.client["reservedLateSlots"], 0);
  });
test("reset and dispose clear mixed pending reservations and retained late handlers", async t => {
  for (const disposal of [false, true]) {
    const h = offline(t); await h.client.ensureConnected();
    const controller = new AbortController();
    const abandoned = h.client["request"]("hold", {}, { signal: controller.signal, timeout: 0, onLateResult: () => {} });
    const settledAbandoned = assert.rejects(abandoned.promise);
    await Promise.resolve(); controller.abort(); await settledAbandoned;
    const pending = h.client["request"]("hold", {}, { timeout: 0, onLateResult: () => {} });
    const settledPending = assert.rejects(pending.promise);
    assert.equal(h.client["reservedLateSlots"], 1); assert.equal(h.client["lateHandlers"].size, 1);
    if (disposal) await h.client.dispose(); else await h.client.forceReset("test");
    await settledPending;
    assert.equal(h.client["reservedLateSlots"], 0); assert.equal(h.client["lateHandlers"].size, 0);
    assert.equal(h.client["pending"].size, 0);
  }
});
