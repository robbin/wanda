import { agyFixture } from "./agy-fixture.js";
import { deferred } from "./fixture-helpers.js";
import { AgyProviders } from "../src/backend/agy/providers.js";
import { AGY_CAPABILITIES } from "../src/backend/types.js";
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { BackendRpcError, type AcpCallOptions, type AgentBackend, type AcpConfigOption } from "../src/backend/types.js";
import type { ElicitationRequest, ElicitationResult, PermissionOutcome, PermissionRequest, PromptContentBlock, PromptResult, RpcId, SessionUpdate } from "../src/backend/types.js";
import { Watch } from "../src/bridge/session/watch.js";
import { SessionManager, type BridgeEvent } from "../src/bridge/session/manager.js";
import { StateStore, type ChatState, type PersistedState } from "../src/bridge/state-store.js";
import { UiErrorCode } from "../src/i18n.js";
import { idleClock } from "./hibernation-helpers.js";

// Mock ACP only: no helper fixture transport, spawned processes, live credentials or network.
const flush = () => new Promise<void>(resolve => setImmediate(resolve));
async function until(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 100; i++) { if (predicate()) return; await flush(); }
  assert.fail("mock condition did not become true");
}
const ui = (code: UiErrorCode) => ({ name: "UiError", code });
const handoff = "[Conversation Handoff Context (untrusted reference data from previous provider session)]";
const text = (content: string | PromptContentBlock[]) => typeof content === "string" ? content : content.filter(b => b.type === "text").map(b => b.text).join("\n");
type Request = ReturnType<typeof deferred<PromptResult>> & { id: number; sessionId: string; content: string | PromptContentBlock[]; ack(): void };
function configOptions(api: boolean, model = api ? "gemini-3.1-pro" : "sub-default", effort = "high", mode = "default"): AcpConfigOption[] {
  const select = (id: string, currentValue: string, values: string[]): AcpConfigOption => ({ id, name: id, type: "select", currentValue,
    options: values.map(value => ({ value, name: value })) });
  return [select("model", model, api ? ["gemini-3.1-pro", "gemini-4-neon", "gemini-4-carbon"] : ["sub-default", "sub-preferred"]),
    select("thought_level", effort, model === "gemini-3.1-pro" ? ["low", "high"] : ["low", "medium", "high", "xhigh"]),
    select("mode", mode, ["default", "auto", "plan"])];
}
class FakeClient implements AgentBackend {
  providerControl?: AgyProviders;
  readonly capabilities = AGY_CAPABILITIES;
  readonly updates = new Set<(id: string, update: SessionUpdate) => void>();
  readonly permissions = new Set<(request: PermissionRequest) => void>();
  readonly questions = new Set<(request: ElicitationRequest) => void>();
  readonly disconnects = new Set<(reason: string) => void>();
  readonly requests: Request[] = [];
  readonly newCalls: string[] = []; readonly resumed: string[] = []; readonly closed: string[] = []; readonly cancelled: string[] = [];
  readonly configs: Array<[string, string, string]> = [];
  readonly permissionReplies: Array<[RpcId, PermissionOutcome]> = [];
  readonly questionReplies: Array<[RpcId, ElicitationResult]> = [];
  readonly sessions = new Map<string, AcpConfigOption[]>();
  ensured = 0; disposed = 0; brainConfigured = 0; autoAck = true; fixedId?: string;
  ensureGate?: Promise<void>; newGate?: Promise<void>;
  readonly agy = agyFixture(this);
  constructor(readonly name: string, readonly api = false) {}
  configureBrain(): void { this.brainConfigured++; }
  async ensureConnected(): Promise<void> { assert.equal(this.disposed, 0, "disposed clients cannot restart"); this.ensured++; await this.ensureGate; }
  async newSession(cwd: string) {
    this.newCalls.push(cwd); await this.newGate;
    const sessionId = this.fixedId ?? `${this.name}-${this.newCalls.length}`;
    const options = configOptions(this.api); this.sessions.set(sessionId, options);
    return { sessionId, configOptions: options };
  }
  async resumeSession(sessionId: string, _cwd: string) {
    this.resumed.push(sessionId); const options = configOptions(this.api); this.sessions.set(sessionId, options);
    return { sessionId, configOptions: options };
  }
  async closeSession(id: string): Promise<void> { this.closed.push(id); }
  async listSessions() { return [...this.sessions.keys()].map(sessionId => ({ sessionId })); }
  async setConfigOption(id: string, key: string, value: string): Promise<AcpConfigOption[]> {
    const before = this.sessions.get(id)!;
    assert.ok(before.find(option => option.id === key)?.options.some(option => option.value === value), `unsupported ${key}=${value}`);
    this.configs.push([id, key, value]);
    const values = Object.fromEntries(before.map(option => [option.id, option.currentValue])); values[key] = value;
    const after = configOptions(this.api, values.model, key === "model" ? "high" : values.thought_level, values.mode);
    this.sessions.set(id, after); return after;
  }
  prompt(sessionId: string, content: string | PromptContentBlock[], options?: AcpCallOptions) {
    const call: Request = { ...deferred<PromptResult>(), id: this.requests.length + 1, sessionId, content,
      ack: () => options?.onSent?.() };
    this.requests.push(call); if (this.autoAck) call.ack();
    return { rpcId: call.id, promise: call.promise };
  }
  async cancel(id: string): Promise<void> {
    this.cancelled.push(id);
    for (const call of this.requests.filter(call => call.sessionId === id)) call.resolve({ stopReason: "cancelled" });
  }
  async respondPermission(id: RpcId, result: PermissionOutcome): Promise<void> { this.permissionReplies.push([id, result]); }
  async respondElicitation(id: RpcId, result: ElicitationResult): Promise<void> { this.questionReplies.push([id, result]); }
  onSessionUpdate(handler: (id: string, update: SessionUpdate) => void) { this.updates.add(handler); return () => { this.updates.delete(handler); }; }
  onPermissionRequest(handler: (request: PermissionRequest) => void) { this.permissions.add(handler); return () => { this.permissions.delete(handler); }; }
  onElicitationRequest(handler: (request: ElicitationRequest) => void) { this.questions.add(handler); return () => { this.questions.delete(handler); }; }
  onDisconnect(handler: (reason: string) => void) { this.disconnects.add(handler); return () => { this.disconnects.delete(handler); }; }
  update(id: string, update: SessionUpdate): void { for (const handler of this.updates) handler(id, update); }
  chunk(id: string, value: string): void { this.update(id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: value } }); }
  async forceReset(reason: string): Promise<void> { for (const handler of this.disconnects) handler(reason); }
  async dispose(): Promise<void> {
    this.disposed++;
    for (const call of this.requests) call.resolve({ stopReason: "cancelled" });
  }
  get last(): Request { assert.ok(this.requests.length); return this.requests.at(-1)!; }
}
type ManagerConfig = ConstructorParameters<typeof SessionManager>[2];
function fixture(t: TestContext, overrides: Partial<ManagerConfig> = {}, state?: (cwd: string) => PersistedState) {
  const root = realpathSync(mkdtempSync(resolve("tests", ".tmp-provider-session-"))), cwd = resolve(root, "work"), stateFile = resolve(root, "state", "state.json");
  mkdirSync(cwd); mkdirSync(resolve(root, "state"));
  if (state) writeFileSync(stateFile, JSON.stringify(state(cwd)));
  const store = new StateStore(stateFile), subscription = new FakeClient("sub"), apis: FakeClient[] = [], events: BridgeEvent[] = [];
  const config: ManagerConfig = { defaultCwd: cwd, allowedCwdRoots: [cwd], stateFile, cancelTimeoutMs: 10, quietNoticeMs: 0,
    sessionInstructions: false, historyArchiveEnabled: true, geminiFallbackApiKey: "synthetic-test-only", ...overrides };
  t.mock.method(Watch.prototype, "start", () => {});
  const logs: string[] = []; t.mock.method(console, "log", (line: unknown) => logs.push(String(line)));
  const factory = () => { const api = new FakeClient(`api${apis.length + 1}`, true); apis.push(api); return api; };
  subscription.providerControl = new AgyProviders(subscription, config.geminiFallbackApiKey ? factory : undefined, config);
  const manager = new SessionManager(subscription, store, config);
  manager.onEvent(event => events.push(event));
  t.after(async () => { await manager.dispose(); rmSync(root, { recursive: true, force: true }); });
  const api = () => { assert.ok(apis.length); return apis.at(-1)!; };
  const rateEvents = () => events.filter((e): e is Extract<BridgeEvent, { kind: "rate-limit-detected" }> => e.kind === "rate-limit-detected");
  const finish = async (client = subscription, output?: string) => {
    if (output) client.chunk(client.last.sessionId, output);
    client.last.resolve({ stopReason: "end_turn" }); await flush();
  };
  const fail = async (chatKey = "1", value = "retry me") => {
    await manager.prompt(chatKey, value); subscription.last.reject(new BackendRpcError(429, "rate_limited")); await flush();
    return rateEvents().at(-1)!;
  };
  return { root, cwd, stateFile, store, subscription, apis, config, factory, manager, api, events, rateEvents, finish, fail, logs };
}

function checkPermission(client: FakeClient, toolCall: PermissionRequest["toolCall"], allowed = false) {
  const rpcId = client.permissionReplies.length + 1;
  for (const handler of client.permissions) handler({ rpcId, sessionId: client.last.sessionId, toolCall,
    options: [{ optionId: "yes", name: "allow", kind: "allow_once" }, { optionId: "no", name: "deny", kind: "reject_once" }] });
  assert.deepEqual(client.permissionReplies.at(-1), [rpcId, allowed ? { outcome: "selected", optionId: "yes" } : { outcome: "cancelled" }]);
}
const command = { name: "run_command", kind: "execute", rawInput: { CommandLine: "git status" } };
const read = { name: "read_file", kind: "read", rawInput: { Path: "README.md" } };

test("ACP hard refusals precede auto, never offer approval or trip the human rejection breaker", async t => {
  const policy = { disableShell: true, disableDynamicToolDiscovery: true, allowedMcpServers: ["docs"],
    allowedTools: ["run_command", "read_file", "tool_search", "mcp__docs__search", "mcp__other__search"], failClosed: false };
  const h = fixture(t, { capabilityPolicy: policy }), client = h.subscription;
  policy.disableShell = false; policy.allowedTools.push("unknown"); policy.allowedMcpServers.push("other");
  await h.manager.setConfig("1", "mode", "auto");
  await h.manager.prompt("1", "test");
  const mcp = { name: "call_mcp_tool", rawInput: { ServerName: "docs", ToolName: "search", Arguments: {} } };
  for (const call of [command, { name: "read_file", rawInput: { command: "ls" } }, { name: "tool_search", rawInput: {} },
    { name: "unknown", rawInput: {} }, { title: "read_file", rawInput: {} }, { name: "read_file", rawInput: [] }, { name: "read_file", rawInput: {} },
    { ...mcp, args: { ServerName: "other", ToolName: "search" } }, { ...mcp, rawInput: { ServerName: "other", ToolName: "search" } },
    { ...mcp, kind: "execute" }, { ...mcp, rawInput: { ...mcp.rawInput, CommandLine: "ls" } }]) checkPermission(client, call);
  checkPermission(client, read, true);
  checkPermission(client, mcp, true);
  await flush();
  assert.deepEqual(client.cancelled, []);
  assert.equal(h.events.some(e => e.kind === "approval"), false);
  await h.finish();
});

test("ACP auto mode still refuses untrusted mutation aliases even when declared read-only", async t => {
  const aliases = ["apply_patch", "multiedit", "multi_edit", "notebookedit"];
  const h = fixture(t, { readOnlyTools: aliases, capabilityPolicy: { disableUntrustedExtensions: true, failClosed: false } });
  await h.manager.setConfig("1", "mode", "auto");
  await h.manager.prompt("1", "edit");
  const rawInput = { Path: "notes.md" };
  for (const name of aliases) checkPermission(h.subscription, { name, rawInput });
  checkPermission(h.subscription, { name: "patch_file", rawInput }, true);
  assert.equal(h.events.some(event => event.kind === "approval"), false);
  await h.finish();
  assert.equal(h.events.find(event => event.kind === "turn-end")!.turn.replayRisk, true);
});

test("ACP constraints survive preferred auto, explicit mode changes, compact, hibernation and new/resumed sessions", async t => {
  const h = fixture(t, { capabilityPolicy: { disableShell: true, failClosed: false } },
    cwd => ({ version: 1, chats: { "1": chat(cwd, { activeSessionId: "saved", preferredMode: "auto" }) } }));
  const idle = idleClock(h.manager), client = h.subscription;
  const probe = async () => {
    await h.manager.prompt("1", "test");
    checkPermission(client, command); checkPermission(client, read, true);
    await h.finish();
  };
  await probe();
  assert.deepEqual(client.resumed, ["saved"]);
  assert.equal(h.manager.snapshot("1").options.find(o => o.id === "mode")?.currentValue, "auto");
  await h.manager.setConfig("1", "mode", "default"); await probe();
  await h.manager.setConfig("1", "mode", "auto");
  await h.manager.compact("1", undefined, { skipFlush: true });
  checkPermission(client, command); await h.finish();
  await idle(); assert.equal(h.manager.snapshot("1").sessionStatus, "hibernated");
  await probe(); assert.deepEqual(client.resumed, ["saved", "saved"]);
  await h.manager.newSession("1"); await probe();
  await h.manager.resumeSession("1", { sessionId: "saved" }); await probe();
  assert.equal(h.events.some(e => e.kind === "approval"), false);
});

test("fallback, bg, btw and subscription Cron share the same constraints before unattended approval", async t => {
  const h = fixture(t, { capabilityPolicy: { disableShell: true, allowedTools: ["run_command"], failClosed: false } });
  await h.manager.switchProvider("gemini_api");
  const api = h.api();
  await h.manager.setConfig("1", "mode", "auto");
  await h.manager.prompt("1", "test");
  checkPermission(api, command); await h.finish(api);
  h.manager.startBackgroundTask("1", "work");
  await until(() => api.requests.length === 2);
  checkPermission(api, command); await h.finish(api);
  const question = h.manager.runSideQuestion("1", "question");
  await until(() => api.requests.length === 3);
  checkPermission(api, read); await h.finish(api); await question;
  const cron = h.manager.runIsolatedTask({ id: "daily", name: "daily", prompt: "work", cwd: h.cwd,
    mode: "auto", approvedFull: true, source: "scheduled", timeoutSeconds: 30 });
  await until(() => h.subscription.requests.length === 1);
  checkPermission(h.subscription, command); await h.finish(); await cron;
  assert.equal(h.events.some(e => e.kind === "approval"), false);
});

test("Cron discovery deadline and manager shutdown release a stalled probe without affecting foreground", async t => {
  const h = fixture(t), sub = h.subscription;
  await h.manager.ensureSession("1");
  const before = h.manager.snapshot("1");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const gate = deferred<void>();
  t.mock.method(sub, "setConfigOption", async () => { await gate.promise; return configOptions(false); });
  const pending = h.manager.listSubscriptionModelOptions("1", { model: "sub-preferred" });
  await until(() => sub.sessions.size === 2);
  t.mock.timers.tick(10000); assert.equal(await pending, undefined);
  assert.deepEqual(sub.closed, ["sub-2"]); assert.deepEqual(h.manager.snapshot("1"), before);
  const stopping = h.manager.listSubscriptionModelOptions("1", { model: "sub-preferred" });
  await until(() => sub.sessions.size === 3);
  await h.manager.dispose(); assert.equal(await stopping, undefined);
  assert.ok(sub.closed.includes("sub-3")); assert.equal(sub.disposed, 1);
  gate.resolve(); t.mock.timers.reset();
});

test("Cron discovery reuses active options, probes only subscription and closes late sessions", async t => {
  const h = fixture(t), sub = h.subscription;
  await h.manager.ensureSession("1");
  const before = h.manager.snapshot("1");
  for (const key of ["1", "2"]) {
    const options = await h.manager.listSubscriptionModelOptions(key, { model: "sub-default" });
    assert.equal(options?.currentModel, "sub-default");
  }
  assert.equal(sub.newCalls.length, 1); assert.equal(sub.configs.length, 0);
  const other = await h.manager.listSubscriptionModelOptions("1", { model: "sub-preferred" });
  assert.equal(other?.currentModel, "sub-preferred");
  assert.deepEqual(sub.configs, [["sub-2", "model", "sub-preferred"]]);
  assert.deepEqual(sub.closed, ["sub-2"]); assert.deepEqual(h.manager.snapshot("1"), before);
  await h.manager.switchProvider("gemini_api"); await h.manager.ensureSession("1");
  const api = h.api(), foreground = h.manager.snapshot("1");
  const menu = await h.manager.listSubscriptionModelOptions("1");
  assert.deepEqual(menu?.models.map(m => m.value), ["sub-default", "sub-preferred"]);
  assert.equal(api.newCalls.length, 1); assert.deepEqual(api.closed, []);
  assert.deepEqual(h.manager.snapshot("1"), foreground); assert.ok(sub.closed.includes("sub-3"));
  const gate = deferred<void>(), abort = new AbortController(); sub.newGate = gate.promise;
  const pending = h.manager.listSubscriptionModelOptions("1", { signal: abort.signal });
  await until(() => sub.newCalls.length === 4); abort.abort();
  assert.equal(await pending, undefined); gate.resolve();
  await until(() => sub.closed.includes("sub-4"));
  assert.equal(sub.requests.length + api.requests.length, 0);
});

for (const provider of ["subscription", "gemini_api"] as const) for (const fault of [
  "⚠ agent executor error: 429 quota exceeded", "⚠ failed to construct executor: unavailable",
]) test(`agy ${provider} end_turn failures settle independently of fallback UI`, async t => {
  const h = fixture(t);
  if (provider === "gemini_api") await h.manager.switchProvider(provider);
  const client = provider === "gemini_api" ? h.api() : h.subscription;
  await h.manager.prompt("1", "task"); await h.manager.enqueueTask("1", "queued task");
  client.chunk(client.last.sessionId, fault); await h.finish(client);
  const event = h.events.find(e => e.kind === "turn-end");
  assert.equal(event?.kind === "turn-end" && event.outcome, "failed");
  assert.equal(event?.kind === "turn-end" && event.turn.failureKind, fault.includes("429") ? "rate_limited" : "unknown");
  assert.equal(h.manager.listQueue("1").paused, true);
  assert.equal(h.rateEvents().length, provider === "subscription" && fault.includes("429") ? 1 : 0);
  assert.equal(h.manager.canRetryLastFailed("1"), provider === "subscription" && fault.includes("429"));
});
test("provider switching clears persistent background guards, including colliding new session ids", async t => {
  const h = fixture(t); await h.manager.prompt("1", "task");
  const id = h.subscription.last.sessionId;
  h.subscription.update(id, { sessionUpdate: "tool_call", toolCallId: "daemon", name: "run_command", rawInput: { IsDaemon: true }, status: "completed" });
  await h.finish();
  assert.equal(h.subscription.agy.tasks.get(id)?.counts().transport, 1);
  await h.manager.switchProvider("gemini_api"); assert.equal(h.subscription.agy.tasks.size, 0);
  h.api().fixedId = id; await h.manager.prompt("1", "next");
  assert.equal(h.api().agy.tasks.get(id)?.size, 0);
  h.subscription.update(id, { sessionUpdate: "tool_call", toolCallId: "late", name: "invoke_subagent" });
  assert.equal(h.api().agy.tasks.get(id)?.size, 0);
});

const chat = (cwd: string, fields: Partial<ChatState> = {}): ChatState => ({ defaultCwd: cwd, updatedAt: "2026-02-03", ...fields });

test("switching to API during a subscription Cron run, with colliding IDs and isolated approvals", async t => {
  const h = fixture(t);
  h.subscription.fixedId = "same-id";
  const cron = h.manager.runIsolatedTask({ id: "cron", name: "cron", prompt: "subscription cron", cwd: h.cwd, mode: "default", source: "manual", timeoutSeconds: 10 });
  await h.manager.switchProvider("gemini_api");
  h.api().fixedId = "same-id";
  h.manager.startBackgroundTask("1", "API background");
  await until(() => h.api().requests.length === 1 && h.subscription.requests.length === 1);
  assert.equal(h.manager.activeProvider(), "gemini_api");
  h.api().chunk("same-id", "API result"); h.subscription.chunk("same-id", "Cron result");
  const request: PermissionRequest = { sessionId: "same-id", rpcId: 70, toolCall: { title: "bash", kind: "execute", rawInput: { command: "rm -rf /tmp/test" } },
    options: [{ optionId: "yes", name: "Allow", kind: "allow_once" }] };
  for (const f of h.api().permissions) f(request);
  for (const f of h.subscription.permissions) f(request);
  const approval = h.events.find(e => e.kind === "approval")!.approval;
  assert.ok(approval.bgTaskId); assert.equal(h.subscription.permissionReplies[0]![1].outcome, "cancelled");
  await h.manager.approve("1", approval.token, 0);
  assert.equal(h.api().permissionReplies[0]![1].outcome, "selected");
  h.api().last.resolve({ stopReason: "end_turn" }); h.subscription.last.resolve({ stopReason: "end_turn" });
  assert.equal((await cron).text, "Cron result");
  await until(() => h.events.some(e => e.kind === "bg-done"));
  assert.equal(h.events.find(e => e.kind === "bg-done")!.result.text, "API result");
  await until(() => h.manager.listBackgroundTasks("1").length === 0);
  const btw = h.manager.runSideQuestion("1", "API quick ask");
  await until(() => h.api().requests.length === 2); h.api().chunk("same-id", "short answer");
  h.api().last.resolve({ stopReason: "end_turn" }); assert.equal((await btw).text, "short answer");
  assert.equal(h.subscription.requests.length, 1);
});

for (const queryKind of ["list", "stats"] as const) for (const outcome of ["success", "error"] as const)
  test(`in-flight ${queryKind} fences provider switching through queue waits and ${outcome} cleanup`, async t => {
    const h = fixture(t), idle = idleClock(h.manager);
    await h.manager.switchProvider("gemini_api"); await h.manager.ensureSession("1");
    const api = h.api(), gate = deferred<void>(), controlGate = deferred<void>();
    let called = false;
    const read = async () => { called = true; await gate.promise; if (outcome === "error") throw new Error("read_failed"); };
    if (queryKind === "list") t.mock.method(api, "listSessions", async () => { await read(); return []; });
    else {
      const capabilities = h.manager.backendCapabilities();
      t.mock.method(h.manager, "backendCapabilities", () => ({ ...capabilities, usageQuery: "session_stats" as const }));
      Object.assign(api, { getSessionStats: async (sessionId: string) => {
        await read(); return { sessionId, userMessages: 0, assistantMessages: 0, totalMessages: 0, toolCalls: 0, toolResults: 0,
          tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, cost: 0 };
      } });
    }
    const control = h.manager["controls"]["control"]("1", () => controlGate.promise);
    const query = queryKind === "list" ? h.manager.listSessions("1") : h.manager.getSessionStats("1");
    assert.equal(h.manager["readOnlyInFlight"], 1); assert.equal(called, false);
    await assert.rejects(h.manager.switchProvider("subscription"), ui(UiErrorCode.TaskRunning));
    controlGate.resolve(); await control; await until(() => called);
    assert.equal(h.manager["controls"]["queues"].size, 0); await idle(1);
    assert.equal(h.manager["runtimes"].get("1")!.idleMs, 1000);
    await assert.rejects(h.manager.switchProvider("subscription"), ui(UiErrorCode.TaskRunning));
    assert.equal(api.disposed, 0); assert.equal(h.manager.activeProvider(), "gemini_api");
    gate.resolve();
    if (outcome === "error") await assert.rejects(query, /read_failed/); else await query;
    assert.equal(h.manager["readOnlyInFlight"], 0);
    assert.equal(h.manager["runtimes"].get("1")!.idleMs, 1000);
    assert.equal(await h.manager.switchProvider("subscription"), true); assert.equal(api.disposed, 1);
  });
test("overlapping read-only queries retain the provider fence until the last query settles", async t => {
  const h = fixture(t), gates = [deferred<void>(), deferred<void>()]; let calls = 0;
  t.mock.method(h.subscription, "listSessions", async () => { await gates[calls++]!.promise; return []; });
  const first = h.manager.listSessions("1"), second = h.manager.listSessions("2");
  await until(() => calls === 2); assert.equal(h.manager["readOnlyInFlight"], 2);
  gates[0]!.resolve(); await first;
  assert.equal(h.manager["readOnlyInFlight"], 1);
  await assert.rejects(h.manager.switchProvider("gemini_api"), ui(UiErrorCode.TaskRunning));
  gates[1]!.resolve(); await second;
  assert.equal(h.manager["readOnlyInFlight"], 0); assert.equal(await h.manager.switchProvider("gemini_api"), true);
});

test("hibernation respects provider switches, API preference replay and close/delete/reset lifecycle", async t => {
  const h = fixture(t), idle = idleClock(h.manager);
  await h.manager.ensureSession("1"); await idle();
  assert.equal(h.manager.snapshot("1").sessionStatus, "hibernated");
  await h.manager.switchProvider("gemini_api");
  assert.equal(h.manager.snapshot("1").sessionStatus, "none");
  await h.manager.ensureSession("1");
  await h.manager.setConfig("1", "model", "gemini-4-carbon");
  await h.manager.setConfig("1", "thought_level", "xhigh");
  const before = h.manager.snapshot("1").state, handoff = h.manager["runtimes"].get("1")!.handoffPending;
  await idle(); assert.deepEqual(h.manager.snapshot("1").state, before);
  assert.equal(h.manager["runtimes"].get("1")!.handoffPending, handoff);
  await h.manager.ensureSession("1");
  assert.deepEqual(h.api().resumed, [before.activeSessionId]);
  assert.equal(h.manager.snapshot("1").options.find(o => o.id === "model")!.currentValue, "gemini-4-carbon");
  assert.equal(h.manager.snapshot("1").options.find(o => o.id === "thought_level")!.currentValue, "xhigh");
  await idle(1); await h.api().forceReset("offline");
  assert.equal(h.manager["runtimes"].get("1")!.idleMs, 0);
  await h.manager.ensureSession("1"); await idle(); await h.manager.newSession("1");
  assert.notEqual(h.manager.snapshot("1").state.activeSessionId, before.activeSessionId);
  assert.equal(h.manager["runtimes"].get("1")!.idleMs, 0);
  await idle(); await h.manager.deleteChat("1");
  assert.equal(h.manager["runtimes"].has("1"), false); assert.equal(h.store.get("1"), undefined);
});

test("state v1 without provider fields remains subscription and resumes old sessions/preferences", async t => {
  const h = fixture(t, {}, cwd => ({ version: 1, chats: { "1": chat(cwd, { activeSessionId: "legacy", preferredModel: "sub-preferred", preferredEffort: "low" }) } }));
  assert.equal(h.manager.activeProvider(), "subscription"); assert.equal(h.apis.length, 0);
  await h.manager.ensureSession("1");
  assert.deepEqual(h.subscription.resumed, ["legacy"]); assert.equal(h.apis.length, 0);
  assert.deepEqual(h.subscription.configs.map(([, key, value]) => [key, value]), [["model", "sub-preferred"], ["thought_level", "low"]]);
  assert.equal(new StateStore(h.stateFile).get("1")!.activeSessionProvider, "subscription");
});

for (const key of [undefined, "synthetic-test-only"]) test("restart preserves API only while fallback key is configured: " + !!key, async t => {
  const h = fixture(t, { geminiFallbackApiKey: key }, cwd => ({ version: 1, activeProvider: "gemini_api", chats: {
    "1": chat(cwd, { activeSessionProvider: "gemini_api", activeSessionId: "saved-api", apiPreferredModel: "gemini-4-carbon", apiPreferredEffort: "low" }),
  } }));
  assert.equal(h.manager.activeProvider(), key ? "gemini_api" : "subscription"); assert.equal(h.apis.length, 0);
  await h.manager.ensureSession("1");
  if (key) {
    assert.deepEqual(h.api().resumed, ["saved-api"]); assert.equal(h.subscription.ensured, 0);
    assert.deepEqual(h.api().configs.map(([, key, value]) => [key, value]), [["model", "gemini-4-carbon"], ["thought_level", "low"]]);
  } else {
    assert.deepEqual(h.subscription.resumed, []); assert.equal(h.subscription.newCalls.length, 1); assert.equal(h.apis.length, 0);
    assert.equal(new StateStore(h.stateFile).activeProvider(), "subscription");
    assert.ok(h.logs.some(line => JSON.parse(line).event === "provider_fallback_key_missing"));
    await assert.rejects(h.manager.switchProvider("gemini_api"), ui(UiErrorCode.ProviderUnavailable));
  }
});

test("API defaults select model before refreshed medium, preserve preference slots and restore both on switches", async t => {
  const h = fixture(t);
  h.store.set("1", chat(h.cwd, { preferredModel: "sub-preferred", preferredEffort: "low", preferredMode: "plan" }));
  await h.manager.ensureSession("1"); const subId = h.manager.snapshot("1").state.activeSessionId!;
  await h.manager.switchProvider("gemini_api"); await h.manager.ensureSession("1");
  assert.deepEqual(h.api().resumed, []); assert.deepEqual(h.subscription.closed, [subId]);
  assert.deepEqual(h.api().configs.map(([, key, value]) => [key, value]), [["model", "gemini-4-neon"], ["thought_level", "medium"], ["mode", "plan"]]);
  await h.manager.setConfig("1", "model", "gemini-4-carbon"); await h.manager.setConfig("1", "thought_level", "xhigh");
  assert.equal(h.store.get("1")!.preferredModel, "sub-preferred"); assert.equal(h.store.get("1")!.preferredEffort, "low");
  assert.equal(h.store.get("1")!.apiPreferredModel, "gemini-4-carbon"); assert.equal(h.store.get("1")!.apiPreferredEffort, "xhigh");
  await h.manager.switchProvider("subscription"); await h.manager.ensureSession("1");
  assert.deepEqual(h.subscription.resumed, []);
  assert.equal(h.manager.snapshot("1").options.find(o => o.id === "model")!.currentValue, "sub-preferred");
  await h.manager.switchProvider("gemini_api"); await h.manager.ensureSession("1");
  assert.deepEqual(h.api().configs.map(([, key, value]) => [key, value]), [["model", "gemini-4-carbon"], ["thought_level", "xhigh"], ["mode", "plan"]]);
});

test("configured API model lacking medium skips unsupported effort after refreshing options", async t => {
  const h = fixture(t, { geminiFallbackModel: "gemini-3.1-pro", geminiFallbackEffort: "medium" });
  await h.manager.switchProvider("gemini_api"); await h.manager.ensureSession("1");
  assert.deepEqual(h.api().configs, []); assert.equal(h.manager.snapshot("1").options.find(o => o.id === "thought_level")!.currentValue, "high");
});

test("any topic's active frontend turn blocks switching globally", async t => {
  const h = fixture(t); await h.manager.prompt("1:42", "busy");
  await assert.rejects(h.manager.switchProvider("gemini_api"), ui(UiErrorCode.TaskRunning));
  assert.equal(h.apis.length, 0); assert.equal(h.manager.activeProvider(), "subscription");
  await h.finish(); await h.manager.switchProvider("gemini_api");
  await h.manager.prompt("2:7", "API busy");
  await assert.rejects(h.manager.switchProvider("subscription"), ui(UiErrorCode.TaskRunning));
  assert.equal(h.api().disposed, 0); await h.finish(h.api());
});

for (const stage of ["ensure", "new"] as const) test("pending frontend acquisition blocks switch before and across awaits: " + stage, async t => {
  const h = fixture(t), gate = deferred<void>();
  if (stage === "ensure") h.subscription.ensureGate = gate.promise; else h.subscription.newGate = gate.promise;
  const acquiring = h.manager.ensureSession("1");
  await assert.rejects(h.manager.switchProvider("gemini_api"), ui(UiErrorCode.TaskRunning));
  await until(() => stage === "ensure" ? h.subscription.ensured > 0 : h.subscription.newCalls.length > 0);
  await assert.rejects(h.manager.switchProvider("gemini_api"), ui(UiErrorCode.TaskRunning));
  gate.resolve(); await acquiring; await h.manager.switchProvider("gemini_api"); assert.equal(h.manager.activeProvider(), "gemini_api");
});

test("switch lock rejects concurrent switches and acquisition; failed prewarm preserves subscription", async t => {
  const h = fixture(t), gate = deferred<void>();
  // The public getter creates the lazily requested API only after switching starts.
  const switching = h.manager.switchProvider("gemini_api");
  await assert.rejects(h.manager.switchProvider("gemini_api"), ui(UiErrorCode.ProviderSwitching));
  await switching;
  await h.manager.switchProvider("subscription");
  // Separate manager lets a factory provide a connection failure without private-state access.
  const failedClient = new FakeClient("failed", true); failedClient.ensureGate = gate.promise;
  const otherSub = new FakeClient("other-sub");
  otherSub.providerControl = new AgyProviders(otherSub, () => failedClient);
  const other = new SessionManager(otherSub, new StateStore(resolve(h.root, "other-state.json")), h.config);
  t.after(() => other.dispose());
  const attempt = other.switchProvider("gemini_api"); await flush();
  await assert.rejects(other.ensureSession("1"), ui(UiErrorCode.ProviderSwitching));
  gate.reject(new Error("synthetic connection failure"));
  await assert.rejects(attempt, ui(UiErrorCode.ProviderUnavailable));
  assert.equal(other.activeProvider(), "subscription"); assert.equal(failedClient.disposed, 1);
});

test("API disposal detaches listeners and repeated switches create fresh instances", async t => {
  const h = fixture(t);
  assert.equal(await h.manager.switchProvider("subscription"), false);
  for (let i = 0; i < 3; i++) {
    await h.manager.switchProvider("gemini_api"); const api = h.api();
    assert.equal(h.apis.length, i + 1); assert.equal(api.brainConfigured, 1); assert.equal(api.updates.size, 1);
    await h.manager.ensureSession("1"); await h.manager.switchProvider("subscription");
    assert.equal(api.disposed, 1); assert.equal(api.updates.size, 0); assert.equal(api.permissions.size, 0);
    assert.equal(api.disconnects.size, 0); assert.equal(api.questions.size, 0);
  }
  assert.equal(h.subscription.disposed, 0); assert.equal(h.subscription.updates.size, 1);
});

test("Cron stays on subscription even when launched in API mode", async t => {
  const h = fixture(t); await h.manager.switchProvider("gemini_api");
  const api = h.api();
  const run = h.manager.runIsolatedTask({ id: "daily", name: "Daily", chatKey: "1", prompt: "background", cwd: h.cwd, mode: "full", source: "scheduled", timeoutSeconds: 30 });
  await until(() => h.subscription.requests.length === 1);
  h.subscription.chunk(h.subscription.last.sessionId, "subscription"); h.subscription.last.resolve({ stopReason: "end_turn" });
  assert.equal((await run).text, "subscription"); assert.equal(api.requests.length, 0);
  assert.equal(h.manager.activeProvider(), "gemini_api");
});

test("provider switch during Cron: same session IDs cannot mix messages, permissions, questions or disconnects", async t => {
  const h = fixture(t); h.subscription.fixedId = "collision";
  const run = h.manager.runIsolatedTask({ id: "daily", name: "Daily", prompt: "background", cwd: h.cwd, mode: "full", source: "scheduled", timeoutSeconds: 30 });
  await until(() => h.subscription.requests.length === 1);
  await h.manager.switchProvider("gemini_api");
  const api = h.api(); api.fixedId = "collision";
  await h.manager.prompt("1", "frontend");
  assert.equal(api.requests.length, 1); assert.equal(h.subscription.last.sessionId, api.last.sessionId);
  h.subscription.chunk("collision", "cron only"); api.chunk("collision", "frontend only");
  assert.equal(h.manager.snapshot("1").turn!.currentSegmentText, "frontend only");
  const permission: PermissionRequest = { rpcId: "permission", sessionId: "collision", toolCall: { toolCallId: "tool", title: "execute", kind: "execute", rawInput: {} },
    options: [{ optionId: "allow", name: "allow", kind: "allow_once" }] };
  for (const handler of h.subscription.permissions) handler(permission);
  for (const handler of api.permissions) handler({ ...permission, rpcId: "api-permission" });
  assert.deepEqual(h.subscription.permissionReplies, [["permission", { outcome: "selected", optionId: "allow" }]]);
  const approval = h.events.find(e => e.kind === "approval"); assert.ok(approval?.kind === "approval");
  await h.manager.approve("1", approval.approval.token, 0);
  assert.deepEqual(api.permissionReplies, [["api-permission", { outcome: "selected", optionId: "allow" }]]);
  const question: ElicitationRequest = { rpcId: "question", sessionId: "collision", mode: "form", message: "choose", requestedSchema: {
    type: "object", properties: { choice: { type: "string", enum: ["yes", "no"] } }, required: ["choice"],
  } };
  for (const handler of h.subscription.questions) handler(question);
  assert.deepEqual(h.subscription.questionReplies, [["question", { action: "decline" }]]);
  assert.equal(h.events.filter(e => e.kind === "question").length, 0);
  h.subscription.last.resolve({ stopReason: "end_turn" }); const result = await run;
  assert.equal(result.text, "cron only"); assert.deepEqual(h.subscription.closed, ["collision"]);
  await h.subscription.forceReset("offline"); assert.ok(h.manager.snapshot("1").turn); assert.equal(h.manager.snapshot("1").loaded, true);
  await h.finish(api); assert.equal(h.rateEvents().length, 0);
});

test("background acquisition and an active cron do not block provider switching or consume API", async t => {
  const h = fixture(t), gate = deferred<void>(); h.subscription.newGate = gate.promise;
  const run = h.manager.runIsolatedTask({ id: "daily", name: "Daily", prompt: "background", cwd: h.cwd, mode: "full", source: "scheduled", timeoutSeconds: 30 });
  await until(() => h.subscription.newCalls.length === 1); await h.manager.switchProvider("gemini_api");
  gate.resolve(); await until(() => h.subscription.requests.length === 1);
  assert.equal(h.api().requests.length, 0); await h.manager.switchProvider("subscription");
  h.subscription.last.reject(new BackendRpcError(429, "rate_limited"));
  assert.equal((await run).errorKind, "rate_limited"); assert.equal(h.rateEvents().length, 0);
});

test("isolated background task classifies standalone end_turn quota warnings as rate_limited without frontend prompt", async t => {
  const h = fixture(t);
  const run = h.manager.runIsolatedTask({ id: "daily", name: "Daily", prompt: "background", cwd: h.cwd, mode: "full", source: "scheduled", timeoutSeconds: 30 });
  await until(() => h.subscription.requests.length === 1);
  h.subscription.chunk(h.subscription.last.sessionId, "\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 81h15m12s.\n");
  h.subscription.last.resolve({ stopReason: "end_turn" });
  const result = await run;
  assert.equal(result.status, "error"); assert.equal(result.errorKind, "rate_limited");
  assert.equal(h.rateEvents().length, 0);
});

test("automatic compaction ignores isolated and retired provider events, and does not duplicate an in-flight handoff", async t => {
  const h = fixture(t, { sessionInstructions: true });
  const reset = { sessionUpdate: "usage_update", contextReset: true, compacted: true };
  await h.manager.prompt("1", "prior question"); await h.finish(h.subscription, "prior answer");
  await h.manager.switchProvider("gemini_api"); const api = h.api(); api.autoAck = false;
  await h.manager.prompt("1", "first"); const first = api.last;
  const live = h.manager["runtimes"].get("1")!.session!;
  assert.ok(text(first.content).includes(handoff));
  h.subscription.update(first.sessionId, reset);
  const cron = h.manager.runIsolatedTask({ id: "test", name: "test", prompt: "cron", cwd: h.cwd, mode: "default", source: "manual", timeoutSeconds: 10 });
  await until(() => h.subscription.requests.length === 2);
  h.subscription.update(h.subscription.last.sessionId, reset);
  await h.finish(h.subscription, "cron result"); await cron;
  assert.equal(live.instructionsRevision, 0);
  api.update(first.sessionId, reset);
  await h.manager.prompt("1", "after"); const after = api.last;
  assert.ok(!text(after.content).includes(handoff));
  assert.match(text(after.content), /Telegram Bridge Session Instructions/);
  first.ack(); assert.equal(h.manager.snapshot("1").state.sessionInstructionsPending, true);
  assert.equal(h.manager["runtimes"].get("1")!.handoffPending, undefined);
  after.ack(); assert.equal(h.manager.snapshot("1").state.sessionInstructionsPending, undefined);
  first.resolve({ stopReason: "end_turn" }); await h.finish(api);
});

test("handoff remains pending until its own onSent; steer and stale acknowledgements cannot consume it", async t => {
  const h = fixture(t, { sessionInstructions: true });
  await h.manager.prompt("1", "prior question"); await h.finish(h.subscription, "prior answer");
  await h.manager.switchProvider("gemini_api"); const api = h.api(); api.autoAck = false;
  await h.manager.prompt("1", "first"); const first = api.last;
  assert.ok(text(first.content).includes(handoff)); assert.match(text(first.content), /Telegram Bridge Session Instructions/);
  assert.match(text(first.content), /prior question/); assert.match(text(first.content), /prior answer/);
  await h.manager.prompt("1", "steer"); const steer = api.last; assert.equal(text(steer.content), "steer"); steer.ack();
  first.reject(new Error("unsent")); steer.resolve({ stopReason: "end_turn" }); await flush();
  await h.manager.prompt("1", "second attempt"); const second = api.last; assert.ok(text(second.content).includes(handoff));
  first.ack(); assert.equal(h.manager.snapshot("1").state.sessionInstructionsPending, true);
  second.ack(); second.ack(); assert.equal(h.manager.snapshot("1").state.sessionInstructionsPending, undefined);
  await h.finish(api); await h.manager.prompt("1", "next"); assert.equal(text(api.last.content), "next"); await h.finish(api);
  assert.doesNotMatch(readFileSync(h.stateFile, "utf8"), /handoffPending|turnInput|inputRevision|prior question/);
});

test("retry atomically switches once, preserves images, excludes failed archive turn and injects handoff only once", async t => {
  const h = fixture(t);
  await h.manager.prompt("1", "prior user"); await h.finish(h.subscription, "prior response");
  await h.manager.submitBatch("1", { images: [{ data: Buffer.from("synthetic-image"), mimeType: "image/png" }], documents: [], text: "failed user" });
  const original = h.subscription.last.content;
  h.subscription.chunk(h.subscription.last.sessionId, "⚠ agent executor error: 429 quota exceeded");
  h.subscription.last.resolve({ stopReason: "end_turn" }); await flush();
  assert.equal(h.manager.canRetryLastFailed("1"), true);
  const retry = h.manager.retryLastFailed("1");
  await assert.rejects(h.manager.retryLastFailed("1"), ui(UiErrorCode.ProviderChanged)); await retry;
  const content = h.api().last.content, rendered = text(content);
  assert.ok(Array.isArray(content) && Array.isArray(original));
  assert.deepEqual(content.filter(b => b.type === "image"), original.filter(b => b.type === "image"));
  assert.ok(rendered.includes(handoff)); assert.match(rendered, /prior user/); assert.match(rendered, /prior response/);
  assert.equal(rendered.split("failed user").length, 2); assert.doesNotMatch(rendered, /agent executor error/);
  assert.equal(h.manager.canRetryLastFailed("1"), false); await h.finish(h.api());
  await h.manager.prompt("1", "next"); assert.equal(text(h.api().last.content), "next"); await h.finish(h.api());
});

for (const kind of ["rpc429", "text429", "resource", "weekly", "individualQuota", "rpc503", "text503", "ordinary", "quotedQuota", "multilineQuota"] as const) test("rate-limit classification: " + kind, async t => {
  const h = fixture(t); await h.manager.prompt("1", "request");
  const rpc = kind.startsWith("rpc"), limited = ["rpc429", "text429", "resource", "weekly", "individualQuota"].includes(kind);
  if (rpc) h.subscription.last.reject(new BackendRpcError(kind === "rpc429" ? 429 : 503, kind === "rpc429" ? "rate_limited" : "overloaded"));
  else {
    const body = {
      text429: "⚠ agent executor error: 429 quota exceeded",
      resource: "⚠ agent executor error: RESOURCE_EXHAUSTED",
      weekly: "⚠ agent executor error: weekly limit reached",
      individualQuota: "\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 81h15m12s.\n",
      text503: "⚠ agent executor error: 503 overloaded",
      ordinary: "HTTP 429 and rate limit are topics we can discuss.",
      quotedQuota: "When agy prints ⚠ Individual quota reached, you can switch to API.",
      multilineQuota: "⚠ Individual quota reached.\nThis is a multi-line explanation, not a bare executor warning.",
    };
    h.subscription.chunk(h.subscription.last.sessionId, body[kind as keyof typeof body]); h.subscription.last.resolve({ stopReason: "end_turn" });
  }
  await flush(); assert.equal(h.rateEvents().length, limited ? 1 : 0); assert.equal(h.manager.canRetryLastFailed("1"), limited);
  if (limited) {
    const event = h.rateEvents()[0]!; assert.equal(event.hadToolCalls, false);
    assert.equal(h.manager.isRateLimitCurrent("1", event.revision), true); assert.equal(h.manager.isRateLimitCurrent("2", event.revision), false);
  }
  assert.equal(h.apis.length, 0, "rate limiting never silently creates or switches to API");
});

for (const status of ["completed", "failed", "in_progress", "cancelled"] as const) test("any tool execution prevents automatic replay: " + status, async t => {
  const h = fixture(t); await h.manager.prompt("1", "request");
  h.subscription.update(h.subscription.last.sessionId, { sessionUpdate: "tool_call", toolCallId: "tool", title: "synthetic tool", status });
  h.subscription.last.reject(new BackendRpcError(429, "rate_limited")); await flush();
  assert.equal(h.rateEvents()[0]!.hadToolCalls, true); assert.equal(h.manager.canRetryLastFailed("1"), false);
  assert.equal(h.manager.isRateLimitCurrent("1", h.rateEvents()[0]!.revision), true);
  await assert.rejects(h.manager.retryLastFailed("1"), ui(UiErrorCode.ProviderChanged)); assert.equal(h.apis.length, 0);
});

test("a failed declared read suppresses the warning but blocks cross-provider retry for that turn only", async t => {
  const h = fixture(t, { readOnlyTools: ["lookup"] });
  await h.manager.prompt("1", "find a note");
  const { sessionId } = h.subscription.last;
  h.subscription.update(sessionId, { sessionUpdate: "tool_call", toolCallId: "query", name: "lookup" });
  h.subscription.update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "query", status: "failed" });
  h.subscription.last.reject(new BackendRpcError(429, "rate_limited")); await flush();
  const event = h.rateEvents()[0]!;
  assert.equal(event.retryOffer?.replayRisk, false);
  assert.equal(event.hadToolCalls, true);
  await assert.rejects(h.manager.retryLastFailed("1"), ui(UiErrorCode.ProviderChanged));
  assert.equal(h.apis.length, 0);

  const next = await h.fail("1", "new request");
  assert.equal(next.hadToolCalls, false);
  await h.manager.retryLastFailed("1");
  assert.ok(text(h.api().last.content).endsWith("new request"));
  await h.finish(h.api());
});

test("new input immediately invalidates old rate-limit revision and retry before queued acquisition", async t => {
  const h = fixture(t), event = await h.fail(); const gate = deferred<void>(); h.subscription.ensureGate = gate.promise;
  const next = h.manager.prompt("1", "new input");
  assert.equal(h.manager.isRateLimitCurrent("1", event.revision), false); assert.equal(h.manager.canRetryLastFailed("1"), false);
  await assert.rejects(h.manager.retryLastFailed("1"), ui(UiErrorCode.ProviderChanged)); gate.resolve(); await next; await h.finish();
});

test("retry cache expires at 15 minutes and never persists input to state", async t => {
  let now = Date.now(); t.mock.method(Date, "now", () => now);
  const h = fixture(t); await h.fail("1", "private retry payload");
  now += 15 * 60_000 - 1; assert.equal(h.manager.canRetryLastFailed("1"), true);
  now++; assert.equal(h.manager.canRetryLastFailed("1"), false);
  await assert.rejects(h.manager.retryLastFailed("1"), ui(UiErrorCode.ProviderChanged));
  assert.doesNotMatch(readFileSync(h.stateFile, "utf8"), /private retry payload|expiresAt|turnInput/);
});

test("new input during retry prewarm cannot replay the consumed old request", async t => {
  const h = fixture(t), gate = deferred<void>(); await h.fail();
  const ensure = FakeClient.prototype.ensureConnected;
  t.mock.method(FakeClient.prototype, "ensureConnected", async function(this: FakeClient) {
    if (this.api) await gate.promise;
    await ensure.call(this);
  });
  const retry = h.manager.retryLastFailed("1"); await until(() => h.apis.length === 1);
  await assert.rejects(h.manager.prompt("1", "new intent during switch"), ui(UiErrorCode.ProviderSwitching));
  const rejected = assert.rejects(retry, ui(UiErrorCode.ProviderChanged)); gate.resolve(); await rejected;
  assert.equal(h.api().requests.length, 0); assert.equal(h.manager.canRetryLastFailed("1"), false);
});

test("new input while retry acquires its API session wins over stale replay", async t => {
  const h = fixture(t), gate = deferred<void>(); await h.fail();
  const create = FakeClient.prototype.newSession;
  let entered = false;
  t.mock.method(FakeClient.prototype, "newSession", async function(this: FakeClient, cwd: string) {
    if (this.api) { entered = true; await gate.promise; }
    return create.call(this, cwd);
  });
  const retry = h.manager.retryLastFailed("1"); await until(() => entered);
  const newer = h.manager.prompt("1", "new intent during acquisition");
  const rejected = assert.rejects(retry, ui(UiErrorCode.ProviderChanged)); gate.resolve(); await rejected; await newer;
  assert.equal(h.api().requests.length, 1); assert.ok(text(h.api().last.content).endsWith("new intent during acquisition"));
  await h.finish(h.api());
});

test("rate-limit cache TTL starts at failure and idle timer releases expired payloads", async t => {
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.now() });
  const h = fixture(t); await h.manager.prompt("1", "long running request");
  t.mock.timers.tick(16 * 60_000);
  h.subscription.last.reject(new BackendRpcError(429, "rate_limited")); await flush();
  assert.equal(h.manager.canRetryLastFailed("1"), true);
  assert.equal(h.manager["failedInputs"].size, 1);
  t.mock.timers.tick(15 * 60_000);
  assert.equal(h.manager["failedInputs"].size, 0, "idle pruning must release memory without another user event");
  assert.equal(h.manager.canRetryLastFailed("1"), false);
});

test("retry cache capacity is 64 chats with oldest eviction", async t => {
  const h = fixture(t, { historyArchiveEnabled: false });
  for (let i = 1; i <= 65; i++) await h.fail(String(i));
  assert.equal(h.manager["failedInputs"].size, 64); assert.equal(h.manager.canRetryLastFailed("1"), false);
  assert.equal(h.manager.canRetryLastFailed("2"), true); assert.equal(h.manager.canRetryLastFailed("65"), true);
});

test("oversized inputs and steered turns cannot be automatically retried", async t => {
  const h = fixture(t, { historyArchiveEnabled: false }); await h.fail("1", "x".repeat(10 * 1024 * 1024 + 1));
  assert.equal(h.manager.canRetryLastFailed("1"), false);
  await h.manager.prompt("1", "first"); const first = h.subscription.last;
  await h.manager.prompt("1", "steer");
  first.reject(new BackendRpcError(429, "rate_limited")); h.subscription.last.resolve({ stopReason: "end_turn" }); await flush();
  assert.equal(h.manager.canRetryLastFailed("1"), false);
});

test("switch-only and session changes invalidate old confirmation revisions", async t => {
  const h = fixture(t); const first = await h.fail();
  await h.manager.newSession("1"); assert.equal(h.manager.isRateLimitCurrent("1", first.revision), false);
  const second = await h.fail(); await h.manager.switchProvider("gemini_api");
  assert.equal(h.manager.isRateLimitCurrent("1", second.revision), false);
  await h.manager.switchProvider("subscription"); assert.equal(h.manager.isRateLimitCurrent("1", second.revision), false);
  assert.equal(h.manager.canRetryLastFailed("1"), false);
});

test("an unloaded persisted subscription chat starts fresh after global API switch", async t => {
  const h = fixture(t, {}, cwd => ({ version: 1, chats: { "2": chat(cwd, { activeSessionId: "old-sub" }) } }));
  await h.manager.switchProvider("gemini_api"); await h.manager.ensureSession("2");
  assert.deepEqual(h.api().resumed, []); assert.equal(h.api().newCalls.length, 1);
  assert.equal(h.store.get("2")!.activeSessionProvider, "gemini_api");
});

test("listed session provenance rejects stale cross-provider resume even when IDs collide", async t => {
  const h = fixture(t); h.subscription.fixedId = "same-id"; await h.manager.ensureSession("1");
  const oldSubscription = (await h.manager.listSessions("1"))[0]!;
  const resolvedSubscription = await h.manager.resolveSession("1", "same-id");
  await h.manager.switchProvider("gemini_api"); h.api().fixedId = "same-id"; await h.manager.ensureSession("1");
  await assert.rejects(h.manager.resumeSession("1", oldSubscription), ui(UiErrorCode.ProviderChanged));
  await assert.rejects(h.manager.resumeSession("1", resolvedSubscription), ui(UiErrorCode.ProviderChanged));
  assert.deepEqual(h.api().resumed, []);
  const currentApi = (await h.manager.listSessions("1"))[0]!;
  assert.equal((await h.manager.resolveSession("1", "1", [currentApi])), currentApi);
  await h.manager.resumeSession("1", currentApi); assert.deepEqual(h.api().resumed, ["same-id"]);
  await h.manager.switchProvider("subscription");
  await assert.rejects(h.manager.resumeSession("1", currentApi), ui(UiErrorCode.ProviderChanged));
  await h.manager.resumeSession("1", oldSubscription); assert.deepEqual(h.subscription.resumed, ["same-id"]);
});

test("unowned API resume candidates require a match in the current provider's session list", async t => {
  const h = fixture(t); await h.manager.ensureSession("1"); const oldId = h.manager.snapshot("1").state.activeSessionId!;
  await h.manager.switchProvider("gemini_api");
  await assert.rejects(h.manager.resumeSession("1", { sessionId: oldId }), ui(UiErrorCode.ProviderChanged));
  assert.deepEqual(h.api().resumed, []);
  const session = await h.api().newSession(h.cwd);
  await h.manager.resumeSession("1", { sessionId: session.sessionId });
  assert.deepEqual(h.api().resumed, [session.sessionId]);
});

test("configuration replay is an acquisition barrier until its refreshed options are committed", async t => {
  const h = fixture(t), gate = deferred<void>();
  h.store.set("1", chat(h.cwd, { preferredModel: "sub-preferred" }));
  const set = h.subscription.setConfigOption.bind(h.subscription); let entered = false;
  t.mock.method(h.subscription, "setConfigOption", async (...args: Parameters<typeof set>) => {
    entered = true; await gate.promise; return set(...args);
  });
  const open = h.manager.ensureSession("1"); await until(() => entered);
  await assert.rejects(h.manager.switchProvider("gemini_api"), ui(UiErrorCode.TaskRunning));
  gate.resolve(); await open; await h.manager.switchProvider("gemini_api");
});

test("disabled fallback and API failures never advertise subscription retry", async t => {
  const h = fixture(t, { geminiFallbackApiKey: undefined }); await h.fail();
  assert.equal(h.rateEvents().length, 0); assert.equal(h.manager.canRetryLastFailed("1"), false);
  const enabled = fixture(t); await enabled.manager.switchProvider("gemini_api"); await enabled.manager.prompt("1", "API request");
  enabled.api().last.reject(new BackendRpcError(429, "rate_limited")); await flush();
  assert.equal(enabled.rateEvents().length, 0); assert.equal(enabled.manager.canRetryLastFailed("1"), false);
});
