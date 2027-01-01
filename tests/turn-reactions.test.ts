import test from "node:test";
import assert from "node:assert/strict";
import { queryHistory, scanHistory, syncHistoryIndex } from "../src/bridge/memory/history.js";
import { parseAgentOutput, resolveTurnReaction, turnReactionContext, turnText } from "../src/core-runtime.js";
import { formatFinalReply } from "../src/telegram/progress-format.js";
import { busySetup } from "./busy-helpers.js";
import { until } from "./fixture-helpers.js";

test("a pure reaction after a permission denial cannot replace a substantive reply", async t => {
  const h = busySetup(t);
  await h.manager.newSession("1");
  const r = h.manager["runtimes"].get("1")!;
  const turn = r.tracker.register(r.state.activeSessionId!, 1);
  turn.currentSegmentText = "Waiting for approval";
  r.tracker.permissionDenied();
  turn.currentSegmentText = "[[react:👍]]";
  r.tracker.settle(1);
  const end = h.events.find(e => e.kind === "turn-end")!;
  assert.equal(end.outcome, "cancelled");
  assert.equal(end.turn.terminationReason, "permission_denied");
  assert.equal(turnText(end.turn), "");
  assert.deepEqual(scanHistory(h.manager.memoryOptions()).rows, []);
});

for (const backend of ["agy", "pi"] as const) test(`${backend}: a denied approval permits an alternative answer but not a reaction`, async t => {
  const h = busySetup(t, backend);
  await h.manager.prompt("1", "task");
  const { id: sessionId, resolve } = h.prompts[0]!;
  h.permission({ sessionId, rpcId: "request", toolCall: { name: "write", kind: "edit", title: "Edit file", rawInput: {} },
    options: [{ optionId: "yes", name: "Allow", kind: "allow_once" }, { optionId: "no", name: "Deny", kind: "reject_once" }] });
  const approval = h.events.find(e => e.kind === "approval")!.approval;
  assert.ok(await h.manager.approve("1", approval.token, 1));
  h.update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "I skipped the write.\n[[react:👍]]" } });
  resolve({ stopReason: "end_turn" });
  await until(() => h.events.some(e => e.kind === "turn-end"));
  const { turn, origin, outcome } = h.events.find(e => e.kind === "turn-end")!;
  assert.equal(outcome, "completed"); assert.equal(turn.terminationReason, undefined);
  assert.equal(turn.hadPermissionDenial, true); assert.equal(turn.hadToolCalls, false); assert.equal(turn.replayRisk, false);
  const reply = formatFinalReply(turn, outcome, "en", undefined, origin);
  assert.equal(reply.reaction, undefined); assert.equal(reply.single?.plain.trim(), "I skipped the write.");
  const rows = scanHistory(h.manager.memoryOptions()).rows.filter(row => row.role === "assistant");
  assert.deepEqual(rows.map(row => row.text.trim()), ["I skipped the write."]);
});

for (const reason of ["cancel-completed", "interrupted", "max_tokens"] as const) test(`${reason}: a completed turn cannot display or archive a reaction`, async t => {
  const h = busySetup(t, reason === "cancel-completed" ? "pi" : "agy");
  await h.manager.prompt("1", "task");
  const prompt = h.prompts[0]!;
  h.update(prompt.id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "[[react:👍]]" } });
  prompt.resolve({ stopReason: reason === "max_tokens" ? reason : "end_turn", interrupted: reason === "interrupted" });
  // The cancel request sets its source synchronously, but the resolved prompt wins the control queue race.
  if (reason === "cancel-completed") await h.manager.cancel("1");
  await until(() => h.events.some(e => e.kind === "turn-end"));
  const { turn, origin, outcome } = h.events.find(e => e.kind === "turn-end")!;
  assert.equal(outcome, "completed");
  assert.equal(turn.cancelSource, reason === "cancel-completed" ? "user" : reason === "interrupted" ? "lifecycle" : undefined);
  assert.equal(!!turn.abnormalStop, reason !== "cancel-completed");
  const context = turnReactionContext(turn, origin, outcome);
  assert.equal(resolveTurnReaction(parseAgentOutput(turnText(turn)), context).invalidReactionOnly, true);
  assert.equal(formatFinalReply(turn, outcome, "en", undefined, origin).reaction, undefined);
  assert.deepEqual(scanHistory(h.manager.memoryOptions()).rows.filter(row => row.role === "assistant"), []);
});

test("completed interactive reactions survive a v2 history index rebuild and emoji search", async t => {
  const h = busySetup(t);
  await h.manager.newSession("1");
  const r = h.manager["runtimes"].get("1")!;
  for (const text of ["[[react:👍]]\n[[react:❤️]]", "[[react:🔥]]\nClean body", "[[react:😂]]"]) {
    r.tracker.register(r.state.activeSessionId!, 1).currentSegmentText = text;
    r.tracker.settle(1);
  }
  const options = h.manager.memoryOptions();
  assert.ok(syncHistoryIndex(options, true));
  const { rows } = scanHistory(options);
  assert.deepEqual(rows.map(row => row.text), ["😂", "Clean body", "❤️"]);
  assert.ok(rows.every(row => row.v === 2 && row.origin === "interactive" && row.kind === "message" && row.role === "assistant"));
  const result = queryHistory(options, { query: "❤", chatKey: "1" });
  assert.equal(result.kind, "ok");
  assert.deepEqual(result.messages?.map(message => message.text), ["❤️"]);
});

test("background delivery keeps file requests but neither delivers nor archives reactions", async t => {
  const h = busySetup(t);
  const task = h.manager.startBackgroundTask("1", "report");
  await until(() => h.prompts.length === 1);
  const prompt = h.prompts[0]!;
  h.update(prompt.id, { sessionUpdate: "agent_message_chunk", content: {
    type: "text", text: "[[react:👍]]\n[[send-file:report.txt]]\nDone",
  } });
  prompt.resolve({ stopReason: "end_turn" });
  await until(() => h.events.some(e => e.kind === "bg-done"));
  assert.equal(h.events.find(e => e.kind === "bg-done")!.result.text, "[[send-file:report.txt]]\nDone");
  const row = scanHistory(h.manager.memoryOptions()).rows.find(r => r.role === "assistant")!;
  assert.equal(row.origin, "background");
  assert.equal(row.text, `[bg #${task.id}] ok\nDone`);
});

for (const scenario of ["completed", "unsettled", "approval only", "write"] as const)
  test(`mixed reactions after tools: ${scenario} agrees before cleanup and at turn-end`, async t => {
    const h = busySetup(t);
    await h.manager.newSession("1");
    const { tracker, state } = h.manager["runtimes"].get("1")!;
    const turn = tracker.register(state.activeSessionId!, 1);
    if (scenario === "approval only") tracker.approvedTool({ name: "view_file" });
    else {
      tracker.update({ sessionUpdate: "tool_call", toolCallId: "first", name: scenario === "write" ? "write_file" : "view_file", status: "completed" });
      if (scenario === "unsettled") tracker.update({ sessionUpdate: "tool_call", toolCallId: "pending", name: "view_file" });
    }
    turn.currentSegmentText = "Good morning!\n[[react:☕]]";
    assert.equal(turn.replayRisk, scenario === "write");
    assert.equal(turn.completedTools, scenario === "approval only" ? 0 : 1);
    assert.equal(turn.activeTools.size, scenario === "unsettled" ? 1 : 0);
    const parsed = parseAgentOutput(turnText(turn));
    const before = resolveTurnReaction(parsed, turnReactionContext(turn, "interactive", "completed"));
    assert.equal(before.reaction, scenario === "completed" ? "☕" : undefined);
    tracker.settle(1);

    const end = h.events.find(e => e.kind === "turn-end")!;
    assert.equal(end.turn.activeTools.size, 0);
    assert.equal(!!end.turn.hadUnsettledTools, scenario === "unsettled");
    const context = turnReactionContext(end.turn, end.origin, end.outcome);
    assert.ok(context.toolCount > 0);
    assert.equal(context.readOnlyTools, scenario === "completed");
    assert.deepEqual(resolveTurnReaction(parseAgentOutput(turnText(end.turn)), context), before);
    const reply = formatFinalReply(end.turn, end.outcome, "en", undefined, end.origin);
    assert.equal(reply.reaction, before.reaction);
    assert.equal(reply.single?.plain.trim(), "Good morning!");
    assert.deepEqual(scanHistory(h.manager.memoryOptions()).rows.map(row => row.text.trim()), [before.displayText.trim()]);
  });

test("internal, interrupted and tool-using turns never archive a pure reaction", async t => {
  const h = busySetup(t);
  await h.manager.newSession("1");
  const r = h.manager["runtimes"].get("1")!;
  const start = () => {
    const turn = r.tracker.register(r.state.activeSessionId!, 1);
    turn.currentSegmentText = "[[react:👍]]";
    return turn;
  };
  for (const origin of ["review", "memory_consolidation", "scheduled", "background"] as const) {
    r.archiveOrigin = origin;
    start(); r.tracker.settle(1);
  }
  r.archiveOrigin = "interactive";
  start(); r.tracker.settle(1, true);
  start(); r.tracker.settle(1, false, true);
  start().terminationReason = "permission_denied"; r.tracker.settle(1);
  start().activeTools.set("pending", { title: "Read", status: "pending" }); r.tracker.settle(1);
  const end = h.events.findLast(e => e.kind === "turn-end")!;
  assert.equal(end.turn.activeTools.size, 0);
  assert.equal(end.turn.hadToolCalls, true);
  for (const key of ["completedTools", "failedTools", "cancelledTools", "launchedAgents", "steerCount"] as const) {
    start()[key] = 1; r.tracker.settle(1);
  }
  start().hadToolCalls = true; r.tracker.settle(1);
  start().currentSegmentText += "\nPartial"; r.tracker.settle(1, true);
  const { rows } = scanHistory(h.manager.memoryOptions());
  assert.deepEqual(rows.map(row => [row.kind, row.text]), [["partial", "Partial"]]);
});
