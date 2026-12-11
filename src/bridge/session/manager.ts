import { randomBytes } from "node:crypto";
import { executorFailure, isRelayedToolUpdate, relayedSubagentToolCallId } from "../../backend/agy/quirks.js";
import { BackgroundTasks } from "../../backend/agy/background-tasks.js";
import { ToolLoopGuard, toolLoopHint } from "./tool-loop-guard.js";
export const MEMORY_FLUSH_PROMPT = "[Memory Flush] Before compaction, review this session for important settled facts, decisions or user preferences not yet saved to MEMORY.md. Save only these via memory_write (or give a brief proposal if approval is needed). If nothing needs saving, briefly say so. Do not start new tasks or repeat completed work.";
import { basename } from "node:path";
import { parentChatKey, parseChatKey } from "../../telegram/topics.js";
import {
  AGY_CAPABILITIES, BackendRpcError as AcpRpcError,
  type AcpConfigOption, type AgentBackendKind, type CompactResult, type CompatibleAgentBackend,
  type ContextUsage, type PermissionRequest, type PromptContentBlock, type PromptResult,
  type RpcId, type SessionInfo, type SessionUpdate, type SessionUsageStats,
} from "../../backend/types.js";
import type { PermissionPolicy } from "../../backend/permission-policy.js";
import { Watch } from "./watch.js";
import { canonicalPath, validateCwd, type Config } from "../../config.js";
import { redact, redactSecrets, log } from "../../logger.js";
import { StateStore, type ChatState, type FrontendProvider } from "../state-store.js";
import { buildHandoff } from "./handoff.js";
import { TurnTracker, turnText, rawTurnText, type ActiveTurn, type TurnOutcome } from "./turn-tracker.js";
import type { PendingQuestion } from "./questions.js";
import { t, UiError, UiErrorCode, documentPrompt, resolveLocale, type Locale, type CardStatus, type NoticeCode } from "../../i18n.js";
import { saveUpload, UPLOAD_FAILED } from "../uploads.js";
import { extractSkillNamesFromToolUpdate, recordSkillUsage } from "../skills/usage.js";
import { extractSkillProposalDirectives } from "../skills/proposals.js";
import { prepareOutboundFile, extractOutboundFiles, type OutboundFile } from "../outbound-files.js";
import { applySessionInstructions, buildSessionInstructions } from "./instructions.js";
import { appendHistory, type HistoryOrigin } from "../memory/history.js";
import type { MemoryOptions } from "../memory/memory.js";
import { snapshotBotSkills, formatSkillDeltaNotice, type SkillSnapshot } from "../skills/skills.js";
import { Recovery, type RecoveryOptions } from "./recovery.js";
import { AsyncOutputBuffer, type AsyncOutputOptions } from "./async-output.js";
import { InteractionCoordinator, type PendingApproval } from "./interactions.js";
import { IsolatedRunner, type BackgroundTaskInfo, type IsolatedRun, type IsolatedTaskOptions, type IsolatedTaskResult } from "./isolated-runner.js";
export type { PendingQuestion } from "./questions.js";
export type { PendingApproval } from "./interactions.js";
export type { BackgroundTaskInfo, IsolatedTaskOptions, IsolatedTaskResult } from "./isolated-runner.js";
export type BridgeEvent =
  | { kind: "bg-done"; chatKey: string; task: BackgroundTaskInfo; result: IsolatedTaskResult }
  | { kind: "queue-dispatched"; chatKey: string; item: QueuedTask; remaining: number }
  | { kind: "queue-paused"; chatKey: string; count: number }
  | { kind: "provider-switched"; provider: FrontendProvider }
  | { kind: "rate-limit-detected"; chatKey: string; hadToolCalls: boolean; revision: number }
  | { kind: "chat-deleted"; chatKey: string }
  | { kind: "skill-nudge"; chatKey: string; sessionId: string; reason: "skill_friction" | "complex_recovery" | "complex_workflow"; skillName?: string; completedTools: number; failedTools: number }
  | { kind: "context-warning"; chatKey: string; sessionId: string; tier: 1 | 2; usage: ContextUsage & { percent: number } }
  | { kind: "async-output"; chatKey: string; text: string }
  | { kind: "async-typing"; chatKey: string }
  | { kind: "turn-start"; chatKey: string; turn: ActiveTurn }
  | { kind: "turn-update"; chatKey: string; turn: ActiveTurn }
  | { kind: "turn-end"; chatKey: string; turn: ActiveTurn; outcome: TurnOutcome }
  | { kind: "approval"; chatKey: string; approval: PendingApproval }
  | { kind: "approval-end"; chatKey: string; approval: PendingApproval }
  | { kind: "question"; chatKey: string; question: PendingQuestion }
  | { kind: "question-update"; chatKey: string; question: PendingQuestion }
  | { kind: "question-end"; chatKey: string; question: PendingQuestion }
  | { kind: "notice"; chatKey: string; code: NoticeCode; values?: Record<string, string | number> };
export interface QueuedTask { id: string; text: string; preview: string; createdAt: number }
export const MAX_TASK_QUEUE_SIZE = 10;
export const MAX_TASK_TEXT_CHARS = 32_000;
export interface InboundBatch {
  images: Array<{ data: Buffer; mimeType: string }>;
  documents: Array<{ data: Buffer; name: string; mimeType: string }>;
  text?: string;
}
export interface AvailableCommand { name: string; description?: string }
const RESERVED_COMMANDS = new Set([
  "help", "new", "cancel", "cwd", "status", "model", "effort", "mode", "sessions", "resume", "usage", "provider", "send", "commands", "topic", "memory", "history", "note", "skills", "cron", "review", "queue", "btw", "bg",
]);
interface FailedInput {
  content: string | PromptContentBlock[]; archiveText: string; explicitSkill?: string;
  revision: number; expiresAt: number;
}
interface Runtime {
  taskQueue: QueuedTask[]; queuePaused: boolean; queueDrain?: symbol;
  guard: ToolLoopGuard; archiveTurn: boolean;
  compactFlushPending?: { epoch: number; gen: number; outcome?: TurnOutcome; turn?: ActiveTurn };
  idleMs: number;
  inputRevision: number; rateLimitRevision?: number; turnInput?: FailedInput;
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
function recentUniqueSessions(sessions: SessionInfo[]): SessionInfo[] {
  const timestamp = (s: SessionInfo) => { const n = Date.parse(s.updatedAt ?? ""); return Number.isFinite(n) ? n : 0; };
  const sorted = [...sessions].sort((a, b) => timestamp(b) - timestamp(a));
  const seen = new Set<string>();
  return sorted.filter(s => { if (seen.has(s.sessionId)) return false; seen.add(s.sessionId); return true; });
}
function normalizedCwd(path: string | null | undefined): string | undefined {
  if (!path) return undefined;
  try { return canonicalPath(path); } catch { return path; } // History may reference inaccessible paths.
}
export { isExecutorRateLimit } from "../../backend/agy/quirks.js";
class StaleChatOperation extends Error {}
export class SessionManager {
  private chatGenerations = new Map<string, number>();
  private nextChatGeneration = 0;
  private generation(chatKey: string): number { return this.chatGenerations.get(chatKey) ?? 0; }
  private checkGeneration(chatKey: string, gen: number): void {
    if (this.generation(chatKey) !== gen) throw new StaleChatOperation();
  }
  private pruneGenerations(): void {
    for (const key of this.chatGenerations.keys()) {
      if (this.chatGenerations.size <= 1024) break;
      if (!this.queues.has(key) && !this.runtimes.has(key)) this.chatGenerations.delete(key);
    }
  }
  private guarded<T>(chatKey: string, action: (gen: number) => Promise<T>, expired: T): Promise<T> {
    const gen = this.generation(chatKey);
    return this.control(chatKey, async () => {
      try { this.checkGeneration(chatKey, gen); return await action(gen); }
      catch (error) { if (error instanceof StaleChatOperation || this.generation(chatKey) !== gen) return expired; throw error; }
    });
  }
  private deletingChats = new Map<string, number>();
  private isFrontendClient(client: CompatibleAgentBackend): boolean { return client === (this.provider === "subscription" ? this.subscriptionClient : this.apiClient); }
  private isolatedRun(client: CompatibleAgentBackend, id: string): IsolatedRun | undefined { return this.isolatedRunner.getRun(client, id); }
  private runtimes = new Map<string, Runtime>();
  private backgroundTasks = new Map<string, BackgroundTasks>();
  private userCancelledTurns = new WeakSet<ActiveTurn>();
  private recoveryCancelledTurns = new WeakSet<ActiveTurn>();
  private background(id: string): BackgroundTasks | undefined {
    if (this.backendKind() !== "agy") return;
    let tasks = this.backgroundTasks.get(id);
    if (!tasks) { tasks = new BackgroundTasks(); this.backgroundTasks.set(id, tasks); }
    return tasks;
  }
  private observeBackground(tasks: BackgroundTasks | undefined, update: Record<string, unknown>, turnId?: string): void {
    if (!tasks || typeof update.toolCallId !== "string" || relayedSubagentToolCallId.test(update.toolCallId)) return;
    const name = typeof update.name === "string" ? update.name :
      typeof update.title === "string" && ["run_command", "invoke_subagent", "schedule"].includes(update.title) ? update.title : undefined;
    tasks.observe(update.toolCallId, name, update, turnId, typeof update.kind === "string" ? update.kind : undefined);
  }
  private queues = new Map<string, Promise<unknown>>();
  private readOnlyInFlight = 0;
  private interactions: InteractionCoordinator;
  private isolatedRunner: IsolatedRunner;
  private get approvals() { return this.interactions.approvals; }
  private get questions() { return this.interactions.questions; }
  private get isolated() { return this.isolatedRunner.isolated; }
  private get isolatedPending() { return this.isolatedRunner.isolatedPending; }
  private openingSessions = 0;
  private resumingSessions = new Map<string, string>();
  private sessionProviders = new WeakMap<SessionInfo, FrontendProvider>();
  private sessionBackends = new WeakMap<SessionInfo, AgentBackendKind>();
  private earlyMetadata = new Map<string, Map<string, SessionUpdate>>();
  private listeners = new Set<(event: BridgeEvent) => void>();
  private clientSubscriptions = new Map<CompatibleAgentBackend, Array<() => void>>();
  private watch: Watch;
  private recovery: Recovery;
  private asyncOutput: AsyncOutputBuffer;
  private stopping = false;
  private sessionInstructionsEnabled: boolean;
  private provider: FrontendProvider;
  private switching?: Promise<boolean>;
  private failedInputs = new Map<string, FailedInput>();
  private failedInputTimer?: ReturnType<typeof setInterval>;
  private idleTimer?: ReturnType<typeof setInterval>;
  private lastIdleTick: number;
  private now: () => number;
  private nextInputRevision = 0;
  private apiClient?: CompatibleAgentBackend;
  get client(): CompatibleAgentBackend { return this.provider === "gemini_api" ? this.getApiClient() : this.subscriptionClient; }
  private getApiClient(): CompatibleAgentBackend {
    if (!this.apiClient) {
      if (!this.apiClientFactory || !this.config.geminiFallbackApiKey) throw new UiError(UiErrorCode.ProviderUnavailable);
      this.apiClient = this.apiClientFactory();
      this.apiClient.configureBrain?.(this.config);
      this.attachClient(this.apiClient);
    }
    return this.apiClient;
  }
  private async disposeApiClient(): Promise<void> {
    const client = this.apiClient;
    if (!client) return;
    for (const unsubscribe of this.clientSubscriptions.get(client) ?? []) unsubscribe();
    this.clientSubscriptions.delete(client);
    try { await client.dispose(); } finally { this.apiClient = undefined; }
  }
  activeProvider(): FrontendProvider { return this.provider; }
  backendKind(): AgentBackendKind { return (this.subscriptionClient.capabilities ?? AGY_CAPABILITIES).kind; }
  backendCapabilities() { return this.subscriptionClient.capabilities ?? AGY_CAPABILITIES; }
  permissionPolicy(): PermissionPolicy { return this.config.permissionPolicy ?? "relaxed"; }
  constructor(readonly subscriptionClient: CompatibleAgentBackend, private store: StateStore,
    private config: Pick<Config, "knowledgeRoot" | "knowledgeSkills" | "knowledgeInbox" | "defaultCwd" | "allowedCwdRoots" | "stateFile" | "cancelTimeoutMs" | "quietNoticeMs"> & Partial<Pick<Config, "wandaHome" | "sharedContextEnabled" | "rosterEnabled" | "locale" | "historyArchiveEnabled" | "contextWarnPercent" | "mcpEnabled" | "skillNudgeMinTools" | "geminiFallbackApiKey" | "geminiFallbackModel" | "geminiFallbackEffort" | "toolLoopGuardEnabled" | "bgTimeoutSeconds" | "permissionPolicy">> & RecoveryOptions & { asyncOutput?: AsyncOutputOptions; sessionInstructions?: boolean; sessionIdleTimeoutMs?: number; idleTickMs?: number; now?: () => number },
    private apiClientFactory?: () => CompatibleAgentBackend) {
    this.now = config.now ?? Date.now;
    this.lastIdleTick = this.now();
    this.provider = store.activeProvider();
    if (this.provider === "gemini_api" && (!this.backendCapabilities().providerFallback || !config.geminiFallbackApiKey || !apiClientFactory)) {
      this.provider = "subscription"; store.setActiveProvider(this.provider); log("provider_fallback_key_missing");
    }
    this.sessionInstructionsEnabled = config.sessionInstructions ?? true;
    subscriptionClient.configureBrain?.(config);
    this.asyncOutput = new AsyncOutputBuffer({
      onOutput: (chatKey, sessionId, text) => {
        this.resetIdle(chatKey);
        this.archive(chatKey, "assistant", "async", extractOutboundFiles(extractSkillProposalDirectives(text).text).text, sessionId);
        this.emit({ kind: "async-output", chatKey, text });
      },
      onTyping: chatKey => this.emit({ kind: "async-typing", chatKey }),
    }, config.asyncOutput);
    this.recovery = new Recovery({
      stalledTurn: (chatKey, id) => {
        const r = this.recoveryRuntime(chatKey, id), turn = r?.tracker.activeTurn;
        return turn && !turn.canceling && turn.inFlightPrompts.size === 1 && turn.steerCount === 0 ? turn : undefined;
      },
      canContinue: (chatKey, id) => { const r = this.recoveryRuntime(chatKey, id); return !!r && !r.tracker.activeTurn; },
      cancel: chatKey => this.cancelRuntime(chatKey, this.runtime(chatKey), "recovery"),
      start: (chatKey, content) => {
        const r = this.runtime(chatKey);
        return this.startPrompt(chatKey, r, content, { injectInstructions: false, archive: false, origin: r.archiveOrigin });
      },
      suspend: id => this.watch.suspendStall(id), clear: id => this.watch.clearStall(id),
      notice: (chatKey, code, values) => this.emit({ kind: "notice", chatKey, code, values }),
    }, config);
    this.watch = new Watch({ cancelTimeoutMs: config.cancelTimeoutMs, quietNoticeMs: config.quietNoticeMs,
      stallTimeoutMs: config.stallRecoveryEnabled === true ? config.stallTimeoutMs ?? 300_000 : 0,
      onStall: id => { const match = this.findSession(id); if (match) this.recovery.stall(match[0], id); },
      onTimeout: id => {
        if (this.backendKind() === "pi") {
          this.backendDisconnected(this.client, "cancel_timeout", id);
          void this.client.closeSession(id).catch(() => {});
        } else {
          for (const [key, r] of this.runtimes) this.recovery.invalidate(key, r.state.activeSessionId, true);
          void this.client.forceReset("cancel_timeout").catch(() => {});
        }
      },
      onQuiet: id => { const match = this.findSession(id); if (match) this.emit({ kind: "notice", chatKey: match[0],
        code: config.stallRecoveryEnabled === true ? "quietRecoveryNotice" : "quietNotice" }); },
    });
    this.watch.start();
    this.interactions = new InteractionCoordinator({
      client: () => this.client,
      backendKind: () => this.backendKind(),
      permissionPolicy: () => this.permissionPolicy(),
      config: () => this.config,
      runtime: chatKey => this.runtime(chatKey),
      findSession: sessionId => this.findSession(sessionId),
      isolatedRun: (client, sessionId) => this.isolatedRun(client, sessionId),
      busy: r => this.busy(r as Runtime),
      resetIdle: chatKey => this.resetIdle(chatKey),
      watchActivity: (sessionId, busy) => this.watch.activity(sessionId, busy),
      watchSetBusy: (sessionId, busy) => this.watch.setBusy(sessionId, busy),
      observeBackground: (sessionId, toolCall, turnId) => this.observeBackground(this.background(sessionId), toolCall, turnId),
      invalidateRecovery: (chatKey, sessionId) => this.recovery.invalidate(chatKey, sessionId, true),
      pauseQueue: (chatKey, r) => this.pauseQueue(chatKey, r as Runtime),
      cancelRuntime: (chatKey, r) => this.cancelRuntime(chatKey, r as Runtime),
      cancelBackgroundTask: (chatKey, id) => this.cancelBackgroundTask(chatKey, id),
      emit: event => this.emit(event),
    });
    this.isolatedRunner = new IsolatedRunner({
      subscriptionClient,
      client: () => this.client,
      provider: () => this.provider,
      backendKind: () => this.backendKind(),
      isFrontendClient: client => this.isFrontendClient(client),
      isStopping: () => this.stopping,
      isSwitching: () => !!this.switching,
      isDeletingChat: chatKey => this.deletingChats.has(chatKey),
      generation: chatKey => this.generation(chatKey),
      runtime: chatKey => this.runtime(chatKey),
      ownsSession: r => this.ownsSession(r as Runtime),
      hasForegroundSession: sessionId => !!this.findSession(sessionId),
      outboundBaseCwd: chatKey => this.outboundBaseCwd(chatKey),
      cwd: path => this.cwd(path),
      memoryOptions: () => this.memoryOptions(),
      config: () => this.config,
      clearEarlyMetadata: sessionId => { this.earlyMetadata.delete(sessionId); },
      invalidateApprovals: (chatKey, status, respond, bgTaskId) => this.interactions.invalidateApprovals(chatKey, status, respond, bgTaskId),
      emitBgDone: (chatKey, task, result) => this.emit({ kind: "bg-done", chatKey, task, result }),
    }, MAX_TASK_TEXT_CHARS);
    this.attachClient(subscriptionClient);
    if ((config.sessionIdleTimeoutMs ?? 0) > 0) {
      this.idleTimer = setInterval(() => this.idleTick(), config.idleTickMs ?? 30_000);
      this.idleTimer.unref();
    }
    if (this.backendCapabilities().providerFallback && config.geminiFallbackApiKey) {
      this.failedInputTimer = setInterval(() => this.pruneFailedInputs(), 60_000);
      this.failedInputTimer.unref();
    }
  }
  private resetIdle(chatKey: string): void {
    const r = this.runtimes.get(chatKey);
    if (r) r.idleMs = 0;
  }
  private ownsSession(r: Runtime): boolean {
    return (r.state.activeSessionBackend ?? "agy") === this.backendKind() &&
      (r.state.activeSessionProvider ?? "subscription") === this.provider;
  }
  private canHibernate(chatKey: string, r: Runtime): boolean {
    return !this.stopping && !this.switching && r.loaded && !!r.state.activeSessionId && this.ownsSession(r) &&
      !(this.backendKind() === "agy" && this.backgroundTasks.get(r.state.activeSessionId)?.counts().transport) &&
      !r.queueDrain && !(r.taskQueue.length && !r.queuePaused) && !r.tracker.activeTurn && !r.compactFlushPending && !r.instructionsInFlight && !this.asyncOutput.hasPending(chatKey) && !this.recovery.isActive(chatKey) &&
      !this.interactions.hasForegroundPending(chatKey);
  }
  private idleTick(): void {
    const now = this.now(), delta = now - this.lastIdleTick;
    this.lastIdleTick = now;
    const timeout = this.config.sessionIdleTimeoutMs ?? 0;
    if (timeout <= 0) return;
    const jumped = delta < 0 || delta > Math.max(5000, (this.config.idleTickMs ?? 30_000) * 3);
    for (const [chatKey, r] of this.runtimes) {
      if (this.queues.has(chatKey) || !this.canHibernate(chatKey, r)) { r.idleMs = 0; continue; }
      // Count only awake tick intervals, never wall time since the last interaction.
      if (jumped) continue;
      r.idleMs += delta;
      if (r.idleMs < timeout) continue;
      const job = this.guarded(chatKey, async () => {
        // Only our own queue entry is expected; a newer control must take priority.
        if (this.queues.get(chatKey) !== job || !this.canHibernate(chatKey, r) || r.idleMs < timeout) return;
        const sessionId = r.state.activeSessionId!, client = this.client;
        // Fence late output synchronously; retain every durable field and handoffPending.
        r.loaded = false; r.options = []; r.version++;
        this.clearMetadata(r); this.asyncOutput.resetSession(chatKey);
        await this.closeProviderSession(client, sessionId);
        log("session_hibernated");
      }, undefined);
      void job.catch(() => {});
    }
  }
  private observeToolLoop(chatKey: string, r: Runtime, update: SessionUpdate): void {
    const turn = r.tracker.activeTurn;
    if (!turn || turn.canceling || this.config.toolLoopGuardEnabled === false) return;
    const action = r.guard.observe(update);
    if (!action) return;
    if (action.action === "abort") {
      turn.loopAborted = true; turn.loopToolName = action.tool;
      this.recovery.invalidate(chatKey, turn.sessionId, true);
      void this.cancelRuntime(chatKey, r).catch(() => {});
      this.emit({ kind: "notice", chatKey, code: "toolLoopAborted", values: { tool: action.tool, count: action.count } });
      return;
    }
    const client = this.client, epoch = r.sessionEpoch;
    try {
      if (client.steer) {
        void client.steer(turn.sessionId, toolLoopHint(action)).then(result => {
          if (result.status !== "delivered") { log("tool_loop_hint_skipped"); return; }
          if (result.disposition === "started") {
            void result.promise?.catch(() => {});
            // Never resurrect an ended turn. Only cancel the orphan if no newer turn owns it.
            if (r.tracker.activeTurn === turn && r.sessionEpoch === epoch && result.rpcId !== undefined && result.promise &&
              r.tracker.registerInternal(turn.sessionId, result.rpcId))
              void result.promise.then(() => r.tracker.settle(result.rpcId!), () => r.tracker.settle(result.rpcId!));
            else if ((!r.tracker.activeTurn || r.tracker.activeTurn === turn) && r.loaded && r.sessionEpoch === epoch)
              void client.cancel(turn.sessionId).catch(() => {});
          }
        }).catch(() => log("tool_loop_hint_skipped"));
      } else {
        const request = client.prompt(turn.sessionId, toolLoopHint(action));
        if (r.tracker.activeTurn === turn) r.tracker.registerInternal(turn.sessionId, request.rpcId);
        else if (!r.tracker.activeTurn && r.loaded && r.sessionEpoch === epoch) void client.cancel(turn.sessionId).catch(() => {});
        void request.promise.then(() => r.tracker.settle(request.rpcId), () => {
          log("tool_loop_hint_skipped"); r.tracker.settle(request.rpcId);
        });
      }
    } catch { log("tool_loop_hint_skipped"); }
  }
  private attachClient(client: CompatibleAgentBackend): void {
    this.clientSubscriptions.set(client, [
      client.onSessionUpdate((id, update) => {
        if (this.stopping || (client.capabilities?.kind !== "pi" && isRelayedToolUpdate(update))) return;
        const isolated = this.isolatedRun(client, id);
        const match = client === this.client && !isolated ? this.findSession(id) : undefined;
        if (!match) {
          const run = isolated;
          if (run) {
            if (!run.active) return;
            const action = this.config.toolLoopGuardEnabled !== false ? run.guard.observe(update) : undefined;
            if (action?.action === "abort") run.abort("error", "tool_loop");
            else if (action) run.hint(action);
            const content = update.content as { type?: unknown; text?: unknown } | undefined;
            if (update.sessionUpdate === "agent_message_chunk" && content?.type === "text" && typeof content.text === "string") {
              const remaining = Math.max(0, run.maxOutputChars - run.text.length);
              run.text += content.text.slice(0, remaining);
              if (content.text.length > remaining) run.textTruncated = true;
            }
            return;
          }
          if (client !== this.client) return;
          // session/new may send metadata before its response (and before we know its id).
          if (this.openingSessions && ["usage_update", "available_commands_update"].includes(update.sessionUpdate) &&
            (this.earlyMetadata.has(id) || this.earlyMetadata.size < 32)) {
            const pending = this.earlyMetadata.get(id) ?? new Map<string, SessionUpdate>();
            pending.set(update.sessionUpdate, update); this.earlyMetadata.set(id, pending);
          }
          return;
        }
        const [chatKey, runtime] = match;
        if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update")
          this.observeBackground(this.background(id), update, runtime.tracker.activeTurn?.turnId);
        this.metadata(runtime, update);
        if (update.sessionUpdate === "config_option_update" && update.configOptions) {
          runtime.options = update.configOptions; runtime.version++;
        }
        if (runtime.tracker.activeTurn) {
          this.asyncOutput.recordTurnUpdate(chatKey, id, update);
          if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update")
            runtime.tracker.recordSkills(extractSkillNamesFromToolUpdate(this.config.defaultCwd, update, this.config.allowedCwdRoots, this.config.knowledgeRoot));
          runtime.tracker.update(update);
          this.observeToolLoop(chatKey, runtime, update);
          this.watch.activity(id, this.busy(runtime));
        } else {
          // Pi /usage also emits usage metadata. Only treat it as background activity
          // when there is actual async output/tool work to settle.
          if (["agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update"].includes(update.sessionUpdate) ||
            (update.sessionUpdate === "usage_update" && this.asyncOutput.hasPending(chatKey, id))) this.resetIdle(chatKey);
          this.asyncOutput.observe(chatKey, id, update);
        }
      }),
      client.onPermissionRequest(req => this.interactions.handlePermission(req, client)),
      client.onElicitationRequest(req => {
        if (client !== this.client || this.isolatedRun(client, req.sessionId))
          void client.respondElicitation(req.rpcId, { action: "decline" }).catch(() => {});
        else this.interactions.handleQuestion(req);
      }),
      client.onDisconnect((reason, sessionId) => this.backendDisconnected(client, reason, sessionId)),
    ]);
  }
  private backendDisconnected(client: CompatibleAgentBackend, reason: string, sessionId?: string): void {
    log("backend_reset");
    this.isolatedRunner.abortForClient(client, sessionId);
    if (client !== this.client) return;
    if (sessionId) { this.earlyMetadata.delete(sessionId); this.backgroundTasks.delete(sessionId); }
    else { this.earlyMetadata.clear(); this.backgroundTasks.clear(); }
    for (const [chatKey, r] of this.runtimes) {
      // An intentional per-session close can emit a disconnect after we fenced it.
      // Global backend failures retain their existing notifications, including unloaded chats.
      if (sessionId && (!r.loaded || r.state.activeSessionId !== sessionId)) continue;
      if (!this.stopping) this.asyncOutput.flush(chatKey);
      this.asyncOutput.resetSession(chatKey);
      this.recovery.invalidate(chatKey, r.state.activeSessionId, !this.stopping);
      r.loaded = false; r.options = []; r.version++; this.clearMetadata(r);
      this.invalidateQuestions(chatKey, { code: "reset" }, false);
      this.invalidateApprovals(chatKey, { code: "reset" }, false);
      r.tracker.abort(); this.pauseQueue(chatKey, r);
      if (!this.stopping) this.emit({ kind: "notice", chatKey, code: reason === "authentication_required"
        ? "authNotice" : reason === "cancel_timeout" ? "cancelTimeoutNotice" : "resetNotice" });
    }
  }
  switchProvider(provider: FrontendProvider): Promise<boolean> {
    if (!this.backendCapabilities().providerFallback) return Promise.reject(new UiError(UiErrorCode.ProviderUnavailable));
    if (this.stopping) return Promise.reject(new UiError(UiErrorCode.Stopping));
    if (this.switching) return Promise.reject(new UiError(UiErrorCode.ProviderSwitching));
    if (provider === this.provider) return Promise.resolve(false);
    if (provider === "gemini_api" && (!this.config.geminiFallbackApiKey || !this.apiClientFactory))
      return Promise.reject(new UiError(UiErrorCode.ProviderUnavailable));
    // Acquisition/configuration controls are also protected: never change clients across an await.
    if (this.isolatedRunner.hasActiveSideRuns() || this.queues.size || this.readOnlyInFlight > 0 || [...this.runtimes.values()].some(r => r.tracker.activeTurn))
      return Promise.reject(new UiError(UiErrorCode.TaskRunning));
    const previous = this.provider, oldClient = this.client;
    const job = Promise.resolve().then(async () => {
      try {
        const target = provider === "gemini_api" ? this.getApiClient() : this.subscriptionClient;
        await target.ensureConnected();
        if (this.stopping) throw new UiError(UiErrorCode.Stopping);
        this.store.setActiveProvider(provider);
      } catch {
        if (provider === "gemini_api") await this.disposeApiClient().catch(() => {});
        throw new UiError(UiErrorCode.ProviderUnavailable);
      }
      const closing: Promise<void>[] = [];
      for (const [chatKey, r] of this.runtimes) {
        this.clearQueue(chatKey, true);
        r.rateLimitRevision = undefined;
        this.recovery.invalidate(chatKey, r.state.activeSessionId, true);
        this.invalidateApprovals(chatKey, { code: "closed" });
        this.invalidateQuestions(chatKey, { code: "closed" });
        this.asyncOutput.flush(chatKey); this.asyncOutput.resetSession(chatKey);
        const id = r.state.activeSessionId;
        if ((r.state.activeSessionProvider ?? "subscription") !== provider)
          r.handoffPending ??= { fromProvider: r.state.activeSessionProvider ?? previous, previousSessionId: id };
        else r.handoffPending = undefined;
        if (r.loaded && id) closing.push(this.closeProviderSession(oldClient, id));
        r.loaded = false; r.options = []; r.version++; this.clearMetadata(r);
      }
      this.failedInputs.clear(); this.earlyMetadata.clear(); this.backgroundTasks.clear();
      await Promise.allSettled(closing);
      this.provider = provider;
      if (provider === "subscription") await this.disposeApiClient();
      log("provider_switched");
      this.emit({ kind: "provider-switched", provider });
      return true;
    });
    this.switching = job;
    void job.finally(() => { if (this.switching === job) this.switching = undefined; }).catch(() => {});
    return job;
  }
  private async closeProviderSession(client: CompatibleAgentBackend, id: string): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.resolve().then(() => client.closeSession(id, { timeoutMs: this.config.cancelTimeoutMs, resetOnTimeout: false })).catch(() => {}),
        new Promise<void>(resolve => { timer = setTimeout(resolve, this.config.cancelTimeoutMs); timer.unref(); }),
      ]);
    } finally { clearTimeout(timer); }
  }
  private pruneFailedInputs(): void {
    for (const [key, input] of this.failedInputs) if (input.expiresAt <= Date.now()) this.failedInputs.delete(key);
    while (this.failedInputs.size > 64) this.failedInputs.delete(this.failedInputs.keys().next().value!);
  }
  isRateLimitCurrent(chatKey: string, revision: number): boolean {
    const r = this.runtimes.get(chatKey);
    return this.backendCapabilities().providerFallback && !this.stopping && !this.switching && this.provider === "subscription" && !!this.config.geminiFallbackApiKey &&
      !!r && r.inputRevision === revision && r.rateLimitRevision === revision && !r.tracker.activeTurn;
  }
  canRetryLastFailed(chatKey: string): boolean {
    this.pruneFailedInputs();
    const input = this.failedInputs.get(chatKey);
    return !!input && input.expiresAt > Date.now() && this.isRateLimitCurrent(chatKey, input.revision);
  }
  async retryLastFailed(chatKey: string): Promise<void> {
    const input = this.failedInputs.get(chatKey);
    if (!input || !this.canRetryLastFailed(chatKey)) throw new UiError(UiErrorCode.ProviderChanged);
    this.failedInputs.delete(chatKey); // Consume before switching can yield.
    await this.switchProvider("gemini_api");
    // No fresh user input may slip between the switch and replay registration.
    const revision = input.revision;
    await this.guarded(chatKey, async gen => {
      const r = this.runtime(chatKey);
      if (this.provider !== "gemini_api" || r.inputRevision !== revision || r.tracker.activeTurn)
        throw new UiError(UiErrorCode.ProviderChanged);
      await this.ensure(r, chatKey, gen); this.checkGeneration(chatKey, gen);
      if (r.inputRevision !== revision) throw new UiError(UiErrorCode.ProviderChanged);
      this.startPrompt(chatKey, r, input.content, { archiveText: input.archiveText, explicitSkill: input.explicitSkill,
        excludeHandoffUserText: input.archiveText });
    }, undefined);
  }
  onEvent(handler: (event: BridgeEvent) => void): () => void { this.listeners.add(handler); return () => this.listeners.delete(handler); }
  private emit(event: BridgeEvent): void { for (const handler of this.listeners) { try { handler(event); } catch { log("telegram_error"); } } }
  private runtime(chatKey: string): Runtime {
    let r = this.runtimes.get(chatKey);
    if (!r) {
      let state = this.store.get(chatKey);
      if (!state) {
        state = { defaultCwd: this.config.defaultCwd, updatedAt: new Date().toISOString() };
        const parentKey = parentChatKey(chatKey);
        const parent = parentKey ? this.runtimes.get(parentKey)?.state ?? this.store.get(parentKey) : undefined;
        if (parent) for (const field of ["locale", "preferredModel", "preferredEffort", "preferredMode", "apiPreferredModel", "apiPreferredEffort"] as const) {
          // Copy only initial preferences, never session ownership or cwd.
          Object.assign(state, parent[field] !== undefined ? { [field]: parent[field] } : {});
        }
      }
      r = { state, taskQueue: [], queuePaused: false, guard: new ToolLoopGuard(), archiveTurn: true, idleMs: 0, inputRevision: ++this.nextInputRevision, loaded: false, options: [], version: 0, sessionEpoch: 0, archiveOrigin: "interactive", contextWarnTier: 0, availableCommands: new Map(), commandsReady: false, commandsWaiters: new Set(), sessionAllowedPermissions: new Set(), consecutivePermissionDenies: 0, modeRevision: 0, tracker: new TurnTracker((turn, start) => {
        if (start) {
          r!.guard = new ToolLoopGuard();
          this.background(turn.sessionId)?.startTurn(turn.turnId);
          this.watch.track(turn.sessionId); this.watch.setBusy(turn.sessionId, this.busy(r!));
        }
        this.emit({ kind: start ? "turn-start" : "turn-update", chatKey, turn });
      }, (turn, outcome) => {
        r!.idleMs = 0;
        const origin = r!.archiveOrigin;
        const hadToolCalls = turn.completedTools > 0 || turn.failedTools > 0 || turn.cancelledTools > 0 || turn.activeTools.size > 0 || !!turn.activeToolsOverflow;
        this.watch.finish(turn.sessionId);
        this.invalidateApprovals(chatKey, { code: "ended" });
        this.invalidateQuestions(chatKey, { code: "ended" });
        turn.pendingApprovals.clear(); turn.pendingQuestions.clear(); turn.activeTools.clear();
        if (outcome === "completed" || (outcome === "cancelled" && turn.cancelConfirmed && !turn.loopAborted &&
          !turn.failureKind && this.userCancelledTurns.has(turn) && !this.recoveryCancelledTurns.has(turn)))
          this.backgroundTasks.get(turn.sessionId)?.endTurn(turn.turnId);
        this.recovery.settled(chatKey, turn, outcome);
        if (r!.compactFlushPending?.turn === turn) r!.compactFlushPending.outcome = outcome;
        if (r!.archiveTurn) this.archive(chatKey, "assistant", outcome === "completed" ? "message" : "partial", extractOutboundFiles(extractSkillProposalDirectives(turnText(turn)).text).text, turn.sessionId, origin);
        this.emit({ kind: "turn-end", chatKey, turn, outcome });
        if (this.backendCapabilities().providerFallback && origin === "interactive" && this.provider === "subscription" && this.config.geminiFallbackApiKey &&
          turn.failureKind === "rate_limited" && !turn.loopAborted && !turn.canceling && !this.stopping) {
          const input = r!.turnInput;
          if (!hadToolCalls && turn.steerCount === 0 && input?.revision === r!.inputRevision) {
            this.pruneFailedInputs();
            this.failedInputs.set(chatKey, { ...input, expiresAt: Date.now() + 15 * 60_000 });
            this.pruneFailedInputs();
          }
          r!.rateLimitRevision = r!.inputRevision;
          this.emit({ kind: "rate-limit-detected", chatKey, hadToolCalls, revision: r!.inputRevision });
        }
        r!.turnInput = undefined;
        if (origin === "interactive") {
          try { recordSkillUsage(this.memoryOptions(), { skills: [...turn.usedSkills], explicitSkills: [...turn.explicitSkills],
            channel: "telegram", waitForLock: false, hadFailure: outcome !== "completed" || turn.failedTools > 0 }); } catch { /* Best-effort observation. */ }
          if (outcome === "completed") this.nudgeSkill(chatKey, turn);
        }
        if (outcome === "completed") this.warnContext(chatKey, turn.sessionId);
        if (outcome !== "completed" || turn.loopAborted) this.pauseQueue(chatKey, r!);
        else this.scheduleQueue(chatKey, r!);
      }) };
      this.runtimes.set(chatKey, r);
    }
    return r;
  }
  memoryOptions(): MemoryOptions {
    return {
      ...(this.config.knowledgeRoot ? { knowledgeRoot: this.config.knowledgeRoot } : {}),
      ...(this.config.knowledgeSkills !== undefined ? { knowledgeSkills: [...this.config.knowledgeSkills] } : {}),
      ...(this.config.knowledgeInbox ? { knowledgeInbox: this.config.knowledgeInbox } : {}),
      ...(this.config.wandaHome ? { wandaHome: this.config.wandaHome } : {}),
      ...(this.config.sharedContextEnabled !== undefined ? { sharedContextEnabled: this.config.sharedContextEnabled } : {}),
      ...(this.config.rosterEnabled !== undefined ? { rosterEnabled: this.config.rosterEnabled } : {}),
      defaultCwd: this.config.defaultCwd, allowedRoots: [...this.config.allowedCwdRoots], stateFile: this.config.stateFile,
    };
  }
  private archive(chatKey: string, role: "user" | "assistant", kind: "message" | "async" | "partial", text: string, sessionId?: string, origin: HistoryOrigin = "interactive"): void {
    const state = this.runtimes.get(chatKey)?.state;
    appendHistory({ ...this.memoryOptions(), historyArchiveEnabled: this.config.historyArchiveEnabled ?? true }, {
      role, kind, origin, text, chatKey, threadId: parseChatKey(chatKey).threadId,
      sessionId: sessionId ?? state?.activeSessionId, cwd: state?.activeSessionCwd,
    });
  }
  private nudgeSkill(chatKey: string, turn: ActiveTurn): void {
    const r = this.runtimes.get(chatKey), min = this.config.skillNudgeMinTools ?? 6;
    if (!min || !r?.loaded || r.state.activeSessionId !== turn.sessionId || extractSkillProposalDirectives(turnText(turn)).proposalIds.length > 0) return;
    const skillName = [...turn.explicitSkills, ...turn.usedSkills].find(name => name !== "skill-manager");
    const reason = skillName && turn.failedTools >= 1 ? "skill_friction" :
      turn.completedTools >= min && turn.failedTools >= 1 ? "complex_recovery" :
      turn.completedTools >= Math.max(min + 4, 10) ? "complex_workflow" : undefined;
    if (!reason) return;
    const selected = reason === "skill_friction" ? skillName : undefined;
    const now = Date.now();
    if (r.lastSkillNudgeAt !== undefined && now - r.lastSkillNudgeAt < 30 * 60 * 1000 &&
      !(reason === "skill_friction" && selected !== r.lastSkillNudgeSkill)) return;
    r.lastSkillNudgeAt = now; r.lastSkillNudgeSkill = selected;
    this.emit({ kind: "skill-nudge", chatKey, sessionId: turn.sessionId, reason,
      ...(selected ? { skillName: selected } : {}), completedTools: turn.completedTools, failedTools: turn.failedTools });
  }
  private warnContext(chatKey: string, sessionId: string): void {
    const r = this.runtimes.get(chatKey), warn = this.config.contextWarnPercent ?? 75;
    if (!warn || !r?.contextUsage || r.state.activeSessionId !== sessionId) return;
    const { used, size } = r.contextUsage, percent = used / size * 100;
    const tier = warn < 90 && percent >= 90 ? 2 : percent >= warn ? 1 : 0;
    if (tier > r.contextWarnTier) {
      r.contextWarnTier = tier;
      this.emit({ kind: "context-warning", chatKey, sessionId, tier: tier as 1 | 2, usage: { used, size, percent } });
    }
  }
  private findSession(id: string): [string, Runtime] | undefined {
    return [...this.runtimes].find(([, r]) => r.loaded && r.state.activeSessionId === id);
  }
  private busy(r: Runtime): boolean {
    return !!((this.backendKind() === "agy" && r.state.activeSessionId && this.backgroundTasks.get(r.state.activeSessionId)?.size) || r.tracker.activeTurn?.activeToolsOverflow || r.tracker.activeTurn?.activeTools.size || r.tracker.activeTurn?.pendingApprovals.size || r.tracker.activeTurn?.pendingQuestions.size);
  }
  private recoveryRuntime(chatKey: string, id: string): Runtime | undefined {
    const r = this.runtimes.get(chatKey);
    if (this.stopping || this.queues.has(chatKey) || !r?.loaded || r.state.activeSessionId !== id || this.busy(r) || this.asyncOutput.hasActiveTools(chatKey, id) ||
      this.interactions.hasForegroundPending(chatKey)) return;
    return r;
  }
  // Invalidate synchronously, before queued controls, downloads or other awaits.
  userInput(chatKey: string): void {
    const r = this.runtimes.get(chatKey);
    if (r) { r.compactFlushPending = undefined; r.idleMs = 0; r.inputRevision = ++this.nextInputRevision; r.consecutivePermissionDenies = 0; }
    this.failedInputs.delete(chatKey);
    this.recovery.invalidate(chatKey, r?.state.activeSessionId);
  }
  private clearMetadata(r: Runtime): void {
    if (r.state.activeSessionId) this.backgroundTasks.delete(r.state.activeSessionId);
    r.compactFlushPending = undefined;
    r.idleMs = 0;
    r.lastSkillNudgeAt = undefined; r.lastSkillNudgeSkill = undefined;
    r.skillSnapshot = undefined; r.skillSnapshotPending = undefined; r.sessionEpoch++;
    r.instructionsInFlight = undefined;
    r.contextWarnTier = 0; r.contextUsage = undefined; r.lastTurnUsage = undefined; r.availableCommands = new Map();
    r.commandsReady = false;
    r.sessionAllowedPermissions.clear();
    r.consecutivePermissionDenies = 0;
    r.modeRevision++;
    for (const done of [...r.commandsWaiters]) done();
  }
  private waitForCommands(r: Runtime, timeoutMs = 500): Promise<void> {
    if (r.commandsReady || !r.loaded || this.stopping) return Promise.resolve();
    return new Promise<void>(resolve => {
      const done = () => { clearTimeout(timer); r.commandsWaiters.delete(done); resolve(); };
      const timer = setTimeout(done, timeoutMs);
      timer.unref();
      r.commandsWaiters.add(done);
    });
  }
  private metadata(r: Runtime, update: SessionUpdate): void {
    if (update.sessionUpdate === "usage_update") {
      const { used, size } = update;
      if (typeof used === "number" && Number.isFinite(used) && used >= 0 &&
        typeof size === "number" && Number.isFinite(size) && size > 0) {
        r.contextUsage = { used, size };
        if (used / size * 100 <= Math.max(0, (this.config.contextWarnPercent ?? 75) - 10)) r.contextWarnTier = 0;
      }
    }
    if (update.sessionUpdate === "available_commands_update" && Array.isArray(update.availableCommands)) {
      const commands = new Map<string, AvailableCommand>();
      for (const command of update.availableCommands) {
        if (!command || typeof command !== "object") continue;
        const { name, description } = command as { name?: unknown; description?: unknown };
        if (typeof name !== "string" || !/^[A-Za-z][A-Za-z0-9_-]*$/.test(name) || commands.has(name.toLowerCase())) continue;
        // Redact before truncation too: cutting a quoted credential could otherwise expose its prefix.
        const clean = typeof description === "string"
          ? redact(description.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").trim()).slice(0, 120) : "";
        commands.set(name.toLowerCase(), { name, ...(clean ? { description: clean } : {}) });
      }
      r.availableCommands = commands;
      r.commandsReady = true;
      for (const done of [...r.commandsWaiters]) done();
    }
  }
  private control<T>(chatKey: string, action: () => Promise<T>): Promise<T> {
    if (this.switching) return Promise.reject(new UiError(UiErrorCode.ProviderSwitching));
    const previous = this.queues.get(chatKey) ?? Promise.resolve();
    const job = previous.catch(() => {}).then(() => {
      if (this.stopping) throw new UiError(UiErrorCode.Stopping);
      return action();
    });
    this.queues.set(chatKey, job);
    void job.finally(() => {
      if (this.queues.get(chatKey) === job) this.queues.delete(chatKey);
      this.pruneGenerations();
    }).catch(() => {});
    return job;
  }
  private save(chatKey: string, r: Runtime): void {
    r.state.updatedAt = new Date().toISOString(); this.store.set(chatKey, r.state);
  }
  private cwd(path: string): string { return validateCwd(path, this.config.allowedCwdRoots, this.config.stateFile); }
  locale(chatKey: string): Locale {
    return resolveLocale(undefined, this.config.locale ?? "auto", this.runtime(chatKey).state.locale);
  }
  setLocale(chatKey: string, locale: Locale): void {
    const r = this.runtime(chatKey);
    const resolved = resolveLocale(locale, this.config.locale ?? "auto");
    if (r.state.locale === resolved) return;
    const previous = r.state;
    r.state = { ...previous, locale: resolved };
    try { this.save(chatKey, r); } catch (error) { r.state = previous; throw error; }
  }
  snapshot(chatKey: string) {
    const r = this.runtime(chatKey);
    const sessionStatus: "running" | "hibernated" | "none" = r.loaded ? "running" :
      r.state.activeSessionId && this.ownsSession(r) ? "hibernated" : "none";
    return { state: { ...r.state }, options: r.options, version: r.version, turn: r.tracker.activeTurn, loaded: r.loaded, sessionStatus,
      contextUsage: r.contextUsage ? { ...r.contextUsage } : undefined, lastTurnUsage: r.lastTurnUsage,
      availableCommands: new Set([...r.availableCommands.values()].map(command => command.name)),
      availableCommandList: [...r.availableCommands.values()].map(command => ({ ...command })) };
  }
  async getSessionStats(chatKey: string, options?: { signal?: AbortSignal }): Promise<SessionUsageStats | undefined> {
    // Protect client ownership across awaits without occupying the control queue or resetting idle timers.
    this.readOnlyInFlight++;
    try {
      const gen = this.generation(chatKey);
      await this.queues.get(chatKey)?.catch(() => {});
      const r = this.runtimes.get(chatKey);
      if (this.stopping || this.switching || this.generation(chatKey) !== gen ||
        this.backendCapabilities().usageQuery !== "session_stats" || !r?.loaded || !r.state.activeSessionId) return undefined;
      const client = this.client;
      if (!client.getSessionStats) throw new UiError(UiErrorCode.UnsupportedOption);
      const sessionId = r.state.activeSessionId, epoch = r.sessionEpoch;
      const stale = () => this.generation(chatKey) !== gen || !r.loaded || r.sessionEpoch !== epoch || r.state.activeSessionId !== sessionId;
      try {
        const stats = await client.getSessionStats(sessionId, options);
        return stale() ? undefined : stats;
      } catch (error) {
        // Hibernation/deletion may close the queried process while this read-only RPC is pending.
        if (stale()) return undefined;
        throw error;
      }
    } finally { this.readOnlyInFlight--; }
  }
  ensureSession(chatKey: string): Promise<void> { return this.guarded(chatKey, gen => this.ensure(this.runtime(chatKey), chatKey, gen), undefined); }
  private async ensure(r: Runtime, chatKey: string, gen: number): Promise<void> {
    this.checkGeneration(chatKey, gen);
    r.idleMs = 0;
    await this.client.ensureConnected(); this.checkGeneration(chatKey, gen);
    if (r.state.activeSessionId && (r.state.activeSessionBackend ?? "agy") !== this.backendKind()) {
      delete r.state.activeSessionId; delete r.state.activeSessionCwd; delete r.state.activeSessionBackend;
      delete r.state.activeSessionProvider; delete r.state.sessionInstructionsPending;
      r.handoffPending = undefined; r.loaded = false; r.options = []; r.version++; this.clearMetadata(r);
      this.save(chatKey, r);
    }
    if ((r.state.activeSessionProvider ?? "subscription") !== this.provider) {
      r.handoffPending ??= { fromProvider: r.state.activeSessionProvider ?? "subscription", previousSessionId: r.state.activeSessionId };
      delete r.state.activeSessionId; r.loaded = false;
    }
    if (r.state.activeSessionId && this.isSessionInUse(chatKey, r.state.activeSessionId))
      throw new UiError(UiErrorCode.SessionInUse);
    if (r.loaded) return;
    const cwd = this.cwd(r.state.activeSessionCwd ?? r.state.defaultCwd);
    await this.openSession(chatKey, r, cwd, gen, r.state.activeSessionId);
    this.checkGeneration(chatKey, gen);
  }
  private async openSession(chatKey: string, r: Runtime, cwd: string, gen: number, sessionId?: string, explicitResume = false): Promise<void> {
    this.checkGeneration(chatKey, gen);
    // Reserve synchronously before the RPC await: different chat queues may resume concurrently.
    if (sessionId) {
      if (this.isSessionInUse(chatKey, sessionId)) throw new UiError(UiErrorCode.SessionInUse);
      this.resumingSessions.set(sessionId, chatKey);
    }
    const client = this.client;
    // Detached candidate doubles as the pre-adoption snapshot. Never expose a tentative
    // ID/options/metadata through r, even while replay awaits backend configuration.
    const candidate: Runtime = { ...r, state: { ...r.state }, options: structuredClone(r.options),
      contextUsage: r.contextUsage && { ...r.contextUsage }, availableCommands: new Map(r.availableCommands),
      sessionAllowedPermissions: new Set(r.sessionAllowedPermissions), commandsWaiters: new Set() };
    // Explicit /resume never re-injects first-turn instructions; lazy wake-up preserves them.
    // Clear only the candidate so a failed resume retains the original retryable state.
    if (explicitResume) delete candidate.state.sessionInstructionsPending;
    this.asyncOutput.resetSession(chatKey);
    if (r.state.activeSessionId) this.backgroundTasks.delete(r.state.activeSessionId);
    r.loaded = false; this.openingSessions++;
    try {
      const session = sessionId ? await client.resumeSession(sessionId, cwd) : await client.newSession(cwd);
      try {
        this.checkGeneration(chatKey, gen);
        if (this.isSessionInUse(chatKey, session.sessionId)) throw new UiError(UiErrorCode.SessionInUse);
        this.resumingSessions.set(session.sessionId, chatKey);
        await this.adopt(chatKey, r, candidate, session, cwd, !sessionId, gen);
      } catch (error) {
        // The original binding was never changed: failed new stays unbound, failed
        // resume retains its retryable ID. Do not release another chat's live handle.
        r.loaded = false;
        if (!this.isSessionInUse(chatKey, session.sessionId) && !this.isolatedRun(client, session.sessionId)) {
          try { await client.closeSession(session.sessionId, { timeoutMs: this.config.cancelTimeoutMs, resetOnTimeout: false }); }
          catch { /* Cleanup is scoped to this handle, never reset the shared backend. */ }
        }
        throw error;
      } finally {
        this.earlyMetadata.delete(session.sessionId);
        if (this.resumingSessions.get(session.sessionId) === chatKey) this.resumingSessions.delete(session.sessionId);
      }
    } finally {
      if (sessionId && this.resumingSessions.get(sessionId) === chatKey) this.resumingSessions.delete(sessionId);
      this.openingSessions--; if (!this.openingSessions) this.earlyMetadata.clear();
    }
  }
  private async adopt(chatKey: string, r: Runtime, candidate: Runtime,
    session: { sessionId: string; configOptions: AcpConfigOption[] }, cwd: string, isNew: boolean, gen: number): Promise<void> {
    this.checkGeneration(chatKey, gen);
    const epoch = candidate.sessionEpoch;
    this.clearMetadata(candidate);
    candidate.state.activeSessionId = session.sessionId; candidate.state.activeSessionCwd = cwd; candidate.state.activeSessionProvider = this.provider;
    candidate.state.activeSessionBackend = this.backendKind();
    if (isNew && this.sessionInstructionsEnabled) candidate.state.sessionInstructionsPending = true;
    candidate.options = session.configOptions; candidate.version++;
    // Stage replay and early metadata; loaded chats remain eligible for normal updates.
    await this.replay(candidate, chatKey, gen); this.checkGeneration(chatKey, gen);
    if (this.runtimes.get(chatKey) !== r || r.sessionEpoch !== epoch) throw new StaleChatOperation();
    for (const update of this.earlyMetadata.get(session.sessionId)?.values() ?? []) this.metadata(candidate, update);
    candidate.skillSnapshot = !isNew && this.sessionInstructionsEnabled ? snapshotBotSkills(this.memoryOptions()) : undefined;
    this.save(chatKey, candidate);
    this.checkGeneration(chatKey, gen);
    // Publish only session binding/metadata, not mutable turn/queue/input bookkeeping.
    const keys = ["state", "options", "version", "compactFlushPending", "idleMs", "lastSkillNudgeAt", "lastSkillNudgeSkill",
      "skillSnapshot", "skillSnapshotPending", "sessionEpoch", "instructionsInFlight", "contextWarnTier", "contextUsage",
      "lastTurnUsage", "availableCommands", "commandsReady", "sessionAllowedPermissions", "consecutivePermissionDenies", "modeRevision"] as const;
    Object.assign(r, Object.fromEntries(keys.map(key => [key, candidate[key]])));
    r.loaded = true; r.idleMs = 0;
    for (const done of [...r.commandsWaiters]) done();
  }
  private async replay(r: Runtime, chatKey: string, gen: number): Promise<void> {
    const model = this.provider === "gemini_api" ? r.state.apiPreferredModel ?? this.config.geminiFallbackModel ?? "gemini-4-neon" : r.state.preferredModel;
    const effort = this.provider === "gemini_api" ? r.state.apiPreferredEffort ?? this.config.geminiFallbackEffort ?? "medium" : r.state.preferredEffort;
    // Model selection changes the available thought levels; inspect the refreshed options next.
    for (const [id, value] of [["model", model], ["thought_level", effort], ["mode", r.state.preferredMode]]) {
      const option = r.options.find(o => o.id === id);
      if (value && option && option.currentValue !== value && option.options.some(o => o.value === value)) {
        const options = await this.client.setConfigOption(r.state.activeSessionId!, id!, value);
        this.checkGeneration(chatKey, gen); r.options = options; r.version++;
      }
    }
  }
  async prompt(chatKey: string, content: string | PromptContentBlock[], archiveText?: string, explicitSkill?: string): Promise<void> {
    this.userInput(chatKey);
    // Queue only session acquisition + synchronous registration, never the prompt response.
    return this.guarded(chatKey, async gen => {
      const r = this.runtime(chatKey);
      await this.ensure(r, chatKey, gen); this.checkGeneration(chatKey, gen);
      await this.dispatchPrompt(chatKey, r, content, { archiveText, explicitSkill });
    }, undefined);
  }
  promptSkillDraft(chatKey: string, expectedSessionId: string, prompt: string, archiveText: string): Promise<"started" | "busy" | "expired"> {
    return this.promptInSession(chatKey, expectedSessionId, prompt, archiveText);
  }
  promptMemory(chatKey: string, expectedSessionId: string, prompt: string): Promise<"started" | "busy" | "expired"> {
    return this.promptInSession(chatKey, expectedSessionId, prompt);
  }
  private promptInSession(chatKey: string, expectedSessionId: string, prompt: string, archiveText?: string): Promise<"started" | "busy" | "expired"> {
    const current = this.runtimes.get(chatKey) ?? (this.store.get(chatKey) ? this.runtime(chatKey) : undefined);
    if (!current || current.state.activeSessionId !== expectedSessionId || !this.ownsSession(current)) return Promise.resolve("expired");
    this.resetIdle(chatKey);
    return this.guarded(chatKey, async gen => {
      const r = this.runtimes.get(chatKey);
      if (!r || r.state.activeSessionId !== expectedSessionId || !this.ownsSession(r)) return "expired";
      if (r.tracker.activeTurn) return "busy";
      this.userInput(chatKey);
      if (!r.loaded) await this.ensure(r, chatKey, gen);
      this.checkGeneration(chatKey, gen);
      if (!r.loaded || r.state.activeSessionId !== expectedSessionId || !this.ownsSession(r)) return "expired";
      if (r.tracker.activeTurn) return "busy";
      this.startPrompt(chatKey, r, prompt, { archiveText, origin: "memory_consolidation" });
      return "started";
    }, "expired");
  }
  private startPrompt(chatKey: string, r: Runtime, content: string | PromptContentBlock[], options?: { injectInstructions?: boolean; archive?: boolean; archiveText?: string; origin?: HistoryOrigin; explicitSkill?: string; excludeHandoffUserText?: string }): ActiveTurn {
    if (r.tracker.activeTurn?.canceling) throw new UiError(UiErrorCode.Canceling);
    const images = typeof content === "string" ? 0 : content.filter(b => b.type === "image").length;
    const originalText = typeof content === "string" ? content : content.filter(b => b.type === "text").map(b => b.text).join("\n");
    const caption = images && [t("en", "imagePrompt"), t("zh", "imagePrompt")].includes(originalText) ? "" : originalText;
    const archiveText = options?.archiveText ?? [images ? images === 1 ? "[image]" : `[${images} images]` : "", caption].filter(Boolean).join("\n");
    const archive = options?.archive !== false && (options?.archiveText !== undefined ||
      !(typeof content === "string" && /^\s*\//.test(content)));
    const inputContent = typeof content === "string" ? content : content.map(block => ({ ...block }));
    if (!r.tracker.activeTurn) {
      // Cache only bounded user input, never injected instructions/history or automatic continuations.
      const bytes = typeof inputContent === "string" ? Buffer.byteLength(inputContent) : Buffer.byteLength(JSON.stringify(inputContent));
      r.turnInput = this.backendCapabilities().providerFallback && this.provider === "subscription" && !!this.config.geminiFallbackApiKey && archive &&
        (options?.origin ?? "interactive") === "interactive" && bytes <= 10 * 1024 * 1024
        ? { content: inputContent, archiveText, explicitSkill: options?.explicitSkill, revision: r.inputRevision, expiresAt: Date.now() + 15 * 60_000 } : undefined;
    }
    const handoff = !r.instructionsInFlight && options?.injectInstructions !== false ? r.handoffPending : undefined;
    const handoffText = handoff ? buildHandoff({ ...this.memoryOptions(), historyArchiveEnabled: this.config.historyArchiveEnabled }, {
      chatKey, ...handoff, toProvider: this.provider, excludeUserText: options?.excludeHandoffUserText,
    }) : undefined;
    if (handoffText) content = applySessionInstructions(content, handoffText);
    const inject = this.sessionInstructionsEnabled && options?.injectInstructions !== false && r.state.sessionInstructionsPending === true && !r.instructionsInFlight &&
      !(typeof content === "string" && /^\/compact(?:\s|$)/i.test(content));
    // Suppress duplicate deltas while an earlier pipe write is still pending. Only
    // a contiguous chain of acknowledged writes may advance the committed baseline.
    const previousSkills = r.skillSnapshotPending ?? r.skillSnapshot, epoch = r.sessionEpoch;
    const checkSkills = this.sessionInstructionsEnabled && options?.injectInstructions !== false &&
      !/^\s*(?:\/|\[System Auto-Recovery\])/.test(originalText);
    const currentSkills = inject || checkSkills ? snapshotBotSkills(this.memoryOptions()) : undefined;
    const delta = !inject && currentSkills && previousSkills ? formatSkillDeltaNotice(previousSkills, currentSkills) : undefined;
    const nextSkills = inject || !previousSkills || delta ? currentSkills : undefined;
    if (inject) {
      const { text, customSkipped, sharedUserSkipped, sharedUserTruncated, memorySkipped, memoryTruncated, topicMemorySkipped } = buildSessionInstructions({
        ...this.memoryOptions(),
        sessionCwd: r.state.activeSessionCwd ?? r.state.defaultCwd,
        threadId: parseChatKey(chatKey).threadId,
        firstUserText: originalText,
      });
      if (customSkipped) log("bot_instructions_skipped");
      if (sharedUserSkipped) log("shared_user_skipped");
      if (sharedUserTruncated) log("shared_user_truncated");
      if (memorySkipped) log("memory_skipped");
      if (memoryTruncated) log("memory_truncated");
      if (topicMemorySkipped) log("topic_memory_skipped");
      content = applySessionInstructions(content, text);
    } else if (delta) content = applySessionInstructions(content, delta);
    this.asyncOutput.flush(chatKey);
    const origin = options?.origin ?? "interactive";
    // Steering input has its own source, but cannot relabel the aggregate assistant reply.
    // Set before prompt/registration callbacks; resets, failures and cancellation keep it too.
    if (!r.tracker.activeTurn) { r.archiveOrigin = origin; r.archiveTurn = !(options?.archive === false && (originalText === MEMORY_FLUSH_PROMPT || /^\/compact(?:\s|$)/.test(originalText))); }
    const sessionId = r.state.activeSessionId!;
    const clearPendingSkills = () => { if (nextSkills && r.skillSnapshotPending === nextSkills) r.skillSnapshotPending = undefined; };
    if (nextSkills) r.skillSnapshotPending = nextSkills;
    // Reserve before prompt(): injected clients may acknowledge synchronously.
    // A steer/command without this token cannot consume or release the first write.
    const instructionToken = inject || handoff ? Symbol() : undefined;
    if (instructionToken) r.instructionsInFlight = instructionToken;
    const releaseInstructions = () => {
      if (instructionToken && r.instructionsInFlight === instructionToken) r.instructionsInFlight = undefined;
    };
    let request: ReturnType<CompatibleAgentBackend["prompt"]>;
    try {
      request = this.client.prompt(sessionId, content, { onSent: () => {
        // Resuming the same session id still requires a fresh epoch. Deleted chats
        // must never be resurrected by a late write, including after setLocale().
        const live = this.runtimes.get(chatKey) === r && r.loaded && r.sessionEpoch === epoch && r.state.activeSessionId === sessionId;
        if (live && instructionToken && r.instructionsInFlight === instructionToken) {
          releaseInstructions();
          if (inject) delete r.state.sessionInstructionsPending;
          if (handoff && r.handoffPending === handoff) r.handoffPending = undefined;
          try { this.save(chatKey, r); } catch { log("state_invalid"); }
        }
        if (nextSkills && live && r.skillSnapshot === previousSkills) r.skillSnapshot = nextSkills;
        clearPendingSkills();
      } });
    } catch (error) { releaseInstructions(); clearPendingSkills(); throw error; }
    if (archive) this.archive(chatKey, "user", "message", archiveText, undefined, origin);
    return this.trackPrompt(chatKey, r, request, options?.explicitSkill, () => { releaseInstructions(); clearPendingSkills(); });
  }
  private trackPrompt(chatKey: string, r: Runtime, request: { rpcId: RpcId; promise: Promise<PromptResult> },
    explicitSkill?: string, onFailure?: () => void): ActiveTurn {
    const { rpcId, promise } = request;
    const turn = r.tracker.register(r.state.activeSessionId!, rpcId);
    if (explicitSkill) r.tracker.recordSkills([explicitSkill], true);
    this.watch.activity(r.state.activeSessionId!, this.busy(r));
    void promise.then(result => {
      // Do not let a late response from a reset/closed turn repopulate usage.
      if (r.tracker.activeTurn === turn && result.usage !== undefined) r.lastTurnUsage = result.usage;
      const failure = this.backendKind() === "agy" && r.tracker.activeTurn === turn && result.stopReason === "end_turn"
        ? executorFailure(rawTurnText(turn)) : undefined;
      if (failure === "rate_limited") turn.failureKind = "rate_limited";
      r.tracker.settle(rpcId, failure !== undefined, result.stopReason === "cancelled");
    }, error => {
      onFailure?.();
      if (r.tracker.activeTurn === turn && error instanceof AcpRpcError) turn.failureKind = error.kind;
      r.tracker.settle(rpcId, true);
    });
    return turn;
  }

  private async dispatchPrompt(chatKey: string, r: Runtime, content: string | PromptContentBlock[],
    options?: { injectInstructions?: boolean; archive?: boolean; archiveText?: string; explicitSkill?: string }): Promise<void> {
    const previous = r.tracker.activeTurn;
    if (!previous || !this.client.steer) { this.startPrompt(chatKey, r, content, options); return; }
    if (previous.canceling) throw new UiError(UiErrorCode.Canceling);
    const gen = this.generation(chatKey), epoch = r.sessionEpoch;
    const result = await this.client.steer(r.state.activeSessionId!, content);
    this.checkGeneration(chatKey, gen);
    if (result.status === "not_delivered") throw new UiError(UiErrorCode.SteerNotDelivered);
    if (result.status === "possibly_delivered") throw new UiError(UiErrorCode.SteerUncertain);
    if (options?.archive !== false && !(typeof content === "string" && /^\s*\//.test(content))) {
      const images = typeof content === "string" ? 0 : content.filter(b => b.type === "image").length;
      const text = typeof content === "string" ? content : content.filter(b => b.type === "text").map(b => b.text).join("\n");
      this.archive(chatKey, "user", "message", options?.archiveText ??
        [images ? `[${images} image(s)]` : "", text].filter(Boolean).join("\n"));
    }
    if (result.disposition === "started") {
      if (!r.loaded || r.sessionEpoch !== epoch) throw new UiError(UiErrorCode.SteerUncertain);
      if (result.rpcId === undefined || !result.promise) throw new UiError(UiErrorCode.SteerUncertain);
      this.trackPrompt(chatKey, r, { rpcId: result.rpcId, promise: result.promise }, options?.explicitSkill);
    } else if (r.tracker.activeTurn === previous) {
      previous.steerCount++;
      if (options?.explicitSkill) r.tracker.recordSkills([options.explicitSkill], true);
      this.watch.activity(previous.sessionId, this.busy(r));
      this.emit({ kind: "turn-update", chatKey, turn: previous });
    }
  }
  async compact(chatKey: string, instructions?: string, options?: { skipFlush?: boolean; commandSuffix?: string }): Promise<CompactResult | undefined> {
    const current = this.runtimes.get(chatKey);
    if (current?.tracker.activeTurn || current?.compactFlushPending) throw new UiError(UiErrorCode.CompactBusy);
    this.userInput(chatKey);
    const admitted = await this.guarded(chatKey, async gen => {
      const r = this.runtime(chatKey);
      await this.ensure(r, chatKey, gen); this.checkGeneration(chatKey, gen);
      if (r.tracker.activeTurn || r.compactFlushPending) throw new UiError(UiErrorCode.CompactBusy);
      const compact = async () => {
        if (this.client.compact) {
          try { const result = await this.client.compact(r.state.activeSessionId!, instructions); this.scheduleQueue(chatKey, r); return result; }
          catch (error) { this.pauseQueue(chatKey, r); throw error; }
        }
        this.startPrompt(chatKey, r, "/compact" + (options?.commandSuffix ?? (instructions ? " " + instructions : "")), { injectInstructions: false, archive: false });
        return undefined;
      };
      if (options?.skipFlush || r.state.sessionInstructionsPending || !this.sessionInstructionsEnabled)
        return { result: await compact() };
      const pending: NonNullable<Runtime["compactFlushPending"]> = { epoch: r.sessionEpoch, gen };
      r.compactFlushPending = pending;
      this.emit({ kind: "notice", chatKey, code: "compactFlushing" });
      if (r.compactFlushPending !== pending || this.generation(chatKey) !== gen || !r.loaded) return { result: undefined };
      try {
        pending.turn = this.startPrompt(chatKey, r, MEMORY_FLUSH_PROMPT, { injectInstructions: false, archive: false, origin: "memory_consolidation" });
      } catch (error) { r.compactFlushPending = undefined; throw error; }
      // Return the lifecycle wrapped, not awaited: /cancel must be able to acquire control.
      const finish = r.tracker.done.then(() => this.guarded(chatKey, async () => {
        if (r.compactFlushPending !== pending || r.sessionEpoch !== pending.epoch || this.generation(chatKey) !== gen || !r.loaded) return undefined;
        r.compactFlushPending = undefined;
        if (pending.outcome !== "completed" || pending.turn?.loopAborted || r.tracker.activeTurn) {
          this.emit({ kind: "notice", chatKey, code: "compactAborted" }); return undefined;
        }
        return compact();
      }, undefined));
      return { finish };
    }, undefined);
    return admitted && ("finish" in admitted ? admitted.finish : admitted.result);
  }
  async listNativeCommands(chatKey: string): Promise<AvailableCommand[]> {
    // Read-only, including during a turn: never invalidate guarded recovery.
    const r = this.runtime(chatKey);
    if (!r.loaded) await this.ensureSession(chatKey);
    if (!r.commandsReady) await this.waitForCommands(r);
    return [...r.availableCommands.values()].map(command => ({ ...command }));
  }
  nativeCommand(chatKey: string, text: string): Promise<boolean> {
    const name = /^\/([A-Za-z][A-Za-z0-9_-]*)(?:\s|$)/.exec(text)?.[1];
    if (!name || RESERVED_COMMANDS.has(name.toLowerCase())) return Promise.resolve(false);
    if (name.toLowerCase() === "compact") {
      const suffix = text.slice(name.length + 1), arg = suffix.trim(), flag = /^--(?:skip-flush|no-flush)(?:\s|$)/.exec(arg);
      const instructions = flag ? arg.slice(flag[0].length).trim() : arg;
      return this.compact(chatKey, instructions || undefined, { skipFlush: !!flag, commandSuffix: flag ? undefined : suffix }).then(() => true);
    }
    this.userInput(chatKey);
    return this.guarded(chatKey, async gen => {
      const r = this.runtime(chatKey); await this.ensure(r, chatKey, gen); this.checkGeneration(chatKey, gen);
      const lowered = name.toLowerCase();
      if (lowered !== "compact" && !r.commandsReady) await this.waitForCommands(r);
      this.checkGeneration(chatKey, gen);
      const canonical = r.availableCommands.get(lowered)?.name ?? (lowered === "compact" ? "compact" : undefined);
      if (!canonical) return false;
      await this.dispatchPrompt(chatKey, r, "/" + canonical + text.slice(name.length + 1), { injectInstructions: false, archive: false }); return true;
    }, false);
  }
  outboundBaseCwd(chatKey: string): string {
    const r = this.runtime(chatKey);
    return this.ownsSession(r) && r.state.activeSessionCwd ? r.state.activeSessionCwd : r.state.defaultCwd;
  }
  prepareOutboundFile(chatKey: string, rawPath: string, caption?: string, baseCwd = this.outboundBaseCwd(chatKey)): OutboundFile {
    // Read-only: no session acquisition, control queue or recovery invalidation.
    return prepareOutboundFile(rawPath, { baseCwd,
      allowedRoots: this.config.allowedCwdRoots, stateFile: this.config.stateFile, caption });
  }
  document(chatKey: string, data: Buffer, name: string, mimeType: string, caption?: string): Promise<void> {
    this.userInput(chatKey);
    return this.guarded(chatKey, async gen => {
      if (data.byteLength > 10 * 1024 * 1024) throw new UiError(UPLOAD_FAILED);
      const r = this.runtime(chatKey); await this.ensure(r, chatKey, gen); this.checkGeneration(chatKey, gen);
      if (r.tracker.activeTurn?.canceling) throw new UiError(UiErrorCode.Canceling);
      // Keep session acquisition, file placement and prompt registration in the same control transaction.
      const path = saveUpload(this.cwd(r.state.activeSessionCwd!), name, data);
      const mime = mimeType.replace(/[\x00-\x1f]/g, "").slice(0, 100);
      await this.dispatchPrompt(chatKey, r, documentPrompt(this.locale(chatKey), path, mime, data.byteLength, caption), {
        archiveText: `[file: ${basename(name.replace(/\\/g, "/"))}]` + (caption ? "\n" + caption : ""),
      });
    }, undefined);
  }
  submitBatch(chatKey: string, batch: InboundBatch): Promise<void> {
    this.userInput(chatKey);
    return this.guarded(chatKey, async gen => {
      if ([...batch.images, ...batch.documents].some(file => file.data.byteLength > 10 * 1024 * 1024) ||
        batch.images.reduce((bytes, image) => bytes + image.data.byteLength, 0) > 10 * 1024 * 1024)
        throw new UiError(UPLOAD_FAILED);
      if (!batch.images.length && !batch.documents.length && !batch.text) return;
      const r = this.runtime(chatKey); await this.ensure(r, chatKey, gen); this.checkGeneration(chatKey, gen);
      if (r.tracker.activeTurn?.canceling) throw new UiError(UiErrorCode.Canceling);
      const locale = this.locale(chatKey), parts = batch.text ? [batch.text] : [];
      for (const doc of batch.documents) {
        const path = saveUpload(this.cwd(r.state.activeSessionCwd!), doc.name, doc.data);
        const mime = doc.mimeType.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "").slice(0, 100);
        parts.push(documentPrompt(locale, path, mime, doc.data.byteLength));
      }
      const finalText = parts.join("\n\n");
      const content: string | PromptContentBlock[] = batch.images.length ? [
        ...batch.images.map(image => ({ type: "image" as const, data: image.data.toString("base64"), mimeType: image.mimeType })),
        { type: "text", text: finalText || (batch.images.length === 1 ? t(locale, "imagePrompt") : t(locale, "imagesPrompt", { count: batch.images.length })) },
      ] : finalText;
      await this.dispatchPrompt(chatKey, r, content, { archiveText: [batch.text,
        batch.images.length ? batch.images.length === 1 ? "[image]" : `[${batch.images.length} images]` : "",
        ...batch.documents.map(doc => `[file: ${basename(doc.name.replace(/\\/g, "/"))}]`),
      ].filter(Boolean).join("\n") });
    }, undefined);
  }
  cancel(chatKey: string): Promise<boolean> {
    this.userInput(chatKey);
    const r = this.runtimes.get(chatKey); if (r) this.pauseQueue(chatKey, r);
    return this.control(chatKey, () => this.cancelRuntime(chatKey, this.runtime(chatKey), "user"));
  }
  private async cancelRuntime(chatKey: string, r: Runtime, source?: "user" | "recovery"): Promise<boolean> {
    const turn = r.tracker.activeTurn;
    if (!turn) return false;
    if (source === "user") this.userCancelledTurns.add(turn);
    if (source === "recovery") this.recoveryCancelledTurns.add(turn);
    r.tracker.cancel();
    this.watch.cancel(turn.sessionId); // Arm before attempting a potentially backpressured write.
    this.invalidateApprovals(chatKey, { code: "cancelled" });
    this.invalidateQuestions(chatKey, { code: "cancelled" });
    void this.client.cancel(turn.sessionId).catch(() => {
      if (this.backendKind() === "pi") {
        this.backendDisconnected(this.client, "cancel_failed", turn.sessionId);
        void this.client.closeSession(turn.sessionId).catch(() => {});
      } else void this.client.forceReset("cancel_failed").catch(() => {});
    });
    await r.tracker.done;
    return true;
  }
  newSession(chatKey: string, path?: string, force = false): Promise<void> {
    this.userInput(chatKey);
    return this.guarded(chatKey, async gen => {
      const r = this.runtime(chatKey);
      if (r.tracker.activeTurn && !force) throw new UiError(UiErrorCode.TaskRunning);
      const cwd = this.cwd(path ?? r.state.defaultCwd);
      if (r.tracker.activeTurn) await this.cancelRuntime(chatKey, r);
      this.checkGeneration(chatKey, gen);
      await this.client.ensureConnected(); this.checkGeneration(chatKey, gen);
      await this.closeCurrent(chatKey, r, gen); this.checkGeneration(chatKey, gen);
      await this.openSession(chatKey, r, cwd, gen);
    }, undefined);
  }
  deleteChat(chatKey: string, force = false): Promise<void> {
    if (this.runtimes.get(chatKey)?.tracker.activeTurn && !force) return Promise.reject(new UiError(UiErrorCode.TaskRunning));
    const deletion = ++this.nextChatGeneration;
    this.chatGenerations.set(chatKey, deletion); this.deletingChats.set(chatKey, deletion);
    const sideDones = this.isolatedRunner.abortChatSideRuns(chatKey);
    this.userInput(chatKey);
    return this.control(chatKey, async () => {
      await Promise.allSettled(sideDones);
      const r = this.runtimes.get(chatKey);
      if (r) {
        if (r.tracker.activeTurn && !force) throw new UiError(UiErrorCode.TaskRunning);
        this.recovery.invalidate(chatKey, r.state.activeSessionId, true);
        if (r.tracker.activeTurn) await this.cancelRuntime(chatKey, r);
        this.asyncOutput.resetSession(chatKey); // Discard, never flush to a deleted topic.
        const wasLoaded = r.loaded, activeSessionId = r.state.activeSessionId;
        r.loaded = false;
        this.invalidateApprovals(chatKey, { code: "closed" });
        this.invalidateQuestions(chatKey, { code: "closed" });
        this.clearMetadata(r);
        if (activeSessionId && wasLoaded) {
          try { await this.client.closeSession(activeSessionId, { timeoutMs: this.config.cancelTimeoutMs, resetOnTimeout: false }); } catch { /* idempotent */ }
        }
        this.runtimes.delete(chatKey);
      } else this.asyncOutput.resetSession(chatKey);
      try { this.store.delete(chatKey); } catch { log("state_invalid"); }
      this.emit({ kind: "chat-deleted", chatKey });
    }).finally(() => { if (this.deletingChats.get(chatKey) === deletion) this.deletingChats.delete(chatKey); });
  }
  listQueue(chatKey: string): { items: QueuedTask[]; paused: boolean } {
    const r = this.runtimes.get(chatKey);
    return { items: r?.taskQueue.map(item => ({ ...item })) ?? [], paused: r?.queuePaused ?? false };
  }
  enqueueTask(chatKey: string, text: string): Promise<{ position: number; item?: QueuedTask } | undefined> {
    if (!text.trim() || text.length > MAX_TASK_TEXT_CHARS) return Promise.reject(new UiError(UiErrorCode.TaskTextInvalid));
    this.resetIdle(chatKey);
    return this.guarded(chatKey, async gen => {
      const r = this.runtime(chatKey);
      if (!r.tracker.activeTurn && !r.compactFlushPending && !this.recovery.isActive(chatKey) && !r.taskQueue.length && !r.queuePaused) {
        await this.ensure(r, chatKey, gen); this.checkGeneration(chatKey, gen);
        this.userInput(chatKey); this.startPrompt(chatKey, r, text);
        return { position: 0 };
      }
      if (r.taskQueue.length >= MAX_TASK_QUEUE_SIZE) throw new UiError(UiErrorCode.QueueFull);
      const item = { id: randomBytes(4).toString("hex"), text, preview: redactSecrets(text).replace(/\s+/g, " ").slice(0, 80), createdAt: Date.now() };
      r.taskQueue.push(item); this.scheduleQueue(chatKey, r);
      return { position: r.taskQueue.length, item: { ...item } };
    }, undefined);
  }
  removeQueuedTask(chatKey: string, idOrIndex: string | number): boolean {
    const r = this.runtimes.get(chatKey); if (!r) return false;
    const index = typeof idOrIndex === "number" ? idOrIndex - 1 : r.taskQueue.findIndex(item => item.id === idOrIndex);
    if (!Number.isInteger(index) || index < 0 || index >= r.taskQueue.length) return false;
    r.taskQueue.splice(index, 1); if (!r.taskQueue.length) r.queuePaused = false; this.resetIdle(chatKey); return true;
  }
  clearQueue(chatKey: string, notify = false): void {
    const r = this.runtimes.get(chatKey); if (!r) return;
    const count = r.taskQueue.length;
    r.taskQueue = []; r.queuePaused = false; r.queueDrain = undefined; this.resetIdle(chatKey);
    if (notify && count) this.emit({ kind: "notice", chatKey, code: "queueCleared", values: { count } });
  }
  resumeQueue(chatKey: string): void {
    const r = this.runtimes.get(chatKey); if (!r || this.stopping || this.switching) return;
    r.queuePaused = false; this.resetIdle(chatKey); this.scheduleQueue(chatKey, r);
  }
  private pauseQueue(chatKey: string, r: Runtime): void {
    if (!r.taskQueue.length || r.queuePaused) return;
    r.queuePaused = true;
    this.emit({ kind: "queue-paused", chatKey, count: r.taskQueue.length });
  }
  private scheduleQueue(chatKey: string, r: Runtime): void {
    const ready = () => !this.stopping && !this.switching && this.runtimes.get(chatKey) === r &&
      !r.tracker.activeTurn && !r.compactFlushPending && !this.recovery.isActive(chatKey) && !r.queuePaused && !!r.taskQueue.length;
    if (r.queueDrain || !ready()) return;
    const token = Symbol(), gen = this.generation(chatKey); r.queueDrain = token;
    setImmediate(() => {
      void this.guarded(chatKey, async () => {
        if (r.queueDrain !== token || this.generation(chatKey) !== gen || !ready()) return;
        await this.ensure(r, chatKey, gen); this.checkGeneration(chatKey, gen);
        if (r.queueDrain !== token || !ready()) return;
        const item = r.taskQueue[0]!, revision = r.inputRevision;
        this.emit({ kind: "queue-dispatched", chatKey, item: { ...item }, remaining: r.taskQueue.length - 1 });
        if (r.queueDrain !== token || !ready() || r.taskQueue[0] !== item || r.inputRevision !== revision) return;
        r.taskQueue.shift();
        try { this.userInput(chatKey); this.startPrompt(chatKey, r, item.text, { origin: "interactive" }); }
        catch (error) { r.taskQueue.unshift(item); throw error; }
      }, undefined).catch(() => this.pauseQueue(chatKey, r)).finally(() => {
        if (r.queueDrain === token) { r.queueDrain = undefined; this.scheduleQueue(chatKey, r); }
      });
    });
  }
  private async closeCurrent(chatKey: string, r: Runtime, gen: number, preserveBinding = false): Promise<void> {
    this.checkGeneration(chatKey, gen);
    this.clearQueue(chatKey, true);
    this.asyncOutput.flush(chatKey);
    this.asyncOutput.resetSession(chatKey);
    const wasLoaded = r.loaded;
    r.handoffPending = undefined;
    r.loaded = false; // Ignore late updates while session/close is in flight.
    this.invalidateApprovals(chatKey, { code: "closed" });
    this.invalidateQuestions(chatKey, { code: "closed" });
    if (r.state.activeSessionId) this.backgroundTasks.delete(r.state.activeSessionId);
    if (!preserveBinding) this.clearMetadata(r);
    if (r.state.activeSessionId && wasLoaded) {
      try { await this.client.closeSession(r.state.activeSessionId); } catch { /* already closed is idempotent */ }
    }
    this.checkGeneration(chatKey, gen);
    if (preserveBinding) return; // Keep the original retryable binding until adoption commits.
    r.loaded = false; r.options = []; r.version++;
    delete r.state.activeSessionId; delete r.state.activeSessionCwd; delete r.state.activeSessionBackend; delete r.state.sessionInstructionsPending;
    this.save(chatKey, r);
  }
  private isSessionInUse(chatKey: string, sessionId: string): boolean {
    const resuming = this.resumingSessions.get(sessionId);
    return !!this.isolatedRun(this.client, sessionId) || (resuming !== undefined && resuming !== chatKey) ||
      [...this.runtimes].some(([key, other]) => key !== chatKey && other.state.activeSessionId === sessionId && (other.state.activeSessionBackend ?? "agy") === this.backendKind() && (other.state.activeSessionProvider ?? "subscription") === this.provider) ||
      this.store.entries().some(([key, state]) => key !== chatKey && state.activeSessionId === sessionId && (state.activeSessionBackend ?? "agy") === this.backendKind() && (state.activeSessionProvider ?? "subscription") === this.provider);
  }
  resumeSession(chatKey: string, session: SessionInfo): Promise<void> {
    this.userInput(chatKey);
    return this.guarded(chatKey, async gen => {
      const r = this.runtime(chatKey);
      if (r.tracker.activeTurn) throw new UiError(UiErrorCode.ResumeWhileRunning);
      const sourceBackend = this.sessionBackends.get(session);
      if ((sourceBackend !== undefined && sourceBackend !== this.backendKind()) ||
        (sourceBackend === undefined && this.store.entries().some(([, state]) =>
          state.activeSessionId === session.sessionId && (state.activeSessionBackend ?? "agy") !== this.backendKind())))
        throw new UiError(UiErrorCode.BackendChanged);
      const source = this.sessionProviders.get(session);
      if (source !== undefined && source !== this.provider) throw new UiError(UiErrorCode.ProviderChanged);
      // Old subscription callers may supply an ID directly. API/unowned cross-provider
      // candidates must first be proven to exist in the current provider's own list.
      if (source === undefined && (this.provider === "gemini_api" ||
        (r.state.activeSessionId === session.sessionId && (r.state.activeSessionProvider ?? "subscription") !== this.provider))) {
        const candidates = await this.providerSessions(r.state.defaultCwd); this.checkGeneration(chatKey, gen);
        if (!candidates.some(candidate => candidate.sessionId === session.sessionId &&
          normalizedCwd(candidate.cwd) === normalizedCwd(session.cwd))) throw new UiError(UiErrorCode.ProviderChanged);
      }
      // A session must not be simultaneously owned by two chats.
      if (this.isSessionInUse(chatKey, session.sessionId))
        throw new UiError(UiErrorCode.SessionInUse);
      const cwd = this.cwd(session.cwd ?? r.state.defaultCwd);
      await this.client.ensureConnected(); this.checkGeneration(chatKey, gen);
      await this.closeCurrent(chatKey, r, gen, true); this.checkGeneration(chatKey, gen);
      await this.openSession(chatKey, r, cwd, gen, session.sessionId, true);
    }, undefined);
  }
  private async providerSessions(cwd: string): Promise<SessionInfo[]> {
    // Pi can scan all local headers cheaply; retain manager-level local-first/all selection.
    const provider = this.provider, sessions = await this.client.listSessions(this.backendKind() === "pi" ? undefined : cwd);
    for (const session of sessions) { this.sessionProviders.set(session, provider); this.sessionBackends.set(session, this.backendKind()); }
    return sessions;
  }
  async listSessions(chatKey: string, all = false): Promise<SessionInfo[]> {
    // Wait for existing controls without becoming control work ourselves, but fence provider switches.
    this.readOnlyInFlight++;
    try {
      await this.queues.get(chatKey)?.catch(() => {});
      if (this.stopping) throw new UiError(UiErrorCode.Stopping);
      if (this.switching) throw new UiError(UiErrorCode.ProviderSwitching);
      const cwd = this.runtime(chatKey).state.defaultCwd;
      const sessions = await this.providerSessions(cwd);
      const unique = recentUniqueSessions(sessions);
      const currentCwd = normalizedCwd(cwd);
      const local = unique.filter(s => normalizedCwd(s.cwd) === currentCwd);
      return (all || !local.length ? unique : local).slice(0, 8);
    } finally { this.readOnlyInFlight--; }
  }
  async resolveSession(chatKey: string, query: string, cached: SessionInfo[] = []): Promise<SessionInfo> {
    if (/^[1-8]$/.test(query)) {
      const selected = cached[Number(query) - 1];
      if (selected) return selected;
      throw new UiError(UiErrorCode.SessionsRequired);
    }
    const all = recentUniqueSessions(await this.control(chatKey, () => this.providerSessions(this.runtime(chatKey).state.defaultCwd)));
    const exact = all.find(s => s.sessionId === query);
    if (exact) return exact;
    const matches = query ? all.filter(s => s.sessionId.startsWith(query)) : [];
    if (matches.length !== 1) throw new UiError(UiErrorCode.SessionNotUnique);
    return matches[0]!;
  }
  setConfig(chatKey: string, id: string, value: string): Promise<void> {
    this.userInput(chatKey);
    return this.guarded(chatKey, async gen => {
      const r = this.runtime(chatKey); await this.ensure(r, chatKey, gen); this.checkGeneration(chatKey, gen);
      const option = r.options.find(o => o.id === id);
      if (!option || !option.options.some(o => o.value === value)) throw new UiError(UiErrorCode.UnsupportedOption);
      const options = await this.client.setConfigOption(r.state.activeSessionId!, id, value);
      this.checkGeneration(chatKey, gen); r.options = options; r.version++;
      if (id === "model") {
        if (this.provider === "gemini_api") r.state.apiPreferredModel = value; else r.state.preferredModel = value;
      } else if (id === "thought_level") {
        if (this.provider === "gemini_api") r.state.apiPreferredEffort = value; else r.state.preferredEffort = value;
      }
      else if (id === "mode") {
        r.state.preferredMode = value;
        r.modeRevision++;
        r.sessionAllowedPermissions.clear();
        r.consecutivePermissionDenies = 0;
        this.invalidateApprovals(chatKey, { code: "cancelled" });
      }
      this.save(chatKey, r);
    }, undefined);
  }
  resetCwd(chatKey: string): Promise<void> {
    return this.setCwd(chatKey, this.config.defaultCwd);
  }
  setCwd(chatKey: string, path: string): Promise<void> {
    this.userInput(chatKey);
    return this.control(chatKey, async () => { const r = this.runtime(chatKey); r.state.defaultCwd = this.cwd(path); this.save(chatKey, r); });
  }
  answerQuestion(chatKey: string, token: string, action: string, callbackId?: string): Promise<"submitted" | "updated" | "expired" | "invalid"> {
    return this.interactions.answerQuestion(chatKey, token, action, callbackId);
  }
  hasPendingTextQuestion(chatKey: string): boolean {
    return this.interactions.hasPendingTextQuestion(chatKey);
  }
  answerQuestionText(chatKey: string, text: string): Promise<boolean> {
    return this.interactions.answerQuestionText(chatKey, text);
  }
  private invalidateQuestions(chatKey: string, status: CardStatus, respond = true): void {
    this.interactions.invalidateQuestions(chatKey, status, respond);
  }
  approve(chatKey: string, token: string, index: number): Promise<boolean> {
    return this.interactions.approve(chatKey, token, index);
  }
  approveSession(chatKey: string, token: string): Promise<boolean> {
    return this.interactions.approveSession(chatKey, token);
  }
  private invalidateApprovals(chatKey: string, status: CardStatus, respond = true, bgTaskId?: string): void {
    this.interactions.invalidateApprovals(chatKey, status, respond, bgTaskId);
  }
  runSideQuestion(chatKey: string, question: string): Promise<IsolatedTaskResult> {
    return this.isolatedRunner.runSideQuestion(chatKey, question);
  }
  startBackgroundTask(chatKey: string, task: string): BackgroundTaskInfo {
    return this.isolatedRunner.startBackgroundTask(chatKey, task);
  }
  listBackgroundTasks(chatKey: string): BackgroundTaskInfo[] {
    return this.isolatedRunner.listBackgroundTasks(chatKey);
  }
  cancelBackgroundTask(chatKey: string, id: string): number {
    return this.isolatedRunner.cancelBackgroundTask(chatKey, id);
  }
  runIsolatedTask(options: IsolatedTaskOptions): Promise<IsolatedTaskResult> {
    return this.isolatedRunner.runIsolatedTask(options);
  }
  async dispose(): Promise<void> {
    this.stopping = true; this.asyncOutput.dispose(); this.recovery.dispose(); this.watch.dispose();
    clearInterval(this.failedInputTimer);
    clearInterval(this.idleTimer); this.idleTimer = undefined;
    for (const r of this.runtimes.values()) for (const done of [...r.commandsWaiters]) done();
    await this.isolatedRunner.dispose();
    await this.switching?.catch(() => {});
    this.failedInputs.clear(); this.backgroundTasks.clear();
    await Promise.allSettled([this.subscriptionClient.dispose(), this.disposeApiClient()]);
    for (const unsubscribes of this.clientSubscriptions.values()) for (const unsubscribe of unsubscribes) unsubscribe();
    this.clientSubscriptions.clear();
  }
}
