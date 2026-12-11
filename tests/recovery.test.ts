import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { Recovery, continuationPrompt, type RecoveryOptions } from "../src/bridge/session/recovery.js";
import { TurnTracker, type ActiveTurn } from "../src/bridge/session/turn-tracker.js";
import { Watch } from "../src/bridge/session/watch.js";
import { setup, until } from "./helpers.js";
import type { SessionUpdate } from "../src/backend/types.js";
import { mockTelegram } from "./telegram-helpers.js";

function harness(t: TestContext, options: RecoveryOptions & { mode?: string; cancelTimeoutMs?: number } = {}) {
  t.mock.method(Watch.prototype, "start", () => {});
  const h = setup(t, { stallRecoveryEnabled: true, stallTimeoutMs: 1000, stallBackoffBaseMs: 0, ...options });
  const watch = h.manager["watch"];
  let now = Date.now(); watch["now"] = () => now;
  return { ...h, tick: (ms = 1000) => { now += ms; watch.tick(); },
    chains: () => h.manager["recovery"]["chains"],
    prompts: () => h.sent.filter(f => f.method === "session/prompt"),
    notices: () => h.events.filter(e => e.kind === "notice"),
    ends: () => h.events.filter(e => e.kind === "turn-end"),
  };
}
async function update(h: ReturnType<typeof harness>, value: SessionUpdate) {
  const id = "update-" + h.sent.length;
  await h.transports[0]!.send({ jsonrpc: "2.0", id, method: "test/update", params: {
    sessionId: h.manager.snapshot("1").state.activeSessionId, update: value,
  } });
  await until(() => h.received.some(f => f.id === id));
}

test("read-only Telegram queries preserve recovery and the current turn's silence deadline", async t => {
  t.mock.method(Watch.prototype, "start", () => {});
  const h = mockTelegram(t, { queryUsage: async () => ({ kind: "success", groups: [] }) }, "normal",
    { stallRecoveryEnabled: true, stallTimeoutMs: 1000, stallBackoffBaseMs: 0 });
  const watch = h.manager["watch"]; let now = Date.now(); watch["now"] = () => now;
  await h.message("silent-hold");
  const turn = h.manager.snapshot("1").turn!, entry = watch["entries"].get(turn.sessionId)!, activity = entry.activity;
  now += 900;
  for (const command of ["/status", "/usage", "/help", "/sessions", "/cwd", "/model"]) {
    await h.message(command);
    assert.equal(entry.recoverySuspended, false, command);
    assert.equal(entry.activity, activity, command);
    assert.equal(h.manager.snapshot("1").turn, turn);
    watch.tick(); assert.equal(turn.canceling, false);
  }
  // Expired/unrelated callbacks are not mutation intent.
  await h.callback("m:0", -1); await h.callback("r:0", -1);
  assert.equal(entry.recoverySuspended, false);
  now += 100; watch.tick(); assert.equal(turn.canceling, true);
  await until(() => h.events.filter(e => e.kind === "turn-end").length === 2);
  assert.deepEqual(h.events.filter(e => e.kind === "turn-end").map(e => e.outcome), ["cancelled", "completed"]);
});
for (const action of ["allow", "deny", "question-choice", "question-text"]) {
  test("human response rebases silence without disabling same-turn recovery: " + action, async t => {
    t.mock.method(Watch.prototype, "start", () => {});
    const h = mockTelegram(t, {}, "human-response-hold",
      { stallRecoveryEnabled: true, stallTimeoutMs: 1000, stallBackoffBaseMs: 0 });
    const watch = h.manager["watch"]; let now = Date.now(); watch["now"] = () => now;
    const permission = action === "allow" || action === "deny";
    await h.message(permission ? "permission" : action === "question-choice" ? "question:single" : "question:text");
    await until(() => permission ? h.events.find(e => e.kind === "approval")?.approval.messageId :
      h.events.find(e => e.kind === "question")?.question.messageId);
    const turn = h.manager.snapshot("1").turn!, entry = watch["entries"].get(turn.sessionId)!;
    // Each tick stays below the clock-jump guard while human waiting exceeds the stall timeout.
    for (let i = 0; i < 6; i++) { now += 1000; watch.tick(); }
    assert.equal(entry.busy, true); assert.equal(turn.canceling, false);
    assert.equal(h.events.some(e => e.kind === "notice"), false);
    if (permission) {
      const approval = h.events.find(e => e.kind === "approval")!.approval;
      await h.callback("p:" + approval.token + ":" + (action === "allow" ? 0 : 1), approval.messageId!);
    } else if (action === "question-choice") {
      const question = h.events.find(e => e.kind === "question")!.question;
      await h.callback("q:" + question.token + ":0", question.messageId!);
    } else await h.message("my answer");
    // Barrier: fixture consumed the answer, intentionally sent no activity and kept the turn alive.
    await h.client["request"]("test/trace", {}).promise;
    assert.equal(h.manager.snapshot("1").turn, turn);
    assert.equal(turn.substantiveProgress, false);
    assert.equal(turn.steerCount, 0);
    assert.equal(entry.recoverySuspended, false);
    assert.equal(entry.busy, false); assert.equal(entry.activity, now);
    watch.tick(); assert.equal(turn.canceling, false);
    now += 999; watch.tick(); assert.equal(turn.canceling, false);
    assert.equal(h.events.some(e => e.kind === "notice"), false);
    now++; watch.tick(); assert.equal(turn.canceling, true);
    await until(() => h.events.filter(e => e.kind === "turn-end").length === 2);
    assert.deepEqual(h.events.filter(e => e.kind === "turn-end").map(e => e.outcome), ["cancelled", "completed"]);
    assert.equal(h.sent.filter(f => f.method === "session/prompt").length, 2);
  });
}
for (const action of ["resume-command", "resume-button", "config-button"]) {
  test("mutation intent invalidates backoff before lookup or callback acknowledgement: " + action, async t => {
    t.mock.method(Watch.prototype, "start", () => {});
    const h = mockTelegram(t, {}, "normal",
      { stallRecoveryEnabled: true, stallTimeoutMs: 1000, stallBackoffBaseMs: 60_000 });
    const watch = h.manager["watch"]; let now = Date.now(); watch["now"] = () => now;
    await h.message("silent-hold"); now += 1000; watch.tick();
    await until(() => !h.manager.snapshot("1").turn);
    const chains = h.manager["recovery"]["chains"];
    assert.equal(chains.size, 1);
    let entered = false, release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    if (action === "resume-command") {
      const original = h.manager.resolveSession.bind(h.manager);
      t.mock.method(h.manager, "resolveSession", async (...args: Parameters<typeof original>) => {
        entered = true; await gate; return original(...args);
      });
    } else {
      await h.message(action === "resume-button" ? "/sessions" : "/model");
      assert.equal(chains.size, 1); // Opening the read-only menu does not invalidate backoff.
      h.ui.bot.api.config.use(async (prev, method, payload, signal) => {
        if (method === "answerCallbackQuery") { entered = true; await gate; }
        return prev(method, payload, signal);
      });
    }
    const job = action === "resume-command" ? h.message("/resume history-1") :
      h.callback(action === "resume-button" ? "r:0" : "m:1", h.lastId());
    try { await until(() => entered); assert.equal(chains.size, 0); }
    finally { release(); await job; }
    assert.equal(h.events.some(e => e.kind === "notice" && e.code === "stallContinuing"), false);
  });
}

test("recovery defaults off even with a stall threshold; no automatic cancel or continuation", async t => {
  const h = harness(t, { stallRecoveryEnabled: undefined });
  await h.manager.prompt("1", "silent-hold");
  for (let i = 0; i < 10; i++) h.tick();
  assert.equal(h.sent.some(f => f.method === "session/cancel"), false);
  assert.equal(h.prompts().length, 1); assert.equal(h.chains().size, 0);
});
test("silence -> clean cancel -> backoff -> deduplicated continuation -> completed", async t => {
  const h = harness(t);
  await h.manager.prompt("1", "silent-hold");
  h.tick();
  assert.equal(h.notices()[0]?.code, "stallRecovering");
  assert.deepEqual(h.notices()[0]?.values, { seconds: 1, attempt: 1, max: 3 });
  await until(() => h.ends().length === 2);
  assert.deepEqual(h.ends().map(e => e.outcome), ["cancelled", "completed"]);
  const prompts = h.prompts().map(f => (f.params as { prompt: { text: string }[] }).prompt[0]!.text);
  assert.deepEqual(prompts, ["silent-hold", continuationPrompt(1)]);
  assert.doesNotMatch(prompts[1]!, /silent-hold/);
  for (const phrase of ["existing tool outputs", "current disk state", "do not repeat completed", "Verify any uncertain side effects", "ask the user", "same language"])
    assert.ok(prompts[1]!.includes(phrase));
  assert.equal(h.chains().size, 0);
});
test("thoughts and whitespace without substantive progress still retry until maxRetries exhausted", async t => {
  const h = harness(t, { mode: "recovery-no-progress", stallMaxRetries: 2 });
  await h.manager.prompt("1", "hold");
  await until(() => h.manager.snapshot("1").turn?.substantiveProgress);
  h.tick();
  for (let attempt = 1; attempt <= 2; attempt++) {
    await until(() => h.prompts().length === attempt + 1 && (h.manager.snapshot("1").turn?.thoughtChars ?? 0) > 0);
    assert.equal(h.manager.snapshot("1").turn?.substantiveProgress, false);
    h.tick();
    await until(() => h.ends().length === attempt + 1);
  }
  assert.equal(h.prompts().length, 3); assert.equal(h.chains().size, 0);
  assert.ok(h.notices().some(e => e.code === "stallExhausted" && e.values?.attempt === 2));
  assert.deepEqual(h.notices().filter(e => e.code === "stallContinuing").map(e => e.values?.attempt), [1, 2]);
});
for (const mode of ["recovery-text", "recovery-tool"]) test("substantive progress allows retries until exhausted: " + mode, async t => {
  const h = harness(t, { mode, stallMaxRetries: 2 });
  await h.manager.prompt("1", "silent-hold"); h.tick();
  for (let attempt = 1; attempt <= 2; attempt++) {
    await until(() => h.prompts().length === attempt + 1 && h.manager.snapshot("1").turn?.substantiveProgress);
    h.tick();
    await until(() => h.ends().length === attempt + 1);
  }
  assert.equal(h.prompts().length, 3); assert.equal(h.chains().size, 0);
  assert.ok(h.notices().some(e => e.code === "stallExhausted" && e.values?.attempt === 2));
  assert.deepEqual(h.notices().filter(e => e.code === "stallContinuing").map(e => e.values?.attempt), [1, 2]);
});
test("maxRetries=0 automatically cancels only", async t => {
  const h = harness(t, { stallMaxRetries: 0 });
  await h.manager.prompt("1", "silent-hold"); h.tick();
  await until(() => h.ends().length === 1);
  assert.equal(h.notices()[0]?.code, "stallCancelOnly");
  assert.equal(h.prompts().length, 1); assert.equal(h.chains().size, 0);
});
for (const input of ["tool-hold", "permission", "question:text"]) test("busy gates suppress stalls: " + input, async t => {
  const h = harness(t);
  await h.manager.prompt("1", input);
  await until(() => { const turn = h.manager.snapshot("1").turn; return turn && (turn.activeTools.size || turn.pendingApprovals.size || turn.pendingQuestions.size); });
  for (let i = 0; i < 3; i++) h.tick();
  assert.equal(h.notices().length, 0); assert.equal(h.chains().size, 0);
  assert.equal(h.sent.some(f => f.method === "session/cancel"), false);
  // The coordinator rechecks busy independently of Watch's cached flag.
  h.manager["recovery"].stall("1", h.manager.snapshot("1").state.activeSessionId!);
  assert.equal(h.chains().size, 0);
});
test("thoughts and tool starts refresh inactivity, tool terminal states count as progress", async t => {
  const h = harness(t);
  await h.manager.prompt("1", "silent-hold"); h.tick(900);
  await update(h, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } });
  h.tick(900); assert.equal(h.notices().length, 0);
  assert.equal(h.manager.snapshot("1").turn?.substantiveProgress, false);
  await update(h, { sessionUpdate: "tool_call", toolCallId: "tool", status: "in_progress" });
  h.tick(); assert.equal(h.notices().length, 0);
  assert.equal(h.manager.snapshot("1").turn?.substantiveProgress, false);
  await update(h, { sessionUpdate: "tool_call_update", toolCallId: "tool", status: "canceled" });
  assert.equal(h.manager.snapshot("1").turn?.substantiveProgress, true);
  h.tick(999); assert.equal(h.notices().length, 0);
  h.tick(1); await until(() => h.ends().length === 2);
});
test("steer suspends detection through handover even after only one prompt remains", async t => {
  const h = harness(t);
  await h.manager.prompt("1", "silent-hold");
  await h.manager.prompt("1", "silent-hold");
  await until(() => h.manager.snapshot("1").turn?.inFlightPrompts.size === 1);
  h.tick(); h.tick();
  assert.equal(h.notices().length, 0); assert.equal(h.chains().size, 0);
  const turn = h.manager.snapshot("1").turn!;
  h.manager["recovery"].stall("1", turn.sessionId); // steer gate also holds without Watch.
  assert.equal(h.chains().size, 0);
});
test("automatic cancel watchdog timeout aborts the chain, never reconnects or replays", async t => {
  const h = harness(t, { cancelTimeoutMs: 500 });
  await h.manager.prompt("1", "hang-cancel");
  await until(() => h.manager.snapshot("1").turn?.substantiveProgress);
  h.tick(); h.tick(500);
  await until(() => h.notices().some(e => e.code === "cancelTimeoutNotice"));
  assert.equal(h.manager.snapshot("1").loaded, false);
  assert.equal(h.chains().size, 0); assert.equal(h.prompts().length, 1); assert.equal(h.launches(), 1);
  assert.ok(h.notices().some(e => e.code === "stallAborted"));
});
test("continuation 503 fails safely, aborts recovery and never replays", async t => {
  const h = harness(t, { mode: "recovery-error" });
  await h.manager.prompt("1", "silent-hold"); h.tick();
  await until(() => h.ends().length === 2);
  assert.equal(h.ends()[1]?.turn.failureKind, "overloaded");
  assert.equal(h.ends()[1]?.outcome, "failed");
  assert.ok(h.notices().some(e => e.code === "stallAborted"));
  assert.equal(h.chains().size, 0); assert.equal(h.prompts().length, 2);
});
for (const action of ["prompt", "document", "native", "cancel", "new", "resume", "disconnect", "dispose"]) {
  test("user/lifecycle operation immediately clears backoff: " + action, async t => {
    const h = harness(t, { stallBackoffBaseMs: 60_000 });
    await h.manager.prompt("1", "silent-hold"); h.tick();
    await until(() => h.ends().length === 1);
    const chain = h.chains().get("1")!; assert.ok(chain.timer);
    let job: Promise<unknown>;
    if (action === "prompt") job = h.manager.prompt("1", "silent-hold");
    else if (action === "document") job = h.manager.document("1", Buffer.from("safe"), "test.txt", "text/plain");
    else if (action === "native") job = h.manager.nativeCommand("1", "/compact");
    else if (action === "cancel") job = h.manager.cancel("1");
    else if (action === "new") job = h.manager.newSession("1");
    else if (action === "resume") job = h.manager.resumeSession("1", { sessionId: "history-1", cwd: h.cwd });
    else if (action === "disconnect") job = h.client.forceReset("test_reset");
    else job = h.manager.dispose();
    assert.equal(h.chains().size, 0); // Before awaiting control queue/session IO.
    assert.equal((chain.timer as unknown as { _destroyed: boolean })._destroyed, true);
    await job;
    assert.equal(h.notices().some(e => e.code === "stallContinuing"), false);
  });
}
test("cancel input during automatic cancellation immediately invalidates its owner", async t => {
  const h = harness(t, { mode: "recovery-no-progress" });
  await h.manager.prompt("1", "silent-hold"); h.tick();
  assert.equal(h.manager.snapshot("1").turn?.canceling, true);
  const job = h.manager.cancel("1");
  assert.equal(h.chains().size, 0); await job;
  assert.equal(h.prompts().length, 1);
});
test("notice reentrancy cannot cancel user-steered work or start a stale continuation", async t => {
  const h = harness(t);
  let job: Promise<unknown> | undefined;
  h.manager.onEvent(e => { if (e.kind === "notice" && e.code === "stallRecovering") job = h.manager.prompt("1", "silent-hold"); });
  await h.manager.prompt("1", "silent-hold"); h.tick(); await job;
  assert.equal(h.chains().size, 0);
  assert.equal(h.sent.some(f => f.method === "session/cancel"), false);
});

for (const mode of ["cancel-error", "cancel-completed"]) test("unclean wire cancellation never continues: " + mode, async t => {
  const h = harness(t, { mode });
  await h.manager.prompt("1", "silent-hold"); h.tick();
  await until(() => h.ends().length === 1);
  assert.equal(h.chains().size, 0); assert.equal(h.prompts().length, 1);
  assert.ok(h.notices().some(e => e.code === "stallAborted"));
});
test("admission gates reject unloaded, cancelling, multi-prompt and queued-control work", async t => {
  const h = harness(t);
  await h.manager.prompt("1", "silent-hold");
  const r = h.manager["runtimes"].get("1")!, turn = r.tracker.activeTurn!, recovery = h.manager["recovery"];
  const blocked = () => { recovery.stall("1", turn.sessionId); assert.equal(h.chains().size, 0); };
  r.loaded = false; blocked(); r.loaded = true;
  turn.canceling = true; blocked(); turn.canceling = false;
  turn.inFlightPrompts.add("extra"); blocked(); turn.inFlightPrompts.delete("extra");
  h.manager["queues"].set("1", Promise.resolve()); blocked(); h.manager["queues"].delete("1");
  assert.equal(h.sent.some(f => f.method === "session/cancel"), false);
});
test("timer rechecks session ID, no active turn and orphan pending forms/approvals", async t => {
  const h = harness(t);
  await h.manager.ensureSession("1");
  const r = h.manager["runtimes"].get("1")!, sid = r.state.activeSessionId!, ports = h.manager["recovery"]["ports"];
  assert.equal(ports.canContinue("1", sid), true);
  assert.equal(ports.canContinue("1", "foreign"), false);
  r.loaded = false; assert.equal(ports.canContinue("1", sid), false); r.loaded = true;
  // Real pending card records are normally cleaned on settlement. The gate also rejects an orphan.
  h.manager["approvals"].set("orphan", { token: "orphan", sessionId: sid, chatId: "1", text: "",
    request: { rpcId: "orphan", sessionId: sid, toolCall: { rawInput: null }, options: [] } });
  assert.equal(ports.canContinue("1", sid), false); h.manager["approvals"].clear();
  h.manager["questions"].set("orphan", { token: "orphan", sessionId: sid, chatId: "1", text: "", selected: new Set(), seenCallbacks: new Set(),
    request: { rpcId: "orphan", sessionId: sid, mode: "form", message: "", requestedSchema: {} },
    form: { kind: "text", field: "answer", minLength: 0, maxLength: 100 } });
  assert.equal(ports.canContinue("1", sid), false); h.manager["questions"].clear();
  await h.manager.prompt("1", "silent-hold"); assert.equal(ports.canContinue("1", sid), false);
});
test("user input on continuation notice invalidates before automatic prompt admission", async t => {
  const h = harness(t);
  let job: Promise<unknown> | undefined;
  h.manager.onEvent(e => { if (e.kind === "notice" && e.code === "stallContinuing") job = h.manager.newSession("1"); });
  await h.manager.prompt("1", "silent-hold"); h.tick();
  await until(() => job); await job;
  assert.equal(h.chains().size, 0); assert.equal(h.prompts().length, 1);
  assert.equal(h.manager.snapshot("1").state.activeSessionId, "session-2");
});
test("Telegram media invalidates before download; unauthorized input cannot invalidate", async t => {
  t.mock.method(Watch.prototype, "start", () => {});
  let release!: (response: Response) => void, downloading = false;
  const h = mockTelegram(t, { fetch: async () => new Promise<Response>(resolve => { downloading = true; release = resolve; }) }, "normal",
    { stallRecoveryEnabled: true, stallTimeoutMs: 1000, stallBackoffBaseMs: 60_000 });
  const watch = h.manager["watch"]; let now = Date.now(); watch["now"] = () => now;
  await h.manager.prompt("1", "silent-hold"); now += 1000; watch.tick();
  await until(() => !h.manager.snapshot("1").turn);
  const chains = h.manager["recovery"]["chains"]; assert.equal(chains.size, 1);
  await h.message("/cancel", 2); assert.equal(chains.size, 1);
  h.files.set("doc", { file_path: "documents/safe.txt" });
  const job = h.media({ document: { file_id: "doc", file_unique_id: "d" } });
  await until(() => downloading);
  assert.equal(chains.size, 0);
  release(new Response("safe")); await job;
  assert.equal(h.sent.filter(f => f.method === "session/prompt").length, 2);
});

function unit(t: TestContext, options: RecoveryOptions = {}) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let turn: ActiveTurn | undefined, starts = 0, cancels = 0, safe = true;
  const tracker = new TurnTracker(() => {}, () => {});
  const notices: string[] = [];
  const makeTurn = () => { tracker.activeTurn = undefined; return tracker.register("s", starts + 1); };
  const recovery = new Recovery({
    stalledTurn: () => turn, canContinue: () => safe && !turn,
    cancel: async () => { cancels++; },
    start: () => { starts++; turn = makeTurn(); return turn; },
    suspend: () => {}, clear: () => {}, notice: (_, code) => notices.push(code),
  }, { stallRecoveryEnabled: true, ...options });
  t.after(() => recovery.dispose());
  const stall = (progress = true) => {
    turn ??= makeTurn(); turn.substantiveProgress = progress;
    recovery.stall("1", "s");
  };
  const settle = (outcome: "completed" | "cancelled" | "failed" = "cancelled", confirmed = true) => {
    const old = turn!; turn = undefined; old.cancelConfirmed = confirmed; recovery.settled("1", old, outcome);
  };
  return { recovery, notices, stall, settle, starts: () => starts, cancels: () => cancels, block: () => { safe = false; } };
}
test("exact exponential backoff defaults 2s, 4s, 8s even without substantive progress; attempts never refund", t => {
  const h = unit(t);
  for (const delay of [2000, 4000, 8000]) {
    h.stall(false); h.settle(); const before = h.starts();
    t.mock.timers.tick(delay - 1); assert.equal(h.starts(), before);
    t.mock.timers.tick(1); assert.equal(h.starts(), before + 1);
  }
  h.stall(false); h.settle(); t.mock.timers.tick(60_000);
  assert.equal(h.starts(), 3); assert.ok(h.notices.includes("stallExhausted"));
});
test("backoff caps at 60 seconds", t => {
  const h = unit(t, { stallBackoffBaseMs: 40_000 });
  h.stall(); h.settle(); t.mock.timers.tick(40_000); assert.equal(h.starts(), 1);
  h.stall(); h.settle(); t.mock.timers.tick(59_999); assert.equal(h.starts(), 1);
  t.mock.timers.tick(1); assert.equal(h.starts(), 2);
});
for (const outcome of ["completed", "failed", "unconfirmed"] as const) test("only acknowledged clean cancellation continues: " + outcome, t => {
  const h = unit(t);
  h.stall(); h.settle(outcome === "unconfirmed" ? "cancelled" : outcome, outcome !== "unconfirmed");
  t.mock.timers.tick(60_000);
  assert.equal(h.starts(), 0); assert.ok(h.notices.includes("stallAborted"));
});
test("timer rechecks safe admission and invalidated generations never resurrect", t => {
  const h = unit(t);
  h.stall(); h.settle(); h.block(); t.mock.timers.tick(2000);
  assert.equal(h.starts(), 0); assert.ok(h.notices.includes("stallAborted"));
  h.stall(); h.settle(); h.recovery.invalidate("1"); t.mock.timers.tick(60_000);
  assert.equal(h.starts(), 0);
});
test("terminal tool states alone count as substantive progress; metadata and thoughts do not", () => {
  for (const status of ["completed", "failed", "cancelled", "canceled"]) {
    const tracker = new TurnTracker(() => {}, () => {}), turn = tracker.register("s", 1);
    for (const sessionUpdate of ["agent_message_chunk", "agent_thought_chunk", "usage_update"])
      tracker.update({ sessionUpdate, content: { type: "text", text: "  " } });
    tracker.update({ sessionUpdate: "tool_call", toolCallId: "t", status: "pending" });
    assert.equal(turn.substantiveProgress, false);
    tracker.update({ sessionUpdate: "tool_call_update", toolCallId: "t", status });
    assert.equal(turn.substantiveProgress, true);
  }
});
