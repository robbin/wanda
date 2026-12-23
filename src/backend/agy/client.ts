import { isApprovalMode } from "../../policy/permission-policy.js";
import { mcpServerAllowed, type CapabilityPolicy } from "../../policy/capability-policy.js";
import type { ProviderSettings } from "../../config.js";
import { AgyProviders } from "./providers.js";
import { BackendEvents, RpcChannel } from "../rpc-channel.js";
import { readWandaVersion } from "../../version.js";
import { z } from "zod";
import { AgySessions } from "./sessions.js";
import { PromptCommandRegistry } from "./prompt-sanitize.js";
import type { RecoveryOptions } from "./recovery.js";
import { normalizeSessionCwds } from "./session-cwd.js";
import { brainMcpOptions, sessionBrain, buildBrainMcp, type BrainMcpOptions, type StdioMcpServer } from "../brain-mcp.js";
import type { OwnedTransport } from "./transport.js";
import { systemLocale, t, type Locale } from "../../i18n.js";
import { log } from "../../logger.js";
import {
  AGY_CAPABILITIES, BackendRpcError,
  configOptionSchema, elicitationSchema, permissionSchema, sessionInfoSchema, sessionSchema, updateSchema,
  type SessionOpenOptions, type AcpCallOptions, type AcpConfigOption, type AgentBackend,
  type ElicitationResult, type JsonRpcMessage, type PermissionOutcome,
  type PromptContentBlock, type PromptResult, type RpcId, type SessionInfo,
} from "../types.js";
function normalizeAgyConfigOptions(options: AcpConfigOption[]) {
  return options.map(o => o.id !== "mode" ? o : { ...o, options: o.options.filter(choice => isApprovalMode(choice.value)) });
}
const currentMode = (options: AcpConfigOption[]) => options.find(o => o.id === "mode")?.currentValue;

export class AgyBackend extends BackendEvents implements AgentBackend {
  readonly capabilities = AGY_CAPABILITIES;
  private readonly locale?: Locale;
  private transport?: OwnedTransport;
  private brain?: BrainMcpOptions;
  configureBrain(options: BrainMcpOptions): void { this.brain = brainMcpOptions(options); }
  private mcpServers(options: SessionOpenOptions = {}): StdioMcpServer[] {
    const brain = sessionBrain(this.brain, options, "agy");
    const server = brain && mcpServerAllowed(this.capabilityPolicy, "wanda-brain") && buildBrainMcp(brain);
    return server ? [server] : [];
  }
  private connecting?: Promise<void>;
  private resetting: Promise<void> = Promise.resolve();
  private disposed = false;
  private rpc = new RpcChannel(reason => { void this.forceReset(reason).catch(() => {}); });
  private unsubscribes: Array<() => void> = [];
  get pid(): number | undefined { return this.transport?.pid; }
  get connected(): boolean { return this.transport?.usable === true; }
  readonly providerControl: AgyProviders;
  readonly sessions: AgySessions;
  hasBackgroundWork: AgySessions["hasBackgroundWork"];
  trackAcpPermission: AgySessions["trackAcpPermission"];
  private readonly promptCommands = new PromptCommandRegistry();
  private modes = new Map<string, string>();
  private repairing = new Set<string>();
  constructor(private createTransport: () => OwnedTransport, private startupTimeoutMs = 90000, createApi?: () => AgentBackend,
    options: RecoveryOptions & Omit<ProviderSettings, "geminiFallbackApiKey"> & { capabilityPolicy?: CapabilityPolicy; locale?: Locale } = {}) {
    super("agy", options.capabilityPolicy);
    this.locale = options.locale;
    this.providerControl = new AgyProviders(this, createApi, options);
    this.sessions = new AgySessions(this, (...args) => {
      for (const fn of this.notices) fn(...args);
    }, options, id => this.cancelWire(id));
    this.hasBackgroundWork = this.sessions.hasBackgroundWork;
    this.trackAcpPermission = this.sessions.trackAcpPermission;
  }
  ensureConnected(): Promise<void> {
    this.checkCapabilityPolicy();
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
          protocolVersion: 1, clientInfo: { name: "wanda", version: readWandaVersion() }, clientCapabilities: { elicitation: { form: {} } },
        }).promise;
        if (!z.object({ protocolVersion: z.literal(1) }).safeParse(result).success) throw new Error("protocol_mismatch");
      } catch (error) {
        if (error instanceof BackendRpcError && error.authenticationRequired) {
          await this.forceReset("authentication_required");
          throw error;
        }
        await this.forceReset("initialize_failed");
        throw new Error(t(this.locale ?? systemLocale(), "acpInitFailed"));
      }
    })();
    this.connecting = connecting;
    void connecting.finally(() => { if (this.connecting === connecting) this.connecting = undefined; }).catch(() => {});
    return connecting;
  }
  private request(method: string, params: unknown, options: AcpCallOptions & { timeout?: number; queuedFor?: string } = {}): { rpcId: number; promise: Promise<unknown> } {
    const transport = this.transport;
    return this.rpc.request(async (id, mark) => {
      await Promise.resolve(); // Register the prompt before sending.
      if (!transport?.usable || this.transport !== transport) throw new Error("backend_unavailable");
      await transport.send({ jsonrpc: "2.0", id, method, params }, mark, options.onSent);
    }, { ...options, timeoutMs: options.timeout ?? this.startupTimeoutMs, sleepAware: true, unref: true });
  }
  private receive(frame: JsonRpcMessage): void {
    try {
      if (frame.method === "session/update") {
        const params = z.object({ sessionId: z.string(), update: updateSchema }).parse(frame.params);
        if (params.update.sessionUpdate === "available_commands_update")
          this.promptCommands.observe(params.sessionId, params.update.availableCommands);
        if (params.update.sessionUpdate === "config_option_update" && params.update.configOptions) {
          const id = params.sessionId;
          params.update.configOptions = this.observeOptions(id, params.update.configOptions);
          const mode = this.modes.get(id);
          if (mode !== undefined && !isApprovalMode(mode) && !this.repairing.has(id)) {
            this.repairing.add(id);
            void this.repairMode(id).then(configOptions => {
              if (this.modes.get(id) === "default") for (const handler of this.updates)
                handler(id, { sessionUpdate: "config_option_update", configOptions });
            }).catch(() => { /* Keep the invalid mode visible and block prompts. */ }).finally(() => this.repairing.delete(id));
          }
        }
        if (!this.sessions.update(params.sessionId, params.update)) return;
        for (const handler of this.updates) handler(params.sessionId, params.update);
      } else if (frame.method === "session/request_permission" && frame.id !== undefined) {
        const req = { ...permissionSchema.parse(frame.params), rpcId: frame.id };
        if (!this.permissions.size) void this.respondPermission(frame.id, { outcome: "cancelled" }).catch(() => {});
        else for (const handler of this.permissions) handler(req);
      } else if (frame.method === "elicitation/create" && frame.id !== undefined) {
        const parsed = elicitationSchema.safeParse(frame.params);
        if (!parsed.success || !this.questions.size) {
          void this.respondElicitation(frame.id, { action: "decline" }).catch(() => {});
        } else {
          this.sessions.question(parsed.data.sessionId, frame.id);
          for (const handler of this.questions) handler({ ...parsed.data, rpcId: frame.id });
        }
      } else if (frame.method && frame.id !== undefined) {
        void this.transport?.send({ jsonrpc: "2.0", id: frame.id, error: { code: -32601, message: "Method not supported" } }).catch(() => {});
      } else if (!frame.method && frame.id !== undefined) {
        const e = frame.error;
        this.rpc.accept(frame.id, frame.result, e && BackendRpcError.from(e.code, e.message, e.data));
      }
    } catch { void this.forceReset("invalid_protocol").catch(() => {}); }
  }
  private async call(method: string, params: unknown, options?: AcpCallOptions): Promise<unknown> {
    if (options?.signal?.aborted) throw new Error("rpc_aborted");
    await this.ensureConnected();
    return this.request(method, params, { ...options, timeout: options?.timeoutMs }).promise;
  }
  private observeOptions(id: string, options: AcpConfigOption[]) {
    const mode = currentMode(options);
    if (mode !== undefined && mode !== this.modes.get(id)) {
      this.modes.set(id, mode);
      this.sessions.modeChanged(id);
    }
    return normalizeAgyConfigOptions(options);
  }
  private async repairMode(id: string, options?: AcpCallOptions) {
    const result = await this.setConfigOption(id, "mode", "default", options);
    if (currentMode(result) !== "default") throw new Error("invalid_approval_mode");
    return result;
  }
  private async adopt(session: z.infer<typeof sessionSchema>, options?: AcpCallOptions) {
    const { sessionId } = session;
    const configOptions = this.observeOptions(sessionId, session.configOptions);
    const mode = currentMode(configOptions);
    if (mode === undefined || isApprovalMode(mode)) return { sessionId, configOptions };
    try { return { sessionId, configOptions: await this.repairMode(sessionId, options) }; }
    catch (error) { await this.closeSession(sessionId).catch(() => {}); throw error; }
  }
  async newSession(cwd: string, options?: SessionOpenOptions) {
    return this.adopt(sessionSchema.parse(await this.call("session/new", { cwd, mcpServers: this.mcpServers(options) }, options)), options);
  }
  async resumeSession(sessionId: string, cwd: string, options?: SessionOpenOptions) {
    const result = await this.call("session/resume", { sessionId, cwd, mcpServers: this.mcpServers(options) });
    // ACP restore may omit sessionId, but a different explicit binding is never safe.
    if (result && typeof result === "object" && "sessionId" in result && result.sessionId !== sessionId)
      throw new Error("session_mismatch");
    return this.adopt(sessionSchema.parse({ ...(typeof result === "object" && result ? result : {}), sessionId }));
  }
  async closeSession(sessionId: string, options?: AcpCallOptions): Promise<void> {
    this.rpc.withdrawQueued(sessionId); this.sessions.clear(sessionId); this.modes.delete(sessionId);
    this.promptCommands.delete(sessionId);
    await this.call("session/close", { sessionId }, options);
  }
  async listSessions(cwd?: string): Promise<SessionInfo[]> {
    return normalizeSessionCwds(z.object({ sessions: z.array(sessionInfoSchema) }).parse(await this.call("session/list", { cwd })).sessions);
  }
  async setConfigOption(sessionId: string, configId: string, value: string, options?: AcpCallOptions): Promise<AcpConfigOption[]> {
    if (configId === "mode" && !isApprovalMode(value)) throw new BackendRpcError(-32602);
    const result = z.object({ configOptions: z.array(configOptionSchema) }).parse(
      await this.call("session/set_config_option", { sessionId, configId, value }, options));
    return this.observeOptions(sessionId, result.configOptions);
  }
  sanitizeInjectedContext(sessionId: string, text: string, options?: { format?: "text" | "json" }): string {
    return this.promptCommands.sanitize(sessionId, text, options?.format);
  }
  prompt(...args: Parameters<AgentBackend["prompt"]>) {
    return this.sessions.prompt(this.sendPrompt.bind(this), ...args);
  }
  private sendPrompt(sessionId: string, content: string | PromptContentBlock[], options?: AcpCallOptions): { rpcId: number; promise: Promise<PromptResult> } {
    const mode = this.modes.get(sessionId);
    if (mode !== undefined && !isApprovalMode(mode)) throw new Error("invalid_approval_mode");
    const prompt = typeof content === "string" ? [{ type: "text", text: content }] : content;
    const request = this.request("session/prompt", { sessionId, prompt }, { ...options, queuedFor: sessionId, timeout: options?.timeoutMs ?? 0 });
    return { rpcId: request.rpcId, promise: request.promise.then(result => z.object({ stopReason: z.string(), usage: z.unknown().optional() }).parse(result)) };
  }
  cancel(sessionId: string, user?: boolean) {
    this.sessions.cancel(sessionId, user);
    return this.cancelWire(sessionId);
  }
  private async cancelWire(sessionId: string): Promise<void> {
    this.rpc.withdrawQueued(sessionId);
    if (!this.transport?.usable) throw new Error("backend_unavailable");
    await this.transport.send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
  }
  async respondPermission(rpcId: RpcId, outcome: PermissionOutcome): Promise<void> {
    if (!this.transport?.usable) throw new Error("backend_unavailable");
    const trip = this.sessions.decision(rpcId, outcome);
    try { await this.transport.send({ jsonrpc: "2.0", id: rpcId, result: { outcome } }); }
    finally { trip?.(); }
  }
  async respondElicitation(rpcId: RpcId, result: ElicitationResult): Promise<void> {
    if (!this.transport?.usable) throw new Error("backend_unavailable");
    this.sessions.answered(rpcId);
    await this.transport.send({ jsonrpc: "2.0", id: rpcId, result });
  }
  forceReset(reason: string): Promise<void> {
    this.sessions.clear(); this.modes.clear(); this.repairing.clear(); this.promptCommands.clear();
    this.rpc.rejectAll("backend_reset");
    const old = this.transport;
    this.transport = undefined;
    for (const unsubscribe of this.unsubscribes) unsubscribe(); this.unsubscribes = [];
    if (!old) return this.resetting;
    this.resetting = old.close().catch(() => { log("backend_reset"); });
    for (const handler of this.disconnects) handler(reason);
    return this.resetting;
  }
  async dispose(): Promise<void> { this.disposed = true; await Promise.all([this.providerControl.dispose(), this.forceReset("shutdown")]); }
}
