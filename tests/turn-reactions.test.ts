import test from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { PromptResult } from "../src/backend/types.js";
import { scanHistory, syncHistoryIndex } from "../src/bridge/memory/history.js";
import { MEMORY_FLUSH_PROMPT, parseAgentOutput, queryHistory, resolveTurnReaction, turnReactionContext, turnText } from "../src/core-runtime.js";
import { normalizeCapabilityPolicy } from "../src/policy/capability-policy.js";
import { formatFinalReply } from "../src/telegram/progress-format.js";
import { busySetup } from "./busy-helpers.js";
import { deferred, until } from "./fixture-helpers.js";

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

for (const pure of [true, false]) test(`turn-end anchors identify the archived ${pure ? "pure" : "mixed"} reaction and its user message`, async t => {
  const h = busySetup(t);
  await h.manager.prompt("1", "Hello");
  const prompt = h.prompts[0]!;
  const reaction = "👩🏽‍💻";
  h.update(prompt.id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `[[react:${reaction}]]${pure ? "" : "\nHi"}` } });
  prompt.resolve({ stopReason: "end_turn" });
  await until(() => h.events.some(e => e.kind === "turn-end"));
  const end = h.events.find(e => e.kind === "turn-end")!;
  assert.ok(end.archiveId && end.userArchiveId && end.archiveId !== end.userArchiveId);
  assert.equal(end.turn.userArchiveId, end.userArchiveId);
  const options = h.manager.memoryOptions();
  assert.ok(syncHistoryIndex(options, true));
  const result = queryHistory(options, { sessionId: prompt.id, anchor: end.archiveId, window: 1 });
  assert.equal(result.kind, "ok");
  const [user, assistant] = result.messages!;
  assert.equal(user!.anchor, end.userArchiveId);
  assert.equal(user!.text, "Hello");
  assert.equal(assistant!.anchor, end.archiveId);
  assert.equal(assistant!.reactionTarget, user!.anchor);
  assert.equal(assistant!.reaction, reaction);
  assert.equal(assistant!.reactionOnly, pure ? true : undefined);
  assert.equal(assistant!.text, pure ? reaction : "Hi");
});

for (const backend of ["agy", "pi"] as const) test(`${backend}: attached steering input never replaces the original user anchor`, async t => {
  const h = busySetup(t, backend);
  await h.manager.prompt("1", "First");
  const first = h.manager.snapshot("1").turn!.userArchiveId;
  assert.ok(first);
  await h.manager.prompt("1", "Second");
  const text = "Reply\n[[react:👍]]";
  h.update(h.prompts[0]!.id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
  for (const prompt of h.prompts) prompt.resolve({ stopReason: "end_turn" });
  await until(() => h.events.some(e => e.kind === "turn-end"));
  const end = h.events.find(e => e.kind === "turn-end")!;
  assert.equal(end.turn.steerCount, 1);
  assert.equal(end.userArchiveId, first);
  const { rows } = scanHistory(h.manager.memoryOptions());
  assert.equal(rows.find(r => r.text === "First")!.id, first);
  assert.notEqual(rows.find(r => r.text === "Second")!.id, first);
  const reply = rows.find(r => r.role === "assistant")!;
  assert.equal(reply.id, end.archiveId);
  assert.equal(reply.reaction, undefined);
  assert.equal(reply.reactionTarget, undefined);
});

test("a native steer starting a new turn after settlement owns a fresh user anchor", async t => {
  const h = busySetup(t, "pi"), next = deferred<PromptResult>();
  await h.manager.prompt("1", "First");
  const prompt = h.prompts[0]!;
  h.client.steer = async () => {
    prompt.resolve({ stopReason: "end_turn" });
    await until(() => h.events.some(e => e.kind === "turn-end"));
    return { status: "delivered", disposition: "started", rpcId: 2, promise: next.promise };
  };
  await h.manager.prompt("1", "Second");
  h.update(prompt.id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "[[react:❤️‍🔥]]" } });
  next.resolve({ stopReason: "end_turn" });
  await until(() => h.events.filter(e => e.kind === "turn-end").length === 2);
  const [first, second] = h.events.filter(e => e.kind === "turn-end");
  const { rows } = scanHistory(h.manager.memoryOptions());
  assert.equal(first!.userArchiveId, rows.find(r => r.text === "First")!.id);
  assert.equal(first!.archiveId, undefined);
  assert.equal(second!.userArchiveId, rows.find(r => r.text === "Second")!.id);
  assert.notEqual(first!.userArchiveId, second!.userArchiveId);
  const reply = rows.find(r => r.id === second!.archiveId)!;
  assert.equal(reply.reactionTarget, second!.userArchiveId);
  assert.equal(reply.reaction, "❤️‍🔥");
  assert.equal(reply.reactionOnly, true);
});

for (const disposition of ["started", "queued"] as const)
  test(`Pi steer during a memory flush: ${disposition} preserves the correct archive policy`, async t => {
    const h = busySetup(t, "pi"), next = deferred<PromptResult>();
    await h.manager.prompt("1", "First");
    h.prompts[0]!.resolve({ stopReason: "end_turn" });
    await until(() => !h.manager.snapshot("1").turn);
    const compact = h.manager.compact("1");
    await until(() => h.prompts.length === 2);
    const flush = h.prompts[1]!;
    assert.equal(flush.text, MEMORY_FLUSH_PROMPT);
    h.client.steer = async () => {
      if (disposition === "queued") return { status: "delivered", disposition };
      flush.resolve({ stopReason: "end_turn" });
      await until(() => !h.manager.snapshot("1").turn);
      return { status: "delivered", disposition, rpcId: 3, promise: next.promise };
    };
    await h.manager.prompt("1", "Second");
    h.update(flush.id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello\n[[react:👍]]" } });
    (disposition === "started" ? next : flush).resolve({ stopReason: "end_turn" });
    await compact;
    await until(() => !h.manager.snapshot("1").turn);
    const end = h.events.findLast(e => e.kind === "turn-end")!;
    const { rows } = scanHistory(h.manager.memoryOptions());
    const user = rows.find(r => r.text === "Second")!;
    assert.equal(user.origin, "interactive");
    const reply = rows.find(r => r.role === "assistant");
    if (disposition === "queued") {
      assert.equal(end.origin, "memory_consolidation");
      assert.equal(end.userArchiveId, undefined);
      assert.equal(end.archiveId, undefined);
      assert.equal(reply, undefined);
      return;
    }
    assert.equal(end.origin, "interactive");
    assert.ok(end.archiveId && end.userArchiveId);
    assert.equal(end.userArchiveId, user.id);
    assert.equal(reply?.id, end.archiveId);
    assert.equal(reply.origin, "interactive");
    assert.equal(reply.reactionTarget, end.userArchiveId);
    assert.equal(reply.reaction, "👍");
    assert.equal(formatFinalReply(end.turn, end.outcome, "en", undefined, end.origin).reaction, "👍");
  });

for (const mode of ["disabled", "failed", "empty input", "empty output"]) test(`turn-end only exposes successful archive IDs: ${mode}`, async t => {
  const h = busySetup(t);
  if (mode === "disabled") h.manager["config"].historyArchiveEnabled = false;
  if (mode === "failed") writeFileSync(resolve(h.cwd, "history"), "not a directory");
  await h.manager.prompt("1", "Hello", mode === "empty input" ? " " : undefined);
  const prompt = h.prompts[0]!;
  h.update(prompt.id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: mode === "empty output" ? " " : "[[react:👍]]" } });
  prompt.resolve({ stopReason: "end_turn" });
  await until(() => h.events.some(e => e.kind === "turn-end"));
  const end = h.events.find(e => e.kind === "turn-end")!;
  assert.equal("userArchiveId" in end, mode === "empty output");
  assert.equal("archiveId" in end, mode === "empty input");
  const { rows } = scanHistory(h.manager.memoryOptions());
  assert.equal(end.userArchiveId, rows.find(r => r.role === "user")?.id);
  assert.equal(end.archiveId, rows.find(r => r.role === "assistant")?.id);
  assert.ok(rows.every(r => !("reactionTarget" in r)));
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

test("default-ignorable marks cannot create an assistant archive or reaction after a read", async t => {
  const h = busySetup(t);
  await h.manager.newSession("1");
  const { tracker, state } = h.manager["runtimes"].get("1")!;
  for (const suffix of ["\u034F", "\uFE0F", "\u034F\uFE0F\u200D"]) {
    const turn = tracker.register(state.activeSessionId!, 1);
    tracker.update({ sessionUpdate: "tool_call", toolCallId: "read", name: "view_file", status: "completed" });
    turn.currentSegmentText = "[[react:👍]]\n" + suffix;
    tracker.settle(1);
    const end = h.events.findLast(e => e.kind === "turn-end")!;
    assert.equal(turnReactionContext(end.turn, end.origin, end.outcome).readOnlyTools, true);
    assert.equal(end.archiveId, undefined);
    assert.equal(formatFinalReply(end.turn, end.outcome, "en", undefined, end.origin).reaction, undefined);
  }
  assert.deepEqual(scanHistory(h.manager.memoryOptions()).rows, []);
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
    const rows = scanHistory(h.manager.memoryOptions()).rows;
    assert.deepEqual(rows.map(row => row.text.trim()), [before.displayText.trim()]);
    assert.equal(rows[0]!.reaction, before.reaction);
  });

test("read-only declarations intersect the inherited backend policy before the first chat opens", async t => {
  const readOnlyTools = ["lookup", "excluded"];
  const clientPolicy = normalizeCapabilityPolicy({ allowedTools: ["lookup", "late"] });
  const h = busySetup(t, "pi", { readOnlyTools, clientPolicy });
  readOnlyTools.splice(0, 2, "late");
  assert.equal(h.client.capabilityPolicy, clientPolicy);
  for (const name of ["lookup", "excluded", "late"]) {
    await h.manager.prompt("1", name);
    const prompt = h.prompts.at(-1)!;
    h.update(prompt.id, { sessionUpdate: "tool_call", name, toolCallId: name });
    h.update(prompt.id, { sessionUpdate: "tool_call_update", status: "completed", toolCallId: name });
    h.update(prompt.id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Found it!\n[[react:☕]]" } });
    prompt.resolve({ stopReason: "end_turn" });
    await until(() => h.events.filter(e => e.kind === "turn-end").length === h.prompts.length);
    const end = h.events.findLast(e => e.kind === "turn-end")!;
    assert.equal(end.turn.replayRisk, name !== "lookup");
    assert.equal(formatFinalReply(end.turn, end.outcome, "en", undefined, end.origin).reaction, name === "lookup" ? "☕" : undefined);
    assert.equal(scanHistory(h.manager.memoryOptions()).rows.find(r => r.id === end.archiveId)!.reaction, name === "lookup" ? "☕" : undefined);
  }
});

for (const backend of ["pi", "claude"] as const) test(`${backend}: only settled, successful reads admit mixed replies`, async t => {
  const clientPolicy = normalizeCapabilityPolicy({ filesystem: { enforceRoots: true, allowedRoots: ["/work"] } });
  const h = busySetup(t, backend, { readOnlyTools: ["lookup"], clientPolicy });
  await h.manager.newSession("1");
  const { tracker, state } = h.manager["runtimes"].get("1")!;
  const prefix = backend === "pi" ? "mcp__wanda_fs__" : "mcp__wanda-fs__";
  const sessionId = state.activeSessionId!;
  let mounted: string | undefined;
  h.client.hasSandboxedFs = id => id === mounted;
  for (const status of ["unmounted", "completed", "failed", "cancelled", "pending", "write", "conflict", "detached"]) {
    mounted = status === "unmounted" ? undefined : status === "detached" ? "other" : sessionId;
    const turn = tracker.register(state.activeSessionId!, 1);
    tracker.approvedTool({ name: "lookup" });
    tracker.update({ sessionUpdate: "tool_call", toolCallId: "extension", name: "lookup", status: "completed" });
    tracker.update({ sessionUpdate: "tool_call", toolCallId: "file", name: prefix + (status === "write" ? "fs_edit" : "fs_search") });
    tracker.update({ sessionUpdate: "tool_call_update", toolCallId: "file",
      status: ["write", "conflict", "unmounted", "detached"].includes(status) ? "completed" : status, ...(status === "conflict" && { kind: "execute" }) });
    tracker.settle(1);
    assert.equal(turn.replayRisk, ["write", "conflict", "unmounted", "detached"].includes(status));
    const context = turnReactionContext(turn, "interactive", "completed");
    assert.equal(resolveTurnReaction(parseAgentOutput("Found it!\n[[react:☕]]"), context).reaction, status === "completed" ? "☕" : undefined);
    assert.equal(resolveTurnReaction(parseAgentOutput("[[react:☕]]"), context).reaction, undefined);
  }
});

test("a filesystem approval requires both an allowed server and a live session mount", async t => {
  const filesystem = { enforceRoots: true, allowedRoots: ["/work"] };
  for (const mode of ["absent", "denied", "excluded", "unconfirmed", "unavailable", "mounted"]) {
    const clientPolicy = mode === "absent" ? undefined : normalizeCapabilityPolicy({
      filesystem, ...(mode === "denied" && { allowedMcpServers: [] }),
      ...(mode === "excluded" && { allowedTools: ["mcp__wanda_fs__fs_list"] }),
    });
    const h = busySetup(t, "pi", { clientPolicy });
    if (mode === "unavailable") h.client.hasSandboxedFs = () => { throw new Error("session_closed"); };
    else if (mode !== "unconfirmed") h.client.hasSandboxedFs = () => true;
    await h.manager.newSession("1");
    const { tracker, state } = h.manager["runtimes"].get("1")!;
    const turn = tracker.register(state.activeSessionId!, 1);
    tracker.approvedTool({ name: "mcp__wanda_fs__fs_read" });
    assert.equal(turn.hadToolCalls, true);
    assert.equal(turn.replayRisk, mode !== "mounted");
    tracker.settle(1);
  }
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
