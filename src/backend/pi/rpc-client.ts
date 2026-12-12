import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { z } from "zod";
import type { AcpConfigOption, ElicitationRequest, ElicitationResult, PermissionOutcome, PermissionRequest,
  PromptContentBlock, PromptResult, RpcId, SessionUpdate } from "../types.js";
import { stopProcessGroup, type GroupStopOptions } from "../process-group.js";
import { captureProcessFingerprint, type ProcessFingerprint } from "../../ops/process-fingerprint.js";
import { buildBackendChildEnv, type RuntimeBotRouting } from "../child-environment.js";
import { buildBrainMcp, type BrainMcpOptions } from "../brain-mcp.js";
import { piExtensionPath, piSkillPaths } from "./resources.js";
import { APPROVAL_MODES, INTERNAL_MODE_COMMAND, type ApprovalMode } from "./extension.js";
import { isPermissionPolicy, type PermissionPolicy } from "../permission-policy.js";
import { decodePiDialog, encodePiAnswer, type PiDialog } from "./ui.js";
import { redact } from "../../logger.js";
import { MAX_FRAME_BYTES, PiJsonlDecoder, type PiFrame } from "./jsonl.js";
import { ensurePiSessionDirectory, findPiSessionFile, listPiSessions, piSessionDirectory } from "./sessions.js";
import { BackendRpcError, PI_CAPABILITIES, type AcpCallOptions, type AgentBackend,
  type CompactResult, type SessionUsageStats, type SteerResult } from "../types.js";

const number = z.number().finite().nonnegative();
const modelSchema = z.object({ provider: z.string().min(1), id: z.string().min(1), name: z.string(), contextWindow: number.optional() });
const stateSchema = z.object({ sessionId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/), model: modelSchema.optional(), thinkingLevel: z.string() });
const levelsSchema = z.object({ levels: z.array(z.string()).max(32) });
const statsSchema = z.object({ sessionFile: z.string().optional(), sessionId: z.string(),
  userMessages: number, assistantMessages: number, toolCalls: number, toolResults: number, totalMessages: number,
  tokens: z.object({ input: number, output: number, cacheRead: number, cacheWrite: number, total: number }), cost: number,
  contextUsage: z.object({ tokens: number.nullable(), contextWindow: number, percent: number.nullable() }).optional(),
});
const RESERVED = new Set(["help", "new", "cancel", "cwd", "status", "model", "effort", "mode", "sessions", "resume", "usage", "provider", "send", "commands", "topic", "memory", "history", "skills", "cron", "review", "compact", "queue", "btw", "bg"]);
const record = (v: unknown): Record<string, unknown> => v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {};
const singleLine = (value: string, max: number): string => {
  const cleaned = redact(value).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, " ").trim();
  return cleaned.length > max ? cleaned.slice(0, max - 1) + "…" : cleaned;
};
const shortPath = (value: string): string => {
  const parts = value.replace(/\\/g, "/").split("/").filter(Boolean);
  return singleLine(parts.length > 2 ? parts.slice(-2).join("/") : value, 60);
};
export function formatPiToolTitle(toolName: string, args: unknown): string {
  const input = record(args);
  const str = (key: string) => typeof input[key] === "string" && input[key].trim() ? input[key] as string : undefined;
  if (toolName === "bash" || toolName === "powershell") {
    const command = str("command");
    if (command) {
      const first = command.split(/\r?\n/).map(line => line.trim()).find(Boolean) ?? command;
      const preview = singleLine(first, 64);
      if (preview) return `${toolName}: ${preview}`;
    }
  } else if (toolName === "read" || toolName === "write" || toolName === "edit") {
    const path = str("path") ?? str("file_path");
    if (path) {
      const preview = shortPath(path);
      if (preview) return `${toolName}: ${preview}`;
    }
  } else if (toolName === "grep" || toolName === "find") {
    const pattern = str("pattern") ?? str("query");
    const path = str("path");
    if (pattern) return `${toolName}: ${singleLine(pattern, 48)}${path ? " (" + shortPath(path) + ")" : ""}`;
    if (path) return `${toolName}: ${shortPath(path)}`;
  } else if (toolName === "ls") {
    const path = str("path");
    if (path) return `ls: ${shortPath(path)}`;
  } else if (toolName.startsWith("mcp__wanda_brain__")) {
    const sub = toolName.slice("mcp__wanda_brain__".length);
    const query = str("query");
    return query ? `wanda-brain: ${sub} (${singleLine(query, 40)})` : `wanda-brain: ${sub}`;
  } else if (toolName.startsWith("mcp__")) {
    const rest = toolName.slice(5);
    const split = rest.indexOf("__");
    if (split > 0 && split < rest.length - 2) return `${rest.slice(0, split)}: ${rest.slice(split + 2)}`;
  }
  return toolName;
}
class DeliveryError extends Error {
  constructor(readonly sent: boolean, reason: string) { super(reason); }
}
interface Pending {
  sent: boolean; resolve(value: unknown): void; reject(error: Error): void; cleanup(): void;
  accept?: (data: unknown) => void; mapError?: (error: string) => unknown;
}
interface Turn {
  rpcId: number; promise: Promise<PromptResult>; resolve(result: PromptResult): void; reject(error: Error): void;
  failure?: BackendRpcError; retryFailure?: BackendRpcError; aborted?: boolean; usage?: unknown; cleanup(): void;
  buffered: boolean; updates: SessionUpdate[]; bytes: number;
}
interface ProcessSession {
  child: ChildProcessWithoutNullStreams; fingerprint?: ProcessFingerprint; sessionId?: string;
  alive: boolean; closing?: Promise<void>; pending: Map<string, Pending>; writes: Promise<void>;
  state?: z.infer<typeof stateSchema>; models: z.infer<typeof modelSchema>[]; levels: string[];
  turn?: Turn; tools: Map<string, { name: string; title: string }>; approvalMode: ApprovalMode; isolated: boolean;
}
export interface PiRpcClientOptions {
  binary?: string; stateFile: string; model?: string; thinking?: string;
  /** Explicit approval mode and permission policy. If omitted, only `options.env` is consulted
   * (never ambient `process.env`), falling back to `"default"` and `"relaxed"`. */
  approvalMode?: string; permissionPolicy?: PermissionPolicy; env?: NodeJS.ProcessEnv; runtimeRouting?: RuntimeBotRouting;
  startupTimeoutMs?: number; maxSessions?: number; gracefulExitMs?: number;
  /** Injectable process seams for deterministic offline fixtures; production uses Node spawn. */
  spawn?: typeof spawn;
  captureFingerprint?: (pid: number | undefined) => ProcessFingerprint | undefined;
  stopGroup?: (pid: number | undefined, options: GroupStopOptions) => Promise<void>;
}
export class PiRpcClient implements AgentBackend {
  readonly capabilities = PI_CAPABILITIES;
  readonly pid = undefined; // A pool has no single authoritative process ID.
  readonly sessionDir: string;
  private sessions = new Map<string, ProcessSession>();
  private processes = new Set<ProcessSession>();
  private restoring = new Set<string>();
  private disposed = false;
  private nextId = 1;
  private brain?: BrainMcpOptions;
  private uiRequests = new Map<string, { process: ProcessSession; dialog: PiDialog; timer?: ReturnType<typeof setTimeout> }>();
  private permissions = new Set<(request: PermissionRequest) => void>();
  private elicitations = new Set<(request: ElicitationRequest) => void>();
  configureBrain(options: BrainMcpOptions): void { this.brain = { ...options, allowedCwdRoots: [...options.allowedCwdRoots] }; }
  private updates = new Set<(id: string, update: SessionUpdate) => void>();
  private disconnects = new Set<(reason: string, sessionId?: string) => void>();
  get connected(): boolean { return !this.disposed; }
  constructor(private options: PiRpcClientOptions) {
    this.sessionDir = piSessionDirectory(options.stateFile);
    if (!Number.isInteger(options.maxSessions ?? 32) || (options.maxSessions ?? 32) < 1 || (options.maxSessions ?? 32) > 32)
      throw new Error("invalid_pool_limit");
  }
  async ensureConnected(): Promise<void> {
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
  private launch(cwd: string, args: string[], approvalMode: ApprovalMode, isolated: boolean, sessionId?: string): ProcessSession {
    if (this.disposed) throw new Error("client_disposed");
    if (this.processes.size >= (this.options.maxSessions ?? 32)) throw new Error("pi_pool_full");
    const rawPolicy = this.options.permissionPolicy ?? this.options.env?.PERMISSION_POLICY;
    const env = buildBackendChildEnv(this.options.env, this.options.runtimeRouting);
    // Never inherit another bridge's private mount or unattended policy.
    delete env.WANDA_PI_BRAIN_MCP; delete env.WANDA_PI_ISOLATED; delete env.WANDA_PI_APPROVAL_MODE; delete env.WANDA_PI_PERMISSION_POLICY;
    env.WANDA_PI_APPROVAL_MODE = approvalMode;
    env.WANDA_PI_PERMISSION_POLICY = isPermissionPolicy(rawPolicy) ? rawPolicy : "relaxed";
    if (isolated) env.WANDA_PI_ISOLATED = "1";
    const brain = this.brain && buildBrainMcp(this.brain);
    if (brain) env.WANDA_PI_BRAIN_MCP = JSON.stringify({ command: brain.command, args: brain.args,
      env: Object.fromEntries(brain.env.map(({ name, value }) => [name, value])) });
    const child = (this.options.spawn ?? spawn)(this.options.binary ?? "pi", args, {
      cwd, env, detached: true, stdio: ["pipe", "pipe", "pipe"],
    }) as ChildProcessWithoutNullStreams;
    const fingerprint = (this.options.captureFingerprint ?? captureProcessFingerprint)(child.pid);
    const p: ProcessSession = { child, fingerprint, sessionId, alive: true, pending: new Map(), writes: Promise.resolve(), models: [], levels: [], tools: new Map(), approvalMode, isolated };
    this.processes.add(p);
    const decoder = new PiJsonlDecoder(frame => this.receive(p, frame));
    child.stdout.on("data", (chunk: Buffer) => {
      if (!p.alive) return;
      try { decoder.push(chunk); } catch { this.fail(p, "invalid_protocol"); }
    });
    child.stdout.on("end", () => {
      if (!p.alive) return;
      try { decoder.end(); } catch { this.fail(p, "invalid_protocol"); }
      this.fail(p, "backend_eof");
    });
    child.stderr.resume(); // Drain, never log or retain arbitrary stderr.
    child.on("error", () => this.fail(p, "backend_spawn_failed"));
    child.on("close", () => this.fail(p, "backend_closed"));
    for (const stream of [child.stdin, child.stdout, child.stderr]) stream.on("error", () => this.fail(p, "backend_pipe_failed"));
    return p;
  }
  private shutdown(p: ProcessSession): Promise<void> {
    if (p.closing) return p.closing;
    p.alive = false;
    if (p.sessionId && this.sessions.get(p.sessionId) === p) this.sessions.delete(p.sessionId);
    for (const pending of p.pending.values()) { pending.cleanup(); pending.reject(new DeliveryError(pending.sent, "backend_closed")); }
    p.pending.clear();
    this.clearUi(p, false);
    p.turn?.cleanup(); p.turn?.reject(new Error("backend_closed")); p.turn = undefined; p.tools.clear();
    p.closing = (async () => {
      const child = p.child;
      try {
        await new Promise<void>(resolve => {
          const done = () => { clearTimeout(timer); child.off("close", done); resolve(); };
          const timer = setTimeout(done, this.options.gracefulExitMs ?? 100);
          child.once("close", done);
          if (!child.stdin.destroyed) child.stdin.end();
          if (child.exitCode !== null || child.signalCode !== null) done();
        });
        await (this.options.stopGroup ?? stopProcessGroup)(child.pid, { expectedStartTime: p.fingerprint?.startTime });
      } finally {
        child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy(); this.processes.delete(p);
      }
    })();
    return p.closing;
  }
  private fail(p: ProcessSession, reason: string): void {
    if (!p.alive) return;
    // Snapshot registration before shutdown removes the session from the pool.
    const id = p.sessionId && this.sessions.get(p.sessionId) === p ? p.sessionId : undefined;
    void this.shutdown(p).catch(() => {});
    // A failed handshake is reported to its caller, not as a loaded-session disconnect.
    if (id) for (const handler of this.disconnects) { try { handler(reason, id); } catch { /* Isolated failure. */ } }
  }
  private write(p: ProcessSession, frame: Record<string, unknown>, beforeWrite?: () => boolean, onSent?: () => void): Promise<void> {
    let data: string;
    try { data = JSON.stringify(frame) + "\n"; } catch { return Promise.reject(new DeliveryError(false, "invalid_request")); }
    if (Buffer.byteLength(data) > MAX_FRAME_BYTES) return Promise.reject(new DeliveryError(false, "frame_too_large"));
    const job = p.writes.then(() => new Promise<void>((resolve, reject) => {
      if (!p.alive || p.child.stdin.destroyed || !p.child.stdin.writable) { reject(new DeliveryError(false, "backend_unavailable")); return; }
      if (beforeWrite && !beforeWrite()) { resolve(); return; }
      const stream = p.child.stdin;
      let callbackDone = false, drained = false, finished = false;
      const cleanup = () => { stream.off("error", failed); stream.off("close", failed); stream.off("drain", drain); };
      const done = () => {
        if (!finished && callbackDone && drained) {
          finished = true; cleanup(); try { onSent?.(); } catch { /* Acknowledgement observers are advisory. */ } resolve();
        }
      };
      const failed = () => { if (!finished) { finished = true; cleanup(); reject(new DeliveryError(true, "backend_pipe_failed")); } };
      const drain = () => { drained = true; done(); };
      stream.once("error", failed); stream.once("close", failed);
      try {
        const ok = stream.write(data, error => { if (error) failed(); else { callbackDone = true; done(); } });
        if (ok) { drained = true; done(); } else if (!finished) stream.once("drain", drain);
      } catch { failed(); }
    }));
    p.writes = job.catch(() => {}); return job;
  }
  private request(p: ProcessSession, type: string, body: Record<string, unknown> = {}, options: AcpCallOptions = {}, accept?: Pending["accept"], rpcId = this.nextId++, mapError?: Pending["mapError"]) {
    const id = String(rpcId);
    const promise = new Promise<unknown>((resolve, reject) => {
      if (options.signal?.aborted) { reject(new DeliveryError(false, "rpc_aborted")); return; }
      if (!p.alive || p.pending.size >= 256) { reject(new DeliveryError(false, "backend_unavailable")); return; }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const pending: Pending = { sent: false, resolve, reject, accept, mapError,
        cleanup: () => { clearTimeout(timer); options.signal?.removeEventListener("abort", abort); } };
      const abandon = (reason: string) => {
        if (!p.pending.delete(id)) return;
        pending.cleanup(); reject(new DeliveryError(pending.sent, reason));
        if (pending.sent && options.resetOnTimeout !== false) this.fail(p, reason);
      };
      const abort = () => abandon("rpc_aborted");
      p.pending.set(id, pending); options.signal?.addEventListener("abort", abort, { once: true });
      const timeout = options.timeoutMs ?? this.options.startupTimeoutMs ?? 90000;
      if (timeout > 0) { timer = setTimeout(() => abandon("rpc_timeout"), timeout); timer.unref(); }
      // Always defer the pipe write so prompt callers can register the returned rpcId.
      void this.write(p, { id, type, ...body }, () => {
        if (!p.pending.has(id)) return false;
        pending.sent = true; return true;
      }, options.onSent).catch(error => {
        if (p.pending.delete(id)) { pending.cleanup(); reject(error); }
        if (error instanceof DeliveryError && error.sent) this.fail(p, "backend_pipe_failed");
      });
    });
    return { rpcId, promise };
  }
  private receive(p: ProcessSession, frame: PiFrame): void {
    if (!p.alive) return;
    if (frame.type === "response") {
      const id = String(frame.id), pending = p.pending.get(id);
      if (!pending) return;
      if (typeof frame.success !== "boolean") throw new Error("invalid_response");
      p.pending.delete(id); pending.cleanup();
      if (!frame.success) {
        const raw = typeof frame.error === "string" ? frame.error : "";
        const mapped = pending.mapError?.(raw);
        if (mapped !== undefined) { pending.resolve(mapped); return; }
        pending.reject(BackendRpcError.from(-32000, raw));
        return;
      }
      try { pending.accept?.(frame.data); pending.resolve(frame.data); }
      catch { pending.reject(new DeliveryError(true, "invalid_protocol")); this.fail(p, "invalid_protocol"); }
      return;
    }
    if (frame.type === "extension_ui_request") { this.routeUi(p, frame); return; }
    if (frame.type === "message_update") {
      const event = record(frame.assistantMessageEvent);
      if ((event.type === "text_delta" || event.type === "thinking_delta") && typeof event.delta === "string")
        this.emit(p, { sessionUpdate: event.type === "text_delta" ? "agent_message_chunk" : "agent_thought_chunk", content: { type: "text", text: event.delta } });
    } else if (frame.type === "tool_execution_start" && typeof frame.toolCallId === "string" && typeof frame.toolName === "string") {
      if (p.tools.size >= 2048) { this.emit(p, { sessionUpdate: "tool_call" }); this.fail(p, "invalid_protocol"); return; }
      const title = formatPiToolTitle(frame.toolName, frame.args);
      p.tools.set(frame.toolCallId, { name: frame.toolName, title });
      this.emit(p, { sessionUpdate: "tool_call", toolCallId: frame.toolCallId, title, name: frame.toolName, status: "in_progress", rawInput: frame.args });
    } else if (frame.type === "tool_execution_end" && typeof frame.toolCallId === "string") {
      const tracked = p.tools.get(frame.toolCallId);
      const name = typeof frame.toolName === "string" ? frame.toolName : tracked?.name;
      const title = tracked?.title ?? name;
      p.tools.delete(frame.toolCallId);
      this.emit(p, { sessionUpdate: "tool_call_update", toolCallId: frame.toolCallId, title, name, status: frame.isError ? "failed" : "completed" });
    } else if (frame.type === "tool_execution_start" || frame.type === "tool_execution_end") {
      // Malformed identity still counts as tool activity for replay safety.
      this.emit(p, { sessionUpdate: "tool_call" });
    } else if (frame.type === "message_end") {
      const message = record(frame.message);
      if (message.role !== "assistant") return;
      if (p.turn) {
        p.turn.aborted = message.stopReason === "aborted";
        p.turn.failure = message.stopReason === "error" ? BackendRpcError.from(-32000, typeof message.errorMessage === "string" ? message.errorMessage : "") : undefined;
      }
      const usage = record(message.usage);
      const values = [usage.input, usage.output, usage.cacheRead, usage.cacheWrite];
      if (values.every(v => typeof v === "number" && Number.isFinite(v) && v >= 0)) {
        const used = (values as number[]).reduce((a, b) => a + b, 0);
        if (p.turn) p.turn.usage = { input: usage.input, output: usage.output, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite };
        this.usage(p, used, p.state?.model?.contextWindow);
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
    }
  }
  private routeUi(p: ProcessSession, frame: PiFrame): void {
    if (["notify", "setStatus", "setWidget", "setTitle", "set_editor_text"].includes(String(frame.method))) return;
    if (typeof frame.id !== "string" || !frame.id || frame.id.length > 200) { this.fail(p, "invalid_protocol"); return; }
    const cancel = () => { void this.write(p, { type: "extension_ui_response", id: frame.id, cancelled: true }).catch(() => this.fail(p, "backend_pipe_failed")); };
    // IDs are global UUIDs in Pi. Never let a malformed peer replace another session's request.
    if (this.uiRequests.has(frame.id)) { this.fail(p, "duplicate_ui_request"); return; }
    const dialog = p.sessionId && !p.isolated && this.sessions.get(p.sessionId) === p ? decodePiDialog(frame, p.sessionId) : undefined;
    if (!dialog || this.uiRequests.size >= 1024 ||
      (frame.timeout !== undefined && (typeof frame.timeout !== "number" || !Number.isFinite(frame.timeout) || frame.timeout < 0)) ||
      (dialog.kind === "permission" ? !this.permissions.size : !this.elicitations.size)) { cancel(); return; }
    const id = frame.id;
    const timer = typeof frame.timeout === "number" ? setTimeout(() => {
      if (this.uiRequests.delete(id)) cancel();
    }, Math.min(frame.timeout, 2_147_483_647)) : undefined;
    timer?.unref();
    this.uiRequests.set(id, { process: p, dialog, timer });
    try {
      if (dialog.kind === "permission") for (const handler of this.permissions) handler(dialog.request);
      else for (const handler of this.elicitations) handler(dialog.request);
    } catch { if (this.uiRequests.delete(frame.id)) { clearTimeout(timer); cancel(); } }
  }
  private clearUi(p: ProcessSession, respond: boolean, onlyPermissions = false): void {
    for (const [id, pending] of this.uiRequests) {
      if (pending.process !== p || onlyPermissions && pending.dialog.kind !== "permission") continue;
      this.uiRequests.delete(id); clearTimeout(pending.timer);
      if (respond) void this.write(p, { type: "extension_ui_response", id, cancelled: true }).catch(() => this.fail(p, "backend_pipe_failed"));
    }
  }
  private closeTools(p: ProcessSession): void {
    for (const [id, tool] of p.tools) this.emit(p, { sessionUpdate: "tool_call_update", toolCallId: id, title: tool.title, name: tool.name, status: "cancelled" });
    p.tools.clear();
  }
  private usage(p: ProcessSession, used: unknown, size: unknown): void {
    if (typeof used === "number" && Number.isFinite(used) && used >= 0 && typeof size === "number" && Number.isFinite(size) && size > 0)
      this.emit(p, { sessionUpdate: "usage_update", used, size });
  }
  private config(p: ProcessSession): AcpConfigOption[] {
    return [{ id: "model", name: "Model", type: "select", currentValue: p.state?.model ? `${p.state.model.provider}/${p.state.model.id}` : "",
      options: p.models.map(m => ({ value: `${m.provider}/${m.id}`, name: `${m.name} (${m.provider})` })) },
    { id: "thought_level", name: "Thinking level", type: "select", currentValue: p.state?.thinkingLevel ?? "off", options: p.levels.map(level => ({ value: level, name: level })) },
    { id: "mode", name: "Approval mode", type: "select", currentValue: p.approvalMode,
      options: APPROVAL_MODES.map(value => ({ value, name: value })) }];
  }
  async newSession(cwd: string, options?: AcpCallOptions & { ephemeral?: boolean; approvalMode?: string; interactive?: boolean }) {
    return this.open(cwd, undefined, options);
  }
  async resumeSession(sessionId: string, cwd: string) {
    if (this.sessions.has(sessionId) || this.restoring.has(sessionId)) throw new Error("pi_session_in_use");
    this.restoring.add(sessionId);
    try {
      // A graceful close may still be flushing this same transcript. Never overlap writers.
      await Promise.all([...this.processes].filter(p => p.sessionId === sessionId && p.closing).map(p => p.closing));
      return await this.open(cwd, sessionId);
    } finally { this.restoring.delete(sessionId); }
  }
  private async open(cwd: string, sessionId?: string, options: AcpCallOptions & { ephemeral?: boolean; approvalMode?: string; interactive?: boolean } = {}) {
    if (options.signal?.aborted) throw new Error("rpc_aborted");
    await this.ensureConnected();
    const file = sessionId ? findPiSessionFile(this.sessionDir, sessionId) : undefined;
    if (sessionId && !file) throw new Error("pi_session_not_found");
    const mode = options.approvalMode ?? this.options.approvalMode ?? this.options.env?.PI_APPROVAL_MODE ?? "default";
    if (!(APPROVAL_MODES as readonly string[]).includes(mode)) throw new BackendRpcError(-32602);
    const skillPaths = !options.ephemeral && this.brain ? piSkillPaths(this.brain) : [];
    const args = ["--mode", "rpc", "-e", piExtensionPath(),
      ...skillPaths.flatMap(path => ["--skill", path]),
      ...(options.ephemeral ? ["--no-session"] : ["--session-dir", this.sessionDir]),
      ...(file ? ["--session", file] : []), ...(!file && this.options.model ? ["--model", this.options.model] : []),
      ...(!file && this.options.thinking ? ["--thinking", this.options.thinking] : [])];
    // Ephemeral storage is independent of unattended approval policy: /bg has a human.
    const p = this.launch(cwd, args, mode as ApprovalMode, options.ephemeral === true && options.interactive !== true, sessionId);
    try {
      p.state = stateSchema.parse(await this.request(p, "get_state", {}, options).promise);
      if (sessionId && p.state.sessionId !== sessionId) throw new Error("pi_session_mismatch");
      if (this.sessions.has(p.state.sessionId)) throw new Error("pi_session_in_use");
      p.sessionId = p.state.sessionId;
      p.models = z.object({ models: z.array(modelSchema).max(4096) }).parse(await this.request(p, "get_available_models", {}, options).promise).models;
      p.levels = levelsSchema.parse(await this.request(p, "get_available_thinking_levels", {}, options).promise).levels;
      const commands = z.object({ commands: z.array(z.object({ name: z.string(), description: z.string().optional() })).max(4096) })
        .parse(await this.request(p, "get_commands", {}, options).promise).commands;
      if (!commands.some(c => c.name === INTERNAL_MODE_COMMAND)) throw new Error("pi_extension_unavailable");
      if (!p.alive || this.disposed || options.signal?.aborted) throw new Error("backend_unavailable");
      this.sessions.set(p.sessionId, p);
      this.emit(p, { sessionUpdate: "available_commands_update", availableCommands: commands
        .filter(c => /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(c.name) && !RESERVED.has(c.name.toLowerCase()) && c.name !== INTERNAL_MODE_COMMAND)
        .map(c => ({ name: c.name, ...(c.description ? { description: redact(c.description).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").slice(0, 120) } : {}) })) });
      return { sessionId: p.sessionId, configOptions: this.config(p) };
    } catch {
      await this.shutdown(p).catch(() => {});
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
      if (!(APPROVAL_MODES as readonly string[]).includes(value)) throw new BackendRpcError(-32602);
      const result = await this.request(p, "prompt", { message: `/${INTERNAL_MODE_COMMAND} ${value}` }, options).promise;
      if (record(result).disposition !== "handled") { this.fail(p, "pi_extension_unavailable"); throw new BackendRpcError(-32603); }
      p.approvalMode = value as ApprovalMode;
      this.clearUi(p, true, true);
      return this.config(p);
    }
    if (id === "model") {
      const slash = value.indexOf("/");
      if (slash <= 0 || slash === value.length - 1) throw new BackendRpcError(-32602);
      await this.request(p, "set_model", { provider: value.slice(0, slash), modelId: value.slice(slash + 1) }, options).promise;
    } else if (id === "thought_level") await this.request(p, "set_thinking_level", { level: value }, options).promise;
    else throw new BackendRpcError(-32602);
    p.levels = levelsSchema.parse(await this.request(p, "get_available_thinking_levels", {}, options).promise).levels;
    p.state = stateSchema.parse(await this.request(p, "get_state", {}, options).promise);
    if (p.state.sessionId !== sessionId) { this.fail(p, "invalid_protocol"); throw new BackendRpcError(-32603); }
    return this.config(p);
  }
  private content(content: string | PromptContentBlock[]): Record<string, unknown> {
    const message = typeof content === "string" ? content : content.filter(b => b.type === "text").map(b => b.text).join("\n");
    // Only setConfigOption may execute this command and commit the matching local state.
    if (new RegExp(`^/${INTERNAL_MODE_COMMAND}(?:\\s|$)`).test(message.trimStart())) throw new BackendRpcError(-32602);
    if (typeof content === "string") return { message };
    const images = content.filter(b => b.type === "image").map(b => ({ type: "image", data: b.data, mimeType: b.mimeType }));
    return { message, ...(images.length ? { images } : {}) };
  }
  private startTurn(p: ProcessSession, rpcId: number, buffered: boolean, options: AcpCallOptions): Turn {
    if (p.turn) throw new Error("pi_turn_in_use");
    let resolve!: Turn["resolve"], reject!: Turn["reject"];
    const promise = new Promise<PromptResult>((ok, no) => { resolve = ok; reject = no; });
    void promise.catch(() => {}); // A started steer can settle before its acknowledgement is consumed.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const abort = () => { reject(new Error("rpc_aborted")); void this.cancel(p.sessionId!).catch(() => {}); };
    const turn: Turn = { rpcId, promise, resolve, reject, buffered, updates: [], bytes: 0,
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
    const request = this.request(p, "prompt", this.content(content), options, data => {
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
      const result = await this.request(p, "prompt", { ...this.content(content), streamingBehavior: "steer" }, options, data => {
        const disposition = record(data).disposition;
        if (disposition === "started") turn = this.startTurn(p, rpcId, true, options);
        else if (disposition !== "queued" && disposition !== "handled") throw new Error("invalid_disposition");
      }, rpcId).promise;
      return { status: "delivered", disposition: record(result).disposition as "queued" | "handled" | "started",
        ...(turn ? { rpcId, promise: turn.promise } : {}) };
    } catch (error) {
      return { status: error instanceof BackendRpcError || (error instanceof DeliveryError && !error.sent) ? "not_delivered" : "possibly_delivered",
        reason: error instanceof BackendRpcError ? "backend_rejected" : error instanceof DeliveryError ? error.message : "delivery_unconfirmed" };
    }
  }
  async getSessionStats(sessionId: string, options?: AcpCallOptions): Promise<SessionUsageStats> {
    const p = this.get(sessionId), stats = statsSchema.parse(await this.request(p, "get_session_stats", {}, options).promise);
    if (stats.sessionId !== sessionId) throw new BackendRpcError(-32603);
    this.usage(p, stats.contextUsage?.tokens, stats.contextUsage?.contextWindow);
    return stats;
  }
  async compact(sessionId: string, instructions?: string, options?: AcpCallOptions): Promise<CompactResult> {
    const p = this.get(sessionId);
    if (p.turn) throw new Error("pi_session_busy");
    const raw = await this.request(p, "compact", instructions ? { customInstructions: instructions } : {}, options, undefined, undefined, error => {
      if (/already compacted/i.test(error)) return { skippedReason: "already_compacted" as const };
      if (/nothing to compact|session too small/i.test(error)) return { skippedReason: "nothing_to_compact" as const };
      return undefined;
    }).promise;
    const skipped = record(raw).skippedReason;
    if (skipped === "already_compacted" || skipped === "nothing_to_compact") return { skippedReason: skipped };
    const result = z.object({ summary: z.string().optional(), tokensBefore: number.optional(), estimatedTokensAfter: number.optional() })
      .parse(raw);
    let estimatedTokensAfter = result.estimatedTokensAfter;
    try { estimatedTokensAfter = (await this.getSessionStats(sessionId, options)).contextUsage?.tokens ?? result.estimatedTokensAfter; }
    catch { /* Compaction succeeded even if the optional fresh usage is unavailable. */ }
    return { ...(result.summary ? { summary: redact(result.summary).slice(0, 1000) } : {}), tokensBefore: result.tokensBefore, estimatedTokensAfter };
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
    await this.write(pending.process, { type: "extension_ui_response", id, ...result });
  }
  async respondElicitation(id: RpcId, result: ElicitationResult): Promise<void> {
    if (typeof id !== "string") return;
    const pending = this.uiRequests.get(id);
    if (!pending || pending.dialog.kind !== "elicitation") return;
    this.uiRequests.delete(id); clearTimeout(pending.timer);
    await this.write(pending.process, { type: "extension_ui_response", id, ...encodePiAnswer(pending.dialog, result) });
  }
  onPermissionRequest(handler: (req: PermissionRequest) => void): () => void { this.permissions.add(handler); return () => this.permissions.delete(handler); }
  onElicitationRequest(handler: (req: ElicitationRequest) => void): () => void { this.elicitations.add(handler); return () => this.elicitations.delete(handler); }
  onSessionUpdate(handler: (id: string, update: SessionUpdate) => void): () => void { this.updates.add(handler); return () => this.updates.delete(handler); }
  onDisconnect(handler: (reason: string, sessionId?: string) => void): () => void { this.disconnects.add(handler); return () => this.disconnects.delete(handler); }
  async forceReset(reason: string): Promise<void> {
    const closing = [...this.processes].map(p => this.shutdown(p));
    for (const handler of this.disconnects) { try { handler(reason); } catch { /* Observer only. */ } }
    await Promise.allSettled(closing);
  }
  async dispose(): Promise<void> { this.disposed = true; await this.forceReset("shutdown"); }
}
