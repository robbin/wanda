import { backendModelResolver, confirmedSelection } from "../../backend/model-selection.js";
import { orderedOptions } from "./session-options.js";
import { isApprovalMode } from "../../policy/permission-policy.js";
import { cronDestination } from "./runtime.js";
import { isGuardedApproval, type AgentBackendKind, type AgentBackend, type SessionInfo } from "../../backend/types.js";
import { canonicalPath } from "../../core/paths.js";
import { UiError, UiErrorCode } from "../../i18n.js";
import type { SessionEnvironment, SessionRuntimes } from "./runtime.js";
import type { InteractionCoordinator } from "./interactions.js";
import type { BackendEvents } from "./backend-events.js";
import type { AsyncOutputBuffer } from "./async-output.js";
import type { SessionTaskQueue } from "./task-queue.js";
import { log } from "../../logger.js";
import { snapshotBotSkills } from "../skills/skills.js";
import { savedModelProvider, setProviderPreference, sessionBackend, type FrontendProvider } from "../state-store.js";
import { detachSession, StaleChatOperation, type LiveSession, type Runtime } from "./types.js";

export function recentUniqueSessions(sessions: SessionInfo[]): SessionInfo[] {
  const timestamp = (s: SessionInfo) => { const n = Date.parse(s.updatedAt ?? ""); return Number.isFinite(n) ? n : 0; };
  const sorted = [...sessions].sort((a, b) => timestamp(b) - timestamp(a));
  const seen = new Set<string>();
  return sorted.filter(s => { if (seen.has(s.sessionId)) return false; seen.add(s.sessionId); return true; });
}

export function normalizedCwd(path: string | null | undefined): string | undefined {
  if (!path) return undefined;
  try { return canonicalPath(path); } catch { return path; } // History may reference inaccessible paths.
}

interface SessionLifecycleHost {
  runtimes: Pick<SessionRuntimes, "get" | "all" | "acquire" | "save" | "cwd" | "memoryOptions" | "provider" | "providerPreferences" | "ownsSession" | "saveDefaultCwd">;
  events: Pick<BackendEvents, "beginOpen" | "finishOpen" | "forget" | "replayMetadata">;
  interactions: Pick<InteractionCoordinator, "hasForegroundPending" | "invalidateApprovals" | "invalidateQuestions">;
  asyncOutput: Pick<AsyncOutputBuffer, "hasPending" | "resetSession" | "flush">;
  queue: Pick<SessionTaskQueue, "clear">;
  hasIsolatedRun(client: AgentBackend, sessionId: string): boolean;
  userInput(chatKey: string): void;
  cancelRuntime(chatKey: string, r: Runtime): Promise<boolean>;
  adjustReadOnlyInFlight(delta: number): void;
}

/** Owns session acquisition, adoption, preference replay, listing/resolution, and config/cwd mutations. */
export class SessionLifecycle {
  private resumingSessions = new Map<string, string>();
  private sessionProviders = new WeakMap<SessionInfo, FrontendProvider>();
  private sessionBackends = new WeakMap<SessionInfo, AgentBackendKind>();

  private idleTimer?: ReturnType<typeof setInterval>;
  private lastIdleTick = 0;
  private liveCount = 0;
  constructor(private readonly env: SessionEnvironment, private readonly host: SessionLifecycleHost) {}

  private trackIdle(live: LiveSession) {
    const { sessionIdleTimeoutMs, idleTickMs } = this.env.config;
    if ((sessionIdleTimeoutMs ?? 0) <= 0 || this.env.isStopping()) return;
    // All detach paths, including backend resets, release the handle exactly once.
    live.onDetach = () => { if (--this.liveCount === 0) this.stopIdleTimer(); };
    if (++this.liveCount > 1) return;
    this.lastIdleTick = this.env.now();
    this.idleTimer = setInterval(() => this.idleTick(), idleTickMs ?? 30_000);
    this.idleTimer.unref();
  }
  stopIdleTimer() { clearInterval(this.idleTimer); this.idleTimer = undefined; }
  private canHibernate(chatKey: string, r: Runtime): boolean {
    return !this.env.isStopping() && !this.env.isSwitching() && !!r.session && !!r.state.activeSessionId && this.host.runtimes.ownsSession(r) &&
      !this.env.client().hasBackgroundWork?.(r.state.activeSessionId, true) &&
      !r.queueDrain && !(r.taskQueue.length && !r.queuePaused) && !r.tracker.activeTurn && !r.compactFlushPending &&
      !r.session?.injectInFlight && !r.session?.handoffInFlight && !this.host.asyncOutput.hasPending(chatKey) &&
      !this.host.interactions.hasForegroundPending(chatKey);
  }
  private idleTick(): void {
    const now = this.env.now(), delta = now - this.lastIdleTick;
    this.lastIdleTick = now;
    const timeout = this.env.config.sessionIdleTimeoutMs ?? 0;
    if (timeout <= 0) return;
    for (const [key, r] of this.host.runtimes.all) {
      if (this.env.controls.queues.has(key) || !this.canHibernate(key, r)) { r.idleMs = 0; continue; }
      if (delta < 0 || delta > Math.max(5000, (this.env.config.idleTickMs ?? 30_000) * 3)) continue;
      r.idleMs += delta;
      if (r.idleMs < timeout) continue;
      const job = this.env.controls.guarded(key, async () => {
        if (this.env.controls.queues.get(key) !== job || this.host.runtimes.get(key) !== r || !this.canHibernate(key, r) || r.idleMs < timeout) return;
        const sessionId = r.state.activeSessionId!;
        detachSession(r); r.version++; this.host.asyncOutput.resetSession(key);
        await this.closeProviderSession(this.env.client(), sessionId);
        log("session_hibernated");
      }, undefined);
      void job.catch(() => {});
    }
  }


  async closeProviderSession(client: AgentBackend, id: string): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutMs = this.env.config.cancelTimeoutMs;
    try {
      await Promise.race([
        Promise.resolve().then(() => client.closeSession(id, { timeoutMs, resetOnTimeout: false })).catch(() => {}),
        new Promise<void>(resolve => { timer = setTimeout(resolve, timeoutMs); timer.unref(); }),
      ]);
    } finally { clearTimeout(timer); }
  }

  async ensure(r: Runtime, chatKey: string, gen: number, assertLive?: () => void, shouldRoll?: () => boolean): Promise<void> {
    this.env.controls.checkGeneration(chatKey, gen);
    r.idleMs = 0;
    await this.env.checkedClient().ensureConnected(); this.env.controls.checkGeneration(chatKey, gen);
    assertLive?.();
    if (r.state.activeSessionId && sessionBackend(r.state) !== this.env.client().capabilities.kind) {
      delete r.state.activeSessionId; delete r.state.activeSessionCwd; delete r.state.activeSessionBackend;
      delete r.state.activeSessionProvider; delete r.state.sessionInstructionsPending;
      r.handoffPending = undefined; detachSession(r); r.version++;
      this.host.runtimes.save(chatKey, r);
    }
    if ((r.state.activeSessionProvider ?? "subscription") !== this.host.runtimes.provider()) {
      r.handoffPending ??= { reason: "provider_switch", fromProvider: r.state.activeSessionProvider ?? "subscription", previousSessionId: r.state.activeSessionId };
      delete r.state.activeSessionId; detachSession(r);
    }
    if (r.state.activeSessionId && this.isSessionInUse(chatKey, r.state.activeSessionId))
      throw new UiError(UiErrorCode.SessionInUse);
    const rolloverFrom = r.state.activeSessionId && shouldRoll?.() ? r.state.activeSessionId : undefined;
    if (r.session && !rolloverFrom) return;
    const cwd = this.host.runtimes.cwd(r.state.activeSessionCwd ?? r.state.defaultCwd);
    if (rolloverFrom) {
      // Unlike /new, never clear a queue or revoke interactions. Keep the durable
      // binding until openSession has replayed preferences and saved its replacement.
      if (r.session) {
        detachSession(r);
        this.host.asyncOutput.resetSession(chatKey);
        await this.closeProviderSession(this.env.client(), rolloverFrom);
      }
      await this.openSession(chatKey, r, cwd, gen, { rolloverFrom });
      this.env.controls.checkGeneration(chatKey, gen);
      return;
    }
    if (assertLive && (!r.state.activeSessionId || cwd !== r.state.activeSessionCwd)) throw new StaleChatOperation();
    await this.openSession(chatKey, r, cwd, gen, { sessionId: r.state.activeSessionId, assertLive });
    this.env.controls.checkGeneration(chatKey, gen);
  }

  async warmupExisting(r: Runtime, chatKey: string, gen: number, sessionId: string): Promise<void> {
    if (!sessionId) return;
    const client = this.env.checkedClient(), provider = this.host.runtimes.provider(), backend = client.capabilities.kind;
    const cwd = this.host.runtimes.cwd(r.state.activeSessionCwd ?? r.state.defaultCwd);
    const matches = (state?: Runtime["state"]) => state?.activeSessionId === sessionId &&
      normalizedCwd(state.activeSessionCwd ?? state.defaultCwd) === cwd && sessionBackend(state) === backend &&
      (state.activeSessionProvider ?? "subscription") === provider;
    const assertLive = () => {
      this.env.controls.checkGeneration(chatKey, gen);
      if (this.env.isStopping() || this.env.isSwitching() || this.env.client() !== client ||
        this.host.runtimes.provider() !== provider || client.capabilities.kind !== backend ||
        r.session || !matches(r.state) || !matches(this.env.store.get(chatKey))) throw new StaleChatOperation();
    };
    assertLive();
    await client.ensureConnected();
    assertLive();
    await this.openSession(chatKey, r, cwd, gen, { sessionId, assertLive, warmup: true });
  }

  private async openSession(chatKey: string, r: Runtime, cwd: string, gen: number, options: {
    sessionId?: string; explicitResume?: boolean; assertLive?: () => void; rolloverFrom?: string; warmup?: boolean;
  } = {}): Promise<void> {
    const { sessionId, explicitResume, assertLive, rolloverFrom } = options;
    this.env.controls.checkGeneration(chatKey, gen);
    const client = this.env.checkedClient();
    // Reserve synchronously before the RPC await: different chat queues may resume concurrently.
    if (sessionId) {
      if (this.isSessionInUse(chatKey, sessionId)) throw new UiError(UiErrorCode.SessionInUse);
      this.resumingSessions.set(sessionId, chatKey);
    }
    const epoch = r.sessionEpoch;
    this.host.asyncOutput.resetSession(chatKey);
    this.host.events.beginOpen();
    try {
      // Scoped modes must be in effect at thread creation, before preference replay.
      const destination = cronDestination(this.env.config, chatKey);
      const initial = { ...(isGuardedApproval(client.capabilities) && r.state.preferredMode ? { approvalMode: r.state.preferredMode } : {}),
        ...(destination ? { cronDestination: destination } : {}) };
      const session = sessionId
        ? await client.resumeSession(sessionId, cwd, assertLive ? { ...initial, requireExisting: true } : initial)
        : await client.newSession(cwd, initial);
      try {
        this.env.controls.checkGeneration(chatKey, gen);
        assertLive?.();
        if (assertLive && session.sessionId !== sessionId) throw new StaleChatOperation();
        if (this.isSessionInUse(chatKey, session.sessionId)) throw new UiError(UiErrorCode.SessionInUse);
        this.resumingSessions.set(session.sessionId, chatKey);
        const live: LiveSession = { options: session.configOptions, contextWarnTier: 0, instructionsRevision: 0,
          availableCommands: new Map(), commandsReady: false, commandsWaiters: new Set() };
        await this.replay(live, session.sessionId, r.state, chatKey, gen, assertLive);
        this.env.controls.checkGeneration(chatKey, gen); assertLive?.();
        if (this.host.runtimes.get(chatKey) !== r || r.sessionEpoch !== epoch) throw new StaleChatOperation();
        this.host.events.replayMetadata(session.sessionId, live);
        if (sessionId && this.env.config.sessionInstructions !== false) live.skillSnapshot = snapshotBotSkills(this.host.runtimes.memoryOptions());
        // Read durable preferences after replay: locale/footer may change outside the queue.
        const state = { ...r.state, activeSessionId: session.sessionId, activeSessionCwd: cwd,
          activeSessionProvider: this.host.runtimes.provider(), activeSessionBackend: this.env.client().capabilities.kind };
        // A new binding (including manual /resume) starts without an idle baseline.
        if (!sessionId || explicitResume) delete state.lastInteractiveAt;
        if (explicitResume) delete state.sessionInstructionsPending;
        if (!sessionId && this.env.config.sessionInstructions !== false) state.sessionInstructionsPending = true;
        // Pending also covers reinjection after compaction. A resumed chat may already have work to flush.
        live.freshSession = this.env.config.sessionInstructions !== false && state.sessionInstructionsPending === true && !state.lastInteractiveAt;
        // Speculative adoption only loads the handle; even updatedAt stays untouched.
        if (!options.warmup) this.host.runtimes.save(chatKey, { state });
        this.env.controls.checkGeneration(chatKey, gen);
        r.state = state; r.session = live; r.version++; r.sessionEpoch++; r.idleMs = 0;
        this.trackIdle(live);
        if (rolloverFrom) r.handoffPending = this.env.config.sessionRolloverHandoff === false ? undefined :
          { reason: "session_rollover", previousSessionId: rolloverFrom };
      } catch (error) {
        // The original binding was never changed: failed new stays unbound, failed
        // resume retains its retryable ID. Do not release another chat's live handle.
        if (!this.isSessionInUse(chatKey, session.sessionId) && !this.host.hasIsolatedRun(client, session.sessionId)) {
          try { await client.closeSession(session.sessionId, { timeoutMs: this.env.config.cancelTimeoutMs, resetOnTimeout: false }); }
          catch { /* Cleanup is scoped to this handle, never reset the shared backend. */ }
        }
        throw error;
      } finally {
        this.host.events.forget(session.sessionId);
        if (this.resumingSessions.get(session.sessionId) === chatKey) this.resumingSessions.delete(session.sessionId);
      }
    } finally {
      if (sessionId && this.resumingSessions.get(sessionId) === chatKey) this.resumingSessions.delete(sessionId);
      this.host.events.finishOpen();
    }
  }

  private async replay(r: LiveSession, sessionId: string, state: Runtime["state"], chatKey: string, gen: number, assertLive?: () => void): Promise<void> {
    const { model, effort } = this.host.runtimes.providerPreferences(state);
    // Model selection changes the available thought levels; inspect the refreshed options next.
    for (const [id, value] of orderedOptions(model, effort, state.preferredMode)) {
      const option = r.options.find(o => o.id === id);
      if (value && option && option.currentValue !== value && option.options.some(o => o.value === value)) {
        const client = this.env.checkedClient();
        if (id === "model") {
          const resolve = backendModelResolver(client);
          const inheritedProvider = savedModelProvider(state, this.host.runtimes.provider());
          if (resolve && !resolve(sessionId, { inheritedModel: value, inheritedProvider })) continue;
        }
        const options = await client.setConfigOption(sessionId, id, value);
        this.env.controls.checkGeneration(chatKey, gen); assertLive?.(); r.options = options;
      }
    }
  }

  async closeCurrent(chatKey: string, r: Runtime, gen: number, preserveBinding = false): Promise<void> {
    this.env.controls.checkGeneration(chatKey, gen);
    this.host.queue.clear(chatKey, true);
    this.host.asyncOutput.flush(chatKey); this.host.asyncOutput.resetSession(chatKey);
    const wasLoaded = r.session;
    r.handoffPending = undefined;
    if (r.session) detachSession(r);
    this.host.interactions.invalidateApprovals(chatKey, { code: "closed" });
    this.host.interactions.invalidateQuestions(chatKey, { code: "closed" });
    if (r.state.activeSessionId && wasLoaded) {
      // A missing close acknowledgement must not reset other topics on the shared transport.
      try { await this.env.client().closeSession(r.state.activeSessionId, { resetOnTimeout: false }); } catch { /* already closed is idempotent */ }
    }
    this.env.controls.checkGeneration(chatKey, gen);
    if (preserveBinding) return; // Keep the original retryable binding until adoption commits.
    r.version++;
    delete r.state.activeSessionId; delete r.state.activeSessionCwd; delete r.state.activeSessionBackend; delete r.state.sessionInstructionsPending;
    this.host.runtimes.save(chatKey, r);
  }

  isSessionInUse(chatKey: string, sessionId: string): boolean {
    const resuming = this.resumingSessions.get(sessionId);
    const backendKind = this.env.client().capabilities.kind, provider = this.host.runtimes.provider();
    return this.host.hasIsolatedRun(this.env.client(), sessionId) || (resuming !== undefined && resuming !== chatKey) ||
      [...this.host.runtimes.all].some(([key, other]) => key !== chatKey && other.state.activeSessionId === sessionId && sessionBackend(other.state) === backendKind && (other.state.activeSessionProvider ?? "subscription") === provider) ||
      this.env.store.entries().some(([key, state]) => key !== chatKey && state.activeSessionId === sessionId && sessionBackend(state) === backendKind && (state.activeSessionProvider ?? "subscription") === provider);
  }

  newSession(chatKey: string, path?: string, force = false): Promise<void> {
    this.host.userInput(chatKey);
    return this.env.controls.guarded(chatKey, async gen => {
      const r = this.host.runtimes.acquire(chatKey);
      if (r.tracker.activeTurn && !force) throw new UiError(UiErrorCode.TaskRunning);
      const cwd = this.host.runtimes.cwd(path ?? r.state.defaultCwd);
      if (r.tracker.activeTurn) await this.host.cancelRuntime(chatKey, r);
      this.env.controls.checkGeneration(chatKey, gen);
      await this.env.checkedClient().ensureConnected(); this.env.controls.checkGeneration(chatKey, gen);
      await this.closeCurrent(chatKey, r, gen); this.env.controls.checkGeneration(chatKey, gen);
      await this.openSession(chatKey, r, cwd, gen);
    }, undefined);
  }

  resumeSession(chatKey: string, session: SessionInfo): Promise<void> {
    this.host.userInput(chatKey);
    return this.env.controls.guarded(chatKey, async gen => {
      const r = this.host.runtimes.acquire(chatKey);
      if (r.tracker.activeTurn) throw new UiError(UiErrorCode.ResumeWhileRunning);
      const backendKind = this.env.client().capabilities.kind, provider = this.host.runtimes.provider();
      const sourceBackend = this.sessionBackends.get(session);
      if ((sourceBackend !== undefined && sourceBackend !== backendKind) ||
        (sourceBackend === undefined && this.env.store.entries().some(([, state]) =>
          state.activeSessionId === session.sessionId && sessionBackend(state) !== backendKind)))
        throw new UiError(UiErrorCode.BackendChanged);
      const source = this.sessionProviders.get(session);
      if (source !== undefined && source !== provider) throw new UiError(UiErrorCode.ProviderChanged);
      // Old subscription callers may supply an ID directly. API/unowned cross-provider
      // candidates must first be proven to exist in the current provider's own list.
      if (source === undefined && (provider !== "subscription" ||
        (r.state.activeSessionId === session.sessionId && (r.state.activeSessionProvider ?? "subscription") !== provider))) {
        const candidates = await this.providerSessions(r.state.defaultCwd); this.env.controls.checkGeneration(chatKey, gen);
        if (!candidates.some(candidate => candidate.sessionId === session.sessionId &&
          normalizedCwd(candidate.cwd) === normalizedCwd(session.cwd))) throw new UiError(UiErrorCode.ProviderChanged);
      }
      // A session must not be simultaneously owned by two chats.
      if (this.isSessionInUse(chatKey, session.sessionId))
        throw new UiError(UiErrorCode.SessionInUse);
      const cwd = this.host.runtimes.cwd(session.cwd ?? r.state.defaultCwd);
      await this.env.checkedClient().ensureConnected(); this.env.controls.checkGeneration(chatKey, gen);
      await this.closeCurrent(chatKey, r, gen, true); this.env.controls.checkGeneration(chatKey, gen);
      await this.openSession(chatKey, r, cwd, gen, { sessionId: session.sessionId, explicitResume: true });
    }, undefined);
  }

  private async providerSessions(cwd: string): Promise<SessionInfo[]> {
    // Keep local-first selection in the manager even when the backend scans all headers.
    const provider = this.host.runtimes.provider(), { kind: backendKind, listSessionsScope } = this.env.client().capabilities;
    const sessions = await this.env.client().listSessions(listSessionsScope === "all" ? undefined : cwd);
    for (const session of sessions) { this.sessionProviders.set(session, provider); this.sessionBackends.set(session, backendKind); }
    return sessions;
  }

  async listSessions(chatKey: string, all = false): Promise<SessionInfo[]> {
    // Wait for existing controls without becoming control work ourselves, but fence provider switches.
    this.host.adjustReadOnlyInFlight(1);
    try {
      await this.env.controls.queues.get(chatKey)?.catch(() => {});
      if (this.env.isStopping()) throw new UiError(UiErrorCode.Stopping);
      if (this.env.isSwitching()) throw new UiError(UiErrorCode.ProviderSwitching);
      const cwd = this.host.runtimes.acquire(chatKey).state.defaultCwd;
      const sessions = await this.providerSessions(cwd);
      const unique = recentUniqueSessions(sessions);
      const currentCwd = normalizedCwd(cwd);
      const local = unique.filter(s => normalizedCwd(s.cwd) === currentCwd);
      return (all || !local.length ? unique : local).slice(0, 8);
    } finally { this.host.adjustReadOnlyInFlight(-1); }
  }

  async resolveSession(chatKey: string, query: string, cached: SessionInfo[] = []): Promise<SessionInfo> {
    if (/^[1-8]$/.test(query)) {
      const selected = cached[Number(query) - 1];
      if (selected) return selected;
      throw new UiError(UiErrorCode.SessionsRequired);
    }
    const all = recentUniqueSessions(await this.env.controls.control(chatKey, () => this.providerSessions(this.host.runtimes.acquire(chatKey).state.defaultCwd)));
    const exact = all.find(s => s.sessionId === query);
    if (exact) return exact;
    const matches = query ? all.filter(s => s.sessionId.startsWith(query)) : [];
    if (matches.length !== 1) throw new UiError(UiErrorCode.SessionNotUnique);
    return matches[0]!;
  }

  setConfig(chatKey: string, id: string, value: string): Promise<void> {
    this.host.userInput(chatKey);
    return this.env.controls.guarded(chatKey, async gen => {
      const r = this.host.runtimes.acquire(chatKey); await this.ensure(r, chatKey, gen); this.env.controls.checkGeneration(chatKey, gen);
      await this.applyConfig(chatKey, r, gen, id, value);
    }, undefined);
  }

  /** Inside the caller's control transaction. A successful remote change is not rolled back. */
  async applyConfig(chatKey: string, r: Runtime, gen: number, id: string, value: string, onApplied?: () => void): Promise<void> {
    const epoch = r.sessionEpoch;
    const option = r.session?.options.find(o => o.id === id);
    if (id === "mode" && !isApprovalMode(value) || !option?.options.some(o => o.value === value)) throw new UiError(UiErrorCode.UnsupportedOption);
    const client = this.env.checkedClient(), sessionId = r.state.activeSessionId!;
    const options = await client.setConfigOption(sessionId, id, value);
    onApplied?.();
    if (!r.session || r.sessionEpoch !== epoch || this.env.isStopping()) throw new StaleChatOperation();
    this.env.controls.checkGeneration(chatKey, gen); r.session.options = options; r.version++;
    if (id === "model" || id === "thought_level") {
      const resolve = id === "model" ? backendModelResolver(client) : undefined;
      const selected = resolve && confirmedSelection(resolve(sessionId, {}), value);
      if (resolve && !selected) throw new UiError(UiErrorCode.UnsupportedOption);
      setProviderPreference(r.state, this.host.runtimes.provider(), id, value, selected?.provider);
    } else if (id === "mode") {
      r.modeRevision++;
      this.host.interactions.invalidateApprovals(chatKey, { code: "cancelled" });
      if (options.find(o => o.id === "mode")?.currentValue !== value) throw new UiError(UiErrorCode.UnsupportedOption);
      r.state.preferredMode = value;
      const caps = this.env.client().capabilities;
      if (isGuardedApproval(caps)) r.state.preferredModeBackend = caps.kind;
      else delete r.state.preferredModeBackend;
    }
    this.host.runtimes.save(chatKey, r);
  }

  resetCwd(chatKey: string): Promise<void> {
    return this.setCwd(chatKey, this.env.config.defaultCwd);
  }

  setCwd(chatKey: string, path: string): Promise<void> {
    this.host.userInput(chatKey);
    return this.env.controls.control(chatKey, async () => this.host.runtimes.saveDefaultCwd(chatKey, this.host.runtimes.acquire(chatKey), this.host.runtimes.cwd(path)));
  }
}
