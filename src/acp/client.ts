import { z } from "zod";
import { buildBrainMcp, type BrainMcpOptions, type StdioMcpServer } from "./brain-mcp.js";
import type { OwnedTransport } from "./transport.js";
import { log } from "../logger.js";
import { configOptionSchema, elicitationSchema, permissionSchema, sessionInfoSchema, sessionSchema, updateSchema,
  type AcpConfigOption, type JsonRpcMessage, type PermissionOutcome, type PermissionRequest,
  type PromptContentBlock, type ElicitationRequest, type ElicitationResult,
  type PromptResult, type RpcId, type SessionInfo, type SessionUpdate } from "./types.js";
export type { AcpConfigOption } from "./types.js";

export type AcpErrorKind = "overloaded" | "rate_limited" | "unknown";
export class AcpRpcError extends Error {
  constructor(readonly code: number, readonly kind: AcpErrorKind = "unknown") {
    super("ACP 请求失败（错误代码 " + code + "）");
    this.name = "AcpRpcError";
  }
}
function errorKind(message: string, data: unknown): AcpErrorKind {
  // Classification only: never retain or propagate the remote body.
  let serialized = "";
  try { serialized = JSON.stringify(data) ?? ""; } catch { /* Unserializable data is not diagnostic output. */ }
  const text = message + "\n" + serialized;
  if (/\b503\b|\bUNAVAILABLE\b|no capacity available|overloaded|service unavailable/i.test(text)) return "overloaded";
  if (/\b429\b|\bRESOURCE_EXHAUSTED\b|rate.?limit|quota exceeded|too many requests/i.test(text)) return "rate_limited";
  return "unknown";
}

export const MAX_LATE_HANDLERS = 256;
export interface AcpCallOptions { signal?: AbortSignal; timeoutMs?: number; resetOnTimeout?: boolean; onLateResult?: (result: unknown) => void; onSent?: () => void }
export interface AcpClient {
  readonly pid?: number;
  readonly connected?: boolean;
  ensureConnected(): Promise<void>;
  configureBrain?(options: BrainMcpOptions): void;
  newSession(cwd: string, options?: AcpCallOptions): Promise<{ sessionId: string; configOptions: AcpConfigOption[] }>;
  resumeSession(sessionId: string, cwd: string): Promise<{ sessionId: string; configOptions: AcpConfigOption[] }>;
  loadSession?(sessionId: string, cwd: string): Promise<{ sessionId: string; configOptions: AcpConfigOption[] }>;
  closeSession(sessionId: string, options?: AcpCallOptions): Promise<void>;
  listSessions(cwd?: string): Promise<SessionInfo[]>;
  setConfigOption(sessionId: string, configId: string, value: string, options?: AcpCallOptions): Promise<AcpConfigOption[]>;
  prompt(sessionId: string, content: string | PromptContentBlock[], options?: AcpCallOptions): { rpcId: number; promise: Promise<PromptResult> };
  cancel(sessionId: string): Promise<void>;
  respondPermission(rpcId: RpcId, outcome: PermissionOutcome): Promise<void>;
  onSessionUpdate(handler: (sessionId: string, update: SessionUpdate) => void): () => void;
  onPermissionRequest(handler: (req: PermissionRequest) => void): () => void;
  onElicitationRequest(handler: (req: ElicitationRequest) => void): () => void;
  respondElicitation(rpcId: RpcId, result: ElicitationResult): Promise<void>;
  onDisconnect(handler: (reason: string) => void): () => void;
  forceReset(reason: string): Promise<void>;
  dispose(): Promise<void>;
}
interface Pending { resolve: (value: unknown) => void; reject: (error: Error) => void; timer?: ReturnType<typeof setInterval>; cleanup?: () => void }
export class RpcAcpClient implements AcpClient {
  private transport?: OwnedTransport;
  private brainMcp?: StdioMcpServer;
  configureBrain(options: BrainMcpOptions): void { this.brainMcp = buildBrainMcp(options); }
  private mcpServers(): StdioMcpServer[] { return this.brainMcp ? [this.brainMcp] : []; }
  private connecting?: Promise<void>;
  private resetting: Promise<void> = Promise.resolve();
  private disposed = false;
  private nextId = 1;
  private pending = new Map<RpcId, Pending>();
  private lateHandlers = new Map<RpcId, (result: unknown) => void>();
  private reservedLateSlots = 0;
  private updates = new Set<(id: string, update: SessionUpdate) => void>();
  private permissions = new Set<(req: PermissionRequest) => void>();
  private disconnects = new Set<(reason: string) => void>();
  private questions = new Set<(req: ElicitationRequest) => void>();
  private unsubscribes: Array<() => void> = [];
  get pid(): number | undefined { return this.transport?.pid; }
  get connected(): boolean { return this.transport?.usable === true; }
  constructor(private createTransport: () => OwnedTransport, private startupTimeoutMs = 90000) {}
  ensureConnected(): Promise<void> {
    if (this.disposed) return Promise.reject(new Error("client_disposed"));
    if (this.connecting) return this.connecting;
    if (this.transport?.usable) return Promise.resolve();
    const connecting = (async () => {
      await this.resetting;
      if (this.disposed) throw new Error("client_disposed");
      const transport = this.createTransport();
      this.transport = transport;
      this.unsubscribes = [transport.onMessage(frame => {
        if (this.transport === transport) this.receive(frame);
      }), transport.onError(reason => { if (this.transport === transport) void this.forceReset(reason).catch(() => {}); })];
      try {
        const result = await this.request("initialize", {
          protocolVersion: 1, clientInfo: { name: "wanda", version: "0.6.0" }, clientCapabilities: { elicitation: { form: {} } },
        }).promise;
        if (!z.object({ protocolVersion: z.literal(1) }).safeParse(result).success) throw new Error("protocol_mismatch");
      } catch {
        await this.forceReset("initialize_failed");
        throw new Error("ACP 初始化失败；请检查本机 agy 登录状态");
      }
    })();
    this.connecting = connecting;
    void connecting.finally(() => { if (this.connecting === connecting) this.connecting = undefined; }).catch(() => {});
    return connecting;
  }
  private request(method: string, params: unknown, options: AcpCallOptions & { timeout?: number } = {}): { rpcId: number; promise: Promise<unknown> } {
    const { timeout = this.startupTimeoutMs, resetOnTimeout = true, signal, onLateResult } = options;
    const rpcId = this.nextId++;
    const transport = this.transport;
    const promise = new Promise<unknown>((resolve, reject) => {
      if (signal?.aborted) { reject(new Error("rpc_aborted")); return; }
      if (onLateResult && this.lateHandlers.size + this.reservedLateSlots >= MAX_LATE_HANDLERS) {
        reject(new Error("late_cleanup_capacity_exceeded")); return;
      }
      const pending: Pending = { resolve, reject };
      this.pending.set(rpcId, pending);
      if (onLateResult) this.reservedLateSlots++;
      let sent = false;
      const abandon = (reason: string) => this.reject(rpcId, reason, sent ? onLateResult : undefined);
      const abort = () => abandon("rpc_aborted");
      signal?.addEventListener("abort", abort, { once: true });
      pending.cleanup = () => {
        signal?.removeEventListener("abort", abort);
        if (onLateResult) this.reservedLateSlots--;
      };
      if (timeout > 0) {
        let deadline = Date.now() + timeout, previous = Date.now();
        pending.timer = setInterval(() => {
          const now = Date.now(), delta = now - previous;
          previous = now;
          if (delta > 5000 || delta < 0) deadline = now + timeout;
          if (now >= deadline) {
            if (resetOnTimeout) void this.forceReset("rpc_timeout").catch(() => {});
            else abandon("rpc_timeout");
          }
        }, Math.min(250, timeout));
        pending.timer.unref();
      }
      // Defer writing until the caller can register rpcId in inFlightPrompts.
      queueMicrotask(() => {
        if (!this.pending.has(rpcId)) return;
        if (!transport?.usable || this.transport !== transport) { this.reject(rpcId, "backend_unavailable"); return; }
        sent = true;
        void transport.send({ jsonrpc: "2.0", id: rpcId, method, params }).then(() => {
          // Delivery acknowledgement is separate from the potentially long-running RPC reply.
          try { options.onSent?.(); } catch { /* Observers cannot fail an already sent RPC. */ }
        }, () => {
          this.reject(rpcId, "backend_pipe_failed");
          if (this.transport === transport) void this.forceReset("backend_pipe_failed").catch(() => {});
        });
      });
    });
    return { rpcId, promise };
  }
  private reject(id: RpcId, reason: string, onLateResult?: (result: unknown) => void): void {
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id); if (pending.timer) clearInterval(pending.timer); pending.cleanup?.();
    // Transfer the reserved slot without evicting any unresolved cleanup record.
    if (onLateResult) this.lateHandlers.set(id, onLateResult);
    pending.reject(new Error(reason));
  }
  private receive(frame: JsonRpcMessage): void {
    try {
      if (frame.method === "session/update") {
        const params = z.object({ sessionId: z.string(), update: updateSchema }).parse(frame.params);
        for (const handler of this.updates) handler(params.sessionId, params.update);
      } else if (frame.method === "session/request_permission" && frame.id !== undefined) {
        const req = { ...permissionSchema.parse(frame.params), rpcId: frame.id };
        if (!this.permissions.size) void this.respondPermission(frame.id, { outcome: "cancelled" }).catch(() => {});
        else for (const handler of this.permissions) handler(req);
      } else if (frame.method === "elicitation/create" && frame.id !== undefined) {
        const parsed = elicitationSchema.safeParse(frame.params);
        if (!parsed.success || !this.questions.size) {
          void this.respondElicitation(frame.id, { action: "decline" }).catch(() => {});
        } else for (const handler of this.questions) handler({ ...parsed.data, rpcId: frame.id });
      } else if (frame.method && frame.id !== undefined) {
        void this.transport?.send({ jsonrpc: "2.0", id: frame.id, error: { code: -32601, message: "Method not supported" } }).catch(() => {});
      } else if (!frame.method && frame.id !== undefined) {
        const pending = this.pending.get(frame.id);
        if (!pending) {
          const late = this.lateHandlers.get(frame.id);
          this.lateHandlers.delete(frame.id);
          if (late && !frame.error) { try { late(frame.result); } catch { /* Cleanup must not reset healthy sessions. */ } }
          return;
        }
        this.pending.delete(frame.id); if (pending.timer) clearInterval(pending.timer); pending.cleanup?.();
        // Never propagate remote error.message/data: they can contain prompts or credentials.
        if (frame.error) pending.reject(new AcpRpcError(frame.error.code, errorKind(frame.error.message, frame.error.data)));
        else pending.resolve(frame.result);
      }
    } catch { void this.forceReset("invalid_protocol").catch(() => {}); }
  }
  private async call(method: string, params: unknown, options?: AcpCallOptions): Promise<unknown> {
    if (options?.signal?.aborted) throw new Error("rpc_aborted");
    await this.ensureConnected();
    return this.request(method, params, { ...options, timeout: options?.timeoutMs }).promise;
  }
  async newSession(cwd: string, options?: AcpCallOptions) { return sessionSchema.parse(await this.call("session/new", { cwd, mcpServers: this.mcpServers() }, options)); }
  private async restoreSession(method: "session/load" | "session/resume", sessionId: string, cwd: string) {
    const result = await this.call(method, { sessionId, cwd, mcpServers: this.mcpServers() });
    // ACP restore may omit sessionId; the requested id remains authoritative.
    return sessionSchema.parse({ ...(typeof result === "object" && result ? result : {}), sessionId });
  }
  async loadSession(sessionId: string, cwd: string) { return this.restoreSession("session/load", sessionId, cwd); }
  async resumeSession(sessionId: string, cwd: string) { return this.restoreSession("session/resume", sessionId, cwd); }
  async closeSession(sessionId: string, options?: AcpCallOptions): Promise<void> { await this.call("session/close", { sessionId }, options); }
  async listSessions(cwd?: string): Promise<SessionInfo[]> {
    return z.object({ sessions: z.array(sessionInfoSchema) }).parse(await this.call("session/list", { cwd })).sessions;
  }
  async setConfigOption(sessionId: string, configId: string, value: string, options?: AcpCallOptions): Promise<AcpConfigOption[]> {
    return z.object({ configOptions: z.array(configOptionSchema) }).parse(
      await this.call("session/set_config_option", { sessionId, configId, value }, options)).configOptions;
  }
  prompt(sessionId: string, content: string | PromptContentBlock[], options?: AcpCallOptions): { rpcId: number; promise: Promise<PromptResult> } {
    const prompt = typeof content === "string" ? [{ type: "text", text: content }] : content;
    const request = this.request("session/prompt", { sessionId, prompt }, { ...options, timeout: options?.timeoutMs ?? 0 });
    return { rpcId: request.rpcId, promise: request.promise.then(result => z.object({ stopReason: z.string(), usage: z.unknown().optional() }).parse(result)) };
  }
  async cancel(sessionId: string): Promise<void> {
    if (!this.transport?.usable) throw new Error("backend_unavailable");
    await this.transport.send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
  }
  async respondPermission(rpcId: RpcId, outcome: PermissionOutcome): Promise<void> {
    if (!this.transport?.usable) throw new Error("backend_unavailable");
    await this.transport.send({ jsonrpc: "2.0", id: rpcId, result: { outcome } });
  }
  async respondElicitation(rpcId: RpcId, result: ElicitationResult): Promise<void> {
    if (!this.transport?.usable) throw new Error("backend_unavailable");
    await this.transport.send({ jsonrpc: "2.0", id: rpcId, result });
  }
  onElicitationRequest(handler: (req: ElicitationRequest) => void): () => void {
    this.questions.add(handler); return () => this.questions.delete(handler);
  }
  onSessionUpdate(handler: (id: string, update: SessionUpdate) => void): () => void { this.updates.add(handler); return () => this.updates.delete(handler); }
  onPermissionRequest(handler: (req: PermissionRequest) => void): () => void { this.permissions.add(handler); return () => this.permissions.delete(handler); }
  onDisconnect(handler: (reason: string) => void): () => void { this.disconnects.add(handler); return () => this.disconnects.delete(handler); }
  forceReset(reason: string): Promise<void> {
    this.lateHandlers.clear();
    const old = this.transport;
    this.transport = undefined;
    for (const unsubscribe of this.unsubscribes) unsubscribe(); this.unsubscribes = [];
    for (const id of this.pending.keys()) this.reject(id, "backend_reset");
    this.reservedLateSlots = 0;
    if (!old) return this.resetting;
    this.resetting = old.close().catch(() => { log("backend_reset"); });
    for (const handler of this.disconnects) handler(reason);
    return this.resetting;
  }
  async dispose(): Promise<void> { this.disposed = true; await this.forceReset("shutdown"); }
}
