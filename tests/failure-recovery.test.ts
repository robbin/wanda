import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { unlinkSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ClaudeCodeClient } from "../src/backend/claude/client.js";
import { CodexAppServerClient } from "../src/backend/codex/client.js";
import { findPiSessionFile } from "../src/backend/pi/sessions.js";
import { classifyReplayRisk } from "../src/backend/replay-risk.js";
import { AGENT_BACKENDS, BackendRpcError, type AcpConfigOption } from "../src/backend/types.js";
import { StateStore } from "../src/bridge/state-store.js";
import { SessionManager, type BridgeEvent } from "../src/bridge/session/manager.js";
import { t as text } from "../src/i18n.js";
import { RETRY_TTL } from "../src/bridge/session/failed-inputs.js";
import { TurnTracker } from "../src/bridge/session/turn-tracker.js";
import { busySetup } from "./busy-helpers.js";
import { setup, until } from "./helpers.js";
import { workspaceFixture } from "./fixture-helpers.js";
import { piSetup } from "./pi-helpers.js";
import { mockTelegram, type TelegramCall } from "./telegram-helpers.js";

const flush = () => new Promise<void>(r => setImmediate(r));
const ends = (h: { events: BridgeEvent[] }) => h.events.filter(e => e.kind === "turn-end");
const last = (h: { events: BridgeEvent[] }) => ends(h).at(-1)!;
const modelOptions = (currentValue = "a"): AcpConfigOption[] => [{ id: "model", type: "select", name: "Model", currentValue,
  options: [..."abcdefghijk"].map(value => ({ name: value.toUpperCase(), value })) }];
function native(t: TestContext, kind: "codex" | "claude") {
  const { root, cwd, stateFile } = workspaceFixture(t);
  const fixture = fileURLToPath(new URL(`./fixture-${kind}.mjs`, import.meta.url));
  const options = { env: { HOME: root }, spawn: ((_binary: string, args: string[], opts: Parameters<typeof spawn>[2]) =>
    spawn(process.execPath, [fixture, resolve(root, "trace"), "normal", ...args], opts!)) as typeof spawn };
  const client = kind === "codex" ? new CodexAppServerClient(options) : new ClaudeCodeClient(options);
  const manager = new SessionManager(client, new StateStore(stateFile), { defaultCwd: cwd, allowedCwdRoots: [root], stateFile,
    cancelTimeoutMs: 2000, quietNoticeMs: 0, sessionInstructions: false, historyArchiveEnabled: false });
  const events: BridgeEvent[] = [];
  manager.onEvent(e => events.push(e)); t.after(() => manager.dispose());
  return { manager, events, client };
}

for (const kind of AGENT_BACKENDS) {
  test(`${kind} wire: 503, 429, 402, generic RPC, authentication and unsolicited cancellation`, async t => {
    const h = kind === "agy" ? setup(t) : kind === "pi" ? piSetup(t) : native(t, kind);
    const ids = new Set<string>();
    for (const [text, reason] of [["error:503", "overloaded"], ["error:429", "rate_limited"],
      ['error:402 "gateway_failed"', "payment_required"], ["error:rpc", "unknown"],
      ["error:401 unauthorized", undefined], ["silent-abort", "upstream_aborted"]] as const) {
      const before = ends(h).length;
      await h.manager.prompt("1", text); await until(() => ends(h).length === before + 1);
      const { retryOffer, turn } = last(h);
      assert.equal(retryOffer?.reason, reason, text);
      if (!reason) { assert.equal(turn.terminationReason, "authentication_required"); continue; }
      assert.equal(retryOffer!.failureId, turn.turnId); assert.ok(!ids.has(turn.turnId)); ids.add(turn.turnId);
      assert.equal(turn.cancelSource, undefined); assert.equal(retryOffer!.replayRisk, false);
      if (reason === "upstream_aborted") {
        assert.equal(turn.terminationReason, reason); assert.equal(turn.failureKind, undefined);
        if (kind === "claude") {
          await until(() => !h.manager.snapshot("1").loaded);
          assert.equal(await h.manager.retryFailed("1", turn.turnId), "started");
          await until(() => ends(h).length === before + 2);
          assert.equal(last(h).turn.sessionId, turn.sessionId);
          assert.equal(last(h).turn.terminationReason, reason);
        }
      }
    }
  });
  test(`${kind}: cache prunes at 15 minutes from failure without a Gemini key`, async t => {
    t.mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.now() });
    const h = busySetup(t, kind); await h.manager.prompt("1", "pending");
    t.mock.timers.tick(RETRY_TTL + 60_000);
    h.prompts[0]!.reject(new Error()); await flush();
    assert.equal(last(h).retryOffer!.expiresAt, Date.now() + RETRY_TTL);
    t.mock.timers.tick(RETRY_TTL - 1); assert.equal(h.manager["failedInputs"].size, 1);
    t.mock.timers.tick(1); assert.equal(h.manager["failedInputs"].size, 0);
  });
}
for (const kind of ["codex", "claude"] as const) test(`${kind}: native permission breaker marks intent before interrupt`, async t => {
  const h = native(t, kind);
  await h.manager.prompt("1", kind === "codex" ? "deny" : "denies");
  for (let i = 0; i < 3; i++) {
    const approvals = () => h.events.filter(e => e.kind === "approval");
    await until(() => approvals().length > i);
    assert.equal(await h.manager.approve("1", approvals()[i]!.approval.token, 1), true);
  }
  await until(() => ends(h).length);
  assert.equal(last(h).turn.cancelSource, "permission"); assert.equal(last(h).turn.terminationReason, undefined);
  assert.equal(last(h).retryOffer, undefined);
});

test("shared transport cancel timeout excludes only the initiating chat, even for failed aborts", async t => {
  const h = setup(t, { cancelTimeoutMs: 50 });
  await h.manager.prompt("1", "hang-cancel"); await h.manager.prompt("2", "silent-hold");
  await h.manager.cancel("1");
  const own = ends(h).find(e => e.chatKey === "1")!, other = ends(h).find(e => e.chatKey === "2")!;
  assert.equal(own.outcome, "failed"); assert.equal(own.turn.cancelSource, "user"); assert.equal(own.retryOffer, undefined);
  assert.equal(other.retryOffer?.failureId, other.turn.turnId);
  assert.equal(await h.manager.retryFailed("2", other.turn.turnId), "started");
  assert.equal(h.manager.snapshot("2").turn?.sessionId, other.turn.sessionId);
  await h.manager.cancel("2"); assert.equal(last(h).retryOffer, undefined);
});

test("lifecycle, user, loop and permission stops are not upstream failures", async t => {
  const h = busySetup(t);
  await h.manager.prompt("1", "user"); await h.manager.cancel("1");
  await h.manager.prompt("1", "force"); await h.manager.newSession("1", undefined, true);
  await h.manager.prompt("1", "delete"); await h.manager.deleteChat("1", true);
  await h.manager.prompt("2", "loop");
  const sessionId = h.manager.snapshot("2").turn!.sessionId;
  for (let i = 0; i < 5; i++) h.update(sessionId, { sessionUpdate: "tool_call", toolCallId: String(i), name: "edit", rawInput: { path: "file" } });
  await flush();
  await h.manager.prompt("2", "denied");
  for (let i = 0; i < 3; i++) {
    h.permission({ sessionId, rpcId: i, toolCall: { name: "run_command", rawInput: { CommandLine: "sudo test" } },
      options: [{ name: "Deny", optionId: "deny", kind: "reject_once" }, { name: "Allow", optionId: "once", kind: "allow_once" }] });
    await h.manager.approve("2", h.events.filter(e => e.kind === "approval").at(-1)!.approval.token, 0);
  }
  await flush();
  assert.deepEqual(ends(h).map(e => e.turn.cancelSource), ["user", "lifecycle", "lifecycle", "loop", "permission"]);
  assert.ok(ends(h).every(e => !e.retryOffer && !e.turn.terminationReason));
});

for (const mode of ["recovery-error", "recovery-no-progress"]) test(`automatic recovery never offers manual replay: ${mode}`, async t => {
  const h = setup(t, { mode, stallRecoveryEnabled: true, stallTimeoutMs: 1000, stallMaxRetries: 1, stallBackoffBaseMs: 0 });
  await h.manager.prompt("1", "silent-hold");
  const id = h.manager.snapshot("1").turn!.sessionId;
  h.client.sessions.turns.get(id)!.recovery!.tick(Date.now() + 1100);
  await until(() => h.sent.filter(e => e.method === "session/prompt").length === 2);
  if (mode === "recovery-no-progress") h.client.sessions.turns.get(id)!.recovery!.tick(Date.now() + 1100);
  await until(() => ends(h).length === 1);
  assert.equal(ends(h)[0]!.turn.cancelSource, "lifecycle"); assert.ok(ends(h).every(e => !e.retryOffer));
});

test("steer, memory consolidation, native commands, compact, auth reset and synchronous startup errors release snapshots", async t => {
  const h = busySetup(t, "pi");
  await h.manager.prompt("1", "first"); await h.manager.prompt("1", "steer");
  h.prompts[0]!.reject(new Error()); await flush(); assert.equal(last(h).turn.steerCount, 1);
  await h.manager.promptMemory("1", "s1", "internal"); h.prompts[1]!.reject(new Error()); await flush();
  await h.manager.prompt("1", "auth"); h.disconnect("s1", "authentication_required");
  assert.ok(ends(h).every(e => !e.retryOffer));
  const a = busySetup(t);
  await a.manager.ensureSession("1");
  a.update("s1", { sessionUpdate: "available_commands_update", availableCommands: [{ name: "native" }] });
  await a.manager.nativeCommand("1", "/native"); a.prompts[0]!.reject(new Error()); await flush();
  await a.manager.compact("1", undefined, { skipFlush: true }); a.prompts[1]!.reject(new Error()); await flush();
  assert.ok(ends(a).every(e => !e.retryOffer));
  a.client.prompt = () => { throw new Error("startup"); };
  await assert.rejects(a.manager.prompt("1", "private"), /startup/); assert.equal(a.manager["failedInputs"].size, 0);
});

test("exact backend tool identities and monotone risk, including overflow and unnamed updates", () => {
  const brain = { name: "call_mcp_tool", rawInput: { ServerName: "wanda-brain", ToolName: "knowledge_links" } };
  for (const [kind, tool] of [["agy", brain], ["agy", { name: "call_mcp_tool", rawInput: { ServerName: "wanda-brain", ToolName: "memory_list" } }],
    ["pi", { name: "mcp__wanda_brain__memory_list" }], ["claude", { name: "mcp__wanda-brain__memory_list" }],
    ["agy", { name: "view_file" }], ["pi", { name: "read" }],
    ["pi", { name: "mcp__wanda_brain__memory_read" }], ["claude", { name: "Read" }],
    ["claude", { name: "mcp__wanda-brain__session_search" }], ["codex", { name: "webSearch" }]] as const)
    assert.equal(classifyReplayRisk(kind, tool), "readonly");
  for (const [kind, name] of [["pi", "mcp__other__memory_read"], ["pi", "mcp__wanda_brain__memory_read_extra"],
    ["claude", "mcp__wanda_brain__memory_read"], ["codex", "mcpToolCall"], ["agy", "mcp__wanda-brain__memory_read"]] as const)
    assert.equal(classifyReplayRisk(kind, { name }), "unknown");
  for (const name of ["run_command", "edit_file", "write_file", "invoke_subagent"]) assert.equal(classifyReplayRisk("agy", { name }), "side_effect");
  assert.notEqual(classifyReplayRisk("agy", { name: "view_file", kind: "execute", rawInput: { CommandLine: "do work" } }), "readonly");
  assert.notEqual(classifyReplayRisk("agy", { name: "read_file", rawInput: { ServerName: "foreign", ToolName: "memory_read" } }), "readonly");
  const tracker = new TurnTracker(() => {}, () => {});
  for (const update of [{}, { name: "view_file", toolCallId: undefined }, { name: "unknown" }, { name: "invoke_subagent" },
    { name: "run_command" }, { name: "call_mcp_tool", rawInput: { ServerName: "other", ToolName: "memory_read" } }]) {
    const turn = tracker.register("s", 1);
    tracker.update({ sessionUpdate: "tool_call", toolCallId: "id", ...update });
    tracker.update({ sessionUpdate: "tool_call_update", toolCallId: "id", name: "view_file" });
    assert.ok(turn.hadToolCalls && turn.replayRisk); tracker.abort();
  }
  const turn = tracker.register("s", 2);
  tracker.update({ sessionUpdate: "tool_call", toolCallId: "id", ...brain });
  tracker.update({ sessionUpdate: "tool_call_update", toolCallId: "id", status: "completed" });
  assert.equal(turn.replayRisk, false);
  for (let i = 0; i < 2049; i++) tracker.update({ sessionUpdate: "tool_call", toolCallId: String(i), name: "view_file" });
  assert.ok(turn.activeToolsOverflow && turn.replayRisk);
});

test("an approved high-risk request is evidence even without a subsequent tool update", async t => {
  const h = busySetup(t); await h.manager.prompt("1", "request");
  h.permission({ sessionId: "s1", rpcId: 1, toolCall: { name: "run_command", rawInput: { CommandLine: "sudo test" } },
    options: [{ name: "Allow", optionId: "yes", kind: "allow_once" }] });
  await h.manager.approve("1", h.events.find(e => e.kind === "approval")!.approval.token, 0);
  h.prompts[0]!.reject(new Error()); await flush(); assert.equal(last(h).retryOffer!.replayRisk, true);
});

test("ordinary absolute paths survive a failure and retry without command filtering", async t => {
  const h = busySetup(t), path = "/Users/alice/a.txt 帮我看看";
  h.manager["config"]["sessionInstructions"] = false;
  await h.manager.prompt("1", path);
  h.prompts[0]!.reject(new BackendRpcError(503, "overloaded")); await flush();
  const offer = last(h).retryOffer; assert.ok(offer);
  assert.equal(await h.manager.retryFailed("1", offer.failureId), "started");
  assert.equal(h.prompts[1]!.text, path);
  h.prompts[1]!.resolve({ stopReason: "end_turn" });
});

async function failed(t: TestContext) {
  const h = busySetup(t);
  await h.manager.prompt("1", "private original");
  h.update("s1", { sessionUpdate: "config_option_update", configOptions: modelOptions() });
  h.prompts[0]!.reject(new BackendRpcError(503, "overloaded")); await flush();
  const offer = last(h).retryOffer!;
  assert.equal(offer.modelOptions!.length, 8); assert.ok(!offer.modelOptions!.some(o => o.value === "a"));
  assert.doesNotMatch(JSON.stringify(last(h)), /private original/);
  return { ...h, id: offer.failureId };
}
for (const phase of ["ensure", "model"]) for (const action of ["input", "new", "cancel", "delete", "shutdown", "resume"])
  test(`retry fence during ${phase}: ${action}`, async t => {
    const h = await failed(t), gate = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>();
    const wait = () => { entered.resolve(); return gate.promise; };
    if (phase === "ensure") h.client.ensureConnected = wait;
    h.client.setConfigOption = async () => { if (phase === "model") await wait(); return modelOptions("b"); };
    const retry = h.manager.retryFailed("1", h.id, { model: "b" }); await entered.promise;
    const change = action === "new" ? h.manager.newSession("1") : action === "cancel" ? h.manager.cancel("1") :
      action === "delete" ? h.manager.deleteChat("1") : action === "shutdown" ? h.manager.dispose() :
        action === "resume" ? h.manager.resumeSession("1", { sessionId: "other", cwd: h.cwd }) : h.manager.userInput("1");
    gate.resolve(); assert.equal(await retry, phase === "model" ? "model_switched_only" : "expired"); await change;
    assert.equal(h.prompts.length, 1);
  });

test("same-session model change validates candidates, claims once and cannot consume a subsequent failure", async t => {
  const h = await failed(t);
  assert.equal(await h.manager.retryFailed("1", h.id, { model: "injected" }), "expired");
  h.client.setConfigOption = async (id, key, value) => { assert.deepEqual([id, key, value], ["s1", "model", "b"]); return modelOptions("b"); };
  const first = h.manager.retryFailed("1", h.id, { model: "b" });
  assert.equal(await h.manager.retryFailed("1", h.id), "expired"); assert.equal(await first, "started");
  assert.equal(h.manager.snapshot("1").state.preferredModel, "b");
  h.prompts[1]!.reject(new Error()); await flush(); const second = last(h).retryOffer!.failureId;
  assert.notEqual(second, h.id); assert.equal(await h.manager.retryFailed("1", h.id), "expired");
  assert.equal(await h.manager.retryFailed("1", second), "started");
  h.prompts[2]!.resolve({ stopReason: "cancelled" }); await flush();
  assert.equal(await h.manager.retryFailed("1", second), "expired");
  assert.equal(new Set(ends(h).map(e => e.retryOffer?.failureId)).size, 3);
  assert.ok(h.prompts.every(p => p.id === "s1"));
});

test("detached Pi session missing on disk: no blank session, no second prompt", async t => {
  const h = piSetup(t); await h.manager.prompt("1", "503"); await until(() => ends(h).length);
  const id = last(h).turn.sessionId; await h.client.forceReset("test");
  unlinkSync(findPiSessionFile(h.client.sessionDir, id)!);
  assert.equal(await h.manager.retryFailed("1", last(h).turn.turnId), "expired");
  assert.equal(h.launches.length, 1); assert.equal(h.manager.snapshot("1").state.activeSessionId, id);
});

test("wrong resume ID is not adopted and does not trigger a new session", async t => {
  const h = await failed(t); h.disconnect(); h.client.resumeSession = async () => ({ sessionId: "other", configOptions: [] });
  assert.equal(await h.manager.retryFailed("1", h.id), "expired");
  assert.equal(h.sessions.length, 1); assert.equal(h.manager.snapshot("1").state.activeSessionId, "s1"); assert.equal(h.prompts.length, 1);
});

for (const race of [false, true]) test(`queued interactive retry preserves pause or yields to queue resume: race=${race}`, async t => {
  const h = busySetup(t);
  await h.manager.prompt("1", "first"); await h.manager.enqueueTask("1", "queued"); await h.manager.enqueueTask("1", "next");
  h.prompts[0]!.resolve({ stopReason: "end_turn" }); await until(() => h.prompts.length === 2);
  h.prompts[1]!.reject(new Error()); await flush(); const id = last(h).retryOffer!.failureId;
  assert.ok(h.manager.listQueue("1").paused);
  const job = h.manager.retryFailed("1", id);
  if (race) h.manager.resumeQueue("1");
  assert.equal(await job, race ? "expired" : "started");
  await until(() => h.prompts.length === 3); assert.equal(h.prompts[2]!.text, race ? "next" : "queued");
  h.prompts[2]!.resolve({ stopReason: "end_turn" }); await flush(); await flush();
  assert.equal(h.prompts.length, 3); assert.equal(h.manager.listQueue("1").paused, !race);
});

test("byte budget counts archive and base64, rejects >10 MiB and evicts oldest above 32 MiB", async t => {
  const h = busySetup(t); h.manager["config"].historyArchiveEnabled = false; h.manager["config"]["sessionInstructions"] = false;
  const mib = 1024 * 1024;
  const fail = async (key: string, size: number) => {
    await h.manager.prompt(key, [{ type: "image", mimeType: "image/png", data: "A".repeat(size - mib - 9) }], "b".repeat(mib));
    h.prompts.at(-1)!.reject(new Error()); await flush(); return last(h).retryOffer;
  };
  assert.equal(await fail("1", 10 * mib + 1), undefined);
  const id = (await fail("2", 10 * mib))!.failureId;
  await fail("3", 10 * mib); await fail("4", 10 * mib); await fail("5", 2 * mib);
  assert.equal(h.manager.isRetryCurrent("2", id), true);
  await fail("6", 2 * mib); assert.equal(h.manager.isRetryCurrent("2", id), false);
  assert.equal(h.manager["failedInputs"].size, 4);
  for (const key of ["3", "4", "5", "6"]) h.manager.userInput(key);
  assert.equal(h.manager["failedInputs"].size, 0);
});

interface Button { text: string; callback_data: string }
const cards = (h: { calls: TelegramCall[] }) => h.calls.flatMap(({ method, payload, resultId }) => {
  const rows = (payload.reply_markup as { inline_keyboard?: Button[][] } | undefined)?.inline_keyboard;
  const buttons = rows?.flat().filter(b => b.callback_data?.startsWith("fr:"));
  return buttons?.length ? [{ method, buttons, id: resultId ?? Number(payload.message_id), text: String(payload.text) }] : [];
});
const texts = (h: { calls: TelegramCall[] }) => h.calls.map(c => String(c.payload.text)).join("\n");

test("Telegram recovery waits for the final edit and survives an ordinary delivery failure", async t => {
  const gate = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>();
  const h = mockTelegram(t, {}, "phase2", { api: async method => {
    if (method === "editMessageText") { entered.resolve(); await gate.promise; throw new Error("edit failed"); }
  } });
  await h.manager.prompt("1", "error:503"); await entered.promise;
  assert.equal(cards(h).length, 0); assert.equal(h.calls.filter(c => c.method === "sendMessage").length, 1);
  gate.resolve(); await until(() => cards(h).length);
  assert.equal(cards(h).length, 1);
});

test("media snapshot stays private and replays the original blocks, not archive metadata", async t => {
  const h = setup(t);
  const image = { type: "image" as const, mimeType: "image/png", data: "cHJpdmF0ZS1waG90bw==" };
  const content = [image, { type: "text" as const, text: "error:503" }];
  await h.manager.prompt("1", content, "private caption");
  image.data = "changed";
  await until(() => ends(h).length);
  const first = last(h);
  assert.doesNotMatch(JSON.stringify(first), /cHJpdmF0ZS1waG90bw|private caption|archiveText/);
  assert.equal(await h.manager.retryFailed("1", first.turn.turnId), "started");
  await until(() => ends(h).length === 2);
  const prompts = h.sent.filter(f => f.method === "session/prompt");
  assert.equal(prompts.length, 2);
  assert.match(JSON.stringify(prompts[1]!.params), /cHJpdmF0ZS1waG90bw/);
  assert.doesNotMatch(JSON.stringify(prompts[1]!.params), /changed|private caption/);
});

test("a stale model catalog or a failed model RPC cannot fall through to resend", async t => {
  const h = await failed(t);
  h.update("s1", { sessionUpdate: "config_option_update", configOptions: modelOptions("b") });
  assert.equal(await h.manager.retryFailed("1", h.id, { model: "c" }), "expired");
  assert.equal(h.prompts.length, 1);
  const h2 = await failed(t);
  h2.client.setConfigOption = async () => { throw new Error("model unavailable"); };
  assert.equal(await h2.manager.retryFailed("1", h2.id, { model: "b" }), "expired");
  assert.equal(h2.prompts.length, 1);
});

test("Telegram: risk in both phases, token and topic integrity, no locale writes, one atomic second phase", async t => {
  const h = mockTelegram(t, {}, "phase2", { locale: "zh", allowedIds: [1, 2] });
  await h.manager.prompt("1:7", "error:tool:run_command:503"); await until(() => cards(h).length === 1);
  const first = cards(h)[0]!, [send, choose] = first.buttons;
  assert.match(send!.text, /可能重复执行/); assert.match(texts(h), /本轮可能已执行写入、命令等操作/);
  const locale = t.mock.method(h.manager, "setLocale");
  const click = (b: Button) => h.callback(b.callback_data, first.id, 1, undefined, 7);
  await h.callback(send!.callback_data, first.id, 2, undefined, 7);
  await h.callback(send!.callback_data, first.id, 1, undefined, 8);
  await h.callback(send!.callback_data, first.id + 1, 1, undefined, 7);
  await click({ ...send!, callback_data: send!.callback_data.replace("fr:", "fr:choose:") });
  assert.equal(locale.mock.callCount(), 0); assert.equal(ends(h).length, 1);
  await Promise.all([click(choose!), click(choose!)]);
  const second = cards(h)[1]!; assert.equal(second.id, first.id); assert.match(second.text, /重试可能重复执行/);
  assert.deepEqual(second.buttons.map(b => b.text), ["Carbon", "Orchestrator", "取消"]);
  assert.ok(second.buttons.every(b => /^fr:[0-9a-f]+$/.test(b.callback_data)));
  await click(send!); assert.equal(ends(h).length, 1);
  await Promise.all(second.buttons.map(click)); await until(() => ends(h).length === 2);
  assert.equal(h.manager.snapshot("1:7").state.preferredModel, "carbon");
  assert.equal(h.sent.filter(f => f.method === "session/prompt").length, 2);
  assert.notEqual(ends(h)[0]!.retryOffer!.failureId, last(h).retryOffer!.failureId);
});

test("model picker inherits original TTL and a stale token cannot replay", async t => {
  const h = mockTelegram(t); await h.manager.prompt("1", "error:503"); await until(() => cards(h).length);
  const first = cards(h)[0]!, expiry = last(h).retryOffer!.expiresAt;
  let now = expiry - 1; t.mock.method(Date, "now", () => now);
  await h.callback(first.buttons[1]!.callback_data, first.id);
  now++; await h.callback(cards(h)[1]!.buttons[0]!.callback_data, first.id);
  assert.equal(ends(h).length, 1); assert.equal(h.manager.snapshot("1").state.preferredModel, undefined);
});

test("Telegram: interruption differs from /cancel and successful switch with synchronous send failure is explicit", async t => {
  const h = mockTelegram(t, {}, "phase2", { locale: "zh" });
  h.manager.setLocale("1", "zh");
  await h.manager.prompt("1", "silent-abort"); await until(() => cards(h).length);
  assert.match(texts(h), /上游异常中断/);
  const first = cards(h)[0]!; await h.callback(first.buttons[1]!.callback_data, first.id);
  const mock = t.mock.method(h.client, "prompt", () => { throw new Error("private failure"); });
  await h.callback(cards(h)[1]!.buttons[0]!.callback_data, first.id); mock.mock.restore();
  assert.match(texts(h), /模型已切换，未重新发送/); assert.equal(h.manager.snapshot("1").state.preferredModel, "carbon");
  await h.manager.prompt("1", "hold"); await h.manager.cancel("1"); await until(() => texts(h).includes("已取消"));
  assert.equal(cards(h).length, 2);
});

for (const action of ["cancel", "expiry", "provider", "delete", "shutdown"]) test(`second-stage keyboard revoked on ${action}`, async t => {
  if (action === "expiry") t.mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.now() });
  const h = mockTelegram(t);
  await h.manager.prompt("1", "error:503"); await until(() => cards(h).length);
  const first = cards(h)[0]!;
  await h.callback(first.buttons[1]!.callback_data, first.id);
  const second = cards(h)[1]!;
  if (action === "cancel") await h.callback(second.buttons.at(-1)!.callback_data, first.id);
  if (action === "expiry") { t.mock.timers.tick(RETRY_TTL); t.mock.timers.reset(); }
  if (action === "provider") h.manager["emit"]({ kind: "provider-switched", provider: "gemini_api" });
  if (action === "delete") await h.manager.deleteChat("1");
  if (action === "shutdown") h.ui.abortPendingOperations();
  await until(() => h.calls.some(c => c.method === "editMessageReplyMarkup" && c.payload.message_id === first.id &&
    JSON.stringify(c.payload.reply_markup) === '{"inline_keyboard":[]}'));
  await h.callback(second.buttons[0]!.callback_data, first.id);
  assert.equal(h.sent.filter(f => f.method === "session/set_config_option").length, 0);
});

test("pending batch invalidates the old keyboard before dispatch; no stale retry or early flush", async t => {
  const h = mockTelegram(t, {}, "phase2", { messageBatchMs: 5000 });
  await h.manager.prompt("1", "error:503"); await until(() => cards(h).length);
  const card = cards(h)[0]!; await h.message("new input"); await h.callback(card.buttons[0]!.callback_data, card.id);
  assert.ok(h.calls.some(c => c.method === "editMessageReplyMarkup" && c.payload.message_id === card.id &&
    JSON.stringify(c.payload.reply_markup) === '{"inline_keyboard":[]}'));
  assert.equal(h.sent.filter(f => f.method === "session/prompt").length, 1);
});

test("Telegram: payment required allows manual resend without a quota probe or automatic replay", async t => {
  const queryUsage = t.mock.fn(async () => ({ kind: "error", code: "timeout" } as const));
  const h = mockTelegram(t, { queryUsage }, "phase2", { geminiFallbackApiKey: "offline", locale: "en" });
  await h.manager.prompt("1", "error:402");
  await until(() => cards(h).length); await flush();
  assert.ok(texts(h).includes(text("en", "failedPaymentRequired")));
  assert.equal(queryUsage.mock.callCount(), 0);
  assert.equal(h.manager.canRetryLastFailed("1"), false);
  assert.equal(h.sent.filter(f => f.method === "session/prompt").length, 1);
  const card = cards(h)[0]!;
  assert.deepEqual(card.buttons.map(b => b.text), [text("en", "retrySend"), text("en", "retryModel")]);
  await h.callback(card.buttons[0]!.callback_data, card.id);
  await until(() => ends(h).length === 2);
  assert.equal(h.sent.filter(f => f.method === "session/prompt").length, 2);
});

for (const status of ["available", "exhausted", "unknown", "readonly", "declared", "write", "steered"]) test(`429 one merged recovery card: ${status}`, async t => {
  const h = mockTelegram(t, { queryUsage: async () => status === "unknown" ? { kind: "error", code: "timeout" } :
    { kind: "success", groups: [{ id: "gemini", buckets: [{ id: "gemini-weekly", window: "weekly", remaining: status === "available" ? 0.4 : 0, disabled: false }] }] } },
    "phase2", { geminiFallbackApiKey: "offline", locale: "en", readOnlyTools: ["lookup", "write_file"] });
  if (status === "steered") await h.manager.prompt("1", "silent-hold");
  const tool = status === "write" ? "write_file" : status === "readonly" ? "view_file" : status === "declared" ? "lookup" : undefined;
  await h.manager.prompt("1", tool ? `error:tool:${tool}:429` : "error:429");
  if (status === "steered") await h.transports[0]!.send({ jsonrpc: "2.0", id: "done", method: "test/finish", params: { sessionId: h.manager.snapshot("1").turn!.sessionId } });
  await until(() => cards(h).length); await flush();
  assert.equal(cards(h).length, 1);
  const card = cards(h)[0]!, buttons = card.buttons.map(b => b.text).join(" ");
  assert.equal(buttons.includes("Resend"), status !== "steered");
  assert.equal(buttons.includes("may repeat"), status === "write");
  assert.equal(buttons.includes("Switch to Gemini API only"), status !== "available");
  assert.equal(buttons.includes("Switch to API and retry"), status === "exhausted" || status === "unknown");
  assert.equal(texts(h).includes(text("en", "retryWarning")), status === "write");
  assert.equal(h.manager.canRetryLastFailed("1"), !tool && status !== "steered");
  assert.equal(h.calls.filter(c => c.method === "sendMessage" && /weekly quota/.test(String(c.payload.text))).length, 1);
  if (status === "exhausted") {
    const api = t.mock.method(h.manager, "switchProvider", async () => true);
    await Promise.all([card.buttons[0]!, card.buttons.at(-1)!].map(b => h.callback(b.callback_data, card.id)));
    assert.equal(api.mock.callCount(), 0); await until(() => ends(h).length === 2);
  }
});

// Use Telegram's actual send/edit boundary; the API records the keyboard before
// returning the message id, so wait one event-loop turn for the binding to commit.
function recoveryHarness(t: TestContext, intercept?: (method: string, payload: Record<string, unknown>) => Promise<void>) {
  const ready = Promise.withResolvers<void>();
  const h = mockTelegram(t, { queryUsage: async () => ({ kind: "error", code: "timeout" }) }, "phase2", {
    geminiFallbackApiKey: "offline", locale: "en", api: async (method, payload) => {
      if (method === "sendMessage" && JSON.stringify(payload.reply_markup ?? {}).includes("fr:")) ready.resolve();
      await intercept?.(method, payload);
    },
  });
  const offer = async (body = "error:503") => {
    await h.manager.prompt("1", body); await ready.promise; await flush();
    return cards(h)[0]!;
  };
  const removed = (id: number) => h.calls.some(c => c.method === "editMessageReplyMarkup" &&
    c.payload.message_id === id && JSON.stringify(c.payload.reply_markup) === '{"inline_keyboard":[]}');
  return { ...h, offer, removed };
}

test("a replacement failure while the first card is sending binds only the new offer", { timeout: 15_000 }, async t => {
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), replacement = Promise.withResolvers<void>();
  let sent = 0;
  const h = recoveryHarness(t, async (method, payload) => {
    if (method !== "sendMessage" || !JSON.stringify(payload.reply_markup ?? {}).includes("fr:")) return;
    if (++sent === 1) { entered.resolve(); await release.promise; } else replacement.resolve();
  });
  await h.manager.prompt("1", "error:503"); await entered.promise;
  const old = last(h).retryOffer!;
  const ended = Promise.withResolvers<void>();
  h.manager.onEvent(e => { if (e.kind === "turn-end") ended.resolve(); });
  await h.manager.prompt("1", "error:rpc"); await ended.promise;
  const current = last(h).retryOffer!;
  assert.notEqual(current.failureId, old.failureId);
  release.resolve(); await replacement.promise; await flush();
  const [first, second] = cards(h);
  assert.ok(h.removed(first!.id)); assert.ok(!h.removed(second!.id));
  const replay = t.mock.method(h.manager, "retryFailed", async () => "started" as const);
  for (const card of [first!, second!]) await h.callback(card.buttons[0]!.callback_data, card.id);
  assert.deepEqual(replay.mock.calls.map(c => c.arguments[1]), [current.failureId]);
});

for (const outcome of ["expired", "failed"]) test("model attach " + outcome + " during Telegram edit cannot leave a usable token", { timeout: 15_000 }, async t => {
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const h = recoveryHarness(t, async (method, payload) => {
    if (method !== "editMessageText" || !JSON.stringify(payload.reply_markup ?? {}).includes("fr:")) return;
    entered.resolve(); await release.promise;
    if (outcome === "failed") throw new Error("offline edit failure");
  });
  const first = await h.offer(), choose = h.callback(first.buttons[1]!.callback_data, first.id);
  await entered.promise;
  const second = cards(h)[1]!, retry = t.mock.method(h.manager, "retryFailed");
  await h.callback(second.buttons[0]!.callback_data, first.id);
  assert.equal(retry.mock.callCount(), 0);
  if (outcome === "expired") {
    const expiry = last(h).retryOffer!.expiresAt;
    t.mock.method(Date, "now", () => expiry);
  }
  release.resolve(); await choose; assert.ok(h.removed(first.id));
  for (const card of [first, second]) await h.callback(card.buttons[0]!.callback_data, first.id);
  assert.equal(retry.mock.callCount(), 0); assert.equal(ends(h).length, 1);
});

for (const outcome of ["blocked", "failed"]) test("resend claims all siblings exactly once despite " + outcome + " ACK", { timeout: 15_000 }, async t => {
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), retried = Promise.withResolvers<void>();
  const h = recoveryHarness(t, async (method, payload) => {
    if (method !== "answerCallbackQuery" || payload.callback_query_id !== "first") return;
    entered.resolve(); await release.promise;
    if (outcome === "failed") throw new Error("offline ACK failure");
  });
  const card = await h.offer();
  const replay = t.mock.method(h.manager, "retryFailed", async () => { retried.resolve(); return "busy" as const; });
  const pending = h.callback(card.buttons[0]!.callback_data, card.id, 1, "first");
  await entered.promise; await retried.promise;
  await Promise.all(card.buttons.map(b => h.callback(b.callback_data, card.id)));
  release.resolve(); await pending;
  assert.equal(replay.mock.callCount(), 1); assert.equal(cards(h).length, 1);
  assert.ok(h.removed(card.id)); assert.ok(texts(h).includes(text("en", "taskRunning")));
});

for (const action of ["api", "retry-provider", "missing target"]) test("fr: provider action: " + action, { timeout: 15_000 }, async t => {
  const h = recoveryHarness(t);
  const card = await h.offer("error:429");
  const change = t.mock.method(h.manager, "switchProvider", async () => true);
  const retry = t.mock.method(h.manager, "retryLastFailed", async () => {});
  if (action === "missing target") {
    // Isolate the final target lookup from the earlier revision check.
    t.mock.method(h.manager, "isRateLimitCurrent", () => true);
    t.mock.method(h.manager, "recoveryTarget", () => undefined);
  }
  const button = card.buttons.find(b => b.text === text("en", action === "retry-provider" ? "providerRetryButton" : "providerApiButton"))!;
  await h.callback(button.callback_data, card.id); await h.callback(button.callback_data, card.id);
  assert.deepEqual(change.mock.calls.map(c => c.arguments), action === "api" ? [["gemini_api"]] : []);
  assert.equal(retry.mock.callCount(), Number(action === "retry-provider")); assert.ok(h.removed(card.id));
  assert.equal(h.sent.filter(f => f.method === "session/prompt").length, 1);
});
