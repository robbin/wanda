import { randomBytes } from "node:crypto";
import { InlineKeyboard } from "grammy";
import type { CronScheduler } from "../bridge/cron/scheduler.js";
import { extractOutboundFiles } from "../bridge/outbound-files.js";
import type { RetryOffer } from "../bridge/session/failed-inputs.js";
import type { BridgeEvent, PendingApproval, PendingQuestion } from "../bridge/session/manager.js";
import { extractSkillProposalDirectives } from "../bridge/skills/proposals.js";
import type { GeminiWeeklyQuotaProbe } from "../backend/agy/usage.js";
import { formatCardStatus, type MessageKey } from "../i18n.js";
import { redact, redactSecrets } from "../logger.js";
import type { createBusyUi } from "./busy-ui.js";
import type { createCwdUi } from "./cwd-ui.js";
import type { createCronUi } from "./cron-ui.js";
import { checkAbort, formatReplyFooter, renderTables, splitText, type telegramRetry as retryFn } from "./formatter.js";
import { ProgressRenderer } from "./progress-renderer.js";
import type { createRetryUi } from "./retry-ui.js";
import type { ProviderActionKind, ProviderActions } from "./provider-actions.js";
import type { createReviewUi } from "./review-ui.js";
import type { createSkillsUi } from "./skills-ui.js";
import { isThreadNotFoundError } from "./topics.js";
import { DeletedTopicError, MEMORY_TTL, type SkillFlight, type TelegramUiHost } from "./ui-host.js";

export interface BotMenu {
  messageId: number; expires: number; version: number; sessionId?: string;
  choices: Map<string, { id: string; value: string }>;
}
export interface BotSessionMenu {
  messageId: number; expires: number; sessions: import("../backend/types.js").SessionInfo[]; version: number;
}
export interface BotMemoryAction {
  chatKey: string; sessionId: string; messageId: number; text: string; expires: number;
}

export interface BotEventsDeps {
  host: TelegramUiHost;
  getProviderEpoch: () => number;
  bumpProviderEpoch: () => void;
  retryUi: ReturnType<typeof createRetryUi>;
  providerActions: ProviderActions;
  clearProviderCards: (chatKey?: string) => void;
  providerCard: (chatKey: string, text: string, kinds: ProviderActionKind[], live: () => boolean, revision?: number) => Promise<void>;
  quotaProbe: GeminiWeeklyQuotaProbe;
  menus: Map<string, BotMenu>;
  sessionMenus: Map<string, BotSessionMenu>;
  memoryActions: Map<string, BotMemoryAction>;
  inboundFlights: Set<{ chatKey: string; invalidated: boolean }>;
  finalJobs: Map<string, Promise<void>>;
  renderers: Map<string, { chatKey: string; renderer: ProgressRenderer; skillFlight: SkillFlight }>;
  chatActivity: Map<string, number>;
  batcher: { clearChat(chatKey: string): void };
  getScheduler: () => CronScheduler | undefined;
  busyUi: ReturnType<typeof createBusyUi>;
  cwdUi: ReturnType<typeof createCwdUi>;
  cronUi: ReturnType<typeof createCronUi>;
  reviewUi: ReturnType<typeof createReviewUi>;
  skillsUi: ReturnType<typeof createSkillsUi>;
  telegramRetry: typeof retryFn;
  typing: (chatKey: string, extraSignal?: AbortSignal) => Promise<void>;
  deleteMessage: (chatKey: string, messageId: number, extraSignal?: AbortSignal) => Promise<boolean>;
  noticeKey: (code: MessageKey) => MessageKey;
  editMessage: (chatKey: string, messageId: number, text: string, options?: Parameters<TelegramUiHost["bot"]["api"]["editMessageText"]>[3], extraSignal?: AbortSignal) => Promise<unknown>;
}

export function createBotEventHandler(deps: BotEventsDeps): (e: BridgeEvent) => void {
  const {
    host, providerActions, clearProviderCards, providerCard, quotaProbe,
    menus, sessionMenus, memoryActions, inboundFlights, finalJobs, renderers,
    chatActivity, batcher, getScheduler, busyUi, cwdUi, cronUi, reviewUi, skillsUi,
    telegramRetry, typing, deleteMessage, noticeKey, editMessage,
  } = deps;
  const { config, manager, shutdownSignal, isTopicDeleted, tr, send, sendText, sendFormatted, sendFiles, ordered, deliver, withShutdownSignal, assertTopicOpen, deliveryError, removeProviderButtons } = host;

  const replyFooter = (chatKey: string, startedAt: number) => {
    const { options, state, contextUsage } = manager.snapshot(chatKey);
    let model = options.find(o => o.id === "model")?.currentValue;
    let effort = options.find(o => o.id === "thought_level")?.currentValue;
    // A loaded model without thought_level does not support effort. Don't show a stale preference.
    if (!options.length) {
      if (manager.activeProvider() === "gemini_api") {
        model = state.apiPreferredModel ?? config.geminiFallbackModel ?? "gemini-4-neon";
        effort = state.apiPreferredEffort ?? config.geminiFallbackEffort ?? "medium";
      } else {
        const defaults = {
          agy: {}, pi: { model: config.piModel, effort: config.piThinking },
          codex: { model: config.codexModel, effort: config.codexEffort },
          claude: { model: config.claudeModel, effort: config.claudeEffort },
        }[manager.backendKind()];
        model = state.preferredModel ?? defaults.model;
        effort = state.preferredEffort ?? defaults.effort;
      }
    }
    return formatReplyFooter(Date.now() - startedAt, { model, effort, contextUsage }, manager.locale(chatKey));
  };

  const questionJobs = new Map<string, Promise<void>>();
  const questionViews = new WeakMap<PendingQuestion, string>();

  const updateApproval = async (approval: PendingApproval) => {
    if (isTopicDeleted(approval.chatId) || !approval.messageId) return;
    await telegramRetry(() => {
      assertTopicOpen(approval.chatId);
      return editMessage(approval.chatId, approval.messageId!,
        (approval.bgTaskId ? tr(approval.chatId, "bgApproval", { id: approval.bgTaskId }) + "\n" : "") + (redact(approval.text, manager.locale(approval.chatId)).trim() || tr(approval.chatId, "approvalFallback")) + "\n\n" + formatCardStatus(approval.status, "approval", manager.locale(approval.chatId)), { reply_markup: { inline_keyboard: [] } });
    });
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
    if (questionJobs.has(q.token) || shutdownSignal.aborted) return;
    const job = ordered(q.chatId, async () => {
      if (isTopicDeleted(q.chatId)) return;
      do {
        const view = questionView(q), signature = JSON.stringify(view);
        if (q.messageId === undefined) {
          if (q.status) return;
          q.messageId = (await send(q.chatId, view.text, view.keyboard)).message_id;
          questionViews.set(q, signature);
        } else if (questionViews.get(q) !== signature) {
          await telegramRetry(() => editMessage(q.chatId, q.messageId!, view.text, { reply_markup: view.keyboard }));
          questionViews.set(q, signature);
        }
        // Coalesce updates received during the API wait rather than growing a promise chain.
      } while (!shutdownSignal.aborted && !isTopicDeleted(q.chatId) && questionViews.get(q) !== JSON.stringify(questionView(q)));
    }).catch(deliveryError);
    questionJobs.set(q.token, job);
    void job.finally(() => { if (questionJobs.get(q.token) === job) questionJobs.delete(q.token); });
  };

  // Both paths capture this turn's final job synchronously. Waiting inside ordered()
  // would deadlock the renderer when its last edit or file send needs the same lock.
  const deliverRecovery = (chatKey: string, offer?: RetryOffer, rate?: Extract<BridgeEvent, { kind: "rate-limit-detected" }>) => {
    const final = finalJobs.get(chatKey), epoch = deps.getProviderEpoch();
    const probe = rate && config.geminiFallbackApiKey && manager.activeProvider() === "subscription" ? rate : undefined;
    if (!probe && !offer) return;
    const live = () => !shutdownSignal.aborted && !isTopicDeleted(chatKey) && epoch === deps.getProviderEpoch() &&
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
        const text = tr(chatKey, quota.status === "exhausted" ? "providerExhausted" : "providerUnknown", {
          reset: quota.reset ?? tr(chatKey, "notProvided"), model: config.geminiFallbackModel ?? "gemini-4-neon",
          effort: config.geminiFallbackEffort ?? "medium", background: tr(chatKey, "providerBackground"),
        }) + (canRetry ? "" : "\n" + tr(chatKey, "providerNoReplay"));
        if (expiresAt !== undefined) {
          await deps.retryUi.show(chatKey, offer, { text, revision, expiresAt, api: canRetry ? "retry" : "switch" });
        } else {
          // Standalone provider notifications without a turn-bound credential.
          await providerCard(chatKey, text, canRetry ? ["retry", "api"] : ["api"], live, revision);
        }
      });
    });
  };

  return (e: BridgeEvent) => {
    if (e.kind === "retry-invalidated") { deps.retryUi.clear(e.chatKey); return; }
    if (e.kind === "provider-switched") {
      deps.retryUi.clear();
      deps.bumpProviderEpoch(); clearProviderCards(); cwdUi.clear();
      // Backend-independent proposal menus remain valid; session/model/effort/recovery menus do not.
      for (const [chatKey, menu] of [...menus, ...sessionMenus]) deliver(() => removeProviderButtons(chatKey, menu.messageId));
      menus.clear(); sessionMenus.clear();
      for (const action of memoryActions.values()) deliver(() => removeProviderButtons(action.chatKey, action.messageId));
      memoryActions.clear(); skillsUi.clearNudges();
      return;
    }
    if (e.kind === "chat-deleted") {
      deps.retryUi.clear(e.chatKey);
      providerActions.clear(e.chatKey); menus.delete(e.chatKey); sessionMenus.delete(e.chatKey);
      batcher.clearChat(e.chatKey);
      for (const flight of inboundFlights) if (flight.chatKey === e.chatKey) flight.invalidated = true;
      getScheduler()?.broadcasts.clearChat(e.chatKey);
      for (const [token, action] of memoryActions) if (action.chatKey === e.chatKey) memoryActions.delete(token);
      cwdUi.clearChat(e.chatKey, false); busyUi.clearChat(e.chatKey); cronUi.clearChat(e.chatKey); reviewUi.clearChat(e.chatKey); skillsUi.clearChat(e.chatKey);
      chatActivity.delete(e.chatKey);
      finalJobs.delete(e.chatKey); return;
    }
    if (shutdownSignal.aborted || isTopicDeleted(e.chatKey)) return;
    if (e.kind === "bg-done" || e.kind === "queue-paused" || e.kind === "queue-dispatched") { busyUi.handleEvent(e); return; }
    if (e.kind === "rate-limit-detected") { deliverRecovery(e.chatKey, e.retryOffer, e); return; }
    if (e.kind === "skill-nudge") { skillsUi.handleNudgeEvent(e); return; }
    if (e.kind === "context-warning") {
      // finish() queues its own ordered operations asynchronously, possibly many chunks/files.
      // Wait outside ordered() to avoid overtaking the final or deadlocking that queue.
      const final = finalJobs.get(e.chatKey) ?? Promise.resolve();
      deliver(() => final.then(() => ordered(e.chatKey, async () => {
        if (manager.snapshot(e.chatKey).state.activeSessionId !== e.sessionId) return;
        for (const [token, action] of memoryActions) if (action.expires <= Date.now()) memoryActions.delete(token);
        let token: string;
        do { token = randomBytes(4).toString("hex"); } while (memoryActions.has(token));
        const tokens = (n: number) => n >= 1000 ? (n / 1000).toFixed(1) + "k" : String(n);
        const text = tr(e.chatKey, e.tier === 1 ? "contextWarning1" : "contextWarning2", {
          percent: e.usage.percent.toFixed(1), used: tokens(e.usage.used), size: tokens(e.usage.size),
        });
        const message = await send(e.chatKey, text, new InlineKeyboard().text(tr(e.chatKey, "memoryButton"), "mem:" + token));
        // Deletion/session switch can happen while Telegram is sending the card.
        if (isTopicDeleted(e.chatKey)) return;
        if (manager.snapshot(e.chatKey).state.activeSessionId !== e.sessionId) {
          await editMessage(e.chatKey, message.message_id, text, { reply_markup: { inline_keyboard: [] } }); return;
        }
        memoryActions.set(token, { chatKey: e.chatKey, sessionId: e.sessionId, messageId: message.message_id,
          text, expires: Date.now() + MEMORY_TTL });
      }))); return;
    }
    if (e.kind === "async-typing") {
      deliver(() => typing(e.chatKey), "best-effort"); return;
    }
    if (e.kind === "async-output") {
      // Capture cwd before queuing: /new or /resume may switch sessions during delivery.
      const baseCwd = manager.outboundBaseCwd(e.chatKey);
      const proposals = extractSkillProposalDirectives(redactSecrets(e.text));
      const { text: cleanText, requests, truncated } = extractOutboundFiles(proposals.text);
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
    if (e.kind === "approval") {
      deliver(() => ordered(e.chatKey, async () => {
        const a = e.approval;
        if (a.status) return;
        const keyboard = new InlineKeyboard();
        const hideAlways = !!a.onceOnly;
        const idCounts = new Map<string, number>();
        for (const opt of a.request.options) idCounts.set(opt.optionId, (idCounts.get(opt.optionId) ?? 0) + 1);
        a.request.options.forEach((option, index) => {
          if (hideAlways && option.kind === "allow_always") return;
          if ((idCounts.get(option.optionId) ?? 0) !== 1) return;
          keyboard.text(redact(option.name, manager.locale(e.chatKey)).slice(0, 100), "p:" + a.token + ":" + index).row();
        });
        if (a.sessionGrantKey) {
          keyboard.text(tr(e.chatKey, "allowForSession"), "p:" + a.token + ":s").row();
        }
        const message = await send(e.chatKey, (a.bgTaskId ? tr(e.chatKey, "bgApproval", { id: a.bgTaskId }) + "\n" : "") +
          (redact(a.text, manager.locale(e.chatKey)).trim() || tr(e.chatKey, "approvalFallback")), keyboard);
        a.messageId = message.message_id;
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
      let anchorSeq = 0;
      let inOutputLock = false;
      const runOrdered = <T>(action: () => Promise<T>, options: { signal?: AbortSignal; priority?: "best-effort" | "normal" } = {}): Promise<T> =>
        inOutputLock ? withShutdownSignal(options.signal, async signal => { checkAbort(signal); assertTopicOpen(e.chatKey); return action(); })
          : ordered(e.chatKey, action, options);
      renderers.set(id, { chatKey: e.chatKey, skillFlight, renderer: new ProgressRenderer({
        send: (text, mode, signal) => (inOutputLock ? Promise.resolve() : queueNotice).then(() => runOrdered(async () => {
          const beforeSeq = chatActivity.get(e.chatKey) ?? 0;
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
        isDisplaced: () => (chatActivity.get(e.chatKey) ?? 0) > anchorSeq,
        withOutputLock: (action, signal) => queueNotice.then(() => ordered(e.chatKey, async () => {
          inOutputLock = true;
          try { return await action(); }
          finally { inOutputLock = false; }
        }, { signal })),
        typing: signal => typing(e.chatKey, signal),
        sendSkillProposals: (ids, signal, truncated = 0) => ordered(e.chatKey, () => skillsUi.sendSkillProposals(e.chatKey, ids, truncated, signal, skillFlight), { signal }),
        sendFiles: (requests, truncated, signal) => ordered(e.chatKey, () => sendFiles(e.chatKey, requests, truncated, baseCwd, false, signal), { signal }),
      }, e.turn, 1500, () => manager.locale(e.chatKey), 4000, Date.now, shutdownSignal) });
    } else if (e.kind === "turn-update") renderers.get(id)?.renderer.update(e.turn);
    else {
      const entry = renderers.get(id);
      if (entry) {
        // Freeze both the preference and metadata before any queued Telegram work.
        const footer = e.outcome === "completed" && (e.origin ?? "interactive") === "interactive" && manager.footerEnabled(e.chatKey)
          ? replyFooter(e.chatKey, e.turn.startedAt) : undefined;
        const final = entry.renderer.finish(e.turn, e.outcome, footer).finally(() => { renderers.delete(id); skillsUi.releaseFlight(entry.skillFlight); });
        finalJobs.set(e.chatKey, final);
        void final.finally(() => { if (finalJobs.get(e.chatKey) === final) finalJobs.delete(e.chatKey); }).catch(deliveryError);
      }
      if (e.retryOffer && !e.rateLimitPending) deliverRecovery(e.chatKey, e.retryOffer);
    }
  };
}
