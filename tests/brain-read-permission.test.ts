import test from "node:test";
import assert from "node:assert/strict";
import { setup, until } from "./helpers.js";
import { AcpProxy } from "../src/acp-proxy/proxy.js";
import type { PendingApproval } from "../src/bridge/session/manager.js";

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

test("agy Cron writes use only allow_once and show the merged job, never raw arguments", async t => {
  const h = setup(t, { cron: { cronTools: "full", allowedIds: new Set([1]) } });
  await h.manager.prompt("1", "hold");
  await until(() => h.manager.snapshot("1").turn?.currentSegmentText);
  const sessionId = h.manager.snapshot("1").state.activeSessionId!;
  const args = { id: "daily", expectedVersion: "missing", prompt: "password=PRIVATE", everyMinutes: 15 };
  const call = mcpToolCall("wanda-brain", "cron_upsert", args);
  const always = { kind: "allow_always", name: "Always", optionId: "always" };
  await sendPermission(h, sessionId, "write", call, [always, ...DEFAULT_OPTIONS]);
  await until(() => approvalFor(h, "write"));
  const approval = approvalFor(h, "write")!;
  assert.match(approval.text, /cron_upsert.*daily/);
  assert.match(approval.text, /full.*unattended/);
  assert.doesNotMatch(JSON.stringify(approval), /PRIVATE|always/i);
  assert.equal(await h.manager.approve("1", approval.token, 0), false);
  assert.equal(await h.manager.approve("1", approval.token, 1), true);
  await until(() => replyFor(h, "write"));
  assert.deepEqual(replyFor(h, "write")!.result, { outcome: { outcome: "selected", optionId: "allow" } });
  await sendPermission(h, sessionId, "read", mcpToolCall("wanda-brain", "cron_list"));
  await sendPermission(h, sessionId, "always", call, [always]);
  await sendPermission(h, sessionId, "conflict", { ...call, args: { ...call.args, Arguments: { ...args, mode: "plan" } } });
  await until(() => replyFor(h, "read") && replyFor(h, "always") && replyFor(h, "conflict"));
  assert.deepEqual(replyFor(h, "read")!.result, { outcome: { outcome: "selected", optionId: "allow" } });
  for (const id of ["always", "conflict"]) assert.deepEqual(replyFor(h, id)!.result, { outcome: { outcome: "cancelled" } });
  await h.manager.cancel("1");
});

for (const mode of ["auto", "plan"] as const) test(`agy Cron ${mode} never selects allow_always`, async t => {
  const h = setup(t, { cron: { cronTools: "full", allowedIds: new Set([1]) } });
  await h.manager.ensureSession("1");
  await h.manager.setConfig("1", "mode", mode);
  await h.manager.prompt("1", "hold");
  await until(() => h.manager.snapshot("1").turn?.currentSegmentText);
  const sessionId = h.manager.snapshot("1").state.activeSessionId!;
  const call = mcpToolCall("wanda-brain", "cron_delete", { id: "daily", expectedVersion: "missing" });
  const always = { kind: "allow_always", name: "Always", optionId: "always" };
  await sendPermission(h, sessionId, "delete", call, [always, ...DEFAULT_OPTIONS]);
  await sendPermission(h, sessionId, "always", call, [always]);
  await until(() => replyFor(h, "delete") && replyFor(h, "always"));
  assert.deepEqual(replyFor(h, "delete")!.result, { outcome: mode === "auto" ? { outcome: "selected", optionId: "allow" } : { outcome: "cancelled" } });
  assert.deepEqual(replyFor(h, "always")!.result, { outcome: { outcome: "cancelled" } });
  assert.equal(approvalFor(h, "delete"), undefined);
  await h.manager.cancel("1");
});

test("wanda-brain read-only tools auto-approve with allow_once without emitting approval cards", async t => {
  const h = setup(t, { knowledgeWorkspace: true });
  await h.manager.prompt("1", "hold");
  await until(() => h.manager.snapshot("1").turn?.currentSegmentText);
  const sessionId = h.manager.snapshot("1").state.activeSessionId!;

  // memory_read with standard agy options
  await sendPermission(h, sessionId, "perm-read-1", mcpToolCall("wanda-brain", "memory_read", {}));
  await until(() => replyFor(h, "perm-read-1"));
  assert.deepEqual(replyFor(h, "perm-read-1")!.result, { outcome: { outcome: "selected", optionId: "allow" } });
  assert.equal(approvalFor(h, "perm-read-1"), undefined);

  await sendPermission(h, sessionId, "perm-list", mcpToolCall("wanda-brain", "memory_list", {}));
  await until(() => replyFor(h, "perm-list"));
  assert.deepEqual(replyFor(h, "perm-list")!.result, { outcome: { outcome: "selected", optionId: "allow" } });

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

test("mounted wanda-brain memory_write is allowed by default", async t => {
  const mounted = setup(t);
  await mounted.manager.prompt("1", "hold");
  await until(() => mounted.manager.snapshot("1").turn?.currentSegmentText);
  const mountedSession = mounted.manager.snapshot("1").state.activeSessionId!;
  await sendPermission(
    mounted,
    mountedSession,
    "perm-write-mounted",
    mcpToolCall("wanda-brain", "memory_write", { expectedVersion: "missing", op: "add", text: "note" }),
  );
  await until(() => replyFor(mounted, "perm-write-mounted"));
  assert.deepEqual(replyFor(mounted, "perm-write-mounted")!.result, { outcome: { outcome: "selected", optionId: "allow" } });
  assert.equal(approvalFor(mounted, "perm-write-mounted"), undefined);
  await mounted.manager.cancel("1");
});

test("MCP identity, not display labels or duplicate arguments, controls classification", async t => {
  const h = setup(t, { knowledgeWorkspace: true });
  await h.manager.prompt("1", "hold");
  await until(() => h.manager.snapshot("1").turn?.currentSegmentText);
  const sessionId = h.manager.snapshot("1").state.activeSessionId!;

  const valid = mcpToolCall("wanda-brain", "knowledge_search", { query: "a" });
  await sendPermission(h, sessionId, "extra", { ...valid, title: "Translated", kind: "other",
    args: { ServerName: "wanda-brain", ToolName: "knowledge_search", Arguments: { query: "b" } } });
  await until(() => replyFor(h, "extra"));
  assert.deepEqual(replyFor(h, "extra")!.result, { outcome: { outcome: "selected", optionId: "allow" } });
  const cases: Array<[string, Record<string, unknown>]> = [
    ["case-spoof-server", mcpToolCall("Wanda-Brain", "memory_read", {})],
    ["unknown-tool", mcpToolCall("wanda-brain", "unknown", {})],
    ["knowledge-raw", { ...mcpToolCall("wanda-brain", "knowledge_search"), rawInput: null }],

    ["whitespace-spoof-tool", { ...mcpToolCall("wanda-brain", "memory_read", {}), title: "MCP Tool memory_read ", rawInput: { ServerName: "wanda-brain", ToolName: "memory_read ", Arguments: {} }, args: { ServerName: "wanda-brain", ToolName: "memory_read ", Arguments: {} } }],
    ["wrong-tool-name", { ...mcpToolCall("wanda-brain", "memory_read", {}), name: "run_command" }],
    ["missing-tool-name", (() => { const c = mcpToolCall("wanda-brain", "memory_read", {}); delete (c as Record<string, unknown>).name; return c; })()],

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
    assert.equal(await h.manager.approve("1", card.token, 0), true);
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
    if (label !== "duplicate-allow-once") {
      await until(() => replyFor(h, rpcId));
      assert.deepEqual(replyFor(h, rpcId)!.result, { outcome: { outcome: "cancelled" } });
      assert.equal(approvalFor(h, rpcId), undefined);
      continue;
    }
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
