import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { UiError, UiErrorCode } from "../src/i18n.js";
import { turnText } from "../src/bridge/turn-tracker.js";
import { ensurePiSessionDirectory } from "../src/backend/pi-sessions.js";
import { piSetup } from "./pi-helpers.js";
import { until } from "./helpers.js";
import { idleClock } from "./hibernation-helpers.js";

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
  assert.equal(h.launches.length, 1); assert.ok(!h.launches[0]!.args.includes("--session"));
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
  await assert.rejects(h.manager.ensureSession("1"), /pi_session_not_found/);
  assert.equal(h.launches.length, 0); assert.equal(h.manager.snapshot("1").state.activeSessionId, "saved");
  ensurePiSessionDirectory(h.stateFile);
  writeFileSync(resolve(h.client.sessionDir, "saved.jsonl"), "{broken}\n");
  await assert.rejects(h.manager.resumeSession("1", { sessionId: "saved", cwd: h.cwd }), /pi_session_not_found/);
  assert.equal(h.launches.length, 0);
});
test("SessionManager Pi busy steer queued/handled counts only acknowledged inputs without a second prompt", async t => {
  const h = piSetup(t);
  await h.manager.prompt("1", "hold"); await until(() => h.manager.snapshot("1").turn?.currentSegmentText === "holding");
  await h.manager.prompt("1", "next"); await h.manager.prompt("1", "handled");
  const turn = h.manager.snapshot("1").turn!;
  assert.equal(turn.steerCount, 2); assert.equal(turn.inFlightPrompts.size, 1);
  await assert.rejects(h.manager.prompt("1", "reject"), e => e instanceof UiError && e.code === UiErrorCode.SteerNotDelivered);
  assert.equal(turn.steerCount, 2);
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
