import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { rpcSchema, type JsonRpcMessage } from "../types.js";
import { stopProcessGroup } from "../process-group.js";
import { captureProcessFingerprint } from "../../ops/process-fingerprint.js";
import { buildBackendChildEnv, type RuntimeBotRouting } from "../child-environment.js";
import { registerSecret } from "../../logger.js";

export interface OwnedTransport {
  readonly pid: number | undefined;
  readonly usable: boolean;
  send(frame: JsonRpcMessage): Promise<void>;
  onMessage(handler: (frame: JsonRpcMessage) => void): () => void;
  onError(handler: (reason: string) => void): () => void;
  close(): Promise<void>;
}
export const MAX_FRAME_BYTES = 16 * 1024 * 1024;
export const hasLoginUrl = (text: string): boolean =>
  /https?:\/\/[^\s"<>]*(?:accounts\.google\.|\/o\/oauth|\/oauth2?\/|\/authorize\?|\/login\?)[^\s"<>]*/i.test(text);

export class NdjsonDecoder {
  private decoder = new StringDecoder("utf8");
  private pieces: string[] = [];
  private bytes = 0;
  constructor(private emit: (frame: JsonRpcMessage) => void, private limit = MAX_FRAME_BYTES) {}
  push(chunk: Buffer): void { this.consume(this.decoder.write(chunk)); }
  end(): void {
    this.consume(this.decoder.end());
    if (this.bytes) this.flush();
  }
  private consume(text: string): void {
    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const part = lines[i]!;
      this.bytes += Buffer.byteLength(part);
      if (this.bytes > this.limit) throw new Error("frame_too_large");
      this.pieces.push(part);
      if (i < lines.length - 1) this.flush();
    }
  }
  private flush(): void {
    const text = this.pieces.join("").trim();
    this.pieces = []; this.bytes = 0;
    if (!text) return;
    if (!text.startsWith("{") && /https?:\/\//i.test(text)) throw new Error("authentication_required");
    let raw: unknown;
    try { raw = JSON.parse(text); } catch { throw new Error("invalid_frame"); }
    const parsed = rpcSchema.safeParse(raw);
    if (!parsed.success) throw new Error("invalid_frame");
    const frame = parsed.data;
    // Ordinary updates/results may discuss OAuth or contain source code with login URLs.
    // Decode JSON escapes before inspecting errors, never inspect application content.
    if (!frame.method && frame.error &&
      (frame.error.code === -32000 || hasLoginUrl(JSON.stringify(frame.error)))) throw new Error("authentication_required");
    if (frame.method === "session/request_permission" && frame.params && typeof frame.params === "object") {
      const params = frame.params as { toolCall?: Record<string, unknown> };
      if (params.toolCall && typeof params.toolCall === "object" && !("rawInput" in params.toolCall)) params.toolCall.rawInput = null;
    }
    this.emit(frame);
  }
}

export interface SpawnTransportOptions {
  binary: string; args?: string[]; cwd?: string; env?: NodeJS.ProcessEnv; runtimeRouting?: RuntimeBotRouting;
  /** Explicit opt-in for the isolated Gemini API factory only; never inherited. */
  geminiApiKey?: string;
}
export class StdioTransport implements OwnedTransport {
  private child: ChildProcessWithoutNullStreams;
  private readonly expectedStartTime?: string;
  private messages = new Set<(frame: JsonRpcMessage) => void>();
  private errors = new Set<(reason: string) => void>();
  private alive = true;
  private closing?: Promise<void>;
  private writes: Promise<void> = Promise.resolve();
  get pid(): number | undefined { return this.child.pid; }
  get usable(): boolean { return this.alive; }
  constructor(options: SpawnTransportOptions) {
    // Do not expose the bridge's Telegram token to the agent/tool subprocesses.
    const env = buildBackendChildEnv(options.env, options.runtimeRouting);
    if (options.geminiApiKey) {
      registerSecret(options.geminiApiKey);
      env.GEMINI_API_KEY = options.geminiApiKey;
    }
    this.child = spawn(options.binary, options.args ?? ["acp", "--disable-telemetry", "--process-per-session"], {
      cwd: options.cwd, env, detached: true, stdio: ["pipe", "pipe", "pipe"],
    });
    this.expectedStartTime = captureProcessFingerprint(this.child.pid)?.startTime;
    const decoder = new NdjsonDecoder(frame => { for (const handler of this.messages) handler(frame); });
    this.child.stdout.on("data", (chunk: Buffer) => {
      if (!this.alive) return;
      try { decoder.push(chunk); } catch (error) { this.fail(this.safeReason(error)); }
    });
    this.child.stdout.on("end", () => {
      if (!this.alive) return;
      try { decoder.end(); } catch (error) { this.fail(this.safeReason(error)); }
      this.fail("backend_eof");
    });
    // Consume stderr without logging it; keep only a bounded window for auth detection.
    const stderrDecoder = new StringDecoder("utf8");
    let tail = "";
    this.child.stderr.on("data", (chunk: Buffer) => {
      const text = tail + stderrDecoder.write(chunk);
      if (hasLoginUrl(text)) this.fail("authentication_required");
      tail = text.slice(-4096);
    });
    this.child.on("error", () => this.fail("backend_spawn_failed"));
    this.child.on("close", () => this.fail("backend_closed"));
    this.child.stdin.on("error", () => this.fail("backend_pipe_failed"));
    this.child.stdout.on("error", () => this.fail("backend_pipe_failed"));
    this.child.stderr.on("error", () => this.fail("backend_pipe_failed"));
  }
  private safeReason(error: unknown): string {
    const code = error instanceof Error ? error.message : "";
    return ["authentication_required", "frame_too_large", "invalid_frame"].includes(code) ? code : "invalid_frame";
  }
  private fail(reason: string): void {
    if (!this.alive) return;
    this.alive = false;
    for (const handler of this.errors) handler(reason);
    void this.close().catch(() => {});
  }
  onMessage(handler: (frame: JsonRpcMessage) => void): () => void { this.messages.add(handler); return () => this.messages.delete(handler); }
  onError(handler: (reason: string) => void): () => void { this.errors.add(handler); return () => this.errors.delete(handler); }
  send(frame: JsonRpcMessage): Promise<void> {
    const job = this.writes.then(async () => {
      if (!this.alive) throw new Error("backend_unavailable");
      const data = JSON.stringify(frame) + "\n";
      if (Buffer.byteLength(data) > MAX_FRAME_BYTES) throw new Error("frame_too_large");
      await new Promise<void>((resolve, reject) => {
        const stream = this.child.stdin;
        let callbackDone = false, drained = false, settled = false;
        const cleanup = () => { stream.off("drain", onDrain); stream.off("error", onError); stream.off("close", onClose); };
        const finish = () => { if (!settled && callbackDone && drained) { settled = true; cleanup(); resolve(); } };
        const onError = () => { if (!settled) { settled = true; cleanup(); reject(new Error("backend_pipe_failed")); } };
        const onClose = () => onError();
        const onDrain = () => { drained = true; finish(); };
        stream.once("error", onError); stream.once("close", onClose);
        try {
          const ok = stream.write(data, error => { if (error) onError(); else { callbackDone = true; finish(); } });
          if (ok) { drained = true; finish(); }
          else if (!settled) stream.once("drain", onDrain);
        } catch { onError(); }
      });
    });
    this.writes = job.catch(() => {});
    return job;
  }
  close(): Promise<void> {
    this.closing ??= (async () => {
      this.alive = false;
      this.child.stdin.destroy();
      await stopProcessGroup(this.child.pid, { expectedStartTime: this.expectedStartTime });
      this.child.stdout.destroy(); this.child.stderr.destroy();
    })();
    return this.closing;
  }
}
