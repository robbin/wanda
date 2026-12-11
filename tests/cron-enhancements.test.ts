import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs, { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, resolve } from "node:path";
import { CronScheduler, CronStateStore, SchedulesStore, jobDigest, type CronJob, type CronDeliveryContext } from "../src/bridge/cron/scheduler.js";
import { CronOutputStore } from "../src/bridge/cron/outputs.js";
import { CronKvStore } from "../src/bridge/cron/kv.js";
import { protectedStatePaths, isProtectedStatePath } from "../src/bridge/file-safety.js";
import type { IsolatedTaskOptions, IsolatedTaskResult } from "../src/bridge/session/manager.js";
import { temp, until } from "./helpers.js";
import { safeLogs } from "../src/ops/service.js";

const EPOCH = Date.parse("2026-01-01T00:00:00Z");
const basic = { id: "daily", cron: "* * * * *", prompt: "Check" };
function fixture(t: TestContext) {
  const root = temp(t), cwd = resolve(root, "work"), stateFile = resolve(root, "state", "state.json");
  mkdirSync(cwd); mkdirSync(dirname(stateFile));
  let now = EPOCH, response: Partial<IsolatedTaskResult> = { status: "ok", text: "done" }, deliverySuccess = true;
  const starts: IsolatedTaskOptions[] = [], delivered: Array<{ result: IsolatedTaskResult; context: CronDeliveryContext }> = [];
  const config = { defaultCwd: cwd, allowedCwdRoots: [root], stateFile, allowedIds: new Set([1]), cronEnabled: true, cronMaxConcurrency: 1 };
  const put = (jobs: unknown[]) => writeFileSync(resolve(cwd, "schedules.json"), JSON.stringify({ version: 1, jobs }));
  put([basic]);
  const scheduler = new CronScheduler(config, { runIsolatedTask: async o => {
    starts.push(o); return { status: "ok", text: "done", cwd, durationMs: 1, ...response };
  } }, async (_job, result, context) => {
    delivered.push({ result, context });
    context.onOutcome?.({ delivered: deliverySuccess, archived: false, mayDuplicate: false, messageIds: deliverySuccess ? [42] : [] });
    return result.status;
  }, { now: () => new Date(now) });
  t.after(() => scheduler.stop());
  const idle = () => until(() => scheduler.listJobs().jobs.every(j => !j.running && !j.queued));
  const manual = async (id = "daily") => { assert.equal(scheduler.triggerJob(id), "started"); await idle(); };
  const tick = async (minutes = 1) => { now += minutes * 60_000; scheduler.tick(); await idle(); };
  const approve = () => { for (const j of scheduler.listJobs().jobs) assert.equal(scheduler.approveJob(j.id, jobDigest(j)).kind, "ok"); };
  const script = (body: string, name = "preflight.mjs") => { const path = resolve(cwd, name); writeFileSync(path, body); return path; };
  return { root, cwd, stateFile, config, scheduler, starts, delivered, put, idle, manual, tick, approve, script,
    now: () => now, response: (r: Partial<IsolatedTaskResult>) => { response = r; }, deliverySuccess: (value: boolean) => { deliverySuccess = value; } };
}

test("legacy job digest is byte-identical; only configured enhancements append fields", t => {
  const h = fixture(t), job = h.scheduler.listJobs().jobs[0]!;
  const golden: CronJob = { id: "legacy", name: "Legacy", enabled: true, cron: "0 9 * * *", timezone: "UTC", prompt: "Check",
    chatId: 1, cwd: "/workspace", mode: "full", timeoutSeconds: 300, heartbeat: false };
  assert.equal(jobDigest(golden), "2aa89de1093668f07433d7897de9547c565ea2528fe4172144e57d64ad7fef89");
  const fields = ["id", "name", "cron", "everyMinutes", "at", "timezone", "prompt", "chatId", "threadId", "cwd", "mode", "model", "effort", "timeoutSeconds", "heartbeat"] as const;
  const old = createHash("sha256").update(JSON.stringify(Object.fromEntries(fields.map(k => [k, job[k] ?? null])))).digest("hex");
  assert.equal(jobDigest(job), old); assert.equal(jobDigest({ ...job, mirrorToSession: false }), old);
  assert.equal(jobDigest({ ...job, preflight: undefined, contextFrom: undefined }), old);
  const preflight = { command: "check.mjs", timeoutSeconds: 30, noAgent: false };
  const enriched = { ...job, preflight, contextFrom: ["up"], mirrorToSession: true };
  for (const changed of [{ ...job, preflight }, { ...job, contextFrom: ["up"] }, { ...job, mirrorToSession: true }]) assert.notEqual(jobDigest(changed), old);
  for (const changed of [
    { ...enriched, preflight: { ...preflight, command: "other.mjs" } },
    { ...enriched, preflight: { ...preflight, args: ["a"] } },
    { ...enriched, preflight: { ...preflight, timeoutSeconds: 31 } },
    { ...enriched, preflight: { ...preflight, noAgent: true } },
    { ...enriched, contextFrom: ["other"] }, { ...enriched, mirrorToSession: false },
  ]) assert.notEqual(jobDigest(changed), jobDigest(enriched));
  assert.equal(jobDigest(Object.fromEntries(Object.entries(job).reverse()) as CronJob), old);
  const canonical = { command: preflight.command, args: [], timeoutSeconds: preflight.timeoutSeconds, noAgent: preflight.noAgent };
  const expected = createHash("sha256").update(JSON.stringify({
    ...Object.fromEntries(fields.map(k => [k, job[k] ?? null])), preflight: canonical,
  })).digest("hex");
  assert.equal(jobDigest({ ...job, preflight }), expected);
  assert.equal(jobDigest({ ...job, preflight: { ...preflight, args: undefined } }), expected);
  assert.equal(jobDigest({ ...job, preflight: canonical }), expected);
  assert.equal(jobDigest({ ...job, preflight: {
    noAgent: false, timeoutSeconds: 30, args: [], command: "check.mjs",
  } }), expected);
  assert.equal(jobDigest({ ...job, preflight: { ...canonical, args: ["a", "b"] } }), jobDigest({
    ...job, preflight: { noAgent: false, args: ["a", "b"], timeoutSeconds: 30, command: "check.mjs" },
  }));
  assert.notEqual(jobDigest({ ...job, preflight: { ...canonical, args: ["a", "b"] } }),
    jobDigest({ ...job, preflight: { ...canonical, args: ["b", "a"] } }));
});

test("strict enhancement schemas: prompt exception, context references, defaults and limits", t => {
  const h = fixture(t), store = new SchedulesStore({ ...h.config, allowedRoots: [h.root] });
  for (const jobs of [
    [{ ...basic, contextFrom: ["daily"] }], [{ ...basic, contextFrom: ["absent"] }],
    [basic, { ...basic, id: "down", contextFrom: ["daily", "daily"] }],
    [{ ...basic, contextFrom: [] }], [{ ...basic, contextFrom: ["a", "b", "c", "d", "e", "f"] }],
    [{ ...basic, prompt: undefined }], [{ ...basic, prompt: undefined, preflight: { command: "x" } }],
    [{ ...basic, preflight: { command: "x", args: ["\0"] } }],
    [{ ...basic, preflight: { command: "x", timeoutSeconds: 121 } }],
    [{ ...basic, preflight: { command: "x", unexpected: true } }],
  ]) { h.put(jobs); assert.equal(store.read().kind, "invalid"); }
  h.put([{ id: "script", everyMinutes: 1, preflight: { command: "x", noAgent: true } }]);
  const result = store.read(); assert.equal(result.kind, "ok");
  if (result.kind === "ok") { assert.equal(result.config.jobs[0]!.prompt, ""); assert.equal(result.config.jobs[0]!.preflight!.timeoutSeconds, 30); }
  h.put([basic, { ...basic, id: "down", contextFrom: ["daily"] }]); assert.equal(store.read().kind, "ok");
});

test("v1 cron state adds validated incidents/backoff without changing legacy reads", t => {
  const h = fixture(t), store = new CronStateStore(h.stateFile), time = new Date(EPOCH).toISOString();
  assert.equal(store.getQuotaBackoff(), undefined); assert.deepEqual(store.get("daily"), {});
  const incident = { signature: "agent:rate_limited:429", firstSeenAt: time, lastSeenAt: time, count: 1, acked: false };
  assert.equal(store.set("daily", { incident }), true);
  assert.equal(store.ackIncident("daily"), true); assert.equal(store.get("daily").incident!.acked, true);
  const clone = store.get("daily"); clone.incident!.count = 20; assert.equal(store.get("daily").incident!.count, 1);
  assert.equal(store.setQuotaBackoff({ reason: "rate_limited", consecutive: 1, until: time, updatedAt: time }), true);
  assert.deepEqual(new CronStateStore(h.stateFile).getQuotaBackoff(), store.getQuotaBackoff());
  assert.equal(store.clearIncident("daily"), true); assert.equal(store.setQuotaBackoff(undefined), true);
  assert.equal(new CronStateStore(h.stateFile).get("daily").incident, undefined);
  for (const invalid of [{ ...incident, signature: "Private /path" }, { ...incident, count: 0 }, { ...incident, acked: "yes" }, { ...incident, firstSeenAt: "never" }, { ...incident, extra: true }]) {
    const raw = JSON.stringify({ version: 1, jobs: { daily: { incident: invalid } } }); writeFileSync(store.file, raw);
    const bad = new CronStateStore(h.stateFile); assert.equal(bad.isWritable(), false);
    bad.clearIncident("daily"); assert.equal(readFileSync(store.file, "utf8"), raw);
  }
});

test("detailed mutations validate schedules and job existence; boolean wrappers fail closed", t => {
  const h = fixture(t), schedulesFile = resolve(h.cwd, "schedules.json");
  for (const id of ["missing", "MISSING"]) {
    assert.equal(h.scheduler.ackIncidentDetailed(id), "missing");
    assert.equal(h.scheduler.clearJobKvDetailed(id), "missing");
    assert.equal(h.scheduler.ackIncident(id), false);
    assert.equal(h.scheduler.clearJobKv(id), false);
  }
  const corrupt = "invalid schedules"; writeFileSync(schedulesFile, corrupt);
  assert.equal(h.scheduler.ackIncidentDetailed("DAILY"), "invalid");
  assert.equal(h.scheduler.clearJobKvDetailed("DAILY"), "invalid");
  assert.equal(h.scheduler.ackIncident("daily"), false);
  assert.equal(h.scheduler.clearJobKv("daily"), false);
  assert.equal(readFileSync(schedulesFile, "utf8"), corrupt);
});

test("detailed ACK distinguishes no incident and stale signatures, normalizes IDs, and persists success", async t => {
  const h = fixture(t), file = resolve(dirname(h.stateFile), "cron-state.json");
  assert.equal(h.scheduler.ackIncidentDetailed("DAILY"), "no_incident");
  assert.equal(h.scheduler.ackIncidentDetailed("daily", "old"), "no_incident");
  assert.equal(h.scheduler.ackIncident("DAILY"), false);
  h.response({ status: "error", errorKind: "unknown", errorCode: 7 }); await h.manual();
  const before = readFileSync(file, "utf8"), signature = "agent:unknown:7";
  for (const stale of ["agent:unknown:8", "", "AGENT:UNKNOWN:7"]) {
    assert.equal(h.scheduler.ackIncidentDetailed("DAILY", stale), "stale");
    assert.equal(readFileSync(file, "utf8"), before);
    assert.equal(h.scheduler.listJobs().jobs[0]!.incident!.acked, false);
  }
  assert.equal(h.scheduler.ackIncidentDetailed("DAILY", signature), "ok");
  assert.equal(new CronStateStore(h.stateFile).get("daily").incident!.acked, true);
  assert.equal(h.scheduler.ackIncidentDetailed("daily", signature), "ok", "repeated ACK is idempotent");
  h.response({ status: "error", errorKind: "unknown", errorCode: 8 }); await h.manual();
  assert.equal(h.scheduler.ackIncidentDetailed("daily", signature), "stale");
  assert.equal(h.scheduler.ackIncidentDetailed("DAILY"), "ok", "signature remains optional");
  h.response({ status: "error", errorKind: "unknown", errorCode: 9 }); await h.manual();
  assert.equal(h.scheduler.ackIncident("DAILY"), true);
  assert.equal(new CronStateStore(h.stateFile).get("daily").incident!.acked, true);
  assert.equal(Object.hasOwn(JSON.parse(readFileSync(file, "utf8")).jobs, "DAILY"), false);
});

test("detailed KV clear persists normalized IDs, preserves other jobs, and supports the boolean API", t => {
  const h = fixture(t), kv = new CronKvStore(h.stateFile);
  h.put([basic, { ...basic, id: "other" }]);
  assert.equal(h.scheduler.isKvWritable(), true);
  assert.equal(kv.applyPatch("daily", { set: { cursor: 1 } }), true);
  assert.equal(kv.applyPatch("other", { set: { keep: true } }), true);
  assert.equal(h.scheduler.clearJobKvDetailed("DAILY"), "ok");
  assert.deepEqual(new CronKvStore(h.stateFile).get("daily"), {});
  assert.deepEqual(new CronKvStore(h.stateFile).get("other"), { keep: true });
  assert.equal(h.scheduler.clearJobKvDetailed("daily"), "ok", "empty clear is idempotent");
  assert.equal(kv.applyPatch("daily", { set: { cursor: 2 } }), true);
  assert.equal(h.scheduler.clearJobKv("DAILY"), true);
  assert.deepEqual(new CronKvStore(h.stateFile).get("daily"), {});
  assert.equal(h.scheduler.isKvWritable(), true);
});

for (const restart of [false, true]) test(`detailed ACK preserves corrupt state (${restart ? "startup" : "runtime persistence"})`, async t => {
  const h = fixture(t), file = resolve(dirname(h.stateFile), "cron-state.json"), corrupt = "corrupt cron state";
  h.response({ status: "error", errorKind: "unknown" }); await h.manual();
  writeFileSync(file, corrupt);
  const scheduler = restart ? new CronScheduler(h.config, { runIsolatedTask: async () => { throw new Error("unused"); } }, async (_j, r) => r.status) : h.scheduler;
  if (restart) t.after(() => scheduler.stop());
  assert.equal(scheduler.ackIncidentDetailed("DAILY", "agent:unknown"), "state_invalid");
  if (!restart) assert.equal(scheduler.listJobs().jobs[0]!.incident!.acked, false, "failed persistence rolls back ACK");
  assert.equal(scheduler.ackIncidentDetailed("daily"), "state_invalid");
  assert.equal(scheduler.ackIncident("DAILY"), false);
  assert.equal(scheduler.ackIncidentDetailed("missing"), "missing", "existence check precedes writability");
  assert.equal(readFileSync(file, "utf8"), corrupt);
});

for (const restart of [false, true]) test(`detailed KV clear preserves corrupt state (${restart ? "startup" : "runtime"})`, t => {
  const h = fixture(t), file = resolve(dirname(h.stateFile), "cron-kv.json"), corrupt = "corrupt KV state";
  writeFileSync(file, corrupt);
  const scheduler = restart ? new CronScheduler(h.config, { runIsolatedTask: async () => { throw new Error("unused"); } }, async (_j, r) => r.status) : h.scheduler;
  if (restart) t.after(() => scheduler.stop());
  assert.equal(scheduler.clearJobKvDetailed("DAILY"), "state_invalid");
  assert.equal(scheduler.isKvWritable(), false);
  assert.equal(scheduler.clearJobKv("DAILY"), false);
  assert.equal(scheduler.clearJobKvDetailed("missing"), "missing", "existence check precedes writability");
  assert.equal(readFileSync(file, "utf8"), corrupt);
});

test("detailed KV clear reports persistence failure and never overwrites raced corruption", t => {
  const h = fixture(t), kv = new CronKvStore(h.stateFile), corrupt = "raced KV corruption";
  assert.equal(kv.applyPatch("daily", { set: { cursor: 1 } }), true);
  assert.equal(h.scheduler.isKvWritable(), true);
  const fchmod = fs.fchmodSync;
  t.mock.method(fs, "fchmodSync", (fd: number, mode: fs.Mode) => { fchmod(fd, mode); writeFileSync(kv.file, corrupt); });
  syncBuiltinESMExports(); t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  assert.equal(h.scheduler.clearJobKvDetailed("DAILY"), "state_invalid");
  assert.equal(h.scheduler.isKvWritable(), false);
  assert.equal(h.scheduler.clearJobKv("daily"), false);
  assert.equal(readFileSync(kv.file, "utf8"), corrupt);
});

test("all new files and their aliases are protected; runtime cron state corruption is never overwritten", t => {
  const h = fixture(t), paths = protectedStatePaths(h.stateFile);
  for (const file of ["cron-kv.json", "cron-outputs.json", "cron-broadcasts.json"]) for (const suffix of ["", ".tmp.abc", "-wal", "/nested"])
    assert.equal(isProtectedStatePath(resolve(dirname(h.stateFile), file) + suffix, paths), true);
  const store = new CronStateStore(h.stateFile); store.set("daily", { lastStatus: "ok" });
  writeFileSync(store.file, "corrupt private content"); assert.equal(store.setQuotaBackoff(undefined), false);
  assert.equal(readFileSync(store.file, "utf8"), "corrupt private content"); assert.equal(store.isWritable(), false);
});

test("cron state preserves corruption raced between schema validation and the private writer", t => {
  const h = fixture(t), store = new CronStateStore(h.stateFile); store.set("daily", { lastStatus: "ok" });
  const fchmod = fs.fchmodSync;
  t.mock.method(fs, "fchmodSync", (fd: number, mode: fs.Mode) => { fchmod(fd, mode); writeFileSync(store.file, "raced corruption"); });
  syncBuiltinESMExports(); t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  assert.equal(store.setQuotaBackoff(undefined), false); assert.equal(store.isWritable(), false);
  assert.equal(readFileSync(store.file, "utf8"), "raced corruption");
});

test("upstream successful body is injected, file directives removed, failures do not replace it, orphan state pruned", async t => {
  const h = fixture(t); h.put([basic, { ...basic, id: "down", contextFrom: ["daily"] }]);
  h.response({ status: "ok", text: "Useful upstream\n[[send-file: report.txt]]", kvPatches: [{ set: { cursor: 1 } }] });
  await h.manual();
  assert.equal(h.scheduler.listJobs().jobs[0]!.kvKeyCount, 1);
  h.response({ status: "error", text: "private failure", errorKind: "unknown" }); await h.manual();
  h.response({ status: "ok", text: "Downstream" }); await h.manual("down");
  const upstream = h.starts.at(-1)!.upstreamContexts!; assert.equal(upstream.length, 1);
  assert.equal(upstream[0]!.id, "daily"); assert.equal(upstream[0]!.text?.trim(), "Useful upstream");
  assert.doesNotMatch(upstream[0]!.text!, /send-file|private failure/);
  h.put([{ ...basic, id: "down" }]); h.scheduler.listJobs();
  assert.deepEqual(h.scheduler.getJobKv("daily"), {}); assert.equal(new CronOutputStore(h.stateFile).get("daily"), undefined);
});

test("noAgent preflight bypasses ACP, persists KV and outputs, uses normal durable delivery", async t => {
  const h = fixture(t), command = h.script('console.log(JSON.stringify({notify:"Script report",kvPatch:{set:{cursor:2}}}))');
  h.put([{ id: "daily", everyMinutes: 1, mirrorToSession: true, preflight: { command, noAgent: true } }]);
  await h.manual(); assert.equal(h.starts.length, 0); assert.equal(h.delivered.length, 1);
  assert.equal(h.delivered[0]!.result.text, "Script report"); assert.equal(h.delivered[0]!.context.mirrorToSession, true);
  assert.match(h.delivered[0]!.context.runId!, /^[a-f0-9]{16}$/);
  assert.deepEqual(h.scheduler.getJobKv("daily"), { cursor: 2 });
  assert.equal(new CronOutputStore(h.stateFile).get("daily")!.text, "Script report");
  const view = h.scheduler.listJobs().jobs[0]!; assert.equal(view.lastDeliveryStatus, "delivered"); assert.equal(view.pendingDelivery, undefined);
});

test("preflight continue passes temporary KV/context/upstream; commits patches in order only on success", async t => {
  const h = fixture(t), command = h.script('console.log(JSON.stringify({context:"Deterministic reference",kvPatch:{set:{cursor:1}}}))');
  h.put([{ ...basic, preflight: { command } }]);
  h.response({ status: "error", errorKind: "unknown" }); await h.manual();
  assert.deepEqual(h.starts[0]!.kv, { cursor: 1 }); assert.equal(h.starts[0]!.preflightContext, "Deterministic reference");
  assert.deepEqual(h.scheduler.getJobKv("daily"), {});
  h.response({ status: "silent", text: "[[NO_NOTIFY]]", kvPatches: [{ set: { cursor: 2, keep: true } }, { del: ["keep"] }] });
  await h.manual(); assert.deepEqual(h.scheduler.getJobKv("daily"), { cursor: 2 });
  assert.equal(h.scheduler.listJobs().jobs[0]!.incident, undefined);
  assert.equal(h.scheduler.clearJobKv("daily"), true); assert.deepEqual(h.scheduler.getJobKv("daily"), {});
});

test("silent preflight updates cursor and clears incident without ACP", async t => {
  const h = fixture(t), command = h.script('process.exit(3)'); h.put([{ ...basic, preflight: { command } }]);
  await h.manual(); assert.equal(h.scheduler.listJobs().jobs[0]!.incident!.signature, "preflight:exit:3");
  writeFileSync(command, 'console.log(JSON.stringify({skip:true,kvPatch:{set:{cursor:4}}}))'); await h.manual();
  assert.equal(h.starts.length, 0); assert.equal(h.delivered.at(-1)!.result.status, "silent");
  assert.deepEqual(h.scheduler.getJobKv("daily"), { cursor: 4 }); assert.equal(h.scheduler.listJobs().jobs[0]!.incident, undefined);
});

test("incident suppresses repeated scheduled errors, reminds at six hours, ack lasts until recovery or signature change", async t => {
  const h = fixture(t); h.approve(); h.response({ status: "error", text: "arbitrary private text", errorKind: "unknown", errorCode: 7 });
  await h.tick(); assert.equal(h.delivered.length, 1); const first = h.scheduler.listJobs().jobs[0]!.incident!;
  assert.equal(first.signature, "agent:unknown:7"); assert.equal(first.count, 1); assert.equal(h.delivered[0]!.context.incident!.count, 1);
  await h.tick(); assert.equal(h.delivered.length, 1); assert.equal(h.scheduler.listJobs().jobs[0]!.incident!.count, 2);
  assert.equal(h.scheduler.listJobs().jobs[0]!.pendingDelivery, undefined);
  await h.tick(359); assert.equal(h.delivered.length, 2);
  assert.equal(h.scheduler.ackIncident("daily"), true); await h.tick(400); assert.equal(h.delivered.length, 2);
  await h.manual(); assert.equal(h.delivered.length, 3); assert.equal(h.scheduler.listJobs().jobs[0]!.incident!.acked, true);
  h.response({ status: "error", errorKind: "unknown", errorCode: 8 }); await h.tick();
  assert.equal(h.delivered.length, 4); assert.equal(h.scheduler.listJobs().jobs[0]!.incident!.acked, false); assert.equal(h.scheduler.listJobs().jobs[0]!.incident!.count, 1);
  h.response({ status: "ok", text: "recovered" }); await h.tick(); assert.equal(h.scheduler.listJobs().jobs[0]!.incident, undefined);
  h.response({ status: "error", errorKind: "unknown", errorCode: 8 }); await h.tick();
  assert.equal(h.scheduler.listJobs().jobs[0]!.incident!.count, 1); assert.equal(h.delivered.length, 6);
});

for (const [reason, code, durations] of [["rate_limited", 429, [5, 15, 30, 60]], ["overloaded", 503, [2, 5, 15, 30]]] as const)
  test(`${reason} global backoff grows, blocks automatic ACP only, manual bypass and success reset`, async t => {
    const h = fixture(t), command = h.script('console.log("script healthy")');
    h.put([basic, { id: "script", cron: "* * * * *", preflight: { command, noAgent: true } }]); h.approve();
    h.response({ status: "error", errorKind: reason, errorCode: code });
    await h.manual(); assert.equal(h.scheduler.getQuotaBackoff()!.consecutive, 1);
    assert.equal(Date.parse(h.scheduler.getQuotaBackoff()!.until) - h.now(), durations[0] * 60_000);
    const starts = h.starts.length; await h.tick();
    assert.equal(h.starts.length, starts); assert.equal(h.delivered.at(-1)!.result.text, "script healthy");
    assert.equal(h.scheduler.getQuotaBackoff()!.reason, reason, "script success must not lift backend quota");
    for (const [index, duration] of durations.slice(1).entries()) {
      await h.manual(); assert.equal(h.scheduler.getQuotaBackoff()!.consecutive, index + 2);
      assert.equal(Date.parse(h.scheduler.getQuotaBackoff()!.until) - h.now(), duration * 60_000);
    }
    await h.manual(); assert.equal(Date.parse(h.scheduler.getQuotaBackoff()!.until) - h.now(), durations[3] * 60_000);
    h.response({ status: "silent", text: "[[NO_NOTIFY]]" }); await h.manual(); assert.equal(h.scheduler.getQuotaBackoff(), undefined);
    await h.tick(); assert.equal(h.starts.at(-1)!.source, "scheduled");
  });

test("queued noAgent work revalidates its approved cwd before spawning an absolute script", async t => {
  const h = fixture(t), jobCwd = resolve(h.root, "script-work"), moved = jobCwd + "-moved", marker = resolve(h.root, "executed");
  mkdirSync(jobCwd); const command = h.script(`import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'bad');`);
  h.put([basic, { id: "script", everyMinutes: 1, cwd: jobCwd, preflight: { command, noAgent: true } }]);
  let finish: ((r: IsolatedTaskResult) => void) | undefined, calls = 0;
  const results: IsolatedTaskResult[] = [];
  const scheduler = new CronScheduler(h.config, { runIsolatedTask: () => { calls++; return new Promise(resolve => { finish = resolve; }); } },
    async (_j, r) => { results.push(r); return r.status; });
  t.after(() => scheduler.stop()); scheduler.triggerJob("daily"); await until(() => finish);
  assert.equal(scheduler.triggerJob("script"), "started"); assert.equal(scheduler.listJobs().jobs.find(j => j.id === "script")!.queued, true);
  fs.renameSync(jobCwd, moved); fs.symlinkSync(dirname(h.stateFile), jobCwd);
  finish!({ status: "ok", text: "done", cwd: h.cwd, durationMs: 1 }); await until(() => results.length === 2);
  assert.equal(calls, 1); assert.equal(results[1]!.status, "error"); assert.equal(results[1]!.errorKind, "preflight");
  assert.equal(fs.existsSync(marker), false);
});

test("ACK suppresses pending error auto-retries as well as new alerts, but manual resend is allowed", async t => {
  const h = fixture(t); h.approve(); h.deliverySuccess(false); h.response({ status: "error", errorKind: "unknown" });
  await h.manual(); assert.equal(h.delivered.length, 1); assert.equal(h.scheduler.listJobs().jobs[0]!.pendingDelivery!.deliveryStatus, "failed");
  assert.equal(h.scheduler.ackIncident("daily"), true); await h.tick(); assert.equal(h.delivered.length, 1);
  assert.equal(h.scheduler.resendDelivery("daily"), "started"); await h.idle(); assert.equal(h.delivered.length, 2);
  h.deliverySuccess(true); h.response({ status: "ok", text: "recovered" }); await h.manual();
  assert.equal(h.scheduler.listJobs().jobs[0]!.incident, undefined);
});

test("an older concurrent success cannot clear a newer quota failure window", async t => {
  const h = fixture(t); h.put([basic, { ...basic, id: "other" }]);
  const pending = new Map<string, (r: IsolatedTaskResult) => void>(); let calls = 0;
  const scheduler = new CronScheduler({ ...h.config, cronMaxConcurrency: 2 }, { runIsolatedTask: async o => {
    if (++calls > 2) return { status: "ok", text: "new success", cwd: h.cwd, durationMs: 1 };
    return new Promise<IsolatedTaskResult>(resolve => pending.set(o.id, resolve));
  } }, async (_j, r) => r.status, { now: () => new Date(EPOCH) });
  t.after(() => scheduler.stop()); scheduler.triggerJob("daily"); scheduler.triggerJob("other"); await until(() => pending.size === 2);
  pending.get("other")!({ status: "error", errorKind: "rate_limited", errorCode: 429, text: "", cwd: h.cwd, durationMs: 1 });
  await until(() => scheduler.getQuotaBackoff());
  pending.get("daily")!({ status: "ok", text: "old success", cwd: h.cwd, durationMs: 1 });
  await until(() => scheduler.listJobs().jobs.every(j => !j.running)); assert.equal(scheduler.getQuotaBackoff()!.reason, "rate_limited");
  scheduler.triggerJob("daily"); await until(() => scheduler.listJobs().jobs.every(j => !j.running)); assert.equal(scheduler.getQuotaBackoff(), undefined);
});

test("aborted successful Agent result does not commit KV/output or clear its incident", async t => {
  const h = fixture(t); let finish: ((r: IsolatedTaskResult) => void) | undefined;
  const state = new CronStateStore(h.stateFile), time = new Date(EPOCH).toISOString();
  state.set("daily", { incident: { signature: "agent:unknown", firstSeenAt: time, lastSeenAt: time, count: 1, acked: true } });
  const scheduler = new CronScheduler(h.config, { runIsolatedTask: () => new Promise(resolve => { finish = resolve; }) }, async (_j, r) => r.status);
  t.after(() => scheduler.stop()); scheduler.triggerJob("daily"); await until(() => finish);
  scheduler.cancelJob("daily"); finish!({ status: "ok", text: "too late", cwd: h.cwd, durationMs: 1, kvPatches: [{ set: { cursor: 99 } }] });
  await until(() => !scheduler.listJobs().jobs[0]!.running);
  assert.deepEqual(scheduler.getJobKv("daily"), {}); assert.equal(new CronOutputStore(h.stateFile).get("daily"), undefined);
  assert.equal(scheduler.listJobs().jobs[0]!.incident!.acked, true); assert.equal(scheduler.listJobs().jobs[0]!.lastExecStatus, "cancelled");
});

test("quota defers accepted one-shot work instead of consuming it; script/manual work bypass the blocked queue", async t => {
  const h = fixture(t), command = h.script('console.log("script bypass")');
  h.put([basic, { id: "once", at: new Date(EPOCH).toISOString(), prompt: "one-shot" },
    { id: "script", cron: "* * * * *", preflight: { command, noAgent: true } }]);
  h.approve(); h.response({ status: "error", errorKind: "rate_limited", errorCode: 429 }); h.scheduler.tick();
  await until(() => h.delivered.some(d => d.result.text === "script bypass"));
  await until(() => h.scheduler.listJobs().jobs.every(j => !j.running));
  const once = h.scheduler.listJobs().jobs.find(j => j.id === "once")!;
  assert.equal(once.queued, true); assert.equal(once.completed, true); assert.equal(h.starts.length, 1);
  assert.equal(h.starts[0]!.id, "daily");
  // A manual script request still starts while the accepted Agent run is deferred.
  assert.equal(h.scheduler.triggerJob("script"), "started");
  await until(() => h.delivered.filter(d => d.result.text === "script bypass").length === 2);
  h.response({ status: "ok", text: "recovered" }); await h.tick(5);
  assert.equal(h.starts.filter(s => s.id === "once").length, 1);
  assert.equal(h.starts.find(s => s.id === "once")!.source, "scheduled");
  assert.equal(h.scheduler.listJobs().jobs.find(j => j.id === "once")!.queued, false);
});

test("preflight failures never invoke ACP and timeout has content-independent signature", async t => {
  const h = fixture(t), command = h.script('setInterval(()=>{},1000)');
  h.put([{ ...basic, preflight: { command, timeoutSeconds: 1 } }]); await h.manual();
  assert.equal(h.starts.length, 0); assert.equal(h.delivered[0]!.result.status, "timeout");
  assert.equal(h.scheduler.listJobs().jobs[0]!.incident!.signature, "preflight:timeout");
  assert.equal(h.scheduler.getQuotaBackoff(), undefined);
});

test("enhancement log events remain closed and service log display strips arbitrary fields", () => {
  const events = ["cron_kv_state_invalid", "cron_output_state_invalid", "cron_broadcast_state_invalid", "cron_preflight_silent", "cron_preflight_failed",
    "cron_incident_suppressed", "cron_incident_acked", "cron_quota_backoff", "cron_skipped_backoff"];
  const raw = events.map(event => JSON.stringify({ event, path: "/private/secret", stdout: "TOKEN", error: "native error" })).join("\n");
  assert.deepEqual(safeLogs(raw, 20).split("\n").map(line => JSON.parse(line)), events.map(event => ({ event })));
});

test("backoff survives restart and expires; skip logging occurs once per window", async t => {
  const h = fixture(t), logs: string[] = []; t.mock.method(console, "log", (line: string) => logs.push(line));
  h.approve(); h.response({ status: "error", errorKind: "rate_limited", errorCode: 429 }); await h.manual();
  const saved = new CronStateStore(h.stateFile).getQuotaBackoff()!; assert.deepEqual(saved, h.scheduler.getQuotaBackoff());
  await h.tick(); await h.tick(); await h.tick();
  assert.equal(h.starts.length, 1); assert.equal(logs.filter(line => JSON.parse(line).event === "cron_skipped_backoff").length, 1);
  h.response({ status: "ok", text: "recovered" }); await h.tick(2);
  assert.equal(h.starts.length, 2); assert.equal(h.scheduler.getQuotaBackoff(), undefined);
});

test("acknowledged incident survives scheduler restart and resets after a successful silent heartbeat", async t => {
  const h = fixture(t); h.approve(); h.response({ status: "error", errorKind: "unknown", errorCode: 9 });
  await h.tick(); h.scheduler.ackIncident("daily"); await h.scheduler.stop();
  let response: IsolatedTaskResult = { status: "error", errorKind: "unknown", errorCode: 9, text: "different text", cwd: h.cwd, durationMs: 1 };
  let sends = 0, now = h.now() + 60_000;
  const again = new CronScheduler(h.config, { runIsolatedTask: async () => response }, async (_j, r) => { sends++; return r.status; }, { now: () => new Date(now) });
  t.after(() => again.stop()); again.tick(); await until(() => !again.listJobs().jobs[0]!.running);
  assert.equal(sends, 0); assert.equal(again.listJobs().jobs[0]!.incident!.count, 2);
  response = { ...response, status: "silent", text: "[[NO_NOTIFY]]" }; now += 60_000; again.tick(); await until(() => !again.listJobs().jobs[0]!.running);
  assert.equal(again.listJobs().jobs[0]!.incident, undefined);
});

test("cancelled preflight never delivers or commits patches", async t => {
  const h = fixture(t), command = h.script('setInterval(()=>{},1000)');
  h.put([{ ...basic, preflight: { command } }]); assert.equal(h.scheduler.triggerJob("daily"), "started");
  await new Promise(resolve => setTimeout(resolve, 80)); assert.equal(h.scheduler.cancelJob("daily"), true); await h.idle();
  assert.equal(h.starts.length, 0); assert.equal(h.delivered.length, 0); assert.equal(h.scheduler.listJobs().jobs[0]!.lastExecStatus, "cancelled");
});


for (const status of ["ok", "silent"] as const) test(`whole-turn preflight and Agent KV patches roll back on budget failure (${status})`, async t => {
  const h = fixture(t), kv = new CronKvStore(h.stateFile), logs: string[] = [];
  const initial = { cursor: 10, ...Object.fromEntries(Array.from({ length: 62 }, (_, i) => ["k" + i, i])) };
  kv.applyPatch("daily", { set: initial }); const before = readFileSync(kv.file);
  const command = h.script('console.log(JSON.stringify({context:"continue",kvPatch:{set:{cursor:11,added:1}}}))');
  h.put([{ ...basic, preflight: { command } }]);
  h.response({ status, text: status === "ok" ? "done" : "[[NO_NOTIFY]]", kvPatches: [{ set: { overflow: 1 } }] });
  t.mock.method(console, "log", (line: string) => logs.push(line));
  await h.manual();
  assert.equal(h.starts.length, 1); assert.equal(h.starts[0]!.kv!.cursor, 11);
  assert.deepEqual(readFileSync(kv.file), before); assert.deepEqual(h.scheduler.getJobKv("daily"), initial);
  const state = new CronStateStore(h.stateFile).get("daily");
  assert.equal(state.lastKvError, "budget"); assert.equal(state.lastKvErrorAt, new Date(h.now()).toISOString());
  assert.equal(state.lastExecStatus, status); assert.equal(h.delivered[0]!.context.kvError, "budget");
  assert.equal(logs.filter(line => JSON.parse(line).event === "cron_kv_commit_failed").length, 1);
  assert.match(safeLogs(logs.join("\n"), 100), /cron_kv_commit_failed/);
  assert.equal(h.scheduler.listJobs().jobs[0]!.lastKvError, "budget");
  h.response({ status, kvPatches: [{ del: ["k0"] }] }); await h.manual();
  assert.equal(h.scheduler.getJobKv("daily").cursor, 11);
  assert.equal(h.scheduler.listJobs().jobs[0]!.lastKvError, undefined);
  assert.equal(new CronStateStore(h.stateFile).get("daily").lastKvErrorAt, undefined);
  h.response({ status, kvPatches: [{ set: { extra1: 1, extra2: 2 } }] }); await h.manual();
  assert.equal(h.scheduler.listJobs().jobs[0]!.lastKvError, "budget");
  assert.equal(h.scheduler.clearJobKvDetailed("daily"), "ok");
  assert.equal(new CronStateStore(h.stateFile).get("daily").lastKvError, undefined);
});
test("KV disk failure retains the cursor and is visible without replaying an accepted at task", async t => {
  const h = fixture(t), kv = new CronKvStore(h.stateFile); kv.applyPatch("daily", { set: { cursor: 10 } });
  const before = readFileSync(kv.file), rename = fs.renameSync;
  h.put([{ id: "daily", at: new Date(h.now()).toISOString(), prompt: "one external effect" }]); h.approve();
  h.response({ kvPatches: [{ set: { cursor: 11 } }, { set: { added: 1 } }] });
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (String(to) === kv.file) throw new Error("injected disk failure"); return rename(from, to);
  });
  syncBuiltinESMExports(); t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  h.scheduler.tick(); await h.idle();
  assert.deepEqual(readFileSync(kv.file), before); assert.deepEqual(h.scheduler.getJobKv("daily"), { cursor: 10 });
  assert.equal(h.scheduler.listJobs().jobs[0]!.lastKvError, "state_invalid");
  assert.equal(h.delivered[0]!.context.kvError, "state_invalid");
  h.scheduler.tick(); await h.idle(); assert.equal(h.starts.length, 1);
});
test("50-job list reads one fresh KV snapshot, including external edits on the next request", t => {
  const h = fixture(t), jobs = Array.from({ length: 50 }, (_, i) => ({ ...basic, id: "job" + i }));
  h.put(jobs);
  const kv = new CronKvStore(h.stateFile), values = Object.fromEntries(jobs.map((job, i) =>
    [job.id, Object.fromEntries(Array.from({ length: i + 1 }, (_, n) => ["k" + n, n]))]));
  writeFileSync(kv.file, JSON.stringify({ version: 1, jobs: values }) + "\n");
  let opens = 0; const open = fs.openSync;
  t.mock.method(fs, "openSync", ((path: fs.PathLike, flags: string | number, mode?: fs.Mode) => {
    if (String(path) === kv.file) opens++; return open(path, flags, mode);
  }) as typeof fs.openSync);
  syncBuiltinESMExports(); t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  assert.deepEqual(h.scheduler.listJobs().jobs.map(j => j.kvKeyCount), jobs.map((_, i) => i + 1));
  assert.equal(opens, 1);
  values.job0!.external = 1; writeFileSync(kv.file, JSON.stringify({ version: 1, jobs: values }) + "\n");
  opens = 0;
  assert.deepEqual(h.scheduler.listJobs().jobs.map(j => j.kvKeyCount), jobs.map((_, i) => i === 0 ? 2 : i + 1));
  assert.equal(opens, 1);
  values.job0!.again = 2; writeFileSync(kv.file, JSON.stringify({ version: 1, jobs: values }) + "\n");
  const one = h.scheduler.getJob("job0"); assert.equal(one.kind, "ok");
  if (one.kind === "ok") assert.equal(one.job.kvKeyCount, 3);
});


test("a successful run without KV updates does not erase an unresolved cursor commit warning", async t => {
  const h = fixture(t), kv = new CronKvStore(h.stateFile);
  const initial = Object.fromEntries(Array.from({ length: 63 }, (_, i) => ["k" + i, i]));
  kv.applyPatch("daily", { set: initial });
  h.response({ kvPatches: [{ set: { first: 1 } }, { set: { second: 2 } }] }); await h.manual();
  assert.equal(h.scheduler.listJobs().jobs[0]!.lastKvError, "budget");
  h.response({ status: "ok", text: "no cursor update" }); await h.manual();
  assert.equal(h.scheduler.listJobs().jobs[0]!.lastKvError, "budget");
  h.response({ kvPatches: [{ set: { k0: 100 } }] }); await h.manual();
  assert.equal(h.scheduler.listJobs().jobs[0]!.lastKvError, undefined);
});
