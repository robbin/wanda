import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { resolve } from "node:path";
import { withFileLock, LockError } from "../src/core/file-lock.js";
import { isProtectedStatePath, protectedStatePaths } from "../src/policy/state-paths.js";
import { ScheduleStore, type JobPatch } from "../src/bridge/cron/store.js";
import { CronState } from "../src/bridge/cron/state.js";
import { workspaceFixture } from "./fixture-helpers.js";

function fixture(t: TestContext) {
  const h = workspaceFixture(t), options = { ...h.options, allowedIds: new Set([1]) };
  const path = resolve(h.cwd, "schedules.json"), store = new ScheduleStore(options);
  const put = (jobs: unknown[]) => fs.writeFileSync(path, JSON.stringify({ version: 1, jobs }));
  return { ...h, path, store, options, put };
}
const basic = { everyMinutes: 5, prompt: "check" };

test("create-only publication validates complete jobs and writes only an explicit canonical mode", t => {
  for (const agentBackend of ["agy", "pi", "claude", "codex"] as const) {
    const h = fixture(t), store = new ScheduleStore({ ...h.options, agentBackend });
    assert.deepEqual(store.listJobs(), { version: "missing", jobs: [] });
    assert.throws(() => store.upsertJob("daily", { prompt: "incomplete" }, "missing"));
    assert.equal(fs.existsSync(h.path), false);
    store.upsertJob("daily", basic, "missing");
    const mode = agentBackend === "agy" || agentBackend === "pi" ? "full" : "plan";
    assert.equal(fs.statSync(h.path).mode & 0o777, 0o600);
    assert.deepEqual(store.read().raw.jobs, [{ id: "daily", ...basic, mode }]);
    assert.throws(() => store.upsertJob("other", basic, "missing"), /file_changed/);
    for (const legacy of ["auto", "default", "accept-edits", "plan"] as const) {
      store.upsertJob(legacy, { ...basic, mode: legacy }, store.read().version);
      assert.equal(store.read().raw.jobs.at(-1)!.mode, legacy === "auto" ? "full" : "plan");
    }
  }
});

test("patch merges raw fields, replaces trigger and preflight, clears nullable fields, preserves siblings", t => {
  const { cwd, put, store, path } = fixture(t);
  fs.mkdirSync(resolve(cwd, "sub"));
  const sibling = { id: "other", cron: " 0  8 * * * ", prompt: " raw " };
  put([sibling, { ...basic, id: "job", enabled: false, name: "old", heartbeat: true, cwd: "sub", threadId: 7,
    preflight: { command: "echo", args: ["old"], noAgent: true, timeoutSeconds: 4 } }]);
  const { version, jobs } = store.listJobs();
  assert.equal(jobs[0]!.definition.cron, "0 8 * * *");
  assert.deepEqual(jobs[0]!.raw, sibling);
  assert.equal(jobs[1]!.definition.cwd, resolve(cwd, "sub"));
  store.upsertJob("job", { name: null, threadId: null, cron: "5 8 * * *", preflight: { command: "echo" } }, version);
  const raw = JSON.parse(fs.readFileSync(path, "utf8"));
  assert.deepEqual(raw.jobs, [sibling, { id: "job", prompt: "check", enabled: false, heartbeat: true, cwd: "sub",
    cron: "5 8 * * *", preflight: { command: "echo" } }]);
  const current = store.listJobs();
  assert.notEqual(current.version, version);
  assert.equal(current.jobs[0]!.revision, jobs[0]!.revision);
  assert.equal(store.setEnabled("job", true, jobs[1]!.revision), false);
  assert.equal(store.setEnabled("job", true, current.jobs[1]!.revision), true);
  assert.throws(() => store.deleteJob("job", current.version), /file_changed/);
  store.upsertJob("job", { at: "2026-06-01T08:00Z", preflight: null, cwd: null }, store.read().version);
  assert.deepEqual(store.read().raw.jobs[1], { id: "job", prompt: "check", enabled: true, heartbeat: true, at: "2026-06-01T08:00Z" });
  assert.ok(store.deleteJob("job", store.read().version));
  assert.deepEqual(store.read().raw.jobs, [sibling]);
  assert.equal(store.deleteJob("job"), false);
  assert.equal(store.setEnabled("job", true), false);
});

test("invalid patches, destinations, working directories and oversized writes never change the file", t => {
  const { store, put, path } = fixture(t);
  put([{ id: "job", ...basic }]);
  const before = fs.readFileSync(path), { version } = store.read();
  for (const patch of [null, [], { id: "other" }, { unknown: null }, { prompt: null }, { everyMinutes: null },
    { name: undefined }, { timeoutSeconds: 1 }, { cron: "* * * * *", everyMinutes: 1 }, { chatId: 2 }, { cwd: "../../" },
    { preflight: { command: "./missing" } }, { preflight: { args: [] } }]) {
    assert.throws(() => store.upsertJob("job", patch as JobPatch, version));
  }
  assert.deepEqual(fs.readFileSync(path), before);
  put(Array.from({ length: 8 }, (_, i) => ({ id: "j" + i, everyMinutes: 1, prompt: "x".repeat(16000) })));
  const large = store.read().version;
  assert.throws(() => store.upsertJob("extra", { ...basic, prompt: "x".repeat(16000) }, large), /file_read_limit/);
  assert.equal(store.read().version, large);
});

test("the canonical workspace lock protects all mutations across aliases and profiles", t => {
  const { root, cwd, options, path, put, store } = fixture(t);
  const alias = resolve(root, "alias"); fs.symlinkSync(cwd, alias);
  const peer = new ScheduleStore({ ...options, defaultCwd: alias, stateFile: resolve(root, "peer/state.json") });
  const lock = path + ".lock", states = protectedStatePaths(options.stateFile);
  for (const suffix of ["", ".tmp-123", ".reclaim/owner"]) assert.ok(isProtectedStatePath(lock + suffix, states));
  assert.equal(isProtectedStatePath(path, states), false);
  put([{ id: "job", ...basic }]);
  withFileLock(lock, () => {
    const { version } = store.read();
    assert.throws(() => peer.setEnabled("job", false), LockError);
    assert.throws(() => peer.upsertJob("job", { prompt: "lost" }, version), LockError);
    assert.throws(() => peer.deleteJob("job", version), LockError);
  });
  assert.ok(peer.setEnabled("job", false));
  assert.equal(store.read().jobs[0]!.enabled, false);
});

test("atomic writes reject changes from an external editor after locking and unsafe links", t => {
  const { store, put, path } = fixture(t);
  put([{ id: "job", ...basic }]);
  const original = fs.fsyncSync;
  const sync = t.mock.method(fs, "fsyncSync", (fd: number) => {
    original(fd);
    if (fs.existsSync(path + ".lock")) put([{ id: "external", ...basic }]);
  });
  assert.throws(() => store.setEnabled("job", false), /file_changed/);
  sync.mock.restore();
  assert.equal(store.read().jobs[0]!.id, "external");
  fs.linkSync(path, path + ".link");
  assert.throws(() => store.deleteJob("external"));
  fs.unlinkSync(path); fs.symlinkSync(path + ".link", path);
  assert.throws(() => store.upsertJob("job", basic, "missing"));
});

test("store projects only the four public runtime fields without rewriting private state", t => {
  const { store, put, stateFile } = fixture(t);
  put([{ id: "daily", ...basic }]);
  const state = new CronState(stateFile), time = "2026-01-01T00:00Z";
  const runtime = { lastRunAt: time, lastStatus: "ok" as const, consecutiveFailures: 0, atCompletedValue: time };
  state.update(s => {
    s.jobs.daily = { ...runtime, lastTriggeredSlot: "private", lastErrorNotifiedAt: time };
    s.recentBroadcasts.push({ jobId: "daily", jobName: "name", deliveredAt: time, chatKey: "1", summary: "private", messageIds: [1] });
  });
  const before = state.stat()!.ino, view = store.listJobs();
  assert.deepEqual(view.jobs[0]!.runtime, runtime);
  assert.doesNotMatch(JSON.stringify(view), /recentBroadcasts|private|lastErrorNotifiedAt/);
  assert.equal(state.stat()!.ino, before);
});
