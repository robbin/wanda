import test, { type TestContext } from "node:test";
import { ReviewFiles } from "../src/bridge/review-files.js";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { reviewFixture, ok, err } from "./review-helpers.js";
import { mockTelegram } from "./telegram-helpers.js";
import { t as text, commands, help } from "../src/i18n.js";
import { until } from "./helpers.js";
import { Watch } from "../src/acp/watch.js";
import { safeLogs } from "../src/ops/service.js";
import { formatProposalDetails, formatProposalSummary } from "../src/bridge/review-format.js";
import { formatReviewResult } from "../src/bridge/review-cli.js";
import { proposalDigest, proposalId, type ReviewProposal } from "../src/bridge/review.js";
import { splitPlainText } from "../src/telegram/formatter.js";
const sends = (h: ReturnType<typeof mockTelegram>) => h.calls.filter(c => c.method === "sendMessage");
const last = (h: ReturnType<typeof mockTelegram>) => String(sends(h).at(-1)?.payload.text);
const keyboardRows = (h: ReturnType<typeof mockTelegram>) =>
  ((sends(h).at(-1)!.payload.reply_markup as { inline_keyboard: { text: string; callback_data: string }[][] } | undefined)?.inline_keyboard ?? []);
const viewButton = (h: ReturnType<typeof mockTelegram>) => keyboardRows(h).flat().find(b => b.callback_data.startsWith("rv:s:"))!;
const batchCard = (h: ReturnType<typeof mockTelegram>) => {
  const buttons = keyboardRows(h).at(-1)!;
  return { approve: buttons[0]!.callback_data, reject: buttons[1]!.callback_data, messageId: h.lastId() };
};
const card = (h: ReturnType<typeof mockTelegram>) => {
  const buttons = keyboardRows(h)[0]!;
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
for (const locale of ["en", "zh"] as const) for (const count of [1, 2]) test(`automatic review delivery reuses one-shot approval cards: ${locale} ${count}`, async t => {
  const f = reviewFixture(t); f.archive([f.row("auto")]);
  const review = f.service(async input => ({ proposals: Array.from({ length: count }, (_, i) => f.candidate(input.events.map(e => e.anchor), `Durable preference ${i}.\n`)) }));
  const proposals = ok(await review.run()).proposals!;
  const h = mockTelegram(t, { review }, "normal", { locale, allowedIds: [2, 1] });
  await h.ui.deliverAutoReview({ proposals, consumed: 7, budgetReached: true, readOnly: false });
  assert.ok(last(h).includes(text(locale, "reviewAutoDone", { count: 7, proposals: count })));
  assert.ok(last(h).includes(text(locale, "reviewBudget"))); assert.ok(last(h).includes(text(locale, "reviewListHint")));
  assert.equal(sends(h).at(-1)!.payload.chat_id, "2"); assert.equal(sends(h).at(-1)!.payload.message_thread_id, undefined);
  assert.equal(existsSync(resolve(f.brain, "MEMORY.md")), false);
  const c = count === 1 ? card(h) : batchCard(h);
  assert.match(c.approve, count === 1 ? /^rv:a:/ : /^rv:ba:/);
  await h.callback(c.approve, c.messageId, 1); assert.equal(existsSync(resolve(f.brain, "MEMORY.md")), false);
  await Promise.all([h.callback(c.approve, c.messageId, 2, "first"), h.callback(c.approve, c.messageId, 2, "replay")]);
  for (const p of proposals) assert.equal(ok(review.show(p.proposalId)).proposal!.status, "approved");
  assert.equal(h.launches(), 0); assert.equal(existsSync(h.stateFile), false);
});

test("automatic review is silent for empty/aborted/shutdown/no-recipient deliveries and respects read-only", async t => {
  const f = reviewFixture(t); f.archive([f.row("auto")]); const review = f.service(), proposals = ok(await review.run()).proposals!;
  const payload = { proposals, consumed: 1, budgetReached: false, readOnly: false };
  const h = mockTelegram(t, { review }, "normal", { locale: "en" }), abort = new AbortController(); abort.abort();
  await h.ui.deliverAutoReview({ ...payload, proposals: [] }); await h.ui.deliverAutoReview(payload, abort.signal);
  assert.equal(h.calls.length, 0); assert.equal(h.ui.isReviewBusy(), false);
  await h.ui.deliverAutoReview({ ...payload, readOnly: true });
  assert.ok(last(h).includes(text("en", "reviewReadOnly"))); assert.ok(keyboardRows(h).flat().every(b => b.callback_data.startsWith("rv:s:")));
  const n = h.calls.length; h.ui.abortPendingOperations(); await h.ui.deliverAutoReview(payload); assert.equal(h.calls.length, n);
  const empty = mockTelegram(t, { review }, "normal", { allowedIds: [] }); await empty.ui.deliverAutoReview(payload); assert.equal(empty.calls.length, 0);
});

test("automatic review abort between chunks stops delivery and never binds unfinished cards", async t => {
  const f = reviewFixture(t); f.archive([f.row("auto")]); const review = f.service(); const p = ok(await review.run()).proposals![0]!;
  const controller = new AbortController();
  const h = mockTelegram(t, { review }, "normal", { api: method => { if (method === "sendMessage") controller.abort(); } });
  await assert.rejects(h.ui.deliverAutoReview({ proposals: Array.from({ length: 20 }, (_, i) => ({ ...p, proposalId: i.toString(16).padStart(64, "0"), rationale: "😀".repeat(140) })), consumed: 1, budgetReached: false, readOnly: false }, controller.signal), { name: "AbortError" });
  assert.equal(sends(h).length, 1); assert.equal(sends(h)[0]!.payload.reply_markup, undefined);
  assert.equal(ok(review.show(p.proposalId)).proposal!.status, "pending");
});

test("automatic review queued delivery checks abort before sending", async t => {
  const f = reviewFixture(t); f.archive([f.row("auto")]); const review = f.service(), proposals = ok(await review.run()).proposals!;
  let release!: () => void, entered = false;
  const h = mockTelegram(t, { review }, "normal", { api: async method => {
    if (method === "sendMessage" && !entered) { entered = true; await new Promise<void>(r => { release = r; }); }
  } });
  const payload = { proposals, consumed: 1, budgetReached: false, readOnly: false }, controller = new AbortController();
  const first = h.ui.deliverAutoReview(payload); await until(() => entered);
  const queued = h.ui.deliverAutoReview(payload, controller.signal);
  const rejection = assert.rejects(queued, { name: "AbortError" }); controller.abort(); release(); await first; await rejection;
  assert.equal(sends(h).length, 1);
});

test("review run is nonblocking/reentrant-safe and returns to initiating topic without interactive archive", async t => {
  const f = reviewFixture(t); f.archive([f.row("a")]); let release!: () => void, calls = 0;
  const review = f.service(async input => { calls++; await new Promise<void>(r => { release = r; }); return f.model(input, new AbortController().signal); });
  const h = mockTelegram(t, { review }, "normal", { locale: "en", messageBatchMs: 60000 });
  assert.equal(h.ui.isReviewBusy(), false);
  await h.message("/review run", 1, "private", 10); assert.equal(last(h), text("en", "reviewStarted"));
  assert.equal(h.ui.isReviewBusy(), true);
  await h.message("/review run", 1, "private", 20); assert.equal(last(h), text("en", "reviewBusy"));
  await h.message("/review list", 1, "private", 20); assert.ok(last(h).includes(text("en", "reviewEmpty")));
  await h.message("ordinary message", 1, "private", 20); assert.equal(calls, 1);
  release(); await until(() => sends(h).some(c => String(c.payload.text).includes("Reviewed 1 events")));
  const result = sends(h).find(c => String(c.payload.text).includes("Reviewed 1 events"))!; assert.equal(result.payload.message_thread_id, 10);
  assert.equal(existsSync(resolve(h.cwd, "history")), false); assert.equal(h.sent.length, 0);
  await until(() => !h.ui.isReviewBusy());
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
for (const locale of ["en", "zh"] as const) test("review list and run expose View buttons, /review show 1 resolves index, and 2-tap approval works: " + locale, async t => {
  const f = reviewFixture(t); f.archive([f.row("a")]); const review = f.service();
  const h = mockTelegram(t, { review }, "normal", { locale, hasTopicsEnabled: true, allowedIds: [1, 2] });
  await h.message("/review run", 1, "private", 10);
  await until(() => sends(h).some(c => String(c.payload.text).includes(text(locale, "reviewDone", { count: 1, proposals: 1 }))));
  const runRows = keyboardRows(h);
  assert.equal(runRows.length, 1); assert.equal(runRows[0]!.length, 3);
  assert.equal(runRows[0]![2]!.text, text(locale, "reviewDetailsButton"));
  assert.match(runRows[0]![2]!.callback_data, /^rv:s:[a-f0-9]{16}$/);
  const runListMsgId = h.lastId();
  // Wrong user, topic, or message cannot open via the show button.
  const beforeInvalid = sends(h).length;
  for (const [user, topic, msg] of [[2, 10, runListMsgId], [1, 20, runListMsgId], [1, 10, runListMsgId + 1]])
    await h.callback(runRows[0]![2]!.callback_data, msg!, user, undefined, topic);
  assert.equal(sends(h).length, beforeInvalid);
  // /review show 1 resolves from this topic's cached menu, not another topic's.
  await h.message("/review show 1", 1, "private", 20);
  assert.equal(last(h), text(locale, "reviewMissing"));
  await h.message("/review show 1", 1, "private", 10);
  assert.ok(!last(h).trimStart().startsWith("{"));
  assert.ok(last(h).includes("sourceAnchors"));
  // Tap 1: click View #1 directly on the /review run result.
  await h.callback(runRows[0]![2]!.callback_data, runListMsgId, 1, undefined, 10);
  const detailCard = card(h);
  assert.equal(h.launches(), 0); assert.equal(existsSync(h.stateFile), false);
  // Tap 2: click Approve on the opened detail card.
  await h.callback(detailCard.approve, detailCard.messageId, 1, undefined, 10);
  assert.equal(last(h), text(locale, "reviewApproved"));
  assert.equal(existsSync(resolve(f.brain, "MEMORY.md")), true);
  assert.equal(h.launches(), 0); assert.equal(existsSync(h.stateFile), false);
});
test("review detail formatter renders add, patch, remove and batch cleanly without truncating proposed text", async t => {
  const f = reviewFixture(t); f.archive([f.row("a")]);
  const longText = "Line 1\n" + "内容".repeat(400) + "\nEND_MARKER";
  writeFileSync(resolve(f.brain, "MEMORY.md"), "old-a\nold-b\n");
  const review = f.service(async input => ({
    proposals: [{
      operation: {
        op: "batch",
        operations: [
          { op: "patch", oldText: "old-a", text: longText },
          { op: "remove", oldText: "old-b\n" },
          { op: "add", text: "\nappended-tail\n" },
        ],
      },
      sourceAnchors: [input.events[0]!.anchor],
      rationale: "Update workspace path cleanly",
      uncertainty: "Double-check path preference",
    }],
  }));
  const p = ok(await review.run()).proposals![0]!;
  for (const locale of ["zh", "en"] as const) {
    const rendered = formatProposalDetails(p, locale);
    assert.ok(!rendered.trimStart().startsWith("{"));
    assert.ok(rendered.includes(longText));
    assert.ok(rendered.includes("END_MARKER"));
    assert.ok(rendered.includes("old-a"));
    assert.ok(rendered.includes("old-b"));
    assert.ok(rendered.includes("appended-tail"));
    assert.ok(rendered.includes(p.digest));
    assert.ok(rendered.includes(p.baseMemoryHash));
    assert.ok(rendered.includes(p.createdAt));
    assert.ok(rendered.includes("inputAnchors"));
    assert.ok(rendered.includes("Double-check path preference"));
  }
});
test("unsafe control characters are rejected at generation, disk load, and escaped with disabled approval in formatter", async t => {
  for (const payload of ["ok\x1b[2Jclear", "line1\rline2", "normal\u202espoof"]) {
    const f = reviewFixture(t); f.archive([f.row("a")]);
    const service = f.service(async input => ({
      proposals: [{ operation: { op: "add", text: payload }, sourceAnchors: [input.events[0]!.anchor], rationale: "test", uncertainty: "" }],
    }));
    err(await service.run(), "unsafe_proposal");
    assert.equal(existsSync(resolve(f.state, "review-state.json")), false);
  }
  // Compound emoji with ZWJ (\u200D) remains allowed.
  const fEmoji = reviewFixture(t); fEmoji.archive([fEmoji.row("a")]);
  const emojiProposal = ok(await fEmoji.service(async input => ({
    proposals: [{ operation: { op: "add", text: "Family: 👨‍👩‍👧‍👦\n" }, sourceAnchors: [input.events[0]!.anchor], rationale: "emoji ok", uncertainty: "" }],
  })).run()).proposals![0]!;
  assert.ok(formatProposalDetails(emojiProposal, "zh").includes("👨‍👩‍👧‍👦"));

  // Legacy/tampered proposal on disk with ESC/CR/bidi or U+034F/U+2028/U+2029 in anchors degrades to read-only state_invalid.
  const fDisk = reviewFixture(t); fDisk.archive([fDisk.row("a")]);
  const cleanService = fDisk.service();
  const base = ok(await cleanService.run()).proposals![0]!;
  const poisonedOp = { op: "add" as const, text: "hello\x1b[31mred\r\u202e" };
  const poisonedBase: Omit<ReviewProposal, "digest"> = {
    ...base,
    operation: poisonedOp,
    proposalId: proposalId(base.inputAnchors, poisonedOp),
  };
  const poisoned: ReviewProposal = { ...poisonedBase, digest: proposalDigest(poisonedBase) };
  writeFileSync(resolve(fDisk.state, "review-proposals.json"), JSON.stringify({
    version: 1, proposals: [poisoned], receipts: [],
  }) + "\n");
  const diskList = cleanService.list();
  assert.equal(diskList.kind, "error"); assert.equal(diskList.error, "state_invalid"); assert.equal(diskList.readOnly, true);
  const diskApprove = cleanService.approve(poisoned.proposalId, poisoned.digest);
  assert.equal(diskApprove.kind, "error"); assert.equal(diskApprove.error, "state_invalid");
  assert.equal(existsSync(resolve(fDisk.brain, "MEMORY.md")), false);

  for (const badAnchorChar of ["\u034f", "\u2028", "\u2029"]) {
    const fAnchor = reviewFixture(t); fAnchor.archive([fAnchor.row("a")]);
    const anchorSvc = fAnchor.service();
    const okBase = ok(await anchorSvc.run()).proposals![0]!;
    const badAnchor = okBase.inputAnchors[0]! + badAnchorChar;
    const badBase: Omit<ReviewProposal, "digest"> = {
      ...okBase,
      sourceAnchors: [badAnchor],
      inputAnchors: [badAnchor],
      proposalId: proposalId([badAnchor], okBase.operation),
    };
    const badProposal: ReviewProposal = { ...badBase, digest: proposalDigest(badBase) };
    writeFileSync(resolve(fAnchor.state, "review-proposals.json"), JSON.stringify({
      version: 1, proposals: [badProposal], receipts: [],
    }) + "\n");
    const anchorList = anchorSvc.list();
    assert.equal(anchorList.kind, "error"); assert.equal(anchorList.error, "state_invalid"); assert.equal(anchorList.readOnly, true);
    const anchorApprove = anchorSvc.approve(badProposal.proposalId, badProposal.digest);
    assert.equal(anchorApprove.kind, "error"); assert.equal(anchorApprove.error, "state_invalid");
  }

  // History containing U+034F / U+2028 / U+2029 sanitizes cleanly into contextSummary without triggering read-only degradation.
  const fHist = reviewFixture(t);
  fHist.archive([fHist.row("a", { text: "alpha\u034fbeta\u2028gamma\u2029delta" })]);
  const histSvc = fHist.service();
  const histProp = ok(await histSvc.run()).proposals![0]!;
  assert.equal(histProp.contextSummary.includes("\u034f"), false);
  assert.equal(histProp.contextSummary.includes("\u2028"), false);
  assert.equal(histProp.contextSummary.includes("\u2029"), false);
  const histList = ok(histSvc.list());
  assert.equal(histList.readOnly, false);
  assert.equal(ok(histSvc.approve(histProp.proposalId, histProp.digest)).kind, "ok");

  // Defense-in-depth: direct formatting escapes controls, adds security notice, and hides manual approve.
  const rendered = formatProposalDetails(poisoned, "zh");
  assert.equal(rendered.includes("\x1b"), false);
  assert.equal(rendered.includes("\r"), false);
  assert.equal(rendered.includes("\u202e"), false);
  assert.ok(rendered.includes("\\u001b"));
  assert.ok(rendered.includes("\\r"));
  assert.ok(rendered.includes("\\u202e"));
  assert.ok(!rendered.includes("/review approve"));
  const summary = formatProposalSummary({ ...poisoned, rationale: "bad\x1b[2J" }, 0, "zh");
  assert.equal(summary.includes("\x1b"), false);
  assert.ok(summary.includes("\\u001b"));
});
test("splitPlainText and multi-chunk /review show preserve verbatim fences, surrogate pairs, and fail closed on mid-send error", async t => {
  const longInfo = "```" + "a".repeat(109) + "\ncode line\n```";
  const multiFence = "```ts\n" + "const x = '😀';\n".repeat(400) + "```";
  const singleChunks = splitPlainText(longInfo, 4096);
  assert.deepEqual(singleChunks, [longInfo]);
  const multiChunks = splitPlainText(multiFence, 4096);
  assert.ok(multiChunks.length > 1);
  assert.equal(multiChunks.join(""), multiFence);
  for (const chunk of multiChunks) {
    assert.ok(chunk.length <= 4096);
    assert.equal(chunk.isWellFormed(), true);
  }

  const f = reviewFixture(t); f.archive([f.row("a")]);
  const body = longInfo + "\n" + "```md\n" + "line-😀-".repeat(600) + "\nEND_VERBATIM\n```";
  const review = f.service(async input => ({
    proposals: [{ operation: { op: "add", text: body }, sourceAnchors: [input.events[0]!.anchor], rationale: "verbatim check", uncertainty: "" }],
  }));
  const p = ok(await review.run()).proposals![0]!;
  let failLastChunk = false;
  let failedApproveCallback = "";
  const h = mockTelegram(t, { review }, "normal", {
    locale: "en",
    api: (method, payload) => {
      if (method !== "sendMessage") return undefined;
      if (failLastChunk && payload.reply_markup) {
        const kb = (payload.reply_markup as { inline_keyboard: { callback_data: string }[][] }).inline_keyboard;
        failedApproveCallback = kb[0]![0]!.callback_data;
        throw new Error("network boom");
      }
      return undefined;
    },
  });
  await h.message("/review show " + p.proposalId);
  const delivered = sends(h);
  assert.ok(delivered.length >= 2);
  assert.equal(delivered.map(c => String(c.payload.text)).join(""), formatProposalDetails(p, "en", { commandPrefix: "/review", telegramHint: true, actionable: true }));
  assert.equal(delivered[0]!.payload.reply_markup, undefined);
  assert.ok(delivered.at(-1)!.payload.reply_markup);

  // Failure on the final keyboard-bearing chunk must not bind its approval token.
  failLastChunk = true;
  await h.message("/review show " + p.proposalId);
  assert.match(failedApproveCallback, /^rv:a:[a-f0-9]{16}$/);
  failLastChunk = false;
  await h.callback(failedApproveCallback, h.lastId());
  assert.equal(ok(review.show(p.proposalId)).proposal!.status, "pending");
  assert.equal(existsSync(resolve(f.brain, "MEMORY.md")), false);
});
test("chat-deleted during sendMessage, callback ack, or review run prevents delivery and token/menu registration", async t => {
  const f = reviewFixture(t); f.archive([f.row("a")]); const review = f.service();
  const p = ok(await review.run()).proposals![0]!;
  let sendHook: (() => Promise<void>) | undefined;
  let ackHook: (() => Promise<void>) | undefined;
  const h = mockTelegram(t, { review }, "normal", {
    locale: "en",
    hasTopicsEnabled: true,
    api: async method => {
      if (method === "sendMessage" && sendHook) { const fn = sendHook; sendHook = undefined; await fn(); }
      if (method === "answerCallbackQuery" && ackHook) { const fn = ackHook; ackHook = undefined; await fn(); }
      return undefined;
    },
  });
  // 1) Race on /review list: delete chat while sendMessage is awaiting.
  sendHook = async () => { await h.manager.deleteChat("1:10"); };
  await h.message("/review list", 1, "private", 10);
  const listRow = keyboardRows(h)[0]![0]!;
  const listMsgId = h.lastId();
  const beforeCb = sends(h).length;
  await h.callback(listRow.callback_data, listMsgId, 1, undefined, 10);
  assert.equal(sends(h).length, beforeCb);
  await h.message("/review show 1", 1, "private", 10);
  assert.equal(last(h), text("en", "reviewMissing"));

  // 2) Race on /review show: delete chat while detail sendMessage is awaiting.
  sendHook = async () => { await h.manager.deleteChat("1:20"); };
  await h.message("/review show " + p.proposalId, 1, "private", 20);
  const detailCard = card(h);
  await h.callback(detailCard.approve, detailCard.messageId, 1, undefined, 20);
  assert.equal(ok(review.show(p.proposalId)).proposal!.status, "pending");

  // 3) Race on rv:s: callback: delete chat while answerCallbackQuery is awaiting.
  await h.message("/review list", 1, "private", 30);
  const showBtn30 = viewButton(h).callback_data, listMsg30 = h.lastId();
  const beforeAckRace = sends(h).length;
  ackHook = async () => { await h.manager.deleteChat("1:30"); };
  await h.callback(showBtn30, listMsg30, 1, undefined, 30);
  assert.equal(sends(h).length, beforeAckRace);

  // 4) Race on /review run: delete chat while review.run() is awaiting model completion.
  const fRun = reviewFixture(t); fRun.archive([fRun.row("a")]);
  let releaseModel!: () => void;
  const slowReview = fRun.service(async input => {
    await new Promise<void>(r => { releaseModel = r; });
    return fRun.model(input, new AbortController().signal);
  });
  const hRun = mockTelegram(t, { review: slowReview }, "normal", { locale: "en", hasTopicsEnabled: true });
  await hRun.message("/review run", 1, "private", 40);
  assert.equal(last(hRun), text("en", "reviewStarted"));
  const sendsAfterStart = sends(hRun).length;
  await hRun.manager.deleteChat("1:40");
  releaseModel();
  // Wait a few ticks for deliver() to settle and ensure nothing is sent or registered.
  await new Promise(r => setTimeout(r, 80));
  assert.equal(sends(hRun).length, sendsAfterStart);
  await hRun.message("/review show 1", 1, "private", 40);
  assert.equal(last(hRun), text("en", "reviewMissing"));
});
test("reviewShowActions (256 cap), reviewMenus (128 cap), empty list clearing, TTL, >20 cap, repeat & handled views, noNew+budget, recovery isolation, and CLI text", async t => {
  t.mock.method(Watch.prototype, "start", () => {});
  const f = reviewFixture(t); f.archive([f.row("a")]);
  const review = f.service();
  const p = ok(await review.run()).proposals![0]!;
  const h = mockTelegram(t, { review }, "normal", { locale: "zh", hasTopicsEnabled: true, stallRecoveryEnabled: true, stallTimeoutMs: 60000 });

  // 1) reviewMenus cap at 128 across distinct topics.
  for (let topic = 1; topic <= 129; topic++) await h.message("/review list", 1, "private", topic);
  await h.message("/review show 1", 1, "private", 1);
  assert.equal(last(h), text("zh", "reviewMissing"));
  await h.message("/review show 1", 1, "private", 129);
  assert.ok(last(h).includes(p.digest));

  // 2) reviewShowActions cap at 256: 257 lists evict the first button.
  const firstButtons: Array<{ data: string; msgId: number }> = [];
  for (let i = 0; i < 257; i++) {
    await h.message("/review list", 1, "private", 500);
    firstButtons.push({ data: viewButton(h).callback_data, msgId: h.lastId() });
  }
  const beforeEvicted = sends(h).length;
  await h.callback(firstButtons[0]!.data, firstButtons[0]!.msgId, 1, undefined, 500);
  assert.equal(sends(h).length, beforeEvicted);

  // 3) Repeated clicks on latest View #1 work, and viewing during a running turn leaves recovery intact.
  const latestBtn = firstButtons.at(-1)!;
  await h.callback(latestBtn.data, latestBtn.msgId, 1, undefined, 500);
  assert.ok(last(h).includes(p.digest));
  await h.message("silent-hold", 1, "private", 600);
  const turn = h.manager.snapshot("1:600").turn!, watch = h.manager["watch"], entry = watch["entries"].get(turn.sessionId)!;
  await h.message("/review list", 1, "private", 600);
  const runningBtn = viewButton(h).callback_data, runningMsgId = h.lastId();
  const stateBefore = readFileSync(h.stateFile), activity = entry.activity, sentBefore = h.sent.length;
  await h.callback(runningBtn, runningMsgId, 1, undefined, 600);
  assert.equal(entry.activity, activity); assert.equal(entry.recoverySuspended, false);
  assert.equal(h.manager.snapshot("1:600").turn, turn);
  assert.equal(h.sent.length, sentBefore); assert.deepEqual(readFileSync(h.stateFile), stateBefore);

  // 4) TTL expiry on View #1 and /review show 1.
  const now = Date.now(), clock = t.mock.method(Date, "now", () => now + 600001);
  const beforeExpired = sends(h).length;
  await h.callback(latestBtn.data, latestBtn.msgId, 1, undefined, 500);
  assert.equal(sends(h).length, beforeExpired);
  await h.message("/review show 1", 1, "private", 500);
  assert.equal(last(h), text("zh", "reviewMissing"));
  clock.mock.restore();

  // 5) Handled proposal re-viewed via View #1 has no approve/reject buttons and no manual approve hint; empty list clears menu.
  await h.message("/review list", 1, "private", 501);
  const btn501 = viewButton(h).callback_data, msg501 = h.lastId();
  ok(review.reject(p.proposalId));
  await h.callback(btn501, msg501, 1, undefined, 501);
  assert.equal(keyboardRows(h).length, 0);
  assert.ok(!last(h).includes("/review approve"));
  await h.message("/review list", 1, "private", 501);
  assert.ok(last(h).includes(text("zh", "reviewEmpty")));
  await h.message("/review show 1", 1, "private", 501);
  assert.equal(last(h), text("zh", "reviewMissing"));

  // 6) noNew + budgetReached preserves budget hint, and >20 list caps at 20 views plus one batch row.
  const many: ReviewProposal[] = Array.from({ length: 23 }, (_, i) => {
    const op = { op: "add" as const, text: `fact-${i}\n` };
    const item: Omit<ReviewProposal, "digest"> = { ...p, status: "pending", operation: op, rationale: `reason-${i}`, proposalId: proposalId(p.inputAnchors, op) };
    return { ...item, digest: proposalDigest(item) };
  });
  const fakeReview = {
    run: async () => ({ kind: "ok" as const, consumed: 0, noNew: true, budgetReached: true, proposals: [] }),
    list: () => ({ kind: "ok" as const, proposals: many }),
    show: (id: string) => { const found = many.find(item => item.proposalId === id); return found ? { kind: "ok" as const, proposal: found } : { kind: "error" as const, error: "missing", message: "missing" }; },
    approve: () => ({ kind: "error" as const, error: "missing", message: "missing" }),
    reject: () => ({ kind: "error" as const, error: "missing", message: "missing" }),
  };
  const h2 = mockTelegram(t, { review: fakeReview as unknown as typeof review }, "normal", { locale: "zh" });
  await h2.message("/review run");
  await until(() => sends(h2).some(c => String(c.payload.text).includes(text("zh", "reviewNoNew"))));
  assert.ok(last(h2).includes(text("zh", "reviewBudget")));
  await h2.message("/review list");
  const rows20 = keyboardRows(h2);
  assert.equal(rows20.length, 11);
  assert.equal(rows20.flat().length, 22);
  assert.equal(rows20.at(-1)![0]!.text, text("zh", "reviewBatchApproveButton", { count: 20 }));
  assert.ok(last(h2).includes("20."));
  assert.ok(!last(h2).includes("21."));

  // 7) Non-JSON CLI formatter covers list, show (actionable vs read-only), error, and noNew+budget.
  assert.ok(formatReviewResult({ kind: "ok", proposal: many[0]! }).includes("wanda review approve"));
  assert.ok(!formatReviewResult({ kind: "ok", proposal: many[0]!, readOnly: true }).includes("wanda review approve"));
  assert.ok(formatReviewResult({ kind: "ok", proposals: [many[0]!] }).includes("1. [Add]"));
  assert.equal(formatReviewResult({ kind: "error", error: "missing", message: "nope" }), "nope");
  const noNewCli = formatReviewResult({ kind: "ok", noNew: true, budgetReached: true });
  assert.ok(noNewCli.includes("No new interactive events") && noNewCli.includes("budget"));
});

async function mobileBatch(t: TestContext) {
  const f = reviewFixture(t);
  f.archive(Array.from({ length: 12 }, (_, i) => f.row(`event-${i}`)));
  const review = f.service(async () => ({ proposals: [0, 1, 2].map(i => ({
    ...f.candidate(["event-0"], `## Section ${i + 1}\nFull proposed fact ${i + 1}.\n`),
    rationale: `Reason ${i + 1}.\n\t` + "A durable preference. ".repeat(30),
  })) }));
  const proposals = ok(await review.run()).proposals!;
  return { ...f, review, proposals };
}

for (const locale of ["zh", "en"] as const) test(`three mobile summaries fit one message, headings/ellipsis, full audit and folded scope: ${locale}`, async t => {
  const f = await mobileBatch(t), h = mockTelegram(t, { review: f.review }, "normal", { locale });
  await h.message("/review list");
  assert.equal(sends(h).length, 1); assert.ok(last(h).length < 1000);
  for (const [i, p] of f.proposals.entries()) {
    const summary = formatProposalSummary(p, i, locale), lines = summary.split("\n");
    assert.equal(lines.length, 2); assert.ok(lines[0]!.includes(`MEMORY.md · Section ${i + 1} · #${p.proposalId.slice(0, 8)}`));
    assert.equal(Array.from(lines[1]!).length, 140); assert.ok(lines[1]!.endsWith("…"));
    assert.ok(last(h).includes(summary)); assert.ok(!last(h).includes(p.digest)); assert.ok(!last(h).includes("Full proposed"));
    const details = formatProposalDetails(p, locale, { telegramHint: true });
    assert.ok(details.includes(p.rationale)); assert.ok(details.includes(p.proposalId)); assert.ok(details.includes(p.digest));
    assert.ok(details.includes(p.baseMemoryHash)); assert.ok(details.includes("event-0"));
    assert.ok(details.includes(locale === "zh" ? "复盘批次范围：12 条事件" : "Reviewed batch scope: 12 events"));
    assert.ok(!details.includes("event-11"));
    assert.ok(formatProposalDetails(p, locale, { telegramHint: false }).includes("event-11"));
    assert.ok(formatProposalDetails({ ...p, status: "rejected" }, locale, { telegramHint: true }).includes("12"));
    assert.ok(formatReviewResult({ kind: "ok", proposal: p }).includes("event-11"));
  }
  const rows = keyboardRows(h);
  assert.deepEqual(rows.map(r => r.length), [2, 1, 2]);
  assert.equal(rows[2]![0]!.text, text(locale, "reviewBatchApproveButton", { count: 3 }));
  const base = f.proposals[0]!;
  for (const hashes of ["#", "##", "###"]) {
    const summary = formatProposalSummary({ ...base, operation: { op: "add", text: `${hashes} ${"😀".repeat(30)}\nbody` } }, 0, locale);
    assert.ok(summary.includes("😀".repeat(23) + "…")); assert.ok(summary.isWellFormed());
  }
  const clean = formatProposalSummary({ ...base, operation: { op: "remove", oldText: "### Name\u202e\x1b title\nbody" } }, 0, locale);
  assert.doesNotMatch(clean, /[\u202e\x1b]/); assert.ok(clean.includes("Name"));
  const noHeading = formatProposalSummary({ ...base, rationale: "short\n\t reason", operation: { op: "add", text: "plain text" } }, 0, locale);
  assert.ok(noHeading.includes(`MEMORY.md · #${base.proposalId.slice(0, 8)}`)); assert.ok(noHeading.endsWith("short reason"));
});

for (const locale of ["en", "zh"] as const) for (const decision of ["approve", "reject"] as const)
  test(`single list supports one-tap ${decision}, consumes sibling and clears keyboard: ${locale}`, async t => {
    const f = reviewFixture(t); f.archive([f.row("a")]); const review = f.service(); const p = ok(await review.run()).proposals![0]!;
    const h = mockTelegram(t, { review }, "normal", { locale });
    await h.message("/review list"); const c = card(h), rows = keyboardRows(h);
    assert.deepEqual(rows.map(r => r.map(b => b.text)), [[text(locale, "reviewApproveButton"), text(locale, "reviewRejectButton"), text(locale, "reviewDetailsButton")]]);
    await Promise.all([h.callback(c[decision], c.messageId), h.callback(c[decision === "approve" ? "reject" : "approve"], c.messageId)]);
    assert.equal(ok(review.show(p.proposalId)).proposal!.status, decision === "approve" ? "approved" : "rejected");
    assert.equal(existsSync(resolve(f.brain, "MEMORY.md")), decision === "approve");
    const edits = h.calls.filter(c => c.method === "editMessageReplyMarkup");
    assert.equal(edits.length, 1); assert.deepEqual(edits[0]!.payload.reply_markup, { inline_keyboard: [] });
    assert.equal(h.launches(), 0); assert.equal(existsSync(h.stateFile), false);
  });

for (const locale of ["en", "zh"] as const) for (const decision of ["approve", "reject"] as const)
  test(`batch ${decision} validates chat/topic/message, synchronous opposite-click consumption, replay and receipt: ${locale}`, async t => {
    const f = await mobileBatch(t);
    const h = mockTelegram(t, { review: f.review }, "normal", { locale, hasTopicsEnabled: true, allowedIds: [1, 2] });
    await h.message("/review list", 1, "private", 10); const c = batchCard(h);
    assert.match(c.approve, /^rv:ba:[a-f0-9]{16}$/); assert.match(c.reject, /^rv:br:[a-f0-9]{16}$/);
    assert.equal(c.approve.slice(6), c.reject.slice(6)); assert.ok(Buffer.byteLength(c.approve) < 64);
    for (const [user, topic, msg] of [[2, 10, c.messageId], [1, 20, c.messageId], [1, 10, c.messageId + 1], [999, 10, c.messageId]])
      await h.callback(c[decision], msg!, user, undefined, topic);
    // A single-decision prefix cannot reinterpret a batch token.
    await h.callback(c.approve.replace("rv:ba:", "rv:a:"), c.messageId, 1, undefined, 10);
    assert.ok(ok(f.review.list()).proposals!.every(p => p.status === "pending"));
    const approve = t.mock.method(f.review, "approveBatch"), reject = t.mock.method(f.review, "rejectBatch");
    await Promise.all([h.callback(c[decision], c.messageId, 1, "first", 10), h.callback(c[decision === "approve" ? "reject" : "approve"], c.messageId, 1, "other", 10)]);
    await h.callback(c[decision], c.messageId, 1, "replay", 10);
    assert.equal(approve.mock.callCount() + reject.mock.callCount(), 1);
    assert.ok(ok(f.review.list(true)).proposals!.every(p => p.status === (decision === "approve" ? "approved" : "rejected")));
    if (decision === "approve") assert.equal(readFileSync(resolve(f.brain, "MEMORY.md"), "utf8"), f.proposals.map(p => p.operation.op === "add" ? p.operation.text : "").join(""));
    else assert.equal(existsSync(resolve(f.brain, "MEMORY.md")), false);
    const receipts = sends(h).filter(c => c.payload.text === text(locale, decision === "approve" ? "reviewBatchApproved" : "reviewBatchRejected", { count: 3 }));
    assert.equal(receipts.length, 1); assert.equal(receipts[0]!.payload.message_thread_id, 10);
    const edits = h.calls.filter(c => c.method === "editMessageReplyMarkup");
    assert.equal(edits.length, 1); assert.equal(edits[0]!.payload.message_id, c.messageId);
    assert.deepEqual(edits[0]!.payload.reply_markup, { inline_keyboard: [] });
    assert.equal(h.launches(), 0); assert.equal(existsSync(h.stateFile), false);
  });

test("batch actions share 128 cap, TTL, topic deletion and dispose lifecycle", async t => {
  const f = await mobileBatch(t), h = mockTelegram(t, { review: f.review }, "normal", { hasTopicsEnabled: true, locale: "en" });
  const cards = [];
  for (let i = 0; i < 129; i++) { await h.message("/review list", 1, "private", 10); cards.push(batchCard(h)); }
  await h.callback(cards[0]!.approve, cards[0]!.messageId, 1, undefined, 10);
  assert.equal(ok(f.review.list()).proposals!.length, 3);
  const now = Date.now(), clock = t.mock.method(Date, "now", () => now + 600001), latest = cards.at(-1)!;
  await h.callback(latest.reject, latest.messageId, 1, undefined, 10); clock.mock.restore();
  assert.equal(ok(f.review.list()).proposals!.length, 3);
  await h.message("/review list", 1, "private", 20); const deleted = batchCard(h);
  await h.message("/topic delete", 1, "private", 20); const count = sends(h).length;
  await h.callback(deleted.reject, deleted.messageId, 1, undefined, 20);
  assert.equal(sends(h).length, count); assert.equal(ok(f.review.list()).proposals!.length, 3);
  await h.message("/review list", 1, "private", 30); const disposed = batchCard(h);
  await h.ui.dispose(); await h.callback(disposed.approve, disposed.messageId, 1, undefined, 30);
  assert.equal(ok(f.review.list()).proposals!.length, 3); assert.equal(existsSync(resolve(f.brain, "MEMORY.md")), false);
});

for (const mode of ["queued", "running"] as const) test(`batch callbacks do not alter ${mode} input/recovery/state`, async t => {
  t.mock.method(Watch.prototype, "start", () => {});
  const f = await mobileBatch(t), h = mockTelegram(t, { review: f.review }, "normal", { locale: "en", messageBatchMs: mode === "queued" ? 60000 : 0, stallRecoveryEnabled: true, stallTimeoutMs: 60000 });
  await h.message(mode === "queued" ? "pending input" : "silent-hold");
  const turn = h.manager.snapshot("1").turn;
  const entry = turn ? h.manager["watch"]["entries"].get(turn.sessionId) : undefined, activity = entry?.activity;
  const state = readFileSync(h.stateFile), sent = h.sent.length, launches = h.launches();
  await h.message("/review list"); const c = batchCard(h);
  await h.callback(mode === "queued" ? c.approve : c.reject, c.messageId);
  assert.deepEqual(readFileSync(h.stateFile), state); assert.equal(h.sent.length, sent); assert.equal(h.launches(), launches);
  assert.equal(h.manager.snapshot("1").turn, turn);
  if (entry) { assert.equal(entry.activity, activity); assert.equal(entry.recoverySuspended, false); }
});

for (const locale of ["zh", "en"] as const) test(`batch failures identify item, preserve pending, and never misreport uncertain write: ${locale}`, async t => {
  const f = await mobileBatch(t), h = mockTelegram(t, { review: f.review }, "normal", { locale });
  const path = resolve(f.brain, "MEMORY.md");
  await h.message("/review list"); let c = batchCard(h);
  writeFileSync(path, "external"); await h.callback(c.approve, c.messageId);
  assert.equal(last(h), text(locale, "reviewBatchFailed", { item: "", reason: text(locale, "reviewBatchConflict") }));
  assert.equal(readFileSync(path, "utf8"), "external"); assert.equal(ok(f.review.list()).proposals!.length, 3);
  await h.message("/review list"); c = batchCard(h);
  const fail = t.mock.method(f.review, "approveBatch", () => ({ kind: "error" as const, error: "budget", message: "budget", failedIndex: 1 }));
  await h.callback(c.approve, c.messageId);
  assert.equal(last(h), text(locale, "reviewBatchFailed", { item: "#2: ", reason: text(locale, "reviewBatchBudget") })); fail.mock.restore();
  // A real post-write status failure must never claim no write / rollback.
  const f2 = await mobileBatch(t), h2 = mockTelegram(t, { review: f2.review }, "normal", { locale });
  await h2.message("/review list"); c = batchCard(h2);
  const save = t.mock.method(ReviewFiles.prototype, "save", () => { throw new Error("status failure"); });
  await h2.callback(c.approve, c.messageId); save.mock.restore();
  assert.equal(last(h2), text(locale, "reviewUncertain")); assert.ok(existsSync(resolve(f2.brain, "MEMORY.md")));
});

test("batch list filters unsafe/handled items, read-only hides decisions, failure index uses displayed numbering", async t => {
  const f = await mobileBatch(t), h = mockTelegram(t, { review: f.review }, "normal", { locale: "en" });
  const mixed = [{ ...f.proposals[0]!, status: "rejected" as const }, { ...f.proposals[0]!, rationale: "bad\x1b" }, f.proposals[1]!, f.proposals[2]!];
  const list = t.mock.method(f.review, "list", () => ({ kind: "ok" as const, proposals: mixed }));
  await h.message("/review list"); const c = batchCard(h);
  assert.equal(keyboardRows(h).at(-1)![0]!.text, text("en", "reviewBatchApproveButton", { count: 2 }));
  const decision = t.mock.method(f.review, "approveBatch", (items: Array<{ proposalId: string; digest: string }>) => {
    assert.deepEqual(items, f.proposals.slice(1).map(({ proposalId, digest }) => ({ proposalId, digest })));
    return { kind: "error" as const, error: "no_match", message: "conflict", failedIndex: 1 };
  });
  await h.callback(c.approve, c.messageId);
  assert.equal(last(h), text("en", "reviewBatchFailed", { item: "#4: ", reason: text("en", "reviewBatchContentConflict") })); decision.mock.restore();
  list.mock.mockImplementation(() => ({ kind: "ok" as const, proposals: mixed, readOnly: true }));
  await h.message("/review list"); assert.ok(keyboardRows(h).flat().every(b => b.callback_data.startsWith("rv:s:")));
  list.mock.mockImplementation(() => ({ kind: "ok" as const, proposals: mixed.slice(0, 3) }));
  await h.message("/review list"); assert.ok(keyboardRows(h).flat().every(b => b.callback_data.startsWith("rv:s:")));
});

for (const failure of ["send-failed", "deleted-during-send"] as const) test(`batch token is not bound on ${failure}`, async t => {
  const f = await mobileBatch(t); let callback = "", active = true;
  const h = mockTelegram(t, { review: f.review }, "normal", { locale: "en", hasTopicsEnabled: true, api: async (method, payload) => {
    if (active && method === "sendMessage" && payload.reply_markup) {
      active = false;
      const rows = (payload.reply_markup as { inline_keyboard: { callback_data: string }[][] }).inline_keyboard;
      callback = rows.at(-1)![0]!.callback_data;
      if (failure === "send-failed") throw new Error("network failed");
      await h.manager.deleteChat("1:10");
    }
    return undefined;
  } });
  await h.message("/review list", 1, "private", 10);
  assert.match(callback, /^rv:ba:/);
  await h.callback(callback, h.lastId(), 1, undefined, 10);
  assert.equal(ok(f.review.list()).proposals!.length, 3); assert.equal(existsSync(resolve(f.brain, "MEMORY.md")), false);
});
