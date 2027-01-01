import type {
  AcpConfigOption, BackendErrorKind, ContextUsage, PermissionRequest,
} from "../../backend/types.js";
import type { RetryOffer } from "./failed-inputs.js";
import type { NoticeCode } from "../../notice-code.js";
import type { CardStatus } from "../../i18n.js";
import type { HistoryOrigin } from "../memory/history.js";
import type { SkillSnapshot } from "../skills/skills.js";
import type { ChatState, FrontendProvider } from "../state-store.js";
import type { PendingQuestion } from "./questions.js";
import type { ToolLoopGuard } from "./tool-loop-guard.js";
import type { ActiveTurn, TurnOutcome, TurnTracker } from "./turn-tracker.js";

export interface PendingApproval {
  token: string; request: PermissionRequest; sessionId: string; chatId: string;
  /** @deprecated Message IDs belong to the frontend and are no longer populated. */
  messageId?: number;
  text: string; status?: CardStatus; bgTaskId?: string;
  risk?: PermissionRequest["risk"]; omittedBefore?: number; omittedAfter?: number; truncated?: boolean;
  sessionEpoch?: number; modeRevision?: number; turnId?: string;
}

export interface BackgroundTaskInfo {
  id: string; chatKey: string; promptPreview: string; cwd: string; startedAt: number; sessionId?: string;
}

export type OptionErrorKind = "unsupported_model" | "unsupported_effort" | "provider_unavailable";
export interface IsolatedTaskResult {
  status: "ok" | "silent" | "timeout" | "cancelled" | "error"; text: string;
  sessionId?: string; cwd: string; durationMs: number;
  terminationReason?: "permission_denied";
  errorKind?: BackendErrorKind | "timeout" | "preflight" | "tool_loop" | "authentication_required" | OptionErrorKind;
  errorCode?: number;
}

export interface QueuedTask { id: string; text: string; preview: string; createdAt: number }
export const MAX_TASK_QUEUE_SIZE = 10;
export const MAX_TASK_TEXT_CHARS = 32_000;

export interface InboundBatch {
  images: Array<{ data: Buffer; mimeType: string }>;
  documents: Array<{ data: Buffer; name: string; mimeType: string }>;
  text?: string;
}

export interface AvailableCommand { name: string; description?: string }

export type BridgeEvent =
  | { kind: "bg-done"; chatKey: string; task: BackgroundTaskInfo; result: IsolatedTaskResult }
  | { kind: "queue-dispatched"; chatKey: string; item: QueuedTask; remaining: number }
  | { kind: "queue-paused"; chatKey: string; count: number }
  | { kind: "provider-switched"; provider: FrontendProvider }
  | { kind: "rate-limit-detected"; chatKey: string; hadToolCalls: boolean; revision: number; expiresAt?: number; retryOffer?: RetryOffer }
  | { kind: "retry-invalidated"; chatKey: string }
  | { kind: "chat-deleted"; chatKey: string }
  | { kind: "context-warning"; chatKey: string; sessionId: string; tier: 1 | 2; usage: ContextUsage & { percent: number } }
  | { kind: "async-output"; chatKey: string; text: string }
  | { kind: "async-typing"; chatKey: string }
  | { kind: "turn-start"; chatKey: string; turn: ActiveTurn }
  | { kind: "turn-update"; chatKey: string; turn: ActiveTurn }
  | { kind: "turn-end"; chatKey: string; turn: ActiveTurn; outcome: TurnOutcome; origin?: HistoryOrigin;
      archiveId?: string; userArchiveId?: string; rateLimitPending?: boolean; retryOffer?: RetryOffer }
  | { kind: "approval"; chatKey: string; approval: PendingApproval }
  | { kind: "approval-end"; chatKey: string; approval: PendingApproval }
  | { kind: "question"; chatKey: string; question: PendingQuestion }
  | { kind: "question-update"; chatKey: string; question: PendingQuestion }
  | { kind: "question-end"; chatKey: string; question: PendingQuestion }
  | { kind: "notice"; chatKey: string; code: NoticeCode; values?: Record<string, string | number> };

// Live references for in-process frontends, never a per-update snapshot.
// Keep the public BridgeEvent contract for existing wanda/core consumers.
type EventView<T> = T extends Map<infer K, infer V> ? ReadonlyMap<K, EventView<V>>
  : T extends Set<infer V> ? ReadonlySet<V>
  : T extends object ? { readonly [K in keyof T]: EventView<T[K]> } : T;
export type BridgeEventView = EventView<BridgeEvent>;
export type ActiveTurnView = EventView<ActiveTurn>;
export type RetryOfferView = EventView<RetryOffer>;

export interface Runtime {
  taskQueue: QueuedTask[]; queuePaused: boolean; queueDrain?: symbol;
  guard: ToolLoopGuard; archiveTurn: boolean;
  compactFlushPending?: { epoch: number; gen: number; outcome?: TurnOutcome; turn?: ActiveTurn };
  idleMs: number;
  inputRevision: number; modeRevision: number; rateLimitRevision?: number; interactiveInputRevision?: number; retryOffered?: boolean;
  handoffPending?:
    | { reason?: "provider_switch"; fromProvider: FrontendProvider; previousSessionId?: string }
    | { reason: "session_rollover"; previousSessionId: string };
  state: ChatState; version: number; tracker: TurnTracker;
  input?: AbortController; sessionEpoch: number; session?: LiveSession;
  archiveOrigin: HistoryOrigin; // Original turn source; retained for automatic continuation, never persisted.
}
export interface LiveSession {
  onDetach?: () => void;
  options: AcpConfigOption[];
  skillSnapshot?: SkillSnapshot; // Session-local, never part of state schema v1.
  skillSnapshotPending?: SkillSnapshot;
  freshSession?: boolean; // No conversation to flush yet; distinct from pending reinjection.
  instructionsRevision: number;
  injectInFlight?: { token: symbol; revision: number };
  handoffInFlight?: symbol;
  compactTurn?: ActiveTurn;
  contextUsage?: ContextUsage; contextWarnTier: 0 | 1 | 2; lastTurnUsage?: unknown; availableCommands: Map<string, AvailableCommand>;
  commandsReady: boolean; commandsWaiters: Set<() => void>;
}

export function detachSession(r: Runtime) {
  const old = r.session;
  r.session = undefined; r.sessionEpoch++; r.idleMs = 0; r.compactFlushPending = undefined;
  old?.onDetach?.();
  old?.commandsWaiters.forEach(done => done());
}

export class StaleChatOperation extends Error {}
