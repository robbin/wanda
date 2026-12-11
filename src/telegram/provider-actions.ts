import { randomBytes } from "node:crypto";
import type { FrontendProvider } from "../bridge/state-store.js";
import { redactSecrets } from "../logger.js";

export type ProviderActionKind = "api" | "retry" | "sub" | "keep";
export interface ProviderAction {
  kind: ProviderActionKind;
  chatKey: string;
  messageId: number;
  provider: FrontendProvider;
  epoch: number;
  revision?: number;
  expires: number;
}
export const PROVIDER_ACTION_TTL = 15 * 60 * 1000;
export const MAX_PROVIDER_ACTIONS = 64;

/** Message-bound one-shot decisions. Consume all siblings before any asynchronous work. */
export class ProviderActions {
  private readonly actions = new Map<string, ProviderAction>();
  constructor(private readonly now = Date.now) {}
  add(action: Omit<ProviderAction, "expires">): string {
    this.prune();
    while (this.actions.size >= MAX_PROVIDER_ACTIONS) {
      const first = this.actions.values().next().value!;
      this.clear(first.chatKey, first.messageId);
    }
    let token: string;
    do { token = randomBytes(8).toString("hex"); } while (this.actions.has(token));
    this.actions.set(token, { ...action, expires: this.now() + PROVIDER_ACTION_TTL });
    return `pv:${action.kind}:${token}`;
  }
  consume(data: string, chatKey: string, messageId: number | undefined): ProviderAction | undefined {
    this.prune();
    const match = /^pv:(api|retry|sub|keep):([a-f0-9]{16})$/.exec(data);
    const action = match ? this.actions.get(match[2]!) : undefined;
    if (!action || action.kind !== match![1] || action.chatKey !== chatKey || action.messageId !== messageId) return;
    this.clear(chatKey, messageId);
    return action;
  }
  clear(chatKey?: string, messageId?: number): ProviderAction[] {
    const removed: ProviderAction[] = [];
    for (const [token, action] of this.actions) {
      if (chatKey !== undefined && action.chatKey !== chatKey || messageId !== undefined && action.messageId !== messageId) continue;
      this.actions.delete(token); removed.push(action);
    }
    return removed;
  }
  prune(): void {
    for (const [token, action] of this.actions) if (action.expires <= this.now()) this.actions.delete(token);
  }
}

export function parseProviderArgument(value: string): FrontendProvider | undefined {
  if (/^(api|gemini|gemini_api)$/i.test(value)) return "gemini_api";
  if (/^(sub|subscription|default)$/i.test(value)) return "subscription";
  return undefined;
}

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
