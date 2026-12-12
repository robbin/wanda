import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { captureProcessFingerprint } from "../../ops/process-fingerprint.js";
import { MAX_FRAME_BYTES } from "../agy/transport.js";
import { buildBrainMcp, type BrainMcpOptions } from "../brain-mcp.js";
import { JsonlDecoder } from "../jsonl.js";
import { stopProcessGroup } from "../process-group.js";
import { BackendRpcError, backendErrorKind, type AcpCallOptions } from "../types.js";
import { deniedInPlan, nativeMode, readTools, tools, type Mode } from "./approvals.js";
import { frameSchema, invalid, type Frame } from "./protocol.js";

interface Options {
  binary: string; env: NodeJS.ProcessEnv; cwd: string; spawn?: typeof spawn; brain?: BrainMcpOptions;
  mode: Mode; id: string; flag: "--session-id" | "--resume"; ephemeral: boolean; model?: string;
  frame(f: Frame): void; disconnect(): void;
}
export class ClaudeDecoder extends JsonlDecoder {
  constructor(emit: (frame: Frame) => void, limit = MAX_FRAME_BYTES) {
    super(raw => {
      const parsed = frameSchema.safeParse(raw);
      if (!parsed.success || "response" in raw && raw.type !== "control_response" || "request" in raw && raw.type !== "control_request") throw invalid();
      emit(parsed.data);
    }, limit);
  }
}
const disconnected = () => new Error("claude_disconnected");
interface Pending { resolve(value: unknown): void; reject(error: Error): void }

/** One process is one generation. No request, buffered write or reply can migrate. */
export class ClaudeProcess {
  private child: ChildProcessWithoutNullStreams;
  private root?: string;
  private startTime?: string;
  private closed: Promise<void>;
  private closing?: Promise<void>;
  private drain?: NodeJS.Timeout;
  private pending = new Map<string, Pending>();
  private sequence = 0;
  private abandoned = new Set<string>();
  get pid() { return this.child.pid; }
  get alive() { return !this.closing && this.child.exitCode === null && !this.child.signalCode; }
  constructor(private options: Options) {
    const plan = options.mode === "plan";
    const args = ["-p", "--verbose", "--input-format", "stream-json", "--output-format", "stream-json", "--include-partial-messages",
      "--permission-prompt-tool", "stdio", "--permission-mode", nativeMode(options.mode), "--setting-sources", "user", "--strict-mcp-config",
      "--settings", JSON.stringify({ permissions: { ask: [...tools, "mcp__*"] }, useAutoModeDuringPlan: false }),
      "--tools", (plan ? readTools : tools).join(","), options.flag, options.id];
    if (plan) args.push("--disallowedTools", deniedInPlan.join(","));
    if (options.ephemeral) args.push("--no-session-persistence");
    if (options.model) args.push("--model", options.model);
    try {
      if (options.brain && options.brain.mcpEnabled !== false) {
        const server = buildBrainMcp(options.brain); if (!server) throw invalid();
        this.root = realpathSync(mkdtempSync(resolve(tmpdir(), "wanda-claude-")));
        const file = resolve(this.root, "brain.json");
        const env = Object.fromEntries(server.env.map(e => [e.name, e.value]));
        writeFileSync(file, JSON.stringify({ mcpServers: { [server.name]: { type: "stdio", command: server.command, args: server.args, env } } }),
          { flag: "wx", mode: 0o600 });
        args.push("--mcp-config", file);
      }
      this.child = (options.spawn ?? spawn)(options.binary, args, { cwd: options.cwd, env: options.env,
        detached: true, stdio: ["pipe", "pipe", "pipe"] }) as ChildProcessWithoutNullStreams;
    } catch {
      this.removeConfig(); throw disconnected();
    }
    const child = this.child;
    this.startTime = captureProcessFingerprint(child.pid)?.startTime;
    const decoder = new ClaudeDecoder(f => {
      if (this.closing) return;
      if (f.type !== "control_response") return options.frame(f);
      const r = f.response, p = this.pending.get(r.request_id);
      if (!p && this.abandoned.delete(r.request_id)) return;
      if (!p) throw invalid();
      if (r.subtype === "error") p.reject(new BackendRpcError(-1, backendErrorKind(r.error)));
      else p.resolve(r.response);
    });
    const fail = () => this.fail();
    this.closed = new Promise(resolve => child.once("close", () => { resolve(); fail(); }));
    for (const stream of [child, child.stdout, child.stderr]) stream.on("error", fail);
    child.stdin.on("error", () => this.waitForDrain());
    child.stderr.resume();
    child.stdout.on("data", (data: Buffer) => { try { decoder.push(data); } catch { fail(); } });
    child.stdout.once("end", () => { try { decoder.end(); } catch { /* incomplete frame */ } fail(); });
    // exit (including code 1 after interrupt) can precede the last stdout data.
    child.once("exit", () => this.waitForDrain());
  }
  private waitForDrain() {
    if (!this.closing) this.drain ??= setTimeout(() => this.fail(), 1000);
  }
  private fail() {
    if (this.closing) return;
    void this.close().catch(() => {}); this.options.disconnect();
  }
  send(frame: object, onSent?: () => void, beforeWrite?: () => void) {
    if (!this.alive) throw disconnected();
    const line = JSON.stringify(frame) + "\n", size = Buffer.byteLength(line);
    if (size > MAX_FRAME_BYTES) throw new Error("frame_too_large");
    const input = this.child.stdin;
    if (!input.writable || input.writableLength + size > MAX_FRAME_BYTES) { this.fail(); throw disconnected(); }
    beforeWrite?.();
    input.write(line, error => {
      if (error) this.waitForDrain();
      else try { onSent?.(); } catch { /* advisory */ }
    });
  }
  call(subtype: string, fields: object = {}, options: AcpCallOptions = {}): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (!this.alive || this.pending.size >= 64 || options.signal?.aborted) return reject(disconnected());
      const id = String(++this.sequence);
      const clear = () => { clearTimeout(timer); this.pending.delete(id); options.signal?.removeEventListener("abort", abort); };
      const abandon = (code: string) => {
        clear(); reject(new Error(code));
        // An abandoned read-only query must not kill an unrelated active turn.
        // Consume at most one late reply and never reuse the ID.
        if ((subtype === "get_usage" || subtype === "get_context_usage") && this.abandoned.size < 128) this.abandoned.add(id);
        else this.fail();
      };
      const abort = () => abandon("claude_cancelled");
      const timer = setTimeout(() => abandon("claude_timeout"), options.timeoutMs ?? 30000);
      this.pending.set(id, { resolve: v => { clear(); resolve(v); }, reject: e => { clear(); reject(e); } });
      options.signal?.addEventListener("abort", abort, { once: true });
      try { this.send({ type: "control_request", request_id: id, request: { subtype, ...fields } }); }
      catch (error) { clear(); reject(error); }
    });
  }
  close() { return this.closing ??= this.reclaim(); }
  private removeConfig() { if (this.root) rmSync(this.root, { recursive: true, force: true }); }
  private async reclaim() {
    clearTimeout(this.drain);
    for (const p of this.pending.values()) p.reject(disconnected());
    const wait = async (ms: number) => {
      const timer = new AbortController();
      try { return await Promise.race([this.closed.then(() => true), delay(ms, false, { signal: timer.signal })]); }
      finally { timer.abort(); }
    };
    try {
      this.child.stdin.end(); await wait(250);
      await stopProcessGroup(this.pid, { expectedStartTime: this.startTime, graceMs: 300 });
      if (!await wait(1000)) throw new Error("claude_cleanup_failed");
    } finally {
      this.child.stdin.destroy(); this.child.stdout.destroy(); this.child.stderr.destroy(); this.removeConfig();
    }
  }
}
