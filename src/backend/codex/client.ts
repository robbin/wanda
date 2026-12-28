import { BackendEvents, DenyCircuitBreaker } from "../rpc-channel.js";
import type { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { buildBackendChildEnv, type RuntimeBotRouting } from "../child-environment.js";
import { redact } from "../../logger.js";
import { isCronTool } from "../../policy/brain-tools.js";
import { sessionBrain, brainMcpOptions, type BrainMcpOptions } from "../brain-mcp.js";
import { mcpServerAllowed, type CapabilityPolicy } from "../../policy/capability-policy.js";
import { migrateApprovalMode, type ApprovalMode as Mode } from "../../policy/permission-policy.js";
import { CODEX_CAPABILITIES, BackendRpcError, type AcpCallOptions, type AgentBackend,
  type CompactResult, type ElicitationResult, type PermissionOutcome,
  type PromptContentBlock, type PromptResult, type RpcId, type SessionInfo, type SessionOpenOptions, type SessionUpdate, type SteerResult } from "../types.js";
import { classify, commandMethod, decision, mcpMethod, patchMethod, PatchIndex, policy, sandboxPolicy, validMcpServer } from "./approvals.js";
import { configOptions, inputBlocks, listPages, loadModels, parseRateLimits, threadConfig, type Model, type Settings } from "./protocol.js";
import { isPlainObject as object } from "../../core/values.js";
import { CodexServer, startServer, validId, type EventFrame, type Fields } from "./transport.js";

interface Options {
  capabilityPolicy?: CapabilityPolicy;
  resolveSkillRoots?: (brain: BrainMcpOptions) => string[];
  toolsDisabledCwd?: string;
  binary?: string; env?: NodeJS.ProcessEnv; runtimeRouting?: RuntimeBotRouting; spawn?: typeof spawn; startupTimeoutMs?: number;
  model?: string; effort?: string; serviceTier?: string; approvalMode?: Mode;
}
interface Session extends Settings {
  id: string; cwd: string; unattended: boolean; brain?: BrainMcpOptions; turn?: Turn; used?: number;
}
interface Turn {
  id?: string; cancelled: boolean; compact: boolean; denies: DenyCircuitBreaker; onPermissionAbort?: () => void; patches: PatchIndex;
  postCompactUsed?: number; unpairedCompaction?: "item/completed" | "thread/compacted";
  streamed: Set<string>; done: ReturnType<typeof Promise.withResolvers<PromptResult>>;
}
interface Callback { server: CodexServer; session: Session; turn: Turn; method: string; id: RpcId; form: boolean; itemId?: string }
const toolNames = new Set(["commandExecution", "fileChange", "mcpToolCall", "dynamicToolCall", "collabAgentToolCall", "webSearch", "imageView", "imageGeneration"]);
const invalid = () => new Error("codex_invalid_response");
const unavailable = () => new Error("codex_session_unavailable");

/** One app-server for all threads, with local, non-reusable callback IDs across reconnects. */
export class CodexAppServerClient extends BackendEvents implements AgentBackend {
  readonly capabilities = CODEX_CAPABILITIES;
  private server?: CodexServer;
  private connecting?: Promise<void>;
  private reclaiming?: Promise<void>;
  private startup = new AbortController();
  private disposed = false;
  private brain?: BrainMcpOptions;
  private models = new Map<string, Model>();
  private sessions = new Map<string, Session>();
  private callbacks = new Map<RpcId, Callback>();
  private sequence = 0;
  constructor(private options: Options = {}) { super("codex", options.capabilityPolicy); }
  get pid() { return this.server?.pid; }
  get connected() { return this.server?.alive ?? false; }
  configureBrain(options: BrainMcpOptions) { this.brain = brainMcpOptions(options); }
  private emit(id: string, update: SessionUpdate) { for (const fn of this.updates) fn(id, update); }
  async ensureConnected() {
    this.checkCapabilityPolicy();
    if (this.disposed) throw new Error("codex_disposed");
    if (this.connected) return;
    if (this.connecting) return this.connecting;
    this.startup = new AbortController();
    this.connecting = this.connect(this.startup.signal).finally(() => { this.connecting = undefined; });
    return this.connecting;
  }
  private async connect(signal: AbortSignal) {
    await this.reclaiming;
    signal.throwIfAborted();
    const server = await startServer({ binary: this.options.binary ?? "codex", env: buildBackendChildEnv(this.options.env, this.options.runtimeRouting),
      cwd: this.options.toolsDisabledCwd ?? this.brain?.defaultCwd, spawn: this.options.spawn, signal, timeoutMs: this.options.startupTimeoutMs ?? 90_000,
      onFrame: (s, f) => this.frame(s, f), onDisconnect: s => this.detach(s, "disconnected"),
    }, async (s, ready) => {
      const extraRoots = this.brain ? this.options.resolveSkillRoots?.(this.brain) ?? [] : [];
      if (extraRoots.length) await s.call("skills/extraRoots/set", { extraRoots }, { signal: ready });
      this.models = await loadModels(s, ready);
    });
    if (signal.aborted || !server.alive) { await server.close(); throw new Error("codex_disconnected"); }
    this.server = server;
  }
  private detach(server: CodexServer, reason: string) {
    if (this.server !== server) return;
    this.server = undefined;
    this.reclaiming = server.close();
    void this.reclaiming.catch(() => {});
    this.callbacks.clear();
    for (const s of this.sessions.values()) s.turn?.done.reject(new Error("codex_disconnected"));
    this.sessions.clear();
    for (const fn of this.disconnects) fn(reason);
  }
  async forceReset(reason: string) {
    this.startup.abort();
    const server = this.server;
    if (server) this.detach(server, reason);
    await this.reclaiming;
    await this.connecting?.catch(() => {});
  }
  async dispose() { this.disposed = true; await this.forceReset("disposed"); }
  private get(id: string) {
    const session = this.sessions.get(id);
    if (!session || !this.connected) throw unavailable();
    return session;
  }
  newSession(cwd: string, options: SessionOpenOptions = {}) { return this.open(cwd, options); }
  resumeSession(id: string, cwd: string, options: Pick<SessionOpenOptions, "approvalMode" | "cronDestination"> = {}) { return this.open(cwd, options, id); }
  private async open(cwd: string, options: SessionOpenOptions, id?: string) {
    if (!isAbsolute(cwd) || id !== undefined && (!validId(id) || this.sessions.has(id))) throw invalid();
    await this.ensureConnected();
    const server = this.server!, brain = sessionBrain(this.brain, options, "codex");
    const config = mcpServerAllowed(this.capabilityPolicy, "wanda-brain") ? threadConfig(brain) : undefined;
    const unattended = !!options.ephemeral && !options.interactive;
    const mode = unattended ? options.approvedFull ? "auto" : "plan" : migrateApprovalMode(options.approvalMode ?? this.options.approvalMode ?? "default")?.mode;
    if (!mode) throw invalid();
    const serviceTier = this.options.serviceTier || undefined;
    const params = { cwd, ...(this.options.toolsDisabledCwd ? { environments: [], dynamicTools: [] } : {}), ...policy(mode, unattended && brain?.cronTools === "readonly"), sandbox: mode === "plan" ? "read-only" : "danger-full-access", config,
      model: this.options.model || undefined, ...(serviceTier ? { serviceTier } : {}), ...(id ? { threadId: id, excludeTurns: true } : { ephemeral: !!options.ephemeral }) };
    const data = await server.call(id ? "thread/resume" : "thread/start", params, {
      ...options, onLateResult: result => {
        // The bridge expects a normalized id, not a thread/start envelope. A stale
        // generation must never unsubscribe a newly opened thread with the same id.
        if (this.server !== server || !object(result) || !object(result.thread) || !validId(result.thread.id) ||
            this.sessions.has(result.thread.id)) return;
        const sessionId = result.thread.id;
        if (options.onLateResult) options.onLateResult({ sessionId });
        else void server.call("thread/unsubscribe", { threadId: sessionId }, { resetOnTimeout: false }).catch(() => {});
      },
    });
    if (this.server !== server || !object(data) || !object(data.thread) || !validId(data.thread.id) ||
        id && data.thread.id !== id || this.sessions.has(data.thread.id)) throw invalid();
    const threadId = data.thread.id;
    const model = typeof data.model === "string" ? data.model : this.options.model ||
      [...this.models].find(([, m]) => m.isDefault)?.[0] || this.models.keys().next().value;
    if (!validId(model) || data.approvalPolicy !== params.approvalPolicy || data.approvalsReviewer !== "user" || options.ephemeral && data.thread.ephemeral !== true ||
        mode === "plan" && (!object(data.sandbox) || data.sandbox.type !== "readOnly" || data.sandbox.networkAccess !== false)) {
      await server.call("thread/unsubscribe", { threadId }, { resetOnTimeout: false }).catch(() => {});
      throw invalid();
    }
    const configuredEffort = unattended && options.deferEffort ? undefined : this.options.effort;
    const session: Session = { id: threadId, cwd, model, mode, unattended, brain: brain && { ...brain, mcpEnabled: !!config },
      effort: configuredEffort || (validId(data.reasoningEffort) ? data.reasoningEffort : this.models.get(model)?.defaultReasoningEffort) };
    this.sessions.set(threadId, session);
    this.emit(threadId, { sessionUpdate: "available_commands_update", availableCommands: [] });
    return { sessionId: threadId, configOptions: configOptions(this.models, session) };
  }
  async closeSession(id: string, options: AcpCallOptions = {}) {
    const session = this.sessions.get(id), server = this.server;
    if (!server) return;
    if (session?.turn) {
      const turn = session.turn;
      if (!turn.cancelled) void this.cancel(id).catch(() => {});
      this.finish(session, turn, new Error("codex_closed"));
    }
    this.sessions.delete(id);
    await server.call("thread/unsubscribe", { threadId: id }, { ...options, resetOnTimeout: false });
  }
  async listSessions(cwd?: string): Promise<SessionInfo[]> {
    await this.ensureConnected();
    const entries = await listPages(this.server!, "thread/list", { archived: false, cwd, currentAccountOnly: true });
    return entries.flatMap(entry => {
      if (!object(entry) || !validId(entry.id) || entry.ephemeral || typeof entry.cwd !== "string" || !isAbsolute(entry.cwd)) return [];
      const time = typeof entry.updatedAt === "number" ? new Date(entry.updatedAt * 1000) : undefined;
      const title = typeof entry.name === "string" ? entry.name : typeof entry.preview === "string" ? entry.preview : "";
      return [{ sessionId: entry.id, cwd: entry.cwd, title: redact(title).replace(/[\p{Cc}\p{Cf}]/gu, " ").slice(0, 160),
        updatedAt: time && Number.isFinite(time.getTime()) ? time.toISOString() : undefined }];
    });
  }
  async getRateLimits(options: AcpCallOptions = {}) {
    await this.ensureConnected();
    return parseRateLimits(await this.server!.call("account/rateLimits/read", {}, { ...options, resetOnTimeout: false }));
  }
  async setConfigOption(id: string, key: string, value: string, options: AcpCallOptions = {}) {
    const s = this.get(id);
    options.signal?.throwIfAborted();
    if (s.turn || !configOptions(this.models, s).find(o => o.id === key)?.options.some(o => o.value === value)) throw invalid();
    // Apply settings atomically with turn/start. Never change approval policy under an in-flight request.
    if (key === "model") { s.model = value; s.effort = this.models.get(value)?.defaultReasoningEffort; }
    else if (key === "thought_level") s.effort = value;
    else if (key === "mode" && !s.unattended) s.mode = value as Mode;
    else throw invalid();
    return configOptions(this.models, s);
  }
  private begin(s: Session, compact: boolean): Turn {
    if (s.turn) throw new Error("codex_busy");
    const turn: Turn = { compact, cancelled: false, denies: new DenyCircuitBreaker(), patches: new PatchIndex(), streamed: new Set(), done: Promise.withResolvers() };
    void turn.done.promise.catch(() => {});
    return s.turn = turn;
  }
  prompt(id: string, content: string | PromptContentBlock[], options: AcpCallOptions = {}) {
    options.signal?.throwIfAborted();
    const s = this.get(id), server = this.server!, input = inputBlocks(content), turn = this.begin(s, false);
    turn.onPermissionAbort = options.onPermissionAbort;
    if (options.signal) {
      const abort = () => { if (s.turn === turn && this.server === server) void this.cancel(id).catch(() => {}); };
      options.signal.addEventListener("abort", abort, { once: true });
      const clear = () => options.signal?.removeEventListener("abort", abort);
      void turn.done.promise.then(clear, clear);
    }
    const serviceTier = this.options.serviceTier || undefined;
    const params = { threadId: id, ...(this.options.toolsDisabledCwd ? { environments: [] } : {}), input, model: s.model, effort: s.effort, ...(serviceTier ? { serviceTier } : {}), ...policy(s.mode, s.unattended && s.brain?.cronTools === "readonly"), sandboxPolicy: sandboxPolicy(s.mode) };
    void server.call("turn/start", params, { ...options, signal: undefined }, result => {
      if (!object(result) || !object(result.turn) || !validId(result.turn.id)) throw invalid();
      turn.id = result.turn.id;
      if (turn.cancelled || s.turn !== turn) void this.interrupt(server, s, turn).catch(() => {});
    }).catch(error => this.finish(s, turn, error));
    return { rpcId: ++this.sequence, promise: turn.done.promise };
  }
  async steer(id: string, content: string | PromptContentBlock[], options: AcpCallOptions = {}): Promise<SteerResult> {
    const turn = this.get(id).turn;
    if (!turn?.id || turn.cancelled || turn.compact || options.signal?.aborted) return { status: "not_delivered", reason: "no_active_turn" };
    try {
      const reply = await this.server!.call("turn/steer", { threadId: id, expectedTurnId: turn.id, input: inputBlocks(content) }, { ...options, resetOnTimeout: false });
      if (object(reply) && reply.turnId === turn.id) {
        turn.denies.reset();
        return { status: "delivered", disposition: "queued" };
      }
    } catch (error) { if (error instanceof BackendRpcError) return { status: "not_delivered", reason: "rejected" }; }
    return { status: "possibly_delivered", reason: "unconfirmed" };
  }
  async compact(id: string, instructions?: string, options: AcpCallOptions = {}): Promise<CompactResult> {
    // The native endpoint has no instruction field. Never silently turn instructions into a tool-capable prompt.
    if (instructions?.trim()) throw new Error("codex_compact_instructions_unsupported");
    const s = this.get(id), turn = this.begin(s, true), tokensBefore = s.used;
    const timer = setTimeout(() => { if (s.turn === turn) void this.forceReset("compact_timeout"); }, options.timeoutMs ?? 120_000);
    try {
      await this.server!.call("thread/compact/start", { threadId: id }, options);
      const result = await turn.done.promise;
      if (result.stopReason === "cancelled") throw unavailable();
      return { tokensBefore, estimatedTokensAfter: turn.postCompactUsed };
    } finally { clearTimeout(timer); if (s.turn === turn) this.finish(s, turn, invalid()); }
  }
  private async interrupt(server: CodexServer, s: Session, turn: Turn) {
    await server.call("turn/interrupt", { threadId: s.id, turnId: turn.id }, { resetOnTimeout: false });
  }
  async cancel(id: string) {
    const s = this.get(id), turn = s.turn;
    if (!turn || turn.cancelled) return;
    turn.cancelled = true;
    this.clearCallbacks(turn);
    if (turn.id) await this.interrupt(this.server!, s, turn);
  }
  private clearCallbacks(turn: Turn, itemId?: string) {
    for (const [key, cb] of this.callbacks) if (cb.turn === turn && (!itemId || cb.itemId === itemId)) {
      this.callbacks.delete(key);
      if (cb.server.alive) cb.server.send({ id: cb.id, result: decision(cb.method, false) });
    }
    if (!itemId) turn.patches = new PatchIndex();
  }
  private finish(s: Session, turn: Turn, error?: Error) {
    if (s.turn !== turn) return;
    s.turn = undefined;
    if (error) turn.done.reject(error);
    else turn.done.resolve({ stopReason: turn.cancelled ? "cancelled" : "end_turn" });
    this.clearCallbacks(turn);
  }
  private frame(server: CodexServer, f: EventFrame) {
    const p = f.params, s = this.server === server && validId(p.threadId) ? this.sessions.get(p.threadId) : undefined;
    const turn = s?.turn;
    if (f.id !== undefined) { this.request(server, f.method, f.id, p, s); return; }
    if (!s || !turn) return;
    if (f.method === "turn/started" && turn.compact && !turn.id && object(p.turn) && validId(p.turn.id)) {
      turn.id = p.turn.id;
      if (turn.cancelled) void this.interrupt(server, s, turn).catch(() => {});
    }
    if (!turn.id) return;
    if (f.method === "turn/completed" && object(p.turn) && p.turn.id === turn.id) {
      if (p.turn.status === "interrupted") turn.cancelled = true;
      const failed = !turn.cancelled && (p.turn.status !== "completed" || p.turn.error != null);
      // A successful manual RPC may complete without either notification or fresh usage.
      if (turn.compact && !failed && !turn.cancelled && turn.postCompactUsed === undefined && s.used !== undefined) {
        s.used = undefined;
        this.emit(s.id, { sessionUpdate: "usage_update", contextReset: true });
      }
      this.finish(s, turn, failed ? BackendRpcError.from(-1, "", p.turn.error) : undefined);
      return;
    }
    if (p.turnId !== turn.id || turn.cancelled) return;
    if (f.method === "thread/compacted" || (f.method === "item/completed" && object(p.item) && p.item.type === "contextCompaction")) {
      // Servers can send both formats in either order, with fresh usage in between.
      if (turn.unpairedCompaction && turn.unpairedCompaction !== f.method) {
        turn.unpairedCompaction = undefined;
        return;
      }
      turn.unpairedCompaction = f.method;
      s.used = turn.postCompactUsed = undefined;
      this.emit(s.id, { sessionUpdate: "usage_update", contextReset: true, ...(turn.compact ? {} : { compacted: true }) });
    } else if (f.method === "thread/tokenUsage/updated" && object(p.tokenUsage) && object(p.tokenUsage.last)) {
      const used = p.tokenUsage.last.totalTokens, size = p.tokenUsage.modelContextWindow;
      if (typeof used === "number" && Number.isSafeInteger(used) && used >= 0 && typeof size === "number" && Number.isSafeInteger(size) && size > 0) {
        if (turn.compact) turn.postCompactUsed = used;
        s.used = used; this.emit(s.id, { sessionUpdate: "usage_update", used, size });
      }
    } else if (f.method === "item/agentMessage/delta" && validId(p.itemId) && typeof p.delta === "string" && !turn.compact) {
      if (turn.streamed.size >= 4096 && !turn.streamed.has(p.itemId)) throw invalid();
      turn.streamed.add(p.itemId);
      this.emit(s.id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: p.delta } });
    } else if ((f.method === "item/started" || f.method === "item/completed") && object(p.item)) {
      const item = p.item, completed = f.method === "item/completed", itemId = p.item.id;
      if (!validId(itemId)) {
        if (typeof item.type === "string" && toolNames.has(item.type)) this.emit(s.id, { sessionUpdate: "tool_call", name: item.type });
        return;
      }
      turn.patches.observe(item, completed);
      this.clearCallbacks(turn, itemId);
      if (item.type === "agentMessage" && completed && !turn.compact && !turn.streamed.has(itemId) && typeof item.text === "string") {
        this.emit(s.id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: item.text } });
      } else if (typeof item.type === "string" && toolNames.has(item.type)) {
        // Never send raw commands, patch diffs, URLs, MCP arguments or tool output to progress UI.
        const args = item.command ?? item.changes ?? item.arguments ?? item.path;
        const digest = !completed && args !== undefined ? createHash("sha256").update(JSON.stringify([item.server, item.tool, args])).digest("hex") : undefined;
        const name = item.type === "mcpToolCall" && item.server === "wanda-brain" && isCronTool(item.tool)
          ? "mcp__wanda-brain__" + item.tool : item.type;
        this.emit(s.id, { sessionUpdate: completed ? "tool_call_update" : "tool_call", toolCallId: itemId, name,
          title: `Codex: ${item.type}`, rawInput: digest, status: !completed ? "in_progress" :
            item.status === "failed" || item.status === "declined" || item.success === false ? "failed" : "completed" });
      }
    }
  }
  private request(server: CodexServer, method: string, id: RpcId, p: Fields, s?: Session) {
    const turn = s?.turn;
    if (![commandMethod, patchMethod, mcpMethod].includes(method)) {
      server.send({ id, error: { code: -32601, message: "Unsupported request" } }); return;
    }
    const reply = (allow: boolean) => server.send({ id, result: decision(method, allow) });
    if ([...this.callbacks.values()].some(cb => cb.server === server && cb.id === id)) throw invalid();
    if (!s || !turn?.id || turn.cancelled || turn.compact || p.turnId !== turn.id || this.callbacks.size >= 64 ||
        Buffer.byteLength(JSON.stringify(p)) > 64 * 1024) return reply(false);
    if (this.options.toolsDisabledCwd) return reply(false);
    // Unattended plan can use the same proven reads as /btw, never an approval card.
    if (s.unattended && s.mode !== "plan" && s.mode !== "auto") return reply(false);
    const form = method === mcpMethod && (p._meta == null || object(p._meta) && !("codex_approval_kind" in p._meta));
    const rpcId = ++this.sequence;
    const pending: Callback = { server, session: s, turn, method, id, form, itemId: validId(p.itemId) ? p.itemId : undefined };
    if (form) {
      if (s.unattended || !validMcpServer(p.serverName) || !mcpServerAllowed(this.capabilityPolicy, p.serverName) ||
          typeof p.mode !== "string" || !["form", "openai/form", "openaiForm"].includes(p.mode) || typeof p.message !== "string" ||
          !object(p.requestedSchema) || !this.questions.size || s.mode === "plan") return reply(false);
      this.callbacks.set(rpcId, pending);
      for (const fn of this.questions) fn({ sessionId: s.id, rpcId, message: redact(p.message), mode: "form", requestedSchema: p.requestedSchema });
      return;
    }
    const verdict = classify(method, p, turn.patches, s.cwd, s.mode, s.brain, this.capabilityPolicy, s.unattended);
    if (verdict === "allow") return reply(true);
    if (verdict === "deny" || s.unattended || !this.permissions.size) return reply(false);
    this.callbacks.set(rpcId, pending);
    const { risk, commandLineCount, ...toolCall } = verdict;
    for (const fn of this.permissions) fn({ sessionId: s.id, rpcId, risk, commandLineCount, toolCall: toolCall, options: [
      { kind: "allow_once", optionId: "allow", name: "Allow once" }, { kind: "reject_once", optionId: "deny", name: "Deny" },
    ] });
  }
  async respondPermission(rpcId: RpcId, outcome: PermissionOutcome) {
    const cb = this.callbacks.get(rpcId);
    if (!cb || cb.form || cb.session.turn !== cb.turn || cb.turn.cancelled) return;
    this.callbacks.delete(rpcId);
    const allow = outcome.outcome === "selected" && outcome.optionId === "allow";
    const trip = outcome.outcome === "selected" && outcome.optionId === "deny" && cb.turn.denies.deny();
    if (trip) cb.turn.onPermissionAbort?.();
    cb.server.send({ id: cb.id, result: decision(cb.method, allow) });
    if (allow) cb.turn.denies.reset();
    else if (trip) await this.cancel(cb.session.id);
  }
  async respondElicitation(rpcId: RpcId, result: ElicitationResult) {
    const cb = this.callbacks.get(rpcId);
    if (!cb?.form || cb.session.turn !== cb.turn || cb.turn.cancelled) return;
    this.callbacks.delete(rpcId);
    cb.server.send({ id: cb.id, result: { action: result.action, content: result.action === "accept" ? result.content : null, _meta: null } });
  }
}
