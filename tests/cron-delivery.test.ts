import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { CronScheduler, type CronDelivery } from "../src/bridge/cron/scheduler.js";
import type { IsolatedTaskOptions, IsolatedTaskResult } from "../src/bridge/session/manager.js";
import { until, workspaceFixture } from "./fixture-helpers.js";

function fixture(t: TestContext, deliver: CronDelivery, extra = {}) {
  const { root, cwd, stateFile } = workspaceFixture(t);
  const job = { id: "job", cron: "* * * * *", prompt: "Check", ...extra };
  writeFileSync(resolve(cwd, "schedules.json"), JSON.stringify({ version: 1, jobs: [job] }));
  const calls: IsolatedTaskOptions[] = [], delays: number[] = [];
  let clock = 0;
  const result: IsolatedTaskResult = { status: "ok", text: "answer", cwd, durationMs: 1 };
  const scheduler = new CronScheduler({ defaultCwd: cwd, allowedCwdRoots: [root], stateFile, cronMaxConcurrency: 1,
    cronEnabled: true, allowedIds: new Set([1]), cronModel: "neon", cronEffort: "low" },
    { runIsolatedTask: async o => { calls.push(o); return result; } }, deliver,
    { now: () => new Date(Date.UTC(2026, 0, 1, 0, clock)), delay: async ms => { delays.push(ms); } });
  t.after(() => scheduler.stop());
  const tick = async (minutes: number) => {
    clock = minutes; scheduler.tick(); await until(() => !scheduler.listJobs().jobs[0]?.running, 5000);
  };
  return { scheduler, tick, calls, delays, result, cwd, stateFile };
}

for (const success of [false, true]) test("deliver retries without rerunning, archives once even on permanent failure: " + success, async t => {
  let count = 0;
  const logs: string[] = [], diagnostics: string[] = [];
  t.mock.method(console, "log", (line: string) => logs.push(line));
  t.mock.method(process.stderr, "write", ((line: string) => { diagnostics.push(line); return true; }) as typeof process.stderr.write);
  const h = fixture(t, async () => { if (++count === 3 && success) return "ok"; throw new Error("private-error"); });
  await h.tick(0);
  assert.deepEqual(h.delays, [5000, 20000]); assert.equal(count, 3); assert.equal(h.calls.length, 1);
  assert.equal(h.scheduler.listJobs().jobs[0]?.lastStatus, success ? "ok" : "error");
  assert.deepEqual(logs.map(line => JSON.parse(line).event), success ? [] : ["cron_delivery_failed"]);
  assert.doesNotMatch(logs.join(""), /private-error/);
  assert.deepEqual(diagnostics, []);
  const dir = resolve(h.cwd, "history");
  assert.equal(readFileSync(resolve(dir, readdirSync(dir).find(f => f.endsWith(".jsonl"))!), "utf8").trim().split("\n").length, 1);
});

test("delivery retries recheck the destination but ignore edits to the next occurrence", async t => {
  for (const move of [false, true]) {
    let attempts = 0;
    const h = fixture(t, async job => {
      if (++attempts > 1) return "ok";
      writeFileSync(resolve(job.cwd, "schedules.json"), JSON.stringify({ version: 1, jobs: [
        { id: job.id, prompt: "updated", everyMinutes: 60, enabled: false, threadId: move ? 42 : undefined },
      ] }));
      return "error";
    });
    await h.tick(0);
    assert.equal(attempts, move ? 1 : 2);
    assert.equal(h.scheduler.listJobs().jobs[0]!.lastStatus, "ok");
    assert.deepEqual(h.delays, move ? [] : [5000]);
  }
});

test("rate limit delays 5/15/30/60 minutes and repeated failure notices cool down for six hours", async t => {
  let notices = 0;
  const h = fixture(t, async () => { notices++; return "ok"; });
  h.result.status = "error"; h.result.errorKind = "rate_limited";
  for (const min of [0, 4, 5, 19, 20, 49, 50, 109, 110]) await h.tick(min);
  assert.equal(h.calls.length, 5); assert.equal(notices, 1);
  await h.tick(360); assert.equal(notices, 2);
  h.result.status = "ok"; delete h.result.errorKind;
  await h.tick(420); assert.equal(h.scheduler.listJobs().jobs[0]?.consecutiveFailures, 0);
  h.result.status = "error"; await h.tick(421); assert.equal(notices, 4);
});

test("only latest 30 broadcasts, chat scoped; persisted overrides apply across jobs", async t => {
  let id = 0;
  const h = fixture(t, async (_, __, ctx) => { ctx.messageIds!.push(++id); return "ok"; });
  await h.tick(0); assert.equal(h.calls[0]?.cronModel, "neon");
  h.scheduler.setModel({ model: "hydrogen", effort: "high" });
  for (let i = 1; i < 31; i++) await h.tick(i);
  assert.equal(h.calls.at(-1)?.cronEffort, "high"); assert.equal(h.calls.at(-1)?.cronModel, "hydrogen");
  assert.equal(h.scheduler.lookupReply("1", 1), undefined); assert.equal(h.scheduler.lookupReply("1", 2)?.summary, "answer");
  assert.equal(h.scheduler.lookupReply("2", 31), undefined);
});

for (const noAgent of [true, false]) test("preflight routes raw output: noAgent=" + noAgent, async t => {
  const sent: string[] = [];
  const h = fixture(t, async (_, r) => { sent.push(r.text); return "ok"; }, { preflight: { command: "./check.mjs", noAgent } });
  const file = resolve(h.cwd, "check.mjs");
  assert.equal(h.scheduler.setEnabled("job", true), false);
  writeFileSync(file, "console.log('output')"); assert.ok(h.scheduler.setEnabled("job", true)); await h.tick(0);
  assert.deepEqual(sent, [noAgent ? "output" : "answer"]);
  assert.equal(h.calls.length, noAgent ? 0 : 1);
  if (!noAgent) assert.equal(h.calls[0]?.preflightContext, "output");
  writeFileSync(file, "console.error('token=private-value failure'); process.exitCode=4"); await h.tick(1);
  assert.match(sent[1]!, /failure/); assert.doesNotMatch(sent[1]!, /private-value/);
});

test("unreceived error alerts do not mute the next notification", async t => {
  let attempts = 0;
  const h = fixture(t, async () => ++attempts <= 3 ? "error" : "ok");
  h.result.status = "error";
  await h.tick(0); await h.tick(1); await h.tick(2);
  assert.equal(attempts, 4);
});

test("legacy hashes never gate scheduling and are stripped only on the next state write", async t => {
  const h = fixture(t, async () => "ok");
  const path = resolve(h.stateFile, "../cron-state.json");
  mkdirSync(resolve(h.stateFile, ".."), { recursive: true });
  const time = new Date().toISOString();
  const original = JSON.stringify({ version: 1, jobs: { job: { approvedHash: "obsolete", approvedDigest: "a".repeat(64), lastRunAt: time, recentSlots: [] } } });
  writeFileSync(path, original);
  assert.equal(h.scheduler.listJobs().jobs[0]?.lastRunAt, time);
  assert.equal(readFileSync(path, "utf8"), original);
  h.scheduler.setModel({ model: "other" });
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).jobs.job, { lastRunAt: time });
  await h.tick(0);
  assert.equal(h.calls.length, 1);
});

test("preflight timeout retains the timeout kind and redacted diagnostics", async t => {
  let sent: IsolatedTaskResult | undefined;
  const h = fixture(t, async (_, result) => { sent = result; return "ok"; }, { preflight: { command: "./slow.mjs", timeoutSeconds: 1 } });
  writeFileSync(resolve(h.cwd, "slow.mjs"), "console.error('token=private-value slow'); setInterval(()=>{}, 1000)");
  assert.ok(h.scheduler.setEnabled("job", true));
  await h.tick(0); assert.equal(sent?.errorKind, "timeout");
  assert.match(sent.text, /slow/); assert.doesNotMatch(sent.text, /private-value/);
});
