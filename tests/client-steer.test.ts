import test from "node:test";
import assert from "node:assert/strict";
import { setup, until, fixture } from "./helpers.js";
import { RpcAcpClient } from "../src/backend/agy/client.js";
import { StdioTransport } from "../src/backend/agy/transport.js";
import { turnText } from "../src/bridge/session/turn-tracker.js";
const ends = (h: ReturnType<typeof setup>) => h.events.filter(e => e.kind === "turn-end");
test("Phase 0 exact handover: old end_turn must not finish; usage segments both retained", async t => {
  const h = setup(t);
  await h.manager.prompt("1", "A");
  await until(() => h.manager.snapshot("1").turn?.currentSegmentText === "A-start");
  await h.manager.prompt("1", "B");
  await until(() => h.received.some(f => !f.method && f.result && typeof f.result === "object" && "stopReason" in f.result && !("usage" in f.result)));
  assert.equal(ends(h).length, 0);
  assert.equal(h.manager.snapshot("1").turn?.inFlightPrompts.size, 1);
  await until(() => ends(h).length === 1);
  const end = ends(h)[0]!;
  assert.equal(turnText(end.turn), "A-start-end\n\nB-start-end");
  assert.deepEqual(end.turn.completedSegments, ["A-start-end", "B-start-end"]);
  assert.equal(end.turn.steerCount, 1); assert.equal(end.turn.inFlightPrompts.size, 0);
  assert.equal(h.manager.snapshot("1").turn, undefined);
});
test("A -> B -> C: only one completion, no lost paragraphs", async t => {
  const h = setup(t);
  await h.manager.prompt("1", "A");
  await until(() => h.manager.snapshot("1").turn?.currentSegmentText === "A-start");
  await h.manager.prompt("1", "B"); await h.manager.prompt("1", "C");
  assert.equal(ends(h).length, 0);
  await until(() => ends(h).length === 1);
  assert.equal(turnText(ends(h)[0]!.turn), "A-start-end\n\nB-start-end\n\nC-start-end");
  assert.equal(ends(h)[0]!.turn.steerCount, 2);
});
test("cancel during steer drains all in-flight prompts and preserves partial output", async t => {
  const h = setup(t);
  await h.manager.prompt("1", "A");
  await until(() => h.manager.snapshot("1").turn?.currentSegmentText === "A-start");
  await h.manager.prompt("1", "B");
  assert.equal(await h.manager.cancel("1"), true);
  assert.equal(ends(h).length, 1);
  assert.equal(ends(h)[0]!.outcome, "cancelled");
  assert.equal(ends(h)[0]!.turn.inFlightPrompts.size, 0);
  assert.match(turnText(ends(h)[0]!.turn), /A-start/);
  assert.equal(await h.manager.cancel("1"), false);
  assert.equal(h.sent.filter(f => f.method === "session/cancel").length, 1);
});
test("handshake is lazy for sessions, honest capabilities; remote errors never echo bodies", async t => {
  const h = setup(t); await h.client.ensureConnected();
  assert.deepEqual(h.sent.map(f => f.method), ["initialize"]);
  assert.deepEqual((h.sent[0]!.params as { clientCapabilities: unknown }).clientCapabilities, { elicitation: { form: {} } });
  await h.manager.ensureSession("1");
  await assert.rejects(h.client.setConfigOption(h.manager.snapshot("1").state.activeSessionId!, "model", "bad"), error =>
    error instanceof Error && error.message === "ACP 请求失败（错误代码 -32602）");
});
test("initialize timeout rejects safely and cleans the owned process", async t => {
  const client = new RpcAcpClient(() => new StdioTransport({ binary: process.execPath, args: [fixture, "hang-initialize"] }), 100);
  t.after(() => client.dispose());
  await assert.rejects(client.ensureConnected(), /ACP 初始化失败/);
  assert.equal(client.connected, false);
});
test("cleanup rejection does not poison reconnect, pending RPCs or session resume", async t => {
  const h = setup(t);
  await h.manager.prompt("1", "hold");
  await until(() => h.manager.snapshot("1").turn?.currentSegmentText);
  const sessionId = h.manager.snapshot("1").state.activeSessionId!;
  const pending = h.client.prompt(sessionId, "silent-hold");
  const rejected = assert.rejects(pending.promise, /backend_reset/);
  const transport = h.transports[0]!, close = transport.close.bind(transport);
  t.mock.method(transport, "close", async () => {
    await close(); // Actually reap the fixture, then simulate the cleanup failure.
    throw new Error("process_group_cleanup_failed");
  });
  await h.client.forceReset("test_cleanup_failure");
  await rejected;
  assert.equal(h.manager.snapshot("1").loaded, false);
  await h.manager.prompt("1", "recovered");
  await until(() => !h.manager.snapshot("1").turn);
  assert.equal(h.launches(), 2);
  assert.equal(h.manager.snapshot("1").state.activeSessionId, sessionId);
  assert.equal(h.sent.filter(f => f.method === "session/resume").length, 1);
});
test("disconnect rejects pending promises; next connection performs a fresh initialize", async t => {
  const h = setup(t); await h.manager.ensureSession("1");
  const sid = h.manager.snapshot("1").state.activeSessionId!;
  const pending = h.client.prompt(sid, "hold");
  const rejection = assert.rejects(pending.promise, /backend_reset/);
  await h.client.forceReset("test_reset"); await rejection;
  await h.client.ensureConnected();
  assert.equal(h.sent.filter(f => f.method === "initialize").length, 2);
});
