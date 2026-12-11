import { Bot, InlineKeyboard, type Context } from "grammy";
import { basename, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { loadLongTermMemory, MEMORY_FILENAME, MAX_MEMORY_BYTES } from "../bridge/memory.js";
import type { CronScheduler } from "../bridge/cron.js";
import { ReviewService } from "../bridge/review.js";
import { SkillProposalService, extractSkillProposalDirectives } from "../bridge/skill-proposals.js";
import { searchHistory } from "../bridge/history.js";
import { knowledgeCapture, type KnowledgeCaptureInput } from "../bridge/knowledge-capture.js";
import type { auditBotSkills } from "../bridge/skill-audit.js";
import type { readSkillUsage } from "../bridge/skill-usage.js";
import { listBotSkills, readBotSkill, skillDescription, SKILL_MANAGER_NAME } from "../bridge/skills.js";
import { chatKeyFromContext, encodeChatKey, isThreadNotFoundError, isServiceMessage, parseChatKey, sanitizeTopicName, threadOption } from "./topics.js";
import type { SessionInfo } from "../backend/types.js";
import type { SessionManager, PendingApproval, PendingQuestion, BridgeEvent, InboundBatch } from "../bridge/session-manager.js";
import { log, redact, redactSecrets } from "../logger.js";
import { ProgressRenderer } from "./progress-renderer.js";
import { OutboundFileError, extractOutboundFiles, parseOutboundRequest, safeOutboundFilename, type OutboundFileRequest, type OutboundFileErrorCode } from "../bridge/outbound-files.js";
import { sendOutboundFile } from "./outbound.js";
import { bridgeAbortSignal, type AbortSignalLike, abortable, checkAbort, telegramError, telegramRetry as retry, sendFormatted as formatted, splitText, splitPlainText, renderTables, formatContextUsage } from "./formatter.js";
import { queryUsage, formatUsageResult, GeminiWeeklyQuotaProbe, type UsageResult } from "../backend/agy/usage.js";
import { ProviderActions, parseProviderArgument, type ProviderActionKind } from "./provider-actions.js";
import type { FrontendProvider } from "../bridge/state-store.js";
import { redactTelegramText } from "./provider-redaction.js";
import { AttachmentError, downloadAttachment, imagePrompt, IMAGE_MIME_TYPES, MAX_INLINE_IMAGE_BYTES, type AttachmentSource } from "./attachments.js";
import { InboundBatcher, type InboundEntry } from "./inbound-batcher.js";
import { applyMessageContext, extractMessageContext, hasForwardOrigin } from "./context.js";
import { commands, help, t, resolveLocale, UiError, formatUiError, formatCardStatus, memoryConsolidationPrompt, skillUsePrompt, type Locale, type MessageKey } from "../i18n.js";
import { DeletedTopicError, MAX_OUTPUT_QUEUE_PER_CHAT, MAX_PENDING_DELIVERIES, MEMORY_TTL, MENU_TTL, type SkillFlight, type TelegramBotConfig, type TelegramUiHost } from "./ui-host.js";
import { createBusyUi } from "./busy-ui.js";
import { createReviewUi } from "./review-ui.js";
import { createSkillsUi } from "./skills-ui.js";
import { createCronUi, cronReferenceBlock, MAX_CRON_MIRROR_CONTEXT_BYTES, MAX_CRON_REPLY_CONTEXT_BYTES } from "./cron-ui.js";

export { MAX_OUTPUT_QUEUE_PER_CHAT, MAX_PENDING_DELIVERIES } from "./ui-host.js";
export { MAX_CRON_MIRROR_CONTEXT_BYTES, MAX_CRON_REPLY_CONTEXT_BYTES } from "./cron-ui.js";

export function isAuthorized(chat: { type: string } | undefined, from: { id: number } | undefined, allowedIds: Set<number>): boolean {
  return chat?.type === "private" && !!from && allowedIds.has(from.id);
}
export const COMMANDS = commands("en");
interface Menu {
  messageId: number; expires: number; version: number; sessionId?: string;
  choices: Map<string, { id: string; value: string }>;
}
interface SessionMenu { messageId: number; expires: number; sessions: SessionInfo[]; version: number }
interface MemoryAction { chatKey: string; sessionId: string; messageId: number; text: string; expires: number }
export interface BotServices { fetch?: typeof globalThis.fetch; queryUsage?: typeof queryUsage;
  loadLongTermMemory?: typeof loadLongTermMemory; searchHistory?: typeof searchHistory;
  knowledgeCapture?: typeof knowledgeCapture;
  cron?: CronScheduler;
  review?: ReviewService;
  skillProposals?: Pick<SkillProposalService, "list" | "show" | "approve" | "reject"> & Partial<Pick<SkillProposalService, "history" | "showHistory" | "rollback">>;
  auditBotSkills?: typeof auditBotSkills; readSkillUsage?: typeof readSkillUsage;
  listBotSkills?: typeof listBotSkills; readBotSkill?: typeof readBotSkill }

export function createTelegramBot(config: TelegramBotConfig, manager: SessionManager,
  backend: () => { version: string; pid?: number; connected: boolean }, services: BotServices = {}) {
  const bot = new Bot(config.token);
  let scheduler = services.cron;
  const review = services.review ?? new ReviewService({ ...manager.memoryOptions(), agentBackend: manager.backendKind(),
    agyBinary: config.agyBinary, piBinary: config.piBinary, piModel: config.piModel, piThinking: config.piThinking,
    historyArchiveEnabled: config.historyArchiveEnabled });
  const skillProposals = services.skillProposals ?? new SkillProposalService(manager.memoryOptions(), { onLedgerError: () => log("skill_ledger_state_invalid") });
  const providerActions = new ProviderActions();
  let providerEpoch = 0;
  const menus = new Map<string, Menu>();
  const sessionMenus = new Map<string, SessionMenu>();
  const memoryActions = new Map<string, MemoryAction>();
  const inboundFlights = new Set<{ chatKey: string; invalidated: boolean }>();
  const finalJobs = new Map<string, Promise<void>>();
  const renderers = new Map<string, { chatKey: string; renderer: ProgressRenderer; skillFlight: SkillFlight }>();
  const chatActivity = new Map<string, number>();
  // Tombstones suppress late updates, queued output and cancellation cards after confirmed deletion.
  const deletedTopics = new Set<string>();
  const bumpActivity = (chatKey: string) => {
    if (deletedTopics.has(chatKey)) return 0;
    const seq = (chatActivity.get(chatKey) ?? 0) + 1;
    chatActivity.set(chatKey, seq);
    return seq;
  };
  const assertTopicOpen = (chatKey: string) => {
    if (deletedTopics.has(chatKey)) throw new DeletedTopicError();
  };
  const deliveryError = (error: unknown) => {
    if (!usageAbort.signal.aborted && !(error instanceof DeletedTopicError) && !(error instanceof Error && error.name === "AbortError")) log(isThreadNotFoundError(error) ? "topic_not_found" : "telegram_error");
  };
  const questionJobs = new Map<string, Promise<void>>();
  const questionViews = new WeakMap<PendingQuestion, string>();
  const usageAbort = new AbortController();
  const withShutdownSignal = async <T>(input: AbortSignalLike | undefined, action: (signal: AbortSignal) => Promise<T>): Promise<T> => {
    const { signal, cleanup } = bridgeAbortSignal(usageAbort.signal, input);
    try { return await action(signal); } finally { cleanup(); }
  };
  const telegramRetry: typeof retry = (action, delay, signal) => withShutdownSignal(signal, combined => retry(action, delay, combined));
  const sendFormatted: typeof formatted = (text, action, delay, signal) => withShutdownSignal(signal, combined => formatted(text, action, delay, combined));
  // Cover Context helpers and administrative APIs too, including grammY's polyfill polling signals.
  bot.api.config.use((prev, method, payload, signal) => withShutdownSignal(signal, combined => {
    checkAbort(combined);
    return abortable(prev(method, redactTelegramText(payload), combined as unknown as typeof signal), combined);
  }));
  let usageJob: Promise<UsageResult> | undefined;
  const sharedUsage = (): Promise<UsageResult> => {
    if (usageJob) return usageJob;
    const job = Promise.resolve().then(() => (services.queryUsage ?? queryUsage)(config.agyBinary ?? "agy", { signal: usageAbort.signal }));
    usageJob = job;
    void job.finally(() => { if (usageJob === job) usageJob = undefined; }).catch(() => {});
    return job;
  };
  const quotaProbe = new GeminiWeeklyQuotaProbe(sharedUsage);
  const deliveries = new Set<Promise<unknown>>();
  const outputJobs = new Map<string, Promise<unknown>>();
  const outputQueueDepth = new Map<string, number>();
  let pendingOutputCount = 0;
  const ordered = <T>(chatKey: string, action: () => Promise<T>, options: { signal?: AbortSignal; priority?: "best-effort" | "normal" } = {}): Promise<T> => withShutdownSignal(options.signal, signal => {
    const depth = outputQueueDepth.get(chatKey) ?? 0;
    if (signal.aborted) return Promise.reject(new DOMException("Stopped", "AbortError"));
    if (depth >= MAX_OUTPUT_QUEUE_PER_CHAT || pendingOutputCount >= MAX_PENDING_DELIVERIES) {
      if (options.priority === "best-effort") return Promise.resolve(undefined as T);
      log("telegram_error"); return Promise.reject(new Error("output_queue_full"));
    }
    outputQueueDepth.set(chatKey, depth + 1); pendingOutputCount++;
    // A cancelled queued item retains its bounded slot/barrier until its predecessor settles.
    // Otherwise its rejection would let later output overtake a still-running predecessor.
    const job = abortable((outputJobs.get(chatKey) ?? Promise.resolve()).catch(() => {}).then(() => {
      checkAbort(signal); assertTopicOpen(chatKey); return action();
    }), usageAbort.signal);
    outputJobs.set(chatKey, job);
    void job.finally(() => {
      const remaining = outputQueueDepth.get(chatKey)! - 1;
      if (remaining) outputQueueDepth.set(chatKey, remaining); else outputQueueDepth.delete(chatKey);
      pendingOutputCount--;
      if (outputJobs.get(chatKey) === job) outputJobs.delete(chatKey);
    }).catch(() => {});
    return abortable(job, signal);
  });
  // Admission must happen before creating work, not after starting a promise.
  const deliver = (action: () => Promise<unknown>, priority: "best-effort" | "normal" = "normal"): boolean => {
    if (usageAbort.signal.aborted) return false;
    if (deliveries.size >= MAX_PENDING_DELIVERIES) { if (priority !== "best-effort") log("telegram_error"); return false; }
    let job: Promise<unknown>;
    try { job = action(); } catch (error) { deliveryError(error); return false; }
    deliveries.add(job);
    void job.catch(deliveryError).finally(() => deliveries.delete(job));
    return true;
  };
  const key = chatKeyFromContext;
  const tr = (chatKey: string, name: MessageKey, values?: Record<string, string | number>) => {
    assertTopicOpen(chatKey);
    return t(resolveLocale(undefined, config.locale ?? "auto", manager.locale(chatKey)), name, values);
  };
  const ct = (ctx: Context, name: MessageKey, values?: Record<string, string | number>) => {
    assertTopicOpen(key(ctx));
    return t(resolveLocale(ctx.from?.language_code, config.locale ?? "auto", manager.locale(key(ctx))), name, values);
  };
  const argument = (ctx: Context) => typeof ctx.match === "string" ? ctx.match.trim() : "";
  const sendText = (chatKey: string, text: string, options: { parse_mode?: "HTML"; reply_markup?: InlineKeyboard } = {}, signal?: AbortSignal) => withShutdownSignal(signal, async signal => {
    checkAbort(signal); assertTopicOpen(chatKey);
    const { chatId, threadId } = parseChatKey(chatKey);
    const message = await abortable(bot.api.sendMessage(chatId, redactSecrets(text), { ...threadOption(threadId), ...options },
      signal as unknown as Parameters<typeof bot.api.sendMessage>[3]), signal);
    bumpActivity(chatKey);
    return message;
  });
  const deleteMessage = (chatKey: string, messageId: number, extraSignal?: AbortSignal) => withShutdownSignal(extraSignal, async signal => {
    checkAbort(signal); assertTopicOpen(chatKey);
    try {
      await abortable(bot.api.deleteMessage(parseChatKey(chatKey).chatId, messageId,
        signal as unknown as Parameters<typeof bot.api.deleteMessage>[2]), signal);
      return true;
    } catch (error) {
      if (signal.aborted || error instanceof DeletedTopicError || isThreadNotFoundError(error)) throw error;
      if (telegramError(error).error_code !== 400) log("telegram_error");
      return false;
    }
  });
  const typing = (chatKey: string, extraSignal?: AbortSignal) => ordered(chatKey, () => withShutdownSignal(extraSignal, async signal => {
    const { chatId, threadId } = parseChatKey(chatKey);
    await abortable(bot.api.sendChatAction(chatId, "typing", threadOption(threadId),
      signal as unknown as Parameters<typeof bot.api.sendChatAction>[3]), signal);
  }), { signal: extraSignal, priority: "best-effort" });
  const editText = (chatKey: string, messageId: number, text: string,
    options?: Parameters<typeof bot.api.editMessageText>[3], extraSignal?: AbortSignal) => withShutdownSignal(extraSignal, signal => {
    checkAbort(signal); assertTopicOpen(chatKey);
    return abortable(bot.api.editMessageText(parseChatKey(chatKey).chatId, messageId, redactSecrets(text), options,
      signal as unknown as Parameters<typeof bot.api.editMessageText>[4]), signal);
  });
  const send = (chatKey: string, text: string, keyboard?: InlineKeyboard, extraSignal?: AbortSignal) => withShutdownSignal(extraSignal, signal =>
    telegramRetry(() => sendText(chatKey, text, { reply_markup: keyboard }, signal), undefined, signal));
  const sendChunks = async (chatKey: string, text: string, keyboard?: InlineKeyboard, split = splitText, signal?: AbortSignal) => {
    let id = 0;
    const chunks = split(redactSecrets(text));
    for (let index = 0; index < chunks.length; index++)
      id = (await send(chatKey, chunks[index]!, index === chunks.length - 1 ? keyboard : undefined, signal)).message_id;
    return id;
  };
  const sendPlainChunks = (chatKey: string, text: string, keyboard?: InlineKeyboard, signal?: AbortSignal) => sendChunks(chatKey, text, keyboard, splitPlainText, signal);
  const reply = (ctx: Context, text: string, keyboard?: InlineKeyboard) => sendChunks(key(ctx), text, keyboard);
  const genericErrorKey = () => manager.backendKind() === "pi" ? "piGenericError" as const : "genericError" as const;
  const noticeKey = (code: MessageKey): MessageKey => manager.backendKind() !== "pi" ? code
    : code === "authNotice" ? "piAuthNotice" : code === "resetNotice" ? "piResetNotice" : code;
  const safe = (handler: (ctx: Context) => Promise<unknown>) => async (ctx: Context) => {
    try { await handler(ctx); }
    catch (error) {
      if (usageAbort.signal.aborted || deletedTopics.has(key(ctx))) return;
      if (isThreadNotFoundError(error)) { log("topic_not_found"); return; }
      log("telegram_error");
      // Error messages are never trusted, including ones that resemble former Chinese UI prefixes.
      const locale = resolveLocale(ctx.from?.language_code, config.locale ?? "auto", manager.locale(key(ctx)));
      const message = error instanceof UiError || error instanceof AttachmentError
        ? formatUiError(error.code, locale, manager.backendKind()) : t(locale, genericErrorKey());
      try { await reply(ctx, message); } catch (error) { log(isThreadNotFoundError(error) ? "topic_not_found" : "telegram_error"); }
    }
  };
  const outboundReasons = {
    invalidPath: "outboundInvalidPath", notFound: "outboundNotFound", notFile: "outboundNotFile",
    notAllowed: "outboundNotAllowed", blocked: "outboundBlocked", empty: "outboundEmpty", tooLarge: "outboundTooLarge",
  } as const satisfies Record<OutboundFileErrorCode, MessageKey>;
  const sendFiles = (chatKey: string, requests: OutboundFileRequest[], truncated: number, baseCwd?: string, strictTopic = false, signal?: AbortSignal) => withShutdownSignal(signal, async signal => {
    checkAbort(signal);
    if (deletedTopics.has(chatKey)) return;
    baseCwd ??= manager.outboundBaseCwd(chatKey);
    let failed = false;
    // Check each API attempt, including retries/fallbacks after an in-flight upload.
    const api = {
      sendPhoto: async (...args: Parameters<typeof bot.api.sendPhoto>) => {
        assertTopicOpen(chatKey);
        const message = await bot.api.sendPhoto(...args);
        bumpActivity(chatKey);
        return message;
      },
      sendAudio: async (...args: Parameters<typeof bot.api.sendAudio>) => {
        assertTopicOpen(chatKey);
        const message = await bot.api.sendAudio(...args);
        bumpActivity(chatKey);
        return message;
      },
      sendDocument: async (...args: Parameters<typeof bot.api.sendDocument>) => {
        assertTopicOpen(chatKey);
        const message = await bot.api.sendDocument(...args);
        bumpActivity(chatKey);
        return message;
      },
    };
    for (const request of requests) {
      checkAbort(signal);
      if (deletedTopics.has(chatKey)) return;
      try {
        const file = manager.prepareOutboundFile(chatKey, request.rawPath, request.caption === undefined ? undefined : redactSecrets(request.caption), baseCwd);
        await sendOutboundFile(api, chatKey, file, signal);
      } catch (error) {
        checkAbort(signal);
        if (deletedTopics.has(chatKey)) return;
        if (isThreadNotFoundError(error)) { if (strictTopic) throw error; log("topic_not_found"); return; }
        const blocked = error instanceof OutboundFileError;
        if (!blocked) failed = true;
        log(blocked ? "outbound_file_blocked" : "telegram_error");
        const reason = blocked && Object.hasOwn(outboundReasons, error.code) ? outboundReasons[error.code] : "outboundSendFailed";
        try {
          await send(chatKey, tr(chatKey, "outboundError", {
            label: safeOutboundFilename(request.rawPath), reason: tr(chatKey, reason),
          }), undefined, signal);
        } catch (error) {
          checkAbort(signal);
          if (deletedTopics.has(chatKey)) return;
          if (isThreadNotFoundError(error)) { if (strictTopic) throw error; log("topic_not_found"); return; }
          failed = true; log("telegram_error");
        } // Other failed notices must not stop the remaining files.
      }
    }
    checkAbort(signal);
    if (truncated > 0 && !deletedTopics.has(chatKey)) await send(chatKey, tr(chatKey, "outboundTruncated", { count: truncated }), undefined, signal);
    if (strictTopic && failed) throw new Error("cron_file_delivery_failed");
  });
  const removeProviderButtons = async (chatKey: string, messageId: number) => {
    try { await bot.api.editMessageReplyMarkup(parseChatKey(chatKey).chatId, messageId, { reply_markup: { inline_keyboard: [] } }); }
    catch (error) { deliveryError(error); }
  };
  const clearProviderCards = (chatKey?: string) => {
    const cards = providerActions.clear(chatKey), seen = new Set<string>();
    for (const card of cards) {
      const id = card.chatKey + ":" + card.messageId;
      if (seen.has(id) || deletedTopics.has(card.chatKey)) continue;
      seen.add(id); deliver(() => removeProviderButtons(card.chatKey, card.messageId));
    }
  };
  const providerName = (chatKey: string, provider = manager.activeProvider()) => tr(chatKey, provider === "gemini_api" ? "providerApi" : "providerSubscription");
  const providerCard = async (chatKey: string, text: string, kinds: ProviderActionKind[], live: () => boolean, revision?: number) => {
    if (!live()) return;
    const provider = manager.activeProvider(), epoch = providerEpoch;
    const message = await send(chatKey, text);
    if (!live() || epoch !== providerEpoch) return;
    const keyboard = new InlineKeyboard();
    const labels = { api: "providerApiButton", retry: "providerRetryButton", sub: "providerSubButton", keep: "providerKeepButton" } as const;
    for (const kind of kinds) keyboard.text(tr(chatKey, labels[kind]), providerActions.add({
      kind, chatKey, messageId: message.message_id, provider, epoch, revision,
    })).row();
    try {
      await bot.api.editMessageReplyMarkup(parseChatKey(chatKey).chatId, message.message_id, { reply_markup: keyboard });
    } catch (error) {
      providerActions.clear(chatKey, message.message_id); throw error;
    }
    if (!live() || epoch !== providerEpoch) {
      providerActions.clear(chatKey, message.message_id);
      await removeProviderButtons(chatKey, message.message_id);
    }
  };
  interface InboundItem extends InboundEntry { text: string; source?: AttachmentSource; replyCronRunId?: string }
  const inboundJobs = new Map<string, Promise<void>>();
  let stopping = false;
  const inboundOrdered = (chatKey: string, action: () => Promise<void>): Promise<void> => {
    const job = (inboundJobs.get(chatKey) ?? Promise.resolve()).catch(() => {}).then(async () => {
      if (!deletedTopics.has(chatKey)) await action();
    }).catch(async error => {
      if (usageAbort.signal.aborted || deletedTopics.has(chatKey)) return;
      if (isThreadNotFoundError(error)) { log("topic_not_found"); return; }
      log("telegram_error");
      try { await send(chatKey, error instanceof UiError || error instanceof AttachmentError
        ? formatUiError(error.code, manager.locale(chatKey), manager.backendKind()) : tr(chatKey, genericErrorKey())); }
      catch (error) { log(isThreadNotFoundError(error) ? "topic_not_found" : "telegram_error"); }
    });
    inboundJobs.set(chatKey, job);
    void job.finally(() => { if (inboundJobs.get(chatKey) === job) inboundJobs.delete(chatKey); });
    return job;
  };
  const submitInbound = async (chatKey: string, items: InboundItem[], flight: { invalidated: boolean }) => {
    const cancelled = () => flight.invalidated || stopping || usageAbort.signal.aborted || deletedTopics.has(chatKey);
    if (cancelled()) return;
    const batch: InboundBatch = { images: [], documents: [] };
    const texts = items.map(item => item.text).filter(Boolean);
    batch.text = texts.join("\n\n");
    let inlineImageBytes = 0;
    for (const item of items) {
      if (cancelled()) return;
      const source = item.source;
      if (!source) continue;
      let data: Buffer;
      try {
        data = await downloadAttachment(config.token, source, {
          // grammy exposes legacy AbortSignal typings; Node implements the same listener contract.
          getFile: fileId => bot.api.getFile(fileId, usageAbort.signal as unknown as Parameters<typeof bot.api.getFile>[1]),
          fetch: services.fetch, signal: usageAbort.signal,
        });
      } catch (error) {
        if (cancelled()) return;
        log("telegram_error");
        try { await send(chatKey, error instanceof AttachmentError ? formatUiError(error.code, manager.locale(chatKey), manager.backendKind()) : tr(chatKey, genericErrorKey())); }
        catch (error) {
          if (isThreadNotFoundError(error)) throw error; // Let inboundOrdered stop this batch without another notice.
          log("telegram_error");
        }
        continue;
      }
      if (source.image && inlineImageBytes + data.byteLength <= MAX_INLINE_IMAGE_BYTES) {
        inlineImageBytes += data.byteLength; batch.images.push({ data, mimeType: source.mimeType });
      } else {
        const extension = ({ "image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp", "image/gif": ".gif" } as Record<string, string>)[source.mimeType] ?? ".bin";
        batch.documents.push({ data, mimeType: source.mimeType, name: source.image ? "image-" + item.messageId + extension : source.name ?? "document" });
      }
    }
    if (cancelled()) return;
    if (!batch.images.length && !batch.documents.length && !batch.text) return;
    // Only ordinary input reaches this path; command handlers and text answers do not
    // consume briefings. Recheck a question that may have appeared during batching/download.
    if (!manager.hasPendingTextQuestion(chatKey)) {
      const repliedRuns = new Set(items.flatMap(item => item.replyCronRunId ? [item.replyCronRunId] : []));
      const mirrors = (scheduler?.broadcasts.consumeMirrors(chatKey, repliedRuns.values().next().value) ?? [])
        .filter(entry => !repliedRuns.has(entry.runId));
      if (mirrors.length) batch.text = cronReferenceBlock("Recent Scheduled Briefings",
        mirrors.map(({ jobId, jobName, deliveredAt, summary }) => ({ jobId, jobName, deliveredAt, summary })),
        MAX_CRON_MIRROR_CONTEXT_BYTES) + "\n\n" + (batch.text ?? "");
    }
    // Keep the original public single-message entry points and byte-for-byte prompt contract.
    if (items.length === 1 && !items[0]!.mediaGroupId) {
      if (batch.documents.length === 1) {
        const doc = batch.documents[0]!;
        await manager.document(chatKey, doc.data, doc.name, doc.mimeType, batch.text);
      } else if (batch.images.length === 1) {
        const image = batch.images[0]!;
        await manager.prompt(chatKey, imagePrompt(image.data, image.mimeType, batch.text, manager.locale(chatKey)));
      } else await manager.prompt(chatKey, batch.text!);
    } else await manager.submitBatch(chatKey, batch);
  };
  const batcher = new InboundBatcher<InboundItem>({
    messageBatchMs: config.messageBatchMs ?? 0, albumDebounceMs: config.albumDebounceMs ?? 800,
    onFlush: (chatKey, items) => {
      // Include work waiting behind a previous submission, not only active downloads.
      const flight = { chatKey, invalidated: false }; inboundFlights.add(flight);
      return inboundOrdered(chatKey, () => submitInbound(chatKey, items, flight))
        .finally(() => { inboundFlights.delete(flight); });
    },
    onTyping: chatKey => deliver(() => typing(chatKey), "best-effort"),
    onError: () => { log("telegram_error"); },
  });
  const flushInbound = async (chatKey: string) => {
    await batcher.flush(chatKey);
    await inboundJobs.get(chatKey);
    assertTopicOpen(chatKey);
  };
  const uiHost: TelegramUiHost = {
    bot, config, manager,
    shutdownSignal: usageAbort.signal,
    isTopicDeleted: chatKey => deletedTopics.has(chatKey),
    markTopicDeleted: chatKey => { deletedTopics.add(chatKey); },
    pendingDeliveries: () => deliveries.size,
    getFinalJob: chatKey => finalJobs.get(chatKey),
    key, tr, ct, argument, safe, reply, send, sendText, editText, sendPlainChunks,
    sendFormatted, sendFiles, ordered, deliver, withShutdownSignal, assertTopicOpen,
    deliveryError, removeProviderButtons, flushInbound,
  };
  const reviewUi = createReviewUi(uiHost, review);
  const skillsUi = createSkillsUi(uiHost, {
    skillProposals,
    auditBotSkills: services.auditBotSkills,
    readSkillUsage: services.readSkillUsage,
    listBotSkills: services.listBotSkills,
    readBotSkill: services.readBotSkill,
  });
  const busyUi = createBusyUi(uiHost);
  const cronUi = createCronUi(uiHost, () => scheduler);
  const cronActionTimer = setInterval(() => { cronUi.prune(); reviewUi.prune(); skillsUi.prune(); providerActions.prune(); }, 60000); cronActionTimer.unref();

  const updateApproval = async (approval: PendingApproval) => {
    if (deletedTopics.has(approval.chatId) || !approval.messageId) return;
    await telegramRetry(() => {
      assertTopicOpen(approval.chatId);
      return editText(approval.chatId, approval.messageId!,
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
    if (questionJobs.has(q.token) || usageAbort.signal.aborted) return;
    const job = ordered(q.chatId, async () => {
      if (deletedTopics.has(q.chatId)) return;
      do {
        const view = questionView(q), signature = JSON.stringify(view);
        if (q.messageId === undefined) {
          if (q.status) return;
          q.messageId = (await send(q.chatId, view.text, view.keyboard)).message_id;
          questionViews.set(q, signature);
        } else if (questionViews.get(q) !== signature) {
          await telegramRetry(() => editText(q.chatId, q.messageId!, view.text, { reply_markup: view.keyboard }));
          questionViews.set(q, signature);
        }
        // Coalesce updates received during the API wait rather than growing a promise chain.
      } while (!usageAbort.signal.aborted && !deletedTopics.has(q.chatId) && questionViews.get(q) !== JSON.stringify(questionView(q)));
    }).catch(deliveryError);
    questionJobs.set(q.token, job);
    void job.finally(() => { if (questionJobs.get(q.token) === job) questionJobs.delete(q.token); });
  };
  const event = (e: BridgeEvent) => {
    if (e.kind === "provider-switched") {
      providerEpoch++; clearProviderCards();
      // Backend-independent proposal menus remain valid; session/model/effort/recovery menus do not.
      for (const [chatKey, menu] of [...menus, ...sessionMenus]) deliver(() => removeProviderButtons(chatKey, menu.messageId));
      menus.clear(); sessionMenus.clear();
      for (const action of memoryActions.values()) deliver(() => removeProviderButtons(action.chatKey, action.messageId));
      memoryActions.clear(); skillsUi.clearNudges();
      return;
    }
    if (e.kind === "chat-deleted") {
      providerActions.clear(e.chatKey); menus.delete(e.chatKey); sessionMenus.delete(e.chatKey);
      batcher.clearChat(e.chatKey);
      for (const flight of inboundFlights) if (flight.chatKey === e.chatKey) flight.invalidated = true;
      scheduler?.broadcasts.clearChat(e.chatKey);
      for (const [token, action] of memoryActions) if (action.chatKey === e.chatKey) memoryActions.delete(token);
      busyUi.clearChat(e.chatKey); cronUi.clearChat(e.chatKey); reviewUi.clearChat(e.chatKey); skillsUi.clearChat(e.chatKey);
      chatActivity.delete(e.chatKey);
      finalJobs.delete(e.chatKey); return;
    }
    if (usageAbort.signal.aborted || deletedTopics.has(e.chatKey)) return;
    if (e.kind === "bg-done" || e.kind === "queue-paused" || e.kind === "queue-dispatched") { busyUi.handleEvent(e); return; }
    if (e.kind === "rate-limit-detected") {
      if (!config.geminiFallbackApiKey || manager.activeProvider() !== "subscription") return;
      const epoch = providerEpoch;
      const live = () => !usageAbort.signal.aborted && !deletedTopics.has(e.chatKey) && epoch === providerEpoch &&
        manager.activeProvider() === "subscription" && manager.isRateLimitCurrent(e.chatKey, e.revision);
      const final = finalJobs.get(e.chatKey) ?? Promise.resolve();
      deliver(async () => {
        const result = await quotaProbe.probe();
        await final;
        if (!live()) return;
        await ordered(e.chatKey, async () => {
          if (!live()) return;
          const percent = (value?: number) => value === undefined ? tr(e.chatKey, "notMeasured") : (value * 100).toFixed(1) + "%";
          if (result.status === "available") {
            const five = result.fiveHour;
            await send(e.chatKey, tr(e.chatKey, "providerAvailable", { remaining: percent(result.remaining),
              fiveHour: five ? tr(e.chatKey, five.disabled ? "providerFiveHourDisabled" : "providerFiveHour", {
                remaining: percent(five.remaining), reset: five.reset ?? tr(e.chatKey, "notProvided"),
              }) : "" }));
            return;
          }
          const canRetry = !e.hadToolCalls && manager.canRetryLastFailed(e.chatKey);
          const text = tr(e.chatKey, result.status === "exhausted" ? "providerExhausted" : "providerUnknown", {
            reset: result.reset ?? tr(e.chatKey, "notProvided"), model: config.geminiFallbackModel ?? "gemini-4-neon",
            effort: config.geminiFallbackEffort ?? "medium", background: tr(e.chatKey, "providerBackground"),
          }) + (canRetry ? "" : "\n" + tr(e.chatKey, "providerNoReplay"));
          await providerCard(e.chatKey, text, canRetry ? ["retry", "api"] : ["api"], live, e.revision);
        });
      }); return;
    }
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
        if (deletedTopics.has(e.chatKey)) return;
        if (manager.snapshot(e.chatKey).state.activeSessionId !== e.sessionId) {
          await editText(e.chatKey, message.message_id, text, { reply_markup: { inline_keyboard: [] } }); return;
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
        const flight = skillsUi.createFlight(e.chatKey, usageAbort.signal);
        try {
          await ordered(e.chatKey, async () => {
            if (!skillsUi.isFlightLive(flight)) return;
            if (cleanText.trim()) {
              for (const chunk of splitText(renderTables(redactSecrets(cleanText)))) {
                if (!skillsUi.isFlightLive(flight)) return;
                await sendFormatted(chunk, (body, mode) => sendText(e.chatKey, body, { parse_mode: mode }));
              }
            } else if (requests.length) await send(e.chatKey, tr(e.chatKey, "outboundCompleted", { count: requests.length }));
            await skillsUi.sendSkillProposals(e.chatKey, proposals.proposalIds, proposals.truncated, usageAbort.signal, flight);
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
          await editText(e.chatKey, messageId, text, { parse_mode: mode }, signal);
        }, { signal, priority: bestEffort ? "best-effort" : "normal" }),
        delete: (messageId, signal) => runOrdered(() => deleteMessage(e.chatKey, messageId, signal), { signal })
          .catch(error => {
            if (signal?.aborted || usageAbort.signal.aborted || error instanceof DeletedTopicError || isThreadNotFoundError(error)) throw error;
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
      }, e.turn, 1500, () => manager.locale(e.chatKey), 4000, Date.now, usageAbort.signal) });
    } else if (e.kind === "turn-update") renderers.get(id)?.renderer.update(e.turn);
    else {
      const entry = renderers.get(id);
      if (entry) {
        const final = entry.renderer.finish(e.turn, e.outcome).finally(() => { renderers.delete(id); skillsUi.releaseFlight(entry.skillFlight); });
        finalJobs.set(e.chatKey, final);
        void final.finally(() => { if (finalJobs.get(e.chatKey) === final) finalJobs.delete(e.chatKey); }).catch(deliveryError);
      }
    }
  };
  const unsubscribe = manager.onEvent(event);
  bot.use(async (ctx, next) => {
    if (usageAbort.signal.aborted) return;
    if (!isAuthorized(ctx.chat, ctx.from, config.allowedIds)) { log("unauthorized_blocked"); return; }
    if (isServiceMessage(ctx.message) || deletedTopics.has(key(ctx))) return;
    if (ctx.message) bumpActivity(key(ctx));
    // Deletion must not create an empty topic's state or change existing state on API failure.
    const deleting = (!ctx.message || !hasForwardOrigin(ctx.message)) && ctx.hasCommand("topic") &&
      /^delete(?:\s|$)/i.test(argument(ctx));
    await safe(async () => {
      // Active /skills draft and /skills use persist locale only after validation succeeds.
      const busyRead = ctx.callbackQuery?.data === "qu:l" || !hasForwardOrigin(ctx.message ?? {}) &&
        (ctx.hasCommand("queue") || ctx.hasCommand("bg")) && /^(?:list)?$/.test(argument(ctx));
      const localRead = busyRead || /^(?:sp|sh|sn):/.test(ctx.callbackQuery?.data ?? "") || /^cr:[rd]:[a-f0-9]{8}$/.test(ctx.callbackQuery?.data ?? "") || /^rv:(?:[ars]|b[ar]):[a-f0-9]{16}$/.test(ctx.callbackQuery?.data ?? "") ||
        !hasForwardOrigin(ctx.message ?? {}) && (ctx.hasCommand("memory") || ctx.hasCommand("history") || ctx.hasCommand("skills") || ctx.hasCommand("cron") || ctx.hasCommand("review"));
      if (!deleting && !localRead) manager.setLocale(key(ctx), resolveLocale(ctx.from?.language_code, config.locale ?? "auto", manager.locale(key(ctx))));
      // Forwarded slash text bypasses registered commands, even when Telegram supplies command entities.
      if (ctx.message?.text && hasForwardOrigin(ctx.message)) await receiveText(ctx);
      else await next();
    })(ctx);
  });
  busyUi.register();
  const enqueue = (ctx: Context, source?: AttachmentSource) => {
    if (stopping || deletedTopics.has(key(ctx))) return;
    const chatKey = key(ctx), message = ctx.message!;
    manager.userInput(chatKey);
    const original = extractMessageContext(message, { locale: manager.locale(chatKey), botId: bot.isInited() ? bot.botInfo.id : undefined });
    const broadcast = message.reply_to_message && scheduler?.broadcasts.lookupReply(chatKey, message.reply_to_message.message_id);
    const reference = broadcast ? cronReferenceBlock("Scheduled Broadcast Reply", {
      jobId: broadcast.jobId, jobName: broadcast.jobName, runId: broadcast.runId,
      deliveredAt: broadcast.deliveredAt, cwd: broadcast.cwd, summary: broadcast.summary,
    }, MAX_CRON_REPLY_CONTEXT_BYTES) : undefined;
    const text = applyMessageContext(message.text ?? message.caption ?? "", [original, reference].filter(Boolean).join("\n\n") || undefined);
    return batcher.enqueue(chatKey, { messageId: message.message_id, mediaGroupId: message.media_group_id,
      textLength: text.length, text, source, replyCronRunId: broadcast?.runId });
  };
  const resolveSkillCommand = async (raw: string) => {
    const lowered = raw.toLowerCase(), options = manager.memoryOptions();
    const candidates = lowered.includes("_") ? [lowered, lowered.replace(/_/g, "-")] : [lowered];
    for (const candidate of candidates) {
      const result = await (services.readBotSkill ?? readBotSkill)(options, candidate);
      if (result.kind === "ok") return result;
    }
    return undefined;
  };
  const buildMenuCommands = async (locale: Locale) => {
    const base = commands(locale), seen = new Set(base.map(c => c.command));
    const listing = await (services.listBotSkills ?? listBotSkills)(manager.memoryOptions());
    for (const skill of listing.skills) {
      if (skill.skipped || skill.name === SKILL_MANAGER_NAME || base.length >= 100) continue;
      const command = skill.name.replace(/-/g, "_");
      if (!/^[a-z0-9_]{1,32}$/.test(command) || seen.has(command)) continue;
      seen.add(command);
      const prefix = skill.source === "knowledge"
        ? (locale === "zh" ? "[知识库] " : "[knowledge] ") : (locale === "zh" ? "[技能] " : "[skill] ");
      const summary = skillDescription(skill.description) || skill.name;
      base.push({ command, description: Array.from(prefix + summary).slice(0, 250).join("") });
    }
    return base;
  };
  const receiveText = async (ctx: Context) => {
    const text = ctx.message!.text!, chatKey = key(ctx);
    if (!hasForwardOrigin(ctx.message!) && text.startsWith("/")) {
      const command = /^\/([A-Za-z0-9][A-Za-z0-9_-]*)(?:@([A-Za-z0-9_]+))?(?=\s|$)/.exec(text);
      if (command?.[2] && command[2].toLowerCase() !== bot.botInfo.username?.toLowerCase()) return;
      const rawCmd = command?.[1], task = command ? text.slice(command[0].length).trim() : "";
      const native = command ? "/" + command[1] + text.slice(command[0].length) : text;
      manager.userInput(chatKey); await flushInbound(chatKey);
      if (await manager.nativeCommand(chatKey, native)) return;
      if (rawCmd) {
        const skill = await resolveSkillCommand(rawCmd);
        if (skill) {
          const locale = resolveLocale(ctx.from?.language_code, config.locale ?? "auto", manager.locale(chatKey));
          manager.setLocale(chatKey, locale);
          const quoted = extractMessageContext(ctx.message!, { locale, botId: bot.isInited() ? bot.botInfo.id : undefined });
          const fullTask = applyMessageContext(task, quoted || undefined).trim();
          await manager.prompt(chatKey, skillUsePrompt(locale, skill.filePath, fullTask || undefined),
            "/" + rawCmd + (task ? " " + task : ""), skill.name);
          return;
        }
      }
      await reply(ctx, ct(ctx, "unknownCommand"));
      return;
    }
    if (manager.hasPendingTextQuestion(chatKey) && await manager.answerQuestionText(chatKey, text)) return;
    await enqueue(ctx);
  };
  const summary = (chatKey: string) => {
    assertTopicOpen(chatKey);
    const s = manager.snapshot(chatKey);
    const st = (name: MessageKey) => tr(chatKey, name);
    const missing = st(s.sessionStatus === "hibernated" ? "hibernatedOptions" : s.loaded ? "unsupportedModel" : "notLoaded");
    const session = s.sessionStatus === "none" ? st("none") : tr(chatKey, "sessionWithStatus", {
      id: redactSecrets(s.state.activeSessionId!).slice(0, 8), status: st(s.sessionStatus === "running" ? "sessionRunning" : "sessionHibernated"),
    });
    return tr(chatKey, "summary", { session,
      cwd: s.sessionStatus === "none" ? st("notCreated") : s.state.activeSessionCwd ?? st("notCreated"), defaultCwd: s.state.defaultCwd,
      options: ["model", "thought_level", "mode"].map(id =>
        id + st("separator") + (s.sessionStatus === "hibernated" ? missing : s.options.find(o => o.id === id)?.currentValue ?? missing)).join("\n") });
  };
  reviewUi.registerCommand();
  bot.command("help", safe(ctx => reply(ctx, help(manager.locale(key(ctx))))));
  cronUi.registerCommand();
  skillsUi.registerCommand();
  bot.command("memory", safe(async ctx => {
    // Read-only: do not flush pending input, acquire ACP sessions or invalidate recovery.
    const result = await (services.loadLongTermMemory ?? loadLongTermMemory)(manager.memoryOptions());
    if (result.kind !== "ok") { await reply(ctx, ct(ctx, result.kind === "missing" ? "memoryMissing" : "memorySkipped")); return; }
    await reply(ctx, ct(ctx, "memoryHeader", { used: (result.bytes / 1024).toFixed(1),
      limit: (MAX_MEMORY_BYTES / 1024).toFixed(1), percent: result.percent.toFixed(1) }) +
      (result.truncated ? "\n" + ct(ctx, "memoryTruncated") : ""));
    for (const chunk of splitText(renderTables(redactSecrets(result.text || ct(ctx, "memoryEmpty")))))
      await sendFormatted(chunk, (body, mode) => sendText(key(ctx), body, { parse_mode: mode }));
  }));
  bot.command("history", safe(async ctx => {
    const result = await (services.searchHistory ?? searchHistory)(manager.memoryOptions(), argument(ctx));
    if (result.kind !== "ok") { await reply(ctx, ct(ctx, result.kind === "usage" ? "historyUsage" : "historyInvalidRegex")); return; }
    const role = (value: string) => value === "user" ? ct(ctx, "historyUser") : value === "assistant" ? ct(ctx, "historyAssistant") : value;
    const entries = result.matches.map(match => {
      const threadId = match.threadId ?? parseChatKey(match.chatKey).threadId;
      const date = new Date(match.ts);
      return ct(ctx, "historyEntry", { date: Number.isFinite(date.getTime()) ? date.toISOString() : ct(ctx, "unknownTime"),
        source: threadId === undefined ? ct(ctx, "mainChat") : ct(ctx, "topicThread", { id: threadId }),
        session: match.sessionId === undefined ? ct(ctx, "none") : redactSecrets(match.sessionId).slice(0, 8), role: role(match.role), kind: match.kind, excerpt: match.excerpt }) +
        (match.contextExcerpt ? "\n" + ct(ctx, "historyContext", { role: role(match.contextRole ?? "assistant"), excerpt: match.contextExcerpt }) : "");
    });
    await reply(ctx, [ct(ctx, entries.length ? "historyTitle" : "historyEmpty"), ...(result.relaxed ? [ct(ctx, "historyRelaxed")] : []), ...entries,
      ...(result.hasMore ? [ct(ctx, "historyMore")] : []), ...(result.budgetReached ? [ct(ctx, "historyBudget")] : [])].join("\n\n"));
  }));
  bot.command("note", safe(async ctx => {
    const options = manager.memoryOptions();
    if (!options.knowledgeRoot) { await reply(ctx, ct(ctx, "noteNoKnowledge")); return; }
    const raw = argument(ctx);
    const appendMatch = /^(?:--append|-a)(?=\s|$)/.exec(raw);
    const mode: KnowledgeCaptureInput["mode"] = appendMatch ? "append" : "note";
    const body = (appendMatch ? raw.slice(appendMatch[0].length) : raw).trim();
    const quoteText = (ctx.message?.quote?.text ?? "").trim();
    const replyMsg = ctx.message?.reply_to_message;
    const replyText = quoteText || (replyMsg?.text ?? replyMsg?.caption ?? "").trim();

    let title: string | undefined;
    let content = "";
    const firstNewline = body.indexOf("\n");
    const firstLine = firstNewline >= 0 ? body.slice(0, firstNewline) : body;
    const restLines = firstNewline >= 0 ? body.slice(firstNewline + 1) : "";
    const sepIndex = firstLine.indexOf(" | ");
    if (sepIndex > 0 && sepIndex + 3 < firstLine.length) {
      title = firstLine.slice(0, sepIndex).trim() || undefined;
      const afterSep = firstLine.slice(sepIndex + 3).trim();
      content = [afterSep, restLines.trim(), replyText].filter(Boolean).join("\n\n");
    } else if (replyText) {
      if (!body) content = replyText;
      else if (firstNewline < 0 && body.length <= 80) { title = body; content = replyText; }
      else content = `${body}\n\n${replyText}`;
    } else {
      content = body;
    }

    if (!content.trim()) { await reply(ctx, ct(ctx, "noteUsage")); return; }
    const result = await (services.knowledgeCapture ?? knowledgeCapture)(options, {
      content,
      ...(title ? { title } : {}),
      mode,
    });
    if (result.kind !== "ok") {
      const keyName = result.error === "sensitive_content" ? "noteSensitive"
        : (result.error === "invalid_input" || result.error === "budget") ? "noteInvalid" : "noteFailed";
      await reply(ctx, ct(ctx, keyName));
      return;
    }
    await reply(ctx, ct(ctx, result.mode === "append" && !result.created ? "noteAppended" : "noteSaved", { path: result.path }));
  }));
  bot.command("send", safe(async ctx => {
    const body = argument(ctx);
    if (!body) { await reply(ctx, ct(ctx, "sendUsage")); return; }
    await sendFiles(key(ctx), [parseOutboundRequest(body)], 0);
  }));
  bot.command("compact", safe(async ctx => {
    await flushInbound(key(ctx));
    const arg = argument(ctx), skip = /^--(?:skip-flush|no-flush)(?:\s|$)/.exec(arg);
    const result = await manager.compact(key(ctx), (skip ? arg.slice(skip[0].length).trim() : arg) || undefined, { skipFlush: !!skip });
    if (result?.skippedReason === "nothing_to_compact") await reply(ctx, ct(ctx, "compactNothingToCompact"));
    else if (result?.skippedReason === "already_compacted") await reply(ctx, ct(ctx, "compactAlreadyCompacted"));
    else if (result) await reply(ctx, ct(ctx, "compactDone") +
      (result.tokensBefore !== undefined || result.estimatedTokensAfter !== undefined ? "\n" + ct(ctx, "compactTokens", {
        before: result.tokensBefore ?? "?", after: result.estimatedTokensAfter ?? "?",
      }) : ""));
  }));
  bot.command("usage", safe(async ctx => {
    if (manager.backendCapabilities().usageQuery === "session_stats") {
      let stats;
      try { stats = await manager.getSessionStats(key(ctx), { signal: usageAbort.signal }); }
      catch { if (!usageAbort.signal.aborted) await reply(ctx, ct(ctx, "piUsageFailed")); return; }
      if (usageAbort.signal.aborted) return;
      if (!stats) { await reply(ctx, ct(ctx, "piUsageNoSession")); return; }
      const snapshot = manager.snapshot(key(ctx)), context = stats.contextUsage;
      await reply(ctx, ct(ctx, "piUsage", {
        model: snapshot.options.find(o => o.id === "model")?.currentValue || ct(ctx, "notProvided"),
        thinking: snapshot.options.find(o => o.id === "thought_level")?.currentValue || ct(ctx, "notProvided"),
        contextTokens: context?.tokens ?? "?", contextWindow: context?.contextWindow ?? "?",
        percent: context?.percent == null ? "?" : context.percent.toFixed(1),
        ...stats.tokens, cost: stats.cost.toFixed(4), messages: stats.totalMessages,
        user: stats.userMessages, assistant: stats.assistantMessages, tools: stats.toolCalls, results: stats.toolResults,
      }));
      return;
    }
    // Manual queries and quota probes share the same subscription-only process.
    const result = await sharedUsage();
    await reply(ctx, formatUsageResult(result, manager.locale(key(ctx))) +
      (manager.activeProvider() === "gemini_api" ? "\n\n" + ct(ctx, "providerUsageHint") : ""));
  }));
  bot.command("provider", safe(async ctx => {
    if (!manager.backendCapabilities().providerFallback) { await reply(ctx, ct(ctx, "piProviderUnsupported")); return; }
    const chatKey = key(ctx), arg = argument(ctx);
    if (arg) {
      const provider = parseProviderArgument(arg);
      if (!provider) { await reply(ctx, ct(ctx, "providerUsage")); return; }
      await flushInbound(chatKey);
      if (usageAbort.signal.aborted) return;
      const changed = await manager.switchProvider(provider);
      await reply(ctx, ct(ctx, changed ? "providerSwitched" : "providerSame", { provider: providerName(chatKey, provider) }));
      return;
    }
    const provider = manager.activeProvider(), epoch = providerEpoch, s = manager.snapshot(chatKey);
    const api = provider === "gemini_api";
    const text = ct(ctx, "providerOverview", {
      status: ct(ctx, "providerStatus", { provider: providerName(chatKey, provider) }),
      model: s.options.find(o => o.id === "model")?.currentValue ?? (api ? s.state.apiPreferredModel ?? config.geminiFallbackModel ?? "gemini-4-neon" : s.state.preferredModel) ?? ct(ctx, "notLoaded"),
      effort: s.options.find(o => o.id === "thought_level")?.currentValue ?? (api ? s.state.apiPreferredEffort ?? config.geminiFallbackEffort ?? "medium" : s.state.preferredEffort) ?? ct(ctx, "notLoaded"),
      background: ct(ctx, "providerBackground"),
    });
    clearProviderCards(chatKey);
    if (!config.geminiFallbackApiKey) { await reply(ctx, text + "\n\n" + ct(ctx, "providerUnavailable")); return; }
    await providerCard(chatKey, text, [api ? "sub" : "api"], () => !usageAbort.signal.aborted && !deletedTopics.has(chatKey) && epoch === providerEpoch);
  }));
  bot.command("commands", safe(async ctx => {
    const list = await manager.listNativeCommands(key(ctx)), locale = manager.locale(key(ctx));
    await reply(ctx, list.length ? ct(ctx, "nativeCommandsTitle") + "\n" + list.map(command => {
      const name = redact(command.name, locale).slice(0, 100);
      const description = command.description ? redact(command.description, locale).slice(0, 120) : "";
      return "/" + name + (description ? " — " + description : "");
    }).join("\n") : ct(ctx, "nativeCommandsEmpty"));
  }));
  bot.command("new", safe(async ctx => {
    let arg = argument(ctx); const force = /^force(?:\s|$)/.test(arg);
    if (force) { arg = arg.replace(/^force\s*/, ""); batcher.drop(key(ctx)); }
    manager.userInput(key(ctx)); await flushInbound(key(ctx));
    await manager.newSession(key(ctx), arg || undefined, force);
    await reply(ctx, ct(ctx, "newSession") + "\n" + summary(key(ctx)));
  }));
  bot.command("cancel", safe(async ctx => {
    const dropped = batcher.drop(key(ctx));
    manager.userInput(key(ctx)); await flushInbound(key(ctx));
    if (!await manager.cancel(key(ctx))) await reply(ctx, ct(ctx, dropped ? "cancelled" : "noTask"));
  }));
  bot.command("cwd", safe(async ctx => {
    await flushInbound(key(ctx));
    const arg = argument(ctx);
    if (arg) { if (arg === "reset") await manager.resetCwd(key(ctx)); else await manager.setCwd(key(ctx), arg); await reply(ctx, ct(ctx, "cwdUpdated")); }
    else { const s = manager.snapshot(key(ctx)).state; await reply(ctx, ct(ctx, "cwdView", { cwd: s.activeSessionCwd ?? ct(ctx, "notCreated"), defaultCwd: s.defaultCwd }) + (config.knowledgeRoot ? "\n" + ct(ctx, "knowledgeRoot", { path: config.knowledgeRoot }) : "")); }
  }));
  const topicsEnabled = () => bot.isInited() && Boolean(bot.botInfo.has_topics_enabled);
  const topicStatus = (ctx: Context) => {
    const { threadId } = parseChatKey(key(ctx));
    return ct(ctx, "topicMode", { mode: ct(ctx, topicsEnabled() ? "topicsEnabled" : "topicsDisabled"),
      thread: threadId === undefined ? ct(ctx, "mainChat") : ct(ctx, "topicThread", { id: threadId }) });
  };
  bot.command("topic", safe(async ctx => {
    const arg = argument(ctx), match = /^(new|rename|delete)(?:\s+([\s\S]*))?$/i.exec(arg);
    const command = match?.[1]?.toLowerCase(), rename = command === "rename", deleting = command === "delete";
    const rawName = match ? (match[2] ?? "").trim() : arg;
    if ((!deleting && !rawName) || (deleting && rawName && rawName.toLowerCase() !== "force")) {
      await reply(ctx, ct(ctx, "topicUsage") + "\n\n" + topicStatus(ctx)); return;
    }
    if (!topicsEnabled()) {
      try { bot.botInfo = await bot.api.getMe(); } catch { /* Treat an unsuccessful refresh as disabled. */ }
    }
    if (!topicsEnabled()) { await reply(ctx, ct(ctx, "topicEnable")); return; }
    const chatKey = key(ctx), { chatId, threadId } = parseChatKey(chatKey);
    if (deleting) {
      if (threadId === undefined) { await reply(ctx, ct(ctx, "topicDeleteInside")); return; }
      const force = rawName.toLowerCase() === "force";
      if (!force && manager.snapshot(chatKey).turn) { await reply(ctx, ct(ctx, "topicDeleteRunning")); return; }
      // Telegram may refuse deletion (e.g. the last topic). Do not cancel or clear anything first.
      try { await telegramRetry(() => bot.api.deleteForumTopic(chatId, threadId)); }
      catch (error) {
        if (isThreadNotFoundError(error)) log("topic_not_found");
        else { log("telegram_error"); await reply(ctx, ct(ctx, "topicDeleteFailed")); return; }
      }
      deletedTopics.add(chatKey);
      batcher.clearChat(chatKey); menus.delete(chatKey); sessionMenus.delete(chatKey); providerActions.clear(chatKey);
      for (const [token, action] of memoryActions) if (action.chatKey === chatKey) memoryActions.delete(token);
      cronUi.clearChat(chatKey); reviewUi.clearChat(chatKey); skillsUi.clearChat(chatKey);
      chatActivity.delete(chatKey);
      finalJobs.delete(chatKey);
      for (const [id, entry] of renderers) {
        if (entry.chatKey !== chatKey) continue;
        void entry.renderer.dispose(true).catch(deliveryError); renderers.delete(id); skillsUi.releaseFlight(entry.skillFlight);
      }
      await manager.deleteChat(chatKey, true);
      return; // No confirmation to the deleted topic or main chat.
    }
    if (rename && threadId === undefined) { await reply(ctx, ct(ctx, "topicRenameInside")); return; }
    const name = sanitizeTopicName(rawName);
    if (!name) { await reply(ctx, ct(ctx, "topicNameInvalid")); return; }
    try {
      if (rename) {
        await telegramRetry(() => bot.api.editForumTopic(chatId, threadId!, { name }));
        await reply(ctx, ct(ctx, "topicRenamed", { name }));
      } else {
        const created = await telegramRetry(() => bot.api.createForumTopic(chatId, name));
        // Do not initialize a runtime or an ACP session for an empty new topic.
        try { await send(encodeChatKey(chatId, created.message_thread_id), ct(ctx, "topicReady")); }
        catch (error) { log(isThreadNotFoundError(error) ? "topic_not_found" : "telegram_error"); }
        await reply(ctx, ct(ctx, "topicCreated", { name, id: created.message_thread_id }));
      }
    } catch (error) {
      if (isThreadNotFoundError(error)) { log("topic_not_found"); return; }
      log("telegram_error");
      await reply(ctx, ct(ctx, "topicFailed"));
    }
  }));
  bot.command("status", safe(async ctx => {
    const b = backend(), snapshot = manager.snapshot(key(ctx)), t = snapshot.turn, pi = manager.backendKind() === "pi";
    const knowledgeSkills = manager.memoryOptions().knowledgeSkills;
    await reply(ctx, ct(ctx, pi ? "piStatus" : "status", { version: b.version,
      connection: ct(ctx, pi ? b.connected ? "piPoolReady" : "piPoolStopped" : b.connected ? "connected" : "disconnected"),
      pid: b.pid ?? ct(ctx, "none"), summary: summary(key(ctx)),
      task: t ? ct(ctx, "taskDetails", { state: ct(ctx, t.canceling ? "canceling" : "running"),
        seconds: Math.max(0, Math.round((Date.now() - t.startedAt) / 1000)), steer: t.steerCount }) : ct(ctx, "idle"),
      approvals: t?.pendingApprovals.size ?? 0, questions: t?.pendingQuestions.size ?? 0,
      context: formatContextUsage(snapshot.contextUsage, manager.locale(key(ctx))) }) + "\n" +
      (pi ? "" : ct(ctx, "providerStatus", { provider: providerName(key(ctx)) }) +
        (manager.activeProvider() === "gemini_api" ? "\n" + ct(ctx, "providerBackground") : "") + "\n") +
      ct(ctx, "permissionPolicyStatus", { policy: manager.permissionPolicy() }) + "\n" + topicStatus(ctx) +
      (config.knowledgeRoot ? "\n" + ct(ctx, "knowledgeRoot", { path: config.knowledgeRoot }) : "") +
      (knowledgeSkills !== undefined ? `\nKNOWLEDGE_SKILLS: ${knowledgeSkills.length ? `${knowledgeSkills.length} ${resolveLocale(ctx.from?.language_code, config.locale ?? "auto", manager.locale(key(ctx))) === "zh" ? "项白名单" : "selected"}` : "NONE"}` : ""));
  }));
  for (const [command, id, prefix] of [["model", "model", "m"], ["effort", "thought_level", "e"], ["mode", "mode", "md"]] as const) {
    bot.command(command, safe(async ctx => {
      const chatKey = key(ctx); await flushInbound(chatKey); await manager.ensureSession(chatKey);
      const epoch = providerEpoch, s = manager.snapshot(chatKey), option = s.options.find(o => o.id === id);
      if (!option) { await reply(ctx, ct(ctx, id === "thought_level" ? "effortUnsupported" : "configUnsupported")); return; }
      const arg = argument(ctx).toLowerCase();
      const matches = option.options.filter(o => command === "model" ? o.value.toLowerCase().includes(arg) || o.name.toLowerCase().includes(arg) : o.value.toLowerCase() === arg);
      if (arg && matches.length === 1) {
        await manager.setConfig(chatKey, id, matches[0]!.value);
        await reply(ctx, ct(ctx, "configSet", { id, value: matches[0]!.value, next: manager.snapshot(chatKey).turn ? ct(ctx, "nextTurn") : "" })); return;
      }
      const keyboard = new InlineKeyboard(), choices = new Map<string, { id: string; value: string }>();
      let visible = option.options, filterHint = false;
      if (command === "model") {
        if (arg) visible = matches;
        else if (option.options.length > 20) {
          const provider = option.currentValue.split("/")[0];
          const local = option.options.filter(o => o.value.startsWith(provider + "/"));
          visible = local.length ? local : option.options;
          // Keep the active model discoverable even when its provider has >20 models.
          visible = [...visible].sort((a, b) => Number(b.value === option.currentValue) - Number(a.value === option.currentValue));
          filterHint = true;
        }
        filterHint ||= visible.length > 20;
        visible = visible.slice(0, 20);
      }
      visible.forEach((o, index) => {
        const data = prefix + ":" + (command === "model" ? index : o.value);
        if (Buffer.byteLength(data) > 64) return;
        choices.set(data, { id, value: o.value }); keyboard.text(redact(o.name, manager.locale(chatKey)).slice(0, 100), data).row();
      });
      const messageId = await reply(ctx, (arg && matches.length === 0 ? ct(ctx, "noMatch") : "") + ct(ctx, "configCurrent", { id, value: option.currentValue }) +
        (filterHint ? "\n" + ct(ctx, "modelFilterHint") : ""), keyboard);
      if (epoch !== providerEpoch) { await removeProviderButtons(chatKey, messageId); return; }
      menus.set(chatKey, { messageId, expires: Date.now() + MENU_TTL, version: s.version, sessionId: s.state.activeSessionId, choices });
    }));
  }
  bot.command("sessions", safe(async ctx => {
    const chatKey = key(ctx), epoch = providerEpoch, sessions = await manager.listSessions(chatKey, argument(ctx) === "all");
    if (epoch !== providerEpoch) return;
    if (!sessions.length) { sessionMenus.delete(chatKey); await reply(ctx, ct(ctx, "noSessions")); return; }
    const keyboard = new InlineKeyboard();
    const text = sessions.map((s, index) => {
      keyboard.text(ct(ctx, "resumeButton", { number: index + 1 }), "r:" + index).row();
      return (index + 1) + ". " + redact(s.title ?? s.sessionId, manager.locale(chatKey)).slice(0, 120) + " [" + basename(s.cwd ?? ct(ctx, "unknownCwd")) + "]\n" + redactSecrets(s.sessionId).slice(0, 8) + " · " + (s.updatedAt ?? ct(ctx, "unknownTime"));
    }).join("\n\n");
    const messageId = await reply(ctx, text, keyboard);
    if (epoch !== providerEpoch) { await removeProviderButtons(chatKey, messageId); return; }
    sessionMenus.set(chatKey, { messageId, expires: Date.now() + MENU_TTL, sessions, version: manager.snapshot(chatKey).version });
  }));
  bot.command("resume", safe(async ctx => {
    const chatKey = key(ctx), cached = sessionMenus.get(chatKey);
    manager.userInput(chatKey); await flushInbound(chatKey);
    const session = await manager.resolveSession(chatKey, argument(ctx), cached && cached.expires > Date.now() ? cached.sessions : []);
    await manager.resumeSession(chatKey, session); await reply(ctx, ct(ctx, "resumed") + "\n" + summary(chatKey));
  }));
  bot.on("callback_query:data", safe(async ctx => {
    if (usageAbort.signal.aborted) return;
    const data = ctx.callbackQuery!.data!, chatKey = key(ctx);
    const ack = (text: string) => telegramRetry(() => ctx.answerCallbackQuery({ text }));
    if (data.startsWith("pv:")) {
      // Validate binding, expiry and action; remove every sibling synchronously before the first await.
      const action = providerActions.consume(data, chatKey, ctx.callbackQuery!.message?.message_id);
      if (!action) { await ack(ct(ctx, "menuExpired")); return; }
      const live = () => action.epoch === providerEpoch && action.provider === manager.activeProvider() &&
        !usageAbort.signal.aborted && !deletedTopics.has(chatKey) &&
        (action.revision === undefined || manager.isRateLimitCurrent(chatKey, action.revision));
      const valid = live();
      const removal = removeProviderButtons(chatKey, action.messageId);
      await Promise.all([removal, ack(ct(ctx, valid ? "setting" : "providerChanged"))]);
      if (!valid || !live()) return;
      if (action.kind === "keep") { await reply(ctx, ct(ctx, "providerKept")); return; }
      if (action.kind === "retry") {
        if (manager.activeProvider() !== "subscription" || manager.snapshot(chatKey).turn || !manager.canRetryLastFailed(chatKey)) {
          await reply(ctx, ct(ctx, "providerChanged")); return;
        }
        await manager.retryLastFailed(chatKey); // Switch + replay is one guarded backend operation.
      } else {
        const provider: FrontendProvider = action.kind === "api" ? "gemini_api" : "subscription";
        const changed = await manager.switchProvider(provider);
        await reply(ctx, ct(ctx, changed ? "providerSwitched" : "providerSame", { provider: providerName(chatKey, provider) }));
      }
      return;
    }
    const skillsHandled = skillsUi.handleCallback(ctx, data, chatKey, ack);
    if (skillsHandled) { await skillsHandled; return; }
    const reviewHandled = reviewUi.handleCallback(ctx, data, chatKey, ack);
    if (reviewHandled) { await reviewHandled; return; }
    const cronHandled = cronUi.handleCallback(ctx, data, chatKey, ack);
    if (cronHandled) { await cronHandled; return; }
    const memory = /^mem:([a-f0-9]{8})$/.exec(data);
    if (memory) {
      const token = memory[1]!, action = memoryActions.get(token), messageId = ctx.callbackQuery!.message?.message_id;
      const snapshot = manager.snapshot(chatKey);
      if (!action || action.chatKey !== chatKey || action.messageId !== messageId || action.expires <= Date.now() ||
        (snapshot.state.activeSessionBackend ?? "agy") !== manager.backendKind() ||
        (snapshot.state.activeSessionProvider ?? "subscription") !== manager.activeProvider() ||
        action.sessionId !== snapshot.state.activeSessionId || usageAbort.signal.aborted || deletedTopics.has(chatKey)) {
        // A forged cross-topic/message callback must never remove the valid card's button.
        if (action && action.chatKey === chatKey && action.messageId === messageId) {
          memoryActions.delete(token);
          try { await editText(chatKey, action.messageId, action.text, { reply_markup: { inline_keyboard: [] } }); }
          catch (error) { deliveryError(error); }
        }
        await ack(ct(ctx, "memoryExpired")); return;
      }
      if (snapshot.turn) { await ack(ct(ctx, "memoryBusy")); return; }
      // Consume before the first await: simultaneous deliveries cannot start duplicate prompts.
      memoryActions.delete(token);
      const locale = manager.locale(chatKey), prompt = memoryConsolidationPrompt(locale, resolve(manager.memoryOptions().defaultCwd, MEMORY_FILENAME));
      try { await editText(chatKey, action.messageId, action.text + "\n\n" + ct(ctx, "memoryPreparing"), { reply_markup: { inline_keyboard: [] } }); }
      catch (error) { deliveryError(error); if (isThreadNotFoundError(error)) return; }
      if (usageAbort.signal.aborted || deletedTopics.has(chatKey)) return;
      try { await ack(ct(ctx, "memoryPreparing")); } catch (error) { deliveryError(error); }
      if (usageAbort.signal.aborted || deletedTopics.has(chatKey)) return;
      // Do not claim success before session restore and prompt admission succeed.
      let result: "started" | "busy" | "expired" | "failed";
      try { result = await manager.promptMemory(chatKey, action.sessionId, prompt); }
      catch { log("telegram_error"); result = "failed"; }
      if (usageAbort.signal.aborted || deletedTopics.has(chatKey)) return;
      const status = ct(ctx, result === "started" ? "memoryTriggered" : result === "busy" ? "memoryRetry" :
        result === "failed" ? "memoryFailed" : "memoryExpired");
      try { await editText(chatKey, action.messageId, action.text + "\n\n" + status, { reply_markup: { inline_keyboard: [] } }); }
      catch (error) { deliveryError(error); }
      if (result !== "started") await reply(ctx, status);
      return;
    }
    const question = /^q:([a-f0-9]{8}):(cancel|submit|t:\d{1,2}|\d{1,2})$/.exec(data);
    if (question) {
      const result = await manager.answerQuestion(chatKey, question[1]!, question[2]!, ctx.callbackQuery!.id);
      await ack(result === "expired" ? ct(ctx, "questionExpired") : result === "invalid" ? ct(ctx, "questionInvalid") :
        result === "updated" ? ct(ctx, "selectionUpdated") : ct(ctx, "submitted")); return;
    }
    const permission = /^p:([a-f0-9]{8}):(s|\d{1,3})$/.exec(data);
    if (permission) {
      const ok = permission[2] === "s"
        ? await manager.approveSession(chatKey, permission[1]!)
        : await manager.approve(chatKey, permission[1]!, Number(permission[2]));
      await ack(ok ? ct(ctx, "approvalSubmitted") : ct(ctx, "approvalExpired")); return;
    }
    await flushInbound(chatKey);
    if (usageAbort.signal.aborted) return;
    const epoch = providerEpoch, messageId = ctx.callbackQuery!.message?.message_id, s = manager.snapshot(chatKey);
    if (/^r:\d+$/.test(data)) {
      const menu = sessionMenus.get(chatKey), session = menu?.sessions[Number(data.slice(2))];
      if (!menu || !session || menu.messageId !== messageId || menu.expires <= Date.now() || menu.version !== s.version) { await ack(ct(ctx, "sessionsExpired")); return; }
      if (s.turn) { await ack(ct(ctx, "cancelFirst")); return; }
      manager.userInput(chatKey);
      sessionMenus.delete(chatKey); await ack(ct(ctx, "resuming"));
      if (epoch !== providerEpoch) { await reply(ctx, ct(ctx, "providerChanged")); return; }
      await manager.resumeSession(chatKey, session); await reply(ctx, ct(ctx, "resumed") + "\n" + summary(chatKey)); return;
    }
    const menu = menus.get(chatKey), choice = menu?.choices.get(data);
    if (!menu || !choice || menu.messageId !== messageId || menu.expires <= Date.now() || menu.version !== s.version || menu.sessionId !== s.state.activeSessionId) {
      await ack(ct(ctx, "menuExpired")); return;
    }
    manager.userInput(chatKey);
    menus.delete(chatKey); await ack(ct(ctx, "setting"));
    if (epoch !== providerEpoch) { await reply(ctx, ct(ctx, "providerChanged")); return; }
    await manager.setConfig(chatKey, choice.id, choice.value);
    await reply(ctx, ct(ctx, "configSet", { id: choice.id, value: choice.value, next: manager.snapshot(chatKey).turn ? ct(ctx, "nextTurn") : "" }));
  }));
  bot.on("message:text", safe(receiveText));
  bot.on("message:photo", safe(async ctx => {
    const photos = ctx.message!.photo!;
    const photo = photos.reduce((best, candidate) => candidate.width * candidate.height > best.width * best.height ? candidate : best);
    await enqueue(ctx, { fileId: photo.file_id, size: photo.file_size, image: true, mimeType: "image/jpeg" });
  }));
  bot.on("message:document", safe(async ctx => {
    const doc = ctx.message!.document!, mimeType = doc.mime_type?.toLowerCase() ?? "application/octet-stream";
    await enqueue(ctx, { fileId: doc.file_id, size: doc.file_size, name: doc.file_name, mimeType, image: IMAGE_MIME_TYPES.has(mimeType) });
  }));
  bot.on("message", safe(ctx => reply(ctx, ct(ctx, "unsupportedMessage"))));
  bot.catch(() => { log("telegram_error"); });
  return {
    bot,
    setCronScheduler: (value: CronScheduler) => { scheduler = value; },
    deliverScheduledResult: cronUi.deliverScheduledResult,
    isReviewBusy: reviewUi.isBusy,
    deliverAutoReview: reviewUi.deliverAutoReview,
    registerCommands: async () => {
      const preference = config.locale ?? "auto";
      const primary = await buildMenuCommands(preference === "zh" ? "zh" : "en");
      await telegramRetry(() => bot.api.setMyCommands(primary));
      if (preference === "en") {
        await telegramRetry(() => bot.api.deleteMyCommands({ language_code: "zh" }));
      } else {
        const zhCommands = await buildMenuCommands("zh");
        await telegramRetry(() => bot.api.setMyCommands(zhCommands, { language_code: "zh" }));
      }
    },
    abortPendingOperations: () => { stopping = true; batcher.dispose(); usageAbort.abort(); providerActions.clear(); cronUi.abortPending(); },
    outputQueueStats: () => ({ depths: new Map(outputQueueDepth), pending: pendingOutputCount, deliveries: deliveries.size }),
    dispose: async (timeoutMs = 5000) => {
      stopping = true; batcher.dispose(); usageAbort.abort(); providerActions.clear(); memoryActions.clear(); chatActivity.clear();
      cronUi.dispose(); reviewUi.dispose(); skillsUi.dispose();
      clearInterval(cronActionTimer); unsubscribe();
      const activeReview = reviewUi.activeJob();
      const cleanup = Promise.allSettled([...inboundJobs.values(), ...(usageJob ? [usageJob] : []), ...(activeReview ? [activeReview] : []),
        ...[...renderers.values()].map(({ renderer }) => renderer.dispose()), ...deliveries, ...outputJobs.values(), ...finalJobs.values()]);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([cleanup, new Promise<void>(resolve => { timer = setTimeout(resolve, timeoutMs); timer.unref(); })]);
      } finally { clearTimeout(timer); renderers.clear(); }
    },
  };
}
