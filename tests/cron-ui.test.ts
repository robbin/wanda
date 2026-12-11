import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { CronScheduler, CronStateStore, SchedulesStore, jobDigest, type CronJob, type CronIncident, type CronJobState, type CronJobView } from "../src/bridge/cron/scheduler.js";
import { CronKvStore } from "../src/bridge/cron/kv.js";
import { CronDeliveryStore, createPendingDelivery } from "../src/bridge/cron/delivery.js";
import type { IsolatedTaskResult } from "../src/bridge/session/manager.js";
import { t as text, type Locale } from "../src/i18n.js";
import { formatCronElapsed } from "../src/telegram/cron-ui.js";
import { Watch } from "../src/bridge/session/watch.js";
import { mockTelegram } from "./telegram-helpers.js";
import { until } from "./helpers.js";
const sends = (h: ReturnType<typeof mockTelegram>) => h.calls.filter(c => c.method === "sendMessage");
const last = (h: ReturnType<typeof mockTelegram>) => String(sends(h).at(-1)?.payload.text);
function job(h: ReturnType<typeof mockTelegram>, overrides = {}): CronJob {
  return { id: "daily", name: "Daily", prompt: "check", enabled: true, cron: "* * * * *", mode: "full", heartbeat: false, timeoutSeconds: 300, chatId: 1, cwd: h.cwd, ...overrides };
}
function config(h: ReturnType<typeof mockTelegram>, jobs: unknown[]) {
  writeFileSync(resolve(h.cwd, "schedules.json"), JSON.stringify({ version: 1, jobs }));
}
const result = (h: ReturnType<typeof mockTelegram>, overrides: Partial<IsolatedTaskResult> = {}): IsolatedTaskResult => ({ status: "ok", text: "# News\n\n**Good**\n\n| Item | State |\n| --- | --- |\n| Bot | Ready |", cwd: h.cwd, sessionId: "temporary", durationMs: 1, ...overrides });
for (const locale of ["en", "zh"] as const) test("cron bilingual local reads, atomic controls, paused manual runs and cancel: " + locale, async t => {
  const h = mockTelegram(t, {}, "normal", { languageCode: locale, locale, messageBatchMs: 60000 });
  let executions = 0;
  const scheduler = new CronScheduler({ ...h.config, allowedIds: new Set([1]), cronEnabled: false, cronMaxConcurrency: 1 }, {
    runIsolatedTask: async options => { executions++; await new Promise<void>(done => options.signal!.addEventListener("abort", () => done(), { once: true })); return result(h, { status: "cancelled" }); },
  }, h.ui.deliverScheduledResult);
  t.after(() => scheduler.stop()); h.ui.setCronScheduler(scheduler);
  await h.message("pending ordinary input"); await h.message("/cron", 1, "private", 10);
  assert.ok(last(h).includes(text(locale, "cronEmpty"))); assert.ok(last(h).includes(text(locale, "cronPaused")));
  config(h, [job(h, { threadId: 22, prompt: "password=hidden-value\n/Users/private/file\n" + "preview ".repeat(500) })]);
  // Existing pending input wrote locale; cron itself must not touch the persisted bytes.
  const state = readFileSync(h.stateFile);
  await h.message("/cron show daily", 1, "private", 10); assert.match(last(h), /SHA-256: [a-f0-9]{64}(?![a-f0-9])/);
  assert.doesNotMatch(last(h), /hidden-value|\/Users\/private/); assert.deepEqual(readFileSync(h.stateFile), state);
  assert.equal(h.launches(), 0); assert.equal(h.sent.length, 0);
  const digest = jobDigest(scheduler.listJobs().jobs[0]!);
  for (const invalid of ["", digest.slice(0, 8), digest.slice(0, 32), digest.slice(0, 63), digest + "0", "z".repeat(64)]) {
    await h.message("/cron approve daily" + (invalid ? " " + invalid : ""));
    assert.equal(last(h), text(locale, "cronFingerprintRequired", { id: "daily" }));
    assert.equal(scheduler.listJobs().jobs[0]!.approved, false);
  }
  await h.message("/cron off daily"); assert.equal(last(h), text(locale, "cronOff", { id: "daily" }));
  await h.message("/cron on daily"); assert.ok(last(h).includes(text(locale, "cronOn", { id: "daily" })));
  assert.ok(last(h).includes(text(locale, "cronApprovalHint", { id: "daily" })));
  assert.equal(scheduler.listJobs().jobs[0]!.approved, false);
  await h.message("/cron off daily"); await h.message("/cron approve daily " + jobDigest(scheduler.listJobs().jobs[0]!));
  assert.ok(last(h).includes(text(locale, "cronApprovalSaved", { id: "daily" })));
  assert.ok(last(h).includes(text(locale, "cronFullApproved")));
  assert.ok(last(h).includes(text(locale, "cronEnableHint", { id: "daily" })));
  assert.equal(scheduler.listJobs().jobs[0]!.approved, true);
  await h.message("/cron on daily"); assert.equal(last(h), text(locale, "cronOn", { id: "daily" }));
  await h.message("/cron run daily"); assert.equal(last(h), text(locale, "cronStarted", { id: "daily" })); await until(() => executions === 1);
  await h.message("/cron run daily"); assert.equal(last(h), text(locale, "cronBusy"));
  await h.message("/cron cancel daily"); assert.equal(last(h), text(locale, "cronCancelled", { id: "daily" }));
  await until(() => !scheduler.listJobs().jobs[0]!.running);
  await h.message("/cron cancel daily"); assert.equal(last(h), text(locale, "cronNotRunning"));
  await h.message("/cron show unknown"); assert.equal(last(h), text(locale, "cronMissing"));
  await h.message("/cron what"); assert.equal(last(h), text(locale, "cronUsage"));
  writeFileSync(resolve(h.cwd, "schedules.json"), "broken"); await h.message("/cron"); assert.ok(last(h).includes(text(locale, "cronInvalid")));
  assert.equal(h.launches(), 0); assert.equal(h.sent.length, 0); assert.deepEqual(readFileSync(h.stateFile), state);
});
test("cron elapsed formatting floors milliseconds and includes hours, minutes and seconds", () => {
  for (const [ms, expected] of [[0, "0s"], [999, "0s"], [45_999, "45s"], [60_000, "1m 0s"], [252_999, "4m 12s"], [3_600_000, "1h 0m 0s"], [3_723_999, "1h 2m 3s"]] as const)
    assert.equal(formatCronElapsed(ms), expected);
});

const activeStart = "2026-01-02T12:00:00.000Z";
const cancelledHistory: CronJobState = {
  lastRunId: "0123456789abcdef", lastRunAt: "2026-01-01T10:00:00.000Z", lastFinishedAt: "2026-01-01T10:01:00.000Z",
  lastStatus: "cancelled", lastExecStatus: "cancelled", lastDeliveryStatus: "cancelled",
};
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
function cronView(scheduler: CronScheduler, id = "daily"): CronJobView {
  const found = scheduler.getJob(id); assert.equal(found.kind, "ok");
  if (found.kind !== "ok") throw new Error("missing fixture job");
  return found.job;
}
async function checkCronViews(h: ReturnType<typeof mockTelegram>, id: string, check: (entry: string) => void) {
  for (const command of ["/cron", `/cron show ${id}`]) {
    const before = sends(h).length; await h.message(command);
    const body = sends(h).slice(before).map(c => c.payload.text).join("\n");
    assert.doesNotMatch(body, /undefined|NaN/);
    const entry = body.split("\n\n").find(part => part.startsWith(id + " · "));
    assert.ok(entry, command); check(entry);
  }
}
function assertActiveEntry(body: string, locale: Locale, view: CronJobView, elapsed: string, history: boolean) {
  const keys = { running: "cronCurrentRunning", queued: "cronCurrentQueued", resending: "cronCurrentResending", delivering: "cronCurrentDelivering" } as const;
  assert.ok(view.activeKind); assert.ok(view.activeStartedAt); assert.ok(view.nextRunAt);
  assert.ok(body.includes(text(locale, keys[view.activeKind], { started: view.activeStartedAt, elapsed, next: view.nextRunAt })));
  // Preserve the original three-line header in both commands, including the target and rule.
  const header = text(locale, "cronEntry", {
    id: view.id, name: view.name, state: text(locale, view.running ? "running" : "cronQueued"), approval: text(locale, "cronApproved"),
    rule: view.cron!, mode: view.mode, chat: view.chatId, thread: text(locale, "mainChat"), last: "", status: "", next: "",
  }).split("\n").slice(0, 3).join("\n");
  assert.ok(body.startsWith(header + "\n"));
  assert.ok(!body.includes(`${view.activeStartedAt}（cancelled）`));
  assert.ok(!body.includes(`${view.activeStartedAt} (cancelled)`));
  assert.ok(!body.split("\n").some(line => /^(Execution:|执行：)/.test(line)));
  const historyLines = body.split("\n").filter(line => /^(Last completed:|上次完成：)/.test(line));
  assert.equal(historyLines.length, history ? 1 : 0);
  if (history) assert.equal(historyLines[0], text(locale, "cronLastCompleted", {
    finished: view.lastFinishedAt ?? text(locale, "none"), exec: view.lastExecStatus ?? view.lastStatus ?? text(locale, "none"),
    delivery: view.lastDeliveryStatus ?? view.lastStatus ?? text(locale, "none"),
  }));
}
function assertIdleEntry(body: string, locale: Locale, view: CronJobView) {
  assert.equal(view.activeKind, undefined); assert.equal(view.activeStartedAt, undefined); assert.equal(view.activeElapsedMs, undefined);
  assert.equal(body, text(locale, "cronEntry", {
    id: view.id, name: view.name, state: text(locale, "cronEnabled"), approval: text(locale, "cronApproved"),
    rule: view.cron!, mode: view.mode, chat: view.chatId, thread: text(locale, "mainChat"),
    last: view.lastRunAt ?? text(locale, "none"), status: view.lastStatus ?? text(locale, "none"), next: view.nextRunAt!,
  }) + "\n" + text(locale, "cronExecDelivery", {
    exec: view.lastExecStatus ?? view.lastStatus ?? text(locale, "none"), delivery: view.lastDeliveryStatus ?? view.lastStatus ?? text(locale, "none"),
  }));
}

for (const locale of ["en", "zh"] as const) for (const historyKind of ["cancelled", "legacy", "first"] as const)
  test(`cron list/show separate current execution, delivery and idle history: ${locale}/${historyKind}`, async t => {
    const h = mockTelegram(t, {}, "normal", { locale, languageCode: locale }); config(h, [job(h)]);
    const history = historyKind === "cancelled" ? cancelledHistory : historyKind === "legacy" ? { lastStatus: "cancelled" as const } : {};
    assert.ok(new CronStateStore(h.stateFile).set("daily", history));
    let now = Date.parse(activeStart), deliveredRunId: string | undefined;
    const execution = deferred<IsolatedTaskResult>(), delivery = deferred<"ok">();
    const scheduler = new CronScheduler({ ...h.config, allowedIds: new Set([1]), cronEnabled: true, cronMaxConcurrency: 1 }, {
      runIsolatedTask: () => execution.promise,
    }, (_job, _result, context) => { deliveredRunId = context.runId; return delivery.promise; }, { now: () => new Date(now) });
    t.after(async () => { execution.resolve(result(h)); delivery.resolve("ok"); await scheduler.stop(); });
    h.ui.setCronScheduler(scheduler); assert.equal(scheduler.approveJob("daily", jobDigest(job(h))).kind, "ok");
    await h.message("/cron run daily"); assert.equal(last(h), text(locale, "cronStarted", { id: "daily" }));
    assert.equal(cronView(scheduler).activeStartedAt, activeStart);
    now += 252_999;
    let view = cronView(scheduler);
    assert.equal(view.activeKind, "running"); assert.equal(view.activeElapsedMs, 252_999);
    assert.equal(view.lastRunAt, activeStart); assert.equal(view.lastFinishedAt, history.lastFinishedAt);
    await checkCronViews(h, "daily", body => assertActiveEntry(body, locale, view, "4m 12s", historyKind !== "first"));
    execution.resolve(result(h));
    await until(() => deliveredRunId !== undefined);
    view = cronView(scheduler);
    assert.equal(view.activeKind, "delivering"); assert.equal(view.lastRunId, deliveredRunId);
    assert.equal(view.lastExecStatus, "ok"); assert.equal(view.lastDeliveryStatus, "delivering");
    assert.equal(view.activeStartedAt, activeStart);
    await checkCronViews(h, "daily", body => assertActiveEntry(body, locale, view, "4m 12s", false));
    delivery.resolve("ok"); await until(() => !cronView(scheduler).running);
    view = cronView(scheduler);
    await checkCronViews(h, "daily", body => assertIdleEntry(body, locale, view));
  });

for (const locale of ["en", "zh"] as const) test("cron list/show queued history uses completion time, not acceptance time: " + locale, async t => {
  const h = mockTelegram(t, {}, "normal", { locale, languageCode: locale });
  config(h, [job(h, { id: "blocker" }), job(h)]);
  assert.ok(new CronStateStore(h.stateFile).set("daily", cancelledHistory));
  let now = Date.parse(activeStart);
  const blocker = deferred<IsolatedTaskResult>(), execution = deferred<IsolatedTaskResult>();
  const scheduler = new CronScheduler({ ...h.config, allowedIds: new Set([1]), cronEnabled: true, cronMaxConcurrency: 1 }, {
    runIsolatedTask: options => options.id === "blocker" ? blocker.promise : execution.promise,
  }, async (_job, output) => output.status, { now: () => new Date(now) });
  t.after(async () => { blocker.resolve(result(h)); execution.resolve(result(h)); await scheduler.stop(); });
  h.ui.setCronScheduler(scheduler);
  for (const view of scheduler.listJobs().jobs) assert.equal(scheduler.approveJob(view.id, jobDigest(view)).kind, "ok");
  await h.message("/cron run blocker"); now += 1000;
  await h.message("/cron run daily");
  const queuedAt = new Date(now).toISOString(); now += 252_000;
  let view = cronView(scheduler);
  assert.equal(view.running, false); assert.equal(view.queued, true); assert.equal(view.activeKind, "queued");
  assert.equal(view.activeStartedAt, queuedAt); assert.equal(view.activeElapsedMs, 252_000);
  assert.equal(view.lastRunAt, queuedAt); assert.equal(view.lastFinishedAt, cancelledHistory.lastFinishedAt);
  await checkCronViews(h, "daily", body => assertActiveEntry(body, locale, view, "4m 12s", true));
  blocker.resolve(result(h, { status: "cancelled" })); await until(() => cronView(scheduler).running);
  view = cronView(scheduler);
  assert.equal(view.activeKind, "running"); assert.equal(view.queued, false);
  assert.equal(view.activeStartedAt, new Date(now).toISOString()); assert.equal(view.activeElapsedMs, 0);
  assert.equal(view.lastRunAt, queuedAt);
  await checkCronViews(h, "daily", body => assertActiveEntry(body, locale, view, "0s", true));
  execution.resolve(result(h)); await until(() => !cronView(scheduler).running);
  view = cronView(scheduler);
  await checkCronViews(h, "daily", body => assertIdleEntry(body, locale, view));
});

for (const locale of ["en", "zh"] as const) test("cron list/show resend has its own synchronous start and elapsed time: " + locale, async t => {
  const h = mockTelegram(t, {}, "normal", { locale, languageCode: locale }); config(h, [job(h)]);
  let now = Date.parse(activeStart);
  const old = { ...cancelledHistory, lastExecStatus: "ok" as const };
  assert.ok(new CronStateStore(h.stateFile).set("daily", old));
  assert.ok(new CronDeliveryStore(h.stateFile, () => now).set(createPendingDelivery(job(h), result(h), old.lastRunId!, "manual", now - 60_000)));
  const delivery = deferred<"ok">(); let attempts = 0;
  const scheduler = new CronScheduler({ ...h.config, allowedIds: new Set([1]), cronEnabled: true, cronMaxConcurrency: 1 }, {
    runIsolatedTask: async () => { assert.fail("resend must not execute the task"); },
  }, () => { attempts++; return delivery.promise; }, { now: () => new Date(now) });
  t.after(async () => { delivery.resolve("ok"); await scheduler.stop(); });
  h.ui.setCronScheduler(scheduler); assert.equal(scheduler.approveJob("daily", jobDigest(job(h))).kind, "ok");
  assert.equal(scheduler.resendDelivery("daily"), "started");
  let view = cronView(scheduler);
  assert.equal(attempts, 0); assert.equal(view.running, true); assert.equal(view.queued, false);
  assert.equal(view.activeKind, "resending"); assert.equal(view.activeStartedAt, activeStart); assert.equal(view.activeElapsedMs, 0);
  await until(() => attempts === 1); now += 45_999;
  view = cronView(scheduler);
  assert.equal(view.activeElapsedMs, 45_999); assert.equal(view.lastRunAt, old.lastRunAt);
  await checkCronViews(h, "daily", body => assertActiveEntry(body, locale, view, "45s", true));
  delivery.resolve("ok"); await until(() => !cronView(scheduler).running);
  view = cronView(scheduler);
  await checkCronViews(h, "daily", body => assertIdleEntry(body, locale, view));
});

for (const locale of ["en", "zh"] as const) test("cron approval UI rejects corrupt state and unauthorized senders: " + locale, async t => {
  const h = mockTelegram(t, {}, "normal", { locale }); config(h, [job(h)]);
  // Isolated fixture only; never touch real host state.
  mkdirSync(resolve(h.stateFile, ".."), { recursive: true });
  writeFileSync(resolve(h.stateFile, "..", "cron-state.json"), "corrupt");
  const scheduler = new CronScheduler({ ...h.config, allowedIds: new Set([1]), cronEnabled: true, cronMaxConcurrency: 1 }, h.manager, h.ui.deliverScheduledResult);
  t.after(() => scheduler.stop()); h.ui.setCronScheduler(scheduler);
  await h.message("/cron show daily");
  assert.ok(last(h).includes(text(locale, "cronPendingApproval")));
  assert.ok(last(h).includes("/cron approve daily"));
  await h.message("/cron approve daily", 999); assert.equal(scheduler.listJobs().jobs[0]!.approved, false);
  await h.message("/cron approve daily " + jobDigest(scheduler.listJobs().jobs[0]!)); assert.equal(last(h), text(locale, "cronStateInvalid"));
  assert.equal(readFileSync(resolve(h.stateFile, "..", "cron-state.json"), "utf8"), "corrupt");
  assert.equal(h.launches(), 0);
});
test("fresh /cron and show do not write chat state, start ACP, flush inbound or invalidate recovery", async t => {
  t.mock.method(Watch.prototype, "start", () => {});
  const h = mockTelegram(t, {}, "normal", { stallRecoveryEnabled: true, stallTimeoutMs: 60000 });
  config(h, [job(h)]);
  const scheduler = new CronScheduler({ ...h.config, allowedIds: new Set([1]), cronEnabled: true, cronMaxConcurrency: 1 }, h.manager, h.ui.deliverScheduledResult);
  t.after(() => scheduler.stop()); h.ui.setCronScheduler(scheduler);
  await h.message("/cron"); await h.message("/cron show daily");
  assert.equal(existsSync(h.stateFile), false); assert.equal(h.launches(), 0);
  assert.equal(await h.manager.nativeCommand("1", "/CRON run daily"), false);
  await h.message("silent-hold");
  const snapshot = h.manager.snapshot("1"), turn = snapshot.turn!, watch = h.manager["watch"], entry = watch["entries"].get(turn.sessionId)!;
  const state = readFileSync(h.stateFile), activity = entry.activity, sent = h.sent.length;
  await h.message("/cron"); await h.message("/cron show daily");
  assert.equal(entry.activity, activity); assert.equal(entry.recoverySuspended, false); assert.equal(h.manager.snapshot("1").turn, turn);
  assert.equal(h.sent.length, sent); assert.deepEqual(readFileSync(h.stateFile), state);
});
for (const source of ["scheduled", "manual"] as const) test("scheduled Markdown/table/files retain scheduled origin: " + source, async t => {
  const h = mockTelegram(t, {}, "normal"); writeFileSync(resolve(h.other, "report.txt"), "final report");
  const output = result(h, { cwd: h.other, text: result(h).text + "\n[[send-file: report.txt | Report]]" });
  assert.equal(await h.ui.deliverScheduledResult(job(h, { threadId: 22 }), output, { source, signal: new AbortController().signal }), "ok");
  assert.ok(sends(h).every(c => c.payload.message_thread_id === 22)); assert.ok(sends(h).some(c => c.payload.parse_mode === "HTML"));
  assert.ok(h.calls.some(c => c.method === "sendDocument" && c.payload.message_thread_id === 22));
  assert.doesNotMatch(JSON.stringify(sends(h)), /send-file:/);
  const dir = resolve(h.cwd, "history"), archive = JSON.parse(readFileSync(resolve(dir, readdirSync(dir)[0]!), "utf8").trim());
  assert.equal(archive.kind, "scheduled"); assert.equal(archive.origin, "scheduled"); assert.equal(archive.v, 2); assert.ok(archive.id);
  assert.equal(archive.chatKey, "1:22"); assert.equal(archive.threadId, 22);
  assert.equal(archive.sessionId, "temporary"); assert.equal(archive.cwd, h.other); assert.match(archive.text, /^\[cron: daily\]/);
  assert.equal(h.launches(), 0); assert.equal(existsSync(h.stateFile), false);
});
for (const locale of ["en", "zh"] as const) test("heartbeat silence, manual notice, sanitized failure and archive opt-out: " + locale, async t => {
  const h = mockTelegram(t, {}, "normal", { locale, historyArchiveEnabled: false });
  const silent = result(h, { status: "silent", text: "[[NO_NOTIFY]]" });
  assert.equal(await h.ui.deliverScheduledResult(job(h), silent, { source: "scheduled", signal: new AbortController().signal }), "silent"); assert.equal(h.calls.length, 0);
  await h.ui.deliverScheduledResult(job(h), silent, { source: "manual", sourceChatKey: "1:10", signal: new AbortController().signal });
  assert.equal(last(h), text(locale, "cronSilent", { name: "Daily" })); assert.equal(sends(h).at(-1)!.payload.message_thread_id, 10);
  for (const status of ["timeout", "error"] as const) {
    await h.ui.deliverScheduledResult(job(h, { threadId: 22 }), result(h, { status, text: "/Users/private/token=do-not-show" }), { source: "scheduled", signal: new AbortController().signal });
    assert.equal(last(h), text(locale, status === "timeout" ? "cronTimeout" : "cronError", { name: "Daily" }));
  }
  await h.ui.deliverScheduledResult(job(h), result(h), { source: "scheduled", signal: new AbortController().signal }); assert.equal(existsSync(resolve(h.cwd, "history")), false);
});
for (const locale of ["en", "zh"] as const) test("empty scheduled output uses a completion notice rather than zero files: " + locale, async t => {
  const h = mockTelegram(t, {}, "normal", { locale });
  for (const body of ["", " \n\t "]) {
    assert.equal(await h.ui.deliverScheduledResult(job(h), result(h, { text: body }), { source: "scheduled", signal: new AbortController().signal }), "ok");
    assert.ok(last(h).includes(text(locale, "cronEmptyOutput")));
    assert.ok(!last(h).includes(text(locale, "outboundCompleted", { count: 0 })));
  }
  assert.equal(existsSync(resolve(h.cwd, "history")), false);
  assert.ok(h.calls.every(c => c.method === "sendMessage"));
});
for (const locale of ["en", "zh"] as const) test("cron redaction preserves slash phrases while hiding path tokens: " + locale, async t => {
  const h = mockTelegram(t, {}, "normal", { locale }), name = "早/晚报 CPU/内存 A/B 测试";
  const paths = ["/Users/private/file", "~/.ssh/id_rsa", "C:\\private\\file"];
  const prefixes = ["", "prefix ", '"', "'", "(", "[", "path=", "path:"];
  config(h, [job(h, { name, prompt: name + "\n" + paths.flatMap(path => prefixes.map(prefix => prefix + path)).join("\n") })]);
  const scheduler = new CronScheduler({ ...h.config, allowedIds: new Set([1]), cronEnabled: false, cronMaxConcurrency: 1 }, h.manager, h.ui.deliverScheduledResult);
  t.after(() => scheduler.stop()); h.ui.setCronScheduler(scheduler);
  await h.message("/cron"); assert.ok(last(h).includes(name));
  await h.message("/cron show daily"); assert.ok(last(h).includes(name));
  for (const path of paths) assert.ok(!last(h).includes(path), path);
  for (const prefix of prefixes) assert.ok(last(h).includes(prefix + "[path hidden]"), prefix);
  assert.equal(h.launches(), 0); assert.equal(existsSync(h.stateFile), false);
  await h.ui.deliverScheduledResult(job(h, { name }), result(h, { text: "done" }), { source: "scheduled", signal: new AbortController().signal });
  assert.ok(last(h).includes(name));
});
test("deleted topic and Telegram topic_not_found stop delivery without main-chat fallback", async t => {
  const h = mockTelegram(t, {}, "normal", { hasTopicsEnabled: true, api: (method, payload) => {
    if (method === "sendMessage" && payload.message_thread_id === 22) throw { error_code: 400, description: "Bad Request: message thread not found" };
  } });
  await h.message("/topic delete", 1, "private", 10); const count = h.calls.length;
  assert.equal(await h.ui.deliverScheduledResult(job(h, { threadId: 10 }), result(h), { source: "scheduled", signal: new AbortController().signal }), "topic_not_found"); assert.equal(h.calls.length, count);
  assert.equal(await h.ui.deliverScheduledResult(job(h, { threadId: 22 }), result(h), { source: "scheduled", signal: new AbortController().signal }), "topic_not_found");
  assert.ok(sends(h).every(c => c.payload.message_thread_id === 22)); assert.equal(existsSync(resolve(h.cwd, "history")), false);
});
test("file-only result reports completion; topic disappearance during upload returns topic_not_found", async t => {
  const h = mockTelegram(t, {}, "normal", { api: method => { if (method === "sendDocument") throw { error_code: 400, description: "Bad Request: message thread not found" }; } });
  writeFileSync(resolve(h.cwd, "report.txt"), "report");
  const status = await h.ui.deliverScheduledResult(job(h, { threadId: 33 }), result(h, { text: "[[send-file: report.txt]]" }), { source: "scheduled", signal: new AbortController().signal });
  assert.equal(status, "topic_not_found"); assert.ok(sends(h).every(c => c.payload.message_thread_id === 33));
  assert.equal(existsSync(resolve(h.cwd, "history")), false);
});
test("scheduler successful manual run asynchronously delivers configured destination", async t => {
  const h = mockTelegram(t, {}, "normal"); config(h, [job(h, { threadId: 22 })]);
  const scheduler = new CronScheduler({ ...h.config, allowedIds: new Set([1]), cronEnabled: false, cronMaxConcurrency: 1 }, { runIsolatedTask: async () => result(h) }, h.ui.deliverScheduledResult);
  t.after(() => scheduler.stop()); h.ui.setCronScheduler(scheduler);
  await h.message("/cron run daily", 1, "private", 10); await until(() => scheduler.listJobs().jobs[0]?.lastStatus === "ok");
  assert.ok(sends(h).some(c => c.payload.message_thread_id === 10)); assert.ok(sends(h).some(c => c.payload.message_thread_id === 22));
  const store = new SchedulesStore({ ...h.manager.memoryOptions(), allowedIds: new Set([1]) }); assert.equal(store.read().kind, "ok");
});

for (const approval of ["button", "digest"] as const) test("review A cannot approve changed B; fresh snapshot approves via " + approval, async t => {
  const h = mockTelegram(t, {}, "normal", { locale: "en", hasTopicsEnabled: true });
  config(h, [job(h, { mode: "plan", prompt: "reviewed A " + "text ".repeat(900) + "END_OF_DEFINITION" })]);
  let executions = 0;
  const scheduler = new CronScheduler({ ...h.config, allowedIds: new Set([1]), cronEnabled: true, cronMaxConcurrency: 1 }, {
    runIsolatedTask: async () => { executions++; return result(h); },
  }, h.ui.deliverScheduledResult);
  t.after(() => scheduler.stop()); h.ui.setCronScheduler(scheduler);
  const card = () => ({
    token: (sends(h).at(-1)!.payload.reply_markup as { inline_keyboard: { callback_data: string }[][] }).inline_keyboard[0]![0]!.callback_data,
    messageId: h.lastId(), digest: /SHA-256: ([a-f0-9]{64})(?![a-f0-9])/.exec(last(h))![1]!,
  });
  await h.message("/cron show daily", 1, "private", 10); const a = card();
  assert.match(a.token, /^ca:[a-f0-9]{8}$/); assert.match(last(h), /END_OF_DEFINITION/);
  assert.match(sends(h).map(c => c.payload.text).join("\n"), /"mode": "plan"/);
  config(h, [job(h, { mode: "full", prompt: "unreviewed B" })]);
  await h.message("/cron approve daily", 1, "private", 10);
  assert.equal(last(h), text("en", "cronFingerprintRequired", { id: "daily" }));
  await h.message("/cron approve daily " + a.digest, 1, "private", 10);
  assert.equal(last(h), text("en", "cronDigestMismatch", { id: "daily" }));
  await h.callback(a.token, a.messageId, 1, undefined, 10);
  assert.equal(last(h), text("en", "cronDigestMismatch", { id: "daily" }));
  scheduler.tick(); assert.equal(executions, 0); assert.equal(scheduler.listJobs().jobs[0]!.approved, false);
  await h.message("/cron show daily", 1, "private", 10); const b = card();
  assert.notEqual(a.digest, b.digest);
  // Neither cross-topic nor forged message callbacks may consume the authentic token.
  await h.callback(b.token, b.messageId, 1, undefined, 22);
  await h.callback(b.token, b.messageId + 1, 1, undefined, 10);
  assert.equal(scheduler.listJobs().jobs[0]!.approved, false);
  if (approval === "button") await Promise.all([h.callback(b.token, b.messageId, 1, "first", 10), h.callback(b.token, b.messageId, 1, "duplicate", 10)]);
  else await h.message("/cron approve daily " + b.digest.toUpperCase(), 1, "private", 10);
  assert.equal(scheduler.listJobs().jobs[0]!.approved, true);
  assert.equal(scheduler.listJobs().jobs[0]!.approvedDigest, jobDigest(scheduler.listJobs().jobs[0]!));
  scheduler.tick(); await until(() => executions === 1);
});
test("cron confirmation expires, is bounded to 128 and is removed on topic deletion", async t => {
  const h = mockTelegram(t, {}, "normal", { locale: "en", hasTopicsEnabled: true });
  config(h, [job(h)]);
  const scheduler = new CronScheduler({ ...h.config, allowedIds: new Set([1]), cronEnabled: false, cronMaxConcurrency: 1 }, h.manager, h.ui.deliverScheduledResult);
  t.after(() => scheduler.stop()); h.ui.setCronScheduler(scheduler);
  const cards: Array<{ token: string; messageId: number }> = [];
  for (let i = 0; i < 129; i++) {
    await h.message("/cron show daily", 1, "private", 10);
    cards.push({ token: (sends(h).at(-1)!.payload.reply_markup as { inline_keyboard: { callback_data: string }[][] }).inline_keyboard[0]![0]!.callback_data, messageId: h.lastId() });
  }
  const first = cards[0]!, latest = cards.at(-1)!;
  await h.callback(first.token, first.messageId, 1, undefined, 10);
  assert.equal(scheduler.listJobs().jobs[0]!.approved, false);
  const now = Date.now(), clock = t.mock.method(Date, "now", () => now + 600001);
  await h.callback(latest.token, latest.messageId, 1, undefined, 10);
  assert.equal(scheduler.listJobs().jobs[0]!.approved, false); clock.mock.restore();
  await h.message("/cron show daily", 1, "private", 10);
  const token = (sends(h).at(-1)!.payload.reply_markup as { inline_keyboard: { callback_data: string }[][] }).inline_keyboard[0]![0]!.callback_data, messageId = h.lastId();
  await h.message("/topic delete", 1, "private", 10);
  await h.callback(token, messageId, 1, undefined, 10);
  assert.equal(scheduler.listJobs().jobs[0]!.approved, false);
});

const incident = (overrides: Partial<CronIncident> = {}): CronIncident => ({
  signature: "agent:error", count: 3, acked: false,
  firstSeenAt: "2026-01-01T00:00:00.000Z", lastSeenAt: "2026-01-01T00:02:00.000Z", ...overrides,
});
function localScheduler(t: TestContext, h: ReturnType<typeof mockTelegram>, current?: CronIncident) {
  if (current) assert.equal(new CronStateStore(h.stateFile).set("daily", { incident: current }), true);
  const scheduler = new CronScheduler({ ...h.config, allowedIds: new Set([1]), cronEnabled: false, cronMaxConcurrency: 1 }, h.manager, h.ui.deliverScheduledResult);
  t.after(() => scheduler.stop()); h.ui.setCronScheduler(scheduler); return scheduler;
}
function cronCard(h: ReturnType<typeof mockTelegram>) {
  const buttons = (sends(h).at(-1)?.payload.reply_markup as { inline_keyboard?: { text: string; callback_data: string }[][] } | undefined)?.inline_keyboard?.flat() ?? [];
  return { id: h.lastId(), buttons, token: buttons.find(b => b.callback_data.startsWith("ci:"))?.callback_data ?? "" };
}
const answer = (h: ReturnType<typeof mockTelegram>) => h.calls.filter(c => c.method === "answerCallbackQuery").at(-1)?.payload.text;
const edits = (h: ReturnType<typeof mockTelegram>) => h.calls.filter(c => c.method === "editMessageText" || c.method === "editMessageReplyMarkup");

for (const locale of ["en", "zh"] as const) test("cron list/show quota, new definition fields and local script authorization: " + locale, async t => {
  const h = mockTelegram(t, {}, "normal", { locale, languageCode: locale });
  const preflight = { command: "/Users/private/check.sh", args: ["--token", "split-secret", "password=inline-secret", "C:\\private\\config", "https://private.invalid/url", "ok\u202etext"], timeoutSeconds: 12, noAgent: true };
  config(h, [job(h, { preflight, contextFrom: ["upstream"], mirrorToSession: false }), job(h, { id: "upstream" })]);
  const state = new CronStateStore(h.stateFile), untilAt = new Date(Date.now() + 600000).toISOString();
  assert.ok(state.set("daily", { incident: incident() }));
  assert.ok(state.setQuotaBackoff({ until: untilAt, reason: "rate_limited", consecutive: 2, updatedAt: new Date().toISOString() }));
  assert.ok(new CronKvStore(h.stateFile).applyPatch("daily", { set: { cursor: "next" } }));
  const scheduler = localScheduler(t, h);
  await h.message("/cron");
  for (const expected of [text(locale, "cronKvCount", { count: 1 }), text(locale, "cronIncidentSignature", { signature: "agent:error" }),
    text(locale, "cronIncidentCount", { count: 3 }), text(locale, "cronIncidentActive"), "/cron ack daily", untilAt, text(locale, "cronQuotaRateLimited")]) assert.ok(last(h).includes(expected), expected);
  scheduler["state"].setQuotaBackoff({ until: untilAt, reason: "overloaded", consecutive: 2, updatedAt: new Date().toISOString() });
  await h.message("/cron"); assert.ok(last(h).includes(text(locale, "cronQuotaOverloaded")));
  scheduler["state"].setQuotaBackoff({ until: "2020-01-01T00:00:00Z", reason: "overloaded", consecutive: 2, updatedAt: "2020-01-01T00:00:00Z" });
  await h.message("/cron"); assert.ok(!last(h).includes(text(locale, "cronQuotaOverloaded")));
  await h.message("/cron show daily");
  const details = last(h), card = cronCard(h);
  for (const expected of ['"preflight"', '"command"', '"args"', '"timeoutSeconds": 12', '"noAgent": true', '"contextFrom"', '"upstream"', '"mirrorToSession": false', "oktext",
    text(locale, "cronPreflightApprovalHint"), text(locale, "cronKvHint", { id: "daily" }), text(locale, "cronIncidentTimes", { first: incident().firstSeenAt, last: incident().lastSeenAt })]) assert.ok(details.includes(expected), expected);
  assert.doesNotMatch(details, /split-secret|inline-secret|\/Users\/private|C:\\\\private|private.invalid|\u202e/);
  assert.equal(card.buttons.find(b => b.callback_data.startsWith("ci:"))?.text, text(locale, "cronIncidentMuteButton"));
  assert.equal(existsSync(h.stateFile), false);
  await h.callback(card.buttons.find(b => b.callback_data.startsWith("ca:"))!.callback_data, card.id);
  assert.ok(last(h).includes(text(locale, "cronPreflightApproved"))); assert.ok(last(h).includes(text(locale, "cronFullApproved")));
  // Approval updates must retain the independent incident button until ci retires the card.
  assert.ok(JSON.stringify(edits(h).at(-1)?.payload.reply_markup).includes(card.token));
  await h.message("/cron approve daily " + jobDigest(scheduler.listJobs().jobs[0]!));
  assert.ok(last(h).includes(text(locale, "cronPreflightApproved")));
  await h.message("/cron show upstream"); assert.doesNotMatch(last(h), /"preflight"|"contextFrom"|"mirrorToSession"/);
  assert.equal(h.launches(), 0); assert.equal(h.sent.length, 0);
});

for (const locale of ["en", "zh"] as const) test("ack/KV are local, recursively redacted, safely chunked and report real storage errors: " + locale, async t => {
  const h = mockTelegram(t, {}, "normal", { locale, languageCode: locale, messageBatchMs: 60000 }); config(h, [job(h)]);
  const scheduler = localScheduler(t, h, incident()), kv = new CronKvStore(h.stateFile);
  assert.ok(kv.applyPatch("daily", { set: {
    token: ["array-secret", "second-secret"],
    json: JSON.stringify({ nested: { password: ["nested-secret", { value: "deep-secret" }], safe: "/Users/private/path", bidi: "to\u202eken=control-secret" } }),
    values: ["password=value-secret", "C:\\private\\path", "https://private.invalid", "good"],
    a: "🙂".repeat(1000), b: "中".repeat(1300), c: "z".repeat(4000),
  } }));
  await h.message("ordinary queued input"); const bytes = readFileSync(h.stateFile);
  const start = sends(h).length;
  await h.message("/cron kv daily"); const chunks = sends(h).slice(start), body = chunks.map(c => c.payload.text).join("");
  assert.ok(chunks.length > 1); assert.ok(chunks.every(c => String(c.payload.text).length <= 4096 && String(c.payload.text).isWellFormed()));
  assert.ok(body.includes(text(locale, "cronKvClearHint", { id: "daily" })));
  assert.doesNotMatch(body, /array-secret|second-secret|nested-secret|deep-secret|control-secret|value-secret|private|\u202e/);
  for (const command of ["ack", "kv", "kv-clear"]) {
    await h.message(`/cron ${command} unknown`); assert.equal(last(h), text(locale, "cronMissing"));
    await h.message(`/cron ${command} daily extra`); assert.equal(last(h), text(locale, "cronUsage"));
  }
  await h.message("/cron ack daily"); assert.equal(last(h), text(locale, "cronIncidentAcked", { id: "daily" }));
  assert.equal(scheduler.getJob("daily").kind, "ok"); assert.equal(scheduler.listJobs().jobs[0]!.incident?.acked, true);
  await h.message("/cron"); assert.ok(last(h).includes(text(locale, "cronIncidentMuted"))); assert.ok(!last(h).includes("/cron ack daily"));
  await h.message("/cron show daily"); assert.equal(cronCard(h).token, "");
  await h.message("/cron kv-clear daily"); assert.equal(last(h), text(locale, "cronKvCleared", { id: "daily" }));
  await h.message("/cron kv daily"); assert.equal(last(h), text(locale, "cronKvEmpty", { id: "daily" }));
  assert.ok(scheduler["state"].clearIncident("daily"));
  await h.message("/cron ack daily"); assert.equal(last(h), text(locale, "cronIncidentNone"));
  writeFileSync(resolve(h.stateFile, "..", "cron-kv.json"), "broken-kv");
  for (const command of ["kv", "kv-clear"]) { await h.message(`/cron ${command} daily`); assert.equal(last(h), text(locale, "cronKvStateInvalid")); }
  assert.equal(readFileSync(resolve(h.stateFile, "..", "cron-kv.json"), "utf8"), "broken-kv");
  assert.ok(scheduler["state"].set("daily", { incident: incident() }));
  writeFileSync(resolve(h.stateFile, "..", "cron-state.json"), "broken-state");
  await h.message("/cron ack daily"); assert.equal(last(h), text(locale, "cronIncidentStateInvalid"));
  assert.equal(scheduler.listJobs().jobs[0]!.incident?.acked, false);
  assert.equal(readFileSync(resolve(h.stateFile, "..", "cron-state.json"), "utf8"), "broken-state");
  assert.equal(h.launches(), 0); assert.equal(h.sent.length, 0); assert.deepEqual(readFileSync(h.stateFile), bytes);
});

for (const locale of ["en", "zh"] as const) test("failure and timeout incident notices carry localized signature-bound mute actions: " + locale, async t => {
  const h = mockTelegram(t, {}, "normal", { locale }); config(h, [job(h)]); const scheduler = localScheduler(t, h, incident());
  for (const status of ["error", "timeout"] as const) {
    await h.ui.deliverScheduledResult(job(h, { threadId: 22 }), result(h, { status, text: "password=private-error" }),
      { source: "scheduled", signal: new AbortController().signal, incident: incident() });
    assert.ok(last(h).includes(text(locale, status === "error" ? "cronError" : "cronTimeout", { name: "Daily" })));
    assert.ok(last(h).includes(text(locale, "cronIncidentSignature", { signature: "agent:error" })));
    assert.ok(last(h).includes(text(locale, "cronIncidentCount", { count: 3 }))); assert.ok(last(h).includes("/cron ack daily"));
    assert.doesNotMatch(last(h), /private-error/); assert.equal(sends(h).at(-1)!.payload.message_thread_id, 22);
    const card = cronCard(h); assert.match(card.token, /^ci:[a-f0-9]{16}$/);
    assert.equal(card.buttons[0]!.text, text(locale, "cronIncidentMuteButton"));
    await h.callback(card.token, card.id, 1, undefined, 22);
    assert.equal(scheduler.listJobs().jobs[0]!.incident?.acked, true);
    assert.equal(last(h), text(locale, "cronIncidentAcked", { id: "daily" }));
    assert.deepEqual(edits(h).at(-1)!.payload.reply_markup, { inline_keyboard: [] });
    assert.equal(edits(h).at(-1)!.payload.text, text(locale, "cronIncidentAcked", { id: "daily" }));
  }
  await h.ui.deliverScheduledResult(job(h), result(h, { status: "error" }),
    { source: "scheduled", signal: new AbortController().signal, incident: incident({ count: 1, acked: true }) });
  assert.ok(last(h).includes(text(locale, "cronIncidentMuted"))); assert.ok(!last(h).includes(text(locale, "cronIncidentCount", { count: 1 })));
  assert.equal(cronCard(h).token, ""); assert.equal(h.launches(), 0);
});

test("ci verifies chat/message/signature, consumes once, and retires all sibling card actions", async t => {
  const h = mockTelegram(t, {}, "normal", { locale: "en", allowedIds: [1, 2] }); config(h, [job(h)]);
  const scheduler = localScheduler(t, h, incident());
  await h.message("/cron show daily", 1, "private", 10); const stale = cronCard(h);
  for (const [user, messageId, thread] of [[2, stale.id, 10], [1, stale.id, 22], [1, stale.id + 1, 10], [999, stale.id, 10]])
    await h.callback(stale.token, messageId!, user!, undefined, thread!);
  assert.equal(edits(h).length, 0); assert.equal(scheduler.listJobs().jobs[0]!.incident?.acked, false);
  assert.ok(scheduler["state"].set("daily", { incident: incident({ signature: "agent:timeout" }) }));
  await h.callback(stale.token, stale.id, 1, undefined, 10);
  assert.equal(last(h), text("en", "cronIncidentExpired")); assert.equal(scheduler.listJobs().jobs[0]!.incident?.acked, false);
  assert.deepEqual(edits(h).at(-1)!.payload.reply_markup, { inline_keyboard: [] });
  await h.callback(stale.buttons.find(b => b.callback_data.startsWith("ca:"))!.callback_data, stale.id, 1, undefined, 10);
  assert.equal(scheduler.listJobs().jobs[0]!.approved, false);
  await h.message("/cron show daily", 1, "private", 10); const fresh = cronCard(h), before = edits(h).length;
  await Promise.all([h.callback(fresh.token, fresh.id, 1, "first", 10), h.callback(fresh.token, fresh.id, 1, "repeat", 10)]);
  assert.equal(scheduler.listJobs().jobs[0]!.incident?.acked, true); assert.equal(edits(h).length, before + 1);
  assert.equal(h.launches(), 0);
});

test("ci safely reports missing, invalid, absent incident and read-only state without accepting old actions", async t => {
  for (const failure of ["missing", "invalid", "none", "readonly"] as const) {
    const h = mockTelegram(t, {}, "normal", { locale: "zh" }); config(h, [job(h)]); const scheduler = localScheduler(t, h, incident());
    await h.message("/cron show daily"); const card = cronCard(h);
    if (failure === "missing") config(h, []);
    if (failure === "invalid") writeFileSync(resolve(h.cwd, "schedules.json"), "broken");
    if (failure === "none") scheduler["state"].clearIncident("daily");
    if (failure === "readonly") writeFileSync(resolve(h.stateFile, "..", "cron-state.json"), "broken-state");
    await h.callback(card.token, card.id);
    assert.equal(last(h), text("zh", failure === "missing" ? "cronMissing" : failure === "invalid" ? "cronInvalid" : failure === "none" ? "cronIncidentNone" : "cronIncidentStateInvalid"));
    assert.deepEqual(edits(h).at(-1)!.payload.reply_markup, { inline_keyboard: [] });
    const count = edits(h).length; await h.callback(card.token, card.id); assert.equal(edits(h).length, count);
    if (failure === "readonly") { assert.equal(scheduler.listJobs().jobs[0]!.incident?.acked, false); assert.equal(readFileSync(resolve(h.stateFile, "..", "cron-state.json"), "utf8"), "broken-state"); }
    assert.equal(h.launches(), 0);
  }
});

test("ci cap 128, ten-minute TTL and deletion prevent old tokens from becoming live", async t => {
  const h = mockTelegram(t, {}, "normal", { locale: "en" }); config(h, [job(h)]); const scheduler = localScheduler(t, h, incident());
  const cards: ReturnType<typeof cronCard>[] = [];
  for (let i = 0; i < 129; i++) {
    await h.ui.deliverScheduledResult(job(h), result(h, { status: "error" }), { source: "scheduled", signal: new AbortController().signal, incident: incident() }); cards.push(cronCard(h));
  }
  await h.callback(cards[0]!.token, cards[0]!.id); assert.equal(answer(h), text("en", "cronIncidentExpired")); assert.equal(edits(h).length, 0);
  await h.callback(cards[1]!.token, cards[1]!.id); assert.equal(scheduler.listJobs().jobs[0]!.incident?.acked, true);
  assert.ok(scheduler["state"].set("daily", { incident: incident() }));
  const clock = t.mock.method(Date, "now", () => Date.parse("2099-01-01T00:00:00Z"));
  await h.callback(cards.at(-1)!.token, cards.at(-1)!.id); assert.equal(answer(h), text("en", "cronIncidentExpired")); clock.mock.restore();
  assert.equal(scheduler.listJobs().jobs[0]!.incident?.acked, false);
  await h.message("/cron show daily", 1, "private", 10); const deleted = cronCard(h);
  await h.manager.deleteChat("1:10"); const count = edits(h).length;
  await h.callback(deleted.token, deleted.id, 1, undefined, 10); assert.equal(edits(h).length, count);
  assert.equal(scheduler.listJobs().jobs[0]!.incident?.acked, false);
  // A fresh card after deletion remains usable; the deleted card does not revive.
  await h.message("/cron show daily", 1, "private", 10); const fresh = cronCard(h);
  await h.callback(deleted.token, deleted.id, 1, undefined, 10); assert.equal(scheduler.listJobs().jobs[0]!.incident?.acked, false);
  await h.callback(fresh.token, fresh.id, 1, undefined, 10); assert.equal(scheduler.listJobs().jobs[0]!.incident?.acked, true);
});

for (const kind of ["notice", "show"] as const) test("chat deletion during in-flight " + kind + " cannot resurrect incident actions", async t => {
  let hook: (() => Promise<void>) | undefined;
  const h = mockTelegram(t, {}, "normal", { locale: "en", api: async method => { if (method === "sendMessage" && hook) { const run = hook; hook = undefined; await run(); } } });
  config(h, [job(h)]); const scheduler = localScheduler(t, h, incident());
  hook = () => h.manager.deleteChat("1:10");
  if (kind === "show") await h.message("/cron show daily", 1, "private", 10);
  else await h.ui.deliverScheduledResult(job(h, { threadId: 10 }), result(h, { status: "error" }), { source: "scheduled", signal: new AbortController().signal, incident: incident() });
  const card = cronCard(h); assert.ok(card.token);
  await h.callback(card.token, card.id, 1, undefined, 10); assert.equal(answer(h), text("en", "cronIncidentExpired"));
  assert.equal(scheduler.listJobs().jobs[0]!.incident?.acked, false); assert.equal(edits(h).length, 0);
});

for (const stop of ["abort", "shutdown"] as const) test("in-flight incident send after " + stop + " never installs an actionable token", async t => {
  let hook: (() => void) | undefined;
  const h = mockTelegram(t, {}, "normal", { locale: "en", api: method => { if (method === "sendMessage" && hook) { const run = hook; hook = undefined; run(); } } });
  config(h, [job(h)]); const scheduler = localScheduler(t, h, incident()), controller = new AbortController();
  hook = stop === "abort" ? () => controller.abort() : () => h.ui.abortPendingOperations();
  assert.equal(await h.ui.deliverScheduledResult(job(h), result(h, { status: "error" }), { source: "scheduled", signal: controller.signal, incident: incident() }), "cancelled");
  const card = cronCard(h); assert.ok(card.token);
  await h.callback(card.token, card.id); assert.equal(scheduler.listJobs().jobs[0]!.incident?.acked, false); assert.equal(edits(h).length, 0);
  if (stop === "abort") assert.equal(answer(h), text("en", "cronIncidentExpired"));
});

for (const first of ["ci", "cr"] as const) test("incident and pending delivery card interactions retire only intended actions: " + first, async t => {
  const h = mockTelegram(t, {}, "normal", { locale: "en" }); config(h, [job(h)]);
  assert.ok(new CronDeliveryStore(h.stateFile).set(createPendingDelivery(job(h), result(h), "0123456789abcdef", "scheduled", Date.now())));
  const scheduler = localScheduler(t, h, incident());
  await h.message("/cron show daily"); const card = cronCard(h), discard = card.buttons.find(b => b.callback_data.startsWith("cr:d:"))!, approve = card.buttons.find(b => b.callback_data.startsWith("ca:"))!;
  if (first === "cr") {
    await h.callback(discard.callback_data, card.id);
    assert.ok(JSON.stringify(edits(h).at(-1)!.payload.reply_markup).includes(card.token));
    assert.ok(JSON.stringify(edits(h).at(-1)!.payload.reply_markup).includes(approve.callback_data));
    assert.equal(scheduler.listJobs().jobs[0]!.pendingDelivery, undefined);
  }
  await h.callback(card.token, card.id);
  assert.equal(scheduler.listJobs().jobs[0]!.incident?.acked, true);
  assert.deepEqual(edits(h).at(-1)!.payload.reply_markup, { inline_keyboard: [] });
  const count = edits(h).length;
  await h.callback(approve.callback_data, card.id); await h.callback(discard.callback_data, card.id);
  assert.equal(edits(h).length, count); assert.equal(scheduler.listJobs().jobs[0]!.approved, false);
  if (first === "ci") assert.ok(scheduler.listJobs().jobs[0]!.pendingDelivery);
  assert.equal(h.launches(), 0);
});

test("incident notice without an attached scheduler fails closed", async t => {
  const h = mockTelegram(t, {}, "normal", { locale: "en" });
  await h.ui.deliverScheduledResult(job(h), result(h, { status: "error" }), { source: "scheduled", signal: new AbortController().signal, incident: incident() });
  const card = cronCard(h); assert.ok(card.token); await h.callback(card.token, card.id);
  assert.equal(answer(h), text("en", "cronIncidentExpired")); assert.deepEqual(edits(h).at(-1)!.payload.reply_markup, { inline_keyboard: [] });
  assert.equal(existsSync(resolve(h.stateFile, "..", "cron-state.json")), false); assert.equal(h.launches(), 0);
});

for (const locale of ["en", "zh"] as const) test("cron redacts credentials after removing zero-width/control/Bidi obfuscation: " + locale, async t => {
  const h = mockTelegram(t, {}, "normal", { locale });
  const preflight = { command: "to\u200bken=command-secret", args: ["--to\u200bken", "arg-secret", "pass\u0001word=control-secret", "p\u202eassword=bidi-secret", "\ud800"], timeoutSeconds: 10, noAgent: true };
  config(h, [job(h, { name: "to\u200bken=name-secret", prompt: "api_\u200bkey=prompt-secret", preflight, mode: "plan" })]);
  const kv = new CronKvStore(h.stateFile);
  assert.ok(kv.applyPatch("daily", { set: {
    escaped: String.raw`{"pa\u200bssword":["nested-secret"],"safe":"to\u202eken=value-secret"}`,
    twice: JSON.stringify(String.raw`{"api_\u200bkey":"deep-secret"}`),
  } }));
  const scheduler = localScheduler(t, h);
  for (const command of ["/cron", "/cron show daily", "/cron kv daily"]) {
    const before = sends(h).length; await h.message(command);
    const body = sends(h).slice(before).map(c => c.payload.text).join("\n");
    assert.doesNotMatch(body, /name-secret|prompt-secret|command-secret|arg-secret|control-secret|bidi-secret|nested-secret|value-secret|deep-secret|[\u200b\u202e\u0001]|\\ud800/);
    assert.ok(body.isWellFormed());
  }
  await h.message("/cron approve daily " + jobDigest(scheduler.listJobs().jobs[0]!));
  assert.ok(last(h).includes(text(locale, "cronPreflightApproved"))); assert.ok(!last(h).includes(text(locale, "cronFullApproved")));
  await h.ui.deliverScheduledResult(job(h, { name: "to\u200bken=delivery-secret" }), result(h, { status: "error" }), { source: "scheduled", signal: new AbortController().signal });
  assert.doesNotMatch(last(h), /delivery-secret|\u200b/);
  assert.equal(h.launches(), 0); assert.equal(existsSync(h.stateFile), false);
});

for (const locale of ["en", "zh"] as const) for (const status of ["ok", "silent"] as const)
  test(`KV commit warning is bilingual in delivery and views, without scheduled silent noise: ${locale}/${status}`, async t => {
    const h = mockTelegram(t, {}, "normal", { locale, languageCode: locale }), now = new Date("2026-01-01T00:00:00Z");
    const definition = job(h, { cron: undefined, at: now.toISOString() }); config(h, [definition]);
    const kv = new CronKvStore(h.stateFile), initial = { cursor: 10, ...Object.fromEntries(Array.from({ length: 62 }, (_, i) => ["k" + i, i])) };
    assert.equal(kv.applyPatch("daily", { set: initial }), true); const before = readFileSync(kv.file);
    let executions = 0;
    const scheduler = new CronScheduler({ ...h.config, allowedIds: new Set([1]), cronEnabled: true, cronMaxConcurrency: 1 }, {
      runIsolatedTask: async () => { executions++; return result(h, { status, text: status === "silent" ? "[[NO_NOTIFY]]" : "report",
        kvPatches: [{ set: { cursor: 11, added: 1 } }, { set: { overflow: 2 } }] }); },
    }, h.ui.deliverScheduledResult, { now: () => now });
    t.after(() => scheduler.stop()); h.ui.setCronScheduler(scheduler);
    assert.equal(scheduler.approveJob("daily", jobDigest(scheduler.listJobs().jobs[0]!)).kind, "ok");
    scheduler.tick(); await until(() => !scheduler.listJobs().jobs[0]!.running);
    assert.equal(executions, 1); assert.deepEqual(readFileSync(kv.file), before);
    const warning = text(locale, "cronKvCommitFailed", { reason: text(locale, "cronKvErrorBudget") });
    if (status === "silent") assert.equal(sends(h).length, 0);
    else assert.ok(last(h).includes(warning));
    scheduler.tick(); await new Promise(done => setImmediate(done)); assert.equal(executions, 1);
    for (const command of ["/cron", "/cron show daily"]) {
      await h.message(command); assert.ok(last(h).includes(warning));
      assert.ok(last(h).includes(text(locale, "cronKvErrorAt", { time: now.toISOString() })));
    }
    if (status === "silent") {
      await h.ui.deliverScheduledResult(definition, result(h, { status }), {
        source: "manual", sourceChatKey: "1", signal: new AbortController().signal, kvError: "budget",
      });
      assert.ok(last(h).includes(warning)); assert.ok(last(h).includes(text(locale, "cronSilent", { name: "Daily" })));
    }
    await h.message("/cron kv-clear daily"); assert.equal(last(h), text(locale, "cronKvCleared", { id: "daily" }));
    await h.message("/cron"); assert.ok(!last(h).includes(warning));
    assert.equal(new CronStateStore(h.stateFile).get("daily").lastKvError, undefined);
  });


for (const locale of ["en", "zh"] as const) test(`corrupt KV never produces commit warnings for a task with no KV patches: ${locale}`, async t => {
  const h = mockTelegram(t, {}, "normal", { locale, languageCode: locale }); config(h, [job(h)]);
  const kv = new CronKvStore(h.stateFile); assert.equal(kv.applyPatch("daily", { set: { old: 1 } }), true);
  writeFileSync(kv.file, "{broken"); const logs: string[] = [];
  t.mock.method(console, "log", (line: string) => logs.push(line));
  const scheduler = new CronScheduler({ ...h.config, allowedIds: new Set([1]), cronEnabled: true, cronMaxConcurrency: 1 },
    { runIsolatedTask: async () => result(h, { text: "ordinary report" }) }, h.ui.deliverScheduledResult);
  t.after(() => scheduler.stop()); h.ui.setCronScheduler(scheduler);
  const commit = t.mock.method(scheduler["kv"], "applyPatches"), pending = t.mock.method(scheduler["deliveries"], "set");
  assert.equal(scheduler.triggerJob("daily"), "started"); await until(() => !scheduler.listJobs().jobs[0]!.running);
  assert.equal(commit.mock.callCount(), 0, "no empty KV transaction or extra refresh");
  assert.ok(pending.mock.callCount() > 0);
  for (const call of pending.mock.calls) assert.equal(Object.hasOwn(call.arguments[0], "kvError"), false);
  assert.equal(logs.filter(line => JSON.parse(line).event === "cron_kv_commit_failed").length, 0);
  const state = new CronStateStore(h.stateFile).get("daily");
  assert.equal(state.lastKvError, undefined); assert.equal(state.lastKvErrorAt, undefined);
  assert.match(last(h), /ordinary report/);
  const warning = text(locale, "cronKvCommitFailed", { reason: text(locale, "cronKvErrorStateInvalid") });
  assert.ok(!last(h).includes(warning));
  await h.message("/cron"); assert.ok(!last(h).includes(warning));
  assert.equal(readFileSync(kv.file, "utf8"), "{broken");
});
