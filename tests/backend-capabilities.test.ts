import test from "node:test";
import assert from "node:assert/strict";
import { AGY_CAPABILITIES, CLAUDE_CAPABILITIES, PI_CAPABILITIES, type PermissionRequest } from "../src/backend/types.js";
import { classifyExecutorFailureForBackend, isRelayedToolUpdateForBackend } from "../src/backend/quirks.js";
import { busySetup } from "./busy-helpers.js";
import { idleClock } from "./hibernation-helpers.js";
import { until } from "./helpers.js";

test("non-steerable backends reject concurrent input and skip loop hints without suppressing abort", async t => {
  const h = busySetup(t, CLAUDE_CAPABILITIES);
  await h.manager.prompt("1", "task");
  await assert.rejects(h.manager.prompt("1", "second"), { code: "turnBusy" });
  const id = h.prompts[0]!.id;
  for (let i = 0; i < 30 && !h.cancelled.length; i++) {
    h.update(id, { sessionUpdate: "tool_call", toolCallId: String(i), name: "Read", rawInput: "same" });
    h.update(id, { sessionUpdate: "tool_call_update", toolCallId: String(i), status: "failed" });
  }
  await until(() => h.cancelled.length > 0);
  assert.equal(h.prompts.length, 1); assert.equal(h.steers.length, 0);
});

const request = (sessionId: string, rpcId = 1): PermissionRequest => ({
  sessionId, rpcId,
  toolCall: { toolCallId: "daemon", name: "run_command", kind: "execute", title: "run_command",
    rawInput: { CommandLine: "echo safe", IsDaemon: true } },
  options: [{ optionId: "yes", name: "Allow", kind: "allow_once" }, { optionId: "no", name: "Reject", kind: "reject_once" }],
});

test("legacy clients without a matrix retain agy defaults, cwd listing and transport-wide cancel recovery", async t => {
  const h = busySetup(t, "legacy");
  assert.ok(!Object.hasOwn(h.client, "capabilities"));
  assert.equal(h.manager.backendCapabilities(), AGY_CAPABILITIES);
  const list = t.mock.method(h.client, "listSessions");
  await h.manager.listSessions("1");
  assert.deepEqual(list.mock.calls[0]!.arguments, [h.cwd]);
  await h.manager.prompt("1", "task");
  h.permission(request(h.prompts[0]!.id));
  assert.deepEqual(h.permissions, [{ id: 1, outcome: { outcome: "selected", optionId: "yes" } }]);
  t.mock.method(h.client, "cancel", async () => { throw new Error("offline"); });
  const reset = t.mock.method(h.client, "forceReset", async (reason: string) => h.disconnect(undefined, reason));
  await h.manager.cancel("1");
  assert.deepEqual(reset.mock.calls[0]!.arguments, ["cancel_failed"]);
  assert.deepEqual(h.closed, []);
});

for (const reason of ["cancel_failed", "cancel_timeout"]) test(`session-scoped ${reason} keeps sibling turns alive regardless of backend kind`, async t => {
  const h = busySetup(t, { ...AGY_CAPABILITIES, cancelResetScope: "session" });
  await h.manager.prompt("1", "first");
  await h.manager.prompt("2", "second");
  const sibling = h.manager.snapshot("2").turn;
  const reset = t.mock.method(h.client, "forceReset", async () => h.disconnect());
  t.mock.method(h.client, "cancel", async () => { if (reason === "cancel_failed") throw new Error("offline"); });
  await h.manager.cancel("1");
  assert.deepEqual(h.closed, [h.prompts[0]!.id]);
  assert.equal(reset.mock.callCount(), 0);
  assert.equal(h.manager.snapshot("2").turn, sibling);
  assert.ok(h.events.some(e => e.kind === "notice" && e.code === (reason === "cancel_timeout" ? "cancelTimeoutNotice" : "resetNotice")));
});

test("all-scope listing still prefers local sessions and preserves the actual backend identity", async t => {
  const h = busySetup(t, { ...AGY_CAPABILITIES, listSessionsScope: "all" });
  const local = { sessionId: "local", cwd: h.cwd }, other = { sessionId: "other", cwd: h.root };
  const list = t.mock.method(h.client, "listSessions", async () => [local, other]);
  assert.deepEqual(await h.manager.listSessions("1"), [local]);
  assert.deepEqual(list.mock.calls[0]!.arguments, [undefined]);
  await h.manager.ensureSession("1");
  assert.equal(h.manager.snapshot("1").state.activeSessionBackend, "agy");
});

test("ACP policy and background transport protect a non-agy session independently of executor quirks", async t => {
  const h = busySetup(t, { ...PI_CAPABILITIES, acpPermissionPolicy: true, backgroundTaskTransport: true });
  const tick = idleClock(h.manager);
  await h.manager.prompt("1", "task");
  const prompt = h.prompts[0]!;
  h.permission(request(prompt.id));
  assert.deepEqual(h.permissions, [{ id: 1, outcome: { outcome: "selected", optionId: "yes" } }]);
  assert.equal(h.manager["busy"](h.manager["runtimes"].get("1")!), true);
  prompt.resolve({ stopReason: "end_turn" });
  await until(() => !h.manager.snapshot("1").turn);
  await tick(5);
  assert.equal(h.manager.snapshot("1").loaded, true);
  h.update(prompt.id, { sessionUpdate: "tool_call_update", toolCallId: "daemon", status: "completed", rawOutput: { exit_code: 0 } });
  await tick(5);
  assert.equal(h.manager.snapshot("1").loaded, false);
});

test("disabling ACP policy skips both relaxed classification and the consecutive-deny breaker", async t => {
  const h = busySetup(t, { ...AGY_CAPABILITIES, acpPermissionPolicy: false });
  await h.manager.prompt("1", "task");
  for (let n = 1; n <= 3; n++) {
    h.permission(request(h.prompts[0]!.id, n));
    const event = h.events.findLast(e => e.kind === "approval");
    assert.ok(event && event.approval.request.rpcId === n);
    assert.equal(await h.manager.approve("1", event.approval.token, 1), true);
  }
  assert.deepEqual(h.cancelled, []);
  assert.ok(!h.events.some(e => e.kind === "notice" && e.code === "permissionCircuitBreak"));
});

for (const auto of [false, true]) test(`isolated auto approval follows the matrix, not kind (auto=${auto})`, async t => {
  const caps = auto ? AGY_CAPABILITIES : PI_CAPABILITIES;
  const h = busySetup(t, { ...caps, autoApproveIsolatedAutoMode: auto, agyQuirks: !auto });
  const task = h.manager.runIsolatedTask({ id: "job", name: "Job", prompt: "task", mode: "auto", cwd: h.cwd, timeoutSeconds: 10, source: "manual" });
  await until(() => h.prompts.length === 1);
  const prompt = h.prompts[0]!;
  h.permission(request(prompt.id));
  assert.deepEqual(h.permissions, [{ id: 1, outcome: auto ? { outcome: "selected", optionId: "yes" } : { outcome: "cancelled" } }]);
  const fault = "agent executor error: boom";
  assert.equal(classifyExecutorFailureForBackend(h.client.capabilities, fault), auto ? undefined : "unknown");
  assert.equal(isRelayedToolUpdateForBackend(h.client.capabilities, {
    sessionUpdate: "tool_call", toolCallId: "12345678-1234-1234-1234-1234567890ab:sub-1",
  }), !auto);
  h.update(prompt.id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: fault } });
  prompt.resolve({ stopReason: "end_turn" });
  assert.equal((await task).status, auto ? "ok" : "error");
});
