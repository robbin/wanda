import type {
  AcpConfigOption, ContextUsage,
} from "../../backend/types.js";
import type { RetryOffer } from "./failed-inputs.js";
import type { NoticeCode } from "../../i18n.js";
import type { HistoryOrigin } from "../memory/history.js";
import type { SkillSnapshot } from "../skills/skills.js";
import type { ChatState, FrontendProvider } from "../state-store.js";
import type { PendingApproval } from "./interactions.js";
import type { BackgroundTaskInfo, IsolatedTaskResult } from "./isolated-runner.js";
import type { PendingQuestion } from "./questions.js";
import type { ToolLoopGuard } from "./tool-loop-guard.js";
import type { ActiveTurn, TurnOutcome, TurnTracker } from "./turn-tracker.js";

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
  | { kind: "skill-nudge"; chatKey: string; sessionId: string; reason: "skill_friction" | "complex_recovery" | "complex_workflow"; skillName?: string; completedTools: number; failedTools: number }
  | { kind: "context-warning"; chatKey: string; sessionId: string; tier: 1 | 2; usage: ContextUsage & { percent: number } }
  | { kind: "async-output"; chatKey: string; text: string }
  | { kind: "async-typing"; chatKey: string }
  | { kind: "turn-start"; chatKey: string; turn: ActiveTurn }
  | { kind: "turn-update"; chatKey: string; turn: ActiveTurn }
  | { kind: "turn-end"; chatKey: string; turn: ActiveTurn; outcome: TurnOutcome; origin?: HistoryOrigin; rateLimitPending?: boolean; retryOffer?: RetryOffer }
  | { kind: "approval"; chatKey: string; approval: PendingApproval }
  | { kind: "approval-end"; chatKey: string; approval: PendingApproval }
  | { kind: "question"; chatKey: string; question: PendingQuestion }
  | { kind: "question-update"; chatKey: string; question: PendingQuestion }
  | { kind: "question-end"; chatKey: string; question: PendingQuestion }
  | { kind: "notice"; chatKey: string; code: NoticeCode; values?: Record<string, string | number> };

export interface Runtime {
  taskQueue: QueuedTask[]; queuePaused: boolean; queueDrain?: symbol;
  guard: ToolLoopGuard; archiveTurn: boolean;
  compactFlushPending?: { epoch: number; gen: number; outcome?: TurnOutcome; turn?: ActiveTurn };
  idleMs: number;
  inputRevision: number; rateLimitRevision?: number; interactiveInputRevision?: number; retryOffered?: boolean;
  handoffPending?: { fromProvider: FrontendProvider; previousSessionId?: string };
  state: ChatState; loaded: boolean; options: AcpConfigOption[]; version: number; tracker: TurnTracker;
  archiveOrigin: HistoryOrigin; // Original turn source; retained for automatic continuation, never persisted.
  lastSkillNudgeAt?: number; lastSkillNudgeSkill?: string;
  skillSnapshot?: SkillSnapshot; // Session-local, never part of state schema v1.
  skillSnapshotPending?: SkillSnapshot; sessionEpoch: number;
  instructionsInFlight?: symbol; // Write reservation only; never persisted in ChatState.
  contextUsage?: ContextUsage; contextWarnTier: 0 | 1 | 2; lastTurnUsage?: unknown; availableCommands: Map<string, AvailableCommand>;
  commandsReady: boolean; commandsWaiters: Set<() => void>;
  sessionAllowedPermissions: Set<string>; consecutivePermissionDenies: number; modeRevision: number;
}

export class StaleChatOperation extends Error {}
