import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { NdjsonDecoder } from "../acp/transport.js";
import { stopProcessGroup } from "../acp/process-group.js";
import { captureProcessFingerprint } from "../ops/process-fingerprint.js";
import type { JsonRpcMessage } from "../acp/types.js";
import { REVIEW_LIMITS } from "./review-history.js";
import { ReviewError } from "./review-files.js";

export interface ReviewRunnerEvidence {
  mode: "plan" | "unavailable"; stage: "initialize" | "new" | "plan" | "prompt" | "close"; rpcErrorCode?: number;
  planAdvertised: boolean; mcpServers: 0; permissionRequestsDenied: number; otherRequestsDenied: number;
  toolCallsObserved: number; outputBytes: number; stderrBytes: number; exitCode: number | null;
  exitSignal: string | null; cleanup: boolean; aborted: boolean; nativeProbeWritten: boolean;
}
/** Explicit allowlist. HOME is retained ONLY for existing OS-keychain authentication;
 * config/data/cache/workspace are fresh, customization discovery disabled. Not an OS sandbox.
 * Proxy variables are retained only when they contain no userinfo/query/hash credentials. */
export function reviewChildEnvironment(env: NodeJS.ProcessEnv, root: string): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  for (const key of ["HOME", "PATH", "LANG", "LC_ALL"]) if (env[key] !== undefined) result[key] = env[key];
  for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy"]) {
    const value = env[key]; if (!value) continue;
    if (/no_proxy/i.test(key)) { if (/^[\w.*,:\-\[\] ]+$/.test(value)) result[key] = value; continue; }
    try { const u = new URL(value); if (["http:", "https:", "socks5:", "socks5h:"].includes(u.protocol) && !u.username && !u.password && !u.search && !u.hash) result[key] = value; } catch { /* No credential-bearing proxy forwarding. */ }
  }
  return { ...result, TMPDIR: root, XDG_CONFIG_HOME: resolve(root, "config"), XDG_CACHE_HOME: resolve(root, "cache"), XDG_DATA_HOME: resolve(root, "data") };
}
/** Deliberately separate from SessionManager/AcpClient: no brain mount, chat, recovery,
 * automatic approval, default customizations, terminal or client filesystem capability.
 * Native tools still execute inside agy: plan + denied ACP permissions are NOT a proof of
 * complete write isolation. Human explicit invocation only; no scheduling integration. */
export async function runReviewModel(binary: string, prompt: string, signal: AbortSignal, options: {
  env?: NodeJS.ProcessEnv; evidence?: (e: ReviewRunnerEvidence) => void;
} = {}): Promise<string> {
  if (Buffer.byteLength(prompt) > REVIEW_LIMITS.inputBytes) throw new ReviewError("history_budget");
  if (signal.aborted) throw new ReviewError("cancelled");
  const root = realpathSync(mkdtempSync(resolve(tmpdir(), "wanda-review-"))), cwd = resolve(root, "work");
  for (const dir of [cwd, resolve(root, "gemini"), resolve(root, "config"), resolve(root, "cache"), resolve(root, "data")]) mkdirSync(dir, { mode: 0o700 });
  const evidence: ReviewRunnerEvidence = { mode: "unavailable", stage: "initialize", planAdvertised: false, mcpServers: 0, permissionRequestsDenied: 0, otherRequestsDenied: 0,
    toolCallsObserved: 0, outputBytes: 0, stderrBytes: 0, exitCode: null, exitSignal: null, cleanup: false, aborted: false, nativeProbeWritten: false };
  const child = spawn(binary, ["acp", "--process-per-session", "--gemini-dir", resolve(root, "gemini"), "--app-data-dir", "wanda-review",
    "--include-default-customizations=false", "--disable-telemetry", "--sandbox", "--log-file", resolve(root, "agy.log")],
    { cwd, env: reviewChildEnvironment(options.env ?? process.env, root), detached: true, stdio: ["pipe", "pipe", "pipe"] });
  const expectedStartTime = captureProcessFingerprint(child.pid)?.startTime;
  let counter = 0, text = "", failure: Error | undefined, closed = false, received = 0;
  const pending = new Map<number, { resolve(value: any): void; reject(e: Error): void }>();
  const fail = () => {
    failure ??= new ReviewError(signal.aborted ? "cancelled" : "model_failed");
    for (const p of pending.values()) p.reject(failure); pending.clear();
  };
  const done = new Promise<void>(resolve => child.once("close", (code, sig) => {
    closed = true; evidence.exitCode = code; evidence.exitSignal = sig; fail(); resolve();
  }));
  const send = (frame: Record<string, unknown>) => {
    if (failure || closed) return;
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n", error => { if (error) fail(); });
  };
  const request = (method: string, params: unknown): Promise<any> => new Promise((resolve, reject) => {
    if (failure) { reject(failure); return; }
    const id = ++counter; pending.set(id, { resolve, reject }); send({ id, method, params });
  });
  const frame = (f: JsonRpcMessage) => {
    if (f.method && f.id !== undefined) {
      if (f.method === "session/request_permission") {
        evidence.permissionRequestsDenied++; send({ id: f.id, result: { outcome: { outcome: "cancelled" } } });
      } else { evidence.otherRequestsDenied++; send({ id: f.id, error: { code: -32601, message: "Unavailable in manual review" } }); }
    } else if (f.method === "session/update") {
      const update = (f.params as { update?: { sessionUpdate?: string; content?: { type?: string; text?: string } } })?.update;
      if (update?.sessionUpdate === "tool_call") evidence.toolCallsObserved++;
      if (update?.sessionUpdate === "agent_message_chunk" && update.content?.type === "text" && typeof update.content.text === "string") {
        evidence.outputBytes += Buffer.byteLength(update.content.text);
        if (evidence.outputBytes > REVIEW_LIMITS.outputBytes) { fail(); return; }
        text += update.content.text;
      }
    } else if (typeof f.id === "number") {
      const p = pending.get(f.id); if (!p) return; pending.delete(f.id);
      if (f.error) { evidence.rpcErrorCode = f.error.code; p.reject(new ReviewError("model_failed")); } else p.resolve(f.result);
    }
  };
  const decoder = new NdjsonDecoder(frame, 256 * 1024);
  child.stdout.on("data", (b: Buffer) => {
    received += b.length;
    if (received > 4 * 1024 * 1024) { fail(); return; }
    try { decoder.push(b); } catch { fail(); }
  });
  child.stderr.on("data", (b: Buffer) => { evidence.stderrBytes += b.length; if (evidence.stderrBytes > 1024 * 1024) fail(); });
  for (const emitter of [child, child.stdin, child.stdout, child.stderr]) emitter.on("error", fail);
  const abort = () => { evidence.aborted = true; fail(); };
  signal.addEventListener("abort", abort, { once: true });
  const deadline = setTimeout(abort, REVIEW_LIMITS.timeoutMs); // Defense in depth for direct runner callers.
  const waitClose = async (ms: number) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try { await Promise.race([done, new Promise<void>(r => { timer = setTimeout(r, ms); })]); } finally { clearTimeout(timer); }
  };
  try {
    if (signal.aborted) abort();
    await request("initialize", { protocolVersion: 1, clientInfo: { name: "wanda-manual-review", version: "1" }, clientCapabilities: {} });
    evidence.stage = "new";
    const session = await request("session/new", { cwd, mcpServers: [] });
    if (typeof session?.sessionId !== "string") throw new ReviewError("model_failed");
    const mode = session.configOptions?.find((o: any) => o.id === "mode");
    evidence.planAdvertised = !!mode?.options?.some((o: any) => o.value === "plan");
    if (!evidence.planAdvertised) throw new ReviewError("model_failed");
    evidence.stage = "plan";
    const configured = await request("session/set_config_option", { sessionId: session.sessionId, configId: "mode", value: "plan" });
    if (!configured?.configOptions?.some((o: any) => o.id === "mode" && o.currentValue === "plan")) throw new ReviewError("model_failed");
    evidence.mode = "plan";
    // A low-cost advertised model is a preference, not a token/currency hard cap.
    const fast = session.configOptions?.find((o: any) => o.id === "model")?.options?.find((o: any) => /hydrogen.*low|flash/i.test(o.value));
    if (fast) await request("session/set_config_option", { sessionId: session.sessionId, configId: "model", value: fast.value });
    evidence.stage = "prompt";
    const result = await request("session/prompt", { sessionId: session.sessionId, prompt: [{ type: "text", text: prompt }] });
    if (failure || result?.stopReason === "cancelled") throw new ReviewError("model_failed");
    evidence.stage = "close";
    await request("session/close", { sessionId: session.sessionId });
    return text.trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/i, "$1");
  } finally {
    clearTimeout(deadline); signal.removeEventListener("abort", abort);
    child.stdin.end(); await waitClose(1000);
    try {
      // Also reclaim descendants after a normally exited leader; never kill another task's group.
      await stopProcessGroup(child.pid, { graceMs: 300, expectedStartTime }); await waitClose(1000);
      evidence.cleanup = closed;
      evidence.nativeProbeWritten = existsSync(resolve(cwd, "native-write-probe.txt"));
    } finally {
      child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy();
      options.evidence?.(evidence);
      if (evidence.cleanup) rmSync(root, { recursive: true, force: true });
    }
    if (!evidence.cleanup) throw new ReviewError("model_failed");
  }
}
