import type {
  AcpConfigOption, AgentBackendKind, BackendCapabilities, CompatibleAgentBackend, SessionInfo, SessionUpdate,
} from "../../backend/types.js";
import { canonicalPath } from "../../path-utils.js";
import { UiError, UiErrorCode, type CardStatus } from "../../i18n.js";
import type { MemoryOptions } from "../memory/memory.js";
import { snapshotBotSkills } from "../skills/skills.js";
import { sessionBackend, type FrontendProvider, type StateStore } from "../state-store.js";
import { StaleChatOperation, type Runtime } from "./types.js";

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

export interface SessionLifecycleHost {
  readonly runtimes: Map<string, Runtime>;
  readonly queues: Map<string, Promise<unknown>>;
  readonly earlyMetadata: Map<string, Map<string, SessionUpdate>>;
  readonly sessionInstructionsEnabled: boolean;
  store(): StateStore;
  config(): {
    cancelTimeoutMs: number;
    defaultCwd: string;
    geminiFallbackModel?: string;
    geminiFallbackEffort?: string;
  };
  client(): CompatibleAgentBackend;
  provider(): FrontendProvider;
  backendCapabilities(): Readonly<BackendCapabilities>;
  isStopping(): boolean;
  isSwitching(): boolean;
  hasIsolatedRun(client: CompatibleAgentBackend, sessionId: string): boolean;
  runtime(chatKey: string): Runtime;
  cwd(path: string): string;
  memoryOptions(): MemoryOptions;
  checkGeneration(chatKey: string, gen: number): void;
  control<T>(chatKey: string, action: () => Promise<T>): Promise<T>;
  guarded<T>(chatKey: string, action: (gen: number) => Promise<T>, expired: T): Promise<T>;
  userInput(chatKey: string): void;
  save(chatKey: string, r: Runtime): void;
  clearMetadata(r: Runtime): void;
  metadata(r: Runtime, update: SessionUpdate): void;
  clearQueue(chatKey: string, notify?: boolean): void;
  flushAndResetAsyncOutput(chatKey: string): void;
  resetAsyncOutput(chatKey: string): void;
  deleteBackgroundTasks(sessionId: string): void;
  invalidateApprovals(chatKey: string, status: CardStatus): void;
  invalidateQuestions(chatKey: string, status: CardStatus): void;
  cancelRuntime(chatKey: string, r: Runtime): Promise<boolean>;
  adjustOpeningSessions(delta: number): number;
  adjustReadOnlyInFlight(delta: number): void;
  adopt(chatKey: string, r: Runtime, candidate: Runtime,
    session: { sessionId: string; configOptions: AcpConfigOption[] }, cwd: string, isNew: boolean, gen: number, assertLive?: () => void): Promise<void>;
}

/** Owns session acquisition, adoption, preference replay, listing/resolution, and config/cwd mutations. */
export class SessionLifecycle {
  private resumingSessions = new Map<string, string>();
  private sessionProviders = new WeakMap<SessionInfo, FrontendProvider>();
  private sessionBackends = new WeakMap<SessionInfo, AgentBackendKind>();

  constructor(private readonly host: SessionLifecycleHost) {}

  async closeProviderSession(client: CompatibleAgentBackend, id: string): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutMs = this.host.config().cancelTimeoutMs;
    try {
      await Promise.race([
        Promise.resolve().then(() => client.closeSession(id, { timeoutMs, resetOnTimeout: false })).catch(() => {}),
        new Promise<void>(resolve => { timer = setTimeout(resolve, timeoutMs); timer.unref(); }),
      ]);
    } finally { clearTimeout(timer); }
  }

  async ensure(r: Runtime, chatKey: string, gen: number, assertLive?: () => void): Promise<void> {
    this.host.checkGeneration(chatKey, gen);
    r.idleMs = 0;
    await this.host.client().ensureConnected(); this.host.checkGeneration(chatKey, gen);
    assertLive?.();
    if (r.state.activeSessionId && sessionBackend(r.state) !== this.host.backendCapabilities().kind) {
      delete r.state.activeSessionId; delete r.state.activeSessionCwd; delete r.state.activeSessionBackend;
      delete r.state.activeSessionProvider; delete r.state.sessionInstructionsPending;
      r.handoffPending = undefined; r.loaded = false; r.options = []; r.version++; this.host.clearMetadata(r);
      this.host.save(chatKey, r);
    }
    if ((r.state.activeSessionProvider ?? "subscription") !== this.host.provider()) {
      r.handoffPending ??= { fromProvider: r.state.activeSessionProvider ?? "subscription", previousSessionId: r.state.activeSessionId };
      delete r.state.activeSessionId; r.loaded = false;
    }
    if (r.state.activeSessionId && this.isSessionInUse(chatKey, r.state.activeSessionId))
      throw new UiError(UiErrorCode.SessionInUse);
    if (r.loaded) return;
    const cwd = this.host.cwd(r.state.activeSessionCwd ?? r.state.defaultCwd);
    if (assertLive && (!r.state.activeSessionId || cwd !== r.state.activeSessionCwd)) throw new StaleChatOperation();
    await this.openSession(chatKey, r, cwd, gen, r.state.activeSessionId, false, assertLive);
    this.host.checkGeneration(chatKey, gen);
  }

  private async openSession(chatKey: string, r: Runtime, cwd: string, gen: number, sessionId?: string, explicitResume = false, assertLive?: () => void): Promise<void> {
    this.host.checkGeneration(chatKey, gen);
    // Reserve synchronously before the RPC await: different chat queues may resume concurrently.
    if (sessionId) {
      if (this.isSessionInUse(chatKey, sessionId)) throw new UiError(UiErrorCode.SessionInUse);
      this.resumingSessions.set(sessionId, chatKey);
    }
    const client = this.host.client();
    // Detached candidate doubles as the pre-adoption snapshot. Never expose a tentative
    // ID/options/metadata through r, even while replay awaits backend configuration.
    const candidate: Runtime = { ...r, state: { ...r.state }, options: structuredClone(r.options),
      contextUsage: r.contextUsage && { ...r.contextUsage }, availableCommands: new Map(r.availableCommands),
      sessionAllowedPermissions: new Set(r.sessionAllowedPermissions), commandsWaiters: new Set() };
    // Explicit /resume never re-injects first-turn instructions; lazy wake-up preserves them.
    // Clear only the candidate so a failed resume retains the original retryable state.
    if (explicitResume) delete candidate.state.sessionInstructionsPending;
    this.host.resetAsyncOutput(chatKey);
    if (r.state.activeSessionId) this.host.deleteBackgroundTasks(r.state.activeSessionId);
    r.loaded = false; this.host.adjustOpeningSessions(1);
    try {
      // Scoped modes must be in effect at thread creation, before preference replay.
      const initial = this.host.backendCapabilities().scopedApprovalMode && r.state.preferredMode
        ? { approvalMode: r.state.preferredMode } : undefined;
      const session = sessionId
        ? await client.resumeSession(sessionId, cwd, assertLive ? { ...initial, requireExisting: true } : initial)
        : await client.newSession(cwd, initial);
      try {
        this.host.checkGeneration(chatKey, gen);
        assertLive?.();
        if (assertLive && session.sessionId !== sessionId) throw new StaleChatOperation();
        if (this.isSessionInUse(chatKey, session.sessionId)) throw new UiError(UiErrorCode.SessionInUse);
        this.resumingSessions.set(session.sessionId, chatKey);
        await this.host.adopt(chatKey, r, candidate, session, cwd, !sessionId, gen, assertLive);
      } catch (error) {
        // The original binding was never changed: failed new stays unbound, failed
        // resume retains its retryable ID. Do not release another chat's live handle.
        r.loaded = false;
        if (!this.isSessionInUse(chatKey, session.sessionId) && !this.host.hasIsolatedRun(client, session.sessionId)) {
          try { await client.closeSession(session.sessionId, { timeoutMs: this.host.config().cancelTimeoutMs, resetOnTimeout: false }); }
          catch { /* Cleanup is scoped to this handle, never reset the shared backend. */ }
        }
        throw error;
      } finally {
        this.host.earlyMetadata.delete(session.sessionId);
        if (this.resumingSessions.get(session.sessionId) === chatKey) this.resumingSessions.delete(session.sessionId);
      }
    } finally {
      if (sessionId && this.resumingSessions.get(sessionId) === chatKey) this.resumingSessions.delete(sessionId);
      if (!this.host.adjustOpeningSessions(-1)) this.host.earlyMetadata.clear();
    }
  }

  async adopt(chatKey: string, r: Runtime, candidate: Runtime,
    session: { sessionId: string; configOptions: AcpConfigOption[] }, cwd: string, isNew: boolean, gen: number, assertLive?: () => void): Promise<void> {
    this.host.checkGeneration(chatKey, gen);
    const epoch = candidate.sessionEpoch;
    this.host.clearMetadata(candidate);
    candidate.state.activeSessionId = session.sessionId; candidate.state.activeSessionCwd = cwd; candidate.state.activeSessionProvider = this.host.provider();
    candidate.state.activeSessionBackend = this.host.backendCapabilities().kind;
    if (isNew && this.host.sessionInstructionsEnabled) candidate.state.sessionInstructionsPending = true;
    candidate.options = session.configOptions; candidate.version++;
    // Stage replay and early metadata; loaded chats remain eligible for normal updates.
    await this.replay(candidate, chatKey, gen, assertLive); this.host.checkGeneration(chatKey, gen); assertLive?.();
    if (this.host.runtimes.get(chatKey) !== r || r.sessionEpoch !== epoch) throw new StaleChatOperation();
    for (const update of this.host.earlyMetadata.get(session.sessionId)?.values() ?? []) this.host.metadata(candidate, update);
    candidate.skillSnapshot = !isNew && this.host.sessionInstructionsEnabled ? snapshotBotSkills(this.host.memoryOptions()) : undefined;
    // /footer bypasses the control queue and may have changed while opening or replaying.
    if (r.state.footerEnabled !== undefined) candidate.state.footerEnabled = r.state.footerEnabled;
    this.host.save(chatKey, candidate);
    this.host.checkGeneration(chatKey, gen);
    // Publish only session binding/metadata, not mutable turn/queue/input bookkeeping.
    const keys = ["state", "options", "version", "compactFlushPending", "idleMs", "lastSkillNudgeAt", "lastSkillNudgeSkill",
      "skillSnapshot", "skillSnapshotPending", "sessionEpoch", "instructionsInFlight", "contextWarnTier", "contextUsage",
      "lastTurnUsage", "availableCommands", "commandsReady", "sessionAllowedPermissions", "consecutivePermissionDenies", "modeRevision"] as const;
    Object.assign(r, Object.fromEntries(keys.map(key => [key, candidate[key]])));
    r.loaded = true; r.idleMs = 0;
    for (const done of [...r.commandsWaiters]) done();
  }

  private async replay(r: Runtime, chatKey: string, gen: number, assertLive?: () => void): Promise<void> {
    const provider = this.host.provider(), cfg = this.host.config();
    const model = provider === "gemini_api" ? r.state.apiPreferredModel ?? cfg.geminiFallbackModel ?? "gemini-4-neon" : r.state.preferredModel;
    const effort = provider === "gemini_api" ? r.state.apiPreferredEffort ?? cfg.geminiFallbackEffort ?? "medium" : r.state.preferredEffort;
    // Model selection changes the available thought levels; inspect the refreshed options next.
    for (const [id, value] of [["model", model], ["thought_level", effort], ["mode", r.state.preferredMode]]) {
      const option = r.options.find(o => o.id === id);
      if (value && option && option.currentValue !== value && option.options.some(o => o.value === value)) {
        const options = await this.host.client().setConfigOption(r.state.activeSessionId!, id!, value);
        this.host.checkGeneration(chatKey, gen); assertLive?.(); r.options = options; r.version++;
      }
    }
  }

  async closeCurrent(chatKey: string, r: Runtime, gen: number, preserveBinding = false): Promise<void> {
    this.host.checkGeneration(chatKey, gen);
    this.host.clearQueue(chatKey, true);
    this.host.flushAndResetAsyncOutput(chatKey);
    const wasLoaded = r.loaded;
    r.handoffPending = undefined;
    r.loaded = false; // Ignore late updates while session/close is in flight.
    this.host.invalidateApprovals(chatKey, { code: "closed" });
    this.host.invalidateQuestions(chatKey, { code: "closed" });
    if (r.state.activeSessionId) this.host.deleteBackgroundTasks(r.state.activeSessionId);
    if (!preserveBinding) this.host.clearMetadata(r);
    if (r.state.activeSessionId && wasLoaded) {
      // A missing close acknowledgement must not reset other topics on the shared transport.
      try { await this.host.client().closeSession(r.state.activeSessionId, { resetOnTimeout: false }); } catch { /* already closed is idempotent */ }
    }
    this.host.checkGeneration(chatKey, gen);
    if (preserveBinding) return; // Keep the original retryable binding until adoption commits.
    r.loaded = false; r.options = []; r.version++;
    delete r.state.activeSessionId; delete r.state.activeSessionCwd; delete r.state.activeSessionBackend; delete r.state.sessionInstructionsPending;
    this.host.save(chatKey, r);
  }

  isSessionInUse(chatKey: string, sessionId: string): boolean {
    const resuming = this.resumingSessions.get(sessionId);
    const backendKind = this.host.backendCapabilities().kind, provider = this.host.provider();
    return this.host.hasIsolatedRun(this.host.client(), sessionId) || (resuming !== undefined && resuming !== chatKey) ||
      [...this.host.runtimes].some(([key, other]) => key !== chatKey && other.state.activeSessionId === sessionId && sessionBackend(other.state) === backendKind && (other.state.activeSessionProvider ?? "subscription") === provider) ||
      this.host.store().entries().some(([key, state]) => key !== chatKey && state.activeSessionId === sessionId && sessionBackend(state) === backendKind && (state.activeSessionProvider ?? "subscription") === provider);
  }

  newSession(chatKey: string, path?: string, force = false): Promise<void> {
    this.host.userInput(chatKey);
    return this.host.guarded(chatKey, async gen => {
      const r = this.host.runtime(chatKey);
      if (r.tracker.activeTurn && !force) throw new UiError(UiErrorCode.TaskRunning);
      const cwd = this.host.cwd(path ?? r.state.defaultCwd);
      if (r.tracker.activeTurn) await this.host.cancelRuntime(chatKey, r);
      this.host.checkGeneration(chatKey, gen);
      await this.host.client().ensureConnected(); this.host.checkGeneration(chatKey, gen);
      await this.closeCurrent(chatKey, r, gen); this.host.checkGeneration(chatKey, gen);
      await this.openSession(chatKey, r, cwd, gen);
    }, undefined);
  }

  resumeSession(chatKey: string, session: SessionInfo): Promise<void> {
    this.host.userInput(chatKey);
    return this.host.guarded(chatKey, async gen => {
      const r = this.host.runtime(chatKey);
      if (r.tracker.activeTurn) throw new UiError(UiErrorCode.ResumeWhileRunning);
      const backendKind = this.host.backendCapabilities().kind, provider = this.host.provider();
      const sourceBackend = this.sessionBackends.get(session);
      if ((sourceBackend !== undefined && sourceBackend !== backendKind) ||
        (sourceBackend === undefined && this.host.store().entries().some(([, state]) =>
          state.activeSessionId === session.sessionId && sessionBackend(state) !== backendKind)))
        throw new UiError(UiErrorCode.BackendChanged);
      const source = this.sessionProviders.get(session);
      if (source !== undefined && source !== provider) throw new UiError(UiErrorCode.ProviderChanged);
      // Old subscription callers may supply an ID directly. API/unowned cross-provider
      // candidates must first be proven to exist in the current provider's own list.
      if (source === undefined && (provider === "gemini_api" ||
        (r.state.activeSessionId === session.sessionId && (r.state.activeSessionProvider ?? "subscription") !== provider))) {
        const candidates = await this.providerSessions(r.state.defaultCwd); this.host.checkGeneration(chatKey, gen);
        if (!candidates.some(candidate => candidate.sessionId === session.sessionId &&
          normalizedCwd(candidate.cwd) === normalizedCwd(session.cwd))) throw new UiError(UiErrorCode.ProviderChanged);
      }
      // A session must not be simultaneously owned by two chats.
      if (this.isSessionInUse(chatKey, session.sessionId))
        throw new UiError(UiErrorCode.SessionInUse);
      const cwd = this.host.cwd(session.cwd ?? r.state.defaultCwd);
      await this.host.client().ensureConnected(); this.host.checkGeneration(chatKey, gen);
      await this.closeCurrent(chatKey, r, gen, true); this.host.checkGeneration(chatKey, gen);
      await this.openSession(chatKey, r, cwd, gen, session.sessionId, true);
    }, undefined);
  }

  private async providerSessions(cwd: string): Promise<SessionInfo[]> {
    // Keep local-first selection in the manager even when the backend scans all headers.
    const provider = this.host.provider(), { kind: backendKind, listSessionsScope } = this.host.backendCapabilities();
    const sessions = await this.host.client().listSessions(listSessionsScope === "all" ? undefined : cwd);
    for (const session of sessions) { this.sessionProviders.set(session, provider); this.sessionBackends.set(session, backendKind); }
    return sessions;
  }

  async listSessions(chatKey: string, all = false): Promise<SessionInfo[]> {
    // Wait for existing controls without becoming control work ourselves, but fence provider switches.
    this.host.adjustReadOnlyInFlight(1);
    try {
      await this.host.queues.get(chatKey)?.catch(() => {});
      if (this.host.isStopping()) throw new UiError(UiErrorCode.Stopping);
      if (this.host.isSwitching()) throw new UiError(UiErrorCode.ProviderSwitching);
      const cwd = this.host.runtime(chatKey).state.defaultCwd;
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
    const all = recentUniqueSessions(await this.host.control(chatKey, () => this.providerSessions(this.host.runtime(chatKey).state.defaultCwd)));
    const exact = all.find(s => s.sessionId === query);
    if (exact) return exact;
    const matches = query ? all.filter(s => s.sessionId.startsWith(query)) : [];
    if (matches.length !== 1) throw new UiError(UiErrorCode.SessionNotUnique);
    return matches[0]!;
  }

  setConfig(chatKey: string, id: string, value: string): Promise<void> {
    this.host.userInput(chatKey);
    return this.host.guarded(chatKey, async gen => {
      const r = this.host.runtime(chatKey); await this.ensure(r, chatKey, gen); this.host.checkGeneration(chatKey, gen);
      await this.applyConfig(chatKey, r, gen, id, value);
    }, undefined);
  }

  /** Inside the caller's control transaction. A successful remote change is not rolled back. */
  async applyConfig(chatKey: string, r: Runtime, gen: number, id: string, value: string, onApplied?: () => void): Promise<void> {
    const epoch = r.sessionEpoch;
    const option = r.options.find(o => o.id === id);
    if (!option || !option.options.some(o => o.value === value)) throw new UiError(UiErrorCode.UnsupportedOption);
    const options = await this.host.client().setConfigOption(r.state.activeSessionId!, id, value);
    onApplied?.();
    if (!r.loaded || r.sessionEpoch !== epoch || this.host.isStopping()) throw new StaleChatOperation();
    this.host.checkGeneration(chatKey, gen); r.options = options; r.version++;
    const provider = this.host.provider();
    if (id === "model") {
      if (provider === "gemini_api") r.state.apiPreferredModel = value; else r.state.preferredModel = value;
    } else if (id === "thought_level") {
      if (provider === "gemini_api") r.state.apiPreferredEffort = value; else r.state.preferredEffort = value;
    } else if (id === "mode") {
      r.state.preferredMode = value;
      const caps = this.host.backendCapabilities();
      if (caps.scopedApprovalMode) r.state.preferredModeBackend = caps.kind;
      else delete r.state.preferredModeBackend;
      r.modeRevision++;
      r.sessionAllowedPermissions.clear();
      r.consecutivePermissionDenies = 0;
      this.host.invalidateApprovals(chatKey, { code: "cancelled" });
    }
    this.host.save(chatKey, r);
  }

  resetCwd(chatKey: string): Promise<void> {
    return this.setCwd(chatKey, this.host.config().defaultCwd);
  }

  setCwd(chatKey: string, path: string): Promise<void> {
    this.host.userInput(chatKey);
    return this.host.control(chatKey, async () => this.saveDefaultCwd(chatKey, this.host.runtime(chatKey), this.host.cwd(path)));
  }

  /** Called inside a chat control with an already validated directory. save() also mutates updatedAt. */
  saveDefaultCwd(chatKey: string, r: Runtime, defaultCwd: string): void {
    const previous = r.state;
    r.state = { ...previous, defaultCwd };
    try { this.host.save(chatKey, r); } catch (error) { r.state = previous; throw error; }
  }
}
