import { InputFile, InputMediaBuilder, type Api } from "grammy";
import type { OutboundFile } from "../bridge/outbound-files.js";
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
