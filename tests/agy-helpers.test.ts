import test from "node:test";
import assert from "node:assert/strict";
import { executorFailure, isExecutorRateLimit, isRelayedToolUpdate, relayedSubagentToolCallId } from "../src/backend/agy/quirks.js";
import { unwrapMcpTool } from "../src/backend/types.js";
import { TurnTracker } from "../src/bridge/session/turn-tracker.js";
import { ToolLoopGuard, toolLoopHint } from "../src/bridge/session/tool-loop-guard.js";
import { classifyAcpPermissionToolCall } from "../src/policy/permission-policy.js";

for (const marker of ["429", "RESOURCE_EXHAUSTED", "quota exceeded", "quota reached", "rate_limit", "rate-limit", "weekly limit"]) {
  test(`executor rate-limit compatibility: ${marker}`, () => {
    const text = `⚠ agent executor error: backend failure ${marker}`;
    assert.equal(isExecutorRateLimit(text), true);
    assert.equal(executorFailure(text), "rate_limited");
  });
}
test("explicit executor HTTP 402 takes precedence over rate-limit wording", () => {
  for (const detail of ["HTTP 402: quota exceeded", "HTTP 402: rate limit exceeded"]) {
    const text = "⚠ agent executor error: " + detail;
    assert.equal(isExecutorRateLimit(text), false);
    assert.equal(executorFailure(text), "payment_required");
    assert.equal(executorFailure("partial reply\n" + text), "payment_required");
  }
});
test("standalone quota warnings keep their narrow historical boundary", () => {
  for (const text of ["⚠ Individual quota reached. Resets in 1h.", "⚠️ weekly limit exceeded", "⚠ rate limit reached"])
    assert.equal(executorFailure(text), "rate_limited");
  for (const text of ["HTTP 429 is a status code", "Example: ⚠ quota reached", "⚠ quota reached\nExplanation", "⚠ quota reached " + "x".repeat(400)])
    assert.equal(executorFailure(text), undefined);
});
test("executor faults require a standalone message or terminal warning, outside code", () => {
  for (const prefix of ["agent executor error", "failed to construct executor"]) {
    for (const text of [`${prefix}: broken`, `⚠ ${prefix}: broken\n`, `⚠️ ${prefix}: broken`, `partial reply\n⚠ ${prefix}: broken\r\n`])
      assert.equal(executorFailure(text), "unknown", text);
    for (const text of [
      `Discuss ${prefix}: broken`, `\`${prefix}: broken\``, `> ⚠ ${prefix}: broken`,
      `    ⚠ ${prefix}: broken`, `partial reply\n${prefix}: broken`, `⚠ ${prefix}: broken\nordinary reply`,
      `\`\`\`text\n⚠ ${prefix}: broken\n\`\`\``, `\`\`\`\n⚠ ${prefix}: broken`,
      `~~~text\n⚠ ${prefix}: broken`, `\`\`\`\`\n\`\`\`\n⚠ ${prefix}: broken`,
      `${prefix}:`, `⚠ ${prefix}: `,
    ]) assert.equal(executorFailure(text), undefined, text);
    assert.equal(executorFailure(`\`\`\`text\nexample\n\`\`\`\n⚠ ${prefix}: broken`), "unknown");
  }
});
test("relay ids are exact, case-insensitive UUID prefixes and only filter tool updates", () => {
  const id = "ABCDEF01-2345-6789-ABCD-0123456789AB:call:1";
  assert.equal(relayedSubagentToolCallId.test(id), true);
  for (const bad of ["abc:call", "abcdef01-2345-6789-abcd-0123456789ab:", "x" + id, id.replace("ABCD", "GBCD")])
    assert.equal(relayedSubagentToolCallId.test(bad), false);
  for (const sessionUpdate of ["tool_call", "tool_call_update"])
    assert.equal(isRelayedToolUpdate({ sessionUpdate, toolCallId: id }), true);
  assert.equal(isRelayedToolUpdate({ sessionUpdate: "agent_message_chunk", toolCallId: id }), false);
});

const wrapped = (Arguments?: unknown) => ({ name: "call_mcp_tool", rawInput: { ServerName: "paseo", ToolName: "create_agent", Arguments } });
test("MCP decoding is read-only, supports args, and never repairs malformed permissions", () => {
  const rawInput = Object.freeze({ ServerName: "paseo", ToolName: "create_agent", Arguments: Object.freeze({ prompt: "task" }) });
  const update = Object.freeze({ name: "call_mcp_tool", rawInput });
  assert.deepEqual(unwrapMcpTool(update), { server: "paseo", tool: "create_agent", qualifiedName: "paseo.create_agent", arguments: rawInput.Arguments });
  assert.equal(unwrapMcpTool(update)?.arguments, rawInput.Arguments);
  assert.deepEqual(unwrapMcpTool({ name: update.name, args: rawInput }), unwrapMcpTool(update));
  assert.deepEqual(unwrapMcpTool(wrapped())?.arguments, {});
  for (const input of [null, [], "text", {}, { ServerName: "", ToolName: "x" }, { ServerName: " ", ToolName: "x" }, { ServerName: "s", ToolName: 1 }, { ServerName: "s", ToolName: " " }])
    assert.equal(unwrapMcpTool({ name: "call_mcp_tool", rawInput: input }), undefined);
  assert.equal(unwrapMcpTool({ ...update, name: "other" }), undefined);
  const permission = Object.freeze({ name: "call_mcp_tool", kind: "execute", title: "MCP Tool memory_read",
    rawInput: Object.freeze({ ServerName: "wanda-brain", ToolName: "memory_read", Arguments: {} }),
    args: Object.freeze({ ServerName: "other", ToolName: "memory_read", Arguments: {} }) });
  const before = classifyAcpPermissionToolCall(permission);
  unwrapMcpTool(permission);
  assert.deepEqual(classifyAcpPermissionToolCall(permission), before);
  assert.equal(before.allowInDefault, false);
});
test("TurnTracker counts wrapped Paseo agents once and preserves specific titles across partial updates", () => {
  const tracker = new TurnTracker(() => {}, () => {}), turn = tracker.register("s", 1);
  for (const [i, tool] of ["create_agent", "send_agent_prompt", "list_agents"].entries()) {
    tracker.update({ sessionUpdate: "tool_call", toolCallId: String(i), name: "call_mcp_tool", title: "call_mcp_tool",
      rawInput: { ServerName: "paseo", ToolName: tool } });
    assert.equal(turn.activeTools.get(String(i))?.title, `paseo.${tool}`);
    assert.equal(turn.activeTools.get(String(i))?.category, i < 2 ? "agent" : "tool");
    tracker.update({ sessionUpdate: "tool_call_update", toolCallId: String(i), status: "completed" });
  }
  assert.equal(turn.launchedAgents, 2);
  tracker.update({ sessionUpdate: "tool_call", toolCallId: "clear", ...wrapped(), title: "Ask reviewer to inspect changes" });
  tracker.update({ sessionUpdate: "tool_call_update", toolCallId: "clear", ...wrapped(), title: "call_mcp_tool" });
  assert.equal(turn.activeTools.get("clear")?.title, "Ask reviewer to inspect changes");
  tracker.update({ sessionUpdate: "tool_call", toolCallId: "late", name: "call_mcp_tool", title: "call_mcp_tool" });
  tracker.update({ sessionUpdate: "tool_call_update", toolCallId: "late", ...wrapped(), title: "" });
  assert.equal(turn.activeTools.get("late")?.title, "paseo.create_agent");
  tracker.update({ sessionUpdate: "tool_call", toolCallId: "foreign", name: "call_mcp_tool", rawInput: { ServerName: "other", ToolName: "create_agent" } });
  assert.equal(turn.activeTools.get("foreign")?.category, "tool");
});
for (const mcp of [false, true]) test(`loop signature ignores only top-level toolSummary (MCP=${mcp})`, () => {
  const guard = new ToolLoopGuard();
  for (let i = 1; i <= 5; i++) {
    const args = Object.freeze({ command: "same", toolSummary: `attempt ${i}`, nested: { toolSummary: "semantic" } });
    const update = Object.freeze({ sessionUpdate: "tool_call", toolCallId: String(i), ...(mcp ? wrapped(args) : { name: "run_command", rawInput: args }) });
    const action = guard.observe(update);
    assert.equal(action?.action, i === 3 ? "hint" : i === 5 ? "abort" : undefined);
    if (action) {
      assert.equal(action.tool, mcp ? "paseo.create_agent" : "run_command");
      assert.match(toolLoopHint(action), new RegExp(action.tool));
    }
    assert.equal(args.toolSummary, `attempt ${i}`);
  }
  const distinct = new ToolLoopGuard(2, 3);
  for (let i = 1; i <= 5; i++) assert.equal(distinct.observe({ sessionUpdate: "tool_call", toolCallId: String(i), name: "run_command", rawInput: { nested: { toolSummary: String(i) } } }), undefined);
});
test("MCP signatures use qualified tool and Arguments, not wrapper presentation", () => {
  const guard = new ToolLoopGuard(2, 3);
  const call = (id: string, server: string, tool: string, extra = {}) => ({ sessionUpdate: "tool_call", toolCallId: id,
    name: "call_mcp_tool", args: { ServerName: server, ToolName: tool, ...extra } });
  assert.equal(guard.observe(call("1", "a", "read")), undefined);
  assert.equal(guard.observe(call("2", "b", "read")), undefined);
  assert.equal(guard.observe(call("3", "b", "write")), undefined);
  assert.equal(guard.observe(call("4", "b", "write", { Arguments: {}, toolSummary: "different" }))?.tool, "b.write");
});
