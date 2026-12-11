import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { CronScheduler, type CronJob } from "../src/bridge/cron/scheduler.js";
import type { IsolatedTaskResult } from "../src/bridge/session/manager.js";
import { mockTelegram } from "./telegram-helpers.js";
import { sleep, until } from "./helpers.js";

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
      assert.ok(!logs.slice(logStart).some(line => JSON.parse(line).event === "telegram_error"));
      // A late, non-cooperative API response cannot restart any later file/chunk/archive.
      release(); await sleep(10);
      assert.ok(!h.calls.some(c => c.method === "sendDocument")); assert.equal(existsSync(resolve(h.cwd, "history")), false);
      await scheduler.stop(20);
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
