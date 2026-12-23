import type { Bot, Context, InlineKeyboard } from "grammy";
import type { loadLongTermMemory } from "../bridge/memory/memory.js";
import type { CronScheduler } from "../bridge/cron/scheduler.js";
import type { ReviewService, RunPrompt } from "../bridge/review/review.js";
import type { SkillProposalService } from "../bridge/skills/store.js";
import type { knowledgeCapture } from "../bridge/knowledge/capture.js";
import type { auditBotSkills } from "../bridge/skills/audit.js";
import type { readSkillUsage } from "../bridge/skills/usage.js";
import type { listBotSkills, readBotSkill } from "../bridge/skills/skills.js";
import type { QuotaQuery } from "../backend/registry.js";
import type { Config } from "../config.js";
import type { SessionManager } from "../bridge/session/manager.js";
import type { OutboundFileRequest } from "../bridge/outbound-files.js";
import type { AbortSignalLike, sendFormatted as formatted } from "./formatter.js";
import type { MessageKey } from "../i18n.js";

export interface BotServices {
  fetch?: typeof globalThis.fetch;
  queryUsage?: QuotaQuery;
  loadLongTermMemory?: typeof loadLongTermMemory;
  knowledgeCapture?: typeof knowledgeCapture;
  cron?: CronScheduler;
  review?: ReviewService;
  runReviewPrompt?: RunPrompt;
  skillProposals?: Pick<SkillProposalService, "list" | "show" | "approve" | "reject"> & Partial<Pick<SkillProposalService, "history" | "showHistory" | "rollback">>;
  auditBotSkills?: typeof auditBotSkills;
  readSkillUsage?: typeof readSkillUsage;
  listBotSkills?: typeof listBotSkills;
  readBotSkill?: typeof readBotSkill;
}

export const MENU_TTL = 10 * 60 * 1000;
export const MEMORY_TTL = 30 * 60 * 1000;
export const MAX_OUTPUT_QUEUE_PER_CHAT = 64;
export const MAX_PENDING_DELIVERIES = 512;

export class DeletedTopicError extends Error {}

export interface SkillFlight {
  chatKey: string;
  invalidated: boolean;
  signal?: AbortSignal;
}

export type TelegramBotConfig = Pick<Config, "token" | "allowedIds"> & Partial<Pick<Config,
  "cwdBookmarks" | "knowledgeRoot" | "knowledgeInbox" | "agyBinary" | "claudeBinary" | "claudeModel" | "claudeEffort" | "codexBinary" | "codexModel" | "codexEffort" | "piBinary" | "piModel" | "piThinking" | "locale" |
  "claudeApprovalMode" | "codexApprovalMode" | "piApprovalMode" | "messageBatchMs" | "albumDebounceMs" | "historyArchiveEnabled" | "replyFooterEnabled">>;

export interface TelegramUiHost {
  readonly bot: Bot;
  readonly config: TelegramBotConfig;
  readonly manager: SessionManager;
  readonly shutdownSignal: AbortSignal;
  ensureUiPrune?: () => void;
  isTopicDeleted: (chatKey: string) => boolean;
  markTopicDeleted: (chatKey: string) => void;
  pendingDeliveries: () => number;
  getFinalJob: (chatKey: string) => Promise<void> | undefined;
  key: (ctx: Context) => string;
  tr: (chatKey: string, name: MessageKey, values?: Record<string, string | number>) => string;
  ct: (ctx: Context, name: MessageKey, values?: Record<string, string | number>) => string;
  argument: (ctx: Context) => string;
  safe: (handler: (ctx: Context) => Promise<unknown>) => (ctx: Context) => Promise<void>;
  reply: (ctx: Context, text: string, keyboard?: InlineKeyboard) => Promise<number>;
  send: (chatKey: string, text: string, keyboard?: InlineKeyboard, extraSignal?: AbortSignal, beforeSend?: () => void) => Promise<{ message_id: number }>;
  sendText: (chatKey: string, text: string, options?: { parse_mode?: "HTML"; reply_markup?: InlineKeyboard }, extraSignal?: AbortSignal) => Promise<{ message_id: number }>;
  deleteMessage: (chatKey: string, messageId: number, extraSignal?: AbortSignal) => Promise<boolean>;
  editText: (chatKey: string, messageId: number, text: string, options?: { parse_mode?: "HTML"; reply_markup?: InlineKeyboard | { inline_keyboard: never[] } }, extraSignal?: AbortSignal) => Promise<unknown>;
  sendPlainChunks: (chatKey: string, text: string, keyboard?: InlineKeyboard, signal?: AbortSignal, beforeSend?: () => void) => Promise<number>;
  sendFormatted: typeof formatted;
  sendFiles: (chatKey: string, requests: OutboundFileRequest[], truncated: number, baseCwd?: string, strictTopic?: boolean, extraSignal?: AbortSignal, beforeSend?: () => void) => Promise<void>;
  ordered: <T>(chatKey: string, action: () => Promise<T>, options?: { signal?: AbortSignal; priority?: "best-effort" | "normal" }) => Promise<T>;
  deliver: (action: () => Promise<unknown>, priority?: "best-effort" | "normal") => boolean;
  withShutdownSignal: <T>(input: AbortSignalLike | undefined, action: (signal: AbortSignal) => Promise<T>) => Promise<T>;
  assertTopicOpen: (chatKey: string) => void;
  deliveryError: (error: unknown) => void;
  removeProviderButtons: (chatKey: string, messageId: number) => Promise<void>;
  hasPendingInbound: (chatKey: string) => boolean;
  flushInbound: (chatKey: string) => Promise<void>;
}
