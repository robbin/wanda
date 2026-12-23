import { InputFile, InputMediaBuilder, type Api } from "grammy";
import {
  estimateOutboundMediaGroupItemBytes, MAX_OUTBOUND_MEDIA_GROUP_BYTES, MAX_OUTBOUND_MEDIA_GROUP_ITEMS,
  OUTBOUND_MEDIA_GROUP_BASE_OVERHEAD_BYTES, OutboundFileError, safeOutboundFilename,
  type OutboundFile, type OutboundFileRequest, type OutboundFileErrorCode,
} from "../bridge/outbound-files.js";
import type { MessageKey } from "../i18n.js";
import { log, logTelegramError, redactSecrets } from "../logger.js";
import type { OutputQueue } from "./output-queue.js";
import { DeletedTopicError, type TelegramUiHost } from "./ui-host.js";
import { checkAbort, telegramError, telegramRetry } from "./formatter.js";
import { isThreadNotFoundError, parseChatKey, threadOption } from "./topics.js";

export async function sendOutboundFile(api: Pick<Api, "sendPhoto" | "sendAudio" | "sendDocument">,
  chatKey: string, file: OutboundFile, signal?: AbortSignal): Promise<void> {
  const { chatId, threadId } = parseChatKey(chatKey);
  const options = { ...threadOption(threadId), ...(file.caption ? { caption: file.caption } : {}) };
  const apiSignal = signal as unknown as Parameters<Api["sendDocument"]>[3];
  const input = () => new InputFile(file.data, file.filename);
  if (file.kind !== "document") {
    try {
      await telegramRetry(async () => {
        if (file.kind === "photo") await api.sendPhoto(chatId, input(), options, apiSignal);
        else await api.sendAudio(chatId, input(), options, apiSignal);
      }, undefined, signal);
      return;
    } catch (error) {
      if (isThreadNotFoundError(error) || telegramError(error).error_code !== 400) throw error;
    }
  }
  // Telegram may reject otherwise valid images/audio; retain the original bytes as a document.
  await telegramRetry(() => api.sendDocument(chatId, input(), options, apiSignal), undefined, signal);
}

export async function sendOutboundMediaGroup(
  api: Pick<Api, "sendMediaGroup" | "sendPhoto" | "sendAudio" | "sendDocument">,
  chatKey: string,
  files: OutboundFile[],
  signal?: AbortSignal,
  onFallbackError?: (file: OutboundFile, index: number, error: unknown) => Promise<"stop" | "continue" | void> | "stop" | "continue" | void,
): Promise<"stop" | "continue"> {
  if (!files.length) return "continue";
  checkAbort(signal);
  if (files.length === 1) {
    await sendOutboundFile(api, chatKey, files[0]!, signal);
    return "continue";
  }
  const { chatId, threadId } = parseChatKey(chatKey);
  const options = threadOption(threadId);
  const apiSignal = signal as unknown as Parameters<Api["sendMediaGroup"]>[3];
  const media = () => files.map(file =>
    InputMediaBuilder.photo(new InputFile(file.data, file.filename), file.caption ? { caption: file.caption } : undefined),
  );
  try {
    await telegramRetry(() => api.sendMediaGroup(chatId, media(), options, apiSignal), undefined, signal);
    return "continue";
  } catch (error) {
    checkAbort(signal);
    if (isThreadNotFoundError(error) || telegramError(error).error_code !== 400) throw error;
  }
  // Telegram may reject a media group when any single photo has invalid dimensions/format;
  // fall back to individual delivery so valid photos still arrive as photos and bad ones fall back to documents.
  for (let index = 0; index < files.length; index++) {
    checkAbort(signal);
    const file = files[index]!;
    try {
      await sendOutboundFile(api, chatKey, file, signal);
    } catch (error) {
      if (!onFallbackError) throw error;
      checkAbort(signal);
      if (isThreadNotFoundError(error)) throw error;
      if (await onFallbackError(file, index, error) === "stop") return "stop";
    }
  }
  return "continue";
}

export function createFileSender({ bot, manager, send, tr }: Pick<TelegramUiHost, "bot" | "manager" | "send" | "tr">,
  { withShutdownSignal, isTopicDeleted, assertTopicOpen, bumpActivity }: OutputQueue): TelegramUiHost["sendFiles"] {
  const outboundReasons = {
    invalidPath: "outboundInvalidPath", notFound: "outboundNotFound", notFile: "outboundNotFile",
    notAllowed: "outboundNotAllowed", blocked: "outboundBlocked", empty: "outboundEmpty", tooLarge: "outboundTooLarge",
  } as const satisfies Record<OutboundFileErrorCode, MessageKey>;
  return (chatKey: string, requests: OutboundFileRequest[], truncated: number, baseCwd?: string, strictTopic = false, signal?: AbortSignal, beforeSend?: () => void) => withShutdownSignal(signal, async signal => {
    checkAbort(signal);
    if (isTopicDeleted(chatKey)) return;
    baseCwd ??= manager.outboundBaseCwd(chatKey);
    let failed = false;
    // Check each API attempt, including retries/fallbacks after an in-flight upload.
    const tracked = async <T>(upload: () => Promise<T>) => {
      beforeSend?.(); assertTopicOpen(chatKey);
      const result = await upload();
      bumpActivity(chatKey);
      return result;
    };
    const api = {
      sendMediaGroup: (...args: Parameters<Api["sendMediaGroup"]>) => tracked(() => bot.api.sendMediaGroup(...args)),
      sendPhoto: (...args: Parameters<Api["sendPhoto"]>) => tracked(() => bot.api.sendPhoto(...args)),
      sendAudio: (...args: Parameters<Api["sendAudio"]>) => tracked(() => bot.api.sendAudio(...args)),
      sendDocument: (...args: Parameters<Api["sendDocument"]>) => tracked(() => bot.api.sendDocument(...args)),
    };
    const reportOutboundFailure = async (label: string, error: unknown): Promise<"stop" | "continue"> => {
      checkAbort(signal);
      beforeSend?.();
      if (isTopicDeleted(chatKey) || error instanceof DeletedTopicError) return "stop";
      if (isThreadNotFoundError(error)) { if (strictTopic) throw error; log("topic_not_found"); return "stop"; }
      const blocked = error instanceof OutboundFileError;
      if (blocked) log("outbound_file_blocked");
      else { failed = true; logTelegramError(error); }
      const reason = blocked && Object.hasOwn(outboundReasons, error.code) ? outboundReasons[error.code] : "outboundSendFailed";
      try {
        await send(chatKey, tr(chatKey, "outboundError", {
          label, reason: tr(chatKey, reason),
        }), undefined, signal, beforeSend);
      } catch (noticeError) {
        checkAbort(signal);
        if (isTopicDeleted(chatKey) || noticeError instanceof DeletedTopicError) return "stop";
        if (isThreadNotFoundError(noticeError)) { if (strictTopic) throw noticeError; log("topic_not_found"); return "stop"; }
        failed = true; logTelegramError(noticeError);
      } // Other failed notices must not stop the remaining files.
      return isTopicDeleted(chatKey) ? "stop" : "continue";
    };
    let pendingPhotos: Array<{ request: OutboundFileRequest; file: OutboundFile }> = [];
    let pendingPhotoBytes = 0;
    const flushPhotos = async (): Promise<"stop" | "continue"> => {
      if (!pendingPhotos.length) return "continue";
      const batch = pendingPhotos;
      pendingPhotos = [];
      pendingPhotoBytes = 0;
      checkAbort(signal);
      if (isTopicDeleted(chatKey)) return "stop";
      if (batch.length === 1) {
        const { request, file } = batch[0]!;
        try {
          await sendOutboundFile(api, chatKey, file, signal);
        } catch (error) {
          return reportOutboundFailure(safeOutboundFilename(request.rawPath), error);
        }
        return isTopicDeleted(chatKey) ? "stop" : "continue";
      }
      try {
        const outcome = await sendOutboundMediaGroup(api, chatKey, batch.map(item => item.file), signal, async (_file, index, error) =>
          reportOutboundFailure(safeOutboundFilename(batch[index]!.request.rawPath), error));
        if (outcome === "stop") return "stop";
      } catch (error) {
        const label = batch.map(item => safeOutboundFilename(item.request.rawPath)).join(", ");
        return reportOutboundFailure(label, error);
      }
      return isTopicDeleted(chatKey) ? "stop" : "continue";
    };
    for (const request of requests) {
      checkAbort(signal);
      if (isTopicDeleted(chatKey)) return;
      let file: OutboundFile;
      try {
        file = manager.prepareOutboundFile(chatKey, request.rawPath, request.caption === undefined ? undefined : redactSecrets(request.caption), baseCwd);
      } catch (error) {
        if (await flushPhotos() === "stop") return;
        if (await reportOutboundFailure(safeOutboundFilename(request.rawPath), error) === "stop") return;
        continue;
      }
      if (file.kind === "photo") {
        const itemBytes = estimateOutboundMediaGroupItemBytes(file);
        if (pendingPhotos.length >= MAX_OUTBOUND_MEDIA_GROUP_ITEMS ||
          (pendingPhotos.length > 0 && OUTBOUND_MEDIA_GROUP_BASE_OVERHEAD_BYTES + pendingPhotoBytes + itemBytes > MAX_OUTBOUND_MEDIA_GROUP_BYTES)) {
          if (await flushPhotos() === "stop") return;
        }
        pendingPhotos.push({ request, file });
        pendingPhotoBytes += itemBytes;
        continue;
      }
      if (await flushPhotos() === "stop") return;
      try {
        await sendOutboundFile(api, chatKey, file, signal);
      } catch (error) {
        if (await reportOutboundFailure(safeOutboundFilename(request.rawPath), error) === "stop") return;
      }
    }
    if (await flushPhotos() === "stop") return;
    checkAbort(signal);
    if (truncated > 0 && !isTopicDeleted(chatKey)) await send(chatKey, tr(chatKey, "outboundTruncated", { count: truncated }), undefined, signal, beforeSend);
    if (strictTopic && failed) throw new Error("cron_file_delivery_failed");
  });
}
