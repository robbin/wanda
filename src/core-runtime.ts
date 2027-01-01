// Public headless API. Frontend assembly and scheduling stay with the host.

// Configuration, routing and path policy.
export { configuredApprovalMode, loadCoreRuntimeConfig, type CoreRuntimeConfig } from "./config.js";
export { normalizeLaunchEnv } from "./env-file.js";
export { resolveRuntimeBotRouting, type LaunchContext, type RuntimeBotRouting } from "./runtime-routing.js";
export { expandPath, canonicalPath, within } from "./core/paths.js";
export { acquireLock as acquireFileLock, withFileLock, LockError, type LockOptions } from "./core/file-lock.js";
export { normalizeSnapshotPolicy, type PreWriteSnapshotPolicy, type SnapshotPolicy } from "./core/snapshot-policy.js";
export { normalizeTrashPolicy, isTrashPathAllowed, type SandboxedTrashPolicy, type TrashPolicy } from "./core/trash-policy.js";
export { SandboxedFsError, sandboxedRead, sandboxedWrite, sandboxedEdit, sandboxedList, sandboxedSearch, sandboxedTrash,
  type SandboxedFsPolicy } from "./policy/sandboxed-fs.js";
export { SANDBOXED_FS_MCP_SERVER_NAME, SANDBOXED_FS_TOOLS, isSandboxedFsTool, sandboxedFsToolEnabled,
  type SandboxedFsToolName } from "./policy/sandboxed-fs-tools.js";
export { FS_READ_TOOL, FS_WRITE_TOOL, FS_EDIT_TOOL, FS_LIST_TOOL, FS_SEARCH_TOOL, FS_TRASH_TOOL,
  SANDBOXED_FS_TOOL_SCHEMAS } from "./sandboxed-fs-tool-schemas.js";
export { SandboxedFsMcpSession, runSandboxedFsMcp } from "./mcp/sandboxed-fs-server.js";
export { buildSandboxedFsMcp } from "./backend/sandboxed-fs-mcp.js";
export { isSensitivePath } from "./policy/sensitive-paths.js";

// Process lifecycle and diagnostics.
export { runGuardedRuntime, type RuntimeHooks, type GuardedRuntimeOptions } from "./runtime/guarded-runtime.js";
export { RestartGuard, RESTART_WINDOW_MS } from "./runtime/restart-guard.js";
export { acquireInstanceLock, instanceLockPath, InstanceLockError, type InstanceLock } from "./runtime/instance-lock.js";
export { log, registerSecret, redact, redactSecrets, redactStreamingSecrets } from "./logger.js";
export { readWandaVersion } from "./version.js";

// Interactive backends and approval policy.
export type { BrainWriteReceipt, BrainWriteTool, BrainWriteTargetKind, BrainWriteOutcome, BrainWriteErrorCode } from "./backend/brain-receipt.js";
export {
  DEFAULT_BACKEND, AGENT_BACKENDS,
  type AgentBackend, type AgentBackendKind,
  type PromptContentBlock, type SessionInfo, type SessionUsageStats, type AcpConfigOption, type PermissionRequest,
  type BackendCapabilities, type CompactResult, type ContextUsage, type AccountRateLimits, type RateLimitWindow,
} from "./backend/types.js";
export {
  BACKEND_CAPABILITY_MATRIX, CapabilityPolicyError, normalizeCapabilityPolicy, validateCapabilityPolicy,
  requiredSecurityCapabilities, serializeCapabilityPolicy, deserializeCapabilityPolicy, capabilityDenial, mcpServerAllowed,
  type BackendCapabilityMatrix, type BackendSecurityCapabilities, type CapabilityBackendKind, type CapabilityEnforcement, type CapabilityFilesystemPolicy,
  type CapabilityPolicy, type NormalizedCapabilityPolicy, type CapabilityTool,
} from "./policy/capability-policy.js";
export { APPROVAL_MODES, isApprovalMode, type ApprovalMode } from "./policy/permission-policy.js";
export { backendCli } from "./backend/registry.js";
export { createSessionClient, type CreateSessionClientOptions, type PiMcpServerConfig, type PiProfileFiles } from "./session-client.js";

// Scheduled task contracts. The host owns execution, delivery and the scheduler lifecycle.
export type { CronToolOptions, CronDestination } from "./backend/types.js";
export type { CronTools, CronToolName } from "./policy/brain-tools.js";
export { CRON_LIST_TOOL, CRON_UPSERT_TOOL, CRON_DELETE_TOOL } from "./brain-tool-schemas.js";
export { runCronTool, type CronHostOptions, type CronListInput, type CronUpsertInput, type CronDeleteInput,
  type CronToolResult } from "./bridge/cron/tools.js";

// Isolated review runner and proposals.
export { reviewPrompt, type ReviewPromptOptions } from "./backend/review.js";
export {
  ReviewService, autoReview, type ReviewProposal, type ReviewResult, type ReviewServiceOptions, type AutoReviewOptions, type RunPrompt,
} from "./bridge/review/review.js";

// Sessions, interactions and events.
export { securityBaselineInstructions } from "./bridge/session/instructions.js";
export { singleCardOptions } from "./bridge/session/interactions.js";
export { StateStore, type ChatState, type FrontendProvider } from "./bridge/state-store.js";
export {
  SessionManager, type SessionManagerOptions, MEMORY_FLUSH_PROMPT,
  type BridgeEvent, type PendingApproval, type PendingQuestion, type InboundBatch, type QueuedTask,
  type AvailableCommand, type BackgroundTaskInfo, type IsolatedTaskOptions, type IsolatedTaskResult,
} from "./bridge/session/manager.js";
export type { RetryOffer } from "./bridge/session/failed-inputs.js";
export type { QuestionForm, QuestionOption } from "./bridge/session/questions.js";
export { turnText, rawTurnText, type ActiveTurn, type TurnOutcome } from "./bridge/session/turn-tracker.js";
export { encodeChatKey, parseChatKey } from "./bridge/chat-key.js";
export { type InstructionsOptions, type ChannelInstructions } from "./bridge/session/instructions.js";

// Workspace assets and history.
export { seedSkillManager } from "./bridge/skills/skills.js";
export { DEFAULT_MEMORY_SOFT_LIMIT_BYTES, TOPIC_SOFT_HINT_BYTES, MAX_MEMORY_FILE_BYTES, classifyMemoryBudget, type MemoryBudgetState } from "./core/memory-budget.js";
export { inspectMemoryHealth, type MemoryHealthOptions, type MemoryHealthSummary, type MemoryFileHealthStatus } from "./bridge/memory/health.js";
export { loadLongTermMemory, MAX_MEMORY_BYTES, TOPIC_NAME_RE, type MemoryWarning, type MemoryOptions, type LongTermMemory } from "./bridge/memory/memory.js";
export type { DormantTopicSummary } from "./bridge/memory/topics.js";
export { listMemoryBackups, type BackupEntry } from "./bridge/memory/backups.js";
export {
  listDormantTopics, memorySleepTopic, memoryWakeTopic, memoryMergeTopics,
  type DormantTopicList, type MemoryTopicInput, type MemoryMoveResult, type MemoryMergeInput, type MemoryMergeResult, type MemoryMergeFailure, type MemoryPartialMerge,
  memoryRead, memoryWrite, memoryReplace, memoryRemove, memoryRestore, inspectMemoryBackup,
  type MemoryReadResult, type MemoryWriteInput, type MemoryWriteResult, type MemoryRemoveResult, type MemoryRestoreResult,
  type MemoryFailure, type MemoryBackupInspectResult, type MemoryBackupBlockedReason,
} from "./bridge/memory/store.js";
export { queryHistory, type HistoryOptions, type HistoryOrigin } from "./bridge/memory/history.js";
export {
  setHistoryReaction, readHistoryReactions, parseReactionRecord, type ReactionActor, type HistoryReactionRecord,
  type SetHistoryReactionInput, type SetHistoryReactionResult, type ReadHistoryReactionsResult,
} from "./bridge/memory/reactions.js";
export type { HistoryQuery, HistoryQueryResult, QueryMessage, QuerySession, QueryError } from "./bridge/memory/history-query.js";
export {
  knowledgeCapture,
  type KnowledgeCaptureMode, type KnowledgeCaptureOptions, type KnowledgeCaptureInput, type KnowledgeCaptureResult,
} from "./bridge/knowledge/capture.js";

// Agent output and file transfer.
export { MAX_REACTION_EMOJI_LENGTH, isStandardEmoji, normalizeStandardEmoji } from "./core/emoji.js";
export {
  prepareOutboundFile, OutboundFileError,
  type OutboundFile, type OutboundFileErrorCode,
} from "./bridge/outbound-files.js";
export {
  extractOutboundFiles, extractSkillProposalDirectives, type OutboundFileRequest,
  DEFAULT_REACTION_EMOJIS, normalizeReactionEmoji, extractReactionDirectives, parseAgentOutput, resolveTurnReaction, turnReactionContext, turnToolCount,
  type ReactionDirectiveOptions, type ReactionDirectives, type ParseAgentOutputOptions, type ParsedAgentOutput,
  type TurnToolStats, type TurnReactionContext, type ResolvedTurnReaction,
} from "./bridge/agent-output.js";
export {
  saveUpload, UPLOAD_FAILED, DEFAULT_UPLOAD_DIR_NAME, CORE_UPLOAD_DIR_NAME, ALLOWED_UPLOAD_DIR_NAMES,
  type UploadDirName,
} from "./bridge/uploads.js";

// Localized messages and errors.
export {
  UiError, UiErrorCode, t, resolveLocale, documentPrompt, formatUiError,
  type Locale, type LocalePreference, type MessageKey, type NoticeCode, type CardStatus, type AttachmentErrorCode,
} from "./i18n.js";
