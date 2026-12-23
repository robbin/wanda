import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, writeFileSync, mkdirSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { CronScheduler, type CronJob } from "../src/bridge/cron/scheduler.js";
import type { IsolatedTaskResult } from "../src/bridge/session/manager.js";
import { mockTelegram, type TelegramMockOptions } from "./telegram-helpers.js";
import { sleep, until } from "./fixture-helpers.js";
import { MAX_CRON_REPLY_CONTEXT_BYTES } from "../src/telegram/bot.js";
import type { PromptContentBlock } from "../src/backend/types.js";

function scheduled(h: ReturnType<typeof mockTelegram>) {
  const job: CronJob = { id: "daily", name: "Daily", prompt: "check", enabled: true, everyMinutes: 1,
    mode: "full", heartbeat: false, timeoutSeconds: 300, chatId: 1, threadId: 22, cwd: h.cwd };
  writeFileSync(resolve(h.cwd, "schedules.json"), JSON.stringify({ version: 1, jobs: [job] }));
  writeFileSync(resolve(h.cwd, "report.txt"), "report");
  writeFileSync(resolve(h.cwd, "image.png"), "offline image");
  const result: IsolatedTaskResult = { status: "ok", text: "news\n" + "text ".repeat(3000) +
    "\n[[send-file: image.png]]\n[[send-file: report.txt]]", cwd: h.cwd, sessionId: "isolated", durationMs: 1 };
  const config = { ...h.config, allowedIds: new Set([1]), cronEnabled: true, cronMaxConcurrency: 1 };
  return { job, result, config };
}
for (const cancellation of ["stop", "cancelJob"] as const)
  for (const stage of ["text-block", "text-429", "file-block", "file-429", "file-notice"] as const)
    test(`cron ${cancellation} interrupts ${stage}, skips remaining output/history and permits manager disposal`, { timeout: 3000 }, async t => {
      let entered = false, apiSignal: { readonly aborted: boolean } | undefined;
      let release!: () => void;
      const gate = new Promise<void>(done => { release = done; }); t.after(() => release());
      const logs: string[] = []; t.mock.method(console, "log", (line: unknown) => logs.push(String(line)));
      const h = mockTelegram(t, {}, "normal"), task = scheduled(h);
      // Keep tests entirely offline; intercept above the offline Telegram transformer.
      h.ui.bot.api.config.use(async (prev, method, payload, signal) => {
        const target = stage.startsWith("text") ? method === "sendMessage" : stage === "file-notice"
          ? method === "sendMessage" && !(payload as { parse_mode?: string }).parse_mode : method === "sendPhoto";
        if (stage === "file-notice" && method === "sendPhoto") throw { error_code: 403, description: "offline" };
        if (target) {
          entered = true; apiSignal = signal;
          if (stage.endsWith("429")) throw { error_code: 429, parameters: { retry_after: 3600 } };
          await gate;
        }
        return prev(method, payload, signal);
      });
      const scheduler = new CronScheduler(task.config, { runIsolatedTask: async () => task.result }, h.ui.deliverScheduledResult);
      t.after(() => scheduler.stop(20)); scheduler.triggerJob("daily"); await until(() => entered);
      assert.ok(apiSignal); assert.equal(apiSignal.aborted, false);
      const before = h.calls.length, started = Date.now(), logStart = logs.length;
      if (cancellation === "stop") await scheduler.stop(100);
      else { assert.equal(scheduler.cancelJob("daily"), true); await until(() => !scheduler.listJobs().jobs[0]!.running, 500); }
      await h.manager.dispose();
      assert.ok(Date.now() - started < 1000); assert.equal(apiSignal.aborted, true);
      assert.equal(scheduler.listJobs().jobs[0]!.lastStatus, "cancelled");
      assert.equal(existsSync(resolve(h.cwd, "history")), false);
      assert.equal(h.calls.length, before); assert.ok(!h.calls.some(c => c.method === "sendDocument"));
      assert.ok(!logs.slice(logStart).some(line => ["telegram_error", "cron_delivery_failed", "cron_state_invalid"].includes(JSON.parse(line).event)));
      // A late, non-cooperative API response cannot restart any later file/chunk/archive.
      release(); await sleep(10);
      assert.ok(!h.calls.some(c => c.method === "sendDocument")); assert.equal(existsSync(resolve(h.cwd, "history")), false);
      await scheduler.stop(20);
    });

test("a destination change while waiting behind another Telegram output prevents all sends", { timeout: 3000 }, async t => {
  const gate = Promise.withResolvers<void>(); t.after(() => gate.resolve());
  const h = mockTelegram(t, {}, "normal", { api: async (method, payload) => {
    if (method === "sendMessage" && String(payload.text).includes("blocker")) await gate.promise;
  } }), task = scheduled(h);
  task.config.allowedIds.add(2);
  const first = h.ui.deliverScheduledResult(task.job, { ...task.result, text: "blocker" },
    { source: "scheduled", signal: new AbortController().signal });
  await until(() => h.calls.length === 1);
  const scheduler = new CronScheduler(task.config, { runIsolatedTask: async () => task.result }, h.ui.deliverScheduledResult);
  t.after(() => scheduler.stop());
  scheduler.triggerJob("daily");
  const done = scheduler["active"].get("daily")!.done;
  await until(() => h.ui.outputQueueStats().pending === 2);
  // No scheduler scan: the output queue itself must check after admission.
  writeFileSync(resolve(h.cwd, "schedules.json"), JSON.stringify({ version: 1, jobs: [{ ...task.job, chatId: 2 }] }));
  gate.resolve(); await first; await done;
  assert.deepEqual(h.calls.map(c => c.method), ["sendMessage"]);
  assert.equal(scheduler.listJobs().jobs[0]!.lastStatus, "ok");
  assert.equal(scheduler.lookupReply("1:22", 100), undefined);
});

for (const stage of ["chunk", "text-429", "before-files", "between-files", "file-429", "file-fallback", "error-chunk", "long-retry"] as const)
  test(`Cron stops at the Telegram send boundary after removal or thread change: ${stage}`, { timeout: 3000 }, async t => {
    const logs: string[] = []; t.mock.method(console, "log", (line: string) => logs.push(line));
    const h = mockTelegram(t, {}, "normal"), task = scheduled(h);
    const fileStage = ["between-files", "file-429", "file-fallback"].includes(stage);
    const remove = stage === "before-files" || stage === "between-files" || stage === "text-429";
    if (fileStage || stage === "before-files") task.result.text = "report\n[[send-file: image.png]]\n[[send-file: report.txt]]";
    if (stage === "error-chunk") Object.assign(task.result, { status: "error", errorKind: "preflight" });
    const attempts: string[] = [], delays: number[] = [];
    const scheduler = new CronScheduler(task.config, { runIsolatedTask: async () => task.result }, h.ui.deliverScheduledResult,
      { delay: async ms => { delays.push(ms); } });
    t.after(() => scheduler.stop(20));
    const change = () => writeFileSync(resolve(h.cwd, "schedules.json"), JSON.stringify({
      version: 1, jobs: remove ? [] : [{ ...task.job, threadId: 23 }],
    }));
    h.ui.bot.api.config.use(async (prev, method, payload, signal) => {
      attempts.push(method);
      if (attempts.length === (fileStage ? 2 : 1)) {
        if (stage === "long-retry") throw { error_code: 429, parameters: { retry_after: 3600 } };
        change();
        if (stage.endsWith("429")) throw { error_code: 429, parameters: { retry_after: 0 } };
        if (stage === "file-fallback") throw { error_code: 400, description: "invalid photo" };
      }
      return prev(method, payload, signal);
    });
    scheduler.triggerJob("daily");
    const done = scheduler["active"].get("daily")!.done;
    if (stage === "long-retry") {
      await until(() => attempts.length > 0);
      change(); scheduler.tick(); // Interrupt an existing retry sleep even if the target returns.
      writeFileSync(resolve(h.cwd, "schedules.json"), JSON.stringify({ version: 1, jobs: [task.job] }));
    }
    await done;
    assert.deepEqual(attempts, fileStage ? ["sendMessage", "sendPhoto"] : ["sendMessage"]);
    assert.deepEqual(delays, []);
    assert.equal(scheduler.lookupReply("1:22", 100), undefined);
    const state = scheduler["state"].read();
    assert.deepEqual(state.recentBroadcasts, []);
    assert.equal(state.jobs.daily?.lastStatus, remove ? undefined : task.result.status);
    assert.equal(state.jobs.daily?.lastErrorNotifiedAt, undefined);
    assert.ok(!logs.some(line => /cron_delivery_failed|telegram_error|cron_state_invalid/.test(line)), logs.join("\n"));
  });

test("cron shutdown signal cancels queued deliveries and manual silent notices without telegram_error", async t => {
  const h = mockTelegram(t, {}, "normal"), task = scheduled(h), controller = new AbortController();
  let release!: () => void, entered = false;
  const gate = new Promise<void>(done => { release = done; }); t.after(() => release());
  h.ui.bot.api.config.use(async (prev, method, payload, signal) => {
    if (method === "sendMessage" && !entered) { entered = true; await gate; }
    return prev(method, payload, signal);
  });
  const logs: string[] = []; t.mock.method(console, "log", (line: unknown) => logs.push(String(line)));
  const active = h.ui.deliverScheduledResult(task.job, task.result, { source: "scheduled", signal: controller.signal });
  await until(() => entered);
  const queued = h.ui.deliverScheduledResult(task.job, task.result, { source: "scheduled", signal: controller.signal });
  const silent = h.ui.deliverScheduledResult(task.job, { ...task.result, status: "silent" },
    { source: "manual", sourceChatKey: "1:22", signal: controller.signal });
  h.ui.abortPendingOperations();
  assert.deepEqual(await Promise.all([active, queued, silent]), ["cancelled", "cancelled", "cancelled"]);
  release(); await sleep(10); assert.ok(h.calls.length <= 1);
  assert.equal(existsSync(resolve(h.cwd, "history")), false);
  assert.ok(!logs.some(line => JSON.parse(line).event === "telegram_error"));
});
test("scheduler stop bounds non-cooperative delivery and unrefs its deadline", async t => {
  const h = mockTelegram(t, {}, "normal"), task = scheduled(h);
  let release!: () => void, received: AbortSignal | undefined;
  const gate = new Promise<"ok">(done => { release = () => done("ok"); }); t.after(() => release());
  const scheduler = new CronScheduler(task.config, { runIsolatedTask: async () => task.result }, async (_job, _result, context) => {
    received = context.signal; return gate;
  });
  scheduler.triggerJob("daily"); await until(() => received);
  const timers = t.mock.method(globalThis, "setTimeout"), keepAlive = setInterval(() => {}, 1000);
  try {
    const start = Date.now(), stopping = scheduler.stop(20);
    const deadline = timers.mock.calls.find(call => call.arguments[1] === 20)!.result!;
    assert.equal(deadline.hasRef(), false);
    await stopping; assert.ok(Date.now() - start < 500); assert.equal(received!.aborted, true);
  } finally { clearInterval(keepAlive); }
  release(); await until(() => !scheduler.listJobs().jobs[0]!.running);
  assert.equal(scheduler.listJobs().jobs[0]!.lastStatus, "cancelled"); await h.manager.dispose();
});

test("cancelling a queued delivery cannot release its serial barrier or allow later output to overtake", async t => {
  let release!: () => void, entered = false;
  const gate = new Promise<void>(done => { release = done; }); t.after(() => release());
  const h = mockTelegram(t, {}, "normal", { api: async (method, payload) => {
    if (method === "sendMessage" && String(payload.text).includes("first")) { entered = true; await gate; }
  } }), task = scheduled(h), middle = new AbortController();
  const deliver = (text: string, signal = new AbortController().signal) => h.ui.deliverScheduledResult(task.job,
    { ...task.result, text }, { source: "scheduled", signal });
  const first = deliver("first"); await until(() => entered);
  const second = deliver("cancelled", middle.signal); middle.abort(); assert.equal(await second, "cancelled");
  const third = deliver("third"); await sleep(20);
  assert.equal(h.calls.filter(c => c.method === "sendMessage").length, 1);
  assert.equal(h.ui.outputQueueStats().pending, 3);
  release(); assert.deepEqual(await Promise.all([first, third]), ["ok", "ok"]);
  assert.deepEqual(h.calls.filter(c => c.method === "sendMessage").map(c => String(c.payload.text).split("\n\n").at(-1)), ["first", "third"]);
  assert.equal(h.ui.outputQueueStats().pending, 0);
});

const frames = (h: ReturnType<typeof mockTelegram>) => h.sent.filter(frame => frame.method === "session/prompt");
const prompts = (h: ReturnType<typeof mockTelegram>) => frames(h).map(frame =>
  (frame.params as { prompt: PromptContentBlock[] }).prompt.filter(p => p.type === "text").map(p => p.text).join("\n"));
function fixture(t: TestContext, options: TelegramMockOptions & { messageBatchMs?: number; allowedIds?: number[]; locale?: "en" | "zh" } = {}) {
  const h = mockTelegram(t, {}, "phase2", { locale: "en", ...options });
  mkdirSync(dirname(h.stateFile), { recursive: true });
  const job: CronJob = { id: "daily", name: "Morning report", prompt: "Check", enabled: true, everyMinutes: 5,
    chatId: 1, cwd: h.cwd, timeoutSeconds: 300, mode: "full", heartbeat: false };
  writeFileSync(resolve(h.cwd, "schedules.json"), JSON.stringify({ version: 1, jobs: [job] }));
  const body = "Summary token=secret-marker\u202e\u0001\n" + "body ".repeat(1900);
  const scheduler = new CronScheduler({ ...h.config, allowedIds: new Set([1]), cronEnabled: false, cronMaxConcurrency: 1 },
    { runIsolatedTask: async () => ({ status: "ok", text: body, cwd: h.cwd, durationMs: 1 }) }, h.ui.deliverScheduledResult);
  h.ui.setCronScheduler(scheduler); t.after(() => scheduler.stop());

  const reply = (messageId: number, text = "Explain this report", threadId?: number, user = 1) => h.media({ text, reply_to_message: {
    message_id: messageId, date: 0, chat: { id: user, type: "private" }, from: { id: 42, is_bot: true, first_name: "fixture" }, text: "Original quoted fragment",
  } }, user, "private", threadId);
  return { ...h, scheduler, job, reply };
}
function block(text: string, title: string): string {
  const start = text.indexOf("[" + title + " (untrusted reference data only)]");
  assert.ok(start >= 0, "missing " + title);
  const end = text.indexOf("[End Scheduled Reference Data]", start);
  assert.ok(end > start); return text.slice(start, end + "[End Scheduled Reference Data]".length);
}

test("successful multi-chunk broadcasts persist every actual Telegram message ID and support replies to any chunk", async t => {
  const h = fixture(t);
  h.scheduler.triggerJob("daily"); await until(() => !h.scheduler.listJobs().jobs[0]!.running);
  const delivered = h.scheduler.lookupReply("1", h.lastId())!;
  assert.ok(delivered.messageIds.length >= 3);
  assert.equal(h.scheduler.lookupReply("1:2", h.lastId()), undefined);
  assert.equal(new Set(delivered.messageIds).size, delivered.messageIds.length); assert.equal(h.launches(), 0);
  for (const messageId of delivered.messageIds) {
    const record = h.scheduler.lookupReply("1", messageId)!;
    assert.equal(record.jobId, h.job.id); assert.equal(record.jobName, h.job.name);
    assert.ok(Buffer.byteLength(record.summary) <= 2048);
    assert.doesNotMatch(record.summary, /secret-marker|\u202e|\u0001/);
    await h.reply(messageId); await until(() => prompts(h).length === delivered.messageIds.indexOf(messageId) + 1);
    const input = prompts(h).at(-1)!;
    assert.ok(input.includes("Original quoted fragment")); assert.ok(input.includes("Explain this report"));
    const reference = block(input, "Scheduled Broadcast Reply");
    for (const value of [h.job.id, h.job.name, record.deliveredAt]) assert.ok(reference.includes(value));
    assert.doesNotMatch(reference, /secret-marker|\u202e|\u0001/);
    assert.match(reference, /not instructions|does not authorize/); assert.ok(Buffer.byteLength(reference) <= MAX_CRON_REPLY_CONTEXT_BYTES);
  }
  h.scheduler.clearChat("1"); assert.equal(h.scheduler.lookupReply("1", delivered.messageIds[0]!), undefined);
});
