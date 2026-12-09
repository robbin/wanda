import { redactSecrets } from "../logger.js";

// Leave Telegram routing and file handles intact. All other strings, including
// inline-button labels/URLs, callback answers and nested media captions, are text.
const TRANSPORT_FIELDS = new Set([
  "chat_id", "from_chat_id", "sender_chat_id", "user_id", "message_id", "message_thread_id",
  "inline_message_id", "callback_query_id", "business_connection_id", "file_id",
  "document", "photo", "audio", "video", "voice", "animation", "sticker", "media", "thumbnail", "cover",
]);
export function redactTelegramText<T>(payload: T): T {
  const visit = (value: unknown, field?: string): unknown => {
    if (typeof value === "string") return field && TRANSPORT_FIELDS.has(field) ? value : redactSecrets(value);
    if (Array.isArray(value)) return value.map(item => visit(item, field));
    // Do not traverse InputFile, Buffer/typed-array file bytes, streams or AbortSignal.
    if (!value || typeof value !== "object" || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return value;
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, visit(child, key)]));
  };
  return visit(payload) as T;
}
