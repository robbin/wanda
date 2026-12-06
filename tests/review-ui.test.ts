import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { reviewFixture, ok } from "./review-helpers.js";
import { mockTelegram } from "./telegram-helpers.js";
import { t as text, commands, help } from "../src/i18n.js";
import { until } from "./helpers.js";
import { Watch } from "../src/acp/watch.js";
import { safeLogs } from "../src/ops/service.js";
const sends = (h: ReturnType<typeof mockTelegram>) => h.calls.filter(c => c.method === "sendMessage");
const last = (h: ReturnType<typeof mockTelegram>) => String(sends(h).at(-1)?.payload.text);
const card = (h: ReturnType<typeof mockTelegram>) => {
  const buttons = (sends(h).at(-1)!.payload.reply_markup as { inline_keyboard: { callback_data: string }[][] }).inline_keyboard[0]!;
  return { approve: buttons[0]!.callback_data, reject: buttons[1]!.callback_data, messageId: h.lastId() };
};
for (const locale of ["en", "zh"] as const) test("review bilingual local reads do not start ACP, mutate state, flush or invalidate recovery: " + locale, async t => {
  t.mock.method(Watch.prototype, "start", () => {});
  const f = reviewFixture(t); f.archive([f.row("a")]); const review = f.service(); const p = ok(await review.run()).proposals![0]!;
  const h = mockTelegram(t, { review }, "normal", { locale, languageCode: locale, messageBatchMs: 60000, stallRecoveryEnabled: true });
  await h.message("/review"); await h.message("/review list"); await h.message("/review show " + p.proposalId);
  assert.equal(h.launches(), 0); assert.equal(existsSync(h.stateFile), false);
  assert.ok(last(h).includes(p.digest)); assert.ok(last(h).includes(p.baseMemoryHash)); assert.ok(last(h).includes(p.operation.op)); assert.ok(last(h).includes("sourceAnchors"));
  assert.equal(await h.manager.nativeCommand("1", "/REVIEW run"), false);
  await h.message("pending ordinary input"); const state = readFileSync(h.stateFile);
  await h.message("/review"); assert.equal(h.sent.length, 0); assert.deepEqual(readFileSync(h.stateFile), state);
  assert.ok(commands(locale).some(c => c.command === "review")); assert.ok(help(locale).includes("/review"));
  await h.message("/review what"); assert.equal(last(h), text(locale, "reviewUsage"));
  for (const digest of ["", p.digest.slice(0, 8), p.digest.slice(0, 63), "x".repeat(64), p.digest + "0"]) {
    await h.message("/review approve " + p.proposalId + (digest ? " " + digest : "")); assert.equal(last(h), text(locale, "reviewFingerprint"));
  }
  await h.message("/review approve " + p.proposalId + " " + p.digest.toUpperCase()); assert.equal(last(h), text(locale, "reviewApproved"));
  assert.equal(h.launches(), 0); assert.equal(h.sent.length, 0); assert.deepEqual(readFileSync(h.stateFile), state);
});
test("review during a running turn leaves guarded recovery intact", async t => {
  t.mock.method(Watch.prototype, "start", () => {});
  const f = reviewFixture(t), h = mockTelegram(t, { review: f.service() }, "normal", { locale: "en", stallRecoveryEnabled: true, stallTimeoutMs: 60000 });
  await h.message("silent-hold"); const turn = h.manager.snapshot("1").turn!, watch = h.manager["watch"], entry = watch["entries"].get(turn.sessionId)!;
  const state = readFileSync(h.stateFile), activity = entry.activity, sent = h.sent.length;
  await h.message("/review"); await h.message("/review list");
  assert.equal(entry.activity, activity); assert.equal(entry.recoverySuspended, false); assert.equal(h.manager.snapshot("1").turn, turn);
  assert.equal(h.sent.length, sent); assert.deepEqual(readFileSync(h.stateFile), state);
});
for (const locale of ["en", "zh"] as const) for (const decision of ["approve", "reject"] as const) test(`review one-shot full-digest binding, wrong chat/topic/message isolation: ${locale} ${decision}`, async t => {
  const f = reviewFixture(t); f.archive([f.row("a")]); const review = f.service(); const p = ok(await review.run()).proposals![0]!;
  const h = mockTelegram(t, { review }, "normal", { locale, hasTopicsEnabled: true, allowedIds: [1, 2] });
  await h.message("/review show " + p.proposalId, 1, "private", 10); const c = card(h); assert.ok(Buffer.byteLength(c.approve) < 64);
  for (const [user, topic, message] of [[2, 10, c.messageId], [1, 20, c.messageId], [1, 10, c.messageId + 1], [999, 10, c.messageId]])
    await h.callback(c[decision], message!, user, undefined, topic);
  assert.equal(ok(review.show(p.proposalId)).proposal!.status, "pending");
  await Promise.all([h.callback(c[decision], c.messageId, 1, "first", 10), h.callback(c[decision], c.messageId, 1, "duplicate", 10)]);
  assert.equal(ok(review.show(p.proposalId)).proposal!.status, decision === "approve" ? "approved" : "rejected");
  assert.equal(existsSync(resolve(f.brain, "MEMORY.md")), decision === "approve");
  assert.equal(h.launches(), 0); assert.equal(existsSync(h.stateFile), false);
  assert.ok(sends(h).filter(c => String(c.payload.text).includes(text(locale, decision === "approve" ? "reviewApproved" : "reviewRejected"))).every(c => c.payload.message_thread_id === 10));
});
test("review run is nonblocking/reentrant-safe and returns to initiating topic without interactive archive", async t => {
  const f = reviewFixture(t); f.archive([f.row("a")]); let release!: () => void, calls = 0;
  const review = f.service(async input => { calls++; await new Promise<void>(r => { release = r; }); return f.model(input, new AbortController().signal); });
  const h = mockTelegram(t, { review }, "normal", { locale: "en", messageBatchMs: 60000 });
  await h.message("/review run", 1, "private", 10); assert.equal(last(h), text("en", "reviewStarted"));
  await h.message("/review run", 1, "private", 20); assert.equal(last(h), text("en", "reviewBusy"));
  await h.message("/review list", 1, "private", 20); assert.ok(last(h).includes(text("en", "reviewEmpty")));
  await h.message("ordinary message", 1, "private", 20); assert.equal(calls, 1);
  release(); await until(() => sends(h).some(c => String(c.payload.text).includes("Reviewed 1 events")));
  const result = sends(h).find(c => String(c.payload.text).includes("Reviewed 1 events"))!; assert.equal(result.payload.message_thread_id, 10);
  assert.equal(existsSync(resolve(h.cwd, "history")), false); assert.equal(h.sent.length, 0);
});
test("review buttons expire after 10 minutes, cap at 128, and deletion invalidates without fallback", async t => {
  const f = reviewFixture(t); f.archive([f.row("a")]); const review = f.service(); const p = ok(await review.run()).proposals![0]!;
  const h = mockTelegram(t, { review }, "normal", { locale: "en", hasTopicsEnabled: true }); const cards = [];
  for (let i = 0; i < 129; i++) { await h.message("/review show " + p.proposalId, 1, "private", 10); cards.push(card(h)); }
  await h.callback(cards[0]!.approve, cards[0]!.messageId, 1, undefined, 10); assert.equal(ok(review.show(p.proposalId)).proposal!.status, "pending");
  const now = Date.now(), clock = t.mock.method(Date, "now", () => now + 600001), c = cards.at(-1)!;
  await h.callback(c.approve, c.messageId, 1, undefined, 10); assert.equal(ok(review.show(p.proposalId)).proposal!.status, "pending"); clock.mock.restore();
  await h.message("/review show " + p.proposalId, 1, "private", 10); const latest = card(h);
  await h.message("/topic delete", 1, "private", 10); const count = sends(h).length;
  await h.callback(latest.approve, latest.messageId, 1, undefined, 10); assert.equal(ok(review.show(p.proposalId)).proposal!.status, "pending"); assert.equal(sends(h).length, count);
});
test("review button base-memory drift refuses, text reject preserves consumption, logs are closed-schema", async t => {
  const f = reviewFixture(t); f.archive([f.row("a")]); const review = f.service(); const p = ok(await review.run()).proposals![0]!;
  const h = mockTelegram(t, { review }, "normal", { locale: "zh" });
  await h.message("/review show " + p.proposalId); const c = card(h); writeFileSync(resolve(f.brain, "MEMORY.md"), "human edit");
  await h.callback(c.approve, c.messageId); assert.equal(last(h), text("zh", "reviewConflict"));
  await h.message("/review reject " + p.proposalId); assert.equal(last(h), text("zh", "reviewRejected"));
  assert.equal(ok(await review.run()).noNew, true);
  assert.equal(readFileSync(resolve(f.brain, "MEMORY.md"), "utf8"), "human edit");
  const result = safeLogs(JSON.stringify({ event: "review_run_completed", pid: 42, prompt: "private", token: "secret" }), 1);
  assert.deepEqual(JSON.parse(result), { event: "review_run_completed", pid: 42 });
});
