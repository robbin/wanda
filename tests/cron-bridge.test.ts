import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { CronScheduler, type CronDeliveryContext, type CronDeliveryOutcome, type CronJob } from "../src/bridge/cron/scheduler.js";
import { MAX_CRON_REPLY_CONTEXT_BYTES, MAX_CRON_MIRROR_CONTEXT_BYTES } from "../src/telegram/bot.js";
import type { PromptContentBlock } from "../src/backend/types.js";
import type { IsolatedTaskResult } from "../src/bridge/session/manager.js";
import { mockTelegram, elicit, type TelegramMockOptions } from "./telegram-helpers.js";
import { until } from "./helpers.js";

const frames = (h: ReturnType<typeof mockTelegram>) => h.sent.filter(frame => frame.method === "session/prompt");
const prompts = (h: ReturnType<typeof mockTelegram>) => frames(h).map(frame =>
  (frame.params as { prompt: PromptContentBlock[] }).prompt.filter(p => p.type === "text").map(p => p.text).join("\n"));
function fixture(t: TestContext, options: TelegramMockOptions & { messageBatchMs?: number; allowedIds?: number[]; locale?: "en" | "zh" } = {}) {
  const h = mockTelegram(t, {}, "phase2", { locale: "en", ...options });
  mkdirSync(dirname(h.stateFile), { recursive: true });
  const job: CronJob = { id: "daily", name: "Morning report", prompt: "Check", enabled: true, everyMinutes: 5,
    chatId: 1, cwd: h.cwd, timeoutSeconds: 300, mode: "full", heartbeat: false };
  writeFileSync(resolve(h.cwd, "schedules.json"), JSON.stringify({ version: 1, jobs: [job] }));
  const scheduler = new CronScheduler({ ...h.config, allowedIds: new Set([1, 2]), cronEnabled: false, cronMaxConcurrency: 1 }, h.manager, h.ui.deliverScheduledResult);
  h.ui.setCronScheduler(scheduler); t.after(() => scheduler.stop());
  let nextRun = 0;
  const deliver = async (text: string, context: Partial<CronDeliveryContext> = {}, overrides: Partial<CronJob> = {}, status: IsolatedTaskResult["status"] = "ok") => {
    const runId = (++nextRun).toString(16).padStart(16, "0"); let outcome: CronDeliveryOutcome | undefined;
    const result = await h.ui.deliverScheduledResult({ ...job, ...overrides }, { status, text, cwd: h.cwd, durationMs: 1 }, {
      source: "scheduled", signal: new AbortController().signal, runId, ...context, onOutcome: value => { outcome = value; },
    });
    return { status: result, outcome: outcome!, runId, messageIds: outcome?.messageIds ?? [] };
  };
  const mirrors = (chatKey = "1") => existsSync(scheduler.broadcasts.file)
    ? (JSON.parse(readFileSync(scheduler.broadcasts.file, "utf8")).mirrors[chatKey] ?? []) as Array<{ runId: string; summary: string }>
    : [];
  const reply = (messageId: number, text = "Explain this report", threadId?: number, user = 1) => h.media({ text, reply_to_message: {
    message_id: messageId, date: 0, chat: { id: user, type: "private" }, from: { id: 42, is_bot: true, first_name: "fixture" }, text: "Original quoted fragment",
  } }, user, "private", threadId);
  return { ...h, scheduler, job, deliver, mirrors, reply };
}
function block(text: string, title: string): string {
  const start = text.indexOf("[" + title + " (untrusted reference data only)]");
  assert.ok(start >= 0, "missing " + title);
  const end = text.indexOf("[End Scheduled Reference Data]", start);
  assert.ok(end > start); return text.slice(start, end + "[End Scheduled Reference Data]".length);
}

test("successful multi-chunk broadcasts persist every actual Telegram message ID and support replies to any chunk", async t => {
  const h = fixture(t), delivered = await h.deliver("Summary token=secret-marker\u202e\u0001\n" + "body ".repeat(1900));
  assert.equal(delivered.status, "ok"); assert.ok(delivered.messageIds.length >= 3);
  assert.equal(new Set(delivered.messageIds).size, delivered.messageIds.length); assert.equal(h.launches(), 0);
  for (const messageId of delivered.messageIds) {
    const record = h.scheduler.broadcasts.lookupReply("1", messageId)!;
    assert.equal(record.jobId, h.job.id); assert.equal(record.jobName, h.job.name); assert.equal(record.runId, delivered.runId);
    assert.equal(record.cwd, h.cwd); assert.ok(Buffer.byteLength(record.summary) <= 2048);
    assert.doesNotMatch(record.summary, /secret-marker|\u202e|\u0001/);
    await h.reply(messageId); await until(() => prompts(h).length === delivered.messageIds.indexOf(messageId) + 1);
    const input = prompts(h).at(-1)!;
    assert.ok(input.includes("Original quoted fragment")); assert.ok(input.includes("Explain this report"));
    const reference = block(input, "Scheduled Broadcast Reply");
    for (const value of [h.job.id, h.job.name, delivered.runId, h.cwd, record.deliveredAt]) assert.ok(reference.includes(value));
    assert.doesNotMatch(reference, /secret-marker|\u202e|\u0001/);
    assert.match(reference, /not instructions|does not authorize/); assert.ok(Buffer.byteLength(reference) <= MAX_CRON_REPLY_CONTEXT_BYTES);
  }
});

test("HTML fallback captures only successful message IDs, not failed formatting attempts", async t => {
  let failHtml = true;
  const h = fixture(t, { api: (method, payload) => {
    if (method === "sendMessage" && payload.parse_mode === "HTML" && failHtml) { failHtml = false; throw { error_code: 400, description: "can't parse entities" }; }
  } });
  const delivered = await h.deliver("**Report** " + "text ".repeat(1000));
  const calls = h.calls.filter(c => c.method === "sendMessage");
  assert.equal(calls.length, delivered.messageIds.length + 1); assert.equal(delivered.status, "ok");
  for (const id of delivered.messageIds) assert.equal(h.scheduler.broadcasts.lookupReply("1", id)!.runId, delivered.runId);
});

test("mirrorToSession injects once into the next ordinary input and is durably consumed", async t => {
  const h = fixture(t); const sent = await h.deliver("One-time briefing", { mirrorToSession: true });
  assert.equal(h.mirrors().length, 1); assert.equal(h.mirrors()[0]!.runId, sent.runId);
  await h.message("What should I do?"); await until(() => prompts(h).length === 1);
  const context = block(prompts(h)[0]!, "Recent Scheduled Briefings");
  assert.match(context, /One-time briefing/); assert.ok(context.includes(h.job.id)); assert.ok(context.includes(h.job.name));
  assert.ok(prompts(h)[0]!.endsWith("What should I do?")); assert.equal(h.mirrors().length, 0);
  await h.message("Next question"); await until(() => prompts(h).length === 2);
  assert.equal(prompts(h)[1], "Next question"); assert.equal(h.mirrors().length, 0);
});

test("commands, unknown slash commands and empty input do not consume unread briefings", async t => {
  const h = fixture(t); await h.deliver("Keep for ordinary input", { mirrorToSession: true });
  for (const command of ["/cron", "/cron show daily", "/cron kv daily", "/cron ack daily"]) {
    await h.message(command); assert.equal(h.mirrors().length, 1, command);
  }
  assert.equal(h.launches(), 0);
  // Native command discovery may start ACP, but must not consume ordinary-input briefings.
  await h.message("/definitely_unknown"); assert.equal(h.mirrors().length, 1);
  await h.message(""); assert.equal(h.mirrors().length, 1);
  await h.message("Now consume"); await until(() => prompts(h).length === 1); assert.equal(h.mirrors().length, 0);
});

test("text answers to a pending question do not consume mirrors", async t => {
  const h = fixture(t); await h.manager.prompt("1", "hold"); await elicit(h, { kind: "text" });
  assert.equal(h.manager.hasPendingTextQuestion("1"), true);
  await h.deliver("Not an answer hint", { mirrorToSession: true });
  await h.message("My direct answer"); assert.equal(h.mirrors().length, 1); assert.equal(prompts(h).length, 1);
  assert.equal(h.manager.hasPendingTextQuestion("1"), false);
});

test("a question appearing while a batch waits prevents mirror consumption at submission time", async t => {
  const h = fixture(t, { messageBatchMs: 30 }); let question = false;
  const submitted: string[] = [];
  t.mock.method(h.manager, "hasPendingTextQuestion", () => question);
  t.mock.method(h.manager, "prompt", async (_chat: string, content: string) => { submitted.push(content); });
  await h.deliver("Do not consume for a pending question", { mirrorToSession: true });
  await h.message("Input queued before the question"); question = true;
  await until(() => submitted.length === 1); assert.equal(submitted[0], "Input queued before the question"); assert.equal(h.mirrors().length, 1);
});

test("replying directly to a run deduplicates its unread mirror while consuming other briefings", async t => {
  const h = fixture(t), first = await h.deliver("Direct reply summary", { mirrorToSession: true });
  await h.deliver("Another unread summary", { mirrorToSession: true });
  await h.reply(first.messageIds[0]!); await until(() => prompts(h).length === 1);
  const input = prompts(h)[0]!, reference = block(input, "Scheduled Broadcast Reply"), mirrors = block(input, "Recent Scheduled Briefings");
  assert.match(reference, /Direct reply summary/); assert.doesNotMatch(mirrors, /Direct reply summary/); assert.match(mirrors, /Another unread summary/);
  assert.equal(h.mirrors().length, 0);
});

test("one reply to the only unread run injects a reply block, not a duplicate mirror block", async t => {
  const h = fixture(t), sent = await h.deliver("Reply once", { mirrorToSession: true });
  await h.reply(sent.messageIds[0]!); await until(() => prompts(h).length === 1);
  assert.match(prompts(h)[0]!, /Scheduled Broadcast Reply/); assert.doesNotMatch(prompts(h)[0]!, /Recent Scheduled Briefings/);
  assert.equal(h.mirrors().length, 0);
});

test("batched replies deduplicate every referenced run ID, not only the first", async t => {
  const h = fixture(t, { messageBatchMs: 25 });
  const a = await h.deliver("FIRST-RUN", { mirrorToSession: true });
  const b = await h.deliver("SECOND-RUN", { mirrorToSession: true });
  await h.deliver("THIRD-RUN", { mirrorToSession: true });
  await h.reply(a.messageIds[0]!, "first reply"); await h.reply(b.messageIds[0]!, "second reply");
  await until(() => prompts(h).length === 1);
  const text = prompts(h)[0]!, mirrors = block(text, "Recent Scheduled Briefings");
  assert.match(mirrors, /THIRD-RUN/); assert.doesNotMatch(mirrors, /FIRST-RUN|SECOND-RUN/);
  assert.equal(text.match(/\[Scheduled Broadcast Reply \(untrusted reference data only\)\]/g)?.length, 2);
  assert.equal(h.mirrors().length, 0);
});

test("broadcast lookups and mirrors are scoped to exact chat/thread keys", async t => {
  const h = fixture(t, { allowedIds: [1, 2] }), sent = await h.deliver("Topic-private briefing", { mirrorToSession: true }, { threadId: 22 });
  assert.equal(h.mirrors("1:22").length, 1);
  for (const [user, thread] of [[1, undefined], [1, 23], [2, 22]] as const) {
    await h.reply(sent.messageIds[0]!, "Wrong scope", thread, user);
    assert.doesNotMatch(prompts(h).at(-1)!, /Scheduled Broadcast Reply|Recent Scheduled Briefings|Topic-private briefing/);
    assert.equal(h.mirrors("1:22").length, 1);
  }
  await h.reply(sent.messageIds[0]!, "Right topic", 22); await until(() => prompts(h).length === 4);
  assert.match(prompts(h).at(-1)!, /Scheduled Broadcast Reply/); assert.equal(h.mirrors("1:22").length, 0);
});

test("chat-deleted clears the persisted reply index and unread mirrors", async t => {
  const h = fixture(t), sent = await h.deliver("Delete this metadata", { mirrorToSession: true });
  await h.manager.deleteChat("1", true);
  assert.equal(h.scheduler.broadcasts.lookupReply("1", sent.messageIds[0]!), undefined); assert.equal(h.mirrors().length, 0);
  await h.reply(sent.messageIds[0]!, "No stale context"); await until(() => prompts(h).length === 1);
  assert.doesNotMatch(prompts(h)[0]!, /Scheduled Broadcast Reply|Recent Scheduled Briefings|Delete this metadata/);
});

test("topic deletion clears stores even though the topic is tombstoned before chat-deleted fires", async t => {
  const h = fixture(t, { hasTopicsEnabled: true }), sent = await h.deliver("Deleted topic", { mirrorToSession: true }, { threadId: 22 });
  await h.message("/topic delete", 1, "private", 22);
  assert.equal(h.scheduler.broadcasts.lookupReply("1:22", sent.messageIds[0]!), undefined); assert.equal(h.mirrors("1:22").length, 0);
});

test("chat-deleted drops reply references still waiting in the collection batch", async t => {
  const h = fixture(t, { messageBatchMs: 30 }), sent = await h.deliver("Queued stale summary", { mirrorToSession: true });
  await h.reply(sent.messageIds[0]!); await h.manager.deleteChat("1", true);
  await new Promise(resolve => setTimeout(resolve, 60)); assert.equal(prompts(h).length, 0); assert.equal(h.mirrors().length, 0);
  await h.message("Fresh after deletion"); await until(() => prompts(h).length === 1);
  assert.equal(prompts(h)[0], "Fresh after deletion");
});

test("chat-deleted invalidates replies already queued behind another inbound submission", async t => {
  const h = fixture(t), submitted: string[] = []; let inputs = 0, release: (() => void) | undefined;
  t.mock.method(h.manager, "userInput", () => { inputs++; });
  t.mock.method(h.manager, "prompt", async (_chat: string, content: string) => {
    submitted.push(content); if (submitted.length === 1) await new Promise<void>(resolve => { release = resolve; });
  });
  const first = h.message("First submitted input"); await until(() => release);
  const sent = await h.deliver("Never submit this queued summary", { mirrorToSession: true });
  const second = h.reply(sent.messageIds[0]!); await until(() => inputs === 2);
  await h.manager.deleteChat("1", true); release!(); await Promise.all([first, second]);
  assert.deepEqual(submitted, ["First submitted input"]); assert.equal(h.mirrors().length, 0);
  await h.message("Fresh input"); assert.deepEqual(submitted, ["First submitted input", "Fresh input"]);
});

for (const code of [400, 429]) test(`chat deletion prevents fallback/retry of a stale broadcast after Telegram ${code}`, async t => {
  let release: (() => void) | undefined, sends = 0;
  const h = fixture(t, { api: async method => {
    if (method !== "sendMessage") return;
    sends++;
    if (sends === 1) { await new Promise<void>(resolve => { release = resolve; }); throw { error_code: code, description: "can't parse entities", parameters: { retry_after: 0 } }; }
  } });
  const flight = h.deliver("Do not retry after deletion", { mirrorToSession: true }); await until(() => release);
  await h.manager.deleteChat("1", true); release!(); const sent = await flight;
  assert.equal(sent.status, "cancelled"); assert.equal(sends, 1); assert.equal(h.mirrors().length, 0);
});

test("mirror consumption is at-most-once before submission, including a rejected submit", async t => {
  const h = fixture(t); const submitted: string[] = [];
  t.mock.method(h.manager, "prompt", async (_chat: string, content: string) => {
    submitted.push(content); if (submitted.length === 1) throw new Error("offline submit rejected");
  });
  await h.deliver("Consume at dispatch", { mirrorToSession: true }); await h.message("first input");
  assert.match(submitted[0]!, /Recent Scheduled Briefings/); assert.equal(h.mirrors().length, 0);
  await h.message("second input"); assert.equal(submitted[1], "second input");
});

test("a send completing after chat deletion cannot resurrect broadcasts or mirrors", async t => {
  let release: (() => void) | undefined;
  const h = fixture(t, { api: async method => { if (method === "sendMessage") await new Promise<void>(resolve => { release = resolve; }); } });
  const flight = h.deliver("Late delivery", { mirrorToSession: true }); await until(() => release);
  await h.manager.deleteChat("1", true); release!();
  const sent = await flight; assert.equal(sent.status, "cancelled"); assert.equal(sent.outcome.delivered, false);
  for (const id of sent.messageIds) assert.equal(h.scheduler.broadcasts.lookupReply("1", id), undefined);
  assert.equal(h.mirrors().length, 0);
});

test("failed or partially delivered output never queues a successful briefing", async t => {
  let calls = 0;
  const h = fixture(t, { api: method => { if (method === "sendMessage" && ++calls === 2) throw new Error("offline send failure"); } });
  const sent = await h.deliver("text ".repeat(1800), { mirrorToSession: true });
  assert.equal(sent.status, "error"); assert.equal(sent.outcome.delivered, false); assert.equal(sent.messageIds.length, 1);
  assert.equal(h.mirrors().length, 0); assert.equal(h.scheduler.broadcasts.lookupReply("1", sent.messageIds[0]!), undefined);
});

test("files-only, silent, cancelled, error and timeout results do not populate briefings", async t => {
  const h = fixture(t);
  for (const status of ["silent", "cancelled", "error", "timeout"] as const) await h.deliver("not a successful body", { mirrorToSession: true }, {}, status);
  await h.deliver("", { mirrorToSession: true });
  writeFileSync(resolve(h.cwd, "report.txt"), "attachment");
  assert.equal((await h.deliver("[[send-file: report.txt]]", { mirrorToSession: true })).status, "ok");
  assert.equal(h.mirrors().length, 0);
  assert.equal(existsSync(h.scheduler.broadcasts.file), false);
});

test("old delivery callers without runId remain compatible and do not create index state", async t => {
  const h = fixture(t); const sent = await h.deliver("Legacy report", { runId: undefined, mirrorToSession: true });
  assert.equal(sent.status, "ok"); assert.equal(h.mirrors().length, 0); assert.equal(existsSync(h.scheduler.broadcasts.file), false);
});

test("read-only corrupt broadcast state does not block delivery or ordinary input and is never overwritten", async t => {
  const h = fixture(t), raw = "private corrupt original";
  writeFileSync(h.scheduler.broadcasts.file, raw);
  const sent = await h.deliver("still delivered", { mirrorToSession: true }); assert.equal(sent.status, "ok");
  await h.message("still accepted"); await until(() => prompts(h).length === 1);
  assert.equal(prompts(h)[0], "still accepted"); assert.equal(readFileSync(h.scheduler.broadcasts.file, "utf8"), raw);
});

test("ordinary input without unread cron data does not create a broadcast state file", async t => {
  const h = fixture(t); await h.message("plain message"); await until(() => prompts(h).length === 1);
  assert.equal(prompts(h)[0], "plain message"); assert.equal(existsSync(h.scheduler.broadcasts.file), false);
});

test("mirrors and reply references stay UTF-8 bounded with visible truncation and closing boundary", async t => {
  const h = fixture(t); const time = new Date().toISOString();
  for (let i = 0; i < 3; i++) h.scheduler.broadcasts.enqueueMirror("1", {
    jobId: "daily", jobName: '"'.repeat(80), runId: String(i).padStart(16, "0"), cwd: h.cwd, deliveredAt: time, summary: '"'.repeat(1490) + "😀",
  });
  await h.message("Bound the unread block"); await until(() => prompts(h).length === 1);
  const mirrors = block(prompts(h)[0]!, "Recent Scheduled Briefings");
  assert.ok(Buffer.byteLength(mirrors) <= MAX_CRON_MIRROR_CONTEXT_BYTES); assert.ok(mirrors.isWellFormed()); assert.match(mirrors, /reference data truncated/);
  assert.equal(h.scheduler.broadcasts.recordBroadcast({ chatKey: "1", messageId: 991, jobId: "daily", jobName: "Daily",
    runId: "1234567890abcdef", cwd: '"'.repeat(4096), deliveredAt: time, summary: "😀".repeat(512) }), true);
  await h.reply(991); await until(() => prompts(h).length === 2);
  const reference = block(prompts(h)[1]!, "Scheduled Broadcast Reply");
  assert.ok(Buffer.byteLength(reference) <= MAX_CRON_REPLY_CONTEXT_BYTES); assert.ok(reference.isWellFormed()); assert.match(reference, /reference data truncated/);
});
