import type { Context } from "grammy";
import type { CronScheduler } from "../bridge/cron/scheduler.js";
import type { InboundBatch } from "../bridge/session/manager.js";
import { logTelegramError } from "../logger.js";
import { downloadAttachment, IMAGE_MIME_TYPES, MAX_ATTACHMENT_BYTES, MAX_INLINE_IMAGE_BYTES, type AttachmentSource } from "./attachments.js";
import { InboundBatcher, type InboundEntry } from "./inbound-batcher.js";
import { applyMessageContext, extractMessageContext } from "./context.js";
import { cronReferenceBlock, MAX_CRON_REPLY_CONTEXT_BYTES } from "./cron-ui.js";
import type { Delivery } from "./delivery.js";
import type { OutputQueue } from "./output-queue.js";
import type { AckResult, InitialAckHandle } from "./progress-renderer.js";
import { isThreadNotFoundError, logTopicDeliveryError } from "./topics.js";
import { DeletedTopicError, MAX_PENDING_DELIVERIES, type BotServices, type TelegramUiHost } from "./ui-host.js";

interface InboundDeps extends Pick<TelegramUiHost, "bot" | "config" | "manager"> {
  output: OutputQueue;
  delivery: Delivery;
  fetch?: BotServices["fetch"];
  hasRenderer(chatKey: string): boolean;
  getScheduler(): CronScheduler | undefined;
}

export function createInbound({ bot, config, manager, output, delivery, fetch, hasRenderer, getScheduler }: InboundDeps) {
  const { shutdownSignal, isTopicDeleted, assertTopicOpen, ordered, deliver, deliveryError } = output;
  const { key, tr, errorText, typing, send, sendText, telegramRetry, editText, deleteMessage } = delivery;
  interface Flight { chatKey: string; invalidated: boolean; ack?: PendingAck }
  const inboundFlights = new Set<Flight>();
  interface InboundItem extends InboundEntry { text: string; source?: AttachmentSource }
  const downloadable = (source: AttachmentSource) => (source.size ?? 0) <= MAX_ATTACHMENT_BYTES;
  const eligible = ({ text, source }: InboundItem) => !!text || !!source && downloadable(source);
  const inboundJobs = new Map<string, Promise<void>>();
  let stopping = false;
  const terminal = (error: unknown) => shutdownSignal.aborted || error instanceof DeletedTopicError ||
    isThreadNotFoundError(error) || (error instanceof Error && error.name === "AbortError");
  const inboundError = (chatKey: string, error: unknown) => errorText(error, manager.locale(chatKey));
  const inboundOrdered = (chatKey: string, action: () => Promise<void>): Promise<void> => {
    // Even cancelled jobs enter submitInbound so its finally can release the bound ack.
    const job = (inboundJobs.get(chatKey) ?? Promise.resolve()).then(action, action).catch(async error => {
      if (isTopicDeleted(chatKey)) return;
      if (terminal(error)) { deliveryError(error); return; }
      logTelegramError(error);
      try { await ordered(chatKey, () => send(chatKey, inboundError(chatKey, error))); }
      catch (error) { logTopicDeliveryError(error); }
    });
    inboundJobs.set(chatKey, job);
    void job.finally(() => { if (inboundJobs.get(chatKey) === job) inboundJobs.delete(chatKey); }).catch(deliveryError);
    return job;
  };
  interface PendingAck extends InitialAckHandle {
    chatKey: string;
    startedSend: boolean;
  }
  const pendingAcks = new Map<string, PendingAck>();
  // A previous final delivery can suppress an early ack without making this batch ambiguous.
  const submitting = new Map<string, { initialAck?: InitialAckHandle; reactionMessageId?: number }>();
  const claimInbound = (chatKey: string) => {
    const input = submitting.get(chatKey);
    if (input?.initialAck) pendingAcks.delete(chatKey);
    submitting.delete(chatKey);
    return input;
  };
  const clearPendingAck = (chatKey: string) => {
    const ack = pendingAcks.get(chatKey);
    pendingAcks.delete(chatKey);
    ack?.abort();
  };
  const startAck = (chatKey: string, flight: Flight): PendingAck | undefined => {
    if (pendingAcks.has(chatKey) || !manager.isChatIdleForTurn(chatKey)) return;
    if (hasRenderer(chatKey)) return;
    const controller = new AbortController(), { signal } = controller;
    const initialText = tr(chatKey, "processing");
    const ack: PendingAck = {
      chatKey, startedAt: Date.now(), initialText, startedSend: false,
      abort: () => controller.abort(),
      ready: ordered<AckResult>(chatKey, async () => {
        ack.startedSend = true;
        const before = output.activity(chatKey);
        const message = await sendText(chatKey, initialText, {}, signal);
        return { status: "ok", messageId: message.message_id, anchorSeq: before + 1 };
      }, { signal }).catch((error): AckResult => {
        if (!terminal(error)) return { status: "failed" };
        // Keep a terminal handle claimable if registration is already in progress.
        if (pendingAcks.get(chatKey) === ack) flight.invalidated = true;
        return { status: "terminal", error };
      }),
    };
    pendingAcks.set(chatKey, ack);
    void ack.ready.then(result => {
      if (result.status === "ok" && pendingAcks.get(chatKey) === ack && !flight.invalidated && !stopping && !isTopicDeleted(chatKey)) {
        void typing(chatKey, signal);
      }
    });
    return ack;
  };
  const releasePendingAck = async (ack: PendingAck, errorText?: string) => {
    const { chatKey } = ack;
    if (pendingAcks.get(chatKey) !== ack) return;
    pendingAcks.delete(chatKey);
    // Don't abandon an in-flight HTTP send: its eventual ID is needed for cleanup.
    if (!ack.startedSend && !errorText) { ack.abort(); return; }
    const result = await ack.ready;
    if (result.status === "terminal") { deliveryError(result.error); return; }
    if (shutdownSignal.aborted || isTopicDeleted(chatKey) || (result.status === "failed" && !errorText)) return;
    await ordered(chatKey, async () => {
      if (result.status === "ok") {
        if (!errorText) {
          if (!await telegramRetry(() => deleteMessage(chatKey, result.messageId)))
            await telegramRetry(() => editText(chatKey, result.messageId, tr(chatKey, "cancelled")));
          return;
        }
        try { return await telegramRetry(() => editText(chatKey, result.messageId, errorText)); }
        catch (error) { if (terminal(error)) throw error; }
      }
      if (errorText) await send(chatKey, errorText);
    }).catch(deliveryError);
  };
  const submitInbound = async (chatKey: string, items: InboundItem[], flight: Flight, ack?: PendingAck) => {
    const cancelled = () => flight.invalidated || stopping || shutdownSignal.aborted || isTopicDeleted(chatKey);
    try {
      if (cancelled()) return;
      // A chat busy at arrival may now be idle. Never borrow another batch's ack.
      if (!ack && items.some(eligible)) ack = startAck(chatKey, flight);
      const batch: InboundBatch = { images: [], documents: [], text: items.map(item => item.text).filter(Boolean).join("\n\n") };
      let inlineImageBytes = 0;
      for (const item of items) {
        if (cancelled()) return;
        const source = item.source;
        if (!source) continue;
        let data: Buffer;
        try {
          data = await downloadAttachment(config.token, source, {
            // grammy exposes legacy AbortSignal typings; Node implements the same listener contract.
            getFile: fileId => bot.api.getFile(fileId, shutdownSignal as unknown as Parameters<typeof bot.api.getFile>[1]),
            fetch, signal: shutdownSignal,
          });
        } catch (error) {
          if (cancelled()) return;
          if (ack && items.length === 1 && !batch.text) throw error;
          // A notice must queue behind the ack anyway. Check its result outside the lock.
          if ((ack && (await ack.ready).status === "terminal") || cancelled()) return;
          logTelegramError(error);
          try { await ordered(chatKey, () => send(chatKey, inboundError(chatKey, error))); }
          catch (error) {
            if (terminal(error)) throw error;
            logTelegramError(error);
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
      if (cancelled() || (!batch.images.length && !batch.documents.length && !batch.text)) return;
      // No await between the second admission check and synchronous control-queue registration.
      if (manager.isChatIdleForTurn(chatKey)) {
        const item = items.length === 1 ? items[0] : undefined;
        submitting.set(chatKey, { initialAck: ack, reactionMessageId: item && !item.mediaGroupId ? item.messageId : undefined });
      } else if (ack) void releasePendingAck(ack);
      try { await manager.submitBatch(chatKey, batch); }
      finally { submitting.delete(chatKey); }
    } catch (error) {
      if (cancelled()) return;
      if (!ack) throw error;
      if (pendingAcks.get(chatKey) !== ack) {
        // A busy submission can fail after we've handed its ack to background cleanup.
        if (ack.startedSend && (await ack.ready).status === "terminal") return;
        throw error;
      }
      if (terminal(error)) {
        if (error instanceof DeletedTopicError || isThreadNotFoundError(error)) clearPendingAck(chatKey);
        deliveryError(error); return;
      }
      logTelegramError(error);
      await releasePendingAck(ack, inboundError(chatKey, error));
    } finally {
      if (ack) void releasePendingAck(ack);
    }
  };
  const batcher = new InboundBatcher<InboundItem, Flight>({
    messageBatchMs: config.messageBatchMs ?? 0, albumDebounceMs: config.albumDebounceMs ?? 800,
    onCollect: (chatKey, item, flight = { chatKey, invalidated: false }) => {
      if (!flight.ack && eligible(item) && !inboundJobs.has(chatKey)) {
        flight.ack = startAck(chatKey, flight);
        // Overlap resume with collection or download. Immediate text goes straight to submission.
        const canOverlap = item.source ? downloadable(item.source) : !!(config.messageBatchMs || item.mediaGroupId);
        if (canOverlap && inboundFlights.size < MAX_PENDING_DELIVERIES) manager.warmupSession(chatKey);
      }
      return flight;
    },
    onFlush: (chatKey, items, flight = { chatKey, invalidated: false }) => {
      const { ack } = flight;
      // Bound queued downloads as well as active ones now that polling never waits for them.
      if (inboundFlights.size >= MAX_PENDING_DELIVERIES) {
        const message = tr(chatKey, "inboundQueueFull");
        if (ack) return releasePendingAck(ack, message);
        deliver(() => ordered(chatKey, () => send(chatKey, message)));
        return;
      }
      inboundFlights.add(flight);
      return inboundOrdered(chatKey, () => submitInbound(chatKey, items, flight, ack))
        .finally(() => { inboundFlights.delete(flight); });
    },
    onDrop: (_, flight) => {
      if (flight?.ack) void releasePendingAck(flight.ack).catch(deliveryError);
    },
    onTyping: (chatKey, flight) => { if (!flight?.ack) void typing(chatKey); },
    onError: logTelegramError,
  });
  const flushInbound = async (chatKey: string) => {
    await batcher.flush(chatKey);
    await inboundJobs.get(chatKey);
    assertTopicOpen(chatKey);
  };

  const enqueue = (ctx: Context, source?: AttachmentSource, stickerEmoji?: string) => {
    if (stopping || isTopicDeleted(key(ctx))) return;
    const chatKey = key(ctx), message = ctx.message!;
    manager.userInput(chatKey);
    const original = extractMessageContext(message, { locale: manager.locale(chatKey), botId: bot.isInited() ? bot.botInfo.id : undefined });
    const broadcast = message.reply_to_message && getScheduler()?.lookupReply(chatKey, message.reply_to_message.message_id);
    const reference = broadcast ? cronReferenceBlock("Scheduled Broadcast Reply", {
      jobId: broadcast.jobId, jobName: broadcast.jobName,
      deliveredAt: broadcast.deliveredAt, summary: broadcast.summary,
    }, MAX_CRON_REPLY_CONTEXT_BYTES) : undefined;
    const text = applyMessageContext(stickerEmoji ?? message.text ?? message.caption ?? "", [original, reference].filter(Boolean).join("\n\n") || undefined);
    // enqueue registers any immediate flush synchronously. Commands await its FIFO
    // barrier via flushInbound; the Telegram update loop must not wait for downloads.
    void batcher.enqueue(chatKey, { messageId: message.message_id, mediaGroupId: message.media_group_id,
      textLength: text.length, text, source })?.catch(deliveryError);
  };

  const standardEmoji = /^\p{RGI_Emoji}$/v;
  const enqueueSticker = async (ctx: Context) => {
    const emoji = ctx.message?.sticker?.emoji;
    // Accept one standard emoji, including text-default forms such as a bare heart.
    if (typeof emoji === "string" && emoji.length <= 16 && (standardEmoji.test(emoji) || standardEmoji.test(emoji + "\uFE0F"))) {
      enqueue(ctx, undefined, emoji);
    } else await delivery.reply(ctx, delivery.ct(ctx, "unsupportedMessage"));
  };

  const enqueueAttachment = async (ctx: Context) => {
    const photos = ctx.message!.photo;
    if (photos) {
      const photo = photos.reduce((best, candidate) => candidate.width * candidate.height > best.width * best.height ? candidate : best);
      enqueue(ctx, { fileId: photo.file_id, size: photo.file_size, image: true, mimeType: "image/jpeg" });
      return;
    }
    const doc = ctx.message!.document!, mimeType = doc.mime_type?.toLowerCase() ?? "application/octet-stream";
    enqueue(ctx, { fileId: doc.file_id, size: doc.file_size, name: doc.file_name, mimeType, image: IMAGE_MIME_TYPES.has(mimeType) });
  };

  return {
    enqueue, enqueueAttachment, enqueueSticker, flushInbound, claimInbound,
    hasPendingInbound: (chatKey: string) => batcher.hasPending(chatKey) || inboundJobs.has(chatKey),
    drop: (chatKey: string) => batcher.drop(chatKey),
    clearChat: (chatKey: string) => {
      batcher.clearChat(chatKey); submitting.delete(chatKey); clearPendingAck(chatKey);
      for (const flight of inboundFlights) if (flight.chatKey === chatKey) flight.invalidated = true;
    },
    stop: () => {
      stopping = true; batcher.dispose(); submitting.clear(); output.abort();
      for (const chatKey of pendingAcks.keys()) clearPendingAck(chatKey);
    },
    pendingJobs: () => inboundJobs.values(),
  };
}
