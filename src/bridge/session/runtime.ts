import { isGuardedApproval, type AgentBackend, type CronToolOptions, type ProviderControl } from "../../backend/types.js";
import { brainMcpOptions } from "../../backend/brain-mcp.js";
import type { CoreRuntimeConfig, ProviderSettings } from "../../config.js";
import { resolveLocale, UiError, UiErrorCode, type Locale } from "../../i18n.js";
import { log } from "../../logger.js";
import { capabilityDenial, normalizeCapabilityPolicy } from "../../policy/capability-policy.js";
import { migrateApprovalMode } from "../../policy/permission-policy.js";
import { validateBookmarkCwd, validateCwd } from "../../workspace-paths.js";
import { parentChatKey, parseChatKey } from "../chat-key.js";
import type { MemoryOptions } from "../memory/memory.js";
import { inheritPreferences, providerPreferences, savedModelProvider, sessionBackend, type ChatState, type FrontendProvider, type StateStore } from "../state-store.js";
import type { UploadDirName } from "../uploads.js";
import type { AsyncOutputOptions } from "./async-output.js";
import type { ChatControl } from "./chat-control.js";
import type { ChannelInstructions } from "./instructions.js";
import { ToolLoopGuard } from "./tool-loop-guard.js";
import { eventTurn, TurnTracker, type ActiveTurn, type TurnOutcome } from "./turn-tracker.js";
import type { BridgeEvent, Runtime } from "./types.js";
import type { Watch } from "./watch.js";

export type SessionManagerOptions = ProviderSettings & CronToolOptions & Pick<CoreRuntimeConfig,
  "knowledgeRoot" | "knowledgeSkills" | "knowledgeInbox" | "rgBinary" | "defaultCwd" | "allowedCwdRoots" | "stateFile" | "cancelTimeoutMs" | "quietNoticeMs">
  & Partial<Pick<CoreRuntimeConfig,
    "wandaHome" | "sharedContextEnabled" | "rosterEnabled" | "locale" | "replyFooterEnabled" | "historyArchiveEnabled" |
    "capabilityPolicy" | "contextWarnPercent" | "mcpEnabled" |
    "toolLoopGuardEnabled" | "bgTimeoutSeconds" | "claudeApprovalMode" | "codexApprovalMode" | "piApprovalMode" |
    "sessionIdleTimeoutMs" | "sessionAutoResetIdleMs" | "sessionRolloverHandoff">>
  & { asyncOutput?: AsyncOutputOptions; sessionInstructions?: boolean; idleTickMs?: number; now?: () => number;
    /** Exact extension names for replay and reaction checks only. Does not authorize tools. */
    readOnlyTools?: readonly string[];
    channel?: string; channelInstructions?: ChannelInstructions; uploadDirName?: UploadDirName };

export function mountedCron(config: SessionManagerOptions, unattended = false) {
  const { cronTools, capabilityPolicy, agentBackend } = config;
  if (!config.allowedIds?.size || config.mcpEnabled === false || !cronTools || cronTools === "none") return "none";
  const prefix = agentBackend === "pi" ? "mcp__wanda_brain__" : "mcp__wanda-brain__";
  const denied = (name: string) => capabilityDenial(capabilityPolicy, { mcpServer: "wanda-brain", name: prefix + name });
  if (denied("cron_list")) return "none";
  return unattended || denied("cron_upsert") || denied("cron_delete") ? "readonly" : cronTools;
}

export function cronDestination(config: SessionManagerOptions, chatKey: string) {
  if (config.cronTools !== "full") return;
  if (config.channel !== "telegram") return config.cronDestination;
  const { chatId, threadId } = parseChatKey(chatKey);
  if (config.allowedIds?.has(Number(chatId))) return { chatId: Number(chatId), threadId };
}

export function sessionManagerOptions(config: SessionManagerOptions): SessionManagerOptions {
  const { cancelTimeoutMs, quietNoticeMs, locale, replyFooterEnabled, contextWarnPercent, toolLoopGuardEnabled,
    bgTimeoutSeconds, claudeApprovalMode, codexApprovalMode, piApprovalMode, sessionIdleTimeoutMs, sessionAutoResetIdleMs,
    sessionRolloverHandoff, asyncOutput, sessionInstructions, idleTickMs, now, channel, channelInstructions, uploadDirName } = config;
  return { ...brainMcpOptions(config), capabilityPolicy: normalizeCapabilityPolicy(config.capabilityPolicy),
    cancelTimeoutMs, quietNoticeMs, locale, replyFooterEnabled, contextWarnPercent,
    toolLoopGuardEnabled, bgTimeoutSeconds, claudeApprovalMode, codexApprovalMode, piApprovalMode, sessionIdleTimeoutMs,
    sessionAutoResetIdleMs, sessionRolloverHandoff, asyncOutput, sessionInstructions, idleTickMs, now, channel, channelInstructions, uploadDirName };
}

export interface SessionEnvironment {
  readonly config: SessionManagerOptions;
  readonly store: StateStore;
  readonly controls: ChatControl;
  now(): number;
  client(): AgentBackend;
  hasSandboxedFsTool(sessionId: string, name: string): boolean;
  checkedClient(client?: AgentBackend): AgentBackend;
  emit(event: BridgeEvent): void;
  isStopping(): boolean;
  isSwitching(): boolean;
}

/** Only acquire() creates a chat. Event handlers and late continuations use get(). */
export class SessionRuntimes {
  private readonly byChat = new Map<string, Runtime>();
  private nextInputRevision = 0;
  constructor(private readonly env: SessionEnvironment, private readonly subscription: AgentBackend,
    private readonly defaults: ProviderControl["defaults"],
    private readonly watch: Pick<Watch, "track" | "setBusy">,
    private readonly userInput: (key: string) => void,
    private readonly readOnlyTools: ReadonlySet<string>,
    private readonly completed: (key: string, r: Runtime, turn: ActiveTurn, outcome: TurnOutcome) => void) {}

  get all(): ReadonlyMap<string, Runtime> { return this.byChat; }
  get(key: string) { return this.byChat.get(key); }
  get size() { return this.byChat.size; }
  has(key: string) { return this.byChat.has(key); }
  delete(key: string) {
    this.byChat.delete(key);
    this.transientLocales.delete(key);
    try { this.env.store.delete(key); } catch { log("state_invalid"); }
  }
  nextRevision() { return ++this.nextInputRevision; }
  provider() { return this.subscription.providerControl?.active ?? "subscription"; }
  providerPreferences(state: ChatState | undefined, provider = this.provider()) {
    return providerPreferences(state, provider, this.defaults?.(provider));
  }
  preferences(key: string | undefined, provider: FrontendProvider) {
    const r = key ? this.get(key) : undefined;
    const live = r?.session && provider === this.provider() && this.ownsSession(r) ? r.session : undefined;
    const state = r?.state ?? (key ? this.env.store.get(key) : undefined);
    const saved = this.providerPreferences(state, provider);
    const current = (id: string) => live?.options.find(o => o.id === id)?.currentValue || undefined;
    return { live: live && { sessionId: state?.activeSessionId, model: current("model") },
      savedProvider: savedModelProvider(state, provider), savedModel: saved.model,
      inheritedEffort: current("thought_level") ?? saved.effort };
  }
  resetIdle(chatKey: string): void {
    const r = this.byChat.get(chatKey);
    if (r) r.idleMs = 0;
  }
  ownsSession(r: Pick<Runtime, "state">): boolean {
    return sessionBackend(r.state) === this.subscription.capabilities.kind &&
      (r.state.activeSessionProvider ?? "subscription") === this.provider();
  }
  private readonly transientLocales = new Map<string, Locale>();
  acquire(chatKey: string): Runtime {
    let r = this.byChat.get(chatKey);
    if (!r) {
      let state = this.env.store.get(chatKey);
      if (!state) {
        state = { defaultCwd: this.env.config.defaultCwd, updatedAt: new Date().toISOString() };
        const parentKey = parentChatKey(chatKey);
        const parent = parentKey ? this.byChat.get(parentKey)?.state ?? this.env.store.get(parentKey) : undefined;
        if (parent) inheritPreferences(state, parent);
      }
      const locale = this.transientLocales.get(chatKey);
      if (locale) state.locale = locale;
      this.transientLocales.delete(chatKey);
      // A legacy auto preference is not permission to grant a different backend full access.
      const caps = this.subscription.capabilities;
      if ((isGuardedApproval(caps) || state.preferredModeBackend) && state.preferredModeBackend !== caps.kind) {
        delete state.preferredMode; delete state.preferredModeBackend;
      }
      if (state.preferredMode !== undefined) {
        const migrated = migrateApprovalMode(state.preferredMode);
        if (!migrated) { delete state.preferredMode; delete state.preferredModeBackend; }
        else if (migrated.deprecated) { state.preferredMode = migrated.mode; log("deprecated_approval_mode"); }
      }
      r = { state, modeRevision: 0, taskQueue: [], queuePaused: false, guard: new ToolLoopGuard(), archiveTurn: true, idleMs: 0, inputRevision: this.nextRevision(), version: 0, sessionEpoch: 0, archiveOrigin: "interactive", tracker: new TurnTracker((turn, start) => {
        if (start) {
          r!.guard = new ToolLoopGuard();
          this.watch.track(turn.sessionId); this.watch.setBusy(turn.sessionId, this.busy(r!));
        }
        this.env.emit({ kind: start ? "turn-start" : "turn-update", chatKey, turn });
      }, (turn, outcome) => {
        this.completed(chatKey, r!, turn, outcome);
      }, { backendKind: caps.kind, readOnlyTools: this.readOnlyTools, hasSandboxedFsTool: this.env.hasSandboxedFsTool }) };
      this.byChat.set(chatKey, r);
    }
    return r;
  }
  memoryOptions(): MemoryOptions {
    return {
      ...(this.env.config.knowledgeRoot ? { knowledgeRoot: this.env.config.knowledgeRoot } : {}),
      ...(this.env.config.knowledgeSkills !== undefined ? { knowledgeSkills: [...this.env.config.knowledgeSkills] } : {}),
      ...(this.env.config.knowledgeInbox ? { knowledgeInbox: this.env.config.knowledgeInbox } : {}),
      ...(this.env.config.rgBinary ? { rgBinary: this.env.config.rgBinary } : {}),
      ...(this.env.config.wandaHome ? { wandaHome: this.env.config.wandaHome } : {}),
      ...(this.env.config.sharedContextEnabled !== undefined ? { sharedContextEnabled: this.env.config.sharedContextEnabled } : {}),
      ...(this.env.config.rosterEnabled !== undefined ? { rosterEnabled: this.env.config.rosterEnabled } : {}),
      defaultCwd: this.env.config.defaultCwd, allowedRoots: [...this.env.config.allowedCwdRoots], stateFile: this.env.config.stateFile,
    };
  }
  findSession(id: string): [string, Runtime] | undefined {
    for (const entry of this.byChat) if (entry[1].session && entry[1].state.activeSessionId === id) return entry;
  }
  busy(r: Runtime): boolean {
    return !!((r.state.activeSessionId && this.env.client().hasBackgroundWork?.(r.state.activeSessionId)) || r.tracker.activeTurn?.activeToolsOverflow || r.tracker.activeTurn?.activeTools.size || r.tracker.activeTurn?.pendingApprovals.size || r.tracker.activeTurn?.pendingQuestions.size);
  }
  markInstructionsPending(chatKey: string, r: Runtime, options?: { expectedEpoch?: number; expectedSessionId?: string }): void {
    if (this.env.config.sessionInstructions === false || this.env.isStopping() || this.env.controls.isDeleting(chatKey) ||
      this.get(chatKey) !== r || !r.session ||
      (options?.expectedEpoch !== undefined && options.expectedEpoch !== r.sessionEpoch) ||
      (options?.expectedSessionId !== undefined && options.expectedSessionId !== r.state.activeSessionId)) return;
    // Even an already pending write can have been prepared before this compaction.
    r.session.freshSession = false;
    r.session.instructionsRevision++;
    if (r.state.sessionInstructionsPending) return;
    r.state.sessionInstructionsPending = true;
    try { this.save(chatKey, r); } catch { log("state_invalid"); }
  }
  save(chatKey: string, r: Pick<Runtime, "state">): void {
    r.state.updatedAt = new Date().toISOString(); this.env.store.set(chatKey, r.state);
  }
  cwd(path: string): string { return validateCwd(path, this.env.config.allowedCwdRoots, this.env.config.stateFile); }
  locale(chatKey: string): Locale {
    const saved = (key: string) => this.byChat.get(key)?.state.locale ?? this.env.store.get(key)?.locale ?? this.transientLocales.get(key);
    const parent = parentChatKey(chatKey);
    return resolveLocale(undefined, this.env.config.locale ?? "auto", saved(chatKey) ?? (parent ? saved(parent) : undefined));
  }
  setLocale(chatKey: string, locale: Locale): void {
    const r = this.byChat.get(chatKey), state = r?.state ?? this.env.store.get(chatKey);
    const resolved = resolveLocale(locale, this.env.config.locale ?? "auto");
    if (!state) {
      if (this.transientLocales.size >= 256) this.transientLocales.delete(this.transientLocales.keys().next().value!);
      this.transientLocales.set(chatKey, resolved);
      return;
    }
    if (state.locale === resolved) return;
    if (r && !this.env.store.get(chatKey)) { r.state.locale = resolved; return; }
    const next = { ...state, locale: resolved };
    this.save(chatKey, { state: next });
    if (r) r.state = next;
  }
  footerEnabled(chatKey: string): boolean {
    return this.acquire(chatKey).state.footerEnabled ?? this.env.config.replyFooterEnabled ?? true;
  }
  setFooterEnabled(chatKey: string, enabled: boolean): boolean {
    const r = this.acquire(chatKey), previous = r.state;
    if (previous.footerEnabled === enabled && this.env.store.get(chatKey)) return enabled;
    r.state = { ...previous, footerEnabled: enabled };
    try { this.save(chatKey, r); } catch (error) { r.state = previous; throw error; }
    return enabled;
  }
  snapshot(chatKey: string) {
    const r = this.acquire(chatKey);
    const sessionStatus: "running" | "hibernated" | "none" = r.session ? "running" :
      r.state.activeSessionId && this.ownsSession(r) ? "hibernated" : "none";
    return { state: { ...r.state }, options: r.session?.options ?? [], version: r.version, turn: r.tracker.activeTurn && eventTurn(r.tracker.activeTurn), loaded: !!r.session, sessionStatus,
      contextUsage: r.session?.contextUsage ? { ...r.session?.contextUsage } : undefined, lastTurnUsage: r.session?.lastTurnUsage,
      availableCommands: new Set([...r.session?.availableCommands.values() ?? []].map(command => command.name)),
      availableCommandList: [...r.session?.availableCommands.values() ?? []].map(command => ({ ...command })) };
  }
  outboundBaseCwd(chatKey: string): string {
    const r = this.acquire(chatKey);
    return this.ownsSession(r) && r.state.activeSessionCwd ? r.state.activeSessionCwd : r.state.defaultCwd;
  }
  canSetCwdBookmark(chatKey: string): boolean {
    if (this.env.isStopping() || this.env.isSwitching() || this.env.controls.isDeleting(chatKey)) return false;
    // A late click cannot bootstrap a deleted topic, even after its deletion control has drained.
    return !this.env.controls.generations.has(chatKey) || (this.byChat.has(chatKey) && !!this.env.store.get(chatKey));
  }
  async setCwdBookmark(chatKey: string, rawPath: string, expectedCanonicalPath: string,
    live: () => boolean = () => true): Promise<"applied" | "unchanged" | "expired"> {
    if (!this.canSetCwdBookmark(chatKey)) return "expired";
    try {
      return await this.env.controls.guarded<"applied" | "unchanged" | "expired">(chatKey, async () => {
        if (!live() || !this.canSetCwdBookmark(chatKey)) return "expired";
        let cwd: string;
        try { cwd = validateBookmarkCwd(rawPath, this.env.config.allowedCwdRoots, this.env.config.stateFile); }
        catch { return "expired"; }
        if (cwd !== expectedCanonicalPath) return "expired";
        const r = this.acquire(chatKey);
        if (cwd === r.state.defaultCwd) return "unchanged";
        this.saveDefaultCwd(chatKey, r, cwd);
        this.userInput(chatKey);
        return "applied";
      }, "expired");
    } catch (error) {
      if (error instanceof UiError && error.code === UiErrorCode.Stopping) return "expired";
      throw error;
    }
  }
  /** Called inside a chat control with an already validated directory. save() also mutates updatedAt. */
  saveDefaultCwd(chatKey: string, r: Runtime, defaultCwd: string): void {
    const previous = r.state;
    r.state = { ...previous, defaultCwd };
    try { this.save(chatKey, r); } catch (error) { r.state = previous; throw error; }
  }
}
