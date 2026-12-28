import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { t as text } from "../src/i18n.js";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { loadConfig } from "../src/config.js";
import { SessionManager, type BridgeEvent } from "../src/bridge/session/manager.js";
import { StateStore } from "../src/bridge/state-store.js";
import { AsyncOutputBuffer } from "../src/bridge/session/async-output.js";
import { AGY_CAPABILITIES, PI_CAPABILITIES, type AgentBackend, type AcpCallOptions } from "../src/backend/types.js";
import type { AcpConfigOption, PromptResult, SessionUpdate } from "../src/backend/types.js";
import { deferred, temp, workspaceFixture } from "./fixture-helpers.js";

const drain = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
const piModels = ["default", "saved"].map(id => ({ provider: "test", id }));
function harness(t: TestContext, kind: "agy" | "pi" = "agy", overrides: Partial<ConstructorParameters<typeof SessionManager>[2]> = {}) {
  const { root, cwd, stateFile } = workspaceFixture(t);
  let now = 0, rpc = 0, created = 0;
  const sessions = new Map<string, AcpConfigOption[]>();
  const open = (sessionId: string) => {
    const configOptions = ["model", "thought_level", "mode"].map(id => {
      const values = id === "model" && kind === "pi" ? piModels.map(m => m.provider + "/" + m.id)
        : ["default", id === "mode" ? "plan" : "saved"];
      return { id, name: id, type: "select" as const, currentValue: values[0]!, options: values.map(value => ({ value, name: value })) };
    });
    sessions.set(sessionId, configOptions);
    return { sessionId, configOptions };
  };
  const updates = new Set<(id: string, update: SessionUpdate) => void>();
  const closed: Array<{ id: string; options?: AcpCallOptions }> = [], resumed: string[] = [], configs: string[] = [], events: BridgeEvent[] = [];
  const prompts: string[] = [];
  const requests: Array<ReturnType<typeof deferred<PromptResult>>> = [];
  const client: AgentBackend & Required<Pick<AgentBackend, "getSessionStats">> = {
    capabilities: kind === "pi" ? PI_CAPABILITIES : AGY_CAPABILITIES,
    ...(kind === "pi" && { getModelSnapshot: (id: string) => {
      const value = sessions.get(id)?.find(o => o.id === "model")?.currentValue;
      return { current: piModels.find(m => m.provider + "/" + m.id === value), available: piModels };
    } }),
    ensureConnected: async () => {},
    newSession: async () => open(`s-${++created}`),
    resumeSession: async id => { resumed.push(id); return open(id); },
    closeSession: async (id, options) => { closed.push({ id, options }); },
    listSessions: async () => [],
    setConfigOption: async (id, key, value) => {
      configs.push(key + ":" + value);
      const options = sessions.get(id)!.map(o => o.id === key ? { ...o, currentValue: value } : o);
      sessions.set(id, options);
      return options;
    },
    prompt: (_id, content, opts) => { prompts.push(String(content)); opts?.onSent?.(); const job = deferred<PromptResult>(); requests.push(job); return { rpcId: ++rpc, promise: job.promise }; },
    cancel: async () => { requests.at(-1)?.resolve({ stopReason: "cancelled" }); },
    compact: async () => ({}),
    getSessionStats: async sessionId => ({ sessionId, userMessages: 0, assistantMessages: 0, totalMessages: 0, toolCalls: 0, toolResults: 0,
      tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, cost: 0 }),
    respondPermission: async () => {}, respondElicitation: async () => {},
    onSessionUpdate: fn => { updates.add(fn); return () => { updates.delete(fn); }; },
    onPermissionRequest: () => () => {}, onElicitationRequest: () => () => {}, onDisconnect: () => () => {},
    forceReset: async () => { assert.fail("hibernation must never reset the pool"); },
    dispose: async () => {},
  };
  const store = new StateStore(stateFile);
  const manager = new SessionManager(client, store, { defaultCwd: cwd, allowedCwdRoots: [root], stateFile,
    cancelTimeoutMs: 50, quietNoticeMs: 0, sessionIdleTimeoutMs: 3000, idleTickMs: 1000, now: () => now,
    historyArchiveEnabled: false, sessionInstructions: false, ...overrides });
  manager.onEvent(e => events.push(e));
  t.after(() => manager.dispose());
  const tick = (delta = 1000) => { now += delta; manager["lifecycle"]["idleTick"](); };
  const advance = async (count = 3) => { for (let i = 0; i < count; i++) { tick(); await drain(); } };
  const runtime = () => manager["runtimes"].get("1")!;
  const finish = async () => { requests.at(-1)!.resolve({ stopReason: "end_turn" }); await drain(); };
  return { manager, client, store, prompts, cwd, stateFile, closed, resumed, configs, events, requests, tick, advance, runtime, finish,
    elapse: (ms: number) => { now += ms; }, created: () => created, update: (update: SessionUpdate) => updates.forEach(fn => fn(runtime().state.activeSessionId!, update)) };
}

test("confirmed automatic compaction survives turn failure and hibernation, but replayed metadata cannot re-arm", async t => {
  const h = harness(t, "pi", { sessionInstructions: true });
  await h.manager.prompt("1", "first");
  const reset = { sessionUpdate: "usage_update", contextReset: true, compacted: true };
  h.update({ sessionUpdate: "usage_update", used: 90, size: 100 });
  h.update({ sessionUpdate: "usage_update", used: 1, size: 100 });
  h.update({ sessionUpdate: "usage_update", contextReset: true });
  assert.equal(h.runtime().state.sessionInstructionsPending, undefined);
  h.update(reset); h.requests[0]!.reject(new Error("after compaction")); await drain();
  assert.equal(h.store.get("1")?.sessionInstructionsPending, true);
  await h.advance(); assert.equal(h.manager.snapshot("1").sessionStatus, "hibernated");
  writeFileSync(resolve(h.cwd, "MEMORY.md"), "Updated while asleep");
  await h.manager.prompt("1", "after"); await h.finish();
  assert.match(h.prompts[1]!, /Telegram Bridge Session Instructions[\s\S]+Updated while asleep/);
  await h.advance();
  const resume = h.client.resumeSession.bind(h.client);
  t.mock.method(h.client, "resumeSession", (...args: Parameters<typeof resume>) => { h.update(reset); return resume(...args); });
  await h.manager.prompt("1", "ordinary"); await h.finish();
  assert.deepEqual(h.resumed, ["s-1", "s-1"]);
  assert.equal(h.prompts[2], "ordinary");
  assert.equal(h.runtime().session!.instructionsRevision, 0);
});

test("idle timeout config defaults to 120 minutes, accepts 0/5/10080 and rejects malformed/out-of-range values", t => {
  const root = temp(t), env = { TELEGRAM_BOT_TOKEN: "fake", TELEGRAM_ALLOWED_USER_IDS: "1", DEFAULT_CWD: resolve(root, "work"), STATE_FILE: resolve(root, "state.json"), ALLOWED_CWD_ROOTS: root };
  const load = (value?: string) => loadConfig({ ...env, ...(value === undefined ? {} : { SESSION_IDLE_TIMEOUT_MINUTES: value }) }, root, { readOnly: true });
  assert.equal(load().sessionIdleTimeoutMs, 120 * 60_000);
  for (const n of [0, 5, 120, 10080]) assert.equal(load(String(n)).sessionIdleTimeoutMs, n * 60_000);
  for (const n of ["", "-1", "1", "4", "10081", "1.5", "5.0", "NaN", "Infinity", " 5", "5 ", "1e2", "true", "9999999999999999999999"])
    assert.throws(() => load(n), { message: text("en", "invalidEnvConfig") });
});
for (const timeout of [undefined, 0, -1]) test(`standalone manager idle timeout ${timeout} is disabled`, async t => {
  const h = harness(t, "agy", { sessionIdleTimeoutMs: timeout }); await h.manager.ensureSession("1");
  assert.equal(h.manager["lifecycle"]["idleTimer"], undefined); await h.advance(20); assert.equal(h.closed.length, 0);
});
test("only adopted live handles own the idle timer, including warmup, disconnect and deletion", async t => {
  const h = harness(t), timer = () => h.manager["lifecycle"]["idleTimer"];
  h.manager.snapshot("1"); assert.equal(timer(), undefined);
  await h.manager.ensureSession("1"); const first = timer(); assert.ok(first);
  await h.manager.ensureSession("2"); assert.equal(timer(), first);
  await h.manager.deleteChat("2"); assert.equal(timer(), first);
  await h.advance(); assert.equal(timer(), undefined);
  assert.equal(h.runtime().state.activeSessionId, "s-1");

  h.elapse(4000); // Must not count even a short dormant period toward a new idle baseline.
  h.manager.warmupSession("1"); await h.manager["warmupJobs"].get("1");
  assert.ok(timer()); assert.notEqual(timer(), first);
  h.tick(); await drain(); assert.equal(h.runtime().idleMs, 1000);
  h.manager["events"].backendDisconnected(h.client, "reset");
  assert.equal(timer(), undefined);
  await h.manager.ensureSession("1"); assert.ok(timer());
  await h.manager.deleteChat("1"); assert.equal(timer(), undefined);
  await h.manager.ensureSession("2"); assert.ok(timer());
  await h.manager.dispose(); assert.equal(timer(), undefined);
});

test("tick timer is unref'ed and disposed; awake intervals accumulate but clock jumps do not", async t => {
  const h = harness(t); await h.manager.ensureSession("1");
  assert.equal(h.manager["lifecycle"]["idleTimer"]!.hasRef(), false);
  await h.advance(); assert.equal(h.closed.length, 1);
  await h.manager.ensureSession("1"); h.tick(); await drain();
  for (const delta of [60 * 60_000, -5000, 5001]) { h.tick(delta); await drain(); assert.equal(h.runtime().idleMs, 1000); }
  await h.advance(); assert.equal(h.closed.length, 2);
  await h.manager.dispose(); assert.equal(h.manager["lifecycle"]["idleTimer"], undefined);
});
for (const kind of ["agy", "pi"] as const) test(`${kind}: lossless, silent hibernation and transparent resume/preference replay`, async t => {
  const h = harness(t, kind), logs: string[] = [];
  t.mock.method(console, "log", (line: string) => logs.push(line));
  await h.manager.ensureSession("1");
  const r = h.runtime(); Object.assign(r.state, { preferredModel: kind === "pi" ? "test/saved" : "saved", preferredEffort: "saved", preferredMode: "plan",
    apiPreferredModel: "private-model", apiPreferredEffort: "private-effort", sessionInstructionsPending: true });
  r.handoffPending = { fromProvider: "gemini_api", previousSessionId: "previous" };
  h.store.set("1", r.state);
  const state = structuredClone(r.state), disk = readFileSync(h.stateFile), handoff = r.handoffPending, version = r.version;
  await h.advance();
  assert.equal(h.manager.snapshot("1").sessionStatus, "hibernated"); assert.deepEqual(r.state, state);
  assert.deepEqual(readFileSync(h.stateFile), disk); assert.equal(r.handoffPending, handoff);
  assert.equal(r.session, undefined); assert.equal(r.version, version + 1); assert.equal(r.idleMs, 0);
  assert.equal(h.events.length, 0); assert.deepEqual(h.closed, [{ id: state.activeSessionId, options: { timeoutMs: 50, resetOnTimeout: false } }]);
  assert.equal(JSON.parse(logs[0]!).event, "session_hibernated"); assert.doesNotMatch(logs.join(""), /s-1|private|previous/);
  await h.manager.prompt("1", "continue");
  assert.deepEqual(h.resumed, [state.activeSessionId]); assert.equal(h.created(), 1);
  assert.deepEqual(h.configs, [kind === "pi" ? "model:test/saved" : "model:saved", "thought_level:saved", "mode:plan"]);
  assert.equal(h.manager.snapshot("1").sessionStatus, "running"); await h.finish();
});
for (const kind of ["agy", "pi"] as const) test(`${kind}: read-only queries and isolated tasks neither wake nor reset interaction idle time`, async t => {
  const h = harness(t, kind); await h.manager.ensureSession("1"); await h.advance(1);
  const listGate = deferred<[]>(); t.mock.method(h.client, "listSessions", () => listGate.promise);
  const listing = h.manager.listSessions("1"); await drain();
  assert.equal(h.manager["controls"]["queues"].has("1"), false);
  h.manager.snapshot("1"); h.manager.outboundBaseCwd("1"); await h.manager.getSessionStats("1");
  assert.equal(h.runtime().idleMs, 1000); await h.advance(2); listGate.resolve([]); await listing;
  const before = h.created();
  for (let i = 0; i < 3; i++) { h.manager.snapshot("1"); h.manager.outboundBaseCwd("1"); await h.manager.getSessionStats("1"); await h.manager.listSessions("1"); }
  assert.equal(h.resumed.length, 0); assert.equal(h.created(), before);
  const task = h.manager.runIsolatedTask({ id: "isolated", name: "isolated", prompt: "work", cwd: h.cwd, mode: "default", source: "manual", timeoutSeconds: 60 });
  await drain(); await h.finish(); await task;
  assert.equal(h.manager.snapshot("1").sessionStatus, "hibernated"); assert.equal(h.resumed.length, 0);
  await h.manager.ensureSession("1"); await h.advance(1);
  const task2 = h.manager.runIsolatedTask({ id: "isolated2", name: "isolated", prompt: "work", cwd: h.cwd, mode: "default", source: "manual", timeoutSeconds: 60 });
  await drain(); await h.finish(); await task2; assert.equal(h.runtime().idleMs, 1000);
});
for (const race of ["hibernate", "delete", "rewake", "session", "real-error"] as const)
  test(`usage rejection after ${race} distinguishes stale process errors from genuine failures`, async t => {
    const h = harness(t, "pi"); await h.manager.ensureSession("1"); await h.advance(2);
    const gate = deferred<void>(), error = new Error("stats_failed"); let called = false;
    t.mock.method(h.client, "getSessionStats", async () => { called = true; await gate.promise; throw error; });
    const query = h.manager.getSessionStats("1"); await drain();
    assert.equal(called, true); assert.equal(h.manager["readOnlyInFlight"], 1);
    assert.equal(h.manager["controls"]["queues"].size, 0); assert.equal(h.runtime().idleMs, 2000);
    if (race === "hibernate") {
      // The close and stats rejection occur in the same tick, with no wall-clock wait.
      t.mock.method(h.client, "closeSession", async () => { gate.resolve(); });
      await h.advance(1);
    } else if (race === "delete") await h.manager.deleteChat("1");
    else if (race === "rewake") { await h.advance(1); await h.manager.ensureSession("1"); }
    else if (race === "session") h.runtime().state.activeSessionId = "different";
    gate.resolve();
    if (race === "real-error") await assert.rejects(query, e => e === error);
    else assert.equal(await query, undefined);
    assert.equal(h.manager["readOnlyInFlight"], 0);
  });
for (const kind of ["agy", "pi"] as const) for (const action of ["draft", "memory"] as const)
  test(`${kind}: direct ${action} after restart loads the saved binding without a prior snapshot`, async t => {
    const h = harness(t, kind);
    h.store.set("1", { defaultCwd: h.cwd, activeSessionCwd: h.cwd, activeSessionId: "saved", activeSessionBackend: kind,
      activeSessionProvider: "subscription", preferredModel: kind === "pi" ? "test/saved" : "saved", preferredEffort: "saved", preferredMode: "plan", updatedAt: "2026-01-01" });
    h.manager["store"] = new StateStore(h.stateFile); // Re-read the durable state as on process restart.
    assert.equal(h.manager["runtimes"].has("1"), false);
    const result = action === "draft" ? await h.manager.promptSkillDraft("1", "saved", "draft", "draft") :
      await h.manager.promptMemory("1", "saved", "memory");
    assert.equal(result, "started"); assert.deepEqual(h.resumed, ["saved"]); assert.equal(h.created(), 0);
    assert.deepEqual(h.configs, [kind === "pi" ? "model:test/saved" : "model:saved", "thought_level:saved", "mode:plan"]); await h.finish();
  });
for (const action of ["draft", "memory"] as const) for (const binding of ["missing", "session", "backend", "provider", "wake-error"] as const)
  test(`direct ${action} after restart rejects ${binding} safely`, async t => {
    const h = harness(t);
    if (binding !== "missing") h.store.set("1", { defaultCwd: h.cwd, activeSessionCwd: h.cwd,
      activeSessionId: binding === "session" ? "other" : "saved", activeSessionBackend: binding === "backend" ? "pi" : "agy",
      activeSessionProvider: binding === "provider" ? "gemini_api" : "subscription", updatedAt: "2026-01-01" });
    if (binding === "wake-error") t.mock.method(h.client, "resumeSession", async () => { throw new Error("wake_failed"); });
    assert.equal(h.manager["runtimes"].has("1"), false);
    const invoke = () => action === "draft" ? h.manager.promptSkillDraft("1", "saved", "draft", "draft") :
      h.manager.promptMemory("1", "saved", "memory");
    if (binding === "wake-error") await assert.rejects(invoke(), /wake_failed/);
    else assert.equal(await invoke(), "expired");
    if (binding === "missing") assert.equal(h.manager["runtimes"].has("1"), false);
    assert.equal(h.created(), 0); assert.equal(h.requests.length, 0);
  });
for (const action of ["prompt", "document", "batch", "native", "compact", "config", "draft", "memory", "cancel", "ensure"] as const)
  test(`interaction resets idle: ${action}`, async t => {
    const h = harness(t, "pi"); await h.manager.ensureSession("1"); await h.advance(2);
    const id = h.runtime().state.activeSessionId!;
    switch (action) {
      case "prompt": await h.manager.prompt("1", "hello"); break;
      case "document": await h.manager.document("1", Buffer.from("doc"), "doc.txt", "text/plain"); break;
      case "batch": await h.manager.submitBatch("1", { images: [], documents: [], text: "hello" }); break;
      case "native": await h.manager.nativeCommand("1", "/compact"); break;
      case "compact": await h.manager.compact("1"); break;
      case "config": await h.manager.setConfig("1", "mode", "plan"); break;
      case "draft": assert.equal(await h.manager.promptSkillDraft("1", id, "draft", "draft"), "started"); break;
      case "memory": assert.equal(await h.manager.promptMemory("1", id, "memory"), "started"); break;
      case "cancel": await h.manager.cancel("1"); break;
      case "ensure": await h.manager.ensureSession("1"); break;
    }
    assert.equal(h.runtime().idleMs, 0); assert.equal(h.closed.length, 0);
    if (h.requests.length) { h.runtime().idleMs = 999; await h.finish(); assert.equal(h.runtime().idleMs, 0); }
    await h.advance(2); assert.equal(h.closed.length, 0);
  });

type H = ReturnType<typeof harness>;
const gates: Record<string, (h: H) => () => void> = {
  turn: h => { const r = h.runtime(); r.tracker.register(r.state.activeSessionId!, 99); return () => r.tracker.abort(); },
  approval: h => { h.manager["interactions"].approvals.set("a", { token: "a", chatId: "1", modeRevision: h.runtime().modeRevision, sessionEpoch: h.runtime().sessionEpoch, sessionId: "s-1", text: "", request: { rpcId: 1, sessionId: "s-1", toolCall: { toolCallId: "t", rawInput: {} }, options: [] } }); return () => { h.manager["interactions"].approvals.clear(); }; },
  question: h => { h.manager["interactions"].questions.set("q", { token: "q", chatId: "1", sessionId: "s-1", text: "", selected: new Set(), seenCallbacks: new Set(), request: { rpcId: 1, sessionId: "s-1", mode: "form", message: "", requestedSchema: {} }, form: { kind: "text", field: "answer", minLength: 0, maxLength: 100 } }); return () => { h.manager["interactions"].questions.clear(); }; },
  tool: h => { h.manager["asyncOutput"].observe("1", "s-1", { sessionUpdate: "tool_call", toolCallId: "t", status: "in_progress" }); return () => h.manager["asyncOutput"].resetSession("1"); },
  buffer: h => { h.manager["asyncOutput"].observe("1", "s-1", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "buffer" } }); return () => h.manager["asyncOutput"].resetSession("1"); },
  instructions: h => { h.runtime().session!.injectInFlight = { token: Symbol(), revision: 0 }; return () => { h.runtime().session!.injectInFlight = undefined; }; },
  handoff: h => { h.runtime().session!.handoffInFlight = Symbol(); return () => { h.runtime().session!.handoffInFlight = undefined; }; },
  queue: h => { h.manager["controls"]["queues"].set("1", Promise.resolve()); return () => { h.manager["controls"]["queues"].delete("1"); }; },
  switching: h => { h.manager["switching"] = Promise.resolve(true); return () => { h.manager["switching"] = undefined; }; },
  stopping: h => { h.manager["stopping"] = true; return () => { h.manager["stopping"] = false; }; },
};
const fourHours = 240 * 60_000;
const iso = (ms: number) => new Date(ms).toISOString();

test("rollover config is opt-in, integer minutes only, with independent handoff", t => {
  const root = temp(t);
  const load = (minutes?: string, handoff?: string) => loadConfig({
    TELEGRAM_BOT_TOKEN: "fake", TELEGRAM_ALLOWED_USER_IDS: "1", DEFAULT_CWD: resolve(root, "work"),
    STATE_FILE: resolve(root, "state.json"), ALLOWED_CWD_ROOTS: root,
    SESSION_AUTO_RESET_IDLE_MINUTES: minutes, SESSION_ROLLOVER_HANDOFF: handoff,
  }, root, { readOnly: true });
  assert.equal(load().sessionAutoResetIdleMs, 0); assert.equal(load().sessionRolloverHandoff, true);
  for (const n of [0, 15, 240, 10080]) assert.equal(load(String(n)).sessionAutoResetIdleMs, n * 60_000);
  assert.equal(load("240", "false").sessionRolloverHandoff, false);
  for (const value of ["", "1", "14", "10081", "15.0", "-15", " 15", "15 ", "1e2", "true"]) assert.throws(() => load(value));
  for (const value of ["", "0", "1", "yes", "TRUE", " false"]) assert.throws(() => load("0", value));
});

test("four hours idle: bypass hibernated resume, replay preferences, reload instructions and hand off once", async t => {
  const h = harness(t, "agy", { sessionAutoResetIdleMs: fourHours, historyArchiveEnabled: true, sessionInstructions: true });
  await h.manager.setConfig("1", "model", "saved");
  for (let i = 0; i < 13; i++) {
    await h.manager.prompt("1", "archived message #" + i + "!");
    await h.finish(); h.tick(1);
  }
  await h.advance();
  assert.equal(h.manager.snapshot("1").sessionStatus, "hibernated");
  h.tick(fourHours - 3001);
  assert.equal(h.created(), 1);
  await h.manager.prompt("1", "next");
  assert.equal(h.store.get("1")!.activeSessionId, "s-2"); assert.deepEqual(h.resumed, []);
  assert.deepEqual(h.configs, ["model:saved", "model:saved"]);
  const prompt = h.prompts.at(-1)!;
  assert.match(prompt, /automatic rollover/); assert.match(prompt, /Telegram Bridge Session Instructions/);
  assert.equal(prompt.match(/archived message/g)?.length, 12);
  assert.doesNotMatch(prompt, /#0!/); assert.match(prompt, /#12!/);
  assert.equal(new StateStore(h.stateFile).get("1")!.lastInteractiveAt, iso(fourHours + 12));
  await h.finish(); await h.manager.prompt("1", "follow-up");
  assert.equal(h.prompts.at(-1), "follow-up"); await h.finish();
});

test("restart uses the persisted interaction timestamp, not updatedAt or the time spent opening", async t => {
  for (const elapsed of [fourHours - 1, fourHours]) {
    const h = harness(t, "agy", { sessionAutoResetIdleMs: fourHours });
    h.store.set("1", { defaultCwd: h.cwd, activeSessionCwd: h.cwd, activeSessionId: "saved",
      updatedAt: iso(elapsed), lastInteractiveAt: iso(0) });
    h.manager["store"] = new StateStore(h.stateFile);
    h.tick(elapsed);
    h.client.ensureConnected = async () => { h.tick(1000); };
    await h.manager.prompt("1", "next");
    const saved = new StateStore(h.stateFile).get("1")!;
    assert.equal(saved.activeSessionId, elapsed < fourHours ? "saved" : "s-1");
    assert.equal(saved.lastInteractiveAt, iso(elapsed)); await h.finish();
  }
});

test("legacy state establishes a baseline only on delivery; controls and maintenance neither rotate nor refresh it", async t => {
  const h = harness(t, "pi", { sessionAutoResetIdleMs: fourHours });
  h.store.set("1", { defaultCwd: h.cwd, activeSessionCwd: h.cwd, activeSessionId: "legacy",
    activeSessionBackend: "pi", updatedAt: iso(0) });
  h.tick(fourHours);
  const send = h.client.prompt;
  let ack!: () => void;
  h.client.prompt = (id, msg, opts) => { ack = opts!.onSent!; return send(id, msg); };
  await h.manager.prompt("1", "first");
  assert.deepEqual(h.resumed, ["legacy"]); assert.equal(h.store.get("1")!.lastInteractiveAt, undefined);
  h.tick(123); ack(); await h.finish(); h.client.prompt = send;
  h.tick(fourHours - 124);
  await h.manager.cancel("1"); h.manager.snapshot("1"); await h.manager.getSessionStats("1");
  await h.manager.setConfig("1", "mode", "plan"); await h.manager.compact("1");
  await h.manager.promptMemory("1", "legacy", "maintenance"); await h.finish();
  assert.equal(h.store.get("1")!.lastInteractiveAt, iso(fourHours));
  assert.equal(h.created(), 0); h.tick(1);
  await h.manager.document("1", Buffer.from("data"), "data.txt", "text/plain");
  assert.equal(h.created(), 1); assert.equal(h.store.get("1")!.lastInteractiveAt, iso(2 * fourHours));
  assert.deepEqual(h.closed.map(c => c.id), ["legacy"]); await h.finish();
});

for (const action of ["new", "resume", "disabled", "no-handoff", "no-history", "empty", "corrupt"] as const)
  test(`idle rollover respects ${action} without leaking earlier topics`, async t => {
    const h = harness(t, "agy", { sessionAutoResetIdleMs: action === "disabled" ? 0 : fourHours,
      historyArchiveEnabled: action !== "no-history", sessionRolloverHandoff: action !== "no-handoff" });
    await h.manager.prompt("1", "old topic"); await h.finish(); h.tick(fourHours);
    if (action === "new") await h.manager.newSession("1");
    if (action === "resume") await h.manager.resumeSession("1", { sessionId: "restored", cwd: h.cwd });
    if (action === "empty" || action === "corrupt") {
      const dir = resolve(h.cwd, "history");
      for (const name of readdirSync(dir).filter(n => n.endsWith(".jsonl")))
        writeFileSync(resolve(dir, name), action === "empty" ? "" : "{broken\n");
    }
    await h.manager.prompt("1", "new topic");
    assert.equal(h.store.get("1")!.activeSessionId, action === "resume" ? "restored" : action === "disabled" ? "s-1" : "s-2");
    assert.equal(h.prompts.at(-1), "new topic"); await h.finish();
  });

for (const failure of ["create", "replay"] as const) test(`failed rollover ${failure} preserves the complete retryable binding`, async t => {
  const h = harness(t, "agy", { sessionAutoResetIdleMs: fourHours });
  await h.manager.setConfig("1", "model", "saved"); await h.manager.prompt("1", "old"); await h.finish();
  const before = h.store.get("1"); h.tick(fourHours);
  const fail = async () => { assert.deepEqual(new StateStore(h.stateFile).get("1"), before); throw new Error("open failed"); };
  if (failure === "create") t.mock.method(h.client, "newSession", fail);
  else t.mock.method(h.client, "setConfigOption", fail);
  await assert.rejects(h.manager.prompt("1", "new"), /open failed/);
  assert.deepEqual(h.manager.snapshot("1").state, before);
  assert.deepEqual(new StateStore(h.stateFile).get("1"), before);
  assert.equal(h.runtime().handoffPending, undefined); assert.equal(h.runtime().session, undefined);
  t.mock.restoreAll(); await h.manager.ensureSession("1"); assert.deepEqual(h.resumed, ["s-1"]);
});

for (const gate of ["paused", "queued", "approval", "question", "turn", "retry"] as const)
  test(`idle rollover defers for ${gate} and never discards pending work`, async t => {
    const h = harness(t, "agy", { sessionAutoResetIdleMs: fourHours });
    await h.manager.prompt("1", "old");
    if (gate === "retry") {
      h.requests.at(-1)!.resolve({ stopReason: "cancelled" }); await drain();
      assert.ok(h.manager["failedInputs"].get("1"));
    } else await h.finish();
    if (gate === "paused" || gate === "queued") {
      h.runtime().taskQueue.push({ id: "job", text: "task", preview: "task", createdAt: 0 });
      h.runtime().queuePaused = gate === "paused";
    }
    const unblock = gates[gate]?.(h);
    h.tick(fourHours); await h.manager.prompt("1", "continue");
    assert.equal(h.closed.length, 0); assert.equal(h.created(), 1);
    if (gate === "paused" || gate === "queued") {
      assert.equal(h.runtime().taskQueue[0]?.id, "job"); assert.equal(h.runtime().queuePaused, gate === "paused");
      h.manager.clearQueue("1");
    }
    if (gate === "approval" || gate === "question") assert.ok(h.manager["interactions"].hasForegroundPending("1"));
    unblock?.(); await h.finish();
  });

for (const [gate, block] of Object.entries(gates)) for (const queued of [false, true])
  test(`safety gate ${gate}, ${queued ? "after queue admission" : "at tick"}`, async t => {
    const h = harness(t); await h.manager.ensureSession("1"); await h.advance(2);
    if (queued) h.tick();
    const unblock = block(h);
    if (!queued) h.tick();
    await drain(); assert.equal(h.closed.length, 0);
    if (!queued) assert.equal(h.runtime().idleMs, 0);
    unblock(); h.runtime().idleMs = 0; await h.advance(); assert.equal(h.closed.length, 1);
  });
test("newer controls or input take priority over an admitted hibernation", async t => {
  const h = harness(t); await h.manager.ensureSession("1"); await h.advance(2); h.tick();
  await h.manager.ensureSession("1"); assert.equal(h.closed.length, 0);
  await h.advance(2); h.tick(); h.manager.userInput("1"); await drain(); assert.equal(h.closed.length, 0);
});
test("background output and approval/question callbacks reset idle synchronously", async t => {
  const h = harness(t); await h.manager.ensureSession("1"); await h.advance(2);
  h.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "background" } });
  assert.equal(h.runtime().idleMs, 0); h.manager["asyncOutput"].flush("1");
  gates.approval!(h); const a = h.manager["interactions"].approvals.get("a")!; a.request.options.push({ optionId: "allow", name: "Allow", kind: "allow_once" });
  h.runtime().idleMs = 2000; await h.manager.approve("1", "a", 0); assert.equal(h.runtime().idleMs, 0);
  gates.question!(h); h.runtime().idleMs = 2000; await h.manager.answerQuestion("1", "q", "cancel"); assert.equal(h.runtime().idleMs, 0);
});
for (const race of ["unloaded", "missing-id"] as const) test(`hibernation rechecks ${race} after admission`, async t => {
  const h = harness(t); await h.manager.ensureSession("1"); await h.advance(2); h.tick();
  if (race === "unloaded") h.runtime().session = undefined;
  else delete h.runtime().state.activeSessionId;
  await drain(); assert.equal(h.closed.length, 0);
});
for (const race of ["busy", "unloaded", "session"] as const) test(`draft/memory recheck ${race} after wake`, async t => {
  const h = harness(t); await h.manager.ensureSession("1"); const live = h.runtime().session; await h.advance();
  h.manager["lifecycle"]["ensure"] = async () => {
    h.runtime().session = race !== "unloaded" ? live : undefined;
    if (race === "session") h.runtime().state.activeSessionId = "other";
    if (race === "busy") h.runtime().tracker.register("s-1", 123);
  };
  assert.equal(await h.manager.promptMemory("1", "s-1", "memory"), race === "busy" ? "busy" : "expired");
  assert.equal(h.requests.length, 0);
});
test("AsyncOutputBuffer.hasPending includes tools and buffered output, with optional session filtering", () => {
  const b = new AsyncOutputBuffer({ onOutput: () => {} });
  assert.equal(b.hasPending("1"), false);
  b.observe("1", "s", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello" } });
  assert.equal(b.hasPending("1", "s"), true); assert.equal(b.hasPending("1", "other"), false);
  b.flush("1"); assert.equal(b.hasPending("1"), false);
  b.observe("1", "s", { sessionUpdate: "tool_call", toolCallId: "t", status: "in_progress" }); b.flush("1");
  assert.equal(b.hasPending("1"), true); b.resetSession("1"); assert.equal(b.hasPending("1"), false); b.dispose();
});
for (const close of ["hang", "reject", "throw"] as const) test(`bounded close ${close} never resets pool or blocks another chat`, async t => {
  const h = harness(t); await h.manager.ensureSession("1"); await h.manager.ensureSession("2");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(h.client, "closeSession", (_id: string, opts?: AcpCallOptions) => {
    assert.equal(opts?.resetOnTimeout, false);
    if (close === "throw") throw new Error("private close failure");
    return close === "hang" ? new Promise<void>(() => {}) : Promise.reject(new Error("private close failure"));
  });
  await h.advance(); assert.equal(h.manager.snapshot("1").sessionStatus, "hibernated");
  t.mock.timers.tick(51); await drain();
  assert.equal(h.manager["controls"]["queues"].size, 0);
  await h.manager.ensureSession("1"); assert.equal(h.manager.snapshot("1").sessionStatus, "running");
});
for (const action of ["prompt", "draft", "memory"] as const) for (const kind of ["agy", "pi"] as const)
  test(`${kind}: ${action} wakes the bound session; failure is explicit, never creates a blank session`, async t => {
    const h = harness(t, kind); await h.manager.ensureSession("1"); const id = h.runtime().state.activeSessionId!;
    const invoke = () => action === "prompt" ? h.manager.prompt("1", "input") : action === "draft" ?
      h.manager.promptSkillDraft("1", id, "draft", "draft") : h.manager.promptMemory("1", id, "memory");
    await h.advance(); await invoke(); assert.deepEqual(h.resumed, [id]); await h.finish(); await h.advance();
    t.mock.method(h.client, "resumeSession", async () => { throw new Error("resume failed"); });
    await assert.rejects(invoke(), /resume failed/); assert.equal(h.created(), 1);
    assert.equal(h.manager.snapshot("1").state.activeSessionId, id); assert.equal(h.manager.snapshot("1").sessionStatus, "hibernated");
  });
test("draft/memory reject wrong session/backend/provider without waking, then revalidate after wake", async t => {
  const h = harness(t); await h.manager.ensureSession("1"); await h.advance();
  for (const [id, mutate] of [
    ["wrong", () => {}], ["s-1", () => { h.runtime().state.activeSessionBackend = "pi"; }],
    ["s-1", () => { h.runtime().state.activeSessionBackend = "agy"; h.runtime().state.activeSessionProvider = "gemini_api"; }],
  ] as const) {
    mutate();
    assert.equal(await h.manager.promptMemory("1", id, "memory"), "expired");
    assert.equal(await h.manager.promptSkillDraft("1", id, "draft", "draft"), "expired");
  }
  assert.equal(h.resumed.length, 0); h.runtime().state.activeSessionProvider = "subscription";
  const gate = deferred<void>(), original = h.client.resumeSession;
  t.mock.method(h.client, "resumeSession", async (id: string, cwd: string) => { await gate.promise; return original(id, cwd); });
  const draft = h.manager.promptSkillDraft("1", "s-1", "draft", "draft"); await drain();
  const deleting = h.manager.deleteChat("1"); gate.resolve();
  assert.equal(await draft, "expired"); await deleting; assert.equal(h.requests.length, 0); assert.equal(h.store.get("1"), undefined);
});
test("snapshot and outbound cwd honor persisted ownership, including restart before any wake", t => {
  const h = harness(t), activeCwd = resolve(h.cwd, "active");
  h.store.set("1", { defaultCwd: h.cwd, activeSessionCwd: activeCwd, activeSessionId: "saved", updatedAt: "2026-01-01" });
  assert.equal(h.manager.snapshot("1").sessionStatus, "hibernated"); assert.equal(h.manager.outboundBaseCwd("1"), activeCwd);
  for (const change of [{ activeSessionBackend: "pi" as const }, { activeSessionBackend: "agy" as const, activeSessionProvider: "gemini_api" as const }]) {
    Object.assign(h.runtime().state, change); assert.equal(h.manager.snapshot("1").sessionStatus, "none"); assert.equal(h.manager.outboundBaseCwd("1"), h.cwd);
  }
  assert.equal(h.created(), 0); assert.equal(h.resumed.length, 0);
});
