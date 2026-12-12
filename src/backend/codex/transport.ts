import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { captureProcessFingerprint } from "../../ops/process-fingerprint.js";
import { MAX_FRAME_BYTES } from "../agy/transport.js";
import { JsonlDecoder } from "../jsonl.js";
import { stopProcessGroup } from "../process-group.js";
import { BackendRpcError, backendErrorKind, type AcpCallOptions, type RpcId } from "../types.js";

export type Fields = Record<string, unknown>;
export const object = (v: unknown): v is Fields => !!v && typeof v === "object" && !Array.isArray(v);
export const validId = (v: unknown): v is string => typeof v === "string" && /^[\w.:/-]{1,256}$/.test(v);
export type EventFrame = { method: string; params: Fields; id?: RpcId };
type Reply = { id: RpcId; result?: unknown; error?: { code: number; message: string } };

/** Codex omits the JSON-RPC version. Do not accept ambiguous request/response hybrids. */
export class CodexDecoder extends JsonlDecoder {
  constructor(emit: (frame: EventFrame | Reply) => void, limit = MAX_FRAME_BYTES) {
    super(f => {
      const { id, method, error, params } = f;
      if (f.jsonrpc !== undefined && f.jsonrpc !== "2.0" || id !== undefined &&
          !(typeof id === "string" && id.length > 0 && id.length <= 256 || typeof id === "number" && Number.isSafeInteger(id)))
        throw new Error("invalid_frame");
      if (typeof method === "string" && method && !("error" in f || "result" in f)) {
        emit({ method, id, params: object(params) ? params : {} });
      } else if (id !== undefined && !("method" in f || "params" in f) && ("result" in f) !== ("error" in f) &&
          (!("error" in f) || object(error) && Number.isSafeInteger(error.code) && typeof error.message === "string")) {
        emit(f as Reply);
      } else throw new Error("invalid_frame");
    }, limit);
  }
}

export interface ServerOptions {
  binary: string; env: NodeJS.ProcessEnv; cwd?: string; spawn?: typeof spawn;
  timeoutMs: number; signal: AbortSignal; maxOutput?: number;
  onFrame(server: CodexServer, frame: EventFrame): void;
  onDisconnect(server: CodexServer): void;
}
interface Pending { resolve(value: unknown): void; reject(error: Error): void }
const sqliteBusy = /sqlite_state_initialization|database is locked/i;
const disconnected = () => new Error("codex_disconnected");

/** A connection is a generation fence. Requests, event handlers and cleanup never migrate to a replacement process. */
export class CodexServer {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly startTime?: string;
  private readonly closed: Promise<void>;
  private readonly pending = new Map<number, Pending>();
  private sequence = 0;
  private cleanup?: Promise<void>;
  private stopped = false;
  private stderrTail = "";
  sqliteContention = false;
  stderrBytes = 0;
  get exitCode() { return this.child.exitCode; }
  get exitSignal() { return this.child.signalCode; }
  get pid() { return this.child.pid; }
  get alive() { return !this.stopped; }
  constructor(private options: ServerOptions) {
    const child = this.child = (options.spawn ?? spawn)(options.binary, ["app-server", "--stdio"], {
      cwd: options.cwd, detached: true, env: options.env, stdio: ["pipe", "pipe", "pipe"],
    }) as ChildProcessWithoutNullStreams;
    this.startTime = captureProcessFingerprint(child.pid)?.startTime;
    const decoder = new CodexDecoder(frame => {
      if (this.stopped) return;
      if ("method" in frame) { options.onFrame(this, frame); return; }
      const p = typeof frame.id === "number" && this.pending.get(frame.id);
      if (!p) return; // A timed-out caller no longer owns the reply.
      if (frame.error) {
        if (sqliteBusy.test(frame.error.message)) this.sqliteContention = true;
        p.reject(new BackendRpcError(frame.error.code, backendErrorKind(frame.error.message)));
      } else p.resolve(frame.result);
    }, options.maxOutput ? 256 * 1024 : MAX_FRAME_BYTES);
    let received = 0;
    const fail = () => this.fail();
    this.closed = new Promise<void>(resolve => child.once("close", () => { resolve(); fail(); }));
    for (const emitter of [child, child.stdin, child.stdout, child.stderr]) emitter.on("error", fail);
    child.stdout.on("data", (chunk: Buffer) => {
      if (options.maxOutput && (received += chunk.length) > options.maxOutput) return fail();
      try { decoder.push(chunk); } catch { fail(); }
    });
    child.stdout.once("end", () => { try { decoder.end(); } catch { /* truncated frame */ } fail(); });
    child.stderr.on("data", (chunk: Buffer) => {
      this.stderrBytes += chunk.length;
      if (options.maxOutput && this.stderrBytes > 1024 * 1024) return fail();
      const text = this.stderrTail + chunk.toString("utf8");
      this.stderrTail = text.slice(-64);
      if (sqliteBusy.test(text)) this.sqliteContention = true;
    });
    child.once("exit", fail);
  }
  private fail(): void {
    if (this.stopped) return;
    void this.close().catch(() => {});
    this.options.onDisconnect(this);
  }
  send(frame: Fields, onSent?: () => void): void {
    if (this.stopped) throw disconnected();
    const line = JSON.stringify(frame) + "\n";
    if (Buffer.byteLength(line) > MAX_FRAME_BYTES) throw new Error("frame_too_large");
    if (this.child.stdin.writableLength > MAX_FRAME_BYTES) { this.fail(); throw disconnected(); }
    this.child.stdin.write(line, error => {
      if (error) this.fail();
      else try { onSent?.(); } catch { /* advisory */ }
    });
  }
  call(method: string, params: Fields, options: AcpCallOptions = {}, accept?: (value: unknown) => void): Promise<unknown> {
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      if (this.stopped || options.signal?.aborted || this.pending.size >= 256) return reject(disconnected());
      let abandoned = false;
      const clear = () => {
        clearTimeout(timer); this.pending.delete(id); options.signal?.removeEventListener("abort", abort);
      };
      const abort = () => {
        abandoned = true; reject(new Error("codex_cancelled"));
        if (!options.onLateResult) clear();
      };
      const timer = setTimeout(() => {
        clear(); reject(new Error("codex_timeout"));
        if (options.resetOnTimeout !== false) this.fail();
      }, options.timeoutMs ?? 30_000);
      this.pending.set(id, {
        resolve: value => {
          clear();
          try {
            // Bind the turn before decoding the next frame, even in the same pipe read.
            if (abandoned) options.onLateResult?.(value); else accept?.(value);
            resolve(value);
          } catch { reject(new Error("codex_invalid_response")); }
        },
        reject: error => { clear(); reject(error); },
      });
      options.signal?.addEventListener("abort", abort, { once: true });
      try { this.send({ id, method, params }, options.onSent); }
      catch (error) { clear(); reject(error); }
    });
  }
  close(): Promise<void> {
    if (this.cleanup) return this.cleanup;
    this.stopped = true;
    for (const p of this.pending.values()) p.reject(disconnected());
    return this.cleanup = this.reclaim();
  }
  private async reclaim() {
    const child = this.child;
    const wait = async (ms: number) => {
      const timer = new AbortController();
      try { return await Promise.race([this.closed.then(() => true), delay(ms, false, { signal: timer.signal })]); }
      finally { timer.abort(); }
    };
    try {
      child.stdin.end(); await wait(180);
      await stopProcessGroup(child.pid, { expectedStartTime: this.startTime, graceMs: 300 });
      if (!await wait(1000)) throw new Error("codex_cleanup_failed");
    } finally { child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy(); }
  }
}

/** Only initialization and preflight may be retried. A turn must never be replayed. */
export async function startServer(options: ServerOptions, prepare?: (server: CodexServer, signal: AbortSignal) => Promise<void>) {
  const signal = AbortSignal.any([options.signal, AbortSignal.timeout(options.timeoutMs)]);
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    const server = new CodexServer(options);
    try {
      const hello = await server.call("initialize", {
        clientInfo: { name: "wanda", version: "1" }, capabilities: { experimentalApi: true, mcpServerOpenaiFormElicitation: true },
      }, { signal, timeoutMs: options.timeoutMs });
      if (!object(hello)) throw new Error("codex_invalid_initialize");
      server.send({ method: "initialized" });
      await prepare?.(server, signal);
      signal.throwIfAborted();
      if (!server.alive) throw disconnected();
      return server;
    } catch (error) {
      await server.close();
      if (!server.sqliteContention || attempt >= 2 || signal.aborted) throw error;
      await delay(100 * (attempt + 1), undefined, { signal });
    }
  }
}
