import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { UiError, UiErrorCode } from "../src/i18n.js";
import { formatContextUsage, formatReplyFooter } from "../src/telegram/formatter.js";
import { turnText } from "../src/bridge/session/turn-tracker.js";
import { parseAgentOutput, resolveTurnReaction, turnReactionContext } from "../src/bridge/agent-output.js";
import { StateStore } from "../src/bridge/state-store.js";
import { MEMORY_FLUSH_PROMPT } from "../src/bridge/session/prompt-delivery.js";
import { ensurePiSessionDirectory } from "../src/backend/pi/sessions.js";
import { piSetup } from "./pi-helpers.js";
import { temp, until } from "./fixture-helpers.js";
import { idleClock } from "./hibernation-helpers.js";

for (const event of ["restart", "crash"] as const) test(`Empty Pi /new survives a ${event} before the first message`, async t => {
  let h = piSetup(t, { model: "provider-b/two", thinking: "high" });
  await h.manager.newSession("1");
  const id = h.manager.snapshot("1").state.activeSessionId!;
  assert.deepEqual(await h.manager.listSessions("1"), []);
  await assert.rejects(h.manager.resolveSession("1", id), { code: UiErrorCode.SessionNotUnique });
  if (event === "restart") {
    await h.manager.dispose();
    h = piSetup(t, {}, h.root);
    assert.equal(h.store.get("1")!.activeSessionId, id);
  } else {
    process.kill(h.launches[0]!.pid!, "SIGKILL");
    await until(() => !h.manager.snapshot("1").loaded);
  }
  await h.manager.prompt("1", "selection");
  await until(() => !h.manager.snapshot("1").turn);
  const end = h.events.find(e => e.kind === "turn-end")!;
  assert.equal(end.turn.sessionId, id);
  assert.equal(turnText(end.turn), "provider-b/two:high");
  assert.deepEqual(h.manager.snapshot("1").options.map(o => o.currentValue), ["provider-b/two", "high", "default"]);
  assert.ok(!h.launches.at(-1)!.args.some(a => a === "--model" || a === "--thinking"));
  assert.equal(h.manager.snapshot("1").state.activeSessionId, id);
  assert.deepEqual((await h.manager.listSessions("1")).map(s => s.sessionId), [id]);
});

test("identical Pi RPC file reads qualify for reactions only on a live controlled mount", async t => {
  const tool = { toolName: "mcp__wanda_fs__fs_read", toolCallId: "file" };
  const prompt = "frames:" + JSON.stringify({ frames: [
    { type: "tool_execution_start", ...tool, args: { path: "note.md" } },
    { type: "tool_execution_end", ...tool, isError: false },
    { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Found it!\n[[react:☕]]" } },
  ] });
  for (const mode of ["external", "unavailable", "mounted"]) {
    const root = temp(t);
    const capabilityPolicy = mode === "external" ? undefined : mode === "unavailable"
      ? { failClosed: false, filesystem: { enforceRoots: false, allowedRoots: [], deniedPaths: [root] } }
      : { filesystem: { enforceRoots: true, allowedRoots: [root] } };
    const h = piSetup(t, { capabilityPolicy }, root);
    await h.manager.prompt("1", prompt);
    await until(() => h.events.some(e => e.kind === "turn-end"));
    const { turn, outcome, origin } = h.events.find(e => e.kind === "turn-end")!;
    assert.equal(outcome, "completed");
    assert.equal(turn.completedTools, 1);
    assert.equal(turn.replayRisk, mode !== "mounted");
    const reply = resolveTurnReaction(parseAgentOutput(turnText(turn)), turnReactionContext(turn, origin, outcome));
    assert.equal(reply.reaction, mode === "mounted" ? "☕" : undefined);
  }
});

test("Empty Pi /new never sends to a fallback provider when its original model disappears, even on retry", async t => {
  const h = piSetup(t, { model: "provider-b/two", thinking: "high" });
  await h.manager.newSession("1");
  const id = h.manager.snapshot("1").state.activeSessionId;
  await h.manager.dispose();
  const restarted = piSetup(t, { env: { PI_FIXTURE_MODE: "missing-model" } }, h.root);
  for (const message of ["first", "retry"]) {
    await assert.rejects(restarted.manager.prompt("1", message), { message: "pi_resume_failed" });
    assert.equal(restarted.manager.snapshot("1").loaded, false);
    assert.equal(restarted.manager.snapshot("1").state.activeSessionId, id);
  }
  assert.ok(!restarted.sent().some(r => r.type === "prompt" || r.type === "set_model"));
});

test("Pi hibernation stops only its process and resumes the same JSONL with saved preferences", async t => {
  const h = piSetup(t), idle = idleClock(h.manager);
  await h.manager.ensureSession("1");
  await h.manager.setConfig("1", "model", "provider-b/two");
  await h.manager.setConfig("1", "thought_level", "high");
  await h.manager.setConfig("1", "mode", "plan");
  await h.manager.prompt("2", "hold");
  const id = h.manager.snapshot("1").state.activeSessionId!, before = h.events.length;
  await idle(1); await h.manager.getSessionStats("1");
  assert.equal(h.manager["runtimes"].get("1")!.idleMs, 1000, "real Pi usage metadata must not reset idle");
  await idle(2);
  assert.equal(h.manager.snapshot("1").sessionStatus, "hibernated");
  assert.equal(h.manager.snapshot("2").loaded, true); assert.ok(h.manager.snapshot("2").turn);
  assert.ok(h.stops.some(stop => stop.pid === h.launches[0]!.pid));
  assert.ok(!h.events.slice(before).some(e => e.kind === "notice" && e.chatKey === "1"));
  await h.manager.prompt("1", "resume context"); await until(() => !h.manager.snapshot("1").turn);
  assert.equal(h.manager.snapshot("1").state.activeSessionId, id);
  assert.ok(h.launches.at(-1)!.args.includes("--session"));
  assert.ok(h.launches.at(-1)!.args.some(arg => arg.endsWith(".jsonl")));
  assert.deepEqual(h.manager.snapshot("1").options.map(o => [o.id, o.currentValue]),
    [["model", "provider-b/two"], ["thought_level", "high"], ["mode", "plan"]]);
  await h.manager.cancel("2");
});

test("SessionManager adopts Pi backend and clears legacy agy binding without cross-engine resume", async t => {
  const h = piSetup(t);
  h.store.set("1", { defaultCwd: h.cwd, activeSessionId: "legacy-agy", activeSessionCwd: h.cwd,
    updatedAt: new Date().toISOString(), sessionInstructionsPending: true });
  await h.manager.ensureSession("1");
  const state = h.manager.snapshot("1").state;
  assert.equal(state.activeSessionBackend, "pi"); assert.notEqual(state.activeSessionId, "legacy-agy");
  assert.equal(h.launches.length, 1); assert.ok(h.launches[0]!.args.includes("--session"));
  assert.deepEqual(await h.client.listSessions(), []);
  assert.equal(h.store.get("1")!.activeSessionBackend, "pi");
});
test("SessionManager refuses explicit cross-backend restore, including another chat's durable binding", async t => {
  const h = piSetup(t);
  h.store.set("other", { defaultCwd: h.cwd, activeSessionId: "legacy-agy", activeSessionBackend: "agy", updatedAt: new Date().toISOString() });
  await assert.rejects(h.manager.resumeSession("1", { sessionId: "legacy-agy", cwd: h.cwd }), e => e instanceof UiError && e.code === UiErrorCode.BackendChanged);
  assert.equal(h.launches.length, 0);
});
test("SessionManager same-backend missing/corrupt restore never creates a new blank session", async t => {
  const h = piSetup(t);
  h.store.set("1", { defaultCwd: h.cwd, activeSessionId: "saved", activeSessionBackend: "pi", updatedAt: new Date().toISOString() });
  await assert.rejects(h.manager.ensureSession("1"), { message: "pi_session_not_found" });
  assert.equal(h.launches.length, 0); assert.equal(h.manager.snapshot("1").state.activeSessionId, "saved");
  ensurePiSessionDirectory(h.stateFile);
  writeFileSync(resolve(h.client.sessionDir, "saved.jsonl"), "{broken}\n");
  await assert.rejects(h.manager.resumeSession("1", { sessionId: "saved", cwd: h.cwd }), { message: "pi_session_not_found" });
  assert.equal(h.launches.length, 0);
});
test("SessionManager Pi busy steer queued/handled counts only acknowledged inputs without a second prompt", async t => {
  const h = piSetup(t);
  await h.manager.prompt("1", "hold"); await until(() => h.manager.snapshot("1").turn?.currentSegmentText === "holding");
  const at = Date.now() + 5000;
  h.manager["now"] = () => at;
  await h.manager.prompt("1", "next"); await h.manager.prompt("1", "handled");
  assert.equal(h.store.get("1")!.lastInteractiveAt, new Date(at).toISOString());
  h.manager["now"] = () => at + 1000;
  const turn = h.manager.snapshot("1").turn!;
  assert.equal(turn.steerCount, 2); assert.equal(turn.inFlightPrompts.size, 1);
  await assert.rejects(h.manager.prompt("1", "reject"), e => e instanceof UiError && e.code === UiErrorCode.SteerNotDelivered);
  assert.equal(turn.steerCount, 2);
  assert.equal(h.store.get("1")!.lastInteractiveAt, new Date(at).toISOString());
  assert.equal(h.sent().filter(f => f.message === "next").length, 1);
  assert.ok(h.sent().filter(f => ["next", "handled", "reject"].includes(String(f.message))).every(f => f.streamingBehavior === "steer"));
  await h.manager.cancel("1"); assert.equal(h.manager.snapshot("1").turn, undefined);
});
test("SessionManager Pi started-steer race registers a new lifecycle with buffered text/tools", async t => {
  const h = piSetup(t);
  await h.manager.prompt("1", "hold"); await until(() => h.manager.snapshot("1").turn?.currentSegmentText === "holding");
  await h.manager.prompt("1", "race-started"); await until(() => !h.manager.snapshot("1").turn);
  const ends = h.events.filter(e => e.kind === "turn-end");
  assert.equal(ends.length, 2); assert.equal(turnText(ends[0]!.turn), "holding");
  assert.equal(turnText(ends[1]!.turn), "reply:race-started"); assert.equal(ends[1]!.turn.completedTools, 1);
  assert.equal(ends[1]!.outcome, "completed");
});
test("SessionManager uncertain steer reports uncertainty, never retries, and isolates one chat reset", async t => {
  const h = piSetup(t);
  await h.manager.prompt("1", "hold"); await h.manager.prompt("2", "hold");
  await until(() => h.manager.snapshot("1").turn?.currentSegmentText && h.manager.snapshot("2").turn?.currentSegmentText);
  await assert.rejects(h.manager.prompt("1", "exit-before-ack"), e => e instanceof UiError && e.code === UiErrorCode.SteerUncertain);
  assert.equal(h.sent().filter(f => f.message === "exit-before-ack").length, 1);
  assert.equal(h.manager.snapshot("1").loaded, false); assert.equal(h.manager.snapshot("1").turn, undefined);
  assert.equal(h.manager.snapshot("2").loaded, true); assert.ok(h.manager.snapshot("2").turn);
  await h.manager.cancel("2");
});
test("SessionManager Pi compact is idle-only native RPC and never replays instructions as prompts", async t => {
  const h = piSetup(t);
  await h.manager.prompt("1", "hold"); await until(() => h.manager.snapshot("1").turn?.currentSegmentText);
  await assert.rejects(h.manager.compact("1"), e => e instanceof UiError && e.code === UiErrorCode.CompactBusy);
  assert.equal(h.sent().filter(f => f.type === "compact").length, 0);
  await h.manager.cancel("1");
  const compact = await h.manager.compact("1", "keep decisions");
  assert.equal(compact!.tokensBefore, 1200); assert.equal(compact!.estimatedTokensAfter, 200);
  assert.equal(h.manager.snapshot("1").contextUsage!.used, 200);
  assert.equal(h.sent().filter(f => f.type === "prompt").length, 1);
});
for (const variant of ["estimate", "unknown", "aborted", "failed"] as const)
  test("Pi threshold compaction synchronizes context before turn end: " + variant, async t => {
    const h = piSetup(t);
    const run = async (text: string) => {
      await h.manager.prompt("1", text); await until(() => !h.manager.snapshot("1").turn);
    };
    await run("high-usage");
    const live = h.manager["runtimes"].get("1")!.session!;
    assert.equal(live.contextWarnTier, 2);
    assert.equal(live.contextUsage?.used, 9200);
    await run("auto-compact-" + variant);
    const snapshot = () => h.manager.snapshot("1").contextUsage;
    const warnings = () => h.events.filter(e => e.kind === "context-warning").length;
    assert.equal(warnings(), 1);
    assert.equal(h.client.hasBackgroundWork(h.manager.snapshot("1").state.activeSessionId!), false);
    if (variant === "aborted" || variant === "failed") {
      assert.ok(!h.updates.some(e => e.update.compacted));
      assert.equal(live.contextWarnTier, 2);
      assert.equal(snapshot()?.used, 9200); return;
    }
    assert.equal(live.contextWarnTier, 0);
    const expected = variant === "estimate" ? { used: 175, size: 10000, estimated: true } : undefined;
    assert.deepEqual(snapshot(), expected);
    assert.equal((await h.manager.getSessionStats("1"))?.contextUsage?.tokens, null);
    assert.deepEqual(snapshot(), expected);
    if (expected) {
      assert.match(formatContextUsage(snapshot()), /estimated/);
      assert.match(formatContextUsage(snapshot(), "zh"), /估算/);
      assert.match(formatReplyFooter(100, { contextUsage: snapshot() }), /≈2%/);
    }
    assert.equal(h.updates.filter(e => e.update.contextReset).length, 1);
    assert.equal(h.updates.find(e => e.update.contextReset)?.update.compacted, true);
    await run("high-usage");
    assert.deepEqual(snapshot(), { used: 9200, size: 10000 }); assert.equal(warnings(), 2);
  });

for (const restart of [false, true]) {
  test("Pi pending reinjection after auto-compaction does not skip the next manual flush, restart=" + restart, async t => {
    let h = piSetup(t, { sessionInstructions: true });
    for (const text of ["first", "auto-compact-estimate"]) {
      await h.manager.prompt("1", text); await until(() => !h.manager.snapshot("1").turn);
    }
    const saved = new StateStore(h.stateFile).get("1")!;
    assert.equal(saved.sessionInstructionsPending, true); assert.ok(saved.lastInteractiveAt);
    if (restart) {
      await h.manager.dispose();
      h = piSetup(t, { sessionInstructions: true }, h.root);
    }
    const before = h.sent().length;
    await h.manager.compact("1");
    assert.equal(h.manager.snapshot("1").state.activeSessionId, saved.activeSessionId);
    const requests = h.sent().slice(before).filter(f => f.type === "prompt" || f.type === "compact");
    assert.deepEqual(requests.map(f => f.message ?? f.type), [MEMORY_FLUSH_PROMPT, "compact"]);
    assert.equal(h.manager.snapshot("1").state.sessionInstructionsPending, true);
    await h.manager.prompt("1", "after"); await until(() => !h.manager.snapshot("1").turn);
    assert.match(String(h.sent().findLast(f => f.type === "prompt")?.message), /Telegram Bridge Session Instructions/);
  });

  test("Pi empty session skips flush before its first message, restart=" + restart, async t => {
    let h = piSetup(t, { sessionInstructions: true });
    await h.manager.newSession("1");
    const saved = new StateStore(h.stateFile).get("1")!;
    assert.equal(saved.sessionInstructionsPending, true); assert.equal(saved.lastInteractiveAt, undefined);
    if (restart) {
      await h.manager.dispose();
      h = piSetup(t, { sessionInstructions: true }, h.root);
    }
    await h.manager.compact("1");
    assert.equal(h.manager.snapshot("1").state.activeSessionId, saved.activeSessionId);
    assert.deepEqual(h.sent().filter(f => f.type === "prompt" || f.type === "compact").map(f => f.type), ["compact"]);
    assert.equal(h.manager["runtimes"].get("1")!.session!.freshSession, false);
    assert.equal(h.manager.snapshot("1").state.sessionInstructionsPending, true);
  });
}

for (const mode of ["compact-stats-disconnect", "compact-rpc-only-stats-disconnect"])
  test("Pi persists confirmed compaction before optional stats disconnect: " + mode, async t => {
    const h = piSetup(t, { sessionInstructions: true, capabilityPolicy: { disableShell: true }, env: { PI_FIXTURE_MODE: mode } });
    await h.manager.prompt("1", "first"); await until(() => !h.manager.snapshot("1").turn);
    const id = h.manager.snapshot("1").state.activeSessionId!;
    const persisted = () => new StateStore(h.stateFile).get("1")?.sessionInstructionsPending;
    assert.equal(persisted(), undefined);
    const result = await h.manager.compact("1", undefined, { skipFlush: true });
    assert.equal(result?.estimatedTokensAfter, 175);
    assert.deepEqual(h.sent().slice(-3).map(f => f.message ?? f.type), ["compact", "/wanda-internal-policy", "get_session_stats"]);
    assert.equal(h.disconnects.at(-1)?.id, id); assert.equal(h.manager.snapshot("1").loaded, false);
    assert.equal(persisted(), true);
    assert.equal(h.updates.filter(e => e.update.contextReset).length, 1);
    assert.equal(h.updates.filter(e => e.update.compacted).length, 1);
    writeFileSync(resolve(h.cwd, "MEMORY.md"), "Recovered memory");
    await h.manager.prompt("1", "after"); await until(() => !h.manager.snapshot("1").turn);
    assert.equal(h.manager.snapshot("1").state.activeSessionId, id);
    assert.ok(h.launches.at(-1)!.args.includes("--session"));
    assert.match(String(h.sent().findLast(f => f.type === "prompt")?.message), /Telegram Bridge Session Instructions[\s\S]*Recovered memory[\s\S]*after$/);
    assert.equal(persisted(), undefined);
  });

for (const mode of ["compact-stats-null", "compact-stats-failed", "compact-stats-zero", "compact-rpc-only"])
  test("Pi manual compaction resets once and prefers fresh measurements: " + mode, async t => {
    const h = piSetup(t, { env: { PI_FIXTURE_MODE: mode } });
    await h.manager.prompt("1", "high-usage"); await until(() => !h.manager.snapshot("1").turn);
    const live = h.manager["runtimes"].get("1")!.session!;
    assert.equal(live.contextWarnTier, 2);
    await h.manager.compact("1");
    assert.equal(live.contextWarnTier, 0);
    assert.equal(h.updates.filter(e => e.update.contextReset).length, 1);
    assert.equal(h.updates.filter(e => e.update.compacted).length, 1);
    assert.equal(h.updates.find(e => e.update.contextReset)?.update.compacted, mode === "compact-rpc-only" ? true : undefined);
    assert.deepEqual(h.manager.snapshot("1").contextUsage,
      mode === "compact-stats-zero" ? { used: 0, size: 10000 } : mode === "compact-rpc-only" ?
        { used: 200, size: 10000 } : { used: 175, size: 10000, estimated: true });
  });

test("Pi null stats without a live compaction event invalidate an earlier measurement, never report zero", async t => {
  const h = piSetup(t, { env: { PI_FIXTURE_MODE: "stats-unknown" } });
  await h.manager.prompt("1", "high-usage"); await until(() => !h.manager.snapshot("1").turn);
  assert.equal(h.manager.snapshot("1").contextUsage?.used, 9200);
  assert.equal((await h.manager.getSessionStats("1"))?.contextUsage?.tokens, null);
  assert.equal(h.manager.snapshot("1").contextUsage, undefined);
  const reset = h.updates.find(e => e.update.contextReset);
  assert.ok(reset); assert.equal(reset.update.compacted, undefined);
  assert.equal(h.manager["runtimes"].get("1")!.session!.contextWarnTier, 0);
});

test("Pi stale stats cannot restore pre-overflow usage while a retry is pending", async t => {
  const h = piSetup(t, { env: { PI_FIXTURE_MODE: "stats-race" } });
  await h.manager.ensureSession("1");
  assert.equal((await h.manager.getSessionStats("1"))?.contextUsage, undefined);
  assert.deepEqual(h.manager.snapshot("1").contextUsage, { used: 300, size: 10000, estimated: true });
});

test("SessionManager Pi Cron uses ephemeral sessions and remains isolated from active frontend", async t => {
  const h = piSetup(t);
  await h.manager.prompt("1", "hold"); await until(() => h.manager.snapshot("1").turn?.currentSegmentText);
  const result = await h.manager.runIsolatedTask({ id: "test", name: "test", prompt: "cron-content", cwd: h.cwd, mode: "default",
    timeoutSeconds: 2, source: "manual" });
  assert.equal(result.status, "ok"); assert.match(result.text, /cron-content/);
  assert.ok(h.launches[1]!.args.includes("--no-session"));
  assert.equal((await h.client.listSessions()).length, 1);
  assert.ok(h.manager.snapshot("1").turn); assert.ok(!h.events.some(e => e.kind === "turn-start" && e.turn.sessionId === result.sessionId));
  await h.manager.cancel("1");
});
test("SessionManager Pi lists local-first but supports all cwd sessions and exact lookup", async t => {
  const h = piSetup(t), other = resolve(h.root, "other"); mkdirSync(other);
  const local = await h.client.newSession(h.cwd), remote = await h.client.newSession(other);
  await h.client.prompt(local.sessionId, "local").promise;
  await h.client.prompt(remote.sessionId, "remote").promise;
  assert.deepEqual((await h.manager.listSessions("1")).map(s => s.sessionId), [local.sessionId]);
  assert.deepEqual(new Set((await h.manager.listSessions("1", true)).map(s => s.sessionId)), new Set([local.sessionId, remote.sessionId]));
  assert.equal((await h.manager.resolveSession("1", remote.sessionId)).cwd, other);
});
test("SessionManager Pi disables Gemini fallback even with a key; preserves error classification", async t => {
  const h = piSetup(t);
  for (const provider of ["subscription", "gemini_api"] as const)
    await assert.rejects(h.manager.switchProvider(provider), e => e instanceof UiError && e.code === UiErrorCode.ProviderUnavailable);
  await h.manager.prompt("1", "429"); await until(() => !h.manager.snapshot("1").turn);
  assert.equal(h.events.filter(e => e.kind === "rate-limit-detected").length, 0);
  assert.equal(h.manager.canRetryLastFailed("1"), false);
  const end = h.events.find(e => e.kind === "turn-end")!;
  assert.equal(end.kind, "turn-end"); if (end.kind === "turn-end") assert.equal(end.turn.failureKind, "rate_limited");
});


for (const operation of ["new", "resume"] as const) for (const failure of ["save", "replay"] as const) {
  test(`Pi ${operation} adoption rolls back ${failure} failure and releases only its newly opened process`, async t => {
    const h = piSetup(t);
    await h.manager.prompt("2", "hold"); const other = h.manager.snapshot("2"), otherPid = h.launches[0]!.pid;
    if (operation === "resume") {
      await h.manager.ensureSession("1");
      // Pi now restores the model itself; approval mode still requires preference replay.
      await h.manager.setConfig("1", "mode", "plan");
    } else h.store.set("1", { defaultCwd: h.cwd, preferredModel: "provider-b/two", updatedAt: new Date().toISOString() });
    const before = h.manager.snapshot("1"), stored = h.store.get("1");
    const set = h.store.set.bind(h.store), configure = h.client.setConfigOption.bind(h.client);
    let failed = false;
    if (failure === "save") t.mock.method(h.store, "set", (...[key, state]: Parameters<typeof set>) => {
      if (key === "1" && state.activeSessionId && !failed) { failed = true; throw new Error("injected save failure"); }
      return set(key, state);
    });
    else t.mock.method(h.client, "setConfigOption", async (...args: Parameters<typeof configure>) => {
      if (!failed) { failed = true; throw new Error("injected replay failure"); }
      return configure(...args);
    });
    await assert.rejects(operation === "new" ? h.manager.ensureSession("1") :
      h.manager.resumeSession("1", { sessionId: before.state.activeSessionId!, cwd: h.cwd }), /injected/);
    assert.equal(failed, true);
    const after = h.manager.snapshot("1"), failedPid = h.launches.at(-1)!.pid;
    assert.equal(after.loaded, false); assert.deepEqual(after.state, before.state);
    assert.deepEqual(after.options, []); assert.equal(after.version, before.version);
    assert.equal(after.contextUsage, undefined); assert.deepEqual(after.availableCommandList, []);
    assert.deepEqual(h.store.get("1"), stored);
    assert.ok(h.stops.some(stop => stop.pid === failedPid));
    assert.throws(() => process.kill(failedPid!, 0), (error: unknown) => (error as NodeJS.ErrnoException).code === "ESRCH");
    assert.ok(!h.stops.some(stop => stop.pid === otherPid));
    assert.equal(h.manager.snapshot("2").state.activeSessionId, other.state.activeSessionId);
    assert.equal(h.manager.snapshot("2").loaded, true); assert.ok(h.manager.snapshot("2").turn);
    await h.manager.prompt("1", "retry immediately"); await until(() => !h.manager.snapshot("1").turn);
    assert.equal(h.manager.snapshot("1").loaded, true);
    if (operation === "resume") assert.equal(h.manager.snapshot("1").state.activeSessionId, before.state.activeSessionId);
    await h.manager.cancel("2");
  });
}
test("Pi deletion during replay never publishes a tentative binding and waits for handle release", async t => {
  const h = piSetup(t); await h.manager.prompt("2", "hold");
  h.store.set("1", { defaultCwd: h.cwd, preferredModel: "provider-b/two", updatedAt: new Date().toISOString() });
  const before = h.manager.snapshot("1"), configure = h.client.setConfigOption.bind(h.client);
  let entered = false, release!: () => void;
  t.mock.method(h.client, "setConfigOption", async (...args: Parameters<typeof configure>) => {
    if (!entered) { entered = true; await new Promise<void>(done => { release = done; }); }
    return configure(...args);
  });
  const opening = h.manager.ensureSession("1"); await until(() => entered);
  assert.deepEqual(h.manager.snapshot("1").state, before.state);
  assert.deepEqual(h.manager.snapshot("1").options, before.options);
  assert.equal(h.manager.snapshot("1").loaded, false);
  const pid = h.launches.at(-1)!.pid, deleting = h.manager.deleteChat("1");
  release(); await opening; await deleting;
  assert.equal(h.store.get("1"), undefined); assert.equal(h.manager["runtimes"].has("1"), false);
  assert.ok(h.stops.some(stop => stop.pid === pid)); assert.ok(h.manager.snapshot("2").turn);
  await h.manager.prompt("1", "after deletion"); await until(() => !h.manager.snapshot("1").turn);
  assert.equal(h.manager.snapshot("1").loaded, true); await h.manager.cancel("2");
});
test("Pi queued session switch after adoption failure does not inherit the failed binding", async t => {
  const h = piSetup(t);
  h.store.set("1", { defaultCwd: h.cwd, preferredModel: "provider-b/two", updatedAt: new Date().toISOString() });
  const configure = h.client.setConfigOption.bind(h.client);
  let entered = false, release!: () => void;
  t.mock.method(h.client, "setConfigOption", async (...args: Parameters<typeof configure>) => {
    if (!entered) { entered = true; await new Promise<void>(done => { release = done; }); throw new Error("injected"); }
    return configure(...args);
  });
  const opening = assert.rejects(h.manager.ensureSession("1"), /injected/); await until(() => entered);
  const pid = h.launches.at(-1)!.pid, switching = h.manager.newSession("1");
  release(); await opening; await switching;
  assert.ok(h.stops.some(stop => stop.pid === pid)); assert.equal(h.manager.snapshot("1").loaded, true);
  await h.manager.prompt("1", "next"); await until(() => !h.manager.snapshot("1").turn);
});
test("Pi failed adoption never closes a returned ID already owned by a parallel chat", async t => {
  const h = piSetup(t); await h.manager.prompt("2", "hold");
  const other = h.manager.snapshot("2");
  t.mock.method(h.client, "newSession", async () => ({ sessionId: other.state.activeSessionId!, configOptions: other.options }));
  await assert.rejects(h.manager.ensureSession("1"), error => error instanceof UiError && error.code === UiErrorCode.SessionInUse);
  assert.equal(h.stops.length, 0); assert.ok(h.manager.snapshot("2").turn); assert.equal(h.manager.snapshot("1").state.activeSessionId, undefined);
  await h.manager.cancel("2");
});


test("Pi generation change during save closes the acquired handle before queued deletion", async t => {
  const h = piSetup(t), set = h.store.set.bind(h.store);
  let deletion: Promise<void> | undefined, changed = false;
  t.mock.method(h.store, "set", (...[key, state]: Parameters<typeof set>) => {
    set(key, state);
    if (key === "1" && state.activeSessionId && !changed) { changed = true; deletion = h.manager.deleteChat("1"); }
  });
  await h.manager.ensureSession("1"); await deletion;
  assert.equal(changed, true); assert.equal(h.store.get("1"), undefined);
  assert.equal(h.manager["runtimes"].has("1"), false);
  assert.ok(h.stops.some(stop => stop.pid === h.launches[0]!.pid));
  await h.manager.prompt("1", "retry"); await until(() => !h.manager.snapshot("1").turn);
  assert.equal(h.manager.snapshot("1").loaded, true);
});
