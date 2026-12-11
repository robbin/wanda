import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { setup, until, temp } from "./helpers.js";
import { emitUpdate, mockTelegram } from "./telegram-helpers.js";
import { TurnTracker } from "../src/bridge/session/turn-tracker.js";
import { readSkillUsage } from "../src/bridge/skills/usage.js";
import { AcpProxy } from "../src/backend/agy/proxy.js";
import { loadBrainConfig, loadConfig } from "../src/config.js";
import type { BridgeEvent } from "../src/bridge/session/manager.js";

test("live observation never waits on an active usage lock", async t => {
  const h = setup(t, { historyArchiveEnabled: false }); await h.manager.newSession("1");
  const lock = resolve(dirname(h.stateFile), "skill-usage.lock"); writeFileSync(lock, "active writer");
  const wait = t.mock.method(Atomics, "wait", () => { throw new Error("live observation must not wait"); });
  synthetic(h, { skills: ["demo"] });
  assert.equal(wait.mock.callCount(), 0); assert.equal(readFileSync(lock, "utf8"), "active writer");
  assert.ok(h.events.some(e => e.kind === "turn-end"));
  const proxy = new AcpProxy({ defaultCwd: h.cwd, stateFile: h.stateFile, allowedCwdRoots: [h.root], agyBinary: "offline", historyArchiveEnabled: false, autoSeedSkillManager: false, proxySource: "test", mcpEnabled: false });
  const wire = (v: object) => JSON.stringify({ jsonrpc: "2.0", ...v }) + "\n";
  proxy.upstream(wire({ id: 1, method: "session/new", params: { cwd: h.cwd } })); proxy.downstream(wire({ id: 1, result: { sessionId: "s" } }));
  proxy.upstream(wire({ id: 2, method: "session/prompt", params: { sessionId: "s", prompt: "task" } }));
  proxy.downstream(wire({ method: "session/update", params: { sessionId: "s", update: { sessionUpdate: "tool_call", title: resolve(h.cwd, ".agents/skills/demo/SKILL.md") } } }));
  const response = wire({ id: 2, result: { stopReason: "end_turn" } });
  assert.equal(proxy.downstream(response), response); assert.equal(wait.mock.callCount(), 0);
  assert.equal(readFileSync(lock, "utf8"), "active writer");
});

const nudges = (h: ReturnType<typeof setup>) => h.events.filter((e): e is Extract<BridgeEvent, { kind: "skill-nudge" }> => e.kind === "skill-nudge");
const usage = (h: ReturnType<typeof setup>) => readSkillUsage(h.manager.memoryOptions()).store.skills;
function synthetic(h: ReturnType<typeof setup>, options: { done?: number; failed?: number; skills?: string[]; explicit?: string[]; text?: string; origin?: "interactive" | "memory_consolidation"; outcome?: "completed" | "cancelled" | "failed" } = {}) {
  const r = h.manager["runtimes"].get("1")!;
  r.archiveOrigin = options.origin ?? "interactive";
  const turn = r.tracker.register(r.state.activeSessionId!, "synthetic");
  r.tracker.recordSkills(options.skills ?? []); r.tracker.recordSkills(options.explicit ?? [], true);
  turn.completedTools = options.done ?? 0; turn.failedTools = options.failed ?? 0;
  turn.currentSegmentText = options.text ?? "Finished";
  r.tracker.settle("synthetic", options.outcome === "failed", options.outcome === "cancelled");
  return turn;
}

test("turn skill sets are validated, deduplicated, bounded and reset (including steering)", () => {
  const tracker = new TurnTracker(() => {}, () => {});
  tracker.recordSkills(["ignored"]);
  const first = tracker.register("s", 1);
  tracker.recordSkills(["demo", "demo", "../bad", "UPPER"], true);
  tracker.register("s", 2); tracker.recordSkills(["other"]);
  assert.deepEqual([...first.explicitSkills], ["demo"]);
  tracker.recordSkills(Array.from({ length: 100 }, (_, i) => "skill-" + i), true);
  assert.equal(first.usedSkills.size, 64); assert.ok(first.explicitSkills.size <= 64);
  tracker.settle(1); assert.equal(tracker.activeTurn, first); tracker.settle(2);
  const next = tracker.register("s", 3);
  assert.equal(next.usedSkills.size, 0); assert.equal(next.explicitSkills.size, 0);
});

for (const outcome of ["completed", "cancelled", "failed"] as const) test("Telegram observation on " + outcome + " with archiving disabled", async t => {
  const h = setup(t, { historyArchiveEnabled: false, skillNudgeMinTools: 0 });
  await h.manager.prompt("1", "silent-hold", "explicit request", "explicit");
  await emitUpdate(h, { sessionUpdate: "tool_call", toolCallId: "read", rawInput: { path: resolve(h.cwd, ".agents/skills/observed/SKILL.md") }, status: "in_progress" });
  await emitUpdate(h, { sessionUpdate: "tool_call_update", toolCallId: "read", locations: [{ path: resolve(h.cwd, ".agents/skills/observed/references/check.md") }], status: "completed" });
  await emitUpdate(h, { sessionUpdate: "tool_call", toolCallId: "outside", title: resolve(h.other, ".agents/skills/outside/SKILL.md"), status: "completed" });
  const r = h.manager["runtimes"].get("1")!, turn = r.tracker.activeTurn!;
  if (outcome === "failed") r.tracker.abort();
  else if (outcome === "cancelled") await h.manager.cancel("1");
  else for (const id of [...turn.inFlightPrompts]) r.tracker.settle(id);
  assert.equal(usage(h).observed!.uses, 1); assert.equal(usage(h).observed!.explicitUses, 0);
  assert.equal(usage(h).explicit!.explicitUses, 1);
  assert.equal(usage(h).observed!.turnFailures, outcome === "completed" ? 0 : 1);
  assert.deepEqual(usage(h).explicit!.channels, { telegram: 1, acp: 0 });
  assert.equal(usage(h).outside, undefined); assert.equal(existsSync(resolve(h.cwd, "history")), false);
  assert.equal(JSON.parse(readFileSync(h.stateFile, "utf8")).version, 1);
  assert.doesNotMatch(readFileSync(h.stateFile, "utf8"), /usedSkills|explicitSkills|lastSkillNudge/);
});

test("explicit /skills use records usage without tool paths; tool failures and consolidation exclusion", async t => {
  const h = mockTelegram(t, {}, "normal", { skillNudgeMinTools: 0 });
  const path = resolve(h.cwd, ".agents/skills/demo/SKILL.md"); mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "---\nname: demo\ndescription: demo\n---\nVerified steps");
  await h.message("/skills use demo task"); await until(() => !h.manager.snapshot("1").turn);
  assert.equal(usage(h).demo!.explicitUses, 1);
  synthetic(h, { skills: ["demo"], failed: 1 });
  assert.equal(usage(h).demo!.turnFailures, 1);
  synthetic(h, { skills: ["demo"], failed: 2, origin: "memory_consolidation" });
  assert.equal(usage(h).demo!.uses, 2); assert.equal(nudges(h).length, 0);
});

const cases = [
  { label: "explicit friction wins", done: 12, failed: 2, skills: ["implicit", "skill-manager"], explicit: ["explicit"], reason: "skill_friction", selected: "explicit" },
  { label: "implicit friction", done: 1, failed: 1, skills: ["skill-manager", "implicit"], reason: "skill_friction", selected: "implicit" },
  { label: "manager excluded", done: 6, failed: 1, skills: ["skill-manager"], reason: "complex_recovery" },
  { label: "recovery precedes workflow", done: 10, failed: 1, reason: "complex_recovery" },
  { label: "workflow", done: 10, reason: "complex_workflow" },
  { label: "below recovery threshold", done: 5, failed: 1 },
  { label: "below workflow threshold", done: 9 },
  { label: "proposal suppresses", done: 12, text: "[[skill-proposal: " + "a".repeat(64) + "]]" },
  { label: "fenced proposal does not suppress", done: 12, text: "```\n[[skill-proposal: " + "a".repeat(64) + "]]\n```", reason: "complex_workflow" },
  { label: "invalid proposal directive does not suppress", done: 12, text: "[[skill-proposal: abc]]", reason: "complex_workflow" },
  { label: "cancelled suppresses", done: 12, outcome: "cancelled" as const },
  { label: "failed suppresses", done: 12, outcome: "failed" as const },
  { label: "consolidation suppresses", done: 12, origin: "memory_consolidation" as const },
];
for (const c of cases) test("nudge priority/suppression: " + c.label, async t => {
  const h = setup(t, { historyArchiveEnabled: false }); await h.manager.newSession("1"); synthetic(h, c);
  assert.equal(nudges(h).length, c.reason ? 1 : 0);
  if (c.reason) { assert.equal(nudges(h)[0]!.reason, c.reason); assert.equal(nudges(h)[0]!.skillName, c.selected); }
});
for (const min of [0, 3, 50]) test("configured nudge threshold " + min, async t => {
  const h = setup(t, { historyArchiveEnabled: false, skillNudgeMinTools: min }); await h.manager.newSession("1");
  synthetic(h, { done: min || 100, failed: 1 }); assert.equal(nudges(h).length, min ? 1 : 0);
});

test("nudge cooldown, different friction exception, expiry and session/reset lifecycle", async t => {
  const h = setup(t, { historyArchiveEnabled: false }); await h.manager.newSession("1");
  synthetic(h, { failed: 1, explicit: ["demo"] }); synthetic(h, { done: 12 }); synthetic(h, { failed: 1, skills: ["demo"] });
  assert.equal(nudges(h).length, 1);
  synthetic(h, { failed: 1, skills: ["other"] }); assert.equal(nudges(h).length, 2);
  const r = h.manager["runtimes"].get("1")!; r.lastSkillNudgeAt = Date.now() - 30 * 60 * 1000;
  synthetic(h, { done: 12 }); assert.equal(nudges(h).length, 3);
  await h.manager.newSession("1"); synthetic(h, { done: 12 }); assert.equal(nudges(h).length, 4);
  h.manager["clearMetadata"](r); assert.equal(r.lastSkillNudgeAt, undefined); assert.equal(r.lastSkillNudgeSkill, undefined);
  const turn = r.tracker.register(r.state.activeSessionId!, "old"); turn.completedTools = 20;
  r.state.activeSessionId = "changed"; r.tracker.settle("old"); assert.equal(nudges(h).length, 4);
});

test("corrupt observation storage never prevents turn-end or overwrites original state", async t => {
  const h = setup(t); await h.manager.newSession("1");
  const path = resolve(dirname(h.stateFile), "skill-usage.json"); writeFileSync(path, "CORRUPT");
  synthetic(h, { skills: ["demo"] });
  assert.ok(h.events.some(e => e.kind === "turn-end")); assert.equal(readFileSync(path, "utf8"), "CORRUPT");
  assert.equal(h.manager.snapshot("1").turn, undefined);
});

for (const raw of ["", "-1", "1", "2", "51", "6.0", "3e0", " 6", "6 ", "+6"]) test("reject invalid Telegram nudge config " + JSON.stringify(raw), t => {
  const root = temp(t), env = { TELEGRAM_BOT_TOKEN: "fake", TELEGRAM_ALLOWED_USER_IDS: "1", DEFAULT_CWD: resolve(root, "work"), STATE_FILE: resolve(root, "state.json"), ALLOWED_CWD_ROOTS: root, SKILL_NUDGE_MIN_TOOLS: raw };
  assert.throws(() => loadConfig(env, root, { readOnly: true }));
  assert.doesNotThrow(() => loadBrainConfig(env, root, { readOnly: true }));
});
for (const raw of [undefined, "0", "3", "6", "50"]) test("valid nudge config " + raw, t => {
  const root = temp(t), config = loadConfig({ TELEGRAM_BOT_TOKEN: "fake", TELEGRAM_ALLOWED_USER_IDS: "1", DEFAULT_CWD: resolve(root, "work"), STATE_FILE: resolve(root, "state.json"), ALLOWED_CWD_ROOTS: root, SKILL_NUDGE_MIN_TOOLS: raw }, root, { readOnly: true });
  assert.equal(config.skillNudgeMinTools, raw === undefined ? 6 : Number(raw));
});

for (const archive of [true, false]) for (const ending of ["success", "tool-failure", "error", "cancelled", "close"] as const)
  test(`ACP observation ${archive ? "archived" : "unarchived"}: ${ending}`, t => {
    const root = temp(t), cwd = resolve(root, "work"); mkdirSync(cwd);
    const config = loadBrainConfig({ DEFAULT_CWD: cwd, STATE_FILE: resolve(root, "state/state.json"), ALLOWED_CWD_ROOTS: root, HISTORY_ARCHIVE_ENABLED: String(archive) }, root);
    const proxy = new AcpProxy(config), wire = (v: object) => JSON.stringify({ jsonrpc: "2.0", ...v }) + "\r\n";
    proxy.upstream(wire({ id: 1, method: "session/new", params: { cwd } })); proxy.downstream(wire({ id: 1, result: { sessionId: "s" } }));
    proxy.upstream(wire({ id: 2, method: "session/prompt", params: { sessionId: "s", prompt: "task" } }));
    const update = (data: object) => { const frame = wire({ method: "session/update", params: { sessionId: "s", update: data } }); assert.equal(proxy.downstream(frame), frame); };
    update({ sessionUpdate: "tool_call", rawInput: { path: resolve(cwd, ".agents/skills/demo/SKILL.md") } });
    update({ sessionUpdate: "tool_call_update", status: ending === "tool-failure" ? "failed" : "completed", locations: [{ path: resolve(cwd, ".agents/skills/demo/scripts/check.sh") }] });
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "private answer" } });
    if (!archive) assert.equal(proxy["prompts"].get(2)!.text, "");
    if (ending === "close") proxy.upstream(wire({ method: "session/close", params: { sessionId: "s" } }));
    else { const response = wire(ending === "error" ? { id: 2, error: { code: -1, message: "failed" } } : { id: 2, result: { stopReason: ending === "cancelled" ? "cancelled" : "end_turn" } }); assert.equal(proxy.downstream(response), response); proxy.downstream(response); }
    const stored = readSkillUsage({ ...config, allowedRoots: [root] }).store.skills.demo!;
    assert.equal(stored.uses, 1); assert.equal(stored.explicitUses, 0); assert.equal(stored.turnFailures, ending === "success" ? 0 : 1);
    assert.deepEqual(stored.channels, { telegram: 0, acp: 1 }); assert.equal(proxy["prompts"].size, 0);
    assert.equal(existsSync(config.stateFile), false); assert.equal(existsSync(resolve(cwd, "history")), archive);
  });
