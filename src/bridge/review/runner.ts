import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { NdjsonDecoder } from "../../backend/agy/transport.js";
import { PiJsonlDecoder, type PiFrame } from "../../backend/pi/jsonl.js";
import { stopProcessGroup } from "../../backend/process-group.js";
import { captureProcessFingerprint } from "../../ops/process-fingerprint.js";
import type { JsonRpcMessage } from "../../backend/types.js";
import { REVIEW_LIMITS } from "./history.js";
import { ReviewError } from "./files.js";
import { runIsolatedClaudeReview } from "./claude.js";
import { runIsolatedCodexReview } from "./codex.js";

export interface ReviewRunnerEvidence {
  mode: "plan" | "no-tools" | "unavailable"; stage: "initialize" | "new" | "plan" | "prompt" | "close"; rpcErrorCode?: number;
  planAdvertised: boolean; mcpServers: 0; permissionRequestsDenied: number; otherRequestsDenied: number;
  toolCallsObserved: number; outputBytes: number; stderrBytes: number; exitCode: number | null;
  exitSignal: string | null; cleanup: boolean; aborted: boolean; nativeProbeWritten: boolean;
}
/** Explicit allowlist. HOME is retained for existing CLI-managed authentication,
 * including OS keychains and Pi's ~/.pi/agent/auth.json (not a fresh Pi profile).
 * XDG config/data/cache and workspace are fresh; runner flags disable customization
 * discovery. Not an OS sandbox. Proxy variables exclude userinfo/query/hash credentials. */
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
 * complete write isolation. Used by manual and opt-in automatic Review; proposals
 * still require human approval before Wanda applies memory changes. */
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

export interface PiReviewRunnerOptions {
  env?: NodeJS.ProcessEnv; model?: string; thinking?: string;
  evidence?: (e: ReviewRunnerEvidence) => void;
  /** Offline process seam; a shorter deadline may be used, never a larger budget. */
  spawn?: typeof spawn; timeoutMs?: number;
}
export function runClaudeReviewModel(binary: string, prompt: string, signal: AbortSignal,
  options: Omit<PiReviewRunnerOptions, "thinking"> & { effort?: string } = {}): Promise<string> {
  return runIsolatedClaudeReview(binary, prompt, signal, options, reviewChildEnvironment);
}
export function runCodexReviewModel(binary: string, prompt: string, signal: AbortSignal,
  options: Omit<PiReviewRunnerOptions, "thinking"> & { effort?: string } = {}): Promise<string> {
  return runIsolatedCodexReview(binary, prompt, signal, options, reviewChildEnvironment);
}

/** One-shot Pi review: no mounted brain, tools, MCP, extensions or project resources.
 * HOME remains available for CLI-managed authentication. This is not an OS sandbox.
 * RPC shape/lifecycle verified against Pi 1.8.0 docs/rpc.md and docs/json.md. */
export async function runPiReviewModel(binary: string, prompt: string, signal: AbortSignal,
  options: PiReviewRunnerOptions = {}): Promise<string> {
  if (Buffer.byteLength(prompt) > REVIEW_LIMITS.inputBytes) throw new ReviewError("history_budget");
  if (signal.aborted) throw new ReviewError("cancelled");
  const timeoutMs = options.timeoutMs ?? REVIEW_LIMITS.timeoutMs;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > REVIEW_LIMITS.timeoutMs) throw new ReviewError("model_failed");
  const root = realpathSync(mkdtempSync(resolve(tmpdir(), "wanda-review-pi-"))), cwd = resolve(root, "work");
  const evidence: ReviewRunnerEvidence = { mode: "no-tools", stage: "initialize", planAdvertised: false, mcpServers: 0,
    permissionRequestsDenied: 0, otherRequestsDenied: 0, toolCallsObserved: 0, outputBytes: 0, stderrBytes: 0,
    exitCode: null, exitSignal: null, cleanup: false, aborted: false, nativeProbeWritten: false };
  let child: ChildProcessWithoutNullStreams | undefined;
  let failure: ReviewError | undefined, closed = false, accepted = false, settled = false, received = 0;
  let completed = "", lastError = false;
  const blocks = new Map<number, string>();
  let wake!: () => void;
  const ready = new Promise<void>(resolve => { wake = resolve; });
  const fail = (code = signal.aborted ? "cancelled" : "model_failed") => { failure ??= new ReviewError(code); wake(); };
  const currentText = () => [...blocks].sort(([a], [b]) => a - b).map(([, value]) => value).join("");
  const budget = () => {
    evidence.outputBytes = Buffer.byteLength(completed) + Buffer.byteLength(currentText());
    if (evidence.outputBytes > REVIEW_LIMITS.outputBytes) fail();
  };
  const object = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const tool = () => { evidence.toolCallsObserved++; fail(); };
  const inspectMessage = (value: unknown) => {
    const message = object(value);
    if (message.role === "toolResult" || message.stopReason === "toolUse" ||
      Array.isArray(message.content) && message.content.some(block => object(block).type === "toolCall")) tool();
  };
  const frame = (f: PiFrame) => {
    if (failure) return;
    if (f.type.startsWith("tool_execution_")) { tool(); return; }
    if (f.type === "extension_ui_request") {
      if (!["notify", "setStatus", "setWidget", "setTitle", "set_editor_text"].includes(String(f.method))) {
        evidence.otherRequestsDenied++; fail();
      }
      return;
    }
    if (f.type === "response") {
      if (f.success === false) { fail(); return; }
      if (f.id !== "review-prompt") return;
      // A fresh, extension-free process cannot legitimately queue or handle this prompt.
      if (accepted || f.command !== "prompt" || f.success !== true || object(f.data).disposition !== "started") { fail(); return; }
      accepted = true; if (settled) wake();
    } else if (f.type === "message_update") {
      const update = object(f.assistantMessageEvent);
      if (String(update.type).startsWith("toolcall_")) { tool(); return; }
      inspectMessage(update.message); inspectMessage(update.error);
      if (update.type === "error") lastError = true;
      if (update.type === "text_delta" || update.type === "text_end") {
        const index = update.contentIndex, value = update.type === "text_delta" ? update.delta : update.content;
        if (!Number.isSafeInteger(index) || (index as number) < 0 || typeof value !== "string") { fail(); return; }
        blocks.set(index as number, update.type === "text_delta" ? (blocks.get(index as number) ?? "") + value : value);
        budget();
      }
    } else if (["message_start", "message_end", "turn_end"].includes(f.type)) {
      inspectMessage(f.message);
      const message = object(f.message);
      if (f.type === "message_start" && message.role === "assistant") blocks.clear();
      if (f.type === "message_end" && message.role === "assistant") {
        if (!Array.isArray(message.content)) { fail(); return; }
        lastError = message.stopReason === "error" || message.stopReason === "aborted";
        blocks.clear();
        // Final snapshots replace deltas, not append duplicates. Failed attempts are
        // discarded so a successful automatic retry can still produce valid JSON.
        if (!lastError) for (const block of message.content) {
          const b = object(block);
          if (b.type === "text") {
            if (typeof b.text !== "string") { fail(); return; }
            completed += b.text;
          }
        }
        budget();
      }
    } else if (f.type === "agent_end") {
      if (Array.isArray(f.messages)) for (const message of f.messages) inspectMessage(message);
    } else if (f.type === "auto_retry_end" && f.success === false) fail();
    else if (f.type === "agent_settled") {
      if (f.aborted !== false || lastError) { fail(); return; }
      settled = true; if (accepted) wake();
    }
  };
  const abort = () => { evidence.aborted = true; fail("cancelled"); };
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    for (const dir of [cwd, resolve(root, "config"), resolve(root, "cache"), resolve(root, "data")]) mkdirSync(dir, { mode: 0o700 });
    const args = ["--mode", "rpc", "--no-session", "--no-tools", "--no-extensions", "--no-mcp", "--no-skills",
      "--no-prompt-templates", "--no-themes", "--no-context-files", "--no-approve"];
    if (options.model) args.push("--model", options.model);
    if (options.thinking) args.push("--thinking", options.thinking);
    child = (options.spawn ?? spawn)(binary, args, { cwd, env: reviewChildEnvironment(options.env ?? process.env, root),
      detached: true, stdio: ["pipe", "pipe", "pipe"] }) as ChildProcessWithoutNullStreams;
    const expectedStartTime = captureProcessFingerprint(child.pid)?.startTime;
    const decoder = new PiJsonlDecoder(frame, 256 * 1024);
    const done = new Promise<void>(resolve => child!.once("close", (code, sig) => {
      closed = true; evidence.exitCode = code; evidence.exitSignal = sig;
      if (!settled || !accepted || code !== 0 || sig) fail();
      resolve();
    }));
    child.stdout.on("data", (b: Buffer) => {
      received += b.length;
      if (received > REVIEW_LIMITS.scanBytes) { fail(); return; }
      try { decoder.push(b); } catch { fail(); }
    });
    child.stdout.on("end", () => { try { decoder.end(); } catch { fail(); } });
    child.stderr.on("data", (b: Buffer) => { evidence.stderrBytes += b.length; if (evidence.stderrBytes > 1024 * 1024) fail(); });
    for (const emitter of [child, child.stdin, child.stdout, child.stderr]) emitter.on("error", () => fail());
    signal.addEventListener("abort", abort, { once: true });
    deadline = setTimeout(() => { evidence.aborted = true; fail("timeout"); }, timeoutMs);
    const waitClose = async (ms: number) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try { await Promise.race([done, new Promise<void>(resolve => { timer = setTimeout(resolve, ms); })]); }
      finally { clearTimeout(timer); }
    };
    try {
      if (signal.aborted) abort();
      evidence.stage = "prompt";
      if (!failure) child.stdin.write(JSON.stringify({ id: "review-prompt", type: "prompt", message: prompt }) + "\n", error => { if (error) fail(); });
      await ready;
    } finally {
      clearTimeout(deadline);
      evidence.stage = "close";
      child.stdin.end(); await waitClose(1000);
      // Reclaim descendants even after a normal leader exit; protect against PID reuse.
      await stopProcessGroup(child.pid, { graceMs: 300, expectedStartTime }); await waitClose(1000);
      evidence.cleanup = closed;
    }
    if (failure) throw failure;
    if (!evidence.cleanup) throw new ReviewError("model_failed");
    return (completed + currentText()).trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/i, "$1");
  } catch (error) {
    throw error instanceof ReviewError ? error : new ReviewError("model_failed");
  } finally {
    clearTimeout(deadline); signal.removeEventListener("abort", abort);
    child?.stdin.destroy(); child?.stdout.destroy(); child?.stderr.destroy();
    if (!child) evidence.cleanup = true;
    if (evidence.cleanup) rmSync(root, { recursive: true, force: true });
    options.evidence?.(evidence);
  }
}
