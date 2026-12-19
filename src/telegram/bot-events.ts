import { configuredModel } from "../backend/registry.js";
import { InlineKeyboard } from "grammy";
import type { CronScheduler } from "../bridge/cron/scheduler.js";
import { parseAgentOutput } from "../bridge/agent-output.js";
import { cardOptions } from "../bridge/session/interactions.js";
import type { BridgeEventView as BridgeEvent, RetryOfferView as RetryOffer } from "../bridge/session/types.js";
import type { QuotaProbe } from "../backend/registry.js";
import { formatApprovalReason, formatCardStatus, t, type Locale, type MessageKey } from "../i18n.js";
import { redact, redactSecrets } from "../logger.js";
import type { createBusyUi } from "./busy-ui.js";
import type { Delivery } from "./delivery.js";
import type { createCwdUi } from "./cwd-ui.js";
import type { createCronUi } from "./cron-ui.js";
import { checkAbort, formatReplyFooter, renderTables, splitText, type telegramRetry as retryFn } from "./formatter.js";
import { ProgressRenderer, type InitialAckHandle } from "./progress-renderer.js";
import type { createRetryUi } from "./retry-ui.js";
import type { UiRegistry } from "./ui-registry.js";
import type { OutputQueue } from "./output-queue.js";
import type { createReviewUi } from "./review-ui.js";
import type { createSkillsUi } from "./skills-ui.js";
import { isThreadNotFoundError } from "./topics.js";
import { DeletedTopicError, type SkillFlight, type TelegramUiHost } from "./ui-host.js";

export function formatApprovalCard(approval: Extract<BridgeEvent, { kind: "approval" }>["approval"], locale: Locale): string {
  const [tool, ...lines] = approval.text.split("\n");
  const result = [
    t(locale, "approvalTool", { tool: redact(tool || "", locale) || t(locale, "approvalFallback") }),
    formatApprovalReason(approval.risk ?? { category: "tool_approval" }, locale),
  ];
  if (approval.bgTaskId) result.unshift(t(locale, "bgApproval", { id: approval.bgTaskId }));
  if (approval.omittedBefore) result.push(t(locale, "approvalOmitted", { count: approval.omittedBefore }));
  if (lines.length) result.push(redact(lines.join("\n"), locale));
  if (approval.omittedAfter) result.push(t(locale, "approvalOmitted", { count: approval.omittedAfter }));
  if (approval.truncated) result.push(t(locale, "approvalTruncated"));
  if (approval.status) result.push("", formatCardStatus(approval.status, "approval", locale));
  return result.join("\n");
}

export interface BotEventsDeps {
  host: TelegramUiHost;
  registry: UiRegistry;
  output: Pick<OutputQueue, "activity" | "forgetChat" | "trackFinal">;
  retryUi: ReturnType<typeof createRetryUi>;
  quotaProbe: QuotaProbe;
  renderers: Map<string, { chatKey: string; renderer: ProgressRenderer; skillFlight: SkillFlight; startedAt: number }>;
  claimInbound(chatKey: string): { initialAck?: InitialAckHandle; reactionMessageId?: number } | undefined;
  clearRenderers(chatKey: string): void;
  batcher: { clearChat(chatKey: string): void };
  getScheduler: () => CronScheduler | undefined;
  busyUi: ReturnType<typeof createBusyUi>;
  cwdUi: ReturnType<typeof createCwdUi>;
  cronUi: ReturnType<typeof createCronUi>;
  reviewUi: ReturnType<typeof createReviewUi>;
  skillsUi: ReturnType<typeof createSkillsUi>;
  telegramRetry: typeof retryFn;
  typing: Delivery["typing"];
  setMessageReaction: Delivery["setMessageReaction"];
  deleteMessage: (chatKey: string, messageId: number, extraSignal?: AbortSignal) => Promise<boolean>;
  noticeKey: (code: MessageKey) => MessageKey;
  editMessage: (chatKey: string, messageId: number, text: string, options?: Parameters<TelegramUiHost["bot"]["api"]["editMessageText"]>[3], extraSignal?: AbortSignal) => Promise<unknown>;
}

export function createBotEventHandler(deps: BotEventsDeps): (e: BridgeEvent) => void {
  const {
    host, registry, output, quotaProbe, renderers, batcher,
    getScheduler, busyUi, cwdUi, cronUi, reviewUi, skillsUi,
    telegramRetry, typing, deleteMessage, noticeKey, editMessage,
  } = deps;
  const { config, manager, shutdownSignal, isTopicDeleted, tr, send, sendText, sendFormatted, sendFiles, ordered, deliver, withShutdownSignal, assertTopicOpen, deliveryError, getFinalJob } = host;

  const replyFooter = (chatKey: string, startedAt: number) => {
    const { options, state, contextUsage } = manager.snapshot(chatKey);
    let model = options.find(o => o.id === "model")?.currentValue;
    let effort = options.find(o => o.id === "thought_level")?.currentValue;
    // A loaded model without thought_level does not support effort. Don't show a stale preference.
    if (!options.length) {
      const saved = manager.providerPreferences(state);
      const defaults = configuredModel(manager.backendKind(), config);
      model = saved.model ?? defaults.model;
      effort = saved.effort ?? defaults.effort;
    }
    return formatReplyFooter(Date.now() - startedAt, { model, effort, contextUsage }, manager.locale(chatKey));
  };

  type PendingApproval = Extract<BridgeEvent, { kind: "approval" }>["approval"];
  type PendingQuestion = Extract<BridgeEvent, { kind: "question" }>["question"];
  const approvalMessages = new WeakMap<PendingApproval, number>();
  const questionMessages = new WeakMap<PendingQuestion, number>();
  const questionJobs = new WeakSet<PendingQuestion>();
  const questionViews = new WeakMap<PendingQuestion, string>();

  const updateApproval = async (approval: PendingApproval) => {
    const id = approvalMessages.get(approval);
    if (id === undefined || shutdownSignal.aborted || isTopicDeleted(approval.chatId)) return;
    await telegramRetry(() => {
      assertTopicOpen(approval.chatId);
      return editMessage(approval.chatId, id,
        formatApprovalCard(approval, manager.locale(approval.chatId)), { reply_markup: { inline_keyboard: [] } });
    });
    // A terminal event may also be queued behind the original send.
    approvalMessages.delete(approval);
  };

  const questionView = (q: PendingQuestion) => {
    const qt = (key: MessageKey) => tr(q.chatId, key);
    const keyboard = new InlineKeyboard(q.status ? [] : [[]]);
    let hint = "";
    if (!q.status) {
      if (q.form.kind !== "text") {
        const multiple = q.form.kind === "multiple";
        q.form.options.forEach((option, index) => keyboard.text(
          (multiple ? (q.selected.has(index) ? "✅ " : "⬜ ") : "") + (redact(option.label, manager.locale(q.chatId)).slice(0, 100) || qt("emptyValue")),
          "q:" + q.token + ":" + (multiple ? "t:" : "") + index).row());
        if (multiple) keyboard.text(qt("submit"), "q:" + q.token + ":submit").row();
        else if (q.form.kind === "single" && q.form.other) hint = qt("otherHint");
      } else hint = qt("textHint");
      if (q.form.kind === "multiple") hint = qt("multipleHint");
      keyboard.text(qt("cancel"), "q:" + q.token + ":cancel");
    }
    return { text: (redact(q.text, manager.locale(q.chatId)) || qt("questionFallback")) + (q.status ? "\n\n" + formatCardStatus(q.status, "question", manager.locale(q.chatId)) : hint), keyboard };
  };

  const refreshQuestion = (q: PendingQuestion) => {
    if (questionJobs.has(q) || shutdownSignal.aborted) return;
    questionJobs.add(q);
    void ordered(q.chatId, async () => {
      while (!shutdownSignal.aborted && !isTopicDeleted(q.chatId)) {
        const view = questionView(q), signature = JSON.stringify(view);
        if (questionViews.get(q) === signature) break;
        const id = questionMessages.get(q);
        if (id === undefined) {
          if (q.status) break;
          questionMessages.set(q, (await send(q.chatId, view.text, view.keyboard)).message_id);
        } else {
          const terminal = !!q.status;
          try {
            await telegramRetry(() => editMessage(q.chatId, id, view.text, { reply_markup: view.keyboard }));
          } catch (error) {
            // A failed selection edit must not swallow a concurrent terminal event.
            if (terminal || !q.status) throw error;
            deliveryError(error);
            continue;
          }
        }
        questionViews.set(q, signature);
        // Re-read the live selection/status after each API wait, coalescing rapid clicks.
      }
      // Release before ordered() resolves: a later event must be able to enqueue a fresh edit.
      questionJobs.delete(q);
    }).catch(error => { questionJobs.delete(q); deliveryError(error); });
  };

  // Both paths capture this turn's final job synchronously. Waiting inside ordered()
  // would deadlock the renderer when its last edit or file send needs the same lock.
  const deliverRecovery = (chatKey: string, offer?: RetryOffer, rate?: Extract<BridgeEvent, { kind: "rate-limit-detected" }>) => {
    const final = getFinalJob(chatKey), epoch = registry.getProviderEpoch();
    const target = rate && manager.recoveryTarget();
    const probe = target ? rate : undefined;
    if (!probe && !offer) return;
    const live = () => !shutdownSignal.aborted && !isTopicDeleted(chatKey) && epoch === registry.getProviderEpoch() &&
      (!probe || (manager.isRateLimitCurrent(chatKey, probe.revision) && (probe.expiresAt === undefined || probe.expiresAt > Date.now())));
    deliver(async () => {
      const [quota] = await Promise.all([probe && quotaProbe.probe(), final?.catch(() => {})]);
      if (!live()) return;
      await ordered(chatKey, async () => {
        if (!live()) return;
        if (!quota || !probe) return deps.retryUi.show(chatKey, offer);
        const revision = probe.revision, expiresAt = offer?.expiresAt ?? probe.expiresAt;
        const percent = (value?: number) => value === undefined ? tr(chatKey, "notMeasured") : (value * 100).toFixed(1) + "%";
        if (quota.status === "available") {
          const five = quota.fiveHour;
          const text = tr(chatKey, "providerAvailable", { remaining: percent(quota.remaining),
            fiveHour: five ? tr(chatKey, five.disabled ? "providerFiveHourDisabled" : "providerFiveHour", {
              remaining: percent(five.remaining), reset: five.reset ?? tr(chatKey, "notProvided"),
            }) : "" });
          if (offer) await deps.retryUi.show(chatKey, offer, { text, revision, expiresAt: offer.expiresAt });
          else await send(chatKey, text);
          return;
        }
        const canRetry = !probe.hadToolCalls && manager.canRetryLastFailed(chatKey);
        const defaults = manager.providerPreferences(undefined, target);
        const text = tr(chatKey, quota.status === "exhausted" ? "providerExhausted" : "providerUnknown", {
          reset: quota.reset ?? tr(chatKey, "notProvided"), model: defaults.model ?? tr(chatKey, "notProvided"),
          effort: defaults.effort ?? tr(chatKey, "notProvided"), background: tr(chatKey, "providerBackground"),
        }) + (canRetry ? "" : "\n" + tr(chatKey, "providerNoReplay"));
        if (expiresAt !== undefined) {
          await deps.retryUi.show(chatKey, offer, { text, revision, expiresAt, api: canRetry ? "retry" : "switch" });
        } else {
          // Standalone provider notifications without a turn-bound credential.
          await registry.providerCard(chatKey, text, canRetry ? ["retry", "api"] : ["api"], live, revision);
        }
      });
    });
  };

  return (e: BridgeEvent) => {
    if (e.kind === "retry-invalidated") { deps.retryUi.clear(e.chatKey); return; }
    if (e.kind === "provider-switched") {
      deps.retryUi.clear();
      registry.invalidateProvider(); cwdUi.clear();
      registry.clearSessionCards();
      return;
    }
    if (e.kind === "chat-deleted") {
      deps.retryUi.clear(e.chatKey);
      registry.clearChat(e.chatKey);
      batcher.clearChat(e.chatKey);
      deps.clearRenderers(e.chatKey);
      getScheduler()?.clearChat(e.chatKey);
      cwdUi.clearChat(e.chatKey, false); busyUi.clearChat(e.chatKey); cronUi.clearChat(e.chatKey); reviewUi.clearChat(e.chatKey); skillsUi.clearChat(e.chatKey);
      output.forgetChat(e.chatKey); return;
    }
    if (shutdownSignal.aborted || isTopicDeleted(e.chatKey)) return;
    if (e.kind === "bg-done" || e.kind === "queue-paused" || e.kind === "queue-dispatched") { busyUi.handleEvent(e); return; }
    if (e.kind === "rate-limit-detected") { deliverRecovery(e.chatKey, e.retryOffer, e); return; }
    if (e.kind === "context-warning") {
      // finish() queues its own ordered operations asynchronously, possibly many chunks/files.
      // Wait outside ordered() to avoid overtaking the final or deadlocking that queue.
      const final = getFinalJob(e.chatKey) ?? Promise.resolve();
      deliver(() => final.then(() => ordered(e.chatKey, async () => {
        if (manager.snapshot(e.chatKey).state.activeSessionId !== e.sessionId) return;
        const token = registry.newMemoryToken(), epoch = registry.getProviderEpoch();
        const tokens = (n: number) => n >= 1000 ? (n / 1000).toFixed(1) + "k" : String(n);
        const text = tr(e.chatKey, e.tier === 1 ? "contextWarning1" : "contextWarning2", {
          percent: e.usage.percent.toFixed(1), used: tokens(e.usage.used), size: tokens(e.usage.size),
        });
        const message = await send(e.chatKey, text, new InlineKeyboard().text(tr(e.chatKey, "memoryButton"), "mem:" + token));
        // Deletion/session switch can happen while Telegram is sending the card.
        if (isTopicDeleted(e.chatKey)) return;
        if (epoch !== registry.getProviderEpoch() || manager.snapshot(e.chatKey).state.activeSessionId !== e.sessionId) {
          await editMessage(e.chatKey, message.message_id, text, { reply_markup: { inline_keyboard: [] } }); return;
        }
        registry.rememberMemory(token, { chatKey: e.chatKey, sessionId: e.sessionId, messageId: message.message_id, text });
      }))); return;
    }
    if (e.kind === "async-typing") {
      void typing(e.chatKey, undefined, { bypassThrottle: true }); return;
    }
    if (e.kind === "async-output") {
      // Capture cwd before queuing: /new or /resume may switch sessions during delivery.
      const baseCwd = manager.outboundBaseCwd(e.chatKey);
      const { proposals, outbound: { text: cleanText, requests, truncated } } = parseAgentOutput(redactSecrets(e.text));
      deliver(async () => {
        const flight = skillsUi.createFlight(e.chatKey, shutdownSignal);
        try {
          await ordered(e.chatKey, async () => {
            if (!skillsUi.isFlightLive(flight)) return;
            if (cleanText.trim()) {
              for (const chunk of splitText(renderTables(redactSecrets(cleanText)))) {
                if (!skillsUi.isFlightLive(flight)) return;
                await sendFormatted(chunk, (body, mode) => sendText(e.chatKey, body, { parse_mode: mode }));
              }
            } else if (requests.length) await send(e.chatKey, tr(e.chatKey, "outboundCompleted", { count: requests.length }));
            await skillsUi.sendSkillProposals(e.chatKey, proposals.proposalIds, proposals.truncated, shutdownSignal, flight);
            if (skillsUi.isFlightLive(flight) && (requests.length || truncated)) await sendFiles(e.chatKey, requests, truncated, baseCwd);
          });
        } finally { skillsUi.releaseFlight(flight); }
      }); return;
    }
    if (e.kind === "notice") { deliver(() => ordered(e.chatKey, () => send(e.chatKey, tr(e.chatKey, noticeKey(e.code), e.values)))); return; }
    // Interaction events mutate the active turn's sets without a backend turn-update.
    if (((e.kind === "approval" || e.kind === "approval-end") && !e.approval.bgTaskId) ||
      e.kind === "question" || e.kind === "question-end") {
      for (const entry of renderers.values()) if (entry.chatKey === e.chatKey) entry.renderer.syncInteractionState();
    }
    if (e.kind === "approval") {
      deliver(() => ordered(e.chatKey, async () => {
        const a = e.approval;
        if (a.status) return;
        const keyboard = new InlineKeyboard();
        for (const { option, index } of cardOptions(a.request.options))
          keyboard.text(redact(option.name, manager.locale(e.chatKey)).slice(0, 100), "p:" + a.token + ":" + index).row();
        const message = await send(e.chatKey, formatApprovalCard(a, manager.locale(e.chatKey)), keyboard);
        approvalMessages.set(a, message.message_id);
        // Cancellation can happen while Telegram sendMessage is in flight.
        if (a.status) await updateApproval(a);
      })); return;
    }
    if (e.kind === "approval-end") { deliver(() => ordered(e.chatKey, () => updateApproval(e.approval))); return; }
    if (e.kind === "question" || e.kind === "question-update" || e.kind === "question-end") { refreshQuestion(e.question); return; }
    const id = e.turn.turnId;
    if (e.kind === "turn-start") {
      const baseCwd = manager.outboundBaseCwd(e.chatKey);
      const skillFlight = skillsUi.createFlight(e.chatKey), queueNotice = busyUi.beforeTurnOutput(e.chatKey);
      const { initialAck, reactionMessageId } = deps.claimInbound(e.chatKey) ?? {};
      const startedAt = Math.min(initialAck?.startedAt ?? e.turn.startedAt, e.turn.startedAt);
      let anchorSeq = 0;
      let inOutputLock = false;
      const runOrdered = <T>(action: () => Promise<T>, options: { signal?: AbortSignal; priority?: "best-effort" | "normal" } = {}): Promise<T> =>
        inOutputLock ? withShutdownSignal(options.signal, async signal => { checkAbort(signal); assertTopicOpen(e.chatKey); return action(); })
          : ordered(e.chatKey, action, options);
      renderers.set(id, { chatKey: e.chatKey, skillFlight, startedAt, renderer: new ProgressRenderer({
        adoptAnchor: seq => { if (!anchorSeq) anchorSeq = seq; },
        send: (text, mode, signal) => (inOutputLock ? Promise.resolve() : queueNotice).then(() => runOrdered(async () => {
          const beforeSeq = output.activity(e.chatKey);
          const message = await sendText(e.chatKey, text, { parse_mode: mode }, signal);
          anchorSeq = beforeSeq + 1;
          return message.message_id;
        }, { signal })),
        edit: (messageId, text, mode, signal, bestEffort) => runOrdered(async () => {
          await editMessage(e.chatKey, messageId, text, { parse_mode: mode }, signal);
        }, { signal, priority: bestEffort ? "best-effort" : "normal" }),
        delete: (messageId, signal) => runOrdered(() => deleteMessage(e.chatKey, messageId, signal), { signal })
          .catch(error => {
            if (signal?.aborted || shutdownSignal.aborted || error instanceof DeletedTopicError || isThreadNotFoundError(error)) throw error;
            return false;
          }),
        react: reactionMessageId === undefined ? undefined : (emoji, signal) =>
          runOrdered(() => deps.setMessageReaction(e.chatKey, reactionMessageId, emoji, signal), { signal, priority: "best-effort" }),
        isDisplaced: () => output.activity(e.chatKey) > anchorSeq,
        withOutputLock: (action, signal) => queueNotice.then(() => ordered(e.chatKey, async () => {
          inOutputLock = true;
          try { return await action(); }
          finally { inOutputLock = false; }
        }, { signal })),
        typing: signal => typing(e.chatKey, signal),
        sendSkillProposals: (ids, signal, truncated = 0) => ordered(e.chatKey, () => skillsUi.sendSkillProposals(e.chatKey, ids, truncated, signal, skillFlight), { signal }),
        sendFiles: (requests, truncated, signal) => ordered(e.chatKey, () => sendFiles(e.chatKey, requests, truncated, baseCwd, false, signal), { signal }),
      }, e.turn, 1500, () => manager.locale(e.chatKey), 4000, Date.now, shutdownSignal, { initialAck }) });
    } else if (e.kind === "turn-update") renderers.get(id)?.renderer.update(e.turn);
    else {
      const entry = renderers.get(id);
      if (entry) {
        // Freeze both the preference and metadata before any queued Telegram work.
        const footer = e.outcome === "completed" && (e.origin ?? "interactive") === "interactive" && manager.footerEnabled(e.chatKey)
          ? replyFooter(e.chatKey, entry.startedAt) : undefined;
        const final = entry.renderer.finish(e.turn, e.outcome, footer, e.origin).finally(() => { renderers.delete(id); skillsUi.releaseFlight(entry.skillFlight); });
        output.trackFinal(e.chatKey, final);
      }
      if (e.retryOffer && !e.rateLimitPending) deliverRecovery(e.chatKey, e.retryOffer);
    }
  };
}
