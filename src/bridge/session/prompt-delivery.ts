import { basename } from "node:path";
import { BackendRpcError, indexesLocalSkills, type AgentBackend, type CompactResult, type PromptContentBlock, type PromptResult, type RpcId } from "../../backend/types.js";
import { reservedCommands, t, UiError, UiErrorCode, documentPrompt } from "../../i18n.js";
import { log } from "../../logger.js";
import { CONSECUTIVE_DENY_LIMIT, isApprovalMode } from "../../policy/permission-policy.js";
import type { HistoryOrigin, HistoryReactionMetadata } from "../memory/history.js";
import { snapshotBotSkills, formatSkillDeltaNotice } from "../skills/skills.js";
import { SLASH_COMMAND } from "../slash-command.js";
import { saveUpload, UPLOAD_FAILED } from "../uploads.js";
import type { AsyncOutputBuffer } from "./async-output.js";
import type { FailedInputs } from "./failed-inputs.js";
import { buildHandoff } from "./handoff.js";
import { mountedCron } from "./runtime.js";
import { applySessionInstructions, buildSessionInstructions } from "./instructions.js";
import type { InteractionCoordinator } from "./interactions.js";
import type { SessionLifecycle } from "./lifecycle.js";
import type { SessionEnvironment, SessionRuntimes } from "./runtime.js";
import type { SessionTaskQueue } from "./task-queue.js";
import type { ActiveTurn } from "./turn-tracker.js";
import type { AvailableCommand, InboundBatch, Runtime } from "./types.js";
import type { Watch } from "./watch.js";

export const MEMORY_FLUSH_PROMPT = "[Memory Flush] Before compaction, review this session for important settled facts, decisions or user preferences not yet saved to MEMORY.md. Save only these via memory_write (or give a brief proposal if approval is needed). If nothing needs saving, briefly say so. Do not start new tasks or repeat completed work.";

interface DeliveryPorts {
  runtimes: Pick<SessionRuntimes, "get" | "acquire" | "resetIdle" | "ownsSession" | "busy" | "provider" | "save" | "markInstructionsPending" | "memoryOptions" | "locale" | "cwd">;
  lifecycle: Pick<SessionLifecycle, "ensure">;
  interactions: Pick<InteractionCoordinator, "hasForegroundPending" | "invalidateApprovals">;
  queue: Pick<SessionTaskQueue, "pause" | "schedule">;
  watch: Pick<Watch, "activity" | "cancel">;
  asyncOutput: Pick<AsyncOutputBuffer, "hasPending" | "flush">;
  failedInputs: Pick<FailedInputs, "get" | "capture">;
  userInput(key: string): void;
  archive(key: string, role: "user", kind: "message", text: string, sessionId?: string, origin?: HistoryOrigin,
    metadata?: HistoryReactionMetadata): string | undefined;
}

const compactCommand = /^\s*\/compact(?:\s|$)/i;

interface DeliveryOptions {
  compactTurn?: boolean;
  injectInstructions?: boolean;
  archive?: boolean;
  archiveText?: string;
  origin?: HistoryOrigin;
  explicitSkill?: string;
  excludeHandoffUserText?: string;
  interactiveAt?: number;
}

export function rolloverDue(lastInteractiveAt: string | undefined, at: number, idleMs = 0): boolean {
  return idleMs > 0 && !!lastInteractiveAt && at - Date.parse(lastInteractiveAt) >= idleMs;
}

function cleanMime(mime: string): string {
  return mime.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "").slice(0, 100);
}

function promptArchive(content: string | PromptContentBlock[], options?: { archive?: boolean; archiveText?: string }) {
  const images = typeof content === "string" ? 0 : content.filter(b => b.type === "image").length;
  const originalText = typeof content === "string" ? content : content.filter(b => b.type === "text").map(b => b.text).join("\n");
  const caption = images && [t("en", "imagePrompt"), t("zh", "imagePrompt"), t("zh-TW", "imagePrompt")].includes(originalText) ? "" : originalText;
  const archiveText = options?.archiveText ?? [images ? images === 1 ? "[image]" : `[${images} images]` : "", caption].filter(Boolean).join("\n");
  const command = SLASH_COMMAND.test(originalText.trimStart());
  const archive = options?.archive !== false && (options?.archiveText !== undefined || typeof content !== "string" || !command);
  return { originalText, archiveText, archive, command };
}

// Set before prompt/registration callbacks. An attached steer must not relabel the aggregate reply.
function initTurnArchive(r: Runtime, origin: HistoryOrigin, originalText: string, archive?: boolean) {
  if (r.tracker.activeTurn) return;
  r.archiveOrigin = origin;
  r.archiveTurn = !(archive === false && (originalText === MEMORY_FLUSH_PROMPT || /^\/compact(?:\s|$)/.test(originalText)));
}

export class PromptDelivery {
  constructor(private readonly env: SessionEnvironment, private readonly host: DeliveryPorts) {}
  private get instructionsEnabled() { return this.env.config.sessionInstructions !== false; }

  private rolloverBlocked(chatKey: string, r: Runtime): boolean {
    return !!(r.tracker.activeTurn || r.taskQueue.length || r.queueDrain || r.compactFlushPending ||
      r.session?.injectInFlight || r.session?.handoffInFlight || this.host.failedInputs.get(chatKey) || this.host.interactions.hasForegroundPending(chatKey) ||
      this.host.asyncOutput.hasPending(chatKey) || (r.state.activeSessionId && this.env.client().hasBackgroundWork?.(r.state.activeSessionId, true)));
  }
  private interactiveInput(chatKey: string) {
    const at = this.env.now(), r = this.host.runtimes.get(chatKey);
    // userInput invalidates retry offers and pending flushes synchronously.
    const defer = (this.env.config.sessionAutoResetIdleMs ?? 0) > 0 && r && this.rolloverBlocked(chatKey, r);
    this.host.userInput(chatKey);
    return { at, defer };
  }
  ensureInteractive(r: Runtime, chatKey: string, gen: number, at?: number): Promise<void> {
    const idle = this.env.config.sessionAutoResetIdleMs ?? 0;
    if (at === undefined || idle <= 0) return this.host.lifecycle.ensure(r, chatKey, gen);
    return this.host.lifecycle.ensure(r, chatKey, gen, undefined, () =>
      rolloverDue(r.state.lastInteractiveAt, at, idle) && !this.rolloverBlocked(chatKey, r));
  }
  private commitInteraction(chatKey: string, r: Runtime, at?: number, instructionsSent = false): void {
    // Late writes and delayed queue dispatch must not move the baseline backwards.
    if (at !== undefined && (!r.state.lastInteractiveAt || at > Date.parse(r.state.lastInteractiveAt)))
      r.state.lastInteractiveAt = new Date(at).toISOString();
    else if (!instructionsSent) return;
    try { this.host.runtimes.save(chatKey, r); } catch { log("state_invalid"); }
  }
  async prompt(chatKey: string, content: string | PromptContentBlock[], archiveText?: string, explicitSkill?: string): Promise<void> {
    const { at, defer } = this.interactiveInput(chatKey);
    // Queue only session acquisition + synchronous registration, never the prompt response.
    return this.env.controls.guarded(chatKey, async gen => {
      const r = this.host.runtimes.acquire(chatKey);
      await this.ensureInteractive(r, chatKey, gen, defer ? undefined : at); this.env.controls.checkGeneration(chatKey, gen);
      await this.dispatchPrompt(chatKey, r, content, { archiveText, explicitSkill, interactiveAt: at });
    }, undefined);
  }
  promptSkillDraft(chatKey: string, expectedSessionId: string, prompt: string, archiveText: string): Promise<"started" | "busy" | "expired"> {
    return this.promptInSession(chatKey, expectedSessionId, prompt, archiveText);
  }
  promptMemory(chatKey: string, expectedSessionId: string, prompt: string): Promise<"started" | "busy" | "expired"> {
    return this.promptInSession(chatKey, expectedSessionId, prompt);
  }
  private promptInSession(chatKey: string, expectedSessionId: string, prompt: string, archiveText?: string): Promise<"started" | "busy" | "expired"> {
    const current = this.host.runtimes.get(chatKey) ?? (this.env.store.get(chatKey) ? this.host.runtimes.acquire(chatKey) : undefined);
    if (!current || current.state.activeSessionId !== expectedSessionId || !this.host.runtimes.ownsSession(current)) return Promise.resolve("expired");
    this.host.runtimes.resetIdle(chatKey);
    return this.env.controls.guarded(chatKey, async gen => {
      const r = this.host.runtimes.get(chatKey);
      if (!r || r.state.activeSessionId !== expectedSessionId || !this.host.runtimes.ownsSession(r)) return "expired";
      if (r.tracker.activeTurn) return "busy";
      this.host.userInput(chatKey);
      if (!r.session) await this.host.lifecycle.ensure(r, chatKey, gen);
      this.env.controls.checkGeneration(chatKey, gen);
      if (!r.session || r.state.activeSessionId !== expectedSessionId || !this.host.runtimes.ownsSession(r)) return "expired";
      if (r.tracker.activeTurn) return "busy";
      const prepared = this.env.client().sanitizeInjectedContext?.(expectedSessionId, prompt) ?? prompt;
      this.startPrompt(chatKey, r, prepared, { archiveText: archiveText ?? prompt, origin: "memory_consolidation" });
      return "started";
    }, "expired");
  }
  private prepare(chatKey: string, r: Runtime, content: string | PromptContentBlock[],
    originalText: string, command: boolean, options?: DeliveryOptions) {
    const liveSession = r.session!, sessionId = r.state.activeSessionId!;
    const sanitize = (text: string) => this.env.client().sanitizeInjectedContext?.(sessionId, text) ?? text;
    const mode = liveSession.options.find(o => o.id === "mode");
    if (mode && !isApprovalMode(mode.currentValue)) throw new UiError(UiErrorCode.InvalidApprovalMode);
    const handoff = !liveSession.handoffInFlight && options?.injectInstructions !== false ? r.handoffPending : undefined;
    const handoffText = handoff ? buildHandoff({
      ...this.host.runtimes.memoryOptions(), historyArchiveEnabled: this.env.config.historyArchiveEnabled,
      now: handoff.reason === "session_rollover" ? new Date(options?.interactiveAt ?? this.env.now()) : undefined,
    }, { chatKey, ...handoff, toProvider: this.host.runtimes.provider(), excludeUserText: options?.excludeHandoffUserText }) : undefined;
    if (handoffText) content = applySessionInstructions(content, sanitize(handoffText));
    const inject = this.instructionsEnabled && options?.injectInstructions !== false && r.state.sessionInstructionsPending === true &&
      liveSession.injectInFlight?.revision !== liveSession.instructionsRevision && !(typeof content === "string" && compactCommand.test(content));
    const injectRevision = inject ? liveSession.instructionsRevision : undefined;
    // Suppress duplicate deltas while an earlier pipe write is still pending. Only
    // a contiguous chain of acknowledged writes may advance the committed baseline.
    // A fresh injection supersedes any unacknowledged baseline from before compaction.
    const previousSkills = inject ? liveSession.skillSnapshot : liveSession.skillSnapshotPending ?? liveSession.skillSnapshot;
    const epoch = r.sessionEpoch;
    const checkSkills = this.instructionsEnabled && options?.injectInstructions !== false &&
      !command;
    let nextSkills;
    if (inject) {
      const { text, customSkipped, sharedUserSkipped, sharedUserTruncated, memorySkipped, memoryTruncated, topicMemorySkipped, knowledgeIndexSkipped, skillSnapshot } = buildSessionInstructions({
        ...this.host.runtimes.memoryOptions(), captureSkillSnapshot: true, cronTools: mountedCron(this.env.config),
        indexLocalSkills: indexesLocalSkills(this.env.client().capabilities),
        sessionCwd: r.state.activeSessionCwd ?? r.state.defaultCwd,
        firstUserText: originalText,
        ...(this.env.config.channel ? { channel: this.env.config.channel } : {}),
        ...(this.env.config.channelInstructions ? { channelInstructions: this.env.config.channelInstructions } : {}),
      });
      if (customSkipped) log("bot_instructions_skipped");
      if (sharedUserSkipped) log("shared_user_skipped");
      if (sharedUserTruncated) log("shared_user_truncated");
      if (memorySkipped) log("memory_skipped");
      if (memoryTruncated) log("memory_truncated");
      if (topicMemorySkipped) log("topic_memory_skipped");
      if (knowledgeIndexSkipped) log("knowledge_index_skipped");
      nextSkills = skillSnapshot;
      const delta = previousSkills && skillSnapshot && formatSkillDeltaNotice(previousSkills, skillSnapshot);
      content = applySessionInstructions(content, sanitize(delta ? text + "\n\n" + delta : text));
    } else if (checkSkills) {
      const currentSkills = snapshotBotSkills(this.host.runtimes.memoryOptions());
      const delta = currentSkills && previousSkills ? formatSkillDeltaNotice(previousSkills, currentSkills) : undefined;
      if (!previousSkills || delta) nextSkills = currentSkills;
      if (delta) content = applySessionInstructions(content, sanitize(delta));
    }
    return { prepared: content, epoch, injectRevision, handoff, nextSkills, previousSkills };
  }

  startPrompt(chatKey: string, r: Runtime, content: string | PromptContentBlock[], options?: DeliveryOptions): ActiveTurn {
    if (r.tracker.activeTurn?.canceling) throw new UiError(UiErrorCode.Canceling);
    if (r.tracker.activeTurn && !this.env.client().capabilities.steer) throw new UiError(UiErrorCode.TurnBusy);
    const { originalText, archiveText, archive, command } = promptArchive(content, options);
    // Keep the original, not the session instructions, handoff or skill delta.
    const replayable = !r.tracker.activeTurn && archive && (options?.origin ?? "interactive") === "interactive";
    const inputContent = replayable ? (typeof content === "string" ? content : content.map(block => ({ ...block }))) : undefined;
    const liveSession = r.session!;
    const { prepared, epoch, injectRevision, handoff, nextSkills, previousSkills } =
      this.prepare(chatKey, r, content, originalText, command, options);
    this.host.asyncOutput.flush(chatKey);
    const origin = options?.origin ?? "interactive";
    initTurnArchive(r, origin, originalText, options?.archive);
    const sessionId = r.state.activeSessionId!;
    const clearPendingSkills = () => { if (nextSkills && liveSession.skillSnapshotPending === nextSkills) liveSession.skillSnapshotPending = undefined; };
    if (nextSkills) liveSession.skillSnapshotPending = nextSkills;
    // Reserve before prompt(): injected clients may acknowledge synchronously.
    // A steer/command without this token cannot consume or release the first write.
    const injectToken = injectRevision === undefined ? undefined : { token: Symbol(), revision: injectRevision };
    const handoffToken = handoff ? Symbol() : undefined;
    if (injectToken) liveSession.injectInFlight = injectToken;
    if (handoffToken) liveSession.handoffInFlight = handoffToken;
    const releaseInstructions = () => {
      const injectAcked = !!injectToken && liveSession.injectInFlight?.token === injectToken.token;
      const handoffAcked = !!handoffToken && liveSession.handoffInFlight === handoffToken;
      if (injectAcked) liveSession.injectInFlight = undefined;
      if (handoffAcked) liveSession.handoffInFlight = undefined;
      return { injectAcked, handoffAcked };
    };
    const isCompact = options?.compactTurn || (typeof content === "string" && prepared === content && compactCommand.test(content));
    const compactTurn = isCompact && !r.tracker.activeTurn && !this.env.client().compact;
    let request: ReturnType<AgentBackend["prompt"]>;
    let started: ActiveTurn | undefined;
    try {
      r.input = new AbortController();
      request = this.env.checkedClient().prompt(sessionId, prepared, { superseded: r.input.signal, onPermissionDenied: () => {
        if (started && r.tracker.activeTurn === started && r.sessionEpoch === epoch) r.tracker.permissionDenied();
      }, onPermissionAbort: () => {
        // Multiple ACP prompts may share a turn and settle in any order.
        if (started && r.tracker.activeTurn === started && r.sessionEpoch === epoch) this.permissionAbort(chatKey, r, sessionId);
      }, onSent: () => {
        // Resuming the same session id still requires a fresh epoch. Deleted chats
        // must never be resurrected by a late write, including after setLocale().
        const live = this.host.runtimes.get(chatKey) === r && r.session && r.sessionEpoch === epoch && r.state.activeSessionId === sessionId;
        const { injectAcked, handoffAcked } = releaseInstructions();
        if (live) {
          if (!isCompact) liveSession.freshSession = false;
          const consumed = injectAcked && liveSession.instructionsRevision === injectRevision;
          const handedOff = handoffAcked && r.handoffPending === handoff;
          if (consumed) delete r.state.sessionInstructionsPending;
          if (handedOff) r.handoffPending = undefined;
          if (nextSkills && liveSession.skillSnapshot === previousSkills && (!injectToken || consumed)) liveSession.skillSnapshot = nextSkills;
          this.commitInteraction(chatKey, r, options?.interactiveAt, consumed || handedOff);
        }
        clearPendingSkills();
      } });
    } catch (error) { releaseInstructions(); clearPendingSkills(); throw error; }
    if (inputContent !== undefined && !this.env.isStopping()) {
      r.interactiveInputRevision = r.inputRevision;
      this.host.failedInputs.capture({ chatKey, inputRevision: r.inputRevision, sessionId, cwd: r.state.activeSessionCwd!,
        backendKind: this.env.client().capabilities.kind, provider: this.host.runtimes.provider(), content: inputContent, archiveText, explicitSkill: options?.explicitSkill });
    }
    const userArchiveId = archive ? this.host.archive(chatKey, "user", "message", archiveText, undefined, origin) : undefined;
    started = this.trackPrompt(r, request, userArchiveId, options?.explicitSkill, () => { releaseInstructions(); clearPendingSkills(); });
    if (compactTurn) liveSession.compactTurn = started;
    return started;
  }
  private trackPrompt(r: Runtime, request: { rpcId: RpcId; promise: Promise<PromptResult> },
    userArchiveId: string | undefined, explicitSkill?: string, onFailure?: () => void): ActiveTurn {
    const { rpcId, promise } = request;
    const turn = r.tracker.register(r.state.activeSessionId!, rpcId, userArchiveId);
    if (explicitSkill) r.tracker.recordSkills([explicitSkill], true);
    this.host.watch.activity(r.state.activeSessionId!, this.host.runtimes.busy(r));
    void promise.then(result => {
      if (r.tracker.activeTurn !== turn) return;
      // Do not let a late response from a reset/closed turn repopulate usage.
      if (result.usage !== undefined && r.session) r.session.lastTurnUsage = result.usage;
      if (result.interrupted || result.stopReason !== "end_turn") turn.abnormalStop = true;
      if (result.interrupted) turn.cancelSource ??= "lifecycle";
      r.tracker.settle(rpcId, false, result.stopReason === "cancelled");
    }, error => {
      onFailure?.();
      if (r.tracker.activeTurn !== turn) return;
      if (error instanceof BackendRpcError) {
        turn.failureKind = error.kind;
        if (error.interrupted) turn.cancelSource ??= "lifecycle";
      }
      if ((error instanceof BackendRpcError && error.authenticationRequired) || (error instanceof Error && error.message === "authentication_required"))
        turn.terminationReason = "authentication_required";
      r.tracker.settle(rpcId, true);
    });
    return turn;
  }

  private permissionAbort(chatKey: string, r: Runtime, sessionId: string) {
    if (r.tracker.activeTurn?.canceling) return;
    this.host.queue.pause(chatKey, r);
    r.tracker.cancel("permission");
    this.host.interactions.invalidateApprovals(chatKey, { code: "cancelled" });
    this.host.watch.cancel(sessionId);
    this.env.emit({ kind: "notice", chatKey, code: "permissionCircuitBreak", values: { count: CONSECUTIVE_DENY_LIMIT } });
  }

  private async dispatchPrompt(chatKey: string, r: Runtime, content: string | PromptContentBlock[],
    options?: { injectInstructions?: boolean; archive?: boolean; archiveText?: string; explicitSkill?: string; interactiveAt?: number }): Promise<void> {
    const previous = r.tracker.activeTurn;
    if (previous && !this.env.client().capabilities.steer) throw new UiError(UiErrorCode.TurnBusy);
    if (previous && options?.archive !== false) r.interactiveInputRevision = r.inputRevision;
    const client = this.env.client();
    if (!previous || !client.steer) { this.startPrompt(chatKey, r, content, options); return; }
    if (previous.canceling) throw new UiError(UiErrorCode.Canceling);
    const gen = this.env.controls.generation(chatKey), epoch = r.sessionEpoch;
    const sessionId = r.state.activeSessionId!;
    let started: ActiveTurn | undefined;
    this.env.checkedClient(client);
    // The original turn can settle before the steer acknowledgement reaches this continuation.
    previous.steerAttempted = true;
    const result = await client.steer(sessionId, content, { onPermissionAbort: () => {
      if (started && r.tracker.activeTurn === started && r.sessionEpoch === epoch) this.permissionAbort(chatKey, r, sessionId);
    } });
    this.env.controls.checkGeneration(chatKey, gen);
    if (result.status === "not_delivered") throw new UiError(UiErrorCode.SteerNotDelivered);
    if (result.status === "possibly_delivered") throw new UiError(UiErrorCode.SteerUncertain);
    if (r.session && r.sessionEpoch === epoch) this.commitInteraction(chatKey, r, options?.interactiveAt);
    const { originalText, archive, archiveText } = promptArchive(content, options);
    const userArchiveId = archive ? this.host.archive(chatKey, "user", "message", archiveText) : undefined;
    if (result.disposition === "started") {
      if (!r.session || r.sessionEpoch !== epoch) throw new UiError(UiErrorCode.SteerUncertain);
      if (result.rpcId === undefined || !result.promise) throw new UiError(UiErrorCode.SteerUncertain);
      initTurnArchive(r, "interactive", originalText, options?.archive);
      started = this.trackPrompt(r, { rpcId: result.rpcId, promise: result.promise }, userArchiveId, options?.explicitSkill);
    } else if (r.tracker.activeTurn === previous) {
      previous.steerCount++;
      if (options?.explicitSkill) r.tracker.recordSkills([options.explicitSkill], true);
      this.host.watch.activity(previous.sessionId, this.host.runtimes.busy(r));
      this.env.emit({ kind: "turn-update", chatKey, turn: previous });
    }
  }
  async compact(chatKey: string, instructions?: string, options?: { skipFlush?: boolean; commandSuffix?: string }): Promise<CompactResult | undefined> {
    const current = this.host.runtimes.get(chatKey);
    if (current?.tracker.activeTurn || current?.compactFlushPending) throw new UiError(UiErrorCode.CompactBusy);
    this.host.userInput(chatKey);
    const admitted = await this.env.controls.guarded(chatKey, async gen => {
      const r = this.host.runtimes.acquire(chatKey);
      await this.host.lifecycle.ensure(r, chatKey, gen); this.env.controls.checkGeneration(chatKey, gen);
      if (r.tracker.activeTurn || r.compactFlushPending) throw new UiError(UiErrorCode.CompactBusy);
      const compact = async () => {
        const client = this.env.checkedClient();
        if (client.compact) {
          const expectedSessionId = r.state.activeSessionId!, expectedEpoch = r.sessionEpoch;
          try {
            const result = await client.compact(expectedSessionId, instructions);
            if (!result.skippedReason) this.host.runtimes.markInstructionsPending(chatKey, r, { expectedEpoch, expectedSessionId });
            this.host.queue.schedule(chatKey, r);
            return result;
          } catch (error) { this.host.queue.pause(chatKey, r); throw error; }
        }
        this.startPrompt(chatKey, r, "/compact" + (options?.commandSuffix ?? (instructions ? " " + instructions : "")), { injectInstructions: false, archive: false, compactTurn: true });
        return undefined;
      };
      if (options?.skipFlush || r.session?.freshSession || !this.instructionsEnabled)
        return { result: await compact() };
      const pending: NonNullable<Runtime["compactFlushPending"]> = { epoch: r.sessionEpoch, gen };
      r.compactFlushPending = pending;
      this.env.emit({ kind: "notice", chatKey, code: "compactFlushing" });
      if (r.compactFlushPending !== pending || this.env.controls.generation(chatKey) !== gen || !r.session) return { result: undefined };
      try {
        pending.turn = this.startPrompt(chatKey, r, MEMORY_FLUSH_PROMPT, { injectInstructions: false, archive: false, origin: "memory_consolidation" });
      } catch (error) { r.compactFlushPending = undefined; throw error; }
      // Return the lifecycle wrapped, not awaited: /cancel must be able to acquire control.
      const finish = r.tracker.done.then(() => this.env.controls.guarded(chatKey, async () => {
        if (r.compactFlushPending !== pending || r.sessionEpoch !== pending.epoch || this.env.controls.generation(chatKey) !== gen || !r.session) return undefined;
        r.compactFlushPending = undefined;
        if (pending.outcome !== "completed" || pending.turn?.loopAborted || r.tracker.activeTurn) {
          this.env.emit({ kind: "notice", chatKey, code: "compactAborted" }); return undefined;
        }
        return compact();
      }, undefined));
      return { finish };
    }, undefined);
    return admitted && ("finish" in admitted ? admitted.finish : admitted.result);
  }
  async listNativeCommands(chatKey: string): Promise<AvailableCommand[]> {
    // Read-only, including during a turn: leave the active turn untouched.
    const r = this.host.runtimes.acquire(chatKey);
    if (!r.session) await this.env.controls.guarded(chatKey, gen => this.host.lifecycle.ensure(r, chatKey, gen), undefined);
    if (!r.session?.commandsReady) await this.waitForCommands(r);
    return [...r.session?.availableCommands.values() ?? []].map(command => ({ ...command }));
  }
  nativeCommand(chatKey: string, text: string): Promise<boolean> {
    const name = /^\/([A-Za-z][A-Za-z0-9_-]*)(?:\s|$)/.exec(text)?.[1];
    if (!name || (name.toLowerCase() !== "compact" && reservedCommands.has(name.toLowerCase()))) return Promise.resolve(false);
    if (name.toLowerCase() === "compact") {
      const suffix = text.slice(name.length + 1), arg = suffix.trim(), flag = /^--(?:skip-flush|no-flush)(?:\s|$)/.exec(arg);
      const instructions = flag ? arg.slice(flag[0].length).trim() : arg;
      return this.compact(chatKey, instructions || undefined, { skipFlush: !!flag, commandSuffix: flag ? undefined : suffix }).then(() => true);
    }
    this.host.userInput(chatKey);
    return this.env.controls.guarded(chatKey, async gen => {
      const r = this.host.runtimes.acquire(chatKey); await this.host.lifecycle.ensure(r, chatKey, gen); this.env.controls.checkGeneration(chatKey, gen);
      const lowered = name.toLowerCase();
      if (lowered !== "compact" && !r.session?.commandsReady) await this.waitForCommands(r);
      this.env.controls.checkGeneration(chatKey, gen);
      const canonical = r.session?.availableCommands.get(lowered)?.name ?? (lowered === "compact" ? "compact" : undefined);
      if (!canonical) return false;
      await this.dispatchPrompt(chatKey, r, "/" + canonical + text.slice(name.length + 1), { injectInstructions: false, archive: false }); return true;
    }, false);
  }
  private waitForCommands(r: Runtime, timeoutMs = 500): Promise<void> {
    const live = r.session;
    if (!live || live.commandsReady || this.env.isStopping()) return Promise.resolve();
    return new Promise(resolve => {
      const done = () => { clearTimeout(timer); live.commandsWaiters.delete(done); resolve(); };
      const timer = setTimeout(done, timeoutMs).unref();
      live.commandsWaiters.add(done);
    });
  }
  submitBatch(chatKey: string, batch: InboundBatch): Promise<void> {
    const { at, defer } = this.interactiveInput(chatKey);
    return this.env.controls.guarded(chatKey, async gen => {
      if ([...batch.images, ...batch.documents].some(file => file.data.byteLength > 10 * 1024 * 1024) ||
        batch.images.reduce((bytes, image) => bytes + image.data.byteLength, 0) > 10 * 1024 * 1024)
        throw new UiError(UPLOAD_FAILED);
      const r = this.host.runtimes.acquire(chatKey); await this.ensureInteractive(r, chatKey, gen, defer ? undefined : at); this.env.controls.checkGeneration(chatKey, gen);
      if (r.tracker.activeTurn?.canceling) throw new UiError(UiErrorCode.Canceling);
      const locale = this.host.runtimes.locale(chatKey), singleDoc = batch.documents.length === 1 && !batch.images.length;
      const parts = batch.text && !singleDoc ? [batch.text] : [];
      for (const doc of batch.documents) {
        const path = saveUpload(this.host.runtimes.cwd(r.state.activeSessionCwd!), doc.name, doc.data, this.env.config.uploadDirName);
        const mime = cleanMime(doc.mimeType);
        parts.push(documentPrompt(locale, path, mime, doc.data.byteLength, singleDoc ? batch.text : undefined));
      }
      const finalText = parts.join("\n\n");
      const content: string | PromptContentBlock[] = batch.images.length ? [
        ...batch.images.map(image => ({ type: "image" as const, data: image.data.toString("base64"), mimeType: image.mimeType })),
        { type: "text", text: finalText || (batch.images.length === 1 ? t(locale, "imagePrompt") : t(locale, "imagesPrompt", { count: batch.images.length })) },
      ] : finalText;
      const single = batch.images.length + batch.documents.length === 1;
      await this.dispatchPrompt(chatKey, r, content, { interactiveAt: at, archiveText: [single ? undefined : batch.text,
        batch.images.length ? batch.images.length === 1 ? "[image]" : `[${batch.images.length} images]` : "",
        ...batch.documents.map(doc => `[file: ${basename(doc.name.replace(/\\/g, "/"))}]`), single ? batch.text : undefined,
      ].filter(Boolean).join("\n") });
    }, undefined);
  }
}
