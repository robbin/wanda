import test from "node:test";
import assert from "node:assert/strict";
import { setup, until } from "./helpers.js";
import { AcpProxy } from "../src/acp/proxy.js";
import type { PendingApproval } from "../src/bridge/session-manager.js";

const DEFAULT_OPTIONS = [
  { optionId: "allow", name: "Allow", kind: "allow_once" },
  { optionId: "deny", name: "Deny", kind: "reject_once" },
];

function mcpToolCall(serverName: string, toolName: string, argsObj: Record<string, unknown> = {}) {
  const payload = { Arguments: argsObj, ServerName: serverName, ToolName: toolName };
  return {
    sessionUpdate: "tool_call",
    toolCallId: `call_${serverName}_${toolName}`,
    name: "call_mcp_tool",
    args: { ...payload },
    status: "pending",
    kind: "execute",
    title: `MCP Tool ${toolName}`,
    rawInput: { ...payload },
  };
}

async function sendPermission(
  h: ReturnType<typeof setup>,
  sessionId: string,
  rpcId: string,
  toolCall: Record<string, unknown>,
  options: Array<{ optionId: string; name: string; kind?: string }> = DEFAULT_OPTIONS,
) {
  await h.transports[0]!.send({
    jsonrpc: "2.0",
    id: "inject-" + rpcId,
    method: "test/permission",
    params: { sessionId, rpcId, toolCall, options },
  });
}

function replyFor(h: ReturnType<typeof setup>, rpcId: string) {
  return h.sent.find(f => f.id === rpcId && "result" in f);
}

function approvalFor(h: ReturnType<typeof setup>, rpcId: string): PendingApproval | undefined {
  for (const e of h.events) if (e.kind === "approval" && e.approval.request.rpcId === rpcId) return e.approval;
  return undefined;
}

test("wanda-brain three read-only tools auto-approve with allow_once without emitting approval cards", async t => {
  const h = setup(t, { knowledgeWorkspace: true });
  await h.manager.prompt("1", "hold");
  await until(() => h.manager.snapshot("1").turn?.currentSegmentText);
  const sessionId = h.manager.snapshot("1").state.activeSessionId!;

  // memory_read with standard agy options
  await sendPermission(h, sessionId, "perm-read-1", mcpToolCall("wanda-brain", "memory_read", {}));
  await until(() => replyFor(h, "perm-read-1"));
  assert.deepEqual(replyFor(h, "perm-read-1")!.result, { outcome: { outcome: "selected", optionId: "allow" } });
  assert.equal(approvalFor(h, "perm-read-1"), undefined);

  // session_search with allow_always listed before allow_once: must still pick allow_once, never allow_always
  await sendPermission(
    h,
    sessionId,
    "perm-search-1",
    mcpToolCall("wanda-brain", "session_search", { query: "test" }),
    [
      { optionId: "always", name: "Always Allow", kind: "allow_always" },
      { optionId: "once", name: "Allow Once", kind: "allow_once" },
      { optionId: "deny", name: "Deny", kind: "reject_once" },
    ],
  );
  await until(() => replyFor(h, "perm-search-1"));
  assert.deepEqual(replyFor(h, "perm-search-1")!.result, { outcome: { outcome: "selected", optionId: "once" } });
  assert.equal(approvalFor(h, "perm-search-1"), undefined);

  await sendPermission(h, sessionId, "perm-knowledge", mcpToolCall("wanda-brain", "knowledge_search", { query: "notes" }), [
    { optionId: "always", name: "Always", kind: "allow_always" }, ...DEFAULT_OPTIONS,
  ]);
  await until(() => replyFor(h, "perm-knowledge"));
  assert.deepEqual(replyFor(h, "perm-knowledge")!.result, { outcome: { outcome: "selected", optionId: "allow" } });

  // Read-only tool without optional agy `args` extension (canonical rawInput + name/kind/title only)
  const withoutArgs = mcpToolCall("wanda-brain", "memory_read", {});
  delete (withoutArgs as Record<string, unknown>).args;
  await sendPermission(h, sessionId, "perm-read-no-args", withoutArgs);
  await until(() => replyFor(h, "perm-read-no-args"));
  assert.deepEqual(replyFor(h, "perm-read-no-args")!.result, { outcome: { outcome: "selected", optionId: "allow" } });

  assert.equal(h.events.filter(e => e.kind === "approval").length, 0);
  assert.equal(h.manager.snapshot("1").turn?.pendingApprovals.size, 0);
  await h.manager.cancel("1");
});

test("wanda-brain memory_write always requires Telegram approval card", async t => {
  const h = setup(t);
  await h.manager.prompt("1", "hold");
  await until(() => h.manager.snapshot("1").turn?.currentSegmentText);
  const sessionId = h.manager.snapshot("1").state.activeSessionId!;

  await sendPermission(
    h,
    sessionId,
    "perm-write-1",
    mcpToolCall("wanda-brain", "memory_write", { expectedVersion: "missing", op: "add", text: "note" }),
  );
  await until(() => approvalFor(h, "perm-write-1"));
  assert.equal(replyFor(h, "perm-write-1"), undefined);
  const card = approvalFor(h, "perm-write-1")!;
  assert.equal(await h.manager.approve("1", card.token, 0), true);
  assert.deepEqual(replyFor(h, "perm-write-1")!.result, { outcome: { outcome: "selected", optionId: "allow" } });
  await h.manager.cancel("1");
});

test("other MCP server same-name tools and abnormal/mismatched toolCall fields fail closed to approval cards", async t => {
  const h = setup(t, { knowledgeWorkspace: true });
  await h.manager.prompt("1", "hold");
  await until(() => h.manager.snapshot("1").turn?.currentSegmentText);
  const sessionId = h.manager.snapshot("1").state.activeSessionId!;

  const cases: Array<[string, Record<string, unknown>]> = [
    ["other-knowledge", mcpToolCall("other-mcp", "knowledge_search", { query: "x" })],
    ["knowledge-title", { ...mcpToolCall("wanda-brain", "knowledge_search"), title: "MCP Tool memory_read" }],
    ["knowledge-raw", { ...mcpToolCall("wanda-brain", "knowledge_search"), rawInput: null }],
    ["knowledge-args", { ...mcpToolCall("wanda-brain", "knowledge_search", { query: "x" }), args: { ServerName: "wanda-brain", ToolName: "knowledge_search", Arguments: { query: "different" } } }],
    ["other-server-read", mcpToolCall("other-mcp", "memory_read", {})],
    ["other-server-search", mcpToolCall("other-mcp", "session_search", { query: "x" })],
    ["case-spoof-server", mcpToolCall("Wanda-Brain", "memory_read", {})],
    ["whitespace-spoof-tool", { ...mcpToolCall("wanda-brain", "memory_read", {}), title: "MCP Tool memory_read ", rawInput: { ServerName: "wanda-brain", ToolName: "memory_read ", Arguments: {} }, args: { ServerName: "wanda-brain", ToolName: "memory_read ", Arguments: {} } }],
    ["wrong-tool-name", { ...mcpToolCall("wanda-brain", "memory_read", {}), name: "run_command" }],
    ["missing-tool-name", (() => { const c = mcpToolCall("wanda-brain", "memory_read", {}); delete (c as Record<string, unknown>).name; return c; })()],
    ["wrong-kind", { ...mcpToolCall("wanda-brain", "memory_read", {}), kind: "edit" }],
    ["missing-kind", (() => { const c = mcpToolCall("wanda-brain", "memory_read", {}); delete (c as Record<string, unknown>).kind; return c; })()],
    ["mismatched-title", { ...mcpToolCall("wanda-brain", "memory_read", {}), title: "MCP Tool memory_write" }],
    ["missing-title", (() => { const c = mcpToolCall("wanda-brain", "memory_read", {}); delete (c as Record<string, unknown>).title; return c; })()],
    ["null-raw-input", { ...mcpToolCall("wanda-brain", "memory_read", {}), rawInput: null }],
    ["array-raw-input", { ...mcpToolCall("wanda-brain", "memory_read", {}), rawInput: ["wanda-brain", "memory_read"] }],
    ["bad-raw-arguments", { ...mcpToolCall("wanda-brain", "memory_read", {}), rawInput: { ServerName: "wanda-brain", ToolName: "memory_read", Arguments: "bad" } }],
    ["args-server-mismatch", { ...mcpToolCall("wanda-brain", "memory_read", {}), args: { ServerName: "other-mcp", ToolName: "memory_read", Arguments: {} } }],
    ["args-tool-mismatch", { ...mcpToolCall("wanda-brain", "memory_read", {}), args: { ServerName: "wanda-brain", ToolName: "memory_write", Arguments: {} } }],
    ["args-null", { ...mcpToolCall("wanda-brain", "memory_read", {}), args: null }],
    ["args-bad-arguments", { ...mcpToolCall("wanda-brain", "memory_read", {}), args: { ServerName: "wanda-brain", ToolName: "memory_read", Arguments: [] } }],
  ];

  for (const [label, toolCall] of cases) {
    const rpcId = "perm-" + label;
    await sendPermission(h, sessionId, rpcId, toolCall);
    await until(() => approvalFor(h, rpcId));
    assert.equal(replyFor(h, rpcId), undefined, `case ${label} must not auto-approve`);
    const card = approvalFor(h, rpcId)!;
    assert.equal(await h.manager.approve("1", card.token, 1), true);
  }
  await h.manager.cancel("1");
});

for (const tool of ["memory_read", "knowledge_search"]) test(`${tool}: missing or ambiguous allow_once fails closed, never allow_always`, async t => {
  const h = setup(t, { knowledgeWorkspace: true });
  await h.manager.prompt("1", "hold");
  await until(() => h.manager.snapshot("1").turn?.currentSegmentText);
  const sessionId = h.manager.snapshot("1").state.activeSessionId!;

  const optionCases: Array<[string, Array<{ optionId: string; name: string; kind?: string }>]> = [
    ["only-allow-always", [
      { optionId: "always", name: "Always Allow", kind: "allow_always" },
      { optionId: "deny", name: "Deny", kind: "reject_once" },
    ]],
    ["only-reject", [
      { optionId: "deny", name: "Deny", kind: "reject_once" },
    ]],
    ["missing-kind", [
      { optionId: "allow", name: "Allow" },
      { optionId: "deny", name: "Deny" },
    ]],
    ["duplicate-allow-once", [
      { optionId: "allow-a", name: "Allow A", kind: "allow_once" },
      { optionId: "allow-b", name: "Allow B", kind: "allow_once" },
    ]],
  ];

  for (const [label, options] of optionCases) {
    const rpcId = "perm-opt-" + label;
    await sendPermission(h, sessionId, rpcId, mcpToolCall("wanda-brain", tool, {}), options);
    await until(() => approvalFor(h, rpcId));
    assert.equal(replyFor(h, rpcId), undefined, `option case ${label} must not auto-approve`);
    const card = approvalFor(h, rpcId)!;
    assert.equal(await h.manager.approve("1", card.token, 0), true);
  }
  await h.manager.cancel("1");
});

test("config switches disable auto-approval when wanda-brain MCP or history archive is disabled", async t => {
  const disabledMcp = setup(t, { mcpEnabled: false });
  await disabledMcp.manager.prompt("1", "hold");
  await until(() => disabledMcp.manager.snapshot("1").turn?.currentSegmentText);
  const s1 = disabledMcp.manager.snapshot("1").state.activeSessionId!;
  await sendPermission(disabledMcp, s1, "perm-mcp-off", mcpToolCall("wanda-brain", "memory_read", {}));
  await until(() => approvalFor(disabledMcp, "perm-mcp-off"));
  assert.equal(replyFor(disabledMcp, "perm-mcp-off"), undefined);
  await disabledMcp.manager.cancel("1");

  const disabledHistory = setup(t, { historyArchiveEnabled: false });
  await disabledHistory.manager.prompt("1", "hold");
  await until(() => disabledHistory.manager.snapshot("1").turn?.currentSegmentText);
  const s2 = disabledHistory.manager.snapshot("1").state.activeSessionId!;
  await sendPermission(disabledHistory, s2, "perm-hist-off-read", mcpToolCall("wanda-brain", "memory_read", {}));
  await until(() => replyFor(disabledHistory, "perm-hist-off-read"));
  assert.deepEqual(replyFor(disabledHistory, "perm-hist-off-read")!.result, { outcome: { outcome: "selected", optionId: "allow" } });
  await sendPermission(disabledHistory, s2, "perm-hist-off-search", mcpToolCall("wanda-brain", "session_search", { query: "test" }));
  await until(() => approvalFor(disabledHistory, "perm-hist-off-search"));
  assert.equal(replyFor(disabledHistory, "perm-hist-off-search"), undefined);
  await disabledHistory.manager.cancel("1");
});

for (const config of [{ knowledgeWorkspace: false }, { knowledgeWorkspace: true, mcpEnabled: false }]) test(`knowledge permission fails closed with config ${JSON.stringify(config)}`, async t => {
  const h = setup(t, config);
  await h.manager.prompt("1", "hold");
  await until(() => h.manager.snapshot("1").turn?.currentSegmentText);
  const sessionId = h.manager.snapshot("1").state.activeSessionId!;
  await sendPermission(h, sessionId, "perm-unavailable-knowledge", mcpToolCall("wanda-brain", "knowledge_search", { query: "test" }));
  await until(() => approvalFor(h, "perm-unavailable-knowledge"));
  assert.equal(replyFor(h, "perm-unavailable-knowledge"), undefined);
  await h.manager.cancel("1");
});

test("foreign session read-only wanda-brain permission still cancels instead of auto-approving", async t => {
  const h = setup(t);
  await h.manager.prompt("1", "hold");
  await until(() => h.manager.snapshot("1").turn?.currentSegmentText);

  await sendPermission(h, "not-owned-session", "perm-foreign-read", mcpToolCall("wanda-brain", "memory_read", {}));
  await until(() => replyFor(h, "perm-foreign-read"));
  assert.deepEqual(replyFor(h, "perm-foreign-read")!.result, { outcome: { outcome: "cancelled" } });
  assert.equal(h.events.filter(e => e.kind === "approval").length, 0);
  await h.manager.cancel("1");
});

for (const tool of ["memory_read", "knowledge_search"]) test(`acp-proxy keeps ${tool} permissions transparent without silent approval`, t => {
  const h = setup(t);
  const proxy = new AcpProxy({
    defaultCwd: h.cwd,
    stateFile: h.stateFile,
    allowedCwdRoots: [h.root],
    agyBinary: "offline",
    historyArchiveEnabled: true,
    autoSeedSkillManager: false,
    proxySource: "paseo",
    mcpEnabled: true,
  });
  const frame = JSON.stringify({
    jsonrpc: "2.0",
    id: "jetski-acp-front:2",
    method: "session/request_permission",
    params: {
      sessionId: "s1",
      toolCall: mcpToolCall("wanda-brain", tool, {}),
      options: DEFAULT_OPTIONS,
    },
  }) + "\n";
  assert.equal(proxy.downstream(frame), frame);
});
