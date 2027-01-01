import type { Bot, Context, InlineKeyboard } from "grammy";
import { DEFAULT_REACTION_EMOJIS } from "../bridge/agent-output.js";
import type { SessionManager } from "../bridge/session/manager.js";
import { backendMessageKeys, t, resolveLocale, UiError, UiErrorCode, formatUiError, type Locale, type MessageKey } from "../i18n.js";
import { log, logTelegramError, redactSecrets } from "../logger.js";
import { AttachmentError } from "./attachments.js";
import { abortable, checkAbort, telegramError, telegramRetry as retry, sendFormatted as formatted, splitText, splitPlainText } from "./formatter.js";
import type { OutputQueue } from "./output-queue.js";
import { redactTelegramText } from "./provider-actions.js";
import { chatKeyFromContext, isThreadNotFoundError, logTopicDeliveryError, parseChatKey, threadOption } from "./topics.js";
import { DeletedTopicError, MAX_PENDING_DELIVERIES, type TelegramBotConfig } from "./ui-host.js";

// Keep the backend's exact error contract; never display arbitrary error text.
export function isSessionUnavailable(error: unknown): boolean {
  return error instanceof Error && error.message === "pi_session_not_found";
}

export function createDelivery(bot: Bot, config: TelegramBotConfig, manager: SessionManager, output: OutputQueue) {
  const { deliveryError, withShutdownSignal, shutdownSignal, isTopicDeleted, assertTopicOpen, bumpActivity } = output;
  const telegramRetry: typeof retry = (action, delay, signal) => withShutdownSignal(signal, combined => retry(action, delay, combined));
  const sendFormatted: typeof formatted = (text, action, delay, signal) => withShutdownSignal(signal, combined => formatted(text, action, delay, combined));
  // Cover Context helpers and administrative APIs too, including grammY's polyfill polling signals.
  bot.api.config.use((prev, method, payload, signal) => withShutdownSignal(signal, combined => {
    checkAbort(combined);
    return abortable(prev(method, redactTelegramText(payload), combined as unknown as typeof signal), combined);
  }));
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
    const message = await abortable(bot.api.sendMessage(chatId, text, { ...threadOption(threadId), ...options },
      signal as unknown as Parameters<typeof bot.api.sendMessage>[3]), signal);
    bumpActivity(chatKey);
    return message;
  });
  const deleteMessage = (chatKey: string, messageId: number, extraSignal?: AbortSignal) => withShutdownSignal(extraSignal, async signal => {
    checkAbort(signal); assertTopicOpen(chatKey);
    try {
      return await abortable(bot.api.deleteMessage(parseChatKey(chatKey).chatId, messageId,
        signal as unknown as Parameters<typeof bot.api.deleteMessage>[2]), signal);
    } catch (error) {
      const code = telegramError(error).error_code;
      // Only unclaimed ack cleanup retries 429s. Renderer deletes stay best-effort.
      if (signal.aborted || error instanceof DeletedTopicError || isThreadNotFoundError(error) || code === 429) throw error;
      if (code !== 400) logTelegramError(error);
      return false;
    }
  });
  const setMessageReaction = async (chatKey: string, messageId: number, emoji: string, extraSignal: AbortSignal): Promise<boolean> => {
    const allowed = DEFAULT_REACTION_EMOJIS.find(value => value === (emoji === "❤️" ? "❤" : emoji));
    if (!allowed || !Number.isSafeInteger(messageId) || messageId <= 0 || isTopicDeleted(chatKey) || shutdownSignal.aborted || extraSignal.aborted) return false;
    // One bounded attempt: a 429 or unsupported reaction must never hold up the text fallback.
    const signal = AbortSignal.any([shutdownSignal, extraSignal, AbortSignal.timeout(2000)]);
    try {
      return await abortable(bot.api.setMessageReaction(parseChatKey(chatKey).chatId, messageId, [{ type: "emoji", emoji: allowed }],
        {}, signal as unknown as Parameters<typeof bot.api.setMessageReaction>[4]), signal);
    } catch { return false; }
  };
  const typingInFlight = new Set<string>();
  const lastTypingAt = new Map<string, number>();
  const typing = (chatKey: string, extraSignal?: AbortSignal, options?: { bypassThrottle?: boolean }): Promise<void> => {
    const now = Date.now(), last = lastTypingAt.get(chatKey);
    if (typingInFlight.has(chatKey) || (!options?.bypassThrottle && last !== undefined && now - last < 4000))
      return Promise.resolve();
    // Use global best-effort admission, never the per-chat output lock. Return the
    // original promise too: a renderer must still see terminal topic errors.
    let request: Promise<void> | undefined;
    output.deliver(() => {
      typingInFlight.add(chatKey);
      request = withShutdownSignal(extraSignal, async signal => {
        checkAbort(signal); assertTopicOpen(chatKey);
        if (!options?.bypassThrottle) {
          lastTypingAt.delete(chatKey);
          for (const [key, at] of lastTypingAt) {
            if (now - at < 4000 && lastTypingAt.size < MAX_PENDING_DELIVERIES) break;
            lastTypingAt.delete(key);
          }
          lastTypingAt.set(chatKey, now);
        }
        const { chatId, threadId } = parseChatKey(chatKey);
        await abortable(bot.api.sendChatAction(chatId, "typing", threadOption(threadId),
          signal as unknown as Parameters<typeof bot.api.sendChatAction>[3]), signal);
      }).finally(() => typingInFlight.delete(chatKey));
      return request;
    }, "best-effort");
    return request ?? Promise.resolve();
  };
  const editText = (chatKey: string, messageId: number, text: string,
    options?: Parameters<typeof bot.api.editMessageText>[3], extraSignal?: AbortSignal) => withShutdownSignal(extraSignal, signal => {
    checkAbort(signal); assertTopicOpen(chatKey);
    return abortable(bot.api.editMessageText(parseChatKey(chatKey).chatId, messageId, text, options,
      signal as unknown as Parameters<typeof bot.api.editMessageText>[4]), signal);
  });
  const send = (chatKey: string, text: string, keyboard?: InlineKeyboard, extraSignal?: AbortSignal, beforeSend?: () => void) => withShutdownSignal(extraSignal, signal =>
    telegramRetry(() => {
      beforeSend?.();
      return sendText(chatKey, text, { reply_markup: keyboard }, signal);
    }, undefined, signal));
  const sendChunks = async (chatKey: string, text: string, keyboard?: InlineKeyboard, split = splitText, signal?: AbortSignal, beforeSend?: () => void) => {
    let id = 0;
    const chunks = split(redactSecrets(text));
    for (let index = 0; index < chunks.length; index++)
      id = (await send(chatKey, chunks[index]!, index === chunks.length - 1 ? keyboard : undefined, signal, beforeSend)).message_id;
    return id;
  };
  const sendPlainChunks = (chatKey: string, text: string, keyboard?: InlineKeyboard, signal?: AbortSignal, beforeSend?: () => void) => sendChunks(chatKey, text, keyboard, splitPlainText, signal, beforeSend);
  const reply = (ctx: Context, text: string, keyboard?: InlineKeyboard) => sendChunks(key(ctx), text, keyboard);
  const errorText = (error: unknown, locale: Locale) => {
    if (isSessionUnavailable(error)) return t(locale, UiErrorCode.SessionUnavailable);
    return error instanceof UiError || error instanceof AttachmentError
      ? formatUiError(error.code, locale, manager.backendKind()) : t(locale, backendMessageKeys(manager.backendKind()).genericError);
  };
  const noticeKey = (code: MessageKey): MessageKey => code === "authNotice" || code === "resetNotice"
    ? backendMessageKeys(manager.backendKind())[code] : code;
  const safe = (handler: (ctx: Context) => Promise<unknown>) => async (ctx: Context) => {
    try { await handler(ctx); }
    catch (error) {
      if (shutdownSignal.aborted || isTopicDeleted(key(ctx))) return;
      if (isThreadNotFoundError(error)) { log("topic_not_found"); return; }
      logTelegramError(error);
      const locale = resolveLocale(ctx.from?.language_code, config.locale ?? "auto", manager.locale(key(ctx)));
      try { await reply(ctx, errorText(error, locale)); } catch (error) { logTopicDeliveryError(error); }
    }
  };
  const removeProviderButtons = async (chatKey: string, messageId: number) => {
    try { await bot.api.editMessageReplyMarkup(parseChatKey(chatKey).chatId, messageId, { reply_markup: { inline_keyboard: [] } }); }
    catch (error) { deliveryError(error); }
  };

  return {
    key, tr, ct, argument, safe, reply, send, sendText, editText, deleteMessage, setMessageReaction, sendPlainChunks, sendFormatted,
    removeProviderButtons, typing, telegramRetry, noticeKey, errorText,
  };
}

export type Delivery = ReturnType<typeof createDelivery>;
