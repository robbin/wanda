import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { busySetup } from "./busy-helpers.js";
import { idleClock } from "./hibernation-helpers.js";
import { setup, until } from "./helpers.js";
import { AgyBackend } from "../src/backend/agy/client.js";
import { BackendRpcError, type PermissionRequest, type SessionUpdate } from "../src/backend/types.js";
import { formatFinalReply } from "../src/telegram/progress-format.js";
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
    const turn = h.manager["runtimes"].get("1")!.tracker.activeTurn!;
    h.update(turn.sessionId, text(fault));
    turn.completedTools = 12; turn.failedTools = 1;
    turn.textTruncated = true; // Classification must precede presentation's appended marker.
    assert.match(turnText(turn), /\[output truncated\]$/);
    h.update(turn.sessionId, { sessionUpdate: "usage_update", used: 95, size: 100 });
    await settle(h);
    const ended = h.events.find(e => e.kind === "turn-end");
    assert.equal(ended?.kind === "turn-end" && ended.outcome, kind === "agy" ? "failed" : "completed");
    assert.equal(turn.failureKind, kind === "agy" ? fault.includes("429") ? "rate_limited" : "unknown" : undefined);
    assert.equal(h.manager.listQueue("1").paused, kind === "agy");
    assert.equal(h.events.some(e => e.kind === "context-warning"), kind === "pi");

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
    for (const run of h.manager["isolatedRunner"].isolated.values()) assert.equal(Object.hasOwn(run, "background"), false);
    if (kind === "agy") for (let i = 0; i < 6; i++) h.update(id, tool(relay + i, "run_command", { rawInput: { command: "same", IsDaemon: true } }));
    assert.equal(h.cancelled.length, 0); assert.equal(h.prompts.length, 1);
    const fault = source === "btw" ? "⚠ quota exceeded" : "⚠ agent executor error: unexpected EOF";
    h.update(id, text(fault)); await settle(h);
    const result = done ? await done : (await until(() => h.events.some(e => e.kind === "bg-done")), h.events.find(e => e.kind === "bg-done")!).result;
    assert.equal(result.status, kind === "agy" ? "error" : "ok");
    assert.equal(result.errorKind, kind === "agy" ? source === "btw" ? "rate_limited" : "unknown" : undefined);
    assert.deepEqual(h.closed, [id]); assert.equal(h.agy.tasks.size, 0);
  });
}
test("agy: a follow-up keeps the original permission card attached to both prompts", async t => {
  const h = busySetup(t);
  await h.manager.prompt("1", "task");
  const id = h.prompts[0]!.id;
  h.update(id, text("Waiting…\n[[send-file:old.txt]]"));
  h.permission(permission(id));
  const a = h.events.find(e => e.kind === "approval")!.approval;
  await h.manager.prompt("1", "follow up");
  assert.equal(h.prompts[1]!.id, id);
  assert.ok(await h.manager.approve("1", a.token, 1));
  await settle(h, 1);
  assert.ok(h.manager.snapshot("1").turn);
  await settle(h, 0);
  const ended = h.events.find(e => e.kind === "turn-end")!;
  assert.equal(ended.turn.turnId, a.turnId);
  assert.equal(ended.outcome, "cancelled");
  assert.equal(ended.turn.terminationReason, "permission_denied");
  assert.equal(turnText(ended.turn), "");
  assert.equal(formatFinalReply(ended.turn, ended.outcome, "en").outbound, undefined);
});

for (const [fault, kind] of [
  ["⚠ Individual quota reached. Resets in 1h.", "rate_limited"],
  ["⚠ agent executor error: 503 unavailable", "overloaded"],
  ['⚠ agent executor error: 402 "gateway_failed"', "payment_required"],
] as const) {
  test(`agy: standalone ${kind} warning after rejection needs no preceding newline`, async t => {
    const h = busySetup(t);
    await h.manager.prompt("1", "task");
    const id = h.prompts[0]!.id;
    h.update(id, text("Waiting…"));
    h.permission(permission(id));
    const a = h.events.find(e => e.kind === "approval")!.approval;
    assert.ok(await h.manager.approve("1", a.token, 1));
    h.update(id, text(fault));
    await settle(h);
    const ended = h.events.find(e => e.kind === "turn-end")!;
    assert.equal(ended.outcome, "failed");
    assert.equal(ended.turn.failureKind, kind);
    assert.equal(ended.retryOffer?.reason, kind);
    assert.equal(ended.turn.terminationReason, undefined);
  });
}

test("agy: the latest denial retains room for executor diagnostics at the text cap", async t => {
  const h = busySetup(t);
  await h.manager.prompt("1", "task");
  const id = h.prompts[0]!.id;
  for (const [i, before] of ["x".repeat(512 * 1024), "Waiting again…"].entries()) {
    h.update(id, text(before));
    h.permission(permission(id, "card-" + i));
    const a = h.events.findLast(e => e.kind === "approval")!.approval;
    assert.ok(await h.manager.approve("1", a.token, 1));
  }
  h.update(id, text("⚠ agent executor error: "));
  h.update(id, text("503 unavailable"));
  assert.ok(h.agy.turns.get(id)!.text.length <= 512 * 1024);
  await settle(h);
  const ended = h.events.find(e => e.kind === "turn-end")!;
  assert.equal(ended.outcome, "failed");
  assert.equal(ended.turn.failureKind, "overloaded");
  assert.equal(ended.retryOffer?.reason, "overloaded");
});

async function deniedTurn(t: Parameters<typeof busySetup>[0]) {
  const h = busySetup(t);
  await h.manager.prompt("1", "task");
  const id = h.prompts[0]!.id;
  h.update(id, text("Waiting for permission…\n[[send-file:old.txt]]"));
  h.update(id, { sessionUpdate: "usage_update" });
  h.update(id, text("[[skill-proposal:12345678]]"));
  h.permission(permission(id));
  const a = h.events.find(e => e.kind === "approval")!.approval;
  assert.ok(await h.manager.approve("1", a.token, 1));
  assert.equal(h.cancelled.length, 0);
  return { h, id };
}

for (const reason of ["end_turn", "cancelled", "max_tokens", "error", "interrupted"]) test(`agy: single rejection then ${reason} retires stale output without delivery or retry`, async t => {
  const { h, id } = await deniedTurn(t);
  h.update(id, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "retry?" } });
  h.update(id, tool("done"));
  h.update(id, text(" \n\u200b\n[[send-file:after.txt]]\n[[skill-proposal:abcdef12]]"));
  if (reason === "error" || reason === "interrupted") {
    if (reason === "error") h.prompts[0]!.reject(new Error("aborted"));
    else h.prompts[0]!.resolve({ stopReason: "end_turn", interrupted: true });
    await until(() => h.events.some(e => e.kind === "turn-end"));
  } else await settle(h, 0, reason);
  const ended = h.events.find(e => e.kind === "turn-end")!;
  assert.equal(ended.outcome, "cancelled");
  assert.equal(ended.turn.terminationReason, "permission_denied");
  assert.equal(ended.turn.cancelSource, "permission");
  assert.equal(ended.retryOffer, undefined);
  assert.equal(turnText(ended.turn), "");
  for (const locale of ["en", "zh"] as const) {
    const reply = formatFinalReply(ended.turn, ended.outcome, locale);
    assert.equal(reply.outbound, undefined);
    assert.deepEqual(reply.proposals.proposalIds, []);
    assert.match(reply.single!.plain, locale === "zh" ? /已拒绝.*停止.*不会自动撤销/ : /denied.*stopped.*not automatically undone/);
    assert.doesNotMatch(reply.single!.plain, /Waiting|send-file|skill-proposal/);
  }
  await h.manager.prompt("1", "new task");
  h.update(id, text("Fresh")); await settle(h, 1);
  assert.equal(h.events.filter(e => e.kind === "turn-end").at(-1)?.outcome, "completed");
});

for (const [code, kind] of [[429, "rate_limited"], [503, "overloaded"]] as const) {
  test(`agy: a ${code} after a single rejection preserves the backend failure and retry offer`, async t => {
    const { h } = await deniedTurn(t);
    h.prompts[0]!.reject(new BackendRpcError(code, kind));
    await until(() => h.events.some(e => e.kind === "turn-end"));
    const ended = h.events.find(e => e.kind === "turn-end")!;
    assert.equal(ended.outcome, "failed");
    assert.equal(ended.turn.failureKind, kind);
    assert.notEqual(ended.turn.terminationReason, "permission_denied");
    assert.equal(ended.retryOffer?.reason, kind);
  });
}

test("agy: a new answer after rejection completes without replaying earlier directives", async t => {
  const { h, id } = await deniedTurn(t);
  h.update(id, text("I skipped the write."));
  h.update(id, { sessionUpdate: "usage_update" });
  h.update(id, text("Nothing else changed."));
  await settle(h);
  const ended = h.events.find(e => e.kind === "turn-end")!;
  assert.equal(ended.outcome, "completed");
  assert.equal(ended.turn.terminationReason, undefined);
  const reply = formatFinalReply(ended.turn, ended.outcome, "en");
  assert.equal(reply.single?.plain, "I skipped the write.\n\nNothing else changed.");
  assert.deepEqual(reply.outbound?.requests, []);
  assert.deepEqual(reply.proposals.proposalIds, []);
});

test("agy: explicit cancellation after one rejection retains user cancellation semantics", async t => {
  const { h } = await deniedTurn(t);
  await h.manager.cancel("1");
  await until(() => h.events.some(e => e.kind === "turn-end"));
  const ended = h.events.find(e => e.kind === "turn-end")!;
  assert.equal(ended.outcome, "cancelled");
  assert.equal(ended.turn.cancelSource, "user");
  assert.equal(ended.turn.terminationReason, undefined);
});

test("agy: a withdrawn request cannot mark a later completion as denied", async t => {
  const h = busySetup(t);
  await h.manager.prompt("1", "task");
  const id = h.prompts[0]!.id;
  h.permission(permission(id));
  const a = h.events.find(e => e.kind === "approval")!.approval;
  h.manager["interactions"].withdraw(id, a.request.rpcId, h.client);
  assert.equal(await h.manager.approve("1", a.token, 1), false);
  await settle(h);
  assert.equal(h.events.find(e => e.kind === "turn-end")!.outcome, "completed");
});

test("non-end_turn and quoted non-limit executor text remain successful", async t => {
  const h = busySetup(t);
  for (const [fault, reason] of [["⚠ agent executor error: broken", "max_tokens"], ["Example: ⚠ agent executor error: broken", "end_turn"], ["```\n⚠ agent executor error: broken\n```", "end_turn"]]) {
    await h.manager.prompt("1", "task"); h.update(h.prompts.at(-1)!.id, text(fault!)); await settle(h, h.prompts.length - 1, reason);
    assert.equal(h.events.filter(e => e.kind === "turn-end").at(-1)?.outcome, "completed");
  }
});
test("AgyBackend drops relayed tool updates, never permission requests or other frames", async t => {
  const client = new AgyBackend(() => { throw new Error("unused"); });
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
  const h = busySetup(t, kind);
  const skill = resolve(h.cwd, ".agents/skills/demo"); mkdirSync(skill, { recursive: true }); writeFileSync(resolve(skill, "SKILL.md"), "---\nname: demo\ndescription: Demo\n---\nworkflow");
  await h.manager.prompt("1", "task"); const turn = h.manager.snapshot("1").turn!;
  h.update(turn.sessionId, tool(relay, "view_file", { status: "failed", rawInput: { Path: resolve(skill, "SKILL.md") } }));
  assert.equal(turn.failedTools, kind === "agy" ? 0 : 1);
  assert.equal(turn.usedSkills.size, kind === "agy" ? 0 : 1);
  h.permission(permission(turn.sessionId, relay));
  const approval = h.events.find(e => e.kind === "approval"); assert.ok(approval?.kind === "approval");
  assert.equal(await h.manager.approve("1", approval.approval.token, 0), true);
  assert.deepEqual(h.permissions, [{ id: relay, outcome: { outcome: "selected", optionId: "yes" } }]);
  assert.equal(h.agy.tasks.get(turn.sessionId)?.size ?? 0, 0);
  await settle(h);
  h.update(turn.sessionId, tool(relay + "late", "invoke_subagent", { status: "in_progress" }));
  assert.equal(h.manager["asyncOutput"].hasActiveTools("1", turn.sessionId), kind === "pi");
  assert.equal(h.agy.tasks.get(turn.sessionId)?.size ?? 0, 0);
});
test("MCP observers preserve fail-closed permission checks and exact request data", async t => {
  const h = busySetup(t);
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
    if (card?.kind === "approval") {
      assert.equal(card.approval.risk?.subreason, "conflicting_input");
      assert.deepEqual(card.approval.request.toolCall.rawInput, {});
      assert.deepEqual(req.toolCall, snapshot);
      await h.manager.approve("1", card.approval.token, 1);
    }
  }
  assert.deepEqual(h.permissions, [{ id: "false", outcome: { outcome: "selected", optionId: "yes" } }, { id: "true", outcome: { outcome: "selected", optionId: "no" } }]);
});

for (const kind of ["agy", "pi"] as const) test(`${kind}: completed launchers block Watch quiet/stall and recovery only on agy`, async t => {
  const h = busySetup(t, kind); await h.manager.prompt("1", "task");
  const id = h.prompts[0]!.id, r = h.manager["runtimes"].get("1")!, watch = h.manager["watch"];
  watch["options"].quietNoticeMs = 1;
  h.update(id, tool("bg"));
  assert.equal(h.manager["runtimes"]["busy"](r), kind === "agy");
  const now = watch["now"](); watch["now"] = () => now + 10; watch.tick();
  assert.equal(h.events.some(e => e.kind === "notice" && e.code === "quietNotice"), kind === "pi");
  await settle(h); await h.manager.prompt("1", "next");
  assert.equal(h.agy.tasks.get(id)?.size ?? 0, 0);
});
const backgroundPermission = (sessionId: string, toolCallId = "daemon", name = "run_command"): PermissionRequest => ({
  ...permission(sessionId, toolCallId), toolCall: { toolCallId, name, kind: "execute", title: name,
    rawInput: name === "swarm" ? { action: "add" } :
      name === "schedule" ? { CronExpression: "* * * * *" } : { CommandLine: "sudo echo test", IsDaemon: true } },
});
for (const state of ["idle", "canceling"] as const) for (const name of ["run_command", "schedule"]) test(`${state} ${name} permission cancellation never creates a background guard`, async t => {
  const h = busySetup(t), tick = idleClock(h.manager);
  if (state === "idle") await h.manager.ensureSession("1");
  else { await h.manager.prompt("1", "task"); h.manager["runtimes"].get("1")!.tracker.cancel(); }
  const id = h.manager.snapshot("1").state.activeSessionId!;
  h.permission(backgroundPermission(id, "denied", name));
  assert.deepEqual(h.permissions, [{ id: "denied", outcome: { outcome: "cancelled" } }]);
  assert.equal(h.events.some(e => e.kind === "approval"), false);
  assert.equal(h.agy.tasks.get(id)?.size ?? 0, 0);
  if (state === "canceling") await settle(h, 0, "cancelled");
  await tick(); assert.equal(h.manager.snapshot("1").loaded, false);
});
for (const name of ["run_command", "schedule", "swarm"]) test(`reject_once ${name}: pending approval blocks work but rejection leaves no ghost guard`, async t => {
  const h = busySetup(t), tick = idleClock(h.manager);
  await h.manager.prompt("1", "task"); const id = h.prompts[0]!.id, r = h.manager["runtimes"].get("1")!;
  const req = backgroundPermission(id, "denied", name);
  h.permission(req);
  const approval = h.events.find(e => e.kind === "approval"); assert.ok(approval?.kind === "approval");
  assert.equal(h.agy.tasks.get(id)?.size, 0);
  assert.equal(r.tracker.activeTurn!.pendingApprovals.size, 1);
  assert.equal(h.manager["runtimes"]["busy"](r), true);
  assert.equal(h.manager["lifecycle"]["canHibernate"]("1", r), false);
  assert.equal(await h.manager.approve("1", approval.approval.token, 1), true);
  assert.equal(r.tracker.activeTurn!.pendingApprovals.size, 0);
  assert.equal(h.agy.tasks.get(id)?.size, 0);
  assert.equal(h.manager["runtimes"]["busy"](r), false);
  assert.equal(h.manager["watch"]["entries"].get(id)?.busy, false);
  await settle(h); await tick(); assert.equal(h.manager.snapshot("1").loaded, false);
});
test("agy: approved swarm add protects sparse completion, but relayed calls never guard the parent", async t => {
  const h = busySetup(t);
  await h.manager.prompt("1", "task");
  const id = h.prompts[0]!.id, tasks = h.agy.tasks.get(id)!;
  for (const toolCallId of [relay, "launch"]) {
    h.permission(backgroundPermission(id, toolCallId, "swarm"));
    const approval = h.events.findLast(e => e.kind === "approval")!.approval;
    assert.equal(tasks.size, 0);
    assert.ok(await h.manager.approve("1", approval.token, 0));
    assert.equal(tasks.has(toolCallId), toolCallId !== relay);
    h.update(id, { sessionUpdate: "tool_call_update", toolCallId, status: "completed", rawOutput: { exit_code: 0 } });
  }
  h.update(id, tool(relay + "-wait", "swarm_wait"));
  h.update(id, tool(relay + "-add", "swarm", { rawInput: { action: "add" } }));
  assert.deepEqual(tasks.counts(), { total: 1, turn: 1, transport: 0 });
  await settle(h);
  await h.manager.prompt("1", "next");
  assert.equal(tasks.size, 0);
});

for (const name of ["swarm", "swarm_wait"]) test(`agy: completed ${name} launcher blocks stall recovery`, async t => {
  const h = setup(t, { stallRecoveryEnabled: true, stallTimeoutMs: 1000 });
  await h.manager.prompt("1", "silent-hold");
  const sessionId = h.manager.snapshot("1").turn!.sessionId;
  const update = tool("launch", name, { rawInput: name === "swarm" ? { action: "add" } : {}, rawOutput: { exit_code: 0 } });
  h.client["receive"]({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });
  const turn = h.client.sessions.turns.get(sessionId)!;
  assert.equal(turn.active.size, 0);
  assert.equal(h.client.sessions.tasks.get(sessionId)!.counts().turn, 1);
  turn.recovery!.tick(Date.now() + 1100);
  assert.equal(h.sent.some(frame => frame.method === "session/cancel"), false);
  assert.equal(h.events.some(e => e.kind === "notice" && e.code === "stallRecovering"), false);
  await h.manager.cancel("1");
});

for (const mode of ["automatic", "manual"] as const) test(`allowed daemon permission protects before Watch activity: ${mode}`, async t => {
  const h = busySetup(t);
  await h.manager.prompt("1", "task"); await h.manager.prompt("2", "another");
  const id = h.prompts[0]!.id, r = h.manager["runtimes"].get("1")!;
  const request = backgroundPermission(id);
  if (mode === "automatic") request.toolCall.rawInput = { CommandLine: "echo safe", IsDaemon: true };
  h.permission(request);
  if (mode !== "automatic") {
    assert.equal(h.agy.tasks.get(id)?.size, 0);
    const approval = h.events.find(e => e.kind === "approval"); assert.ok(approval?.kind === "approval");
    assert.equal(await h.manager.approve("1", approval.approval.token, 0), true);
  }
  assert.deepEqual(h.permissions, [{ id: "daemon", outcome: { outcome: "selected", optionId: "yes" } }]);
  assert.equal(h.agy.tasks.get(id)?.counts().transport, 1);
  assert.equal(h.agy.tasks.get(h.prompts[1]!.id)?.size, 0);
  assert.equal(r.tracker.activeTurn!.pendingApprovals.size, 0);
  assert.equal(h.manager["runtimes"]["busy"](r), true);
  assert.equal(h.manager["watch"]["entries"].get(id)?.busy, true);

  await settle(h); assert.equal(h.manager["lifecycle"]["canHibernate"]("1", r), false);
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
  assert.deepEqual(h.agy.tasks.get(id)?.counts(), kind === "agy" ? { total: 3, turn: 1, transport: 2 } : undefined);
  if (kind === "agy") assert.equal(h.agy.tasks.get(id)!["pending"].get("run_command")?.kind, "command");
});
for (const ending of ["completed", "user", "failed", "unconfirmed", "internal"] as const) test(`background turn release boundary: ${ending}`, async t => {
  const h = busySetup(t); await h.manager.prompt("1", "task");
  const id = h.prompts[0]!.id, r = h.manager["runtimes"].get("1")!;
  h.update(id, tool("bg"));
  if (ending === "completed") await settle(h);
  else if (ending === "failed") { h.prompts[0]!.reject(new Error("offline")); await until(() => !r.tracker.activeTurn); }
  else if (ending === "unconfirmed") {
    h.client.cancel = async () => { h.agy.cancel(id, true); h.prompts[0]!.resolve({ stopReason: "end_turn" }); };
    await h.manager.cancel("1");
  } else if (ending === "user") await h.manager.cancel("1");
  else await h.manager["cancelRuntime"]("1", r);
  assert.equal(h.agy.tasks.get(id)?.size, 1);
  await h.manager.prompt("1", "next");
  assert.equal(h.agy.tasks.get(id)?.size, ending === "completed" || ending === "user" ? 0 : 1);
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
  assert.equal(h.agy.tasks.size, 0);
});
for (const operation of ["new", "resume", "delete", "disconnect", "global-disconnect", "hibernate", "dispose"] as const) test(`background guards cleaned on ${operation}`, async t => {
  const h = busySetup(t); await h.manager.prompt("1", "task"); const id = h.prompts[0]!.id;
  h.update(id, tool("bg")); await settle(h); assert.equal(h.agy.tasks.get(id)?.size, 1);
  if (operation === "new") await h.manager.newSession("1");
  else if (operation === "resume") await h.manager.resumeSession("1", { sessionId: "different", cwd: h.cwd });
  else if (operation === "delete") await h.manager.deleteChat("1");
  else if (operation === "disconnect") h.disconnect(id);
  else if (operation === "global-disconnect") h.disconnect();
  else if (operation === "hibernate") await idleClock(h.manager)();
  else await h.manager.dispose();
  assert.equal(h.agy.tasks.has(id), false);
  h.update(id, tool("late")); assert.equal(h.agy.tasks.has(id), false);
});
