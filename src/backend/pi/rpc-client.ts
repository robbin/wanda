import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { spawn } from "node:child_process";
import { JsonlProcess, DeliveryError } from "../stdio-process.js";
import { mcpServerAllowed, serializeCapabilityPolicy, type CapabilityPolicy } from "../../policy/capability-policy.js";
import { RpcChannel, BackendEvents, DenyCircuitBreaker } from "../rpc-channel.js";
import { assistantResult, commandUpdate, commandsSchema, compactSchema, configOptions, eventUpdate, levelsSchema, modelsSchema,
  policyReportSchema, promptContent, record, stateSchema, statsSchema, type PiModel, type PiState, type PiToolCall } from "./protocol.js";
import { nativeModel, resolveModelSelection } from "../model-selection.js";
import type { AcpConfigOption, ElicitationResult, PermissionOutcome,
  PromptContentBlock, PromptResult, RpcId, SessionUpdate } from "../types.js";
import { type GroupStopOptions } from "../process-group.js";
import { type ProcessFingerprint } from "../../core/process-fingerprint.js";
import { buildBackendChildEnv, type RuntimeBotRouting } from "../child-environment.js";
import { sessionBrain, brainMcpOptions, buildBrainMcp, type BrainMcpOptions } from "../brain-mcp.js";
import { buildSandboxedFsMcp } from "../sandboxed-fs-mcp.js";
import { SANDBOXED_FS_MCP_SERVER_NAME, SANDBOXED_FS_TOOLS } from "../../policy/sandboxed-fs-tools.js";
import { INTERNAL_POLICY_COMMAND, POLICY_REPORT, piMcpServerAllowed, piPolicyArgs, piToolAllowed, requiresPiProfileIsolation } from "./capabilities.js";
import { approvedPiMcpServers, type PiMcpServerConfig } from "./mcp.js";
import { approvedPiExtensions, approvedPiProfileFiles, copyPiProfileFiles, copyPiProviderFiles,
  piExtensionPath, type PiProfileFiles } from "./resources.js";
import { INTERNAL_MODE_COMMAND, type ApprovalMode } from "./extension.js";
import { isApprovalMode, migrateApprovalMode } from "../../policy/permission-policy.js";
import { decodePiDialog, encodePiAnswer, type PiDialog } from "./ui.js";
import { redact } from "../../logger.js";
import { MAX_FRAME_BYTES, typedJsonl, type TypedFrame } from "../jsonl.js";
import { captureEmptyPiSession, createPiSessionSeed, ensurePiSessionDirectory, findPiSession, listPiSessions,
  piSessionDirectory, validPiSessionSeed, type PiSession } from "./sessions.js";
import { BackendRpcError, PI_CAPABILITIES, type AcpCallOptions, type SessionOpenOptions, type AgentBackend,
  type CompactResult, type ModelSelectionInput, type SessionUsageStats, type SteerResult } from "../types.js";

interface Turn {
  rpcId: number; promise: Promise<PromptResult>; resolve(result: PromptResult): void; reject(error: Error): void;
  failure?: BackendRpcError; retryFailure?: BackendRpcError; aborted?: boolean; usage?: unknown; cleanup(): void;
  denies: DenyCircuitBreaker; onPermissionAbort?: () => void;
  buffered: boolean; updates: SessionUpdate[]; bytes: number;
}
type EmptySelection = Pick<PiSession, "model" | "thinkingLevel">;
interface ProcessSession {
  proc: JsonlProcess<TypedFrame>; rpc: RpcChannel; sessionId?: string;
  alive: boolean; closing?: Promise<void>;
  agentDir?: string; policyReport?: string; servers?: readonly string[];
  compacting?: boolean; manualCompacting?: boolean; usageRevision: number; awaitingUsage?: boolean;
  state?: PiState; models: PiModel[]; levels: string[];
  turn?: Turn; tools: Map<string, PiToolCall>; brainMcp: boolean; approvalMode: ApprovalMode; isolated: boolean;
}
export interface PiRpcClientOptions {
  capabilityPolicy?: CapabilityPolicy;
  /** Host-approved extension entry points, never discovered from a workspace. */
  piExtensions?: readonly string[];
  /** Host-approved stdio servers, further restricted by the session policy. */
  piMcpServers?: readonly PiMcpServerConfig[];
  /** Explicit JSON snapshots for a private per-process agent directory. */
  piProfileFiles?: PiProfileFiles;
  resolveSkillPaths?: (brain: BrainMcpOptions) => string[];
  binary?: string; stateFile: string; noTools?: boolean; model?: string; thinking?: string;
  /** Explicit approval mode. If omitted, only `options.env` is consulted
   * (never ambient `process.env`), falling back to `"default"`. */
  approvalMode?: string; env?: NodeJS.ProcessEnv; runtimeRouting?: RuntimeBotRouting;
  /** Explicit credential for a tool-free run. Never restore a key from the inherited environment. */
  geminiApiKey?: string;
  startupTimeoutMs?: number; maxSessions?: number; gracefulExitMs?: number;
  /** Injectable process seams for deterministic offline fixtures; production uses Node spawn. */
  spawn?: typeof spawn;
  captureFingerprint?: (pid: number | undefined) => ProcessFingerprint | undefined;
  stopGroup?: (pid: number | undefined, options: GroupStopOptions) => Promise<void>;
}
export class PiRpcClient extends BackendEvents implements AgentBackend {
  readonly capabilities = PI_CAPABILITIES;
  readonly pid = undefined; // A pool has no single authoritative process ID.
  readonly sessionDir: string;
  private readonly piExtensions: readonly string[];
  private readonly piMcpServers: readonly PiMcpServerConfig[];
  private readonly piProfileFiles?: PiProfileFiles;
  private sessions = new Map<string, ProcessSession>();
  private processes = new Set<ProcessSession>();
  private restoring = new Set<string>();
  private retrySelections = new Map<string, EmptySelection>();
  private disposed = false;
  private nextId = 1;
  private brain?: BrainMcpOptions;
  private uiRequests = new Map<string, { process: ProcessSession; dialog: PiDialog; timer?: ReturnType<typeof setTimeout> }>();
  configureBrain(options: BrainMcpOptions): void { this.brain = brainMcpOptions(options); }
  get connected(): boolean { return !this.disposed; }
  constructor(private options: PiRpcClientOptions) {
    super("pi", options.capabilityPolicy);
    this.sessionDir = piSessionDirectory(options.stateFile);
    this.piExtensions = approvedPiExtensions(options.piExtensions);
    this.piMcpServers = approvedPiMcpServers(options.piMcpServers);
    this.piProfileFiles = approvedPiProfileFiles(options.piProfileFiles, options.stateFile);
    if (!Number.isInteger(options.maxSessions ?? 32) || (options.maxSessions ?? 32) < 1 || (options.maxSessions ?? 32) > 32)
      throw new Error("invalid_pool_limit");
  }
  async ensureConnected(): Promise<void> {
    this.checkCapabilityPolicy();
    if (this.disposed) throw new Error("client_disposed");
    ensurePiSessionDirectory(this.options.stateFile);
  }
  private emit(p: ProcessSession, update: SessionUpdate): void {
    if (!p.sessionId) return;
    if (p.turn?.buffered) {
      const bytes = Buffer.byteLength(JSON.stringify(update));
      if (p.turn.bytes + bytes > MAX_FRAME_BYTES) { this.fail(p, "frame_too_large"); return; }
      p.turn.bytes += bytes; p.turn.updates.push(update); return;
    }
    for (const handler of this.updates) { try { handler(p.sessionId, update); } catch { /* Observers do not own the process. */ } }
  }
  private flushTurn(p: ProcessSession, turn: Turn): void {
    turn.buffered = false;
    const updates = turn.updates; turn.updates = []; turn.bytes = 0;
    if (!p.alive || !p.sessionId) return;
    for (const update of updates) for (const handler of this.updates) {
      try { handler(p.sessionId, update); } catch { /* Observers cannot corrupt framing. */ }
    }
  }
  private get(id: string): ProcessSession {
    const p = this.sessions.get(id);
    if (!p?.alive) throw new DeliveryError(false, "backend_unavailable");
    return p;
  }
  private launch(cwd: string, args: string[], approvalMode: ApprovalMode, options: SessionOpenOptions, sessionId?: string): ProcessSession {
    const isolated = !!options.ephemeral && !options.interactive;
    if (this.disposed) throw new Error("client_disposed");
    if (this.processes.size >= (this.options.maxSessions ?? 32)) throw new Error("pi_pool_full");
    const env = buildBackendChildEnv(this.options.env, this.options.runtimeRouting);
    if (this.options.noTools && this.options.geminiApiKey) env.GEMINI_API_KEY = this.options.geminiApiKey;
    // Never inherit another bridge's private mount or unattended policy.
    delete env.WANDA_PI_BRAIN_MCP; delete env.WANDA_PI_ISOLATED; delete env.WANDA_PI_APPROVAL_MODE; delete env.WANDA_PI_PERMISSION_POLICY;
    env.WANDA_PI_APPROVAL_MODE = approvalMode;
    if (isolated) env.WANDA_PI_ISOLATED = "1";
    delete env.WANDA_PI_EXTRA_MCP;
    delete env.WANDA_PI_CAPABILITY_POLICY; delete env.WANDA_PI_SANDBOXED_FS_MCP; delete env.WANDA_FS_POLICY;
    const policy = this.capabilityPolicy;
    if (policy && this.options.noTools) throw new Error("pi_capability_policy_mismatch");
    const mount = sessionBrain(this.brain, options, "pi");
    const brain = !this.options.noTools && mount && mcpServerAllowed(policy, "wanda-brain") && buildBrainMcp(mount);
    const wantsFs = !this.options.noTools && policy?.filesystem && mcpServerAllowed(policy, SANDBOXED_FS_MCP_SERVER_NAME);
    const fs = wantsFs && buildSandboxedFsMcp(policy.filesystem!, { stateFile: this.options.stateFile, defaultCwd: cwd,
      scheduleRoot: isolated ? mount?.defaultCwd ?? cwd : undefined });
    if (wantsFs && !fs && policy.failClosed) throw new Error("pi_filesystem_unavailable");
    const servers: string[] = [];
    for (const server of [brain, fs]) {
      if (!server) continue;
      servers.push(server.name);
      env[server === brain ? "WANDA_PI_BRAIN_MCP" : "WANDA_PI_SANDBOXED_FS_MCP"] = JSON.stringify({
        command: server.command, args: server.args, env: Object.fromEntries(server.env.map(({ name, value }) => [name, value])),
      });
    }
    const extra = this.options.noTools ? [] : this.piMcpServers.filter(server => piMcpServerAllowed(policy, server.name));
    if (extra.length) {
      env.WANDA_PI_EXTRA_MCP = JSON.stringify(extra);
      servers.push(...extra.map(server => server.name));
      if (!requiresPiProfileIsolation(policy)) args.push("--no-approve");
    }
    const controlled = extra.length > 0 || requiresPiProfileIsolation(policy);
    let agentDir: string | undefined;
    if (policy) {
      env.WANDA_PI_CAPABILITY_POLICY = serializeCapabilityPolicy(policy);
      args.push(...piPolicyArgs(policy, servers));
    }
    let proc: JsonlProcess<TypedFrame>;
    try {
      // Global mcp.json takes precedence over extension registrations. Never
      // project host files into the user's normal profile.
      if (this.piProfileFiles || controlled) {
        agentDir = mkdtempSync(join(this.sessionDir, ".policy-"));
        copyPiProviderFiles(agentDir, this.options.env?.PI_CODING_AGENT_DIR, this.options.env?.HOME);
        if (this.piProfileFiles) copyPiProfileFiles(agentDir, this.piProfileFiles, this.options.stateFile, policy, extra.length > 0);
        env.PI_CODING_AGENT_DIR = agentDir;
        args.push("--agent-dir", agentDir);
      }
      proc = new JsonlProcess<TypedFrame>({ ...this.options, binary: this.options.binary ?? "pi", cwd, env, args,
        decoder: emit => typedJsonl(emit), frame: frame => this.receive(p, frame), fail: reason => this.fail(p, reason) });
    } catch (error) {
      if (agentDir) rmSync(agentDir, { recursive: true, force: true });
      throw error;
    }
    const rpc = new RpcChannel(reason => this.fail(p, reason));
    const p: ProcessSession = { proc, rpc, sessionId, agentDir, alive: true, usageRevision: 0, models: [], levels: [],
      servers: controlled ? servers : undefined, tools: new Map(), brainMcp: !!brain, approvalMode, isolated };
    this.processes.add(p);
    return p;
  }
  private shutdown(p: ProcessSession): Promise<void> {
    if (p.closing) return p.closing;
    p.alive = false;
    if (p.sessionId && this.sessions.get(p.sessionId) === p) this.sessions.delete(p.sessionId);
    p.rpc.rejectAll("backend_closed");
    this.clearUi(p, false);
    p.turn?.cleanup(); p.turn?.reject(new Error("backend_closed")); p.turn = undefined; p.tools.clear();
    return p.closing = p.proc.reclaim().finally(() => {
      this.processes.delete(p);
      if (p.agentDir) rmSync(p.agentDir, { recursive: true, force: true });
    });
  }
  private fail(p: ProcessSession, reason: string): void {
    if (!p.alive) return;
    // Snapshot registration before shutdown removes the session from the pool.
    const id = p.sessionId && this.sessions.get(p.sessionId) === p ? p.sessionId : undefined;
    void this.shutdown(p).catch(() => {});
    // A failed handshake is reported to its caller, not as a loaded-session disconnect.
    if (id) for (const handler of this.disconnects) { try { handler(reason, id); } catch { /* Isolated failure. */ } }
  }
  private request(p: ProcessSession, type: string, body: Record<string, unknown> = {}, options: AcpCallOptions = {},
      accept?: (data: unknown) => void, id = this.nextId++, mapError?: (error: string) => unknown) {
    return p.rpc.request((rpcId, mark) => p.proc.send({ id: String(rpcId), type, ...body }, mark, options.onSent),
      { ...options, id, accept, mapError, unref: true, resetOnAbort: options.resetOnTimeout !== false,
        timeoutMs: options.timeoutMs ?? this.options.startupTimeoutMs ?? 90000 });
  }
  private receive(p: ProcessSession, frame: TypedFrame): void {
    if (!p.alive) return;
    if (frame.type === "response") {
      const id = Number(frame.id);
      if (String(id) !== String(frame.id) || !p.rpc.pending.has(id)) return;
      if (typeof frame.success !== "boolean") throw new Error("invalid_response");
      const raw = typeof frame.error === "string" ? frame.error : "";
      if (frame.success) p.rpc.accept(id, frame.data);
      else p.rpc.accept(id, undefined, BackendRpcError.from(-32000, raw), raw);
      return;
    }
    if (frame.type === "extension_ui_request") { this.routeUi(p, frame); return; }
    if (frame.type === "compaction_start") {
      p.compacting = true;
    } else if (frame.type === "compaction_end") {
      p.compacting = false;
      // Pi also emits end on failure/cancellation, sometimes without a start.
      if (!frame.aborted && !frame.errorMessage && frame.result && typeof frame.result === "object" && !Array.isArray(frame.result))
        this.resetUsage(p, record(frame.result).estimatedTokensAfter, !p.manualCompacting);
    } else if (frame.type === "message_end") {
      const result = assistantResult(frame);
      if (!result) return;
      if (p.turn) {
        p.turn.aborted = result.aborted;
        p.turn.failure = result.failure;
        if (result.usage) p.turn.usage = result.usage;
      }
      if (result.used !== undefined && (!p.awaitingUsage || (result.used > 0 && !result.aborted && !result.failure))) {
        p.usageRevision++;
        this.usage(p, result.used, p.state?.model?.contextWindow);
      }
    } else if (frame.type === "auto_retry_end" && p.turn) {
      p.turn.retryFailure = frame.success === false ? BackendRpcError.from(-32000, typeof frame.finalError === "string" ? frame.finalError : "") : undefined;
    } else if (frame.type === "turn_end") this.closeTools(p);
    else if (frame.type === "agent_settled") {
      this.clearUi(p, true);
      this.closeTools(p);
      const turn = p.turn; p.turn = undefined;
      if (!turn) return;
      turn.cleanup();
      const finish = () => {
        if (frame.aborted === true || turn.aborted) turn.resolve({ stopReason: "cancelled" });
        else if (turn.failure || turn.retryFailure) turn.reject(turn.retryFailure ?? turn.failure!);
        else turn.resolve({ stopReason: "end_turn", ...(turn.usage ? { usage: turn.usage } : {}) });
      };
      if (turn.buffered) setImmediate(() => { this.flushTurn(p, turn); finish(); }); else finish();
    } else {
      if (frame.type === "tool_execution_start" && typeof frame.toolCallId === "string" && typeof frame.toolName === "string" && p.tools.size >= 2048) {
        this.emit(p, { sessionUpdate: "tool_call" }); this.fail(p, "invalid_protocol"); return;
      }
      const update = eventUpdate(frame, p.tools, p.brainMcp && !!p.turn);
      if (update) this.emit(p, update);
    }
  }
  private routeUi(p: ProcessSession, frame: TypedFrame): void {
    if (this.capabilityPolicy && frame.method === "notify" && typeof frame.message === "string" && frame.message.startsWith(POLICY_REPORT)) {
      p.policyReport = frame.message.slice(POLICY_REPORT.length);
      return;
    }
    if (["notify", "setStatus", "setWidget", "setTitle", "set_editor_text"].includes(String(frame.method))) return;
    if (typeof frame.id !== "string" || !frame.id || frame.id.length > 200) { this.fail(p, "invalid_protocol"); return; }
    const cancel = () => { void p.proc.send({ type: "extension_ui_response", id: frame.id, cancelled: true }).catch(() => this.fail(p, "backend_pipe_failed")); };
    // IDs are global UUIDs in Pi. Never let a malformed peer replace another session's request.
    if (this.uiRequests.has(frame.id)) { this.fail(p, "duplicate_ui_request"); return; }
    const dialog = p.sessionId && !p.isolated && this.sessions.get(p.sessionId) === p ? decodePiDialog(frame, p.sessionId) : undefined;
    if (!dialog || this.uiRequests.size >= 1024 ||
      (frame.timeout !== undefined && (typeof frame.timeout !== "number" || !Number.isFinite(frame.timeout) || frame.timeout < 0)) ||
      (dialog.kind === "permission" ? !this.permissions.size : !this.questions.size)) { cancel(); return; }
    const id = frame.id;
    const timer = typeof frame.timeout === "number" ? setTimeout(() => {
      if (this.uiRequests.delete(id)) {
        cancel();
        for (const fn of this.withdrawals) fn(dialog.request.sessionId, id);
      }
    }, Math.min(frame.timeout, 2_147_483_647)) : undefined;
    timer?.unref();
    this.uiRequests.set(id, { process: p, dialog, timer });
    try {
      if (dialog.kind === "permission") for (const handler of this.permissions) handler(dialog.request);
      else for (const handler of this.questions) handler(dialog.request);
    } catch { if (this.uiRequests.delete(frame.id)) { clearTimeout(timer); cancel(); } }
  }
  private clearUi(p: ProcessSession, respond: boolean, onlyPermissions = false): void {
    for (const [id, pending] of this.uiRequests) {
      if (pending.process !== p || onlyPermissions && pending.dialog.kind !== "permission") continue;
      this.uiRequests.delete(id); clearTimeout(pending.timer);
      if (respond) void p.proc.send({ type: "extension_ui_response", id, cancelled: true }).catch(() => this.fail(p, "backend_pipe_failed"));
    }
  }
  private closeTools(p: ProcessSession): void {
    for (const [id, tool] of p.tools) this.emit(p, { sessionUpdate: "tool_call_update", toolCallId: id, title: tool.title, name: tool.name, status: "cancelled" });
    p.tools.clear();
  }
  hasSandboxedFs(sessionId: string): boolean {
    return this.sessions.get(sessionId)?.servers?.includes(SANDBOXED_FS_MCP_SERVER_NAME) === true;
  }
  hasBackgroundWork(sessionId: string): boolean { return !!this.sessions.get(sessionId)?.compacting; }
  private resetUsage(p: ProcessSession, estimate?: unknown, compacted = false): void {
    p.usageRevision++;
    p.awaitingUsage = true;
    const used = typeof estimate === "number" && Number.isFinite(estimate) && estimate >= 0 ? estimate : undefined;
    this.emit(p, { sessionUpdate: "usage_update", contextReset: true, ...(compacted ? { compacted: true } : {}), estimated: used !== undefined,
      used, size: p.state?.model?.contextWindow });
  }
  private usage(p: ProcessSession, used: unknown, size: unknown): void {
    if (typeof used === "number" && Number.isFinite(used) && used >= 0 && typeof size === "number" && Number.isFinite(size) && size > 0) {
      p.awaitingUsage = false;
      this.emit(p, { sessionUpdate: "usage_update", used, size });
    }
  }
  getModelSnapshot(sessionId: string) {
    const p = this.get(sessionId), current = p.state?.model;
    // Preserve both RPC fields. Either may contain '/', so configOptions() is for display only.
    return { current: current && { provider: current.provider, id: current.id },
      available: p.models.map(({ provider, id }) => ({ provider, id })) };
  }
  resolveModelSelection(sessionId: string, input: ModelSelectionInput) {
    const p = this.get(sessionId);
    return resolveModelSelection(p.state?.model, p.models, input);
  }
  async newSession(cwd: string, options?: SessionOpenOptions) {
    return this.open(cwd, undefined, options);
  }
  async resumeSession(sessionId: string, cwd: string, options?: SessionOpenOptions) {
    if (this.sessions.has(sessionId) || this.restoring.has(sessionId)) throw new Error("pi_session_in_use");
    this.restoring.add(sessionId);
    try {
      // A graceful close may still be flushing this same transcript. Never overlap writers.
      await Promise.all([...this.processes].filter(p => p.sessionId === sessionId && p.closing).map(p => p.closing));
      return await this.open(cwd, sessionId, options);
    } finally { this.restoring.delete(sessionId); }
  }
  private async verifyPolicy(p: ProcessSession, options: AcpCallOptions = {}) {
    const policy = this.capabilityPolicy;
    if (!policy) return;
    try {
      delete p.policyReport;
      const ack = await this.request(p, "prompt", { message: "/" + INTERNAL_POLICY_COMMAND }, options).promise;
      if (record(ack).disposition !== "handled" || !p.policyReport) throw new Error();
      const report = policyReportSchema.parse(JSON.parse(p.policyReport));
      const digest = createHash("sha256").update(serializeCapabilityPolicy(policy)!).digest("hex");
      if (report.digest !== digest || report.mode !== p.approvalMode || report.tools.some(name => !piToolAllowed(policy, name, p.servers)))
        throw new Error();
      const mounted = p.servers?.includes(SANDBOXED_FS_MCP_SERVER_NAME);
      for (const tool of Object.keys(SANDBOXED_FS_TOOLS)) {
        const name = "mcp__wanda_fs__" + tool;
        const expected = !!mounted && piToolAllowed(policy, name, p.servers);
        if (report.tools.includes(name) !== expected) throw new Error();
      }
    } catch {
      this.fail(p, "pi_capability_policy_mismatch");
      throw new Error("pi_capability_policy_mismatch");
    }
  }
  private async refreshState(p: ProcessSession, options?: AcpCallOptions, refreshLevels = true) {
    if (refreshLevels) p.levels = levelsSchema.parse(await this.request(p, "get_available_thinking_levels", {}, options).promise).levels;
    p.state = stateSchema.parse(await this.request(p, "get_state", {}, options).promise);
    if (p.state.sessionId !== p.sessionId) { this.fail(p, "invalid_protocol"); throw new BackendRpcError(-32603); }
  }
  // Pi ignores recorded selections until the first message. Verify the native pair, not its slash-joined label.
  private async restoreEmptySession(p: ProcessSession, { model, thinkingLevel }: EmptySelection, options: AcpCallOptions) {
    const matches = (current?: PiModel) => model && current?.provider === model.provider && current.id === model.modelId;
    if (model) {
      if (!p.models.some(matches)) throw new Error("pi_model_unavailable");
      if (!matches(p.state?.model)) {
        await this.request(p, "set_model", model, options).promise;
        await this.refreshState(p, options);
        if (!matches(p.state?.model)) throw new Error("pi_model_mismatch");
      }
    }
    if (thinkingLevel !== undefined) {
      if (!p.levels.includes(thinkingLevel)) throw new Error("pi_thinking_unavailable");
      if (p.state?.thinkingLevel !== thinkingLevel) {
        await this.request(p, "set_thinking_level", { level: thinkingLevel }, options).promise;
        await this.refreshState(p, options, false);
        if (p.state?.thinkingLevel !== thinkingLevel || (model && !matches(p.state?.model))) throw new Error("pi_selection_mismatch");
      }
    }
  }
  private async open(cwd: string, sessionId?: string, options: SessionOpenOptions = {}) {
    if (options.signal?.aborted) throw new Error("rpc_aborted");
    await this.ensureConnected();
    const found = sessionId !== undefined ? findPiSession(this.sessionDir, sessionId, cwd) : undefined;
    if (sessionId !== undefined && !found) throw new Error("pi_session_not_found");
    if (sessionId && found?.hasMessage) this.retrySelections.delete(sessionId);
    const empty = found && !found.hasMessage && !found.unconfirmed ? found : undefined;
    const selection = sessionId && empty ? this.retrySelections.get(sessionId) ?? empty : undefined;
    const mode = migrateApprovalMode(options.approvalMode ?? this.options.approvalMode ?? this.options.env?.PI_APPROVAL_MODE ?? "default")?.mode;
    if (!mode) throw new BackendRpcError(-32602);
    const skillPaths = !options.ephemeral && this.brain ? this.options.resolveSkillPaths?.(this.brain) ?? [] : [];
    const args = ["--mode", "rpc", ...(this.options.noTools
      ? ["--no-tools", "--no-extensions", "--no-mcp", "--no-skills", "--no-prompt-templates", "--no-themes", "--no-context-files", "--no-approve"]
      : ["-e", piExtensionPath(), ...this.piExtensions.flatMap(path => ["-e", path])]),
      ...skillPaths.flatMap(path => ["--skill", path]),
      ...(options.ephemeral ? ["--no-session"] : ["--session-dir", this.sessionDir]),
      ...(!sessionId && this.options.model ? ["--model", this.options.model] : []),
      ...(!sessionId && this.options.thinking ? ["--thinking", this.options.thinking] : [])];
    const seedFile = !sessionId && !options.ephemeral ? createPiSessionSeed(this.sessionDir) : undefined;
    const rollback = empty && captureEmptyPiSession(empty.file);
    let p: ProcessSession | undefined;
    try {
      const sessionFile = found?.file ?? seedFile;
      if (sessionFile) args.push("--session", sessionFile);
      // Ephemeral storage is independent of unattended approval policy: /bg has a human.
      p = this.launch(cwd, args, mode, options, sessionId);
      const [state, models, levels, menu] = await Promise.all(
        ["get_state", "get_available_models", "get_available_thinking_levels", "get_commands"]
          .map(type => this.request(p!, type, {}, options).promise));
      p.state = stateSchema.parse(state);
      if (sessionId && p.state.sessionId !== sessionId) throw new Error("pi_session_mismatch");
      if (this.sessions.has(p.state.sessionId)) throw new Error("pi_session_in_use");
      p.sessionId = p.state.sessionId;
      p.models = modelsSchema.parse(models).models;
      p.levels = levelsSchema.parse(levels).levels;
      const commands = commandsSchema.parse(menu).commands;
      if (found?.unconfirmed && p.state.messageCount === 0) throw new Error("pi_selection_unconfirmed");
      if (selection) await this.restoreEmptySession(p, selection, options);
      if (this.capabilityPolicy) {
        if (![INTERNAL_MODE_COMMAND, INTERNAL_POLICY_COMMAND].every(name => commands.filter(c => c.name === name).length === 1))
          throw new Error("pi_capability_policy_mismatch");
        await this.verifyPolicy(p, options);
      } else if (!this.options.noTools && !commands.some(c => c.name === INTERNAL_MODE_COMMAND)) throw new Error("pi_extension_unavailable");
      if (!p.alive || this.disposed || options.signal?.aborted) throw new Error("backend_unavailable");
      if (seedFile && !validPiSessionSeed(seedFile, p.sessionId, cwd)) throw new Error("pi_session_mismatch");
      this.retrySelections.delete(p.sessionId);
      this.sessions.set(p.sessionId, p);
      this.emit(p, commandUpdate(commands));
      return { sessionId: p.sessionId, configOptions: configOptions(p) };
    } catch (error) {
      if (p) {
        const rolledBack = await this.shutdown(p).then(rollback).catch(() => false);
        // A later rollback can only restore its own prefix, which may already contain Pi's defaults.
        if (sessionId && selection && !rolledBack)
          this.retrySelections.set(sessionId, { model: selection.model, thinkingLevel: selection.thinkingLevel });
      }
      if (seedFile) rmSync(seedFile, { force: true });
      if (!p) throw error;
      if (error instanceof Error && error.message === "pi_capability_policy_mismatch") throw error;
      if (options.ephemeral && error instanceof BackendRpcError && error.authenticationRequired) throw error;
      throw new Error(sessionId ? "pi_resume_failed" : "pi_start_failed");
    }
  }
  async closeSession(sessionId: string, _options?: AcpCallOptions): Promise<void> {
    const p = this.sessions.get(sessionId) ?? [...this.processes].find(p => p.sessionId === sessionId && p.closing);
    if (p) await this.shutdown(p);
  }
  async listSessions(cwd?: string) { return listPiSessions(this.sessionDir, cwd); }
  async setConfigOption(sessionId: string, id: string, value: string, options?: AcpCallOptions): Promise<AcpConfigOption[]> {
    const p = this.get(sessionId);
    if (id === "mode") {
      if (!isApprovalMode(value)) throw new BackendRpcError(-32602);
      const result = await this.request(p, "prompt", { message: `/${INTERNAL_MODE_COMMAND} ${value}` }, options).promise;
      if (record(result).disposition !== "handled") { this.fail(p, "pi_extension_unavailable"); throw new BackendRpcError(-32603); }
      p.approvalMode = value;
      if (this.capabilityPolicy) await this.verifyPolicy(p, options);
      p.turn?.denies.reset();
      this.clearUi(p, true, true);
      return configOptions(p);
    }
    if (id === "model") {
      const model = nativeModel(p.models, value);
      if (!model) throw new BackendRpcError(-32602);
      await this.request(p, "set_model", { provider: model.provider, modelId: model.id }, options).promise;
    } else if (id === "thought_level") await this.request(p, "set_thinking_level", { level: value }, options).promise;
    else throw new BackendRpcError(-32602);
    await this.refreshState(p, options);
    return configOptions(p);
  }
  private startTurn(p: ProcessSession, rpcId: number, buffered: boolean, options: AcpCallOptions): Turn {
    if (p.turn) throw new Error("pi_turn_in_use");
    let resolve!: Turn["resolve"], reject!: Turn["reject"];
    const promise = new Promise<PromptResult>((ok, no) => { resolve = ok; reject = no; });
    void promise.catch(() => {}); // A started steer can settle before its acknowledgement is consumed.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const abort = () => { reject(new Error("rpc_aborted")); void this.cancel(p.sessionId!).catch(() => {}); };
    const turn: Turn = { denies: new DenyCircuitBreaker(), onPermissionAbort: options.onPermissionAbort, rpcId, promise, resolve, reject, buffered, updates: [], bytes: 0,
      cleanup: () => { clearTimeout(timer); options.signal?.removeEventListener("abort", abort); } };
    p.turn = turn; options.signal?.addEventListener("abort", abort, { once: true });
    if (options.timeoutMs && options.timeoutMs > 0) {
      timer = setTimeout(() => { reject(new Error("rpc_timeout")); this.fail(p, "rpc_timeout"); }, options.timeoutMs); timer.unref();
    }
    if (buffered) setImmediate(() => this.flushTurn(p, turn));
    return turn;
  }
  prompt(sessionId: string, content: string | PromptContentBlock[], options: AcpCallOptions = {}) {
    const rpcId = this.nextId++, p = this.get(sessionId);
    let turn: Turn | undefined, handled = false;
    const request = this.request(p, "prompt", promptContent(content), options, data => {
      const disposition = record(data).disposition;
      if (disposition === "handled") handled = true;
      else if (disposition === "started") turn = this.startTurn(p, rpcId, false, options);
      else throw new Error("invalid_disposition");
    }, rpcId);
    return { rpcId, promise: request.promise.then(() => handled ? { stopReason: "end_turn" } : turn!.promise) };
  }
  async steer(sessionId: string, content: string | PromptContentBlock[], options: AcpCallOptions = {}): Promise<SteerResult> {
    let turn: Turn | undefined;
    try {
      const p = this.get(sessionId);
      const rpcId = this.nextId++;
      const result = await this.request(p, "prompt", { ...promptContent(content), streamingBehavior: "steer" }, options, data => {
        const disposition = record(data).disposition;
        if (disposition === "started") turn = this.startTurn(p, rpcId, true, options);
        else if (disposition !== "queued" && disposition !== "handled") throw new Error("invalid_disposition");
        else p.turn?.denies.reset();
      }, rpcId).promise;
      return { status: "delivered", disposition: record(result).disposition as "queued" | "handled" | "started",
        ...(turn ? { rpcId, promise: turn.promise } : {}) };
    } catch (error) {
      return { status: error instanceof BackendRpcError || (error instanceof DeliveryError && !error.sent) ? "not_delivered" : "possibly_delivered",
        reason: error instanceof BackendRpcError ? "backend_rejected" : error instanceof DeliveryError ? error.message : "delivery_unconfirmed" };
    }
  }
  async getSessionStats(sessionId: string, options?: AcpCallOptions): Promise<SessionUsageStats> {
    const p = this.get(sessionId), revision = p.usageRevision;
    const stats = statsSchema.parse(await this.request(p, "get_session_stats", {}, options).promise);
    if (stats.sessionId !== sessionId) throw new BackendRpcError(-32603);
    // A query in flight before compaction cannot restore its old high-water mark.
    if (revision !== p.usageRevision || !p.alive) delete stats.contextUsage;
    const usage = stats.contextUsage;
    if (usage?.tokens === null) {
      // Unknown until the next successful assistant response. Retain only a fresh estimate.
      if (!p.awaitingUsage) this.resetUsage(p);
    } else if (usage) this.usage(p, usage.tokens, usage.contextWindow);
    return stats;
  }
  async compact(sessionId: string, instructions?: string, options?: AcpCallOptions): Promise<CompactResult> {
    const p = this.get(sessionId);
    if (p.turn || p.manualCompacting) throw new Error("pi_session_busy");
    p.manualCompacting = true;
    try {
      const revision = p.usageRevision;
      const raw = await this.request(p, "compact", instructions ? { customInstructions: instructions } : {}, options, undefined, undefined, error => {
        if (/already compacted/i.test(error)) return { skippedReason: "already_compacted" as const };
        if (/nothing to compact|session too small/i.test(error)) return { skippedReason: "nothing_to_compact" as const };
        return undefined;
      }).promise;
      if (this.capabilityPolicy) await this.verifyPolicy(p, options);
      const skipped = record(raw).skippedReason;
      if (skipped === "already_compacted" || skipped === "nothing_to_compact") return { skippedReason: skipped };
      const result = compactSchema.parse(raw);
      // Confirm before optional stats can disconnect the session. Pi 1.10 already
      // resets usage at compaction_end; older peers may only send the RPC reply.
      if (p.alive && p.usageRevision === revision) this.resetUsage(p, result.estimatedTokensAfter, true);
      else if (p.alive) this.emit(p, { sessionUpdate: "usage_update", compacted: true });
      let estimatedTokensAfter = result.estimatedTokensAfter;
      try { estimatedTokensAfter = (await this.getSessionStats(sessionId, options)).contextUsage?.tokens ?? result.estimatedTokensAfter; }
      catch { /* Compaction succeeded even if the optional fresh usage is unavailable. */ }
      return { ...(result.summary ? { summary: redact(result.summary).slice(0, 1000) } : {}), tokensBefore: result.tokensBefore, estimatedTokensAfter };
    } finally { p.manualCompacting = false; }
  }
  async cancel(sessionId: string): Promise<void> {
    const p = this.sessions.get(sessionId); if (!p?.alive) return;
    this.clearUi(p, true);
    // Queue both writes now: a stalled clear_queue response must not delay abort.
    await Promise.allSettled([this.request(p, "clear_queue").promise, this.request(p, "abort").promise]);
  }
  async respondPermission(id: RpcId, outcome: PermissionOutcome): Promise<void> {
    if (typeof id !== "string") return;
    const pending = this.uiRequests.get(id);
    if (!pending || pending.dialog.kind !== "permission") return;
    this.uiRequests.delete(id); clearTimeout(pending.timer);
    const result = outcome.outcome === "selected" && pending.dialog.choices.includes(outcome.optionId)
      ? { value: outcome.optionId } : { cancelled: true };
    const turn = pending.process.turn;
    const trip = turn && result.value === "deny" && turn.denies.deny();
    if (trip) turn.onPermissionAbort?.();
    else if (result.value === "allow_once") turn?.denies.reset();
    try { await pending.process.proc.send({ type: "extension_ui_response", id, ...result }); }
    finally {
      if (trip && pending.process.turn === turn) await this.cancel(pending.dialog.request.sessionId);
    }
  }
  async respondElicitation(id: RpcId, result: ElicitationResult): Promise<void> {
    if (typeof id !== "string") return;
    const pending = this.uiRequests.get(id);
    if (!pending || pending.dialog.kind !== "elicitation") return;
    this.uiRequests.delete(id); clearTimeout(pending.timer);
    await pending.process.proc.send({ type: "extension_ui_response", id, ...encodePiAnswer(pending.dialog, result) });
  }
  async forceReset(reason: string): Promise<void> {
    const closing = [...this.processes].map(p => this.shutdown(p));
    for (const handler of this.disconnects) { try { handler(reason); } catch { /* Observer only. */ } }
    await Promise.allSettled(closing);
  }
  async dispose(): Promise<void> { this.disposed = true; await this.forceReset("shutdown"); }
}
