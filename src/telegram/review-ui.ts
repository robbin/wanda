import { InlineKeyboard, type Context } from "grammy";
import { randomBytes } from "node:crypto";
import { ReviewService, batchProposalDigest, proposalHasUnsafeControl, type ReviewBatchItem, type ReviewProposal, type ReviewResult } from "../bridge/review/review.js";
import type { ReviewAutoDelivery } from "../bridge/review/scheduler.js";
import { formatProposalDetails, formatProposalSummary } from "../bridge/review/format.js";
import { parseChatKey } from "./topics.js";
import { log } from "../logger.js";
import { t, resolveLocale, type Locale, type MessageKey } from "../i18n.js";
import { MAX_PENDING_DELIVERIES, MENU_TTL, type TelegramUiHost } from "./ui-host.js";

interface ReviewAction { chatKey: string; messageId: number; proposalId: string; digest: string; expires: number }
interface ReviewBatchAction { chatKey: string; messageId: number; items: ReviewBatchItem[]; batchDigest: string; listIndices: number[]; expires: number }
interface ReviewShowAction { chatKey: string; messageId: number; proposalId: string; expires: number }
interface ReviewMenu { proposalIds: string[]; expires: number }

const MAX_REVIEW_ACTIONS = 128;
const MAX_REVIEW_SHOW_ACTIONS = 256;
const MAX_REVIEW_MENUS = 128;

export function createReviewUi(host: TelegramUiHost, review: ReviewService) {
  let reviewJob: Promise<unknown> | undefined;
  // Shared cap and lifecycle for single and batch decisions.
  const reviewActions = new Map<string, ReviewAction | ReviewBatchAction>();
  const reviewShowActions = new Map<string, ReviewShowAction>();
  const reviewMenus = new Map<string, ReviewMenu>();
  const inFlightReviewSends = new Set<{ chatKey: string; invalidated: boolean }>();

  const consumeReviewMessage = (chatKey: string, messageId: number) => {
    for (const [token, action] of reviewActions)
      if (action.chatKey === chatKey && action.messageId === messageId) reviewActions.delete(token);
  };
  const isReviewFlightLive = (flight: { chatKey: string; invalidated: boolean }) =>
    !flight.invalidated && !host.shutdownSignal.aborted && !host.isTopicDeleted(flight.chatKey);
  const prune = () => {
    const now = Date.now();
    for (const [token, action] of reviewActions) if (action.expires <= now) reviewActions.delete(token);
    for (const [token, action] of reviewShowActions) if (action.expires <= now) reviewShowActions.delete(token);
    for (const [chatKey, menu] of reviewMenus) if (menu.expires <= now) reviewMenus.delete(chatKey);
  };
  const clearChat = (chatKey: string) => {
    for (const entry of inFlightReviewSends) if (entry.chatKey === chatKey) entry.invalidated = true;
    for (const [token, action] of reviewActions) if (action.chatKey === chatKey) reviewActions.delete(token);
    for (const [token, action] of reviewShowActions) if (action.chatKey === chatKey) reviewShowActions.delete(token);
    reviewMenus.delete(chatKey);
  };
  const reviewErrorKey = (result: Extract<ReviewResult, { kind: "error" }>): MessageKey => {
    const keys: Record<string, MessageKey> = {
      busy: "reviewBusy", state_invalid: "reviewReadOnly", state_budget: "reviewReadOnly",
      digest_mismatch: "reviewFingerprint", conflict: "reviewConflict", locked: "reviewLocked", expired: "reviewExpired", not_pending: "reviewExpired",
      missing: "reviewMissing", approval_uncertain: "reviewUncertain", batch_limit: "reviewBatchLimit",
      no_match: "reviewBatchContentConflict", multiple_matches: "reviewBatchContentConflict", budget: "reviewBatchBudget",
      unsafe_content: "reviewBatchUnsafe", unsafe_proposal: "reviewBatchUnsafe", invalid_text: "reviewBatchUnsafe",
    };
    if (result.readOnly) log("review_state_invalid");
    return keys[result.error] ?? "reviewFailed";
  };
  const resolveReviewId = (chatKey: string, raw: string): string => {
    if (!/^[1-9]\d*$/.test(raw)) return raw;
    const menu = reviewMenus.get(chatKey);
    if (!menu || menu.expires <= Date.now()) return raw;
    return menu.proposalIds[Number(raw) - 1] ?? raw;
  };
  const sendReviewDetail = async (
    chatKey: string, locale: Locale, p: ReviewProposal, readOnly: boolean,
    parentFlight?: { chatKey: string; invalidated: boolean }, signal?: AbortSignal, header?: string,
  ) => {
    const flight = parentFlight ?? { chatKey, invalidated: false };
    if (!parentFlight) inFlightReviewSends.add(flight);
    try {
      if (!isReviewFlightLive(flight)) return;
      const actionable = p.status === "pending" && !readOnly && !proposalHasUnsafeControl(p);
      // Store already validates and scans all material; show the ENTIRE proposal verbatim, split
      // across plain-text chunks without rewriting Markdown. The button binds only after all sends succeed.
      const details = formatProposalDetails(p, locale, { commandPrefix: "/review", telegramHint: true, actionable });
      prune();
      let token: string; do { token = randomBytes(8).toString("hex"); } while (reviewActions.has(token));
      const keyboard = actionable ? new InlineKeyboard().text(t(locale, "reviewApproveButton"), "rv:a:" + token).text(t(locale, "reviewRejectButton"), "rv:r:" + token) : undefined;
      const messageId = await host.sendPlainChunks(chatKey, (readOnly ? t(locale, "reviewReadOnly") + "\n\n" : "") + (header ? header + "\n\n" : "") + details, keyboard, signal);
      if (actionable && !signal?.aborted && isReviewFlightLive(flight)) {
        prune(); if (reviewActions.size >= MAX_REVIEW_ACTIONS) reviewActions.delete(reviewActions.keys().next().value!);
        reviewActions.set(token, { chatKey, messageId, proposalId: p.proposalId, digest: p.digest, expires: Date.now() + MENU_TTL });
      }
    } finally { if (!parentFlight) inFlightReviewSends.delete(flight); }
  };
  const sendReviewList = async (
    chatKey: string, locale: Locale, proposals: ReviewProposal[], header: string, footer: string, readOnly: boolean,
    parentFlight?: { chatKey: string; invalidated: boolean }, signal?: AbortSignal,
  ) => {
    const flight = parentFlight ?? { chatKey, invalidated: false };
    if (!parentFlight) inFlightReviewSends.add(flight);
    try {
      if (!isReviewFlightLive(flight)) return;
      const shown = proposals.slice(0, 20);
      prune();
      const pendingTokens: Array<{ token: string; proposalId: string }> = [];
      const actionable = readOnly ? [] : shown.filter(p => p.status === "pending" && !proposalHasUnsafeControl(p));
      if (shown.length === 1 && actionable.length === 1) {
        await sendReviewDetail(chatKey, locale, shown[0]!, readOnly, flight, signal, header);
        if (!signal?.aborted && isReviewFlightLive(flight)) {
          reviewMenus.delete(chatKey);
          while (reviewMenus.size >= MAX_REVIEW_MENUS) reviewMenus.delete(reviewMenus.keys().next().value!);
          reviewMenus.set(chatKey, { proposalIds: [shown[0]!.proposalId], expires: Date.now() + MENU_TTL });
        }
        return;
      }
      let decisionToken: string;
      do { decisionToken = randomBytes(8).toString("hex"); } while (reviewActions.has(decisionToken));
      const keyboard = shown.length ? new InlineKeyboard() : undefined;
      shown.forEach((p, index) => {
        let token: string; do { token = randomBytes(8).toString("hex"); } while (reviewShowActions.has(token) || pendingTokens.some(item => item.token === token));
        pendingTokens.push({ token, proposalId: p.proposalId });
        keyboard!.text(t(locale, "reviewShowButton", { number: index + 1 }), "rv:s:" + token);
        if (index % 2 === 1 && index < shown.length - 1) keyboard!.row();
      });
      if (actionable.length >= 2) keyboard!.row()
        .text(t(locale, "reviewBatchRejectButton"), "rv:br:" + decisionToken);
      const text = [
        readOnly ? t(locale, "reviewReadOnly") : "",
        header,
        ...shown.map((p, index) => formatProposalSummary(p, index, locale)),
        shown.length ? footer : "",
      ].filter(Boolean).join("\n\n");
      const messageId = await host.sendPlainChunks(chatKey, text, keyboard, signal);
      if (signal?.aborted || !isReviewFlightLive(flight)) return;
      prune();
      if (!shown.length) { reviewMenus.delete(chatKey); return; }
      const expires = Date.now() + MENU_TTL;
      if (actionable.length >= 2) {
        if (reviewActions.size >= MAX_REVIEW_ACTIONS) reviewActions.delete(reviewActions.keys().next().value!);
        const items = actionable.map(({ proposalId, digest }) => ({ proposalId, digest }));
        reviewActions.set(decisionToken, { chatKey, messageId, expires, items, batchDigest: batchProposalDigest(items), listIndices: actionable.map(p => shown.indexOf(p)) });
      }
      for (const item of pendingTokens) {
        if (reviewShowActions.size >= MAX_REVIEW_SHOW_ACTIONS) reviewShowActions.delete(reviewShowActions.keys().next().value!);
        reviewShowActions.set(item.token, { chatKey, messageId, proposalId: item.proposalId, expires });
      }
      reviewMenus.delete(chatKey);
      while (reviewMenus.size >= MAX_REVIEW_MENUS) reviewMenus.delete(reviewMenus.keys().next().value!);
      reviewMenus.set(chatKey, { proposalIds: shown.map(p => p.proposalId), expires });
    } finally { if (!parentFlight) inFlightReviewSends.delete(flight); }
  };

  const registerCommand = () => {
    host.bot.command("review", host.safe(async ctx => {
      const parts = host.argument(ctx).split(/\s+/).filter(Boolean), action = parts[0]?.toLowerCase() ?? "list", id = parts[1] ?? "";
      if (!(action === "list" && parts.length <= 1 || action === "run" && parts.length === 1 ||
        action === "show" && parts.length === 2 || action === "approve" && (parts.length === 2 || parts.length === 3) ||
        action === "reject" && (parts.length === 2 || parts.length === 3))) { await host.reply(ctx, host.ct(ctx, "reviewUsage")); return; }
      const chatKey = host.key(ctx), locale = resolveLocale(ctx.from?.language_code, host.config.locale ?? "auto", host.manager.locale(chatKey));
      if (action === "run") {
        if (reviewJob || host.pendingDeliveries() >= MAX_PENDING_DELIVERIES) { await host.reply(ctx, host.ct(ctx, "reviewBusy")); return; }
        if (host.shutdownSignal.aborted || host.isTopicDeleted(chatKey)) return;
        log("review_run_started");
        // Register before the first await, and return promptly to the polling loop. Never use
        // the chat input queue, userInput, runIsolatedTask or the normal archive stream.
        const flight = { chatKey, invalidated: false };
        inFlightReviewSends.add(flight);
        const job = review.run({ signal: host.shutdownSignal });
        reviewJob = job;
        const notice = host.reply(ctx, host.ct(ctx, "reviewStarted"));
        const admitted = host.deliver(async () => {
          try {
            const result = await job;
            await notice;
            log(result.kind === "ok" ? "review_run_completed" : "review_run_failed");
            if (!isReviewFlightLive(flight)) return;
            await host.ordered(chatKey, async () => {
              if (!isReviewFlightLive(flight)) return;
              if (result.kind === "error") { await host.send(chatKey, t(locale, reviewErrorKey(result))); return; }
              const budget = result.budgetReached ? "\n" + t(locale, "reviewBudget") : "";
              if (result.noNew) { await host.send(chatKey, t(locale, "reviewNoNew") + budget); return; }
              const proposals = result.proposals ?? [];
              if (!proposals.length) {
                await host.send(chatKey, t(locale, "reviewDoneEmpty", { count: result.consumed ?? 0 }) + budget);
                return;
              }
              const header = t(locale, "reviewDone", { count: result.consumed ?? 0, proposals: proposals.length }) + budget;
              await sendReviewList(chatKey, locale, proposals, header, t(locale, "reviewListHint"), !!result.readOnly, flight);
            });
          } finally {
            inFlightReviewSends.delete(flight);
            if (reviewJob === job) reviewJob = undefined;
          }
        });
        if (!admitted) {
          inFlightReviewSends.delete(flight);
          if (reviewJob === job) reviewJob = undefined;
          void job.catch(() => {});
        }
        await notice; return;
      }
      const targetId = action === "show" ? resolveReviewId(chatKey, id) : id;
      const result = action === "list" ? review.list() : action === "show" ? review.show(targetId) : action === "approve" ? review.approve(id, parts[2] ?? "") : review.reject(id, parts[2]);
      if (result.kind === "error") { await host.reply(ctx, host.ct(ctx, reviewErrorKey(result))); return; }
      if (action === "list") {
        const proposals = result.proposals ?? [];
        await sendReviewList(chatKey, locale, proposals, t(locale, proposals.length ? "reviewTitle" : "reviewEmpty"), t(locale, "reviewListHint"), !!result.readOnly);
        return;
      }
      if (action !== "show") { await host.reply(ctx, host.ct(ctx, action === "approve" ? "reviewApproved" : "reviewRejected")); return; }
      await sendReviewDetail(chatKey, locale, result.proposal!, !!result.readOnly);
    }));
  };

  const handleCallback = (ctx: Context, data: string, chatKey: string, ack: (text: string) => Promise<unknown>): Promise<void> | undefined => {
    const reviewShow = /^rv:s:([a-f0-9]{16})$/.exec(data);
    if (reviewShow) return (async () => {
      prune(); const token = reviewShow[1]!, action = reviewShowActions.get(token);
      if (!action || action.chatKey !== chatKey || action.messageId !== ctx.callbackQuery!.message?.message_id) { await ack(host.ct(ctx, "reviewExpired")); return; }
      const result = review.show(action.proposalId);
      if (result.kind === "error") { await ack(host.ct(ctx, reviewErrorKey(result))); await host.reply(ctx, host.ct(ctx, reviewErrorKey(result))); return; }
      const locale = resolveLocale(ctx.from?.language_code, host.config.locale ?? "auto", host.manager.locale(chatKey));
      const flight = { chatKey, invalidated: false };
      inFlightReviewSends.add(flight);
      try {
        await ack(t(locale, "reviewOpened"));
        if (!isReviewFlightLive(flight)) return;
        await sendReviewDetail(chatKey, locale, result.proposal!, !!result.readOnly, flight);
      } finally { inFlightReviewSends.delete(flight); }
    })();
    const reviewBatch = /^rv:br:([a-f0-9]{16})$/.exec(data);
    if (reviewBatch) return (async () => {
      prune(); const action = reviewActions.get(reviewBatch[1]!);
      if (!action || !("items" in action) || action.chatKey !== chatKey || action.messageId !== ctx.callbackQuery!.message?.message_id) {
        await ack(host.ct(ctx, "reviewExpired")); return;
      }
      consumeReviewMessage(chatKey, action.messageId); // Consume synchronously before any await.
      const result = review.rejectBatch(action.items, action.batchDigest);
      try { await host.bot.api.editMessageReplyMarkup(parseChatKey(chatKey).chatId, action.messageId, { reply_markup: { inline_keyboard: [] } }); }
      catch (error) { host.deliveryError(error); }
      await ack(host.ct(ctx, result.kind === "ok" ? "approvalSubmitted" : "reviewExpired"));
      const receipt = result.kind === "ok"
        ? host.ct(ctx, "reviewBatchRejected", { count: action.items.length })
        : result.error === "approval_uncertain" ? host.ct(ctx, "reviewUncertain")
        : host.ct(ctx, "reviewBatchFailed", {
          reason: host.ct(ctx, result.error === "conflict" ? "reviewBatchConflict" : reviewErrorKey(result)),
          item: result.failedIndex === undefined ? "" : `#${(action.listIndices[result.failedIndex] ?? result.failedIndex) + 1}: `,
        });
      await host.reply(ctx, receipt);
    })();
    const reviewApproval = /^rv:([ar]):([a-f0-9]{16})$/.exec(data);
    if (reviewApproval) return (async () => {
      prune(); const token = reviewApproval[2]!, action = reviewActions.get(token);
      if (!action || !("proposalId" in action) || action.chatKey !== chatKey || action.messageId !== ctx.callbackQuery!.message?.message_id) { await ack(host.ct(ctx, "reviewExpired")); return; }
      consumeReviewMessage(chatKey, action.messageId); // Consume both choices before any await; full digest never travels in callback_data.
      const result = reviewApproval[1] === "a" ? review.approve(action.proposalId, action.digest) : review.reject(action.proposalId, action.digest);
      try { await host.bot.api.editMessageReplyMarkup(parseChatKey(chatKey).chatId, action.messageId, { reply_markup: { inline_keyboard: [] } }); }
      catch (error) { host.deliveryError(error); }
      await ack(host.ct(ctx, result.kind === "ok" ? "approvalSubmitted" : "reviewExpired"));
      await host.reply(ctx, host.ct(ctx, result.kind === "error" ? reviewErrorKey(result) : reviewApproval[1] === "a" ? "reviewApproved" : "reviewRejected"));
    })();
    return undefined;
  };

  const deliverAutoReview = async (payload: ReviewAutoDelivery, signal?: AbortSignal): Promise<void> => {
    if (host.shutdownSignal.aborted || signal?.aborted || !payload.proposals.length) return;
    const first = [...host.config.allowedIds][0]; if (first === undefined) return;
    const chatKey = String(first);
    if (host.isTopicDeleted(chatKey)) return;
    const locale = resolveLocale(undefined, host.config.locale ?? "auto", host.manager.locale(chatKey));
    const header = t(locale, "reviewAutoDone", { count: payload.consumed, proposals: payload.proposals.length }) +
      (payload.budgetReached ? "\n" + t(locale, "reviewBudget") : "");
    await host.ordered(chatKey, async () => {
      if (host.shutdownSignal.aborted || signal?.aborted) return;
      await sendReviewList(chatKey, locale, payload.proposals, header, t(locale, "reviewListHint"), payload.readOnly, undefined, signal);
    }, { signal });
  };

  const dispose = () => {
    reviewActions.clear(); reviewShowActions.clear(); reviewMenus.clear();
    for (const entry of inFlightReviewSends) entry.invalidated = true;
    inFlightReviewSends.clear();
  };

  return {
    registerCommand, handleCallback, deliverAutoReview, prune, clearChat, dispose,
    isBusy: () => Boolean(reviewJob),
    activeJob: () => reviewJob,
  };
}
