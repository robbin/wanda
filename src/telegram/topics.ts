import type { Context } from "grammy";
import { encodeChatKey, parentChatKey, parseChatKey, validThreadId } from "../bridge/chat-key.js";
import { telegramError } from "./formatter.js";

export { encodeChatKey, parseChatKey, parentChatKey };
export function threadOption(threadId?: number): { message_thread_id: number } | Record<string, never> {
  return validThreadId(threadId) ? { message_thread_id: threadId } : {};
}
export function extractThreadId(ctx: Context): number | undefined {
  if (ctx.chat?.type !== "private") return;
  const msg = ctx.message ?? ctx.callbackQuery?.message;
  if (msg && "message_thread_id" in msg && validThreadId(msg.message_thread_id)) return msg.message_thread_id;
  return undefined;
}
export function chatKeyFromContext(ctx: Context): string {
  return encodeChatKey(ctx.chat!.id, extractThreadId(ctx));
}
const topicServiceFields = ["forum_topic_created", "forum_topic_edited", "forum_topic_closed", "forum_topic_reopened",
  "general_forum_topic_hidden", "general_forum_topic_unhidden"] as const;
// Keep user content ahead of service markers, including newer media in @grammyjs/types.
const userContentFields = ["text", "photo", "document", "caption", "voice", "audio", "video", "video_note",
  "sticker", "animation", "location", "venue", "contact", "poll", "dice", "story", "paid_media", "game",
  "rich_message", "live_photo", "widget", "checklist"] as const;
// ServiceMessage variants in @grammyjs/types; metadata (chat/from/thread ID) is not a service marker.
const serviceFields = ["message_auto_delete_timer_changed", "pinned_message", "chat_background_set", "write_access_allowed",
  "connected_website", "boost_added", "gift", "gift_upgrade_sent", "unique_gift", "paid_message_price_changed",
  "paid_messages_waived", "direct_message_price_changed", "managed_bot_created", "users_shared", "chat_shared",
  "passport_data", "web_app_data", "invoice", "successful_payment", "refunded_payment", "proximity_alert_triggered",
  "video_chat_scheduled", "video_chat_started", "video_chat_ended", "video_chat_participants_invited",
  "giveaway_created", "giveaway", "giveaway_winners", "giveaway_completed", "new_chat_members", "left_chat_member",
  "new_chat_title", "new_chat_photo", "delete_chat_photo", "group_chat_created", "supergroup_chat_created",
  "channel_chat_created", "migrate_to_chat_id", "migrate_from_chat_id", "chat_owner_left", "chat_owner_changed",
  "poll_option_added", "poll_option_deleted", "suggested_post_paid", "suggested_post_refunded", "ton_wallet_transfer",
  "checklist_tasks_done", "checklist_tasks_added", "community_chat_added", "community_chat_removed", "community_chat_joined", "suggested_post_info", "suggested_post_approved",
  "suggested_post_approval_failed", "suggested_post_declined"] as const;
export function isTopicServiceMessage(message: Context["message"]): boolean {
  return !!message && topicServiceFields.some(field => message[field] !== undefined);
}
export function isServiceMessage(message: Context["message"]): boolean {
  if (!message || userContentFields.some(field => message[field] !== undefined)) return false;
  return isTopicServiceMessage(message) || serviceFields.some(field => message[field] !== undefined);
}
export function isThreadNotFoundError(error: unknown): boolean {
  const e = telegramError(error);
  return e.error_code === 400 && /message thread not found|topic_deleted|thread not found/i.test(e.description ?? "");
}
export function sanitizeTopicName(raw: string): string | undefined {
  const name = raw.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").trim();
  const length = [...name].length;
  return length >= 1 && length <= 128 ? name : undefined;
}
