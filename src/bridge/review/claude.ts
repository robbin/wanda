import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { claudeAuthEnvironment } from "../../backend/claude/environment.js";
import { userMessage } from "../../backend/claude/protocol.js";
import { JsonlDecoder } from "../../backend/jsonl.js";
import { stopProcessGroup } from "../../backend/process-group.js";
import { captureProcessFingerprint } from "../../ops/process-fingerprint.js";
import { ReviewError } from "./files.js";
import { REVIEW_LIMITS } from "./history.js";
import type { PiReviewRunnerOptions, ReviewRunnerEvidence } from "./runner.js";

const init = z.object({ tools: z.array(z.never()), mcp_servers: z.array(z.never()), session_id: z.string().min(1) });
const assistant = z.object({ message: z.object({ content: z.array(z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: z.string() }), z.object({ type: z.enum(["thinking", "redacted_thinking"]) }),
])) }) });

// Inspect structured events, never tool-like words inside the model's answer.
function forbidden(value: unknown, depth = 0): boolean {
  if (!value || typeof value !== "object") return false;
  if (depth > 32) return true;
  const event = value as Record<string, unknown>;
  if (typeof event.type === "string" && /(?:tool_use|tool_result|control_request|^hook_)/.test(event.type) ||
      typeof event.subtype === "string" && event.subtype.startsWith("hook_") || event.stop_reason === "tool_use" ||
      Array.isArray(event.permission_denials) && event.permission_denials.length) return true;
  return Object.values(event).some(v => forbidden(v, depth + 1));
}

/** One-shot, fresh workspace, no Brain or tools. Inspect through EOF, including
 * events after result: a successful answer cannot erase a policy violation. */
export async function runIsolatedClaudeReview(binary: string, prompt: string, signal: AbortSignal,
  options: Omit<PiReviewRunnerOptions, "thinking"> & { effort?: string }, childEnv: (env: NodeJS.ProcessEnv, root: string) => NodeJS.ProcessEnv) {
  if (Buffer.byteLength(prompt) > REVIEW_LIMITS.inputBytes) throw new ReviewError("history_budget");
  if (signal.aborted) throw new ReviewError("cancelled");
  const timeoutMs = options.timeoutMs ?? REVIEW_LIMITS.timeoutMs;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > REVIEW_LIMITS.timeoutMs) throw new ReviewError("model_failed");
  const root = realpathSync(mkdtempSync(resolve(tmpdir(), "wanda-review-claude-"))), cwd = resolve(root, "work");
  const evidence: ReviewRunnerEvidence = { mode: "no-tools", stage: "initialize", planAdvertised: false, mcpServers: 0,
    permissionRequestsDenied: 0, otherRequestsDenied: 0, toolCallsObserved: 0, outputBytes: 0, stderrBytes: 0,
    exitCode: null, exitSignal: null, cleanup: false, aborted: false, nativeProbeWritten: false };
  let child: ChildProcessWithoutNullStreams | undefined, failure: ReviewError | undefined, received = 0, ended = false;
  let session: string | undefined, text = "", complete = false;
  const ready = Promise.withResolvers<void>();
  const fail = (code = "model_failed") => { failure ??= new ReviewError(code); ready.resolve(); };
  const abort = () => { evidence.aborted = true; fail("cancelled"); };
  const decoder = new JsonlDecoder(f => {
    if (failure) return;
    if (f.type === "control_request") { evidence.permissionRequestsDenied++; return fail(); }
    if (forbidden(f)) { evidence.toolCallsObserved++; return fail(); }
    if (f.type === "system" && f.subtype === "init") {
      if (session) return fail();
      session = init.parse(f).session_id; evidence.stage = "prompt"; return;
    }
    if (f.type === "keep_alive" || f.type === "auth_status" || f.type === "rate_limit_event" || f.type === "thinking_tokens" ||
        f.type === "system" && (f.subtype === "status" || f.subtype === "ui_invalidate" || f.subtype === "thinking_tokens")) return;
    if (!session || f.session_id !== session || complete) return fail();
    if (f.type === "assistant") {
      const a = assistant.safeParse(f);
      if (!a.success) return fail();
      for (const block of a.data.message.content) if (block.type === "text") {
        evidence.outputBytes += Buffer.byteLength(block.text);
        if (evidence.outputBytes > REVIEW_LIMITS.outputBytes) return fail();
        text += block.text;
      }
    } else if (f.type === "result" && f.subtype === "success" && f.is_error === false && typeof f.result === "string") {
      if (text && f.result.trim() !== text.trim()) return fail();
      text = f.result; evidence.outputBytes = Buffer.byteLength(text);
      if (!text.trim() || evidence.outputBytes > REVIEW_LIMITS.outputBytes) return fail();
      complete = true;
    } else fail();
  }, 256 * 1024);
  const deadline = setTimeout(() => { evidence.aborted = true; fail("timeout"); }, timeoutMs);
  try {
    for (const dir of [cwd, resolve(root, "config"), resolve(root, "cache"), resolve(root, "data")]) mkdirSync(dir, { mode: 0o700 });
    const args = ["-p", "--verbose", "--input-format", "stream-json", "--output-format", "stream-json", "--safe-mode", "--tools", "",
      "--strict-mcp-config", "--no-session-persistence", "--permission-prompts", "none"];
    if (options.model) args.push("--model", options.model);
    if (options.effort) args.push("--effort", options.effort);
    const env = options.env ?? process.env;
    child = (options.spawn ?? spawn)(binary, args, { cwd, env: { ...childEnv(env, root), ...claudeAuthEnvironment(env) },
      detached: true, stdio: ["pipe", "pipe", "pipe"] }) as ChildProcessWithoutNullStreams;
    const expectedStartTime = captureProcessFingerprint(child.pid)?.startTime;
    const closed = new Promise<void>(resolve => child!.once("close", (code, sig) => {
      evidence.exitCode = code; evidence.exitSignal = sig;
      if (code !== 0 || sig || !ended || !complete) fail();
      resolve(); ready.resolve();
    }));
    for (const stream of [child, child.stdin, child.stdout, child.stderr]) stream.on("error", () => fail());
    child.stdout.on("data", (chunk: Buffer) => {
      if ((received += chunk.length) > REVIEW_LIMITS.scanBytes) return fail();
      try { decoder.push(chunk); } catch { fail(); }
    });
    child.stdout.on("end", () => { try { decoder.end(); ended = true; } catch { fail(); } });
    child.stderr.on("data", (chunk: Buffer) => { if ((evidence.stderrBytes += chunk.length) > 1024 * 1024) fail(); });
    signal.addEventListener("abort", abort, { once: true });
    try {
      if (signal.aborted) abort();
      else child.stdin.end(JSON.stringify(userMessage(prompt)) + "\n");
      await ready.promise;
    } finally {
      clearTimeout(deadline); evidence.stage = "close";
      await stopProcessGroup(child.pid, { expectedStartTime, graceMs: 300 });
      const timer = new AbortController();
      try { evidence.cleanup = await Promise.race([closed.then(() => true), delay(1000, false, { signal: timer.signal })]); }
      finally { timer.abort(); }
      evidence.nativeProbeWritten = existsSync(resolve(cwd, "native-write-probe.txt"));
    }
    if (failure) throw failure;
    if (!evidence.cleanup || evidence.nativeProbeWritten) throw new ReviewError("model_failed");
    return text.trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/i, "$1");
  } catch (error) { throw error instanceof ReviewError ? error : new ReviewError("model_failed"); }
  finally {
    clearTimeout(deadline); signal.removeEventListener("abort", abort);
    child?.stdin.destroy(); child?.stdout.destroy(); child?.stderr.destroy();
    if (!child) evidence.cleanup = true;
    if (evidence.cleanup) rmSync(root, { recursive: true, force: true });
    options.evidence?.(evidence);
  }
}
