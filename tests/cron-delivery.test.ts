import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { dirname, resolve } from "node:path";
import { CronDeliveryStore, createPendingDelivery, deliverySummary, CRON_DELIVERIES_FILENAME, MAX_CRON_DELIVERIES_BYTES,
  MAX_CRON_DELIVERY_TEXT_BYTES, CRON_DELIVERY_TTL_MS, type PendingCronDelivery } from "../src/bridge/cron/delivery.js";
import { CronScheduler, CronStateStore, type CronDelivery, type CronJob, type CronDeliveryContext } from "../src/bridge/cron/scheduler.js";
import type { IsolatedTaskResult } from "../src/bridge/session/manager.js";
import { protectedStatePaths, isProtectedStatePath } from "../src/bridge/file-safety.js";
import { prepareOutboundFile } from "../src/bridge/outbound-files.js";
import { validateCwd } from "../src/config.js";
import { safeLogs } from "../src/ops/service.js";
import { t as text } from "../src/i18n.js";
import { MAX_OUTPUT_QUEUE_PER_CHAT } from "../src/telegram/bot.js";
import { Watch } from "../src/bridge/session/watch.js";
import { mockTelegram } from "./telegram-helpers.js";
import { temp, until, sleep } from "./helpers.js";

const EPOCH = Date.parse("2026-01-01T00:00:00Z");
function fixture(t: TestContext) {
  const root = temp(t), cwd = resolve(root, "work"), stateFile = resolve(root, "state", "state.json");
  fs.mkdirSync(cwd); fs.mkdirSync(dirname(stateFile));
  const job: CronJob = { id: "daily", name: "Daily", everyMinutes: 1, enabled: true, prompt: "check",
    mode: "full", heartbeat: false, timeoutSeconds: 300, chatId: 1, cwd };
  const config = { defaultCwd: cwd, allowedCwdRoots: [root], stateFile, allowedIds: new Set([1]), cronEnabled: true, cronMaxConcurrency: 1 };
  fs.writeFileSync(resolve(cwd, "schedules.json"), JSON.stringify({ version: 1, jobs: [job] }));
  const result: IsolatedTaskResult = { status: "ok", text: "saved result", cwd, sessionId: "isolated", durationMs: 4 };
  const file = resolve(dirname(stateFile), CRON_DELIVERIES_FILENAME);
  let now = EPOCH;
  const record = (extra: Partial<PendingCronDelivery> = {}) => ({ ...createPendingDelivery(job, result, "0123456789abcdef", "manual", now), ...extra });
  const store = () => new CronDeliveryStore(stateFile, () => now);
  return { root, cwd, stateFile, file, job, config, result, record, store, now: () => new Date(now), advance: (ms: number) => { now += ms; } };
}
function scheduling(t: TestContext, deliver: CronDelivery) {
  const h = fixture(t); let executions = 0;
  const manager = { runIsolatedTask: async () => { executions++; return h.result; } };
  const scheduler = new CronScheduler(h.config, manager, deliver, { now: h.now });
  t.after(async () => {
    try { await scheduler.stop(20); }
    finally { fs.rmSync(h.root, { recursive: true, force: true }); }
  });
  return { ...h, scheduler, manager, executions: () => executions,
    view: () => scheduler.listJobs().jobs[0]!, idle: () => until(() => !scheduler.listJobs().jobs[0]!.running) };
}
const failedBefore: CronDelivery = async (_j, _r, c) => { c.onOutcome?.({ delivered: false, mayDuplicate: false, archived: false }); return "error"; };
const uncertain: CronDelivery = async (_j, _r, c) => { c.onAttemptStart?.(); c.onOutcome?.({ delivered: false, mayDuplicate: true, archived: false }); return "error"; };

for (const corruption of ["json", "schema", "symlink", "hardlink", "oversize", "utf8", "parent-symlink"] as const)
  test(`delivery store fails closed without overwriting ${corruption}, but immediate execution/delivery continues`, async t => {
    const h = fixture(t), logs: string[] = []; t.mock.method(console, "log", (value: unknown) => logs.push(String(value)));
    const target = resolve(h.root, "target"); fs.writeFileSync(target, "PRIVATE");
    if (corruption === "symlink") fs.symlinkSync(target, h.file);
    else if (corruption === "hardlink") fs.linkSync(target, h.file);
    else if (corruption === "parent-symlink") {
      fs.renameSync(dirname(h.stateFile), resolve(h.root, "real-state"));
      fs.symlinkSync(resolve(h.root, "real-state"), dirname(h.stateFile)); fs.writeFileSync(h.file, '{"version":1,"deliveries":{}}');
    } else fs.writeFileSync(h.file, corruption === "json" ? "{PRIVATE" : corruption === "schema" ? '{"version":2}' :
      corruption === "utf8" ? Buffer.from([0xff]) : " ".repeat(MAX_CRON_DELIVERIES_BYTES + 1));
    const original = fs.readFileSync(h.file), store = h.store();
    assert.equal(store.isWritable(), false); assert.equal(store.set(h.record()), false);
    assert.deepEqual(fs.readFileSync(h.file), original);
    let runs = 0, sends = 0;
    const scheduler = new CronScheduler(h.config, { runIsolatedTask: async () => { runs++; return h.result; } }, async (_j, r) => { sends++; return r.status; }, { now: h.now });
    t.after(() => scheduler.stop());
    assert.equal(scheduler.triggerJob("daily"), "started"); await until(() => sends === 1 && !scheduler.listJobs().jobs[0]!.running);
    assert.equal(runs, 1); assert.equal(scheduler.resendDelivery("daily"), "state_invalid");
    assert.deepEqual(fs.readFileSync(h.file), original); assert.match(logs.join("\n"), /cron_delivery_state_invalid/);
    assert.doesNotMatch(logs.join("\n"), /PRIVATE|target|real-state/);
  });

test("private store permissions, protected aliases, bounded UTF-8 and terminal file extraction", t => {
  const h = fixture(t), store = h.store();
  const record = createPendingDelivery(h.job, { ...h.result, text: "a".repeat(MAX_CRON_DELIVERY_TEXT_BYTES - 2) + "😀😀\n[[send-file: report.txt | Caption]]" }, "0123456789abcdef", "manual", EPOCH);
  assert.equal(record.textTruncated, true); assert.equal(record.text.isWellFormed(), true);
  assert.ok(Buffer.byteLength(record.text) <= MAX_CRON_DELIVERY_TEXT_BYTES); assert.ok(!record.text.endsWith("�"));
  assert.deepEqual(record.files, [{ rawPath: "report.txt", caption: "Caption" }]);
  assert.equal(store.set(record), true); assert.equal(fs.statSync(h.file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(dirname(h.file)).mode & 0o777, 0o700);
  const paths = protectedStatePaths(h.stateFile);
  for (const suffix of ["", ".tmp", ".tmp.abc", ".lock", "-wal", "/child"]) {
    assert.ok(isProtectedStatePath(h.file + suffix, paths));
    assert.throws(() => prepareOutboundFile(h.file + suffix, { baseCwd: h.cwd, allowedRoots: [h.root], stateFile: h.stateFile }));
  }
  assert.throws(() => validateCwd(dirname(h.file), [h.root], h.stateFile));
  assert.equal(store.set({ ...record, files: [{ rawPath: "x".repeat(4097) }] }), false);
  assert.equal(store.set({ ...record, files: [{ rawPath: "x", caption: "x".repeat(1025) }] }), false);
  assert.equal(store.set({ ...record, attempts: 101 }), false); assert.equal(store.isWritable(), true);
});

test("FIFO byte budget, 50-job cap, orphan pruning and TTL on read/load/write", t => {
  const h = fixture(t), store = h.store();
  for (let i = 0; i < 12; i++) {
    assert.equal(store.set(h.record({ jobId: "job" + i, text: "x".repeat(MAX_CRON_DELIVERY_TEXT_BYTES) })), true); h.advance(1);
  }
  assert.ok(fs.statSync(h.file).size <= MAX_CRON_DELIVERIES_BYTES);
  assert.equal(store.get("job0"), undefined); assert.ok(store.get("job11"));
  store.prune(new Set(["job11"])); assert.equal(store.list().length, 1);
  assert.equal(store.set(h.record({ jobId: "orphan" })), false);
  h.advance(CRON_DELIVERY_TTL_MS); assert.equal(store.get("job11"), undefined);
  const fresh = h.store();
  for (let i = 0; i < 51; i++) { assert.equal(fresh.set(h.record({ jobId: "j" + i })), true); h.advance(1); }
  assert.equal(fresh.list().length, 50); assert.equal(fresh.get("j0"), undefined);
  h.advance(CRON_DELIVERY_TTL_MS); assert.equal(h.store().list().length, 0);
  assert.equal(JSON.parse(fs.readFileSync(h.file, "utf8")).version, 1);
});

test("restarting fences delivering records and reconciles only matching scheduler run IDs", t => {
  const h = fixture(t), store = h.store(), record = h.record({ deliveryStatus: "delivering", nextRetryAt: h.now().toISOString() });
  assert.equal(store.set(record), true);
  const state = new CronStateStore(h.stateFile);
  state.set("daily", { lastRunId: record.runId, lastExecStatus: "ok", lastDeliveryStatus: "delivering", lastStatus: "ok" });
  const fenced = h.store().get("daily")!;
  assert.equal(fenced.deliveryStatus, "uncertain"); assert.equal(fenced.mayDuplicate, true); assert.equal(fenced.nextRetryAt, undefined);
  const scheduler = new CronScheduler(h.config, { runIsolatedTask: async () => h.result }, uncertain, { now: h.now });
  t.after(() => scheduler.stop());
  assert.equal(scheduler.listJobs().jobs[0]!.lastDeliveryStatus, "uncertain");
  const newState = new CronStateStore(h.stateFile); newState.set("daily", { lastRunId: "aaaaaaaaaaaaaaaa", lastDeliveryStatus: "delivering" });
  const newer = new CronScheduler(h.config, { runIsolatedTask: async () => h.result }, uncertain, { now: h.now });
  t.after(() => newer.stop()); assert.equal(newer.listJobs().jobs[0]!.lastDeliveryStatus, "delivering");
});

test("uncertain delivery never auto-replays; explicit resend sends cached result and fences state", async t => {
  let resend: CronDeliveryContext | undefined;
  const h = scheduling(t, async (job, r, c) => {
    if (c.source !== "resend") return uncertain(job, r, c);
    resend = c; assert.equal(r.text, "saved result"); c.onOutcome?.({ delivered: true, mayDuplicate: true, archived: true }); return r.status;
  });
  h.scheduler.triggerJob("daily"); await h.idle();
  assert.equal(h.view().lastExecStatus, "ok"); assert.equal(h.view().lastDeliveryStatus, "uncertain");
  const runId = h.view().pendingDelivery!.runId;
  h.advance(600_000); h.scheduler.tick(); await sleep(5); assert.equal(h.executions(), 1); assert.equal(resend, undefined);
  assert.equal(h.scheduler.resendDelivery("daily", "aaaaaaaaaaaaaaaa"), "stale");
  assert.equal(h.scheduler.resendDelivery("daily", runId), "started"); assert.equal(h.scheduler.triggerJob("daily"), "busy");
  assert.equal(h.scheduler.discardDelivery("daily"), "busy"); await h.idle();
  assert.equal(resend!.recoveryNotice, "interrupted"); assert.equal(h.executions(), 1);
  assert.equal(h.view().lastStatus, "ok"); assert.equal(h.view().lastDeliveryStatus, "delivered"); assert.ok(h.view().lastDeliveryAt);
  assert.equal(h.view().pendingDelivery, undefined); assert.equal(h.scheduler.resendDelivery("daily"), "no_pending");
});

test("pre-request failures retry at 60s and 300s, at most twice, without Agent or recovery banner", async t => {
  let calls = 0;
  const h = scheduling(t, async (j, r, c) => { calls++; assert.equal(c.recoveryNotice, undefined); return failedBefore(j, r, c); });
  h.scheduler.triggerJob("daily"); await h.idle(); assert.equal(h.view().lastDeliveryStatus, "failed");
  h.advance(59_999); h.scheduler.tick(); await h.idle(); assert.equal(calls, 1);
  h.advance(1); h.scheduler.tick(); await h.idle(); assert.equal(calls, 2);
  h.advance(299_999); h.scheduler.tick(); await h.idle(); assert.equal(calls, 2);
  h.advance(1); h.scheduler.tick(); await h.idle(); assert.equal(calls, 3);
  h.advance(3_600_000); h.scheduler.tick(); await h.idle(); assert.equal(calls, 3); assert.equal(h.executions(), 1);
  assert.equal(h.store().get("daily")!.autoRetries, 2); assert.equal(h.store().get("daily")!.nextRetryAt, undefined);
});

for (const cancellation of ["stop", "cancelJob"] as const) for (const attempted of [false, true])
  test(`${cancellation} during delivery, attempted=${attempted}, retains restart-safe result`, async t => {
    let entered = false;
    const h = scheduling(t, async (_j, _r, c) => {
      entered = true; if (attempted) c.onAttemptStart?.();
      await new Promise<void>(done => c.signal.addEventListener("abort", () => done(), { once: true }));
      c.onOutcome?.({ delivered: false, mayDuplicate: attempted, archived: false, cancelled: true }); return "cancelled";
    });
    h.scheduler.triggerJob("daily"); await until(() => entered);
    if (cancellation === "stop") await h.scheduler.stop(); else { h.scheduler.cancelJob("daily"); await h.idle(); }
    const record = h.store().get("daily")!;
    assert.equal(record.deliveryStatus, cancellation === "cancelJob" ? "cancelled" : attempted ? "uncertain" : "pending");
    assert.equal(record.mayDuplicate, attempted); assert.equal(h.view().lastExecStatus, "ok"); assert.equal(h.view().lastStatus, "cancelled");
    let retries = 0;
    const again = new CronScheduler(h.config, h.manager, async (_j, r) => { retries++; return r.status; }, { now: h.now });
    t.after(() => again.stop()); again.tick(); await until(() => !again.listJobs().jobs[0]!.running);
    assert.equal(retries, cancellation === "stop" && !attempted ? 1 : 0);
    if (!retries) { assert.equal(again.resendDelivery("daily"), "started"); await until(() => !again.listJobs().jobs[0]!.running); assert.equal(retries, 1); }
    assert.equal(h.executions(), 1);
  });

test("cancelJob aborts an active resend; discard does not change execution status or approval", async t => {
  let entered = false;
  const h = scheduling(t, async (j, r, c) => {
    if (c.source !== "resend") return uncertain(j, r, c);
    entered = true; await new Promise<void>(done => c.signal.addEventListener("abort", () => done(), { once: true }));
    c.onOutcome?.({ delivered: false, mayDuplicate: false, archived: false, cancelled: true }); return "cancelled";
  });
  h.scheduler.triggerJob("daily"); await h.idle(); h.scheduler.resendDelivery("daily"); await until(() => entered);
  assert.equal(h.scheduler.cancelJob("daily"), true); await h.idle(); assert.equal(h.view().pendingDelivery!.deliveryStatus, "cancelled");
  assert.equal(h.scheduler.discardDelivery("daily", "aaaaaaaaaaaaaaaa"), "stale");
  assert.equal(h.scheduler.discardDelivery("daily"), "ok"); assert.equal(h.view().lastExecStatus, "ok"); assert.equal(h.view().approved, false);
});

test("silent runs retain older failed results; resend of older run never overwrites newer execution state", async t => {
  let silent = false;
  const h = fixture(t);
  const scheduler = new CronScheduler(h.config, { runIsolatedTask: async () => ({ ...h.result, status: silent ? "silent" : "ok" }) },
    async (j, r, c) => c.source === "resend" || r.status === "silent" ? r.status : uncertain(j, r, c), { now: h.now });
  t.after(() => scheduler.stop());
  const idle = () => until(() => !scheduler.listJobs().jobs[0]!.running);
  scheduler.triggerJob("daily"); await idle(); const old = scheduler.listJobs().jobs[0]!.pendingDelivery!.runId;
  silent = true; scheduler.triggerJob("daily"); await idle(); const latest = scheduler.listJobs().jobs[0]!.lastRunId;
  assert.notEqual(old, latest); assert.equal(scheduler.listJobs().jobs[0]!.pendingDelivery!.runId, old);
  scheduler.resendDelivery("daily", old); await idle();
  assert.equal(scheduler.listJobs().jobs[0]!.lastRunId, latest); assert.equal(scheduler.listJobs().jobs[0]!.lastStatus, "silent");
  assert.equal(scheduler.listJobs().jobs[0]!.lastDeliveryStatus, "silent");
});

test("resend rechecks authorization and saved cwd, works paused/unapproved, and never grants approval", async t => {
  const h = scheduling(t, uncertain); h.scheduler.triggerJob("daily"); await h.idle();
  h.config.allowedIds.clear(); assert.equal(h.scheduler.resendDelivery("daily"), "invalid"); h.config.allowedIds.add(1);
  const saved = h.store().get("daily")!; h.store().set({ ...saved, cwd: "/" });
  const restarted = new CronScheduler({ ...h.config, cronEnabled: false }, h.manager, async (_j, r) => r.status, { now: h.now });
  t.after(() => restarted.stop()); assert.equal(restarted.resendDelivery("daily"), "invalid");
  h.store().set(saved);
  const paused = new CronScheduler({ ...h.config, cronEnabled: false }, h.manager, async (_j, r) => r.status, { now: h.now });
  t.after(() => paused.stop()); assert.equal(paused.resendDelivery("daily"), "started"); await until(() => !paused.listJobs().jobs[0]!.running);
  assert.equal(paused.listJobs().jobs[0]!.approved, false); assert.equal(h.executions(), 1);
});

test("topic_not_found removes cached output and retains successful execution status", async t => {
  const h = scheduling(t, async () => "topic_not_found"); h.scheduler.triggerJob("daily"); await h.idle();
  assert.equal(h.view().lastExecStatus, "ok"); assert.equal(h.view().lastDeliveryStatus, "topic_not_found");
  assert.equal(h.view().pendingDelivery, undefined);
});

test("safeLogs allows only closed delivery events, never text, paths or native errors", () => {
  const events = ["cron_delivery_state_invalid", "cron_delivery_failed", "cron_delivery_uncertain", "cron_delivery_resent", "cron_delivery_discarded"];
  const raw = events.map(event => JSON.stringify({ event, text: "PRIVATE", path: "/private", error: "private" })).join("\n");
  assert.deepEqual(safeLogs(raw, 10).split("\n").map(line => JSON.parse(line)), events.map(event => ({ event })));
});

function telegramTask(t: TestContext, locale: "en" | "zh" = "en", api?: NonNullable<Parameters<typeof mockTelegram>[3]>["api"]) {
  const h = mockTelegram(t, {}, "normal", { locale, languageCode: locale, api, hasTopicsEnabled: true });
  const job: CronJob = { id: "daily", name: "Daily", everyMinutes: 1, enabled: true, prompt: "check", mode: "full", heartbeat: false, timeoutSeconds: 300, chatId: 1, threadId: 22, cwd: h.cwd };
  fs.writeFileSync(resolve(h.cwd, "schedules.json"), JSON.stringify({ version: 1, jobs: [job] }));
  const result: IsolatedTaskResult = { status: "ok", text: "saved result", cwd: h.cwd, sessionId: "isolated", durationMs: 1 };
  const config = { ...h.config, allowedIds: new Set([1]), cronEnabled: false, cronMaxConcurrency: 1 };
  return { ...h, job, result, config };
}
const sends = (h: ReturnType<typeof mockTelegram>) => h.calls.filter(c => c.method === "sendMessage");
type Keyboard = { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> };
function card(h: ReturnType<typeof mockTelegram>) {
  const send = sends(h).at(-1)!;
  return { id: h.lastId(), keyboard: send.payload.reply_markup as Keyboard, text: String(send.payload.text) };
}
for (const locale of ["en", "zh"] as const) test(`Telegram ${locale}: partial failure, cached resend banner, once-only archive and safe one-shot buttons`, async t => {
  let fail = true, executions = 0, outputAttempts = 0;
  const h = telegramTask(t, locale, async (method, payload) => {
    if (fail && method === "sendMessage" && payload.message_thread_id === 22 && ++outputAttempts === 2) throw new Error("offline");
  });
  h.result.text = "password=PRIVATE\n/Users/private/report\n\u202eevil\u0007\n" + "saved ".repeat(900);
  const scheduler = new CronScheduler(h.config, { runIsolatedTask: async () => { executions++; return h.result; } }, h.ui.deliverScheduledResult);
  t.after(() => scheduler.stop()); h.ui.setCronScheduler(scheduler);
  scheduler.triggerJob("daily"); await until(() => !scheduler.listJobs().jobs[0]!.running);
  assert.equal(scheduler.listJobs().jobs[0]!.lastDeliveryStatus, "uncertain");
  assert.equal(fs.existsSync(h.stateFile), false); await h.message("/cron show daily"); const first = card(h);
  assert.match(first.keyboard.inline_keyboard[0]![0]!.callback_data, /^ca:/);
  assert.match(first.keyboard.inline_keyboard[1]![0]!.callback_data, /^cr:r:[a-f0-9]{8}$/);
  assert.doesNotMatch(first.text, /PRIVATE|\/Users\/private|\u202e|\u0007/);
  const resend = first.keyboard.inline_keyboard[1]![0]!.callback_data;
  await h.callback(resend, first.id, 999); await h.callback(resend, first.id + 1); await h.callback(resend, first.id, 1, undefined, 33);
  assert.equal(scheduler.listJobs().jobs[0]!.pendingDelivery!.attempts, 1);
  fail = false;
  await Promise.all([h.callback(resend, first.id), h.callback(resend, first.id)]);
  await until(() => !scheduler.listJobs().jobs[0]!.running);
  assert.equal(executions, 1); assert.equal(scheduler.listJobs().jobs[0]!.lastDeliveryStatus, "delivered");
  assert.ok(sends(h).some(c => String(c.payload.text).includes(text(locale, "cronRecoveryNotice"))));
  const edit = h.calls.filter(c => c.method === "editMessageReplyMarkup").at(-1)!;
  assert.match((edit.payload.reply_markup as Keyboard).inline_keyboard[0]![0]!.callback_data, /^ca:/);
  assert.equal(fs.existsSync(h.stateFile), false); assert.equal(h.launches(), 0); assert.equal(scheduler.listJobs().jobs[0]!.approved, false);
  const history = () => fs.readdirSync(resolve(h.cwd, "history")).flatMap(name => fs.readFileSync(resolve(h.cwd, "history", name), "utf8").trim().split("\n"));
  assert.equal(history().length, 1);
  await h.ui.deliverScheduledResult(h.job, h.result, { source: "resend", signal: new AbortController().signal, alreadyArchived: true });
  assert.equal(history().length, 1);
  await h.message("/cron resend daily"); assert.equal(card(h).text, text(locale, "cronDeliveryUnavailable"));
});

for (const kind of ["r", "d"] as const) test(`stale cr:${kind} button cannot act on replacement run, and discard command leaves approval intact`, async t => {
  const h = telegramTask(t);
  const scheduler = new CronScheduler(h.config, { runIsolatedTask: async () => h.result }, uncertain); h.ui.setCronScheduler(scheduler); t.after(() => scheduler.stop());
  const idle = () => until(() => !scheduler.listJobs().jobs[0]!.running);
  scheduler.triggerJob("daily"); await idle(); await h.message("/cron show daily"); const first = card(h);
  const button = first.keyboard.inline_keyboard.flat().find(b => b.callback_data.startsWith("cr:" + kind))!;
  scheduler.triggerJob("daily"); await idle(); const runId = scheduler.listJobs().jobs[0]!.pendingDelivery!.runId;
  await h.callback(button.callback_data, first.id); assert.equal(scheduler.listJobs().jobs[0]!.pendingDelivery!.runId, runId);
  assert.equal(card(h).text, text("en", "cronDeliveryUnavailable"));
  await h.message("/cron discard daily"); assert.equal(card(h).text, text("en", "cronDeliveryDiscarded", { id: "daily" }));
  assert.equal(scheduler.listJobs().jobs[0]!.approved, false); assert.equal(fs.existsSync(h.stateFile), false);
  // Original approval remains usable after consuming the stale delivery row.
  await h.callback(first.keyboard.inline_keyboard[0]![0]!.callback_data, first.id);
  assert.equal(scheduler.listJobs().jobs[0]!.approved, true);
});

test("actual output queue rejection reports no attempt and is eligible for safe retry", async t => {
  let release!: () => void, entered = false;
  const gate = new Promise<void>(done => { release = done; }); t.after(() => release());
  const h = telegramTask(t, "en", async method => { if (method === "sendMessage") { entered = true; await gate; } });
  const controller = new AbortController();
  const blockers = Array.from({ length: MAX_OUTPUT_QUEUE_PER_CHAT }, () => h.ui.deliverScheduledResult(h.job, h.result, { source: "scheduled", signal: controller.signal }));
  await until(() => entered);
  const scheduler = new CronScheduler(h.config, { runIsolatedTask: async () => h.result }, h.ui.deliverScheduledResult); t.after(() => scheduler.stop());
  scheduler.triggerJob("daily"); await until(() => !scheduler.listJobs().jobs[0]!.running);
  const job = scheduler.listJobs().jobs[0]!;
  assert.equal(job.lastDeliveryStatus, "failed"); assert.equal(job.pendingDelivery!.mayDuplicate, false);
  controller.abort(); release(); await Promise.all(blockers);
});

test("resend re-prepares saved files and blocks a sensitive replacement, with no directive lost at 64 KiB", async t => {
  const h = telegramTask(t), file = resolve(h.cwd, "report.txt"); fs.writeFileSync(file, "report");
  h.result.text = "😀".repeat(20_000) + "\n[[send-file: report.txt]]";
  let initial = true;
  const scheduler = new CronScheduler(h.config, { runIsolatedTask: async () => h.result }, (j, r, c) => initial ? uncertain(j, r, c) : h.ui.deliverScheduledResult(j, r, c));
  t.after(() => scheduler.stop()); scheduler.triggerJob("daily"); await until(() => !scheduler.listJobs().jobs[0]!.running);
  assert.equal(scheduler.listJobs().jobs[0]!.pendingDelivery!.fileCount, 1);
  const sensitive = resolve(h.cwd, ".env"); fs.writeFileSync(sensitive, "PRIVATE"); fs.unlinkSync(file); fs.symlinkSync(sensitive, file);
  initial = false; scheduler.resendDelivery("daily"); await until(() => !scheduler.listJobs().jobs[0]!.running);
  assert.equal(h.calls.some(c => c.method === "sendDocument"), false);
  assert.ok(sends(h).some(c => String(c.payload.text).includes(text("en", "cronDeliveryTruncated"))));
  assert.doesNotMatch(JSON.stringify(h.calls), /PRIVATE|send-file:/);
});

test("resend/discard local controls do not flush input, write chat state or disturb silent recovery", async t => {
  t.mock.method(Watch.prototype, "start", () => {});
  const h = mockTelegram(t, {}, "normal", { stallRecoveryEnabled: true, stallTimeoutMs: 60000 });
  const job: CronJob = { id: "daily", name: "Daily", everyMinutes: 1, enabled: true, prompt: "check", mode: "full", heartbeat: false, timeoutSeconds: 300, chatId: 1, cwd: h.cwd };
  fs.writeFileSync(resolve(h.cwd, "schedules.json"), JSON.stringify({ version: 1, jobs: [job] }));
  const scheduler = new CronScheduler({ ...h.config, allowedIds: new Set([1]), cronEnabled: false, cronMaxConcurrency: 1 },
    { runIsolatedTask: async () => ({ status: "ok", text: "done", cwd: h.cwd, durationMs: 1 }) }, failedBefore);
  t.after(() => scheduler.stop()); h.ui.setCronScheduler(scheduler);
  scheduler.triggerJob("daily"); await until(() => !scheduler.listJobs().jobs[0]!.running);
  await h.message("silent-hold");
  const turn = h.manager.snapshot("1").turn!, entry = h.manager["watch"]["entries"].get(turn.sessionId)!;
  const state = fs.readFileSync(h.stateFile), activity = entry.activity, sent = h.sent.length;
  await h.message("/cron resend daily"); await until(() => !scheduler.listJobs().jobs[0]!.running);
  await h.message("/cron show daily"); const show = card(h);
  const discard = show.keyboard.inline_keyboard.flat().find(b => b.callback_data.startsWith("cr:d:"))!;
  await h.callback(discard.callback_data, show.id);
  assert.equal(entry.activity, activity); assert.equal(entry.recoverySuspended, false); assert.equal(h.manager.snapshot("1").turn, turn);
  assert.equal(h.sent.length, sent); assert.deepEqual(fs.readFileSync(h.stateFile), state);
});

test("execution cancellation creates no delivery and records cancelled execution separately", async t => {
  const h = fixture(t); let entered = false;
  const scheduler = new CronScheduler(h.config, { runIsolatedTask: async options => {
    entered = true; await new Promise<void>(done => options.signal!.addEventListener("abort", () => done(), { once: true }));
    return { ...h.result, status: "ok" };
  } }, async () => { assert.fail("cancelled execution must not deliver"); }, { now: h.now });
  t.after(() => scheduler.stop()); scheduler.triggerJob("daily"); await until(() => entered); scheduler.cancelJob("daily");
  await until(() => !scheduler.listJobs().jobs[0]!.running);
  assert.equal(scheduler.listJobs().jobs[0]!.lastExecStatus, "cancelled");
  assert.equal(scheduler.listJobs().jobs[0]!.lastDeliveryStatus, "cancelled"); assert.equal(fs.existsSync(h.file), false);
});

for (const status of ["timeout", "error"] as const) test(`resend of ${status} retains execution status on successful notification`, async t => {
  const h = fixture(t); let executions = 0;
  const scheduler = new CronScheduler(h.config, { runIsolatedTask: async () => { executions++; return { ...h.result, status }; } },
    (j, r, c) => c.source === "resend" ? Promise.resolve(r.status) : failedBefore(j, r, c), { now: h.now });
  t.after(() => scheduler.stop()); scheduler.triggerJob("daily"); await until(() => !scheduler.listJobs().jobs[0]!.running);
  assert.equal(scheduler.listJobs().jobs[0]!.lastExecStatus, status);
  scheduler.resendDelivery("daily"); await until(() => !scheduler.listJobs().jobs[0]!.running);
  assert.equal(scheduler.listJobs().jobs[0]!.lastStatus, status); assert.equal(scheduler.listJobs().jobs[0]!.lastDeliveryStatus, "delivered");
  assert.equal(executions, 1);
});

test("archived outcome survives an uncertain settlement; real resend skips a second archive", async t => {
  const h = telegramTask(t);
  const scheduler = new CronScheduler(h.config, { runIsolatedTask: async () => h.result }, async (j, r, c) => {
    if (c.source === "resend") { assert.equal(c.alreadyArchived, true); return h.ui.deliverScheduledResult(j, r, c); }
    await h.ui.deliverScheduledResult(j, r, { ...c, onOutcome: o => c.onOutcome?.({ ...o, delivered: false }) });
    return "error";
  });
  t.after(() => scheduler.stop()); scheduler.triggerJob("daily"); await until(() => !scheduler.listJobs().jobs[0]!.running);
  const history = () => fs.readdirSync(resolve(h.cwd, "history")).flatMap(name => fs.readFileSync(resolve(h.cwd, "history", name), "utf8").trim().split("\n"));
  assert.equal(history().length, 1); scheduler.resendDelivery("daily"); await until(() => !scheduler.listJobs().jobs[0]!.running);
  assert.equal(history().length, 1); assert.equal(scheduler.listJobs().jobs[0]!.lastDeliveryStatus, "delivered");
});

test("TTL expiry on disabled tick removes saved data; removed jobs prune orphan bodies", async t => {
  const h = scheduling(t, failedBefore); h.scheduler.triggerJob("daily"); await h.idle();
  h.config.cronEnabled = false; h.advance(CRON_DELIVERY_TTL_MS); h.scheduler.tick();
  assert.equal(h.scheduler.resendDelivery("daily"), "no_pending");
  h.scheduler.triggerJob("daily"); await h.idle();
  fs.writeFileSync(resolve(h.cwd, "schedules.json"), '{"version":1,"jobs":[]}');
  assert.equal(h.scheduler.resendDelivery("daily"), "missing"); assert.equal(h.store().list().length, 0);
});

test("externally corrupted delivery file is not overwritten by later writes", t => {
  const h = fixture(t), store = h.store(); store.set(h.record()); fs.writeFileSync(h.file, "PRIVATE_BROKEN");
  assert.equal(store.set(h.record({ deliveryStatus: "failed" })), false);
  assert.equal(store.isWritable(), false); assert.equal(fs.readFileSync(h.file, "utf8"), "PRIVATE_BROKEN");
});

for (const locale of ["en", "zh"] as const) test(`discard button and command are bilingual and never grant approval: ${locale}`, async t => {
  const h = telegramTask(t, locale);
  const scheduler = new CronScheduler(h.config, { runIsolatedTask: async () => h.result }, uncertain);
  h.ui.setCronScheduler(scheduler); t.after(() => scheduler.stop());
  const idle = () => until(() => !scheduler.listJobs().jobs[0]!.running);
  scheduler.triggerJob("daily"); await idle(); await h.message("/cron");
  assert.ok(card(h).text.includes("/cron resend daily")); assert.ok(card(h).text.includes(text(locale, "cronMayDuplicate")));
  await h.message("/cron show daily"); const show = card(h), button = show.keyboard.inline_keyboard[1]![1]!;
  assert.equal(button.text, text(locale, "cronDiscardButton")); await h.callback(button.callback_data, show.id);
  assert.equal(card(h).text, text(locale, "cronDeliveryDiscarded", { id: "daily" }));
  scheduler.triggerJob("daily"); await idle(); await h.message("/cron discard daily");
  assert.equal(card(h).text, text(locale, "cronDeliveryDiscarded", { id: "daily" }));
  assert.equal(scheduler.listJobs().jobs[0]!.approved, false); assert.equal(h.launches(), 0); assert.equal(fs.existsSync(h.stateFile), false);
});

test("delivery tokens have a 128-entry cap, expire after 10 minutes and clear on chat deletion", async t => {
  const h = telegramTask(t), scheduler = new CronScheduler(h.config, { runIsolatedTask: async () => h.result }, uncertain);
  t.after(() => scheduler.stop()); h.ui.setCronScheduler(scheduler);
  scheduler.triggerJob("daily"); await until(() => !scheduler.listJobs().jobs[0]!.running);
  let first!: ReturnType<typeof card>;
  for (let i = 0; i < 65; i++) { await h.message("/cron show daily"); if (!i) first = card(h); }
  await h.callback(first.keyboard.inline_keyboard[1]![1]!.callback_data, first.id);
  assert.ok(scheduler.listJobs().jobs[0]!.pendingDelivery);
  await h.message("/cron show daily"); const expired = card(h), now = Date.now(), clock = t.mock.method(Date, "now", () => now + 600001);
  await h.callback(expired.keyboard.inline_keyboard[1]![1]!.callback_data, expired.id); clock.mock.restore();
  assert.ok(scheduler.listJobs().jobs[0]!.pendingDelivery);
  await h.message("/cron show daily", 1, "private", 10); const deleted = card(h);
  await h.manager.deleteChat("1:10");
  await h.callback(deleted.keyboard.inline_keyboard[1]![1]!.callback_data, deleted.id, 1, undefined, 10);
  assert.ok(scheduler.listJobs().jobs[0]!.pendingDelivery);
  await h.message("/cron show daily", 1, "private", 11); const topic = card(h);
  await h.message("/topic delete", 1, "private", 11);
  await h.callback(topic.keyboard.inline_keyboard[1]![1]!.callback_data, topic.id, 1, undefined, 11);
  assert.ok(scheduler.listJobs().jobs[0]!.pendingDelivery);
});

test("chat deletion while sending a cron card cannot register fresh delivery tokens afterward", async t => {
  let deleteDuringSend: (() => Promise<void>) | undefined;
  const h = telegramTask(t, "en", async (method, payload) => {
    if (method === "sendMessage" && payload.message_thread_id === 10 && deleteDuringSend) {
      const fn = deleteDuringSend; deleteDuringSend = undefined; await fn();
    }
  });
  const scheduler = new CronScheduler(h.config, { runIsolatedTask: async () => h.result }, uncertain);
  t.after(() => scheduler.stop()); h.ui.setCronScheduler(scheduler);
  scheduler.triggerJob("daily"); await until(() => !scheduler.listJobs().jobs[0]!.running);
  deleteDuringSend = () => h.manager.deleteChat("1:10");
  await h.message("/cron show daily", 1, "private", 10); const show = card(h);
  await h.callback(show.keyboard.inline_keyboard[1]![1]!.callback_data, show.id, 1, undefined, 10);
  assert.ok(scheduler.listJobs().jobs[0]!.pendingDelivery); assert.equal(scheduler.listJobs().jobs[0]!.approved, false);
});

test("resend/discard do not flush already batched ordinary input", async t => {
  const h = mockTelegram(t, {}, "normal", { messageBatchMs: 60000 });
  const job = { id: "daily", everyMinutes: 1, prompt: "check" };
  fs.writeFileSync(resolve(h.cwd, "schedules.json"), JSON.stringify({ version: 1, jobs: [job] }));
  const scheduler = new CronScheduler({ ...h.config, allowedIds: new Set([1]), cronEnabled: false, cronMaxConcurrency: 1 },
    { runIsolatedTask: async () => ({ status: "ok", text: "done", cwd: h.cwd, durationMs: 1 }) }, failedBefore);
  t.after(() => scheduler.stop()); h.ui.setCronScheduler(scheduler);
  scheduler.triggerJob("daily"); await until(() => !scheduler.listJobs().jobs[0]!.running);
  await h.message("batched ordinary input"); const state = fs.readFileSync(h.stateFile);
  await h.message("/cron resend daily"); await until(() => !scheduler.listJobs().jobs[0]!.running);
  await h.message("/cron discard daily");
  assert.equal(h.launches(), 0); assert.equal(h.sent.length, 0); assert.deepEqual(fs.readFileSync(h.stateFile), state);
});

test("initial delivery is persisted already fenced; a failed settlement write cannot leave auto-replayable output", async t => {
  const original = CronDeliveryStore.prototype.set, persisted: string[] = [];
  t.mock.method(CronDeliveryStore.prototype, "set", function(this: CronDeliveryStore, record: PendingCronDelivery) {
    persisted.push(record.deliveryStatus);
    if (record.deliveryStatus === "uncertain") return false; // Simulate failure after Telegram was attempted.
    return original.call(this, record);
  });
  const h = scheduling(t, uncertain); h.scheduler.triggerJob("daily"); await h.idle();
  assert.deepEqual(persisted, ["delivering", "uncertain"]);
  const disk = JSON.parse(fs.readFileSync(h.file, "utf8")).deliveries.daily;
  assert.equal(disk.deliveryStatus, "delivering");
  const restarted = h.store().get("daily")!;
  assert.equal(restarted.deliveryStatus, "uncertain"); assert.equal(restarted.mayDuplicate, true);
  assert.equal(restarted.nextRetryAt, undefined);
});

for (const automatic of [false, true]) test(`resend never sends if its durable delivering fence fails (automatic=${automatic})`, async t => {
  let calls = 0;
  const h = scheduling(t, async (j, r, c) => { calls++; return failedBefore(j, r, c); });
  h.scheduler.triggerJob("daily"); await h.idle();
  const original = CronDeliveryStore.prototype.set;
  t.mock.method(CronDeliveryStore.prototype, "set", function(this: CronDeliveryStore, record: PendingCronDelivery) {
    if (record.deliveryStatus === "delivering") return false;
    return original.call(this, record);
  });
  if (automatic) { h.advance(60_000); h.scheduler.tick(); } else assert.equal(h.scheduler.resendDelivery("daily"), "state_invalid");
  await h.idle(); assert.equal(calls, 1); assert.equal(h.executions(), 1);
  assert.equal(h.store().get("daily")!.deliveryStatus, "failed");
  assert.equal(h.store().get("daily")!.autoRetries, 0);
});

for (const attempted of [false, true]) test(`shutdown abort before scheduler.stop() preserves recovery state (attempted=${attempted})`, async t => {
  let entered = false, release!: () => void;
  const gate = new Promise<void>(done => { release = done; }); t.after(() => release());
  const h = telegramTask(t, "en", async (method, payload) => {
    if (method === "sendMessage" && payload.message_thread_id === 22) { entered = true; await gate; }
  });
  let blocker!: Promise<unknown>;
  const blockerAbort = new AbortController();
  if (!attempted) {
    blocker = h.ui.deliverScheduledResult(h.job, h.result, { source: "scheduled", signal: blockerAbort.signal });
    await until(() => entered);
  }
  const scheduler = new CronScheduler(h.config, { runIsolatedTask: async () => h.result }, h.ui.deliverScheduledResult);
  t.after(() => scheduler.stop(20));
  scheduler.triggerJob("daily");
  if (attempted) await until(() => entered);
  else await until(() => h.ui.outputQueueStats().pending >= 2);
  // Mirror src/index.ts shutdown order: telegram.abortPendingOperations() runs before scheduler.stop().
  h.ui.abortPendingOperations();
  await scheduler.stop(200);
  if (blocker) { blockerAbort.abort(); release(); await blocker; }
  const saved = new CronDeliveryStore(h.stateFile).get("daily")!;
  assert.equal(saved.deliveryStatus, attempted ? "uncertain" : "pending");
  assert.equal(saved.mayDuplicate, attempted);
  assert.equal(scheduler.listJobs().jobs[0]!.lastExecStatus, "ok");
  assert.equal(scheduler.listJobs().jobs[0]!.lastDeliveryStatus, attempted ? "uncertain" : "pending");
});

for (const status of ["timeout", "error"] as const) test(`${status} delivery never persists raw partial output or sets textTruncated`, async t => {
  const h = telegramTask(t);
  h.result.status = status;
  h.result.text = "SECRET_PARTIAL_OUTPUT " + "x".repeat(MAX_CRON_DELIVERY_TEXT_BYTES + 100);
  const scheduler = new CronScheduler(h.config, { runIsolatedTask: async () => h.result }, failedBefore);
  t.after(() => scheduler.stop()); h.ui.setCronScheduler(scheduler);
  scheduler.triggerJob("daily"); await until(() => !scheduler.listJobs().jobs[0]!.running);
  const rawDisk = fs.readFileSync(resolve(dirname(h.stateFile), CRON_DELIVERIES_FILENAME), "utf8");
  assert.doesNotMatch(rawDisk, /SECRET_PARTIAL_OUTPUT/);
  const pending = scheduler.listJobs().jobs[0]!.pendingDelivery!;
  assert.equal(pending.textTruncated, false); assert.equal(pending.preview, "");
  await h.message("/cron show daily"); assert.doesNotMatch(card(h).text, /SECRET_PARTIAL_OUTPUT/);
});

test("approving ca: button keeps live cr: delivery buttons intact and clickable on the same card", async t => {
  const h = telegramTask(t);
  const scheduler = new CronScheduler(h.config, { runIsolatedTask: async () => h.result }, uncertain);
  t.after(() => scheduler.stop()); h.ui.setCronScheduler(scheduler);
  scheduler.triggerJob("daily"); await until(() => !scheduler.listJobs().jobs[0]!.running);
  await h.message("/cron show daily"); const show = card(h);
  const approve = show.keyboard.inline_keyboard[0]![0]!.callback_data;
  const discard = show.keyboard.inline_keyboard[1]![1]!.callback_data;
  await h.callback(approve, show.id);
  assert.equal(scheduler.listJobs().jobs[0]!.approved, true);
  const edit = h.calls.filter(c => c.method === "editMessageReplyMarkup").at(-1)!;
  const remaining = (edit.payload.reply_markup as Keyboard).inline_keyboard.flat().map(b => b.callback_data);
  assert.ok(remaining.includes(discard));
  await h.callback(discard, show.id);
  assert.equal(scheduler.listJobs().jobs[0]!.pendingDelivery, undefined);
});

test("saved text and preview preserve ZWJ compound emoji while stripping U+034F/U+2028/U+2029, and startup reconciles pending->uncertain", t => {
  const h = fixture(t);
  const record = createPendingDelivery(h.job, { ...h.result, text: "Team 👨‍👩‍👧‍👦\u034F\u2028ok\u2029!" }, "0123456789abcdef", "manual", EPOCH);
  assert.equal(record.text, "Team 👨‍👩‍👧‍👦ok!");
  const summary = deliverySummary(record);
  assert.ok(summary.preview.includes("👨‍👩‍👧‍👦"));
  assert.doesNotMatch(summary.preview, /[\u034F\u2028\u2029]/);
  // Crash window between deliveries.set("delivering") and CronStateStore.set("delivering"):
  const store = h.store();
  assert.equal(store.set({ ...record, deliveryStatus: "delivering" }), true);
  new CronStateStore(h.stateFile).set("daily", { lastRunId: record.runId, lastExecStatus: "ok", lastDeliveryStatus: "pending", lastStatus: "ok" });
  const scheduler = new CronScheduler(h.config, { runIsolatedTask: async () => h.result }, uncertain, { now: h.now });
  t.after(() => scheduler.stop());
  assert.equal(scheduler.listJobs().jobs[0]!.lastDeliveryStatus, "uncertain");
});


for (const original of [false, true, undefined]) for (const mode of ["manual", "automatic"] as const)
  for (const restart of original === undefined ? [true] : [false, true]) {
    test(`resend mirror policy is frozen: original=${original}, ${mode}, restart=${restart}`, async t => {
      const h = fixture(t), contexts: CronDeliveryContext[] = [], targets: CronJob[] = [];
      const originalJob = { ...h.job, mirrorToSession: original };
      fs.writeFileSync(resolve(h.cwd, "schedules.json"), JSON.stringify({ version: 1, jobs: [originalJob] }));
      let runs = 0, success = false;
      const manager = { runIsolatedTask: async () => { runs++; return h.result; } };
      const deliver: CronDelivery = async (job, result, context) => {
        contexts.push(context); targets.push(job);
        context.onOutcome?.({ delivered: success, mayDuplicate: false, archived: false }); return result.status;
      };
      let scheduler = new CronScheduler(h.config, manager, deliver, { now: h.now });
      t.after(() => scheduler.stop());
      assert.equal(scheduler.triggerJob("daily"), "started"); await until(() => !scheduler.listJobs().jobs[0]!.running);
      const data = JSON.parse(fs.readFileSync(h.file, "utf8"));
      assert.equal(data.deliveries.daily.mirrorToSession, original === true);
      if (original === undefined) { delete data.deliveries.daily.mirrorToSession; fs.writeFileSync(h.file, JSON.stringify(data)); }
      fs.writeFileSync(resolve(h.cwd, "schedules.json"), JSON.stringify({ version: 1, jobs: [{ ...h.job, mirrorToSession: original !== true }] }));
      if (restart) { await scheduler.stop(); scheduler = new CronScheduler(h.config, manager, deliver, { now: h.now }); }
      success = true;
      if (mode === "manual") assert.equal(scheduler.resendDelivery("daily"), "started");
      else { h.advance(60_000); scheduler.tick(); }
      await until(() => contexts.length === 2 && !scheduler.listJobs().jobs[0]!.running);
      assert.equal(contexts[1]!.mirrorToSession, original === true);
      assert.equal(targets[1]!.mirrorToSession, original === true);
      assert.equal(runs, 1); assert.equal(scheduler.listJobs().jobs[0]!.pendingDelivery, undefined);
    });
  }
