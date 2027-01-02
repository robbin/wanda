import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { AgyProviders } from "../src/backend/agy/providers.js";
import { AgyBackend } from "../src/backend/agy/client.js";
import { ClaudeCodeClient } from "../src/backend/claude/client.js";
import { CodexAppServerClient } from "../src/backend/codex/client.js";
import { PiRpcClient } from "../src/backend/pi/rpc-client.js";
import { capabilitiesFor, type AgentBackend } from "../src/backend/types.js";
import { loadConfig } from "../src/config.js";
import { AGENT_BACKENDS, BACKEND_CAPABILITY_MATRIX, CapabilityPolicyError, SessionManager, StateStore,
  capabilityDenial, createSessionClient, deserializeCapabilityPolicy, loadCoreRuntimeConfig, normalizeCapabilityPolicy,
  requiredSecurityCapabilities, serializeCapabilityPolicy, validateCapabilityPolicy, type CapabilityPolicy } from "../src/core-runtime.js";
import { isTrashPathAllowed, normalizeTrashPolicy, type SandboxedTrashPolicy } from "../src/core/trash-policy.js";
import { acpCapabilityTool } from "../src/policy/permission-policy.js";
import { busySetup } from "./busy-helpers.js";
import { knowledgeFixture, until } from "./fixture-helpers.js";

const shell = { disableShell: true };
const filesystem = { enforceRoots: true, allowedRoots: ["/work"] };
const unsupported = { name: "CapabilityPolicyError", code: "unsupported_capability" };
const invalid = { name: "CapabilityPolicyError", code: "invalid_policy" };

test("all six advertised security levels match the portable matrix; weaker adapters cannot claim enforcement", () => {
  assert.deepEqual(Object.keys(BACKEND_CAPABILITY_MATRIX).sort(), [...AGENT_BACKENDS].sort());
  for (const kind of AGENT_BACKENDS) {
    const caps = capabilitiesFor(kind), tools = kind === "pi" || kind === "claude" ? "enforced" : "unsupported";
    assert.equal(caps.security, BACKEND_CAPABILITY_MATRIX[kind]);
    assert.ok(Object.isFrozen(caps.security));
    assert.deepEqual(caps.security, {
      sharedRiskClassification: kind === "pi" ? "enforced" : "bestEffort",
      sharedSecurityBaseline: "enforced", outboundSecretRedaction: "enforced",
      disableShell: tools, explicitToolAllowlist: tools, filesystemIsolation: tools,
    });
    for (const policy of [shell, { allowedTools: ["read"] }, { allowedMcpServers: [] }, { disableDynamicToolDiscovery: true },
      { disableUntrustedExtensions: true }, { filesystem }, { filesystem: { ...filesystem, enforceRoots: false, deniedPaths: ["/private"] } }]) {
      if (tools === "enforced") assert.equal(validateCapabilityPolicy(kind, policy)?.failClosed, true);
      else assert.throws(() => validateCapabilityPolicy(kind, policy), { ...unsupported, backend: kind });
      assert.equal(validateCapabilityPolicy(kind, { ...policy, failClosed: false })?.failClosed, false);
    }
  }
  assert.throws(() => validateCapabilityPolicy({ kind: "pi", security: { ...BACKEND_CAPABILITY_MATRIX.pi, disableShell: "bestEffort" } }, shell),
    { ...unsupported, unsupported: [{ capability: "disableShell", level: "bestEffort" }] });
  assert.throws(() => validateCapabilityPolicy({ kind: "agy", security: BACKEND_CAPABILITY_MATRIX.pi }, shell), unsupported);
});

test("trash policy is portable, canonical, immutable and independently requires filesystem isolation", () => {
  const input = { dir: "/private//trash/", lockPath: "/private/lock", relativeTo: "/work/.", includePaths: ["/work/a/", "/work/a"],
    excludePaths: ["/work/a/b"], deniedSegmentNames: ["Output", "output"], deniedSegmentPrefixes: ["tmp-"],
    deniedSegmentSuffixes: [".lock"], deniedSegmentSubstrings: ["~"], maxDepth: 2, maxSegmentBytes: 12,
    rejectDotNames: true, rejectDoubleDot: true };
  const trash = normalizeTrashPolicy(input);
  assert.deepEqual(trash, { ...input, dir: "/private/trash", relativeTo: "/work", includePaths: ["/work/a"],
    deniedSegmentNames: ["output"], maxFileBytes: 50 * 1024 * 1024, maxTotalBytes: 200 * 1024 * 1024, maxEntries: 500, retentionDays: 30 });
  assert.ok(Object.isFrozen(trash) && Object.values(trash).every(value => Object.isFrozen(value)));
  const policy = { filesystem: { ...filesystem, enforceRoots: false, trash: input } };
  const normalized = normalizeCapabilityPolicy(policy);
  assert.deepEqual(normalized?.filesystem?.trash, trash);
  assert.deepEqual(deserializeCapabilityPolicy(serializeCapabilityPolicy(policy)), normalized);
  assert.deepEqual(requiredSecurityCapabilities(policy), ["filesystemIsolation"]);
  assert.throws(() => validateCapabilityPolicy("agy", policy), unsupported);
  for (const path of ["", ".", "..", "a/../b", "/note", "a//b", "a/", "a\\b", "a\0b", ".draft.md", "foo..bar.md",
    "OUTPUT/a", "a/tmp-b", "project.LOCK", "a~b", "a/b/c", "一二三四5"]) assert.equal(isTrashPathAllowed(path, trash), false, path);
  for (const path of ["一二三四", "a/notes.md", "output2/a"]) assert.ok(isTrashPathAllowed(path, trash));
  const basic = normalizeTrashPolicy({ dir: "/trash", lockPath: "/lock", relativeTo: "/", includePaths: ["/work"] });
  assert.ok(isTrashPathAllowed(".draft/foo..bar.md", basic));
});

test("invalid trash values, prototypes, getters and non-serializable lists fail closed", () => {
  const input = { dir: "/trash", lockPath: "/lock", relativeTo: "/work", includePaths: ["/work"] };
  const check = (trash: SandboxedTrashPolicy) => normalizeCapabilityPolicy({ filesystem: { ...filesystem, trash } });
  const getter = () => { assert.fail("must not invoke getter"); };
  let accessed = false;
  const array = Object.defineProperty(["/work"], 0, { get() { accessed = true; return "/work"; } });
  for (const bad of [{ extra: true }, { [Symbol()]: true }, { dir: "/" }, { dir: "/lock" }, { dir: "/../trash" }, { lockPath: "/" },
    { relativeTo: "relative" }, { includePaths: [] }, { includePaths: ["/work-other"] }, { includePaths: array },
    { includePaths: Array(1) }, { excludePaths: ["/work\\name"] }, { excludePaths: null }, { deniedSegmentPrefixes: ["a/b"] },
    { deniedSegmentNames: [""] }, { deniedSegmentSuffixes: ["\n"] }, { deniedSegmentSubstrings: [1] }, { rejectDotNames: 1 },
    { rejectDoubleDot: null }, { maxFileBytes: 0 }, { maxTotalBytes: Infinity }, { retentionDays: Number.MAX_SAFE_INTEGER },
    { maxEntries: -1 }, { maxDepth: 1.1 }, { maxSegmentBytes: NaN }])
    assert.throws(() => check({ ...input, ...bad } as SandboxedTrashPolicy), invalid);
  assert.equal(accessed, false);
  assert.throws(() => check(Object.create(input)), invalid);
  assert.throws(() => check(Object.defineProperty({ ...input }, "dir", { get: getter })), invalid);
  assert.throws(() => normalizeCapabilityPolicy({ filesystem: { enforceRoots: false, allowedRoots: [], trash: input } }), invalid);
});

test("empty policy is inert, empty MCP allowlist denies all, snapshots are deterministic and immutable", () => {
  for (const policy of [undefined, {}, { allowedTools: [], disableShell: false }, { failClosed: true },
    { filesystem: { enforceRoots: false, allowedRoots: [] } }]) {
    assert.equal(validateCapabilityPolicy("agy", policy), undefined);
    assert.equal(serializeCapabilityPolicy(policy), undefined);
  }
  assert.equal(deserializeCapabilityPolicy(undefined), undefined);
  const policy = { ...shell, allowedTools: ["read", "edit", "read"], allowedMcpServers: ["safe"],
    filesystem: { ...filesystem, allowedRoots: ["/work"], readOnlyPaths: ["/work/docs"], deniedPaths: ["/work/private"] } };
  const snapshot = normalizeCapabilityPolicy(policy)!;
  const serialized = serializeCapabilityPolicy(policy);
  policy.disableShell = false; policy.allowedTools.push("bash"); policy.allowedMcpServers.push("other");
  policy.filesystem.allowedRoots.push("/"); policy.filesystem.deniedPaths.length = 0;
  assert.deepEqual(snapshot.allowedTools, ["edit", "read"]);
  assert.deepEqual(snapshot.filesystem?.allowedRoots, ["/work"]);
  assert.deepEqual(snapshot.filesystem?.deniedPaths, ["/work/private"]);
  assert.deepEqual(snapshot.allowedMcpServers, ["safe"]);
  assert.equal(snapshot.disableShell, true);
  for (const value of [snapshot, snapshot.allowedTools, snapshot.allowedMcpServers, snapshot.filesystem, snapshot.filesystem?.allowedRoots,
    snapshot.filesystem?.readOnlyPaths, snapshot.filesystem?.deniedPaths]) assert.ok(Object.isFrozen(value));
  assert.deepEqual(requiredSecurityCapabilities(snapshot), ["disableShell", "explicitToolAllowlist", "filesystemIsolation"]);
  assert.deepEqual(deserializeCapabilityPolicy(serialized), snapshot);
  assert.equal(serializeCapabilityPolicy(snapshot), serialized);
  assert.equal(capabilityDenial({ allowedMcpServers: [] }, { name: "mcp__a__b", mcpServer: "a" }), "mcp_server_not_allowed");
});

test("invalid input is never downgraded to best effort and errors contain no policy values", () => {
  for (const value of [null, false, [], "private-value", { disableShel: true }, { failClosed: 0 }, { disableShell: "true" },
    { disableUntrustedExtensions: null }, { disableDynamicToolDiscovery: [] }, { allowedTools: "bash" }, { allowedTools: Array(1) },
    { allowedTools: ["*"] }, { allowedTools: ["private-value\n"] }, { allowedMcpServers: [false] }, { allowedMcpServers: [" "] },
    { filesystem: null }, { filesystem: {} }, { filesystem: { ...filesystem, unknown: true } },
    { filesystem: { ...filesystem, allowedRoots: [] } }, { filesystem: { ...filesystem, allowedRoots: ["relative"] } },
    { filesystem: { ...filesystem, deniedPaths: ["/work/../private"] } }, { filesystem: { ...filesystem, readOnlyPaths: [42] } },
    { failClosed: false, allowedTools: [{}] }, { get disableShell() { throw new Error("private-value"); } }]) {
    assert.throws(() => validateCapabilityPolicy("pi", value as CapabilityPolicy), (error: unknown) =>
      error instanceof CapabilityPolicyError && error.code === "invalid_policy" && !error.message.includes("private-value"));
  }
  for (const wire of ["", "{", "null", "[]", '{"failClosed":false,"disableShell":1}'])
    assert.throws(() => deserializeCapabilityPolicy(wire), invalid);
});

test("file mutation aliases do not inherit native ACP tool trust", () => {
  const policy = { disableUntrustedExtensions: true, failClosed: false };
  const tool = (name: string) => acpCapabilityTool({ name, rawInput: { Path: "/work/note.md" } })!;
  for (const alias of ["apply_patch", "multiedit", "multi_edit", "notebookedit"]) {
    for (const name of [alias, alias.toUpperCase()]) {
      assert.equal(tool(name).nativeFile, true);
      assert.equal(tool(name).untrustedExtension, true);
      assert.equal(capabilityDenial(policy, tool(name)), "untrusted_extension");
    }
  }
  for (const name of ["write_file", "edit_file", "write", "edit", "write_to_file", "replace_file_content",
    "multi_replace_file_content", "move_file", "rename_file", "create_file", "patch_file"]) {
    assert.equal(tool(name).untrustedExtension, false);
    assert.equal(capabilityDenial(policy, tool(name)), undefined);
  }
});

test("capability checks are independent of risk, mode and tool allowlist membership", () => {
  assert.equal(capabilityDenial(shell, { name: "Bash" }), "shell_disabled");
  assert.equal(capabilityDenial({ disableDynamicToolDiscovery: true }, { name: "tool_search" }), "discovery_disabled");
  assert.equal(capabilityDenial({ filesystem }, { name: "Glob" }), "native_file_disabled");
  assert.equal(capabilityDenial({ allowedMcpServers: [] }, { name: "mcp__a__b" }), "mcp_server_not_allowed");
  assert.equal(capabilityDenial({ ...shell, allowedTools: ["bash"] }, { name: "bash", shell: true }), "shell_disabled");
  assert.equal(capabilityDenial({ disableDynamicToolDiscovery: true }, { name: "search", dynamicDiscovery: true }), "discovery_disabled");
  assert.equal(capabilityDenial({ disableUntrustedExtensions: true }, { name: "unknown", untrustedExtension: true }), "untrusted_extension");
  assert.equal(capabilityDenial({ filesystem }, { name: "Read", nativeFile: true }), "native_file_disabled");
  assert.equal(capabilityDenial({ allowedTools: ["read"] }, { name: "Read" }), "tool_not_allowed");
  const mcp = acpCapabilityTool({ name: "call_mcp_tool", rawInput: { ServerName: "docs", ToolName: "search" } })!;
  assert.equal(capabilityDenial({ allowedTools: ["call_mcp_tool"] }, mcp), "tool_not_allowed");
  assert.equal(capabilityDenial({ allowedTools: ["mcp__docs__search"], allowedMcpServers: ["docs"] }, mcp), undefined);
  assert.equal(capabilityDenial({ allowedTools: [mcp.name], allowedMcpServers: [] }, mcp), "mcp_server_not_allowed");
});

const piRead = { name: "mcp__wanda_brain__memory_read", mcpServer: "wanda-brain" };
const claudeRead = { name: "mcp__wanda-brain__memory_read", mcpServer: "wanda-brain" };
const webTools = ["web_search", "fetch_content"];

test("native-only tool entries and an MCP server list authorize separate tool sets", () => {
  const policy = { allowedTools: webTools, allowedMcpServers: ["wanda-brain", "wanda-fs"] };
  for (const tool of [piRead, claudeRead, { name: "read_file", mcpServer: "wanda-fs" }, { name: "web_search" }])
    assert.equal(capabilityDenial(policy, tool), undefined);
  assert.equal(capabilityDenial(policy, { name: "read_file" }), "tool_not_allowed");
  assert.equal(capabilityDenial(policy, { name: piRead.name }), "mcp_server_not_allowed");
  assert.equal(capabilityDenial(policy, { name: "web_search", mcpServer: "other" }), "mcp_server_not_allowed");
});

test("without a server list, the tool allowlist also applies to MCP", () => {
  assert.equal(capabilityDenial({ allowedTools: webTools }, piRead), "tool_not_allowed");
  assert.equal(capabilityDenial({ allowedTools: [piRead.name] }, piRead), undefined);
});

test("an explicit MCP tool entry requires both server and exact tool matches", () => {
  const policy = { allowedTools: [...webTools, piRead.name], allowedMcpServers: ["wanda-brain"] };
  assert.equal(capabilityDenial(policy, piRead), undefined);
  assert.equal(capabilityDenial(policy, claudeRead), "tool_not_allowed");
  assert.equal(capabilityDenial(policy, { ...piRead, name: "mcp__wanda_brain__memory_write" }), "tool_not_allowed");
  assert.equal(capabilityDenial(policy, { name: "mcp__other__search", mcpServer: "other" }), "mcp_server_not_allowed");
});

test("a server list alone leaves non-MCP tools unrestricted", () => {
  const policy = { allowedMcpServers: ["wanda-brain"] };
  assert.equal(capabilityDenial(policy, claudeRead), undefined);
  assert.equal(capabilityDenial(policy, { name: "fetch_content" }), undefined);
  assert.equal(capabilityDenial(policy, { name: "mcp__other__search", mcpServer: "other" }), "mcp_server_not_allowed");
});

test("an empty server list rejects every MCP call, even explicitly listed tools", () => {
  for (const allowedTools of [undefined, webTools, [piRead.name]])
    assert.equal(capabilityDenial({ allowedTools, allowedMcpServers: [] }, piRead), "mcp_server_not_allowed");
});

test("hard capability bans take precedence over both allowlists", () => {
  const policy = { ...shell, disableDynamicToolDiscovery: true, filesystem, allowedTools: [...webTools, "Read"],
    allowedMcpServers: ["wanda-brain"] };
  assert.equal(capabilityDenial(policy, { ...piRead, shell: true }), "shell_disabled");
  assert.equal(capabilityDenial(policy, { ...piRead, dynamicDiscovery: true }), "discovery_disabled");
  assert.equal(capabilityDenial(policy, { name: "Read" }), "native_file_disabled");
});

test("config switch is opt-in; explicit client options take priority and validate before startup", async t => {
  const { env, root } = knowledgeFixture(t), routing = { kind: "unresolved" } as const;
  const load = (value?: string) => loadCoreRuntimeConfig({ ...env, WANDA_DISABLE_SHELL: value }, root, { readOnly: true });
  assert.equal(load().capabilityPolicy, undefined); assert.equal(load("false").capabilityPolicy, undefined);
  assert.throws(() => load("1"));
  const config = load("true");
  assert.deepEqual(config.capabilityPolicy, shell);
  assert.deepEqual(loadConfig({ ...env, WANDA_DISABLE_SHELL: "true" }, root, { readOnly: true }).capabilityPolicy, shell);
  for (const kind of ["agy", "codex"] as const) {
    assert.throws(() => createSessionClient(kind, config, routing, {}), { ...unsupported, backend: kind });
    assert.throws(() => createSessionClient(kind, load(), routing, {}, { capabilityPolicy: shell }), unsupported);
    const client = createSessionClient(kind, config, routing, {}, { capabilityPolicy: { ...shell, failClosed: false } });
    assert.deepEqual(client.capabilityPolicy, { ...shell, failClosed: false });
    await client.dispose();
  }
  for (const kind of ["pi", "claude"] as const) {
    const client = createSessionClient(kind, load(), routing, { HOME: root });
    const manager = new SessionManager(client, new StateStore(config.stateFile), config);
    try {
      assert.deepEqual(client.capabilityPolicy, { ...shell, failClosed: true });
      await client.ensureConnected();
      assert.throws(() => client.configureCapabilityPolicy!({}), invalid);
    } finally { await manager.dispose(); }
  }
});

test("factory fallback and a manager without explicit options inherit the same client snapshot", async t => {
  const { env, root, stateFile } = knowledgeFixture(t);
  const config = loadCoreRuntimeConfig(env, root, { readOnly: true });
  const store = new StateStore(stateFile); store.setActiveProvider("gemini_api");
  const policy = { disableShell: true, allowedTools: ["read"], failClosed: false };
  const client = createSessionClient("agy", { ...config, geminiFallbackApiKey: "synthetic-test-only" },
    { kind: "unresolved" }, { HOME: root }, { capabilityPolicy: policy });
  policy.disableShell = false; policy.allowedTools.push("bash");
  const manager = new SessionManager(client, store, config);
  try {
    assert.notEqual(manager.client, manager.subscriptionClient);
    assert.deepEqual(manager.client.capabilityPolicy, { ...shell, allowedTools: ["read"], failClosed: false });
    assert.deepEqual(manager.subscriptionClient.capabilityPolicy, manager.client.capabilityPolicy);
    assert.equal(manager.client.connected, false);
  } finally { await manager.dispose(); }
});

test("client rechecks advertised enforcement on connect, new and resume before any process starts", async t => {
  const { env, root } = knowledgeFixture(t);
  const config = loadCoreRuntimeConfig(env, root, { readOnly: true });
  for (const kind of ["pi", "claude"] as const) {
    const client = createSessionClient(kind, config, { kind: "unresolved" }, { HOME: root }, { capabilityPolicy: shell });
    const weaker = { ...client.capabilities, security: { ...client.capabilities.security, disableShell: "bestEffort" } };
    Object.defineProperty(client, "capabilities", { value: weaker });
    try {
      await assert.rejects(client.ensureConnected(), unsupported);
      await assert.rejects(client.newSession(config.defaultCwd), unsupported);
      await assert.rejects(client.resumeSession("offline", config.defaultCwd), unsupported);
    } finally { await client.dispose(); }
  }
});

test("manager requires a matching bound snapshot, including prebound wrappers and subsequent rechecks", async t => {
  const { root, env, stateFile } = knowledgeFixture(t);
  const config = { ...loadCoreRuntimeConfig(env, root, { readOnly: true }), capabilityPolicy: shell };
  for (const configure of [undefined, () => {}]) {
    const client = new ClaudeCodeClient({ env: { HOME: root } });
    Object.defineProperty(client, "configureCapabilityPolicy", { value: configure });
    assert.throws(() => new SessionManager(client, new StateStore(stateFile), config), unsupported);
    await client.dispose();
  }
  const bound = new ClaudeCodeClient({ env: { HOME: root }, capabilityPolicy: shell, spawn: () => assert.fail("must not spawn") });
  Object.defineProperty(bound, "configureCapabilityPolicy", { value: undefined });
  const manager = new SessionManager(bound, new StateStore(stateFile), config);
  try {
    Object.defineProperty(bound, "capabilityPolicy", { value: normalizeCapabilityPolicy({ allowedTools: ["Read"] }) });
    await assert.rejects(manager.ensureSession("1"), unsupported);
  } finally { await manager.dispose(); }
});

function driftSetup(t: TestContext) {
  const h = busySetup(t, "pi");
  let bound = normalizeCapabilityPolicy(shell);
  const client: AgentBackend = { ...h.client, get capabilityPolicy() { return bound; } };
  const manager = new SessionManager(client, h.store, { defaultCwd: h.cwd, allowedCwdRoots: [h.root],
    stateFile: h.stateFile, cancelTimeoutMs: 10, quietNoticeMs: 0, capabilityPolicy: shell });
  t.after(() => manager.dispose());
  return { ...h, client, manager, drop: () => { bound = undefined; } };
}

for (const phase of ["newSession", "setConfigOption"]) test("isolated prompt rechecks policy after " + phase, async t => {
  const h = driftSetup(t);
  const open = h.client.newSession;
  h.client.newSession = async (...args) => {
    const session = await open(...args);
    if (phase === "newSession") h.drop();
    else session.configOptions[0]!.currentValue = "default";
    return session;
  };
  h.client.setConfigOption = async () => {
    h.drop();
    return [{ id: "mode", name: "Mode", type: "select", currentValue: "plan", options: [{ value: "plan", name: "Plan" }] }];
  };
  const send = t.mock.method(h.client, "prompt", () => ({ rpcId: 1, promise: Promise.resolve({ stopReason: "end_turn" }) }));
  await assert.rejects(h.manager.runIsolatedTask({ id: "task", name: "task", prompt: "inspect", cwd: h.cwd,
    mode: "plan", source: "scheduled", timeoutSeconds: 5 }), unsupported);
  assert.equal(h.client.capabilityPolicy, undefined);
  assert.equal(send.mock.callCount(), 0);
  assert.deepEqual(h.closed, ["s1"]);
});

test("active steer rechecks the binding after reconnect and before sending", async t => {
  const h = driftSetup(t);
  await h.manager.prompt("1", "first");
  h.client.ensureConnected = async () => h.drop();
  await assert.rejects(h.manager.prompt("1", "follow-up"), unsupported);
  assert.deepEqual(h.steers, []);
  assert.equal(h.prompts.length, 1);
});

for (const isolated of [false, true]) for (const steer of [false, true])
  test(`policy drift blocks ${isolated ? "isolated" : "foreground"} loop hints via ${steer ? "steer" : "prompt"}`, async t => {
    const h = driftSetup(t);
    if (!steer) delete h.client.steer;
    const done = isolated ? h.manager.runIsolatedTask({ id: "task", name: "task", prompt: "inspect", cwd: h.cwd,
      mode: "plan", source: "scheduled", timeoutSeconds: 5 }) : await h.manager.prompt("1", "first");
    await until(() => h.prompts.length);
    h.drop();
    const repeat = (toolCallId: string) => h.update(h.prompts[0]!.id, { sessionUpdate: "tool_call", toolCallId, name: "read", rawInput: {} });
    repeat("1"); repeat("2");
    assert.throws(() => repeat("3"), unsupported);
    h.prompts[0]!.resolve({ stopReason: "end_turn" });
    await done;
    assert.deepEqual(h.steers, []);
    assert.equal(h.prompts.length, 1);
  });

test("a saved fallback cannot claim enforcement without binding the manager policy", async t => {
  const { root, env, stateFile } = knowledgeFixture(t);
  const store = new StateStore(stateFile); store.setActiveProvider("gemini_api");
  const subscription = new ClaudeCodeClient({ env: { HOME: root } });
  const fallback = new ClaudeCodeClient({ env: { HOME: root } });
  Object.defineProperty(fallback, "configureCapabilityPolicy", { value: () => {} });
  Object.assign(subscription, { providerControl: new AgyProviders(subscription, () => fallback) });
  try {
    assert.throws(() => new SessionManager(subscription, store,
      { ...loadCoreRuntimeConfig(env, root, { readOnly: true }), capabilityPolicy: shell }), unsupported);
    assert.equal(subscription.capabilityPolicy?.disableShell, true);
    assert.equal(fallback.capabilityPolicy, undefined);
  } finally { await subscription.dispose(); await fallback.dispose(); }
});

test("direct client construction and manager startup fail before transport or provider creation", t => {
  const { root, env, stateFile } = knowledgeFixture(t);
  const config = loadCoreRuntimeConfig(env, root, { readOnly: true });
  const noTransport = () => assert.fail("unexpected transport");
  assert.throws(() => new AgyBackend(noTransport, 500, noTransport, { capabilityPolicy: shell }), unsupported);
  assert.throws(() => new CodexAppServerClient({ capabilityPolicy: { ...shell, failClosed: true } }), unsupported);
  const capabilityPolicy = { disableShell: 1 } as unknown as CapabilityPolicy;
  assert.throws(() => new ClaudeCodeClient({ capabilityPolicy }), invalid);
  assert.throws(() => new PiRpcClient({ stateFile, capabilityPolicy }), invalid);
  assert.throws(() => new SessionManager(new AgyBackend(noTransport), new StateStore(stateFile), { ...config, capabilityPolicy: shell }), unsupported);
});
