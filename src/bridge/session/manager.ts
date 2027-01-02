import { SANDBOXED_FS_MCP_SERVER_NAME } from "../../policy/sandboxed-fs-tools.js";
import { capabilityDenial, CapabilityPolicyError, normalizeCapabilityPolicy, requiredSecurityCapabilities,
  serializeCapabilityPolicy, validateCapabilityPolicy } from "../../policy/capability-policy.js";
import { normalizeDeclaredReadOnlyTools } from "../../backend/replay-risk.js";
import { BackendEvents } from "./backend-events.js";
import { SessionRuntimes, sessionManagerOptions, type SessionEnvironment, type SessionManagerOptions } from "./runtime.js";
export { sessionManagerOptions, type SessionManagerOptions } from "./runtime.js";
import { PromptDelivery, rolloverDue } from "./prompt-delivery.js";
export { MEMORY_FLUSH_PROMPT } from "./prompt-delivery.js";
import { TurnCompletion } from "./turn-completion.js";
import {
  capabilitiesFor, providerDefaultsFor,
  type AgentBackendKind, type CompactResult, type AgentBackend, type AcpConfigOption, type ModelSelection,
  type PromptContentBlock,
  type SessionInfo, type SessionUsageStats,
} from "../../backend/types.js";
import { confirmedSelection } from "../../backend/model-selection.js";
import { providerFallback } from "../../config.js";
import { inheritedSessionOptions } from "./session-options.js";
import { Watch } from "./watch.js";
import { log } from "../../logger.js";
import { sessionBackend, StateStore, type ChatState, type FrontendProvider } from "../state-store.js";
import { FailedInputs, type FailedInput } from "./failed-inputs.js";
import { eventTurn, type CancelSource } from "./turn-tracker.js";
import { UiError, UiErrorCode, type Locale } from "../../i18n.js";
import { parseNonInteractiveOutput } from "../agent-output.js";
import { prepareOutboundFile, type OutboundFile } from "../outbound-files.js";
import type { MemoryOptions } from "../memory/memory.js";
import { AsyncOutputBuffer } from "./async-output.js";
import { InteractionCoordinator } from "./interactions.js";
import { SideTasks } from "./side-tasks.js";
import { IsolatedRunner, type IsolatedTaskOptions } from "./isolated-runner.js";
import { ChatControl } from "./chat-control.js";
import { SessionLifecycle } from "./lifecycle.js";
import { SessionTaskQueue } from "./task-queue.js";
import {
  detachSession, StaleChatOperation, type BackgroundTaskInfo, type IsolatedTaskResult,
  type AvailableCommand, type BridgeEvent, type InboundBatch, type QueuedTask, type Runtime,
} from "./types.js";
export type { PendingQuestion } from "./questions.js";
export type { PendingApproval, BackgroundTaskInfo, IsolatedTaskResult } from "./types.js";
export type { IsolatedTaskOptions } from "./isolated-runner.js";
export { MAX_TASK_QUEUE_SIZE, MAX_TASK_TEXT_CHARS, type AvailableCommand, type BridgeEvent, type InboundBatch, type QueuedTask } from "./types.js";

const MAX_CONCURRENT_WARMUPS = 3;
const WARMUP_ROLLOVER_MARGIN_MS = 60_000;

export class SessionManager {
  private readonly warmupJobs = new Map<string, Promise<void>>();
  private readonly controls = new ChatControl({
    hasRuntime: key => this.runtimes.has(key),
    isSwitching: () => !!this.switching,
    isStopping: () => this.stopping,
  });
  private readonly runtimes: SessionRuntimes;
  private readonly events: BackendEvents;
  private readOnlyInFlight = 0;
  private readonly interactions: InteractionCoordinator;
  private readonly isolatedRunner: IsolatedRunner;
  private readonly sideTasks: SideTasks;
  private readonly taskQueue: SessionTaskQueue;
  private readonly lifecycle: SessionLifecycle;
  private readonly listeners = new Map<(event: BridgeEvent) => void, () => void>();
  private readonly watch: Watch;
  private readonly asyncOutput: AsyncOutputBuffer;
  private stopping = false;
  private readonly delivery: PromptDelivery;
  private get provider() { return this.runtimes.provider(); }
  supportsProviders() { return !!this.subscriptionClient.providerControl; }
  private switching?: Promise<boolean>;
  private readonly failedInputs = new FailedInputs();
  private readonly completion: TurnCompletion;
  private now: () => number;
  get client(): AgentBackend { return this.subscriptionClient.providerControl?.current ?? this.subscriptionClient; }
  activeProvider(): FrontendProvider { return this.provider; }
  providerPreferences(state: ChatState | undefined, provider = this.activeProvider()) {
    return this.runtimes.providerPreferences(state, provider);
  }
  recoveryTarget() { return this.subscriptionClient.providerControl?.recoveryTarget?.(); }
  backendKind(): AgentBackendKind { return this.backendCapabilities().kind; }
  backendCapabilities() { return capabilitiesFor(this.subscriptionClient.capabilities); }
  private readonly config: SessionManagerOptions;
  constructor(readonly subscriptionClient: AgentBackend, private store: StateStore, options: SessionManagerOptions) {
    // Headless callers may pass a structurally wider object than the production launcher.
    const config = this.config = sessionManagerOptions(options);
    config.capabilityPolicy ??= normalizeCapabilityPolicy(subscriptionClient.capabilityPolicy);
    const readOnlyTools = normalizeDeclaredReadOnlyTools(options.readOnlyTools, config.capabilityPolicy);
    const policy = config.capabilityPolicy, expected = serializeCapabilityPolicy(policy);
    const checkedClient = (client = this.client) => {
      if (policy) validateCapabilityPolicy(client.capabilities, policy);
      if (policy && policy.failClosed !== false) {
        let bound: string | undefined;
        try {
          const actual = client.capabilityPolicy;
          bound = actual === policy ? expected : serializeCapabilityPolicy(actual);
        } catch { /* An unreadable policy is not proof of enforcement. */ }
        if (bound !== expected) throw new CapabilityPolicyError("unsupported_capability", client.capabilities.kind,
          requiredSecurityCapabilities(policy).map(capability => ({ capability, level: "unsupported" })));
      }
      return client;
    };
    const bindPolicy = (client: AgentBackend) => {
      if (!policy) return;
      validateCapabilityPolicy(client.capabilities, policy);
      client.configureCapabilityPolicy?.(policy);
      checkedClient(client);
    };
    bindPolicy(subscriptionClient);
    this.now = config.now ?? Date.now;
    this.asyncOutput = new AsyncOutputBuffer({
      onOutput: (chatKey, sessionId, text) => {
        this.runtimes.resetIdle(chatKey);
        const { outbound, deliveryText } = parseNonInteractiveOutput(text);
        this.completion.archive(chatKey, "assistant", "async", outbound.text, sessionId);
        if (deliveryText.trim()) this.emit({ kind: "async-output", chatKey, text: deliveryText });
      },
      onTyping: chatKey => this.emit({ kind: "async-typing", chatKey }),
    }, config.asyncOutput);
    this.watch = new Watch({ cancelTimeoutMs: config.cancelTimeoutMs, quietNoticeMs: config.quietNoticeMs,
      onTimeout: id => this.resetAfterCancel(id, "cancel_timeout"),
      onQuiet: id => { const match = this.runtimes.findSession(id); if (match) this.emit({ kind: "notice", chatKey: match[0],
        code: "quietNotice" }); },
    });
    const env: SessionEnvironment = {
      config, store, controls: this.controls, now: () => this.now(), client: () => this.client, checkedClient,
      // A policy requests a mount; only the current session process can confirm it succeeded.
      hasSandboxedFsTool: (id, name) => {
        if (!policy?.filesystem || capabilityDenial(policy, { name, mcpServer: SANDBOXED_FS_MCP_SERVER_NAME })) return false;
        try { return this.client.hasSandboxedFs?.(id) === true; }
        catch { return false; } // A failed probe must not drop the tool event.
      },
      isStopping: () => this.stopping, isSwitching: () => !!this.switching, emit: event => this.emit(event),
    };
    const userInput = (key: string) => this.userInput(key);
    const defaults = providerDefaultsFor(subscriptionClient, providerFallback(options));
    const runtimes = this.runtimes = new SessionRuntimes(env, subscriptionClient, defaults, this.watch, userInput, readOnlyTools,
      (key, r, turn, outcome) => this.completion.complete(key, r, turn, outcome));
    const interactions = this.interactions = new InteractionCoordinator(env, {
      runtimes, watch: this.watch, isolatedRun: (client, id) => this.isolatedRunner.getRun(client, id),
    });
    const queue = this.taskQueue = new SessionTaskQueue(env, {
      runtimes, userInput, ensure: (r, key, gen, at) => this.delivery.ensureInteractive(r, key, gen, at),
      startPrompt: (key, r, text, options) => this.delivery.startPrompt(key, r, text, options),
    });
    const events = this.events = new BackendEvents(env, {
      runtimes, interactions, queue, watch: this.watch, asyncOutput: this.asyncOutput,
      isolated: () => this.isolatedRunner, isWarming: key => this.warmupJobs.has(key),
      cancelRuntime: (key, r, source) => this.cancelRuntime(key, r, source),
    });
    this.isolatedRunner = new IsolatedRunner(env, {
      runtimes, subscriptionClient, retain: client => events.retain(client),
      clearEarlyMetadata: id => events.forget(id),
      invalidateApprovals: (key, status, respond, task) => interactions.invalidateApprovals(key, status, respond, task),
    });
    this.sideTasks = new SideTasks(env, runtimes, subscriptionClient, this.isolatedRunner);
    this.lifecycle = new SessionLifecycle(env, {
      runtimes, events, interactions, queue, userInput, asyncOutput: this.asyncOutput,
      hasIsolatedRun: (client, id) => !!this.isolatedRunner.getRun(client, id),
      cancelRuntime: (key, r) => this.cancelRuntime(key, r),
      adjustReadOnlyInFlight: delta => { this.readOnlyInFlight += delta; },
    });
    this.completion = new TurnCompletion(env, {
      runtimes, interactions, queue, watch: this.watch, failedInputs: this.failedInputs, recoveryTarget: () => this.recoveryTarget(),
    });
    this.delivery = new PromptDelivery(env, {
      runtimes, lifecycle: this.lifecycle, interactions, queue, watch: this.watch, asyncOutput: this.asyncOutput,
      failedInputs: this.failedInputs, userInput, archive: (...args) => this.completion.archive(...args),
    });
    subscriptionClient.providerControl?.bind(store.activeProvider(), client => {
      bindPolicy(client);
      return events.attachClient(client);
    });
    // Reading current also materializes a saved fallback through the binding above.
    if (config.capabilityPolicy) checkedClient();
    if (store.activeProvider() !== this.provider) {
      store.setActiveProvider(this.provider); log("provider_fallback_key_missing");
    }
    events.attachClient(subscriptionClient);
  }
  switchProvider(provider: FrontendProvider): Promise<boolean> {
    const control = this.subscriptionClient.providerControl;
    if (!control) return Promise.reject(new UiError(UiErrorCode.ProviderUnavailable));
    if (this.stopping) return Promise.reject(new UiError(UiErrorCode.Stopping));
    if (this.switching) return Promise.reject(new UiError(UiErrorCode.ProviderSwitching));
    if (provider === this.provider) return Promise.resolve(false);
    if (provider !== "subscription" && !control.available) return Promise.reject(new UiError(UiErrorCode.ProviderUnavailable));
    // Acquisition/configuration controls are also protected: never change clients across an await.
    if (this.controls.queues.size || this.readOnlyInFlight > 0 || [...this.runtimes.all.values()].some(r => r.tracker.activeTurn))
      return Promise.reject(new UiError(UiErrorCode.TaskRunning));
    const previous = this.provider, oldClient = this.client;
    const job = control.switchTo(provider, () => {
      if (this.stopping) throw new UiError(UiErrorCode.Stopping);
      this.store.setActiveProvider(provider);
      const closing: Promise<void>[] = [];
      for (const [chatKey, r] of this.runtimes.all) {
        this.clearQueue(chatKey, true);
        r.retryOffered = false; r.rateLimitRevision = undefined;
        this.interactions.invalidateApprovals(chatKey, { code: "closed" });
        this.interactions.invalidateQuestions(chatKey, { code: "closed" });
        this.asyncOutput.flush(chatKey); this.asyncOutput.resetSession(chatKey);
        const id = r.state.activeSessionId;
        if ((r.state.activeSessionProvider ?? "subscription") !== provider) {
          if (!r.handoffPending || r.handoffPending.reason === "session_rollover")
            r.handoffPending = { reason: "provider_switch", fromProvider: r.state.activeSessionProvider ?? previous, previousSessionId: id };
        } else r.handoffPending = undefined;
        if (r.session && id) closing.push(this.lifecycle.closeProviderSession(oldClient, id));
        detachSession(r); r.version++;
      }
      this.failedInputs.clear(); this.events.forget();
      return closing;
    }).then(() => {
      log("provider_switched");
      this.emit({ kind: "provider-switched", provider });
      return true;
    }, error => {
      if (error instanceof CapabilityPolicyError) throw error;
      throw new UiError(UiErrorCode.ProviderUnavailable);
    });
    this.switching = job;
    void job.finally(() => { if (this.switching === job) this.switching = undefined; }).catch(() => {});
    return job;
  }
  private matchesInput(r: Runtime, input: FailedInput): boolean {
    return !this.stopping && !this.switching && !this.controls.isDeleting(input.chatKey) &&
      this.runtimes.get(input.chatKey) === r && this.runtimes.ownsSession(r) && this.backendKind() === input.backendKind &&
      this.provider === input.provider && r.state.activeSessionId === input.sessionId && r.state.activeSessionCwd === input.cwd;
  }
  isRetryCurrent(chatKey: string, failureId: string): boolean {
    const input = this.failedInputs.get(chatKey), r = this.runtimes.get(chatKey);
    return !!input && !!r && input.failureId === failureId && input.inputRevision === r.inputRevision && this.matchesInput(r, input);
  }
  async retryFailed(chatKey: string, failureId: string, options?: { model?: string }): Promise<"started" | "expired" | "busy" | "model_switched_only"> {
    const r = this.runtimes.get(chatKey), model = options?.model;
    if (!r || !this.isRetryCurrent(chatKey, failureId) ||
      (model !== undefined && !this.failedInputs.get(chatKey)?.modelCandidates.includes(model))) return "expired";
    const busy = () => !!(r.tracker.activeTurn || r.compactFlushPending ||
      (!r.queuePaused && (r.queueDrain || r.taskQueue.length)));
    if (busy()) return "busy";
    // Claim synchronously. No callback, including a stale sibling, can claim the next failure.
    const gen = this.controls.generation(chatKey);
    // Keep the payload in the bounded store (not this async frame) until synchronous dispatch.
    // Revision mismatch revokes all public claims, and new input/expiry can still free it.
    const claim = this.failedInputs.claim(chatKey, failureId);
    if (!claim) return "expired";
    const revision = this.advanceInput(chatKey, true);
    let switched = false;
    const assertLive = () => {
      this.controls.checkGeneration(chatKey, gen);
      const input = this.failedInputs.get(chatKey, claim);
      if (!input || input.failureId !== failureId || r.inputRevision !== revision || !this.matchesInput(r, input) || busy())
        throw new StaleChatOperation();
      return input;
    };
    try {
      return await this.controls.control(chatKey, async () => {
        assertLive();
        await this.lifecycle.ensure(r, chatKey, gen, assertLive);
        const currentModel = assertLive().currentModel;
        if (!r.session) throw new StaleChatOperation();
        if (model !== undefined) {
          const current = r.session?.options.find(o => o.id === "model")?.currentValue;
          if (current === model || current !== currentModel) throw new StaleChatOperation();
          await this.lifecycle.applyConfig(chatKey, r, gen, "model", model, () => { switched = true; });
          if (!r.session || r.session.options.find(o => o.id === "model")?.currentValue !== model) throw new StaleChatOperation();
        }
        assertLive();
        const input = this.failedInputs.take(chatKey, failureId, claim);
        if (!input) throw new StaleChatOperation();
        this.delivery.startPrompt(chatKey, r, input.content, { archiveText: input.archiveText, explicitSkill: input.explicitSkill });
        return "started" as const;
      });
    } catch {
      this.failedInputs.take(chatKey, failureId, claim);
      return switched ? "model_switched_only" : "expired";
    }
  }
  isRateLimitCurrent(chatKey: string, revision: number): boolean {
    const r = this.runtimes.get(chatKey);
    return !this.stopping && !this.switching && !!this.recoveryTarget() &&
      !!r && r.inputRevision === revision && r.rateLimitRevision === revision && !r.tracker.activeTurn;
  }
  canRetryLastFailed(chatKey: string): boolean {
    const input = this.failedInputs.get(chatKey);
    return !!input?.canProviderRetry && this.isRetryCurrent(chatKey, input.failureId) && this.isRateLimitCurrent(chatKey, input.inputRevision);
  }
  async retryLastFailed(chatKey: string): Promise<void> {
    const target = this.recoveryTarget(), failureId = this.failedInputs.get(chatKey)?.failureId;
    if (!target || !failureId || !this.canRetryLastFailed(chatKey)) throw new UiError(UiErrorCode.ProviderChanged);
    const input = this.failedInputs.take(chatKey, failureId); // Consume before switching can yield.
    if (!input) throw new UiError(UiErrorCode.ProviderChanged);
    await this.switchProvider(target);
    // No fresh user input may slip between the switch and replay registration.
    const revision = input.inputRevision;
    await this.controls.guarded(chatKey, async gen => {
      const r = this.runtimes.get(chatKey);
      if (!r || this.provider !== target || r.inputRevision !== revision || r.tracker.activeTurn)
        throw new UiError(UiErrorCode.ProviderChanged);
      await this.lifecycle.ensure(r, chatKey, gen); this.controls.checkGeneration(chatKey, gen);
      if (r.inputRevision !== revision) throw new UiError(UiErrorCode.ProviderChanged);
      this.delivery.startPrompt(chatKey, r, input.content, { archiveText: input.archiveText, explicitSkill: input.explicitSkill,
        excludeHandoffUserText: input.archiveText });
    }, undefined);
  }
  onEvent(handler: (event: BridgeEvent) => void, onError: () => void = () => log("session_listener_error")): () => void {
    this.listeners.set(handler, onError);
    return () => this.listeners.delete(handler);
  }
  private emit(event: BridgeEvent): void {
    if ("turn" in event) event.turn = eventTurn(event.turn, event.kind === "turn-end" ? event.outcome : undefined);
    for (const [handler, report] of this.listeners) {
      const failed = () => { try { report(); } catch { /* Do not strand subsequent listeners. */ } };
      try {
        const result: unknown = handler(event);
        if (result instanceof Promise) void result.catch(failed);
      } catch { failed(); }
    }
  }
  memoryOptions(): MemoryOptions { return this.runtimes.memoryOptions(); }
  // Invalidate synchronously, before queued controls, downloads or other awaits.
  userInput(chatKey: string): void { this.advanceInput(chatKey); }
  private advanceInput(chatKey: string, claiming = false): number {
    const revision = this.runtimes.nextRevision();
    const r = this.runtimes.get(chatKey);
    const invalidate = r?.retryOffered || r?.rateLimitRevision !== undefined;
    if (r) {
      r.retryOffered = false;
      r.interactiveInputRevision = r.rateLimitRevision = undefined;
      r.compactFlushPending = undefined; r.idleMs = 0; r.inputRevision = revision; r.input?.abort();
    }
    if (!claiming) this.failedInputs.delete(chatKey);
    if (invalidate) this.emit({ kind: "retry-invalidated", chatKey });
    return revision;
  }
  locale(chatKey: string): Locale { return this.runtimes.locale(chatKey); }
  setLocale(chatKey: string, locale: Locale): void { this.runtimes.setLocale(chatKey, locale); }
  footerEnabled(chatKey: string): boolean { return this.runtimes.footerEnabled(chatKey); }
  setFooterEnabled(chatKey: string, enabled: boolean): boolean { return this.runtimes.setFooterEnabled(chatKey, enabled); }
  // Admission hint only: never create a runtime or count background work as a turn.
  isChatIdleForTurn(chatKey: string): boolean {
    const tail = this.controls.queues.get(chatKey);
    if (this.stopping || this.switching || this.controls.isDeleting(chatKey) || (tail && tail !== this.warmupJobs.get(chatKey))) return false;
    const r = this.runtimes.get(chatKey);
    return !r || (!r.tracker.activeTurn && !r.compactFlushPending && !r.queueDrain &&
      (r.queuePaused || !r.taskQueue.length) && !this.interactions.hasForegroundPending(chatKey));
  }
  snapshot(chatKey: string) { return this.runtimes.snapshot(chatKey); }
  async listSubscriptionModelOptions(chatKey: string, { model, signal }: { model?: string; signal?: AbortSignal } = {}) {
    if (this.stopping || signal?.aborted) return;
    const client = this.subscriptionClient;
    const local = this.runtimes.get(chatKey);
    const loaded = (r?: Runtime) => this.provider === "subscription" && r?.session?.options.length && this.runtimes.ownsSession(r);
    const main = loaded(local) ? local : undefined;
    const inherited = inheritedSessionOptions(client, this.runtimes, chatKey);
    if (!inherited) return;
    const { resolve, inheritedProvider, inheritedModel, inheritedEffort } = inherited;
    const read = (options: AcpConfigOption[], selection?: ModelSelection) => {
      const entry = options.find(o => o.id === "model");
      if (!entry || resolve && !selection) return;
      const models = selection ? entry.options.filter(m => selection.models.has(m.value)) : entry.options;
      const effort = options.find(o => o.id === "thought_level");
      return { models, efforts: effort?.options ?? [], currentModel: entry.currentValue, provider: selection?.provider,
        ...(selection && { modelIds: selection.models }),
        inheritedModel: inheritedModel || entry.currentValue, inheritedEffort: inheritedEffort || effort?.currentValue };
    };
    try {
      if (this.provider === "subscription") {
        const reuse = (r: Runtime) => {
          if (!loaded(r) || !r.state.activeSessionId) return;
          const selection = resolve?.(r.state.activeSessionId, { inheritedModel, inheritedProvider, requestedModel: model });
          const options = r.session!.options;
          if (resolve && !confirmedSelection(selection, options.find(o => o.id === "model")?.currentValue)) return;
          const result = read(options, selection);
          if (!result || model && (selection?.selectedModel ?? model) !== result.currentModel) return;
          return result;
        };
        const match = main && reuse(main);
        if (match) return match;
        for (const r of this.runtimes.all.values()) {
          if (r === main) continue;
          const other = reuse(r);
          if (other) return other;
        }
      }
      let inspected: ReturnType<typeof read>;
      const result = await this.isolatedRunner.probeModels({ inherited, cwd: this.runtimes.cwd(this.config.defaultCwd), signal,
        cronModel: model, inspect: (options, selection) => { inspected = read(options, selection); } });
      if (result.status === "ok" && !signal?.aborted && !this.stopping) return inspected;
    } catch { /* Discovery is optional; exact IDs and reset still work offline. */ }
  }
  async getRateLimits(options?: { signal?: AbortSignal }) {
    const client = this.subscriptionClient;
    if (this.stopping || options?.signal?.aborted || this.backendCapabilities().usageQuery !== "rate_limits" || !client.getRateLimits)
      throw new UiError(UiErrorCode.UnsupportedOption);
    this.readOnlyInFlight++;
    try { return await client.getRateLimits(options); }
    finally { this.readOnlyInFlight--; }
  }
  async getSessionStats(chatKey: string, options?: { signal?: AbortSignal }): Promise<SessionUsageStats | undefined> {
    // Protect client ownership across awaits without occupying the control queue or resetting idle timers.
    this.readOnlyInFlight++;
    try {
      const gen = this.controls.generation(chatKey);
      await this.controls.queues.get(chatKey)?.catch(() => {});
      const r = this.runtimes.get(chatKey);
      if (this.stopping || this.switching || this.controls.generation(chatKey) !== gen ||
        this.backendCapabilities().usageQuery !== "session_stats" || !r?.session || !r.state.activeSessionId) return undefined;
      const client = this.client;
      if (!client.getSessionStats) throw new UiError(UiErrorCode.UnsupportedOption);
      const sessionId = r.state.activeSessionId, epoch = r.sessionEpoch;
      const stale = () => this.controls.generation(chatKey) !== gen || !r.session || r.sessionEpoch !== epoch || r.state.activeSessionId !== sessionId;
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
  private warmupTarget(chatKey: string) {
    const r = this.runtimes.get(chatKey);
    if (r?.session || !this.isChatIdleForTurn(chatKey)) return;
    const saved = this.store.get(chatKey), state = r?.state ?? saved;
    if (!state?.activeSessionId || state.activeSessionId !== saved?.activeSessionId ||
      sessionBackend(state) !== this.client.capabilities.kind ||
      (state.activeSessionProvider ?? "subscription") !== this.provider ||
      rolloverDue(state.lastInteractiveAt, this.now() + WARMUP_ROLLOVER_MARGIN_MS, this.config.sessionAutoResetIdleMs) ||
      this.failedInputs.get(chatKey) || this.asyncOutput.hasPending(chatKey) || this.listBackgroundTasks(chatKey).length ||
      this.client.hasBackgroundWork?.(state.activeSessionId) || this.lifecycle.isSessionInUse(chatKey, state.activeSessionId)) return;
    return { sessionId: state.activeSessionId, cwd: state.activeSessionCwd ?? state.defaultCwd };
  }

  /** Best-effort resume of a dormant binding. Never creates a session or submits input. */
  warmupSession(chatKey: string): void {
    try {
      // Reserve capacity synchronously; never build a backlog of speculative work.
      if (this.warmupJobs.size >= MAX_CONCURRENT_WARMUPS || this.warmupJobs.has(chatKey)) return;
      const expected = this.warmupTarget(chatKey);
      if (!expected) return;
      const job = this.controls.guarded(chatKey, async gen => {
        const target = this.warmupTarget(chatKey);
        if (target?.sessionId !== expected.sessionId || target.cwd !== expected.cwd) return;
        await this.lifecycle.warmupExisting(this.runtimes.acquire(chatKey), chatKey, gen, expected.sessionId);
      }, undefined);
      this.warmupJobs.set(chatKey, job);
      void job.finally(() => {
        if (this.warmupJobs.get(chatKey) === job) this.warmupJobs.delete(chatKey);
      }).catch(() => {});
    } catch { /* Only a real submission should surface a backend or state error. */ }
  }

  ensureSession(chatKey: string): Promise<void> { return this.controls.guarded(chatKey, gen => this.lifecycle.ensure(this.runtimes.acquire(chatKey), chatKey, gen), undefined); }
  prompt(chatKey: string, content: string | PromptContentBlock[], archiveText?: string, explicitSkill?: string): Promise<void> {
    return this.delivery.prompt(chatKey, content, archiveText, explicitSkill);
  }
  promptSkillDraft(chatKey: string, expectedSessionId: string, prompt: string, archiveText: string) {
    return this.delivery.promptSkillDraft(chatKey, expectedSessionId, prompt, archiveText);
  }
  promptMemory(chatKey: string, expectedSessionId: string, prompt: string) {
    return this.delivery.promptMemory(chatKey, expectedSessionId, prompt);
  }
  compact(chatKey: string, instructions?: string, options?: { skipFlush?: boolean; commandSuffix?: string }): Promise<CompactResult | undefined> {
    return this.delivery.compact(chatKey, instructions, options);
  }
  listNativeCommands(chatKey: string): Promise<AvailableCommand[]> { return this.delivery.listNativeCommands(chatKey); }
  nativeCommand(chatKey: string, text: string): Promise<boolean> { return this.delivery.nativeCommand(chatKey, text); }
  outboundBaseCwd(chatKey: string): string { return this.runtimes.outboundBaseCwd(chatKey); }
  prepareOutboundFile(chatKey: string, rawPath: string, caption?: string, baseCwd = this.outboundBaseCwd(chatKey)): OutboundFile {
    // Read-only: no session acquisition, control queue.
    return prepareOutboundFile(rawPath, { baseCwd, filesystem: this.config.capabilityPolicy?.filesystem,
      allowedRoots: this.config.allowedCwdRoots, stateFile: this.config.stateFile, caption });
  }
  document(chatKey: string, data: Buffer, name: string, mimeType: string, caption?: string): Promise<void> {
    return this.submitBatch(chatKey, { images: [], documents: [{ data, name, mimeType }], text: caption });
  }
  submitBatch(chatKey: string, batch: InboundBatch): Promise<void> {
    if (!batch.images.length && !batch.documents.length) return batch.text ? this.prompt(chatKey, batch.text) : Promise.resolve();
    return this.delivery.submitBatch(chatKey, batch);
  }
  cancel(chatKey: string): Promise<boolean> {
    this.userInput(chatKey);
    const r = this.runtimes.get(chatKey);
    if (r?.tracker.activeTurn) r.tracker.activeTurn.cancelSource ??= "user";
    if (r) this.taskQueue.pause(chatKey, r);
    return this.controls.control(chatKey, () => this.cancelRuntime(chatKey, this.runtimes.acquire(chatKey), "user"));
  }
  private resetAfterCancel(sessionId: string, reason: "cancel_timeout" | "cancel_failed"): void {
    if (this.backendCapabilities().cancelResetScope === "session") {
      this.events.backendDisconnected(this.client, reason, sessionId);
      void this.client.closeSession(sessionId).catch(() => {});
      return;
    }
    void this.client.forceReset(reason).catch(() => {});
  }
  private async cancelRuntime(chatKey: string, r: Runtime, source: CancelSource = "lifecycle"): Promise<boolean> {
    const turn = r.tracker.activeTurn;
    if (!turn) return false;
    r.tracker.cancel(source);
    this.watch.cancel(turn.sessionId); // Arm before attempting a potentially backpressured write.
    this.interactions.invalidateApprovals(chatKey, { code: "cancelled" });
    this.interactions.invalidateQuestions(chatKey, { code: "cancelled" });
    void this.client.cancel(turn.sessionId, source === "user").catch(() => this.resetAfterCancel(turn.sessionId, "cancel_failed"));
    await r.tracker.done;
    return true;
  }
  newSession(chatKey: string, path?: string, force = false): Promise<void> {
    return this.lifecycle.newSession(chatKey, path, force);
  }
  deleteChat(chatKey: string, force = false): Promise<void> {
    const turn = this.runtimes.get(chatKey)?.tracker.activeTurn;
    if (turn && !force) return Promise.reject(new UiError(UiErrorCode.TaskRunning));
    if (turn) turn.cancelSource ??= "lifecycle";
    const finishDeletion = this.controls.beginDeletion(chatKey);
    const sideDones = this.sideTasks.abortChatSideRuns(chatKey);
    this.userInput(chatKey);
    return this.controls.control(chatKey, async () => {
      await Promise.allSettled(sideDones);
      const r = this.runtimes.get(chatKey);
      if (r) {
        if (r.tracker.activeTurn && !force) throw new UiError(UiErrorCode.TaskRunning);
        if (r.tracker.activeTurn) await this.cancelRuntime(chatKey, r);
        this.asyncOutput.resetSession(chatKey); // Discard, never flush to a deleted topic.
        const wasLoaded = !!r.session, activeSessionId = r.state.activeSessionId;
        detachSession(r);
        this.interactions.invalidateApprovals(chatKey, { code: "closed" });
        this.interactions.invalidateQuestions(chatKey, { code: "closed" });
        if (activeSessionId && wasLoaded) {
          try { await this.client.closeSession(activeSessionId, { timeoutMs: this.config.cancelTimeoutMs, resetOnTimeout: false }); } catch { /* idempotent */ }
        }
      } else this.asyncOutput.resetSession(chatKey);
      this.runtimes.delete(chatKey);
      this.emit({ kind: "chat-deleted", chatKey });
    }).finally(finishDeletion);
  }
  listQueue(chatKey: string): { items: QueuedTask[]; paused: boolean } { return this.taskQueue.list(chatKey); }
  enqueueTask(chatKey: string, text: string): Promise<{ position: number; item?: QueuedTask } | undefined> { return this.taskQueue.enqueue(chatKey, text); }
  removeQueuedTask(chatKey: string, idOrIndex: string | number): boolean { return this.taskQueue.remove(chatKey, idOrIndex); }
  clearQueue(chatKey: string, notify = false): void { this.taskQueue.clear(chatKey, notify); }
  resumeQueue(chatKey: string): void { this.userInput(chatKey); this.taskQueue.resume(chatKey); }
  resumeSession(chatKey: string, session: SessionInfo): Promise<void> { return this.lifecycle.resumeSession(chatKey, session); }
  listSessions(chatKey: string, all = false): Promise<SessionInfo[]> { return this.lifecycle.listSessions(chatKey, all); }
  resolveSession(chatKey: string, query: string, cached: SessionInfo[] = []): Promise<SessionInfo> { return this.lifecycle.resolveSession(chatKey, query, cached); }
  setConfig(chatKey: string, id: string, value: string): Promise<void> { return this.lifecycle.setConfig(chatKey, id, value); }
  canSetCwdBookmark(chatKey: string): boolean { return this.runtimes.canSetCwdBookmark(chatKey); }
  setCwdBookmark(chatKey: string, rawPath: string, expectedCanonicalPath: string, live: () => boolean = () => true) {
    return this.runtimes.setCwdBookmark(chatKey, rawPath, expectedCanonicalPath, live);
  }
  resetCwd(chatKey: string): Promise<void> { return this.lifecycle.resetCwd(chatKey); }
  setCwd(chatKey: string, path: string): Promise<void> { return this.lifecycle.setCwd(chatKey, path); }
  answerQuestion(chatKey: string, token: string, action: string, callbackId?: string): Promise<"submitted" | "updated" | "expired" | "invalid"> {
    return this.interactions.answerQuestion(chatKey, token, action, callbackId);
  }
  hasPendingTextQuestion(chatKey: string): boolean {
    return this.interactions.hasPendingTextQuestion(chatKey);
  }
  answerQuestionText(chatKey: string, text: string): Promise<boolean> {
    return this.interactions.answerQuestionText(chatKey, text);
  }
  approve(chatKey: string, token: string, index: number): Promise<boolean> {
    return this.interactions.approve(chatKey, token, index);
  }
  runSideQuestion(chatKey: string, question: string): Promise<IsolatedTaskResult> {
    return this.sideTasks.runSideQuestion(chatKey, question);
  }
  startBackgroundTask(chatKey: string, task: string): BackgroundTaskInfo {
    return this.sideTasks.startBackgroundTask(chatKey, task);
  }
  listBackgroundTasks(chatKey: string): BackgroundTaskInfo[] {
    return this.sideTasks.listBackgroundTasks(chatKey);
  }
  cancelBackgroundTask(chatKey: string, id: string): number {
    return this.sideTasks.cancelBackgroundTask(chatKey, id);
  }
  runIsolatedTask(options: IsolatedTaskOptions): Promise<IsolatedTaskResult> {
    return this.isolatedRunner.runIsolatedTask(options);
  }
  async dispose(): Promise<void> {
    this.stopping = true; this.asyncOutput.dispose(); this.watch.dispose();
    this.failedInputs.clear();
    for (const [chatKey, r] of this.runtimes.all) {
      if (r.tracker.activeTurn) r.tracker.activeTurn.cancelSource ??= "lifecycle";
      this.emit({ kind: "retry-invalidated", chatKey });
    }
    this.lifecycle.stopIdleTimer();
    for (const r of this.runtimes.all.values()) r.session?.commandsWaiters.forEach(done => done());
    await this.isolatedRunner.dispose();
    await this.switching?.catch(() => {});
    await Promise.allSettled([this.events.release(this.subscriptionClient), this.subscriptionClient.providerControl?.dispose()]);
  }
}
