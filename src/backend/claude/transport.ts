import type { spawn } from "node:child_process";
import { RpcChannel } from "../rpc-channel.js";
import { JsonlProcess } from "../stdio-process.js";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { JsonlDecoder, MAX_FRAME_BYTES } from "../jsonl.js";
import { buildBrainMcp, type BrainMcpOptions, type StdioMcpServer } from "../brain-mcp.js";
import { buildSandboxedFsMcp } from "../sandboxed-fs-mcp.js";
import { SANDBOXED_FS_MCP_SERVER_NAME } from "../../policy/sandboxed-fs-tools.js";
import type { NormalizedCapabilityPolicy } from "../../policy/capability-policy.js";
import { BackendRpcError, type AcpCallOptions } from "../types.js";
import { allowedNativeTools, disallowedTools, nativeMode, serverEnabled, tools } from "./approvals.js";
import type { ApprovalMode as Mode } from "../../policy/permission-policy.js";
import { decodeFrame, invalid, type Frame } from "./protocol.js";

interface Options {
  noTools?: boolean; unattended?: boolean;
  capabilityPolicy?: NormalizedCapabilityPolicy;
  stateFile?: string;
  binary: string; env: NodeJS.ProcessEnv; cwd: string; spawn?: typeof spawn; brain?: BrainMcpOptions;
  mode: Mode; id: string; flag: "--session-id" | "--resume"; ephemeral: boolean; model?: string;
  frame(f: Frame): void; disconnect(): void;
}
function mounts({ noTools, brain, capabilityPolicy: policy, stateFile, cwd, unattended }: Options): StdioMcpServer[] {
  if (noTools) return [];
  const servers: StdioMcpServer[] = [];
  if (brain && serverEnabled("wanda-brain", brain, policy)) {
    const server = buildBrainMcp(brain);
    if (!server) throw invalid();
    servers.push(server);
  }
  if (policy?.filesystem && serverEnabled(SANDBOXED_FS_MCP_SERVER_NAME, brain, policy)) {
    const server = buildSandboxedFsMcp(policy.filesystem, { stateFile: brain?.stateFile ?? stateFile, defaultCwd: cwd, scheduleRoot: unattended ? brain?.defaultCwd ?? cwd : undefined });
    if (server) servers.push(server);
    else if (policy.failClosed) throw new Error("claude_filesystem_unavailable");
  }
  return servers;
}

export class ClaudeDecoder extends JsonlDecoder {
  constructor(emit: (frame: Frame) => void, limit = MAX_FRAME_BYTES) {
    super(raw => {
      const frame = decodeFrame(raw);
      if (frame) emit(frame);
    }, limit);
  }
}
const disconnected = () => new Error("claude_disconnected");

export class ClaudeProcess {
  readonly mountedServers: ReadonlySet<string>;
  private proc: JsonlProcess<Frame>;
  private root?: string;
  private rpc = new RpcChannel(() => this.fail(), 64);
  private closing?: Promise<void>;
  get pid() { return this.proc.pid; }
  get alive() { return !this.closing && this.proc.child.exitCode === null && !this.proc.child.signalCode; }
  constructor(private options: Options) {
    const { mode, capabilityPolicy: policy } = options;
    const servers = mounts(options);
    this.mountedServers = new Set(servers.map(server => server.name));
    const denied = disallowedTools(mode, options.brain, policy);
    const args = ["-p", "--verbose", "--input-format", "stream-json", "--output-format", "stream-json", "--include-partial-messages",
      "--permission-prompt-tool", "stdio", "--permission-mode", nativeMode(mode),
      "--setting-sources", policy?.disableUntrustedExtensions ? "" : "user", "--strict-mcp-config",
      "--settings", JSON.stringify({ permissions: { ask: [...tools, "mcp__*"] }, useAutoModeDuringPlan: false }),
      "--tools", options.noTools ? "" : allowedNativeTools(mode, policy).join(","), options.flag, options.id];
    if (options.noTools) args.push("--safe-mode");
    if (denied.length) args.push("--disallowedTools", denied.join(","));
    if (options.ephemeral) args.push("--no-session-persistence");
    if (options.model) args.push("--model", options.model);
    try {
      if (servers.length) {
        this.root = realpathSync(mkdtempSync(resolve(tmpdir(), "wanda-claude-")));
        const file = resolve(this.root, "mcp.json");
        const mcpServers = Object.fromEntries(servers.map(({ name, command, args, env }) =>
          [name, { type: "stdio", command, args, env: Object.fromEntries(env.map(e => [e.name, e.value])) }]));
        writeFileSync(file, JSON.stringify({ mcpServers }), { flag: "wx", mode: 0o600 });
        args.push("--mcp-config", file);
      }
      this.proc = new JsonlProcess({ ...options, args, gracefulExitMs: 250, waitForClose: true,
        decoder: emit => new ClaudeDecoder(emit), fail: () => this.fail(),
        frame: f => {
          if (f.type !== "control_response") return options.frame(f);
          const r = f.response, id = Number(r.request_id);
          if (String(id) !== r.request_id || !this.rpc.accept(id, r.subtype === "success" ? r.response : undefined,
              r.subtype === "error" ? BackendRpcError.from(-1, r.error) : undefined)) throw invalid();
        },
      });
    } catch { this.removeConfig(); throw disconnected(); }
  }
  private fail() {
    if (this.closing) return;
    void this.close().catch(() => {}); this.options.disconnect();
  }
  send(frame: object, onSent?: () => void, beforeWrite?: () => void) {
    if (!this.alive) throw disconnected();
    this.proc.enqueue(frame, onSent, beforeWrite);
  }
  call(subtype: string, fields: object = {}, options: AcpCallOptions = {}) {
    const query = subtype === "get_usage" || subtype === "get_context_usage";
    return this.rpc.request((id, mark) => {
      if (mark()) this.send({ type: "control_request", request_id: String(id), request: { subtype, ...fields } });
    }, { ...options, resetOnAbort: !query, resetOnTimeout: !query, onLateResult: query ? () => {} : undefined }).promise;
  }
  private removeConfig() { if (this.root) rmSync(this.root, { recursive: true, force: true }); }
  close() {
    this.rpc.rejectAll("claude_disconnected");
    return this.closing ??= this.proc.reclaim().finally(() => this.removeConfig());
  }
}
