import { AGY_CAPABILITIES } from "../src/backend/types.js";
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { resolve } from "node:path";
import { safeLogs } from "../src/commands/service/execute.js";
import { loadConfig } from "../src/config.js";
import { CronScheduler, type CronDelivery } from "../src/bridge/cron/scheduler.js";
import { hash, canonicalReview } from "../src/core/canonical-hash.js";
import { jobHash, schedules, toCronExecutionMode } from "../src/bridge/cron/definition.js";
import { SessionManager, type IsolatedTaskOptions, type IsolatedTaskResult } from "../src/bridge/session/manager.js";
import { StateStore } from "../src/bridge/state-store.js";
import type { AgentBackend } from "../src/backend/types.js";
import type { AcpConfigOption, SessionUpdate, PermissionRequest, ElicitationRequest, PromptResult } from "../src/backend/types.js";
import { setup, temp, until } from "./helpers.js";
import { workspaceFixture } from "./fixture-helpers.js";
import { isValidTimeZone, parseCronExpression as parse, matchesCron, slotKeyAt, nextCronRun } from "../src/bridge/cron/expr.js";

function files(t: TestContext) {
  const { root, cwd, stateFile } = workspaceFixture(t);
  const options = { defaultCwd: cwd, allowedRoots: [root], allowedIds: new Set([1]), stateFile };
  const path = resolve(cwd, "schedules.json");
  const put = (jobs: unknown[], extra = {}) => fs.writeFileSync(path, JSON.stringify({ version: 1, jobs, ...extra }));
  return { root, cwd, stateFile, options, path, put };
}
const basic = { id: "daily", cron: "* * * * *", prompt: "Check" };
test("only auto requires renewed approval; historical non-full modes execute read-only", t => {
  const h = files(t);
  h.put(["full", "auto", "plan", "default", "accept-edits"].map(mode => ({ ...basic, id: mode, mode })));
  for (const agentBackend of ["agy", "pi", "claude", "codex"] as const) {
    const { jobs } = schedules({ ...h.options, agentBackend });
    for (const job of jobs) {
      const previous = hash(canonicalReview({ agentBackend, job }));
      assert.equal(jobHash(job, agentBackend, undefined) === previous, job.mode !== "auto");
      assert.equal(toCronExecutionMode(job.mode), ["full", "auto"].includes(job.mode) ? job.mode : "plan");
    }
  }
});

test("local cron logs preserve diagnostics but redact tokens", () => {
  const events = ["cron_config_invalid", "cron_state_invalid", "cron_run_started", "cron_run_completed", "cron_run_silent", "cron_run_failed", "cron_run_timeout", "cron_run_cancelled", "cron_skipped_busy", "cron_skipped_unapproved"];
  const logs = events.map(event => JSON.stringify({ event, prompt: "PRIVATE", error: "/private/stack", token: "PRIVATE" })).join("\n");
  assert.deepEqual(safeLogs(logs, 50).split("\n").map(line => JSON.parse(line)), events.map(event => ({ event, prompt: "PRIVATE", error: "/private/stack", token: "[redacted]" })));
});
test("cron environment defaults, strict bounds and read-only loading", t => {
  const root = temp(t), env = { TELEGRAM_BOT_TOKEN: "offline", TELEGRAM_ALLOWED_USER_IDS: "1" };
  const c = loadConfig(env, root, { readOnly: true });
  const custom = loadConfig({ ...env, CRON_MODEL: "hydrogen", CRON_EFFORT: "low" }, root, { readOnly: true });
  assert.equal(custom.cronModel, "hydrogen"); assert.equal(custom.cronEffort, "low");
  assert.equal(c.cronEnabled, true); assert.equal(c.cronMaxConcurrency, 1); assert.equal(fs.existsSync(c.defaultCwd), false);
  assert.equal(loadConfig({ ...env, CRON_ENABLED: "false", CRON_MAX_CONCURRENCY: "3" }, root, { readOnly: true }).cronMaxConcurrency, 3);
  for (const n of ["0", "4", "1.5", "01", "-1", "true"]) assert.throws(() => loadConfig({ ...env, CRON_MAX_CONCURRENCY: n }, root, { readOnly: true }));
  assert.throws(() => loadConfig({ ...env, CRON_ENABLED: "yes" }, root, { readOnly: true }));
});
function scheduling(t: TestContext, concurrency = 1, enabled = true, deliver?: CronDelivery) {
  const h = files(t); let now = new Date("2026-01-01T00:00:00Z");
  const starts: IsolatedTaskOptions[] = [], finishes: Array<() => void> = [], deliveries: IsolatedTaskResult[] = [];
  const config = { ...h.options, allowedCwdRoots: h.options.allowedRoots, cronEnabled: enabled, cronMaxConcurrency: concurrency };
  const manager = { runIsolatedTask: async (o: IsolatedTaskOptions): Promise<IsolatedTaskResult> => {
    starts.push(o); await new Promise<void>(done => { finishes.push(done); if (o.signal?.aborted) done(); else o.signal?.addEventListener("abort", () => done(), { once: true }); });
    return { status: o.signal?.aborted ? "cancelled" : "ok", text: "done", cwd: o.cwd, durationMs: 1 };
  } };
  const scheduler = new CronScheduler(config, manager, deliver ?? (async (_j, result) => { deliveries.push(result); return result.status; }), { now: () => now });
  t.after(() => scheduler.stop());
  const approveAll = () => { for (const job of scheduler.listJobs().jobs) assert.ok(scheduler.setEnabled(job.id, true)); };
  return { ...h, config, manager, starts, finishes, deliveries, scheduler, approveAll, setTime: (value: string | number) => { now = new Date(value); } };
}
// Drive the actual callback with a separate wall clock (including sleep and DST jumps).
function wakeups(t: TestContext) {
  const timers = t.mock.method(globalThis, "setTimeout"), cleared = t.mock.method(globalThis, "clearTimeout");
  return (delay?: number) => {
    const live = timers.mock.calls.filter(c => !cleared.mock.calls.some(d => d.arguments[0] === c.result));
    assert.equal(live.length, delay === undefined ? 0 : 1);
    if (delay !== undefined) {
      assert.equal(live[0]!.arguments[1], delay);
      assert.equal(live[0]!.result!.hasRef(), false);
    }
    return () => live[0]!.arguments[0]();
  };
}
const settle = () => new Promise<void>(resolve => setImmediate(resolve));

test("disabled cron starts no timer; unchanged empty and unapproved tables only stat both files", async t => {
  const disabled = scheduling(t, 1, false), h = scheduling(t);
  h.put([]); h.scheduler.setModel({ model: "test" });
  const wake = wakeups(t), opens = t.mock.method(fs, "openSync"), stats = t.mock.method(fs, "lstatSync");
  disabled.scheduler.start(); wake();
  h.scheduler.start(); h.scheduler.start();
  assert.equal(opens.mock.callCount(), 2);
  stats.mock.resetCalls();
  wake(300_000)(); wake(300_000)();
  assert.equal(opens.mock.callCount(), 2);
  assert.deepEqual(stats.mock.calls.map(c => c.arguments[0]), [h.path, resolve(h.root, "state/cron-state.json"), h.path, resolve(h.root, "state/cron-state.json")]);
  h.put([basic]); wake(300_000)();
  const reads = opens.mock.callCount();
  wake(300_000)(); assert.equal(opens.mock.callCount(), reads);
  await h.scheduler.stop(); wake();
});

test("on/off/run/cancel replace a single deadline; completion re-arms an exact at wake", async t => {
  const h = scheduling(t), wake = wakeups(t);
  h.put([{ id: "once", at: "2026-01-01T00:00:25Z", prompt: "one" }]);
  h.scheduler.start(); wake(300_000);
  assert.ok(h.scheduler.setEnabled("once", true)); wake(25_000);
  assert.ok(h.scheduler.setEnabled("once", false)); wake(300_000);
  assert.ok(h.scheduler.setEnabled("once", true)); wake(25_000);
  assert.equal(h.scheduler.triggerJob("once"), "started"); await settle(); wake(60_000);
  h.setTime("2026-01-01T00:00:03Z");
  assert.ok(h.scheduler.cancelJob("once")); await settle();
  const fire = wake(22_000);
  h.setTime("2026-01-01T00:00:25Z"); fire(); await settle();
  assert.deepEqual(h.starts.map(s => s.source), ["manual", "scheduled"]);
  h.finishes.pop()!(); await settle(); wake(60_000);
  await h.scheduler.stop(); wake();
});

test("cancelling queued scheduled work does not requeue it on a concurrent completion", async t => {
  const h = scheduling(t); h.put([basic, { ...basic, id: "second" }]); h.approveAll();
  h.scheduler.start(); await settle();
  assert.ok(h.scheduler.cancelJob("second")); assert.equal(h.scheduler.cancelJob("second"), false);
  h.finishes.shift()!(); await settle();
  assert.equal(h.starts.length, 1);
});

const blocker = { id: "blocker", at: "2027-01-01T00:00:00Z", prompt: "hold" };
const dueOnce = { id: "once", at: "2026-01-01T00:00:00Z", prompt: "once" };

test("cancelled queued at stays consumed through the grace window and restart", async t => {
  const h = scheduling(t); h.put([blocker, dueOnce]); h.approveAll();
  h.scheduler.triggerJob("blocker"); h.scheduler.start(); await settle();
  assert.ok(h.scheduler.listJobs().jobs[1]!.queued);
  assert.ok(h.scheduler.cancelJob("once"));
  h.setTime("2026-01-01T00:01:00Z"); h.scheduler.tick();
  assert.equal(h.scheduler.listJobs().jobs[1]!.queued, false);
  h.finishes.shift()!(); await settle();
  assert.deepEqual(h.starts.map(o => o.id), ["blocker"]);
  await h.scheduler.stop();
  const again = new CronScheduler(h.config, h.manager, async (_, r) => r.status,
    { now: () => new Date("2026-01-01T00:04:59Z") });
  t.after(() => again.stop());
  again.start(); await settle();
  const job = again.listJobs().jobs[1]!;
  assert.equal(job.atCompletedValue, dueOnce.at);
  assert.equal(job.lastRunAt, "2026-01-01T00:00:00.000Z");
  assert.equal(job.lastStatus, "cancelled");
  assert.equal(job.completed, true);
  assert.deepEqual(h.starts.map(o => o.id), ["blocker"]);
});

test("cancelled queued interval waits a full interval from cancellation", async t => {
  const h = scheduling(t); h.put([blocker, { id: "repeat", everyMinutes: 3, prompt: "repeat" }]); h.approveAll();
  h.scheduler.triggerJob("blocker"); h.scheduler.start(); await settle();
  h.setTime("2026-01-01T00:03:00Z"); h.scheduler.tick();
  assert.ok(h.scheduler.listJobs().jobs[1]!.queued);
  h.setTime("2026-01-01T00:03:45Z"); assert.ok(h.scheduler.cancelJob("repeat"));
  h.finishes.shift()!(); await settle();
  for (const time of ["00:04:00", "00:06:44"]) {
    h.setTime("2026-01-01T" + time + "Z"); h.scheduler.tick(); await settle();
    assert.equal(h.starts.length, 1);
  }
  assert.equal(h.scheduler.listJobs().jobs[1]!.nextRunAt, "2026-01-01T00:06:45.000Z");
  h.setTime("2026-01-01T00:06:45Z"); h.scheduler.tick(); await settle();
  assert.equal(h.starts[1]!.id, "repeat"); assert.equal(h.starts[1]!.source, "scheduled");
});

test("queued cron cancellation consumes only its original wall slot even with explicit ticks", async t => {
  const h = scheduling(t); h.put([blocker, { ...basic, timezone: "UTC" }]); h.approveAll();
  h.scheduler.triggerJob("blocker"); h.scheduler.tick(); await settle();
  assert.ok(h.scheduler.cancelJob("daily"));
  assert.equal(h.scheduler.listJobs().jobs[1]!.lastTriggeredSlot, "2026-01-01T00:00");
  h.finishes.shift()!(); await settle();
  h.setTime("2026-01-01T00:00:59Z"); h.scheduler.tick(); await settle();
  assert.equal(h.starts.length, 1);
  h.setTime("2026-01-01T00:01:00Z"); h.scheduler.tick(); await settle();
  assert.equal(h.starts[1]!.id, "daily");
});

test("scheduled cancellation between pump and execute consumes the trigger without starting", async t => {
  const h = scheduling(t); h.put([dueOnce]); h.approveAll();
  h.scheduler.start();
  assert.ok(h.scheduler.cancelJob("once")); await settle();
  h.setTime("2026-01-01T00:01:00Z"); h.scheduler.tick(); await settle();
  assert.equal(h.starts.length, 0);
  assert.equal(h.scheduler.listJobs().jobs[0]!.lastStatus, "cancelled");
});

test("cancelling a running scheduled interval preserves its already claimed start", async t => {
  const h = scheduling(t); h.put([{ id: "repeat", everyMinutes: 2, prompt: "repeat" }]); h.approveAll();
  h.setTime("2026-01-01T00:02:00Z"); h.scheduler.start(); await settle();
  h.setTime("2026-01-01T00:03:15Z"); assert.ok(h.scheduler.cancelJob("repeat")); await settle();
  const job = h.scheduler.listJobs().jobs[0]!;
  assert.equal(job.lastStatus, "cancelled"); assert.equal(job.lastRunAt, "2026-01-01T00:02:00.000Z");
  h.setTime("2026-01-01T00:04:00Z"); h.scheduler.tick(); await settle();
  assert.equal(h.starts.length, 2);
});

for (const queued of [false, true]) test("manual cancellation leaves the automatic interval intact: queued=" + queued, async t => {
  const h = scheduling(t); h.put([blocker, { id: "repeat", everyMinutes: 3, prompt: "repeat" }]); h.approveAll();
  h.setTime("2026-01-01T00:03:00Z"); h.scheduler.start(); await settle();
  h.finishes.shift()!(); await settle();
  h.setTime("2026-01-01T00:04:30Z");
  if (queued) h.scheduler.triggerJob("blocker");
  h.scheduler.triggerJob("repeat"); await settle();
  assert.equal(h.scheduler.listJobs().jobs[1]!.queued, queued);
  assert.ok(h.scheduler.cancelJob("repeat"));
  if (queued) h.finishes.shift()!();
  await settle();
  assert.equal(h.scheduler.listJobs().jobs[1]!.lastRunAt, "2026-01-01T00:03:00.000Z");
  h.setTime("2026-01-01T00:06:00Z"); h.scheduler.tick(); await settle();
  assert.deepEqual(h.starts.filter(o => o.source === "scheduled").map(o => o.id), ["repeat", "repeat"]);
});

test("failed queued cancellation persistence is reported and retried before dispatch", async t => {
  const h = scheduling(t); h.put([blocker, dueOnce]); h.approveAll();
  h.scheduler.triggerJob("blocker"); h.scheduler.start(); await settle();
  const write = t.mock.method(h.scheduler["state"], "update", () => { throw new Error("write failed"); });
  assert.throws(() => h.scheduler.cancelJob("once"), /write failed/);
  h.setTime("2026-01-01T00:01:00Z"); h.scheduler.tick();
  assert.equal(h.scheduler.listJobs().jobs[1]!.queued, false);
  write.mock.restore(); h.finishes.shift()!(); await settle();
  h.scheduler.tick(); await settle();
  assert.deepEqual(h.starts.map(o => o.id), ["blocker"]);
  assert.equal(h.scheduler.listJobs().jobs[1]!.lastStatus, "cancelled");
});

test("cancelling a stale queue entry cannot consume a newly approved job with the same id", async t => {
  const h = scheduling(t); h.put([blocker, dueOnce]); h.approveAll();
  h.scheduler.triggerJob("blocker"); h.scheduler.start(); await settle();
  h.put([blocker, { ...dueOnce, prompt: "replacement" }]);
  assert.ok(h.scheduler.setEnabled("once", true));
  assert.ok(h.scheduler.cancelJob("once"));
  h.finishes.shift()!(); await settle();
  assert.equal(h.starts[1]!.prompt, "replacement");
  assert.equal(h.starts[1]!.source, "scheduled");
});

test("interval wake uses the actual start, skips missed periods and recalculates after sleep", async t => {
  const h = scheduling(t); h.put([{ id: "interval", everyMinutes: 1, prompt: "check" }]); h.approveAll();
  const wake = wakeups(t);
  h.setTime("2026-01-01T00:00:17Z"); h.scheduler.start();
  const fire = wake(43_000);
  h.setTime("2026-01-01T09:10:35Z"); fire(); await settle();
  assert.equal(h.starts.length, 1);
  h.setTime("2026-01-01T09:10:42Z"); h.finishes.shift()!(); await settle(); wake(53_000);
});

test("far cron caches its next slot, defers preflight and rejects a replaced script at the deadline", async t => {
  const h = scheduling(t), script = resolve(h.cwd, "check.mjs");
  fs.writeFileSync(script, "");
  h.put([{ ...basic, cron: "5 0 * * *", timezone: "UTC", preflight: { command: "./check.mjs" } }]); h.approveAll();
  const wake = wakeups(t), validate = t.mock.method(h.scheduler, "preflightTarget");
  const parts = t.mock.method(Intl.DateTimeFormat.prototype, "formatToParts");
  h.scheduler.start(); const searches = parts.mock.callCount();
  assert.ok(searches > 0);
  for (let i = 1; i <= 4; i++) {
    h.setTime(Date.UTC(2026, 0, 1, 0, i)); wake(60_000)();
  }
  assert.equal(parts.mock.callCount(), searches); assert.equal(validate.mock.callCount(), 0);
  fs.renameSync(script, script + ".old"); fs.symlinkSync(script + ".old", script);
  h.setTime("2026-01-01T00:05Z"); wake(60_000)(); await settle();
  assert.equal(validate.mock.callCount(), 1); assert.equal(h.starts.length, 0);
  assert.equal(h.scheduler.listJobs().jobs[0]!.lastRunAt, undefined);
});

test("scheduled wakes invalidate changed, unreadable, corrupt or deleted files without reusing consent", async t => {
  const h = scheduling(t), state = resolve(h.root, "state/cron-state.json");
  const job = { ...basic, cron: "1 0 * * *", timezone: "UTC" };
  h.put([job]); h.approveAll(); const wake = wakeups(t); h.scheduler.start();
  fs.chmodSync(h.path, 0); wake(60_000)(); assert.equal(h.scheduler["plan"], undefined);
  fs.chmodSync(h.path, 0o600); fs.writeFileSync(h.path, "{"); wake(60_000)();
  h.setTime("2026-01-01T00:01Z"); h.put([{ ...job, prompt: "changed" }]); wake(60_000)();
  h.put([job]); fs.writeFileSync(state, "{"); wake(60_000)(); assert.equal(fs.readFileSync(state, "utf8"), "{");
  fs.unlinkSync(state); wake(60_000)(); await settle(); wake(300_000);
  assert.equal(h.starts.length, 0);
  h.setTime("2026-01-01T00:00Z"); h.approveAll();
  fs.unlinkSync(h.path); wake(60_000)();
  h.put([job]); h.setTime("2026-01-01T00:01Z"); wake(300_000)(); await settle();
  assert.equal(h.starts.length, 0); assert.equal(h.scheduler.listJobs().jobs[0]!.approved, false);
});

test("an idle polling hint is never the write baseline for state changes", t => {
  const h = scheduling(t), path = resolve(h.root, "state/cron-state.json");
  h.put([basic]); h.scheduler.setModel({ model: "first" }); h.scheduler.start();
  const external = { version: 1, jobs: {}, modelOverride: { model: "external" } };
  fs.writeFileSync(path, JSON.stringify(external));
  assert.ok(h.scheduler.setEnabled("daily", false));
  assert.equal(h.scheduler.model().model, "external");
  const replacement = JSON.stringify({ ...external, modelOverride: { model: "manual" } });
  assert.throws(() => h.scheduler["state"].update(state => {
    state.modelOverride = { model: "stale" };
    fs.writeFileSync(path, replacement);
  }));
  assert.equal(fs.readFileSync(path, "utf8"), replacement);
});

test("rate limiting reorders the wake before delivery finishes; manual success clears backoff", async t => {
  const delivery = Promise.withResolvers<"ok">();
  const h = scheduling(t, 2, true, () => delivery.promise);
  h.put([basic, { id: "once", prompt: "test", at: "2026-01-01T00:00:20Z" }]); h.approveAll();
  t.mock.method(h.manager, "runIsolatedTask", async (o: IsolatedTaskOptions): Promise<IsolatedTaskResult> =>
    ({ status: o.source === "manual" ? "ok" : "error", errorKind: o.source === "manual" ? undefined : "rate_limited",
      text: "", cwd: o.cwd, durationMs: 1 }));
  const wake = wakeups(t); h.scheduler.start(); wake(20_000);
  await settle(); wake(60_000);
  assert.equal(h.scheduler.triggerJob("once"), "started"); await settle();
  delivery.resolve("ok"); await settle(); wake(20_000);
});

test("a failed scheduled state write backs off instead of spinning on a still-due slot", async t => {
  const h = scheduling(t); h.put([basic]); h.approveAll(); const wake = wakeups(t);
  const patch = t.mock.method(h.scheduler["state"], "patch", () => { throw new Error("write failed"); });
  h.scheduler.start(); await settle(); wake(60_000);
  assert.equal(patch.mock.callCount(), 1); assert.equal(h.starts.length, 0);
});

test("a wake matches only the current minute and deduplicates repeated DST slots after clock changes", async t => {
  const h = scheduling(t); h.put([{ ...basic, cron: "30 1 * * *", timezone: "America/New_York" }]); h.approveAll();
  const wake = wakeups(t);
  h.setTime("2025-11-02T05:29:47Z"); h.scheduler.start();
  h.setTime("2025-11-02T05:31Z"); wake(13_000)(); await settle(); assert.equal(h.starts.length, 0);
  h.setTime("2025-11-02T05:30:15Z"); wake(60_000)(); await settle(); assert.equal(h.starts.length, 1);
  h.finishes.shift()!(); await settle();
  h.setTime("2025-11-02T06:30Z"); wake(60_000)(); await settle(); assert.equal(h.starts.length, 1);
});

test("same-minute persisted dedupe, current-minute only after sleep, restart", async t => {
  const h = scheduling(t); h.put([basic]); h.approveAll(); h.scheduler.tick(); h.scheduler.tick(); await until(() => h.starts.length === 1);
  h.finishes.shift()!(); await until(() => !h.scheduler.listJobs().jobs[0]!.running);
  h.scheduler.tick(); assert.equal(h.starts.length, 1); await h.scheduler.stop();
  const again = new CronScheduler(h.config, h.manager, async (_j, r) => r.status, { now: () => new Date("2026-01-01T00:00:45Z") });
  again.tick(); await new Promise(r => setImmediate(r)); assert.equal(h.starts.length, 1); await again.stop();
  const later = new CronScheduler(h.config, h.manager, async (_j, r) => r.status, { now: () => new Date("2026-01-01T08:00:00Z") });
  later.tick(); await until(() => h.starts.length === 2); later.tick(); assert.equal(h.starts.length, 2); await later.stop();
});
test("everyMinutes skips missed intervals, cron does not replay unmatched past minutes", async t => {
  const h = scheduling(t); h.put([{ id: "interval", everyMinutes: 2, prompt: "Check" }, { ...basic, cron: "5 0 * * *" }]);
  h.approveAll(); h.scheduler.tick(); assert.equal(h.starts.length, 0); h.setTime("2026-01-01T00:01Z"); h.scheduler.tick(); assert.equal(h.starts.length, 0);
  h.setTime("2026-01-01T08:00Z"); h.scheduler.tick(); await until(() => h.starts.length === 1);
  h.finishes.shift()!(); await until(() => h.deliveries.length === 1); h.scheduler.tick(); assert.equal(h.starts.length, 1);
});
test("at grace, expired/completed views and manual override while disabled", async t => {
  const h = scheduling(t); h.put([{ id: "once", at: "2025-12-31T23:55:00Z", prompt: "once" }, { id: "old", at: "2025-12-31T23:54:59Z", prompt: "old" }]);
  h.approveAll(); h.scheduler.tick(); await until(() => h.starts.length === 1);
  assert.equal(h.scheduler.listJobs().jobs[0]!.completed, true); assert.equal(h.scheduler.listJobs().jobs[1]!.expired, true);
  h.finishes.shift()!(); await until(() => h.deliveries.length === 1); h.scheduler.tick(); assert.equal(h.starts.length, 1);
  assert.equal(h.scheduler.setEnabled("old", false), true); assert.equal(h.scheduler.triggerJob("old"), "started"); await until(() => h.starts.length === 2);
});
test("manual testing does not consume a future at trigger or its persisted completion", async t => {
  const h = scheduling(t); h.put([{ id: "once", at: "2026-01-01T01:00:00Z", prompt: "once" }]);
  assert.equal(h.scheduler.triggerJob("once"), "started"); await until(() => h.starts.length === 1);
  assert.equal(h.starts[0]!.source, "manual");
  h.finishes.shift()!(); await until(() => !h.scheduler.listJobs().jobs[0]!.running);
  assert.equal(h.scheduler.listJobs().jobs[0]!.completed, false);
  h.approveAll(); h.setTime("2026-01-01T01:00:00Z"); h.scheduler.tick(); await until(() => h.starts.length === 2);
  assert.equal(h.starts[1]!.source, "scheduled"); assert.equal(h.scheduler.listJobs().jobs[0]!.completed, true);
  h.finishes.shift()!(); await until(() => !h.scheduler.listJobs().jobs[0]!.running);
  h.scheduler.tick(); h.setTime("2026-01-01T01:01:00Z"); h.scheduler.tick();
  await new Promise(resolve => setImmediate(resolve)); assert.equal(h.starts.length, 2);
});
test("FIFO, busy dedupe, concurrency 1–3, cancel queued/active and stop await", async t => {
  for (const max of [1, 2, 3]) {
    const h = scheduling(t, max); h.put(Array.from({ length: 5 }, (_, i) => ({ ...basic, id: "job" + i })));
    h.approveAll(); h.scheduler.tick(); await until(() => h.starts.length === max);
    assert.equal(h.scheduler.listJobs().jobs.filter(j => j.queued).length, 5 - max);
    assert.equal(h.scheduler.triggerJob("job0"), "busy"); assert.equal(h.scheduler.triggerJob("job4"), "busy");
    assert.equal(h.scheduler.cancelJob("job4"), true); assert.equal(h.scheduler.cancelJob("job4"), false);
    h.finishes.shift()!(); await until(() => h.starts.length === max + 1); assert.equal(h.starts.at(-1)!.id, "job" + max);
    await h.scheduler.stop(); assert.ok(h.scheduler.listJobs().jobs.every(j => !j.running && !j.queued));
    assert.equal(h.scheduler.triggerJob("job0"), "stopped");
  }
});
test("global pause permits manual work and cancelled work never delivers", async t => {
  const h = scheduling(t, 1, false); h.put([basic]); h.scheduler.start(); h.scheduler.tick(); assert.equal(h.starts.length, 0);
  assert.equal(h.scheduler.listJobs().enabled, false); assert.equal(h.scheduler.triggerJob("daily", "1:10"), "started"); await until(() => h.starts.length === 1);
  assert.equal(h.scheduler.cancelJob("daily"), true); await h.scheduler.stop(); assert.equal(h.deliveries.length, 0);
});

function isolated(t: TestContext) {
  const h = files(t), updates: Array<(id: string, update: SessionUpdate) => void> = [], permissions: Array<(req: PermissionRequest) => void> = [], questions: Array<(req: ElicitationRequest) => void> = [], disconnects: Array<(reason: string) => void> = [];
  const calls: Array<{ kind: string; value: unknown }> = [];
  let finish!: (value: PromptResult) => void, nextId = 0;
  const configOptions: AcpConfigOption[] = ["mode", "model", "thought_level"].map(id => ({ id, name: id, type: "select", currentValue: "default", options: ["auto", "plan", "test", "high"].map(value => ({ value, name: value })) }));
  const client: AgentBackend = {
    capabilities: AGY_CAPABILITIES,
    ensureConnected: async () => {}, newSession: async () => ({ sessionId: "isolated" + (++nextId), configOptions }),
    resumeSession: async () => { throw new Error("must not resume"); }, listSessions: async () => [],
    closeSession: async id => { calls.push({ kind: "close", value: id }); },
    setConfigOption: async (_id, key, value) => {
      calls.push({ kind: key, value });
      configOptions.find(o => o.id === key)!.currentValue = value;
      return configOptions;
    },
    prompt: (_id, content) => { calls.push({ kind: "prompt", value: content }); return { rpcId: nextId, promise: new Promise(resolve => { finish = resolve; }) }; },
    cancel: async id => { calls.push({ kind: "cancel", value: id }); }, forceReset: async () => { throw new Error("must not reset shared backend"); }, dispose: async () => {},
    respondPermission: async (_id, outcome) => { calls.push({ kind: "permission", value: outcome }); },
    respondElicitation: async (_id, outcome) => { calls.push({ kind: "question", value: outcome }); },
    onSessionUpdate: f => { updates.push(f); return () => {}; }, onPermissionRequest: f => { permissions.push(f); return () => {}; },
    onElicitationRequest: f => { questions.push(f); return () => {}; }, onDisconnect: f => { disconnects.push(f); return () => {}; },
  };
  const store = new StateStore(h.stateFile);
  const manager = new SessionManager(client, store, { defaultCwd: h.cwd, allowedCwdRoots: [h.root], stateFile: h.stateFile, cancelTimeoutMs: 10, quietNoticeMs: 0 });
  // The fake client has no socket/process handle; keep the fixture alive while production timers are unref'ed.
  const keepAlive = setInterval(() => {}, 1000);
  t.after(async () => { try { await manager.dispose(); } finally { clearInterval(keepAlive); } });
  const options: IsolatedTaskOptions = { id: "daily", name: "Daily", cwd: h.cwd, prompt: "check", source: "scheduled", mode: "full", timeoutSeconds: 30 };
  return { ...h, store, manager, client, calls, options, finish: () => finish({ stopReason: "end_turn" }),
    update: (text: string, kind = "agent_message_chunk") => updates.forEach(f => f("isolated" + nextId, { sessionUpdate: kind, content: { type: "text", text } })),
    permission: (kinds: string[]) => permissions.forEach(f => f({ rpcId: 1, sessionId: "isolated" + nextId, toolCall: { rawInput: {} }, options: kinds.map((kind, i) => ({ optionId: "o" + i, kind, name: kind })) })),
    question: () => questions.forEach(f => f({ rpcId: 2, sessionId: "isolated" + nextId, mode: "form", message: "Question", requestedSchema: {} })),
    disconnect: () => disconnects.forEach(f => f("test")),
  };
}
test("full prefers allow_once, falls back allow_always, never guesses; non-full declines; no interactive elicitation", async t => {
  const h = isolated(t);
  for (const mode of ["full", "auto"] as const) {
    const run = h.manager.runIsolatedTask({ ...h.options, mode, cronModel: "test", cronEffort: "high" });
    await until(() => h.manager["isolatedRunner"].isolated.size === 1 && h.calls.filter(c => c.kind === "prompt").length === (mode === "full" ? 1 : 2));
    h.permission(["reject_once", "allow_always", "allow_once"]); h.permission(["allow_always"]); h.permission(["reject_once"]); h.question();
    const outcomes = h.calls.filter(c => c.kind === "permission").slice(-3).map(c => c.value);
    assert.deepEqual(outcomes, mode === "full" ? [{ outcome: "selected", optionId: "o2" }, { outcome: "selected", optionId: "o0" }, { outcome: "cancelled" }] : Array(3).fill({ outcome: "cancelled" }));
    assert.deepEqual(h.calls.findLast(c => c.kind === "question")!.value, { action: "decline" });
    h.update("thought", "agent_thought_chunk"); h.update("Result"); h.finish(); assert.equal((await run).text, "Result");
  }
  assert.equal(h.calls.filter(c => c.kind === "close").length, 2);
  for (const value of ["[Telegram Bridge Session Instructions]", "[Scheduled Task Context]", "unattended", "check"]) assert.ok(String(h.calls.find(c => c.kind === "prompt")!.value).includes(value));
  assert.ok(h.calls.some(c => c.kind === "mode" && c.value === "auto"));
  assert.equal(h.manager["runtimes"].size, 0); assert.equal(h.manager["events"]["earlyMetadata"].size, 0); assert.equal(fs.existsSync(h.stateFile), false);
});
test("isolated results never substitute a reaction for text or hide file requests", async t => {
  const h = isolated(t);
  for (const [index, body] of ["", "answer", "[[send-file:report.txt]]", "[[NO_NOTIFY]]", "[[NO_NOTIFY]]\n[[skill-proposal:12345678]]"].entries()) {
    const run = h.manager.runIsolatedTask({ ...h.options, heartbeat: true });
    await until(() => h.calls.filter(c => c.kind === "prompt").length === index + 1);
    h.update("[[react:👍]]\n" + body); h.finish();
    const result = await run;
    assert.equal(result.status, body === "[[NO_NOTIFY]]" ? "silent" : "ok");
    assert.equal(result.text, body);
  }
});

test("cron strips reactions before delivery even for results outside the isolated runner", async t => {
  const h = scheduling(t);
  h.put([basic]); h.approveAll();
  h.manager.runIsolatedTask = async o => ({ status: "ok", text: "[[react:👍]]", cwd: o.cwd, durationMs: 1 });
  h.scheduler.tick();
  await until(() => h.deliveries.length === 1);
  assert.equal(h.deliveries[0]!.text, "");
  assert.equal(fs.existsSync(resolve(h.cwd, "history")), false);
});

test("heartbeat silence is exact, heartbeat-only, and requires no outbound requests", async t => {
  const h = isolated(t); let count = 0;
  for (const [text, heartbeat, status] of [[" [[no_notify]] \n", true, "silent"], ["[[NO_NOTIFY]]", false, "ok"], ["extra [[NO_NOTIFY]]", true, "ok"], ["[[NO_NOTIFY]]\n[[send-file: report.txt]]", true, "ok"],
    ["[[NO_NOTIFY]]\n[[skill-proposal:12345678]]", true, "ok"]] as const) {
    const run = h.manager.runIsolatedTask({ ...h.options, heartbeat }); await until(() => h.calls.filter(c => c.kind === "prompt").length === count + 1);
    h.update(text); h.finish(); assert.equal((await run).status, status); count++;
  }
});
test("hard deadline and abort do not wait forever for prompt/cancel/close or reset main client", async t => {
  const h = isolated(t);
  h.client.cancel = async () => new Promise(() => {}); h.client.closeSession = async () => new Promise(() => {});
  const result = await h.manager.runIsolatedTask({ ...h.options, timeoutSeconds: 0.02 }); assert.equal(result.status, "timeout"); assert.equal(h.manager["isolatedRunner"].isolated.size, 0);
  const controller = new AbortController(); const run = h.manager.runIsolatedTask({ ...h.options, signal: controller.signal });
  await until(() => h.manager["isolatedRunner"].isolated.size === 1); controller.abort(); assert.equal((await run).status, "cancelled");
  const disconnected = h.manager.runIsolatedTask(h.options); await until(() => h.manager["isolatedRunner"].isolated.size === 1); h.disconnect(); assert.equal((await disconnected).status, "error");
  const disposed = h.manager.runIsolatedTask(h.options); await until(() => h.manager["isolatedRunner"].isolated.size === 1); await h.manager.dispose(); assert.equal((await disposed).status, "cancelled");
});
test("timeout during connection/new-session setup closes late sessions without prompting", async t => {
  const h = isolated(t), rejections: unknown[] = [];
  const onUnhandled = (reason: unknown) => { rejections.push(reason); };
  process.on("unhandledRejection", onUnhandled); t.after(() => process.off("unhandledRejection", onUnhandled));
  let opened!: (session: { sessionId: string; configOptions: AcpConfigOption[] }) => void;
  h.client.newSession = () => new Promise(resolve => { opened = resolve; });
  const result = await h.manager.runIsolatedTask({ ...h.options, timeoutSeconds: 0.02 }); assert.equal(result.status, "timeout");
  opened({ sessionId: "late", configOptions: [] }); await until(() => h.calls.some(c => c.kind === "close" && c.value === "late"));
  assert.equal(h.manager["isolatedRunner"].isolated.size, 0); assert.equal(h.calls.some(c => c.kind === "prompt"), false);
  await new Promise(resolve => setImmediate(resolve)); await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(rejections, []);
  const controller = new AbortController(); controller.abort();
  const cancelled = await h.manager.runIsolatedTask({ ...h.options, signal: controller.signal }); assert.equal(cancelled.status, "cancelled");
  assert.equal(fs.existsSync(h.stateFile), false);
});
for (const reason of ["timeout", "cancelled"] as const) test("late prompt rejection is contained after " + reason, async t => {
  const h = isolated(t), rejections: unknown[] = [], controller = new AbortController();
  const onUnhandled = (error: unknown) => { rejections.push(error); };
  process.on("unhandledRejection", onUnhandled); t.after(() => process.off("unhandledRejection", onUnhandled));
  let rejectPrompt: ((reason: Error) => void) | undefined;
  h.client.prompt = () => ({ rpcId: 1, promise: new Promise((_resolve, reject) => { rejectPrompt = reject; }) });
  const run = h.manager.runIsolatedTask({ ...h.options, timeoutSeconds: reason === "timeout" ? 0.02 : 30, signal: controller.signal });
  await until(() => rejectPrompt); if (reason === "cancelled") controller.abort();
  const outcome = await run; assert.equal(outcome.status, reason);
  rejectPrompt!(new Error("late offline prompt failure"));
  await new Promise(resolve => setImmediate(resolve)); await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(rejections, []); assert.equal(outcome.status, reason);
  assert.equal(h.manager["isolatedRunner"].isolated.size, 0); assert.equal(h.manager["isolatedRunner"].isolatedPending.size, 0);
  assert.ok(h.calls.some(c => c.kind === "cancel")); assert.ok(h.calls.some(c => c.kind === "close"));
});
for (const stage of ["ensureConnected", "newSession"] as const) test("disconnect during isolated " + stage + " returns error", async t => {
  const h = isolated(t);
  let release: (() => void) | undefined;
  if (stage === "ensureConnected") h.client.ensureConnected = () => new Promise(resolve => { release = resolve; });
  else h.client.newSession = () => new Promise(resolve => { release = () => resolve({ sessionId: "late", configOptions: [] }); });
  const run = h.manager.runIsolatedTask(h.options); await until(() => release);
  assert.equal(h.manager["isolatedRunner"].isolated.size, 0); h.disconnect();
  assert.equal((await run).status, "error"); assert.equal(h.manager["isolatedRunner"].isolatedPending.size, 0);
  release!();
  if (stage === "newSession") await until(() => h.calls.some(c => c.kind === "close" && c.value === "late"));
  await new Promise(resolve => setImmediate(resolve)); assert.equal(h.calls.some(c => c.kind === "prompt"), false);
});
test("isolated completion preserves active chat runtime, persisted state and recovery", async t => {
  const h = setup(t, { stallRecoveryEnabled: true, stallTimeoutMs: 60000 }); await h.manager.prompt("1", "silent-hold");
  // prompt() queues the write; take the isolation snapshot after its onSent commit.
  await until(() => !!h.store.get("1")?.lastInteractiveAt);
  const state = fs.readFileSync(h.stateFile), runtime = h.manager["runtimes"].get("1"), recovery = h.client.sessions.turns, events = h.events.length;
  const result = await h.manager.runIsolatedTask({ id: "daily", name: "Daily", cwd: h.cwd, prompt: "check", source: "manual", mode: "full", timeoutSeconds: 30 });
  assert.equal(result.status, "ok"); assert.deepEqual(fs.readFileSync(h.stateFile), state); assert.equal(h.manager["runtimes"].get("1"), runtime);
  assert.equal(h.client.sessions.turns, recovery); assert.equal(h.events.length, events); assert.ok(h.manager.snapshot("1").turn);
  assert.ok(h.sent.some(f => f.method === "session/close" && (f.params as { sessionId: string }).sessionId === result.sessionId));
});

test("guarded same-profile concurrent startup executes a due at task exactly once", async t => {
  const { runGuardedRuntime } = await import("../src/index.js");
  const { RestartGuard } = await import("../src/runtime/restart-guard.js");
  const { EventEmitter } = await import("node:events");
  const h = scheduling(t); h.put([{ id: "once", at: "2026-01-01T00:00:00Z", prompt: "once" }]); h.approveAll();
  let finish!: () => void;
  const first = runGuardedRuntime(async hooks => {
    hooks.shutdown(() => h.scheduler.stop()); h.scheduler.tick();
    await new Promise<void>(r => { finish = r; });
  }, new RestartGuard(h.stateFile), { events: new EventEmitter() as unknown as Pick<NodeJS.Process, "on" | "off"> });
  await until(() => h.starts.length === 1);
  const before = fs.readFileSync(resolve(h.root, "state/cron-state.json"));
  const second = await runGuardedRuntime(async () => {
    assert.fail("duplicate scheduler must never be constructed or started");
  }, new RestartGuard(h.stateFile), { events: new EventEmitter() as unknown as Pick<NodeJS.Process, "on" | "off"> });
  assert.equal(second, 1); assert.deepEqual(fs.readFileSync(resolve(h.root, "state/cron-state.json")), before);
  h.finishes.shift()!(); await until(() => h.deliveries.length === 1);
  finish(); assert.equal(await first, 0); assert.equal(h.starts.length, 1);
  const again = new CronScheduler(h.config, h.manager, async (_j, r) => r.status, { now: () => new Date("2026-01-01T00:00:00Z") });
  again.tick(); await new Promise(r => setImmediate(r)); assert.equal(h.starts.length, 1); await again.stop();
});

test("reject per-job targets and data dependencies; changes invalidate approval and stale buttons", async t => {
  const h = scheduling(t);
  for (const field of ["backend", "model", "provider", "effort", "approvalScope", "backendDefaults", "contextFrom", "mirrorToSession"]) {
    h.put([{ ...basic, [field]: "x" }]); assert.throws(() => schedules(h.options), field);
  }
  h.put([basic]); h.approveAll();
  const before = h.scheduler.listJobs().jobs[0]!.approvedHash;
  h.put([{ ...basic, prompt: "changed" }]); h.scheduler.tick();
  assert.equal(h.scheduler.setEnabled("daily", true, before), false);
  await new Promise(resolve => setImmediate(resolve)); assert.equal(h.starts.length, 0);
  assert.equal(h.scheduler.listJobs().jobs[0]?.approved, false);
  h.put([]); h.scheduler.tick(); h.put([basic]); assert.equal(h.scheduler.listJobs().jobs[0]?.approved, false);
});

test("Cron diagnostics classify local files once per failure without printing schedules or state", t => {
  const h = scheduling(t), events: string[] = [], diagnostics: string[] = [];
  t.mock.method(console, "log", (line: string) => {
    const entry = JSON.parse(line);
    assert.deepEqual(Object.keys(entry).sort(), ["event", "time"]);
    events.push(entry.event);
  });
  t.mock.method(process.stderr, "write", ((line: string) => { diagnostics.push(line); return true; }) as typeof process.stderr.write);
  const tick = () => { h.scheduler.tick(); h.scheduler.tick(); };
  fs.writeFileSync(h.path, "private-error token=DO_NOT_ECHO");
  tick();
  h.put([{ ...basic, id: "private-job", prompt: "PRIVATE_MESSAGE", PRIVATE_KEY_NAME: "hidden" }]);
  tick();
  h.put([{ ...basic, chatId: 987654321 }]);
  tick();
  h.put([{ ...basic, cwd: "/private/not-allowed" }]);
  tick();
  h.put([]); tick();
  fs.mkdirSync(resolve(h.root, "state"), { recursive: true });
  const state = resolve(h.root, "state/cron-state.json");
  fs.writeFileSync(state, "{private-error");
  tick(); h.scheduler.lookupReply("1", 123); h.scheduler.clearChat("1");
  fs.writeFileSync(state, JSON.stringify({ version: 1, jobs: { "PRIVATE_KEY_NAME": { lastStatus: "PRIVATE_MESSAGE" } } }));
  tick();
  assert.deepEqual(events, [...Array(4).fill("cron_config_invalid"), "cron_state_invalid", "cron_state_invalid"]);
  assert.deepEqual(diagnostics, [
    "[wanda] schedules.json: invalid JSON or UTF-8\n",
    "[wanda] schedules.json: invalid schema\n",
    "[wanda] schedules.json: invalid destination\n",
    "[wanda] schedules.json: invalid working directory\n",
    "[wanda] cron-state.json: invalid JSON\n",
    "[wanda] cron-state.json: invalid schema\n",
  ]);
  fs.writeFileSync(state, '{"version":1,"jobs":{}}'); tick();
  fs.writeFileSync(state, "{}"); tick();
  assert.equal(diagnostics.length, 7); // A successful tick re-arms reporting.
  assert.equal(h.starts.length, 0);
});

test("unsafe schedule links and corrupt state never execute or overwrite files", t => {
  const h = scheduling(t); h.put([basic]); h.approveAll();
  const state = resolve(h.root, "state/cron-state.json");
  fs.writeFileSync(state, "{broken"); h.scheduler.tick();
  assert.throws(() => h.scheduler.setEnabled("daily", true)); assert.equal(fs.readFileSync(state, "utf8"), "{broken");
  const linked = resolve(h.cwd, "linked"); fs.renameSync(h.path, linked); fs.symlinkSync(linked, h.path);
  assert.throws(() => schedules(h.options)); fs.unlinkSync(h.path); fs.linkSync(linked, h.path);
  assert.throws(() => schedules(h.options)); assert.equal(h.starts.length, 0);
});

test("Cron without overrides inherits the destination topic's model and effort without opening a foreground session", async t => {
  const h = isolated(t);
  h.store.set("1:8", { defaultCwd: h.cwd, preferredModel: "test", preferredEffort: "high", updatedAt: new Date().toISOString() });
  const run = h.manager.runIsolatedTask({ ...h.options, chatKey: "1:8" });
  await until(() => h.calls.some(c => c.kind === "prompt"));
  assert.deepEqual(h.calls.slice(0, 2), [{ kind: "model", value: "test" }, { kind: "thought_level", value: "high" }]);
  h.finish(); assert.equal((await run).status, "ok");
  assert.equal(h.store.get("1:8")?.activeSessionId, undefined);
});

for (const backend of ["claude", "codex"] as const) for (const mode of [undefined, "full"])
  test("cron consent binds backend: agy -> " + backend + " / " + (mode ?? "implicit"), async t => {
    const h = scheduling(t); h.put([{ ...basic, mode }]); h.approveAll();
    const key = h.scheduler.listJobs().jobs[0]!.approvalKey;
    h.scheduler.setModel({ model: "other" });
    assert.equal(h.scheduler.listJobs().jobs[0]!.approved, true);
    const next = new CronScheduler({ ...h.config, agentBackend: backend }, h.manager, async (_, r) => r.status);
    t.after(() => next.stop());
    assert.equal(next.listJobs().jobs[0]!.approved, false);
    assert.equal(next.setEnabled("daily", true, key), false);
    next.tick(); await new Promise(r => setImmediate(r)); assert.equal(h.starts.length, 0);
    next.triggerJob("daily"); await until(() => h.starts.length === 1);
    assert.equal(h.starts[0]!.approvedFull, false);
    assert.equal(next.setEnabled("daily", true), true);
    assert.equal(next.listJobs().jobs[0]!.approved, true);
  });

test("queued at expires while waiting; manual run remains available", async t => {
  const h = scheduling(t);
  h.put([basic, { id: "once", at: "2026-01-01T00:00:00Z", prompt: "once" }]);
  h.approveAll(); h.scheduler.tick(); await until(() => h.starts.length === 1);
  assert.ok(h.scheduler.listJobs().jobs[1]!.queued);
  h.setTime("2026-01-01T00:05:01Z"); h.finishes.shift()!();
  await until(() => !h.scheduler.listJobs().jobs.some(j => j.queued || j.running));
  assert.equal(h.starts.length, 1);
  assert.equal(h.scheduler.listJobs().jobs[1]!.atCompletedValue, undefined);
  assert.equal(h.scheduler.triggerJob("once"), "started"); await until(() => h.starts.length === 2);
});

test("five fields support lists, ranges and all step forms", () => {
  const e = parse("1,5-9/2,20/15 */6 1-31/2 2,6-8 0,7");
  assert.deepEqual([...e.minute], [1, 5, 7, 9, 20, 35, 50]);
  assert.deepEqual([...e.hour], [0, 6, 12, 18]); assert.deepEqual([...e.month], [2, 6, 7, 8]);
  assert.deepEqual([...e.dow], [0]); assert.equal(parse("* * * * *").minute.size, 60);
});
test("reject malformed, empty, backwards, out-of-bounds and zero-step fields", () => {
  for (const value of ["", "* * * *", "* * * * * *", "60 * * * *", "* 24 * * *", "* * 0 * *", "* * * 13 *", "* * * * 8",
    "*/0 * * * *", "5-2 * * * *", "1,,2 * * * *", "1, * * * *", "-1 * * * *", "1.5 * * * *", "* * * * MON", "1/2/3 * * * *", "1-99/2 * * * *", "*/9007199254740992 * * * *"]) assert.throws(() => parse(value), value);
});
test("Vixie DOM/DOW OR, wildcard AND, Sunday 0/7", () => {
  const monday = new Date("2025-06-02T00:00:00Z"), first = new Date("2025-07-01T00:00:00Z");
  for (const date of [monday, first]) assert.equal(matchesCron(parse("0 0 1 * 1"), date, "UTC"), true);
  assert.equal(matchesCron(parse("0 0 * * 1"), first, "UTC"), false);
  assert.equal(matchesCron(parse("0 0 1 * *"), monday, "UTC"), false);
  for (const day of ["0", "7"]) assert.equal(matchesCron(parse(`0 0 * * ${day}`), new Date("2025-06-01T00:00Z"), "UTC"), true);
});
test("IANA validation, local slots and cross-day Shanghai matching", () => {
  for (const tz of ["UTC", "Asia/Shanghai", "America/New_York"]) assert.equal(isValidTimeZone(tz), true);
  for (const tz of ["", "invalid/timezone", "+08:00"]) assert.equal(isValidTimeZone(tz), false);
  const d = new Date("2025-12-31T16:05:59Z");
  assert.equal(slotKeyAt(d, "Asia/Shanghai"), "2026-01-01T00:05");
  assert.equal(slotKeyAt(d, "UTC"), "2025-12-31T16:05");
  assert.equal(matchesCron(parse("5 0 1 1 *"), d, "Asia/Shanghai"), true);
  assert.match(slotKeyAt(d), /^\d{4}-\d\d-\d\dT\d\d:\d\d$/);
});
test("next is strictly after, handles leap years and impossible calendar dates", () => {
  assert.equal(nextCronRun(parse("* * * * *"), new Date("2025-01-01T00:00:59Z"), "UTC")?.toISOString(), "2025-01-01T00:01:00.000Z");
  assert.equal(nextCronRun(parse("0 0 29 2 *"), new Date("2024-03-01T00:00Z"), "UTC")?.toISOString(), "2028-02-29T00:00:00.000Z");
  assert.equal(nextCronRun(parse("0 0 29 2 *"), new Date("2096-03-01T00:00Z"), "UTC")?.toISOString(), "2104-02-29T00:00:00.000Z");
  assert.equal(nextCronRun(parse("0 0 31 2 *"), new Date("2025-01-01T00:00Z"), "UTC"), undefined);
  assert.equal(nextCronRun(parse("0 0 * * *"), new Date("2025-01-01T15:59Z"), "Asia/Shanghai")?.toISOString(), "2025-01-01T16:00:00.000Z");
});
test("DST skips nonexistent local minutes and distinguishes instants but dedupes repeated wall slots", () => {
  assert.equal(nextCronRun(parse("30 2 * * *"), new Date("2025-03-09T05:00Z"), "America/New_York")?.toISOString(), "2025-03-10T06:30:00.000Z");
  const a = new Date("2025-11-02T05:30Z"), b = new Date("2025-11-02T06:30Z");
  assert.equal(slotKeyAt(a, "America/New_York"), slotKeyAt(b, "America/New_York"));
  assert.equal(nextCronRun(parse("30 1 * * *"), a, "America/New_York")?.getTime(), b.getTime());
});

test("Vixie wildcard flag recognizes every star component in DOM and DOW lists", () => {
  for (const dom of ["*", "*/1", "*/1,1", "1,*/1"]) {
    const expr = parse(`0 9 ${dom} * 1`);
    assert.equal(expr.domWildcard, true);
    assert.equal(matchesCron(expr, new Date("2025-06-02T09:00Z"), "UTC"), true);
    assert.equal(matchesCron(expr, new Date("2025-06-03T09:00Z"), "UTC"), false);
  }
  for (const dow of ["*", "*/1", "*/2", "*/1,1", "1,*/1"]) assert.equal(parse(`0 9 1 * ${dow}`).dowWildcard, true);
});
