import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { busySetup } from "./busy-helpers.js";
import { idleClock } from "./hibernation-helpers.js";
import { until } from "./helpers.js";
import { RpcAcpClient } from "../src/backend/agy/client.js";
import type { PermissionRequest, SessionUpdate } from "../src/backend/types.js";
import { turnText } from "../src/bridge/session/turn-tracker.js";

const relay = "01234567-89ab-cdef-0123-456789abcdef:call";
const text = (text: string): SessionUpdate => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
const tool = (toolCallId: string, name = "invoke_subagent", extra = {}): SessionUpdate => ({ sessionUpdate: "tool_call", toolCallId, name, status: "completed", ...extra });
const permission = (sessionId: string, toolCallId = "launch"): PermissionRequest => ({ sessionId, rpcId: toolCallId,
  toolCall: { toolCallId, name: "invoke_subagent", kind: "execute", title: "Launch helper", rawInput: {} },
  options: [{ optionId: "yes", name: "Allow", kind: "allow_once" }, { optionId: "no", name: "Reject", kind: "reject_once" }] });
const settle = async (h: ReturnType<typeof busySetup>, index = 0, stopReason = "end_turn") => {
  h.prompts[index]!.resolve({ stopReason }); await new Promise<void>(resolve => setImmediate(resolve));
};

for (const kind of ["agy", "pi"] as const) for (const fault of ["⚠ agent executor error: 429 quota exceeded", "partial output\n⚠ failed to construct executor: unavailable\n"]) {
  test(`${kind} frontend executor failure without fallback: ${fault.includes("429") ? "rate" : "unknown"}`, async t => {
    const h = busySetup(t, kind);
    await h.manager.prompt("1", "task");
    await h.manager.enqueueTask("1", "next task");
    const turn = h.manager.snapshot("1").turn!;
    h.update(turn.sessionId, text(fault));
    turn.completedTools = 12; turn.failedTools = 1;
    turn.textTruncated = true; // Classification must precede presentation's appended marker.
    assert.match(turnText(turn), /\[output truncated\]$/);
    h.update(turn.sessionId, { sessionUpdate: "usage_update", used: 95, size: 100 });
    await settle(h);
    const ended = h.events.find(e => e.kind === "turn-end");
    assert.equal(ended?.kind === "turn-end" && ended.outcome, kind === "agy" ? "failed" : "completed");
    assert.equal(turn.failureKind, kind === "agy" && fault.includes("429") ? "rate_limited" : undefined);
    assert.equal(h.manager.listQueue("1").paused, kind === "agy");
    assert.equal(h.events.some(e => e.kind === "context-warning"), kind === "pi");
    assert.equal(h.events.some(e => e.kind === "skill-nudge"), kind === "pi");
    assert.equal(h.events.some(e => e.kind === "rate-limit-detected"), false);
    assert.equal(h.manager.canRetryLastFailed("1"), false);
    const rows = readdirSync(resolve(h.cwd, "history")).flatMap(file => readFileSync(resolve(h.cwd, "history", file), "utf8").trim().split("\n").map(line => JSON.parse(line)));
    assert.equal(rows.find(row => row.role === "assistant").kind, kind === "agy" ? "partial" : "message");
  });
}
for (const kind of ["agy", "pi"] as const) for (const source of ["cron", "bg", "btw"] as const) {
  test(`${kind} ${source}: executor failure classification and relayed tools isolation`, async t => {
    const h = busySetup(t, kind);
    const done = source === "cron" ? h.manager.runIsolatedTask({ id: "job", name: "Job", prompt: "task", cwd: h.cwd, mode: "full", timeoutSeconds: 10, source: "manual" }) :
      source === "btw" ? h.manager.runSideQuestion("1", "task") : undefined;
    if (source === "bg") h.manager.startBackgroundTask("1", "task");
    await until(() => h.prompts.length > 0);
    const id = h.prompts[0]!.id;
    for (const run of h.manager["isolated"].values()) assert.equal(Object.hasOwn(run, "background"), false);
    if (kind === "agy") for (let i = 0; i < 6; i++) h.update(id, tool(relay + i, "run_command", { rawInput: { command: "same", IsDaemon: true } }));
    assert.equal(h.cancelled.length, 0); assert.equal(h.prompts.length, 1);
    const fault = source === "btw" ? "⚠ quota exceeded" : "⚠ agent executor error: unexpected EOF";
    h.update(id, text(fault)); await settle(h);
    const result = done ? await done : (await until(() => h.events.some(e => e.kind === "bg-done")), h.events.find(e => e.kind === "bg-done")!).result;
    assert.equal(result.status, kind === "agy" ? "error" : "ok");
    assert.equal(result.errorKind, kind === "agy" ? source === "btw" ? "rate_limited" : "unknown" : undefined);
    assert.deepEqual(h.closed, [id]); assert.equal(h.manager["backgroundTasks"].size, 0);
  });
}
test("non-end_turn and quoted non-limit executor text remain successful", async t => {
  const h = busySetup(t);
  for (const [fault, reason] of [["⚠ agent executor error: broken", "max_tokens"], ["Example: ⚠ agent executor error: broken", "end_turn"], ["```\n⚠ agent executor error: broken\n```", "end_turn"]]) {
    await h.manager.prompt("1", "task"); h.update(h.prompts.at(-1)!.id, text(fault!)); await settle(h, h.prompts.length - 1, reason);
    assert.equal(h.events.filter(e => e.kind === "turn-end").at(-1)?.outcome, "completed");
  }
});
test("RpcAcpClient drops relayed tool updates, never permission requests or other frames", async t => {
  const client = new RpcAcpClient(() => { throw new Error("unused"); });
  t.after(() => client.dispose());
  const updates: SessionUpdate[] = [], requests: PermissionRequest[] = [];
  client.onSessionUpdate((_id, update) => updates.push(update)); client.onPermissionRequest(req => requests.push(req));
  for (const sessionUpdate of ["tool_call", "tool_call_update", "agent_message_chunk"]) client["receive"]({ jsonrpc: "2.0", method: "session/update", params: {
    sessionId: "s", update: { sessionUpdate, toolCallId: relay, rawInput: { untouched: true } },
  } });
  client["receive"]({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s", update: tool("ordinary") } });
  const req = permission("s", relay);
  client["receive"]({ jsonrpc: "2.0", id: req.rpcId, method: "session/request_permission", params: req });
  assert.deepEqual(updates.map(u => u.sessionUpdate), ["agent_message_chunk", "tool_call"]);
  assert.deepEqual(requests[0]!.toolCall, req.toolCall);
});
for (const kind of ["agy", "pi"] as const) test(`${kind}: mock relay updates don't pollute foreground or async observers; approvals still work`, async t => {
  const h = busySetup(t, kind); h.manager["config"].permissionPolicy = "strict";
  const skill = resolve(h.cwd, ".agents/skills/demo"); mkdirSync(skill, { recursive: true }); writeFileSync(resolve(skill, "SKILL.md"), "---\nname: demo\ndescription: Demo\n---\nworkflow");
  await h.manager.prompt("1", "task"); const turn = h.manager.snapshot("1").turn!;
  h.update(turn.sessionId, tool(relay, "view_file", { status: "failed", rawInput: { Path: resolve(skill, "SKILL.md") } }));
  assert.equal(turn.failedTools, kind === "agy" ? 0 : 1);
  assert.equal(turn.usedSkills.size, kind === "agy" ? 0 : 1);
  h.permission(permission(turn.sessionId, relay));
  const approval = h.events.find(e => e.kind === "approval"); assert.ok(approval?.kind === "approval");
  assert.equal(await h.manager.approve("1", approval.approval.token, 0), true);
  assert.deepEqual(h.permissions, [{ id: relay, outcome: { outcome: "selected", optionId: "yes" } }]);
  assert.equal(h.manager["backgroundTasks"].get(turn.sessionId)?.size ?? 0, 0);
  await settle(h);
  h.update(turn.sessionId, tool(relay + "late", "invoke_subagent", { status: "in_progress" }));
  assert.equal(h.manager["asyncOutput"].hasActiveTools("1", turn.sessionId), kind === "pi");
  assert.equal(h.manager["backgroundTasks"].get(turn.sessionId)?.size ?? 0, 0);
});
test("MCP observers preserve fail-closed permission checks and exact request data", async t => {
  const h = busySetup(t); h.manager["config"].permissionPolicy = "strict";
  await h.manager.prompt("1", "task"); const id = h.prompts[0]!.id;
  for (const conflicting of [false, true]) {
    const call = { toolCallId: String(conflicting), name: "call_mcp_tool", kind: "execute", title: "MCP Tool memory_read",
      rawInput: { ServerName: "wanda-brain", ToolName: "memory_read", Arguments: {} },
      ...(conflicting ? { args: { ServerName: "other", ToolName: "memory_read", Arguments: {} } } : {}) };
    const snapshot = structuredClone(call);
    h.update(id, { sessionUpdate: "tool_call", ...call });
    const req = { ...permission(id), rpcId: String(conflicting), toolCall: call };
    h.permission(req);
    assert.deepEqual(call, snapshot);
    const card = h.events.find(e => e.kind === "approval" && e.approval.request.rpcId === req.rpcId);
    assert.equal(!!card, conflicting);
    if (card?.kind === "approval") { assert.equal(card.approval.request, req); await h.manager.approve("1", card.approval.token, 1); }
  }
  assert.deepEqual(h.permissions, [{ id: "false", outcome: { outcome: "selected", optionId: "yes" } }, { id: "true", outcome: { outcome: "selected", optionId: "no" } }]);
});

for (const kind of ["agy", "pi"] as const) test(`${kind}: completed launchers block Watch quiet/stall and recovery only on agy`, async t => {
  const h = busySetup(t, kind); await h.manager.prompt("1", "task");
  const id = h.prompts[0]!.id, r = h.manager["runtimes"].get("1")!, watch = h.manager["watch"];
  watch["options"].quietNoticeMs = 1; watch["options"].stallTimeoutMs = 1;
  h.update(id, tool("bg"));
  assert.equal(h.manager["busy"](r), kind === "agy");
  assert.equal(!!h.manager["recoveryRuntime"]("1", id), kind === "pi");
  const now = watch["now"](); watch["now"] = () => now + 10; watch.tick();
  assert.equal(h.events.some(e => e.kind === "notice" && e.code === "quietNotice"), kind === "pi");
  await settle(h); await h.manager.prompt("1", "next");
  assert.equal(h.manager["backgroundTasks"].get(id)?.size ?? 0, 0);
});
const backgroundPermission = (sessionId: string, toolCallId = "daemon", name = "run_command"): PermissionRequest => ({
  ...permission(sessionId, toolCallId), toolCall: { toolCallId, name, kind: "execute", title: name,
    rawInput: name === "schedule" ? { CronExpression: "* * * * *" } : { CommandLine: "echo safe", IsDaemon: true } },
});
for (const state of ["idle", "canceling"] as const) for (const name of ["run_command", "schedule"]) test(`${state} ${name} permission cancellation never creates a background guard`, async t => {
  const h = busySetup(t), tick = idleClock(h.manager);
  if (state === "idle") await h.manager.ensureSession("1");
  else { await h.manager.prompt("1", "task"); h.manager["runtimes"].get("1")!.tracker.cancel(); }
  const id = h.manager.snapshot("1").state.activeSessionId!;
  h.permission(backgroundPermission(id, "denied", name));
  assert.deepEqual(h.permissions, [{ id: "denied", outcome: { outcome: "cancelled" } }]);
  assert.equal(h.events.some(e => e.kind === "approval"), false);
  assert.equal(h.manager["backgroundTasks"].get(id)?.size ?? 0, 0);
  if (state === "canceling") await settle(h, 0, "cancelled");
  await tick(); assert.equal(h.manager.snapshot("1").loaded, false);
});
for (const rejected of ["reject_once", "reject_always"] as const) for (const name of ["run_command", "schedule"]) test(`${rejected} ${name}: pending approval blocks work but rejection leaves no ghost guard`, async t => {
  const h = busySetup(t), tick = idleClock(h.manager); h.manager["config"].permissionPolicy = "strict";
  await h.manager.prompt("1", "task"); const id = h.prompts[0]!.id, r = h.manager["runtimes"].get("1")!;
  const req = backgroundPermission(id, "denied", name); req.options[1]!.kind = rejected;
  h.permission(req);
  const approval = h.events.find(e => e.kind === "approval"); assert.ok(approval?.kind === "approval");
  assert.equal(h.manager["backgroundTasks"].get(id)?.size, 0);
  assert.equal(r.tracker.activeTurn!.pendingApprovals.size, 1);
  assert.equal(h.manager["busy"](r), true);
  assert.equal(h.manager["recoveryRuntime"]("1", id), undefined);
  assert.equal(h.manager["canHibernate"]("1", r), false);
  assert.equal(await h.manager.approve("1", approval.approval.token, 1), true);
  assert.equal(r.tracker.activeTurn!.pendingApprovals.size, 0);
  assert.equal(h.manager["backgroundTasks"].get(id)?.size, 0);
  assert.equal(h.manager["busy"](r), false);
  assert.equal(h.manager["watch"]["entries"].get(id)?.busy, false);
  assert.equal(h.manager["recoveryRuntime"]("1", id), r);
  await settle(h); await tick(); assert.equal(h.manager.snapshot("1").loaded, false);
});
for (const mode of ["automatic", "manual", "session"] as const) test(`allowed daemon permission protects before Watch activity: ${mode}`, async t => {
  const h = busySetup(t); h.manager["config"].permissionPolicy = mode === "automatic" ? "relaxed" : "strict";
  await h.manager.prompt("1", "task"); await h.manager.prompt("2", "another");
  const id = h.prompts[0]!.id, r = h.manager["runtimes"].get("1")!;
  h.permission(backgroundPermission(id));
  if (mode !== "automatic") {
    assert.equal(h.manager["backgroundTasks"].get(id)?.size, 0);
    const approval = h.events.find(e => e.kind === "approval"); assert.ok(approval?.kind === "approval");
    assert.equal(mode === "manual" ? await h.manager.approve("1", approval.approval.token, 0) :
      await h.manager.approveSession("1", approval.approval.token), true);
  }
  assert.deepEqual(h.permissions, [{ id: "daemon", outcome: { outcome: "selected", optionId: "yes" } }]);
  assert.equal(h.manager["backgroundTasks"].get(id)?.counts().transport, 1);
  assert.equal(h.manager["backgroundTasks"].get(h.prompts[1]!.id)?.size, 0);
  assert.equal(r.tracker.activeTurn!.pendingApprovals.size, 0);
  assert.equal(h.manager["busy"](r), true);
  assert.equal(h.manager["watch"]["entries"].get(id)?.busy, true);
  if (mode === "session") {
    h.update(id, { sessionUpdate: "tool_call_update", toolCallId: "daemon", status: "completed", rawOutput: { exit_code: 0 } });
    assert.equal(h.manager["backgroundTasks"].get(id)?.size, 0);
    h.permission(backgroundPermission(id, "next-daemon"));
    assert.equal(h.events.filter(e => e.kind === "approval").length, 1, "session grant auto-allows without another card");
    assert.equal(h.manager["backgroundTasks"].get(id)?.counts().transport, 1);
    assert.equal(h.manager["watch"]["entries"].get(id)?.busy, true);
  }
  await settle(h); assert.equal(h.manager["canHibernate"]("1", r), false);
});
for (const kind of ["agy", "pi"] as const) test(`${kind}: exact background tool titles supply missing names without overriding explicit names`, async t => {
  const h = busySetup(t, kind); await h.manager.prompt("1", "task"); const id = h.prompts[0]!.id;
  for (const title of ["run_command", "invoke_subagent", "schedule"]) {
    const update = { sessionUpdate: "tool_call", toolCallId: title, title, status: "completed",
      rawInput: title === "run_command" ? { IsDaemon: true } : title === "schedule" ? { CronExpression: "* * * * *" } : {} };
    const original = structuredClone(update); h.update(id, update); assert.deepEqual(update, original);
  }
  for (const title of ["invoke_subagent ", "schedule daily", "Call invoke_subagent"]) h.update(id, {
    sessionUpdate: "tool_call", toolCallId: title, title, status: "completed", rawInput: {},
  });
  h.update(id, tool("explicit", "read_file", { title: "run_command", rawInput: { IsDaemon: true } }));
  assert.deepEqual(h.manager["backgroundTasks"].get(id)?.counts(), kind === "agy" ? { total: 3, turn: 1, transport: 2 } : undefined);
  if (kind === "agy") assert.equal(h.manager["backgroundTasks"].get(id)!["pending"].get("run_command")?.kind, "command");
});
for (const ending of ["completed", "user", "recovery", "failed", "unconfirmed", "internal"] as const) test(`background turn release boundary: ${ending}`, async t => {
  const h = busySetup(t); await h.manager.prompt("1", "task");
  const id = h.prompts[0]!.id, r = h.manager["runtimes"].get("1")!;
  h.update(id, tool("bg"));
  if (ending === "completed") await settle(h);
  else if (ending === "failed") { h.prompts[0]!.reject(new Error("offline")); await until(() => !r.tracker.activeTurn); }
  else if (ending === "unconfirmed") {
    h.client.cancel = async () => { h.prompts[0]!.resolve({ stopReason: "end_turn" }); };
    await h.manager.cancel("1");
  } else if (ending === "user") await h.manager.cancel("1");
  else await h.manager["cancelRuntime"]("1", r, ending === "recovery" ? "recovery" : undefined);
  assert.equal(h.manager["backgroundTasks"].get(id)?.size, 1);
  await h.manager.prompt("1", "next");
  assert.equal(h.manager["backgroundTasks"].get(id)?.size, ending === "completed" || ending === "user" ? 0 : 1);
});
test("real Recovery refuses to continue when background evidence arrives during cancellation", async t => {
  const h = busySetup(t); await h.manager.prompt("1", "task"); const id = h.prompts[0]!.id;
  const recovery = h.manager["recovery"]; recovery["enabled"] = true; recovery["base"] = 0;
  h.client.cancel = async () => {
    h.update(id, tool("late-launch"));
    h.prompts[0]!.resolve({ stopReason: "cancelled" });
  };
  recovery.stall("1", id);
  await until(() => h.events.some(e => e.kind === "notice" && e.code === "stallAborted"));
  assert.equal(h.prompts.length, 1);
  assert.equal(h.manager["backgroundTasks"].get(id)?.size, 1);
  await h.manager.prompt("1", "next");
  assert.equal(h.manager["backgroundTasks"].get(id)?.size, 1);
});
test("Recovery cancellation stays unsafe even after user invalidates the recovery chain", async t => {
  const h = busySetup(t); await h.manager.prompt("1", "task"); const id = h.prompts[0]!.id, r = h.manager["runtimes"].get("1")!;
  h.client.cancel = async () => {};
  const cancelled = h.manager["cancelRuntime"]("1", r, "recovery");
  h.update(id, tool("late-launch"));
  h.manager.userInput("1");
  h.prompts[0]!.resolve({ stopReason: "cancelled" }); await cancelled;
  await h.manager.prompt("1", "next"); assert.equal(h.manager["backgroundTasks"].get(id)?.size, 1);
});
for (const kind of ["agy", "pi"] as const) test(`${kind}: persistent tasks block hibernation until terminal exit`, async t => {
  const h = busySetup(t, kind), tick = idleClock(h.manager);
  await h.manager.prompt("1", "task"); const id = h.prompts[0]!.id;
  h.update(id, tool("daemon", "run_command", { rawInput: { IsDaemon: true } })); await settle(h); await tick(5);
  assert.equal(h.manager.snapshot("1").loaded, kind === "agy");
  if (kind === "agy") {
    h.update(id, { sessionUpdate: "tool_call_update", toolCallId: "daemon", status: "completed", rawOutput: { exit_code: 0 } });
    await tick(5); assert.equal(h.manager.snapshot("1").loaded, false);
  }
  assert.equal(h.manager["backgroundTasks"].size, 0);
});
for (const operation of ["new", "resume", "delete", "disconnect", "global-disconnect", "hibernate", "dispose"] as const) test(`background guards cleaned on ${operation}`, async t => {
  const h = busySetup(t); await h.manager.prompt("1", "task"); const id = h.prompts[0]!.id;
  h.update(id, tool("bg")); await settle(h); assert.equal(h.manager["backgroundTasks"].get(id)?.size, 1);
  if (operation === "new") await h.manager.newSession("1");
  else if (operation === "resume") await h.manager.resumeSession("1", { sessionId: "different", cwd: h.cwd });
  else if (operation === "delete") await h.manager.deleteChat("1");
  else if (operation === "disconnect") h.disconnect(id);
  else if (operation === "global-disconnect") h.disconnect();
  else if (operation === "hibernate") await idleClock(h.manager)();
  else await h.manager.dispose();
  assert.equal(h.manager["backgroundTasks"].has(id), false);
  h.update(id, tool("late")); assert.equal(h.manager["backgroundTasks"].has(id), false);
});
