import { BackendEvents, DenyCircuitBreaker } from "../rpc-channel.js";
import type { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { z } from "zod";
import { sessionBrain, brainMcpOptions, type BrainMcpOptions } from "../brain-mcp.js";
import type { CapabilityPolicy } from "../../policy/capability-policy.js";
import { SANDBOXED_FS_MCP_SERVER_NAME } from "../../policy/sandboxed-fs-tools.js";
import { migrateApprovalMode, type ApprovalMode as Mode } from "../../policy/permission-policy.js";
import { CLAUDE_CAPABILITIES, BackendRpcError, type AcpCallOptions, type AgentBackend,
  type CompactResult, type ElicitationResult, type PermissionOutcome,
  type PromptContentBlock, type PromptResult, type RpcId, type SessionOpenOptions } from "../types.js";
import { availableTools, classify, mcpServer, nativeMode, Questions, type Input } from "./approvals.js";
import { buildBackendChildEnv, type RuntimeBotRouting } from "../child-environment.js";
import { boundarySchema, configOptions, identifier, initialize, initSchema, invalid, Output, parseStats, userMessage,
  type Frame, type Settings } from "./protocol.js";
import { ClaudeSessions } from "./sessions.js";
import { ClaudeProcess } from "./transport.js";

interface Options {
  capabilityPolicy?: CapabilityPolicy;
  stateFile?: string;
  noTools?: boolean;
  binary?: string; env?: NodeJS.ProcessEnv; runtimeRouting?: RuntimeBotRouting; spawn?: typeof spawn; startupTimeoutMs?: number; maxSessions?: number;
  model?: string; effort?: string; approvalMode?: Mode;
}
interface Session extends Settings {
  id: string; cwd: string; ephemeral: boolean; unattended: boolean; brain?: BrainMcpOptions;
  state: "starting" | "idle" | "configuring" | "prompting" | "compacting" | "cancelling" | "closed";
  published?: boolean; proc?: ClaudeProcess; closing?: Promise<void>; turn?: Turn; advertised?: Set<string>; requests: Set<string>;
}
interface Turn {
  boundary?: CompactResult; output: Output; denies: DenyCircuitBreaker; onPermissionAbort?: () => void;
  done: ReturnType<typeof Promise.withResolvers<PromptResult>>; timer?: NodeJS.Timeout;
}
interface Callback { session: Session; proc: ClaudeProcess; turn: Turn; id: string; input: Input; questions?: Questions }
const request = z.object({ subtype: z.literal("can_use_tool"), tool_name: identifier,
  input: z.custom<Input>(v => !!v && typeof v === "object" && !Array.isArray(v) && !Object.hasOwn(v, "__proto__")),
  tool_use_id: identifier, agent_id: z.null().optional(),
  mcp_server: z.object({ name: z.enum(["wanda-brain", SANDBOXED_FS_MCP_SERVER_NAME]), source: z.literal("dynamic") }).optional() });
const unavailable = () => new Error("claude_session_unavailable");

export class ClaudeCodeClient extends BackendEvents implements AgentBackend {
  readonly capabilities = CLAUDE_CAPABILITIES;
  private readonly env: NodeJS.ProcessEnv;
  private brain?: BrainMcpOptions;
  private store: ClaudeSessions;
  private sessions = new Map<string, Session>();
  private callbacks = new Map<RpcId, Callback>();
  private sequence = 0;
  private disposed = false;
  constructor(private options: Options = {}) {
    super("claude", options.capabilityPolicy);
    this.env = buildBackendChildEnv(options.env, options.runtimeRouting, "claude");
    this.store = new ClaudeSessions(this.env);
    if (!Number.isSafeInteger(options.maxSessions ?? 8) || (options.maxSessions ?? 8) < 1) throw invalid();
  }
  get connected() { return !this.disposed; }
  hasSandboxedFs(sessionId: string): boolean {
    const proc = this.sessions.get(sessionId)?.proc;
    return !!proc?.alive && proc.mountedServers.has(SANDBOXED_FS_MCP_SERVER_NAME);
  }
  configureBrain(brain: BrainMcpOptions) {
    if (this.sessions.size) throw new Error("claude_busy");
    this.brain = brainMcpOptions(brain); this.store = new ClaudeSessions(this.env, this.brain);
  }
  async ensureConnected() { this.checkCapabilityPolicy(); if (this.disposed) throw unavailable(); }
  async listSessions(cwd?: string) { return this.store.list(cwd); }
  newSession(cwd: string, options: SessionOpenOptions = {}) { return this.open(cwd, options); }
  resumeSession(id: string, cwd: string, options: Pick<SessionOpenOptions, "approvalMode" | "requireExisting" | "cronDestination"> = {}) { return this.open(cwd, options, id); }
  private async open(cwd: string, options: SessionOpenOptions, resume?: string) {
    this.checkCapabilityPolicy();
    if (resume) await this.sessions.get(resume)?.closing;
    options.signal?.throwIfAborted();
    const id = resume ?? randomUUID(), ephemeral = !!options.ephemeral, unattended = ephemeral && !options.interactive;
    const mode = unattended ? options.approvedFull === true ? "auto" : "plan" : migrateApprovalMode(options.approvalMode ?? this.options.approvalMode ?? "default")?.mode;
    if (this.disposed || !isAbsolute(cwd) || !mode || this.sessions.has(id)) throw unavailable();
    if (this.sessions.size >= (this.options.maxSessions ?? 8)) throw new Error("claude_pool_full");
    const s: Session = { id, cwd, ephemeral, unattended, brain: sessionBrain(this.brain, options, "claude"), state: "starting", mode,
      models: new Map(), model: this.options.model || "", effort: unattended && options.deferEffort ? undefined : this.options.effort || undefined, requests: new Set() };
    // Reserve before any await. Keep this slot through restarts and until group teardown succeeds.
    this.sessions.set(id, s);
    try {
      if (!ephemeral && resume === undefined) this.store.create(id, cwd);
      await this.start(s, options);
      if (s.closing) throw unavailable();
      s.published = true;
      return { sessionId: id, configOptions: configOptions(s) };
    } catch (e) { await this.close(s); throw e; }
  }
  private async start(s: Session, options: SessionOpenOptions) {
    options.signal?.throwIfAborted();
    if (s.closing) throw unavailable();
    const flag = s.ephemeral ? "--session-id" : this.store.resume(s.id, s.cwd);
    if (options.requireExisting && flag !== "--resume") throw unavailable();
    s.advertised = undefined; s.requests.clear(); s.state = "starting";
    const proc: ClaudeProcess = new ClaudeProcess({ binary: this.options.binary ?? "claude", spawn: this.options.spawn, env: this.env,
      capabilityPolicy: this.capabilityPolicy, stateFile: this.options.stateFile,
      id: s.id, mode: s.mode, unattended: s.unattended, noTools: this.options.noTools, cwd: s.cwd, brain: s.brain, ephemeral: s.ephemeral, model: s.model || undefined, flag,
      frame: f => { if (s.proc === proc && !s.closing) this.frame(s, proc, f); },
      disconnect: () => { if (s.proc === proc) this.detach(s); },
    });
    s.proc = proc;
    const call = { signal: options.signal, timeoutMs: options.timeoutMs ?? this.options.startupTimeoutMs ?? 90000 };
    s.models = initialize(await proc.call("initialize", {}, call), s.mode);
    s.model ||= s.models.has("default") ? "default" : s.models.keys().next().value!;
    if (!s.models.has(s.model)) {
      const base = [...s.models.values()].find(m => m.resolvedModel === s.model);
      s.models.set(s.model, { ...base, value: s.model, displayName: s.model });
    }
    if (s.effort) {
      if (!this.supports(s, "thought_level", s.effort)) throw invalid();
      await proc.call("apply_flag_settings", { settings: { effortLevel: s.effort } }, call);
    }
    if (!proc.alive || s.closing) throw unavailable();
    s.state = "idle";
  }
  private detach(s: Session, reason = "disconnected") {
    if (s.closing) return;
    const notify = s.published;
    void this.close(s).catch(() => {});
    if (notify) queueMicrotask(() => { for (const fn of this.disconnects) fn(reason, s.id); });
  }
  private close(s: Session) {
    if (s.closing) return s.closing;
    s.state = "closed";
    if (s.turn) { this.clear(s.turn); s.turn.done.reject(unavailable()); s.turn = undefined; }
    return s.closing = (s.proc?.close() ?? Promise.resolve()).then(() => {
      if (this.sessions.get(s.id) === s) this.sessions.delete(s.id);
    });
  }
  async closeSession(id: string, _options?: AcpCallOptions) {
    const s = this.sessions.get(id); if (s) await this.close(s);
  }
  async forceReset(reason: string) {
    const sessions = [...this.sessions.values()];
    for (const s of sessions) this.detach(s, reason);
    await Promise.all(sessions.map(s => s.closing));
  }
  async dispose() { this.disposed = true; await this.forceReset("disposed"); }
  private get(id: string) {
    const s = this.sessions.get(id);
    if (!s?.proc?.alive || s.closing || s.state === "starting") throw unavailable();
    return s;
  }
  private idle(id: string) {
    const s = this.get(id); if (s.state !== "idle") throw new Error("claude_busy"); return s;
  }
  private supports(s: Session, key: string, value: string) {
    return configOptions(s).find(o => o.id === key)?.options.some(o => o.value === value);
  }
  async setConfigOption(id: string, key: string, value: string, options: AcpCallOptions = {}) {
    options.signal?.throwIfAborted();
    const s = this.idle(id), proc = s.proc!;
    if (!this.supports(s, key, value) || key === "mode" && s.ephemeral) throw invalid();
    s.state = "configuring";
    try {
      if (key === "model") {
        await proc.call("set_model", { model: value }, options);
        if (s.effort) await proc.call("apply_flag_settings", { settings: { effortLevel: null } }, options);
        s.model = value; s.effort = undefined;
      } else if (key === "thought_level") {
        await proc.call("apply_flag_settings", { settings: { effortLevel: value } }, options); s.effort = value;
      } else {
        const mode = value as Mode;
        if (nativeMode(mode) !== nativeMode(s.mode)) {
          await proc.close(); s.mode = mode; await this.start(s, options);
        } else s.mode = mode; // all non-plan policies use native default
      }
      if (s.closing) throw unavailable();
      s.state = "idle"; return configOptions(s);
    } catch (e) {
      // Disconnect observers run before the rejected configuration promise resumes.
      // Preserve the structured cause without forwarding any server diagnostics.
      this.detach(s, e instanceof BackendRpcError && e.authenticationRequired ? "authentication_required" : "disconnected");
      throw e;
    }
  }
  async getSessionStats(id: string, options: AcpCallOptions = {}) {
    const proc = this.get(id).proc!;
    const [usage, context] = await Promise.all([proc.call("get_usage", {}, options), proc.call("get_context_usage", {}, options)]);
    const stats = parseStats(id, usage, context);
    if (this.sessions.get(id)?.proc !== proc || !proc.alive) throw unavailable();
    const c = stats.contextUsage;
    if (c && c.tokens !== null) for (const fn of this.updates) fn(id, { sessionUpdate: "usage_update", used: c.tokens, size: c.contextWindow });
    return stats;
  }
  prompt(id: string, content: string | PromptContentBlock[], options: AcpCallOptions = {}) {
    const t = this.begin(this.idle(id), content, typeof content === "string" && /^\s*\/compact(?:\s|$)/.test(content), options);
    return { rpcId: ++this.sequence, promise: t.done.promise };
  }
  async compact(id: string, instructions?: string, options: AcpCallOptions = {}): Promise<CompactResult> {
    const t = this.begin(this.idle(id), "/compact" + (instructions?.trim() ? " " + instructions.trim() : ""), true,
      { ...options, timeoutMs: options.timeoutMs ?? 120000 });
    const result = await t.done.promise;
    if (result.stopReason === "cancelled") throw unavailable();
    return t.boundary ?? { skippedReason: "nothing_to_compact" };
  }
  private begin(s: Session, content: string | PromptContentBlock[], compact: boolean, options: AcpCallOptions) {
    options.signal?.throwIfAborted();
    const frame = userMessage(content);
    const turn: Turn = { denies: new DenyCircuitBreaker(), onPermissionAbort: options.onPermissionAbort, done: Promise.withResolvers(), output: new Output(update => {
      for (const fn of this.updates) fn(s.id, update);
    }) };
    const abort = () => { if (s.turn === turn) void this.cancel(s.id).catch(() => {}); };
    const cleanup = () => options.signal?.removeEventListener("abort", abort);
    void turn.done.promise.then(cleanup, cleanup);
    s.turn = turn; s.state = compact ? "compacting" : "prompting";
    if (options.timeoutMs) turn.timer = setTimeout(abort, options.timeoutMs);
    options.signal?.addEventListener("abort", abort, { once: true });
    try {
      s.proc!.send(frame, options.onSent, () => { if (!s.ephemeral) this.store.markSent(s.id); });
    } catch (e) { this.detach(s); throw e; }
    return turn;
  }
  async cancel(id: string) {
    const s = this.get(id), t = s.turn;
    if (!t || s.state === "cancelling") return;
    s.state = "cancelling"; this.clear(t);
    t.timer = setTimeout(() => this.detach(s, "cancel_timeout"), 10000);
    try { await s.proc!.call("interrupt", {}, { timeoutMs: 10000 }); }
    catch (e) { if (s.turn === t) { this.detach(s); throw e; } }
  }
  private clear(turn: Turn) {
    clearTimeout(turn.timer);
    for (const [key, cb] of this.callbacks) if (cb.turn === turn) this.callbacks.delete(key);
  }
  private frame(s: Session, proc: ClaudeProcess, f: Frame) {
    const t = s.turn;
    if (f.type === "control_cancel_request") {
      for (const [key, cb] of this.callbacks) if (cb.proc === proc && cb.id === f.request_id) {
        this.callbacks.delete(key);
        for (const fn of this.withdrawals) fn(s.id, key);
      }
      return;
    }
    if (f.type === "control_request") return this.request(s, proc, f);
    if ("session_id" in f && f.session_id !== undefined && f.session_id !== s.id) throw invalid();
    if (f.type === "system" && f.subtype === "init") {
      const init = initSchema.parse(f), allowed = availableTools(s.mode, s.brain, this.capabilityPolicy);
      const advertised = new Set(init.tools), missing = new Set(proc.mountedServers);
      if (!t || init.cwd !== s.cwd || init.permissionMode !== nativeMode(s.mode) || advertised.size !== init.tools.length ||
          init.mcp_servers.some(m => m.status !== "connected" || !missing.delete(m.name)) || missing.size) throw invalid();
      for (const name of advertised) {
        const server = mcpServer(name);
        if (this.options.noTools || !allowed.has(name) || server && !proc.mountedServers.has(server)) throw invalid();
      }
      if (proc.mountedServers.has(SANDBOXED_FS_MCP_SERVER_NAME)) {
        for (const name of allowed) if (mcpServer(name) === SANDBOXED_FS_MCP_SERVER_NAME && !advertised.has(name)) throw invalid();
      }
      s.advertised = advertised; return;
    }
    if (!t || "parent_tool_use_id" in f && f.parent_tool_use_id != null) return;
    if (f.type === "result") {
      const cancelled = s.state === "cancelling" || f.terminal_reason === "aborted_streaming";
      if (!cancelled && !s.advertised && !f.is_error) throw invalid();
      if (!s.ephemeral) this.store.pin(s.id);
      // A slash prompt can compact outside compact(). A boundary alone does not confirm success.
      const compacted = s.state === "compacting" && !cancelled && !f.is_error && f.subtype === "success" && !!t.boundary;
      if (compacted) for (const fn of this.updates) fn(s.id, { sessionUpdate: "usage_update", compacted: true });
      this.clear(t); s.turn = undefined; s.state = "idle";
      if (cancelled) { t.done.resolve({ stopReason: "cancelled" }); this.detach(s); }
      else if (f.is_error || f.subtype !== "success") t.done.reject(BackendRpcError.from(-1, f.result ?? "", f.errors));
      else t.done.resolve({ stopReason: "end_turn", usage: f.usage });
    } else if ((s.state === "compacting" || s.state === "prompting") && f.type === "system" && f.subtype === "compact_boundary") {
      // An automatic boundary is authoritative even if its optional counters change shape.
      const auto = s.state === "prompting";
      const m = auto ? boundarySchema.safeParse(f.compact_metadata).data : boundarySchema.parse(f.compact_metadata);
      if (m) t.boundary = { tokensBefore: m.pre_tokens, estimatedTokensAfter: m.post_tokens };
      for (const fn of this.updates) fn(s.id, { sessionUpdate: "usage_update", contextReset: true, ...(auto ? { compacted: true } : {}) });
    } else if (s.state === "prompting") t.output.observe(f);
  }
  private reply(proc: ClaudeProcess, id: string, input?: Input) {
    const response = input ? { behavior: "allow", updatedInput: input } : { behavior: "deny", message: "Denied by Wanda" };
    proc.send({ type: "control_response", response: { subtype: "success", request_id: id, response } });
  }
  private request(s: Session, proc: ClaudeProcess, f: Extract<Frame, { type: "control_request" }>) {
    const id = f.request_id, turn = s.turn;
    if (s.requests.has(id) || s.requests.size >= 16384) throw invalid();
    s.requests.add(id);
    const deny = () => this.reply(proc, id);
    if (!turn || s.state !== "prompting" || f.session_id !== undefined && f.session_id !== s.id || this.callbacks.size >= 64 ||
        Buffer.byteLength(JSON.stringify(f.request ?? null)) > 256 * 1024) return deny();
    const parsed = request.safeParse(f.request);
    if (!parsed.success) return deny();
    const { tool_name: name, input, mcp_server } = parsed.data;
    if (!s.advertised?.has(name) || mcp_server?.name !== mcpServer(name)) return deny();
    const cb: Callback = { id, session: s, turn, proc, input };
    if (name === "AskUserQuestion") {
      if (s.unattended || s.mode === "plan" || !this.questions.size || !(cb.questions = Questions.parse(input))) return deny();
      return this.ask(cb);
    }
    const verdict = classify(name, input, s.mode, s.cwd, s.brain, this.env.CLAUDE_CONFIG_DIR, this.capabilityPolicy, s.unattended);
    if (verdict === "allow") return this.reply(proc, id, input);
    if (verdict === "deny" || s.unattended || !this.permissions.size) return deny();
    const rpcId = ++this.sequence; this.callbacks.set(rpcId, cb);
    const { risk, commandLineCount, ...toolCall } = verdict;
    for (const fn of this.permissions) fn({ sessionId: s.id, rpcId, risk, commandLineCount, toolCall: { ...toolCall, name }, options: [
      { kind: "allow_once", optionId: "allow", name: "Allow once" }, { kind: "reject_once", optionId: "deny", name: "Deny" },
    ] });
  }
  private ask(cb: Callback) {
    const rpcId = ++this.sequence; this.callbacks.set(rpcId, cb);
    for (const fn of this.questions) fn(cb.questions!.request(cb.session.id, rpcId));
  }
  private take(key: RpcId, question: boolean) {
    const cb = this.callbacks.get(key);
    if (!cb || !!cb.questions !== question || cb.session.proc !== cb.proc || cb.session.turn !== cb.turn || cb.session.state !== "prompting") return;
    this.callbacks.delete(key); return cb;
  }
  async respondPermission(key: RpcId, outcome: PermissionOutcome) {
    const cb = this.take(key, false); if (!cb) return;
    const allow = outcome.outcome === "selected" && outcome.optionId === "allow";
    const trip = outcome.outcome === "selected" && outcome.optionId === "deny" && cb.turn.denies.deny();
    if (trip) cb.turn.onPermissionAbort?.();
    this.reply(cb.proc, cb.id, allow ? cb.input : undefined);
    if (allow) cb.turn.denies.reset();
    else if (trip) await this.cancel(cb.session.id);
  }
  async respondElicitation(key: RpcId, result: ElicitationResult) {
    const cb = this.take(key, true); if (!cb) return;
    const answer = cb.questions!.answer(result);
    if (answer === "next") this.ask(cb); else this.reply(cb.proc, cb.id, answer);
  }
}
