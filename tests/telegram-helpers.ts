import type { TestContext } from "node:test";
import type { Bot } from "grammy";
import type { Update } from "grammy/types";
import { createTelegramBot, type BotServices } from "../src/telegram/bot.js";
import type { TelegramFile } from "../src/telegram/attachments.js";
import type { SessionUpdate } from "../src/backend/types.js";
import { setup, until } from "./helpers.js";

import type { CwdBookmark } from "../src/config.js";
import type { LocalePreference } from "../src/i18n.js";

import type { AsyncOutputOptions } from "../src/bridge/session/async-output.js";
import type { RecoveryOptions } from "../src/backend/agy/recovery.js";

export const TEST_TOKEN = "42:offline-test-only";
const botInfo: Bot["botInfo"] = { id: 42, is_bot: true, first_name: "fixture", username: "fixture_bot", can_join_groups: false,
  can_read_all_group_messages: false, supports_inline_queries: false, can_connect_to_business: false, has_main_web_app: false,
  has_topics_enabled: false, allows_users_to_create_topics: false, supports_guest_queries: false,
  needs_inline_query_location: false, has_topic_sidebar: false, can_manage_bots: false, supports_join_request_queries: false };
export interface TelegramCall { resultId?: number; method: string; payload: Record<string, unknown> }
export const sends = (h: { calls: TelegramCall[] }) => h.calls.filter(c => c.method === "sendMessage");
/** Resolve a card from its actual Telegram keyboard, not from mutable session state. */
export function cardMessageId(h: { calls: TelegramCall[] }, card?: { token: string }): number | undefined {
  if (!card) return;
  return h.calls.findLast(({ method, payload }) => {
    if (method !== "sendMessage") return false;
    const keyboard = (payload.reply_markup as { inline_keyboard?: { callback_data?: string }[][] })?.inline_keyboard;
    return keyboard?.some(row => row.some(({ callback_data: data }) =>
      data?.startsWith("q:" + card.token + ":") || data?.startsWith("p:" + card.token + ":")));
  })?.resultId;
}

export interface TelegramMockOptions {
  readOnlyTools?: readonly string[];
  cwdBookmarks?: CwdBookmark[];
  hasTopicsEnabled?: boolean;
  allowsUsersToCreateTopics?: boolean;
  // Return undefined to use the default response; throw to inject a failure.
  api?: (method: string, payload: Record<string, unknown>, signal?: AbortSignal) => unknown | Promise<unknown>;
}
export function mockTelegram(t: TestContext, services: BotServices = {}, mode = "phase2", options: TelegramMockOptions & { geminiFallbackApiKey?: string; knowledgeWorkspace?: boolean; knowledgeSkills?: string[]; historyArchiveEnabled?: boolean; contextWarnPercent?: number; sessionInstructions?: boolean; messageBatchMs?: number; albumDebounceMs?: number; locale?: LocalePreference; languageCode?: string; allowedIds?: number[]; asyncOutput?: AsyncOutputOptions } & RecoveryOptions = {}) {
  const h = setup(t, { mode, ...options });
  const ui = createTelegramBot({ cwdBookmarks: options.cwdBookmarks, knowledgeRoot: h.config.knowledgeRoot, historyArchiveEnabled: options.historyArchiveEnabled, token: TEST_TOKEN, allowedIds: new Set(options.allowedIds ?? [1]), agyBinary: "offline-agy", locale: options.locale, messageBatchMs: options.messageBatchMs, albumDebounceMs: options.albumDebounceMs }, h.manager,
    () => ({ version: "1.5.22", pid: h.client.pid, connected: h.client.connected }), {
      fetch: async () => { throw new Error("offline test: fetch not mocked"); },
      queryUsage: async () => { throw new Error("offline test: usage not mocked"); }, ...services,
    });
  const calls: TelegramCall[] = [];
  const files = new Map<string, TelegramFile>();
  let next = 100, updateId = 1;
  let languageCode: string | undefined = options.languageCode ?? "zh";
  const info = { ...botInfo, has_topics_enabled: options.hasTopicsEnabled ?? false,
    allows_users_to_create_topics: options.allowsUsersToCreateTopics ?? false };
  ui.bot.botInfo = info;
  let nextTopic = 1000;
  ui.bot.api.config.use(async (_prev, method, payload, signal) => {
    const record = payload as unknown as Record<string, unknown>;
    // Copy mutable inline keyboards so assertions see what was actually sent.
    const call: TelegramCall = { method, payload: structuredClone(record), ...(method === "sendMessage" ? { resultId: next } : {}) };
    calls.push(call);
    const intercepted = await options.api?.(method, record, signal as AbortSignal | undefined);
    if (method === "sendMessage") call.resultId = intercepted === undefined ? next : (intercepted as { message_id: number }).message_id;
    if (intercepted !== undefined) return { ok: true, result: intercepted } as Awaited<ReturnType<typeof _prev>>;
    let result: unknown = true;
    if (method === "getMe") result = { ...info };
    if (method === "createForumTopic") result = { message_thread_id: nextTopic++, name: record.name, icon_color: 0 };
    if (method === "editForumTopic" || method === "deleteForumTopic") result = true;
    if (method === "sendMessage") result = { message_id: next++, date: 0, chat: { id: Number(record.chat_id), type: "private" },
      ...(record.message_thread_id === undefined ? {} : { message_thread_id: record.message_thread_id, is_topic_message: true }), text: record.text };
    if (method === "sendMediaGroup") result = Array.isArray(record.media)
      ? record.media.map(() => ({
        message_id: next++, date: 0, chat: { id: Number(record.chat_id), type: "private" },
        ...(record.message_thread_id === undefined ? {} : { message_thread_id: record.message_thread_id, is_topic_message: true }),
      }))
      : [];
    if (method === "getFile") {
      result = files.get(String(record.file_id));
      if (!result) throw new Error("https://api.telegram.org/file/bot" + TEST_TOKEN + "/private");
    }
    return { ok: true, result } as Awaited<ReturnType<typeof _prev>>;
  });
  t.after(() => ui.dispose());
  const topic = (threadId?: number) => threadId === undefined ? {} : { message_thread_id: threadId, is_topic_message: true };
  const media = (body: Record<string, unknown>, user = 1, type = "private", threadId?: number) => ui.bot.handleUpdate({
    update_id: updateId++, message: { message_id: updateId, date: 0, chat: { id: user, type },
      from: { id: user, is_bot: false, first_name: "test", language_code: languageCode }, ...body, ...topic(threadId) },
  } as Update);
  const message = (text: string, user = 1, type = "private", threadId?: number) => media({ text,
    entities: text.startsWith("/") ? [{ type: "bot_command", offset: 0, length: text.split(/\s/)[0]!.length }] : [],
  }, user, type, threadId);
  const callback = (data: string, messageId: number, user = 1, callbackId?: string, threadId?: number) => ui.bot.handleUpdate({
    update_id: updateId++, callback_query: { id: callbackId ?? String(updateId), chat_instance: "test",
      from: { id: user, is_bot: false, first_name: "test", language_code: languageCode }, data,
      message: { message_id: messageId, date: 0, chat: { id: user, type: "private" }, text: "menu", ...topic(threadId) } },
  } as Update);
  // Ordinary update handlers return before submission. Tests injecting backend
  // events must explicitly wait for a live turn, not merely a sent placeholder.
  const startHeldTurn = async (input: "silent-hold" | "hold" = "silent-hold", threadId?: number) => {
    const key = threadId === undefined ? "1" : "1:" + threadId;
    await message(input, 1, "private", threadId);
    await until(() => h.manager.snapshot(key).turn);
    return h.manager.snapshot(key).turn!;
  };
  return { ...h, ui, calls, files, startHeldTurn, setLanguage: (value?: string) => { languageCode = value; }, media, message, callback, lastId: () => next - 1 };
}
let requestId = 0;
export async function emitUpdate(h: ReturnType<typeof setup>, update: SessionUpdate, chatKey = "1"): Promise<void> {
  const id = "update-" + (++requestId), sessionId = h.manager.snapshot(chatKey).state.activeSessionId!;
  await h.transports.at(-1)!.send({ jsonrpc: "2.0", id, method: "test/update", params: { sessionId, update } });
  await until(() => h.received.some(frame => frame.id === id));
}
export async function elicit(h: ReturnType<typeof setup>, params: Record<string, unknown> = {}, chatKey = "1"): Promise<string> {
  const id = "request-" + (++requestId), rpcId = "question-injected-" + requestId;
  await h.transports.at(-1)!.send({ jsonrpc: "2.0", id, method: "test/elicitation", params: {
    sessionId: h.manager.snapshot(chatKey).state.activeSessionId ?? "none", rpcId, ...params,
  } });
  await until(() => h.received.some(frame => frame.id === id));
  return rpcId;
}
