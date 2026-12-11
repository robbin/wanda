import { spawn } from "node:child_process";
import { stopProcessGroup } from "../../backend/process-group.js";
import { captureProcessFingerprint } from "../../ops/process-fingerprint.js";
import { accessSync, constants, lstatSync } from "node:fs";
import { dirname, extname, resolve } from "node:path";
import { canonicalPath, validateCwd, within } from "../../config.js";
import { isProtectedStatePath, protectedStatePaths } from "../file-safety.js";
import { isSensitivePath } from "../outbound-files.js";
import { parseCronKvPatch, type CronKvPatch } from "./kv.js";

export interface CronPreflightConfig {
  command: string;
  args?: string[];
  timeoutSeconds: number;
  noAgent: boolean;
}
export interface CronPreflightOptions {
  config: CronPreflightConfig;
  jobId: string;
  cwd: string;
  allowedRoots: string[];
  stateFile: string;
  source: "manual" | "scheduled";
  time: string;
  kv?: Record<string, unknown>;
  upstreamContexts?: Array<{ id: string; finishedAt?: string; text?: string; truncated?: boolean }>;
  signal?: AbortSignal;
}
export type CronPreflightResult =
  | { outcome: "silent"; kvPatch?: CronKvPatch }
  | { outcome: "ok"; text: string; kvPatch?: CronKvPatch }
  | { outcome: "continue"; context: string; kvPatch?: CronKvPatch }
  | { outcome: "timeout"; errorKind: "timeout"; errorCode: undefined }
  | { outcome: "cancelled" }
  | { outcome: "error"; errorKind: "preflight"; errorCode?: number };

const MAX_STDOUT_BYTES = 64 * 1024;
const MAX_UPSTREAM_BYTES = 24 * 1024;
const TERMINATE_GRACE_MS = 500;
const invalid = (): never => { throw new Error("invalid_preflight_command"); };
const preflightError = (code?: number): CronPreflightResult => ({
  outcome: "error", errorKind: "preflight", ...(code === undefined ? {} : { errorCode: code }),
});

/** Resolve a file, never a PATH lookup or shell expression. All failures are closed labels. */
export function validatePreflightCommand(command: string, jobCwd: string, allowedRoots: string[], stateFile: string): string {
  try {
    if (typeof command !== "string" || !command.trim() || command.length > 1024 || /[\x00-\x1f\x7f]/.test(command)) invalid();
    const path = resolve(jobCwd, command), canonical = canonicalPath(path);
    const roots = allowedRoots.map(canonicalPath), lexicalRoots = [...allowedRoots.map(p => resolve(p)), ...roots];
    if (!lexicalRoots.some(root => within(path, root)) || !roots.some(root => within(canonical, root))) invalid();
    const states = protectedStatePaths(stateFile);
    for (const name of [path, canonical]) for (let ancestor = name;; ancestor = dirname(ancestor)) {
      if (isSensitivePath(ancestor) || isProtectedStatePath(ancestor, states)) invalid();
      if (dirname(ancestor) === ancestor) break;
    }
    const before = lstatSync(path), after = lstatSync(canonical);
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 ||
      !after.isFile() || after.isSymbolicLink() || after.nlink !== 1 || before.dev !== after.dev || before.ino !== after.ino) invalid();
    // Only these two script formats may use our own Node executable without execute permission.
    if (!isNodeScript(canonical, after.mode)) accessSync(canonical, constants.X_OK);
    else accessSync(canonical, constants.R_OK);
    if (canonicalPath(path) !== canonical) invalid();
    return canonical;
  } catch { return invalid(); }
}
function isNodeScript(path: string, mode: number): boolean {
  return (extname(path) === ".js" || extname(path) === ".mjs") && (mode & 0o111) === 0;
}

function environment(options: CronPreflightOptions): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = Object.create(null);
  // Node otherwise copies this variable even when spawn receives an explicit environment.
  // An own undefined value suppresses that implicit inheritance without sending the variable.
  env.NODE_V8_COVERAGE = undefined;
  for (const key of ["PATH", "HOME", "USER", "LANG", "LC_ALL", "TZ", "TMPDIR"] as const) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  env.WANDA_CRON_JOB_ID = options.jobId;
  env.WANDA_CRON_SOURCE = options.source;
  env.WANDA_CRON_TIME = options.time;
  env.WANDA_CRON_KV = JSON.stringify(options.kv ?? {});
  if (options.upstreamContexts?.length) {
    env.WANDA_CRON_UPSTREAM = boundedUpstream(options.upstreamContexts);
  }
  return env;
}

/** Share the budget across texts, preserving metadata and Unicode code points (including emoji). */
function boundedUpstream(contexts: NonNullable<CronPreflightOptions["upstreamContexts"]>): string {
  const full = JSON.stringify(contexts);
  if (Buffer.byteLength(full) <= MAX_UPSTREAM_BYTES) return full;
  const render = (maxChars: number) => JSON.stringify(contexts.map(context => {
    if (context.text === undefined || context.text.length <= maxChars) return context;
    let end = maxChars;
    // Do not split a UTF-16 surrogate pair; JSON.stringify then accounts for actual escaped UTF-8 bytes.
    if (end > 0 && /[\uD800-\uDBFF]/.test(context.text[end - 1]!) && /[\uDC00-\uDFFF]/.test(context.text[end]!)) end--;
    return { ...context, text: context.text.slice(0, end), truncated: true };
  }));
  let low = 0, high = Math.max(...contexts.map(context => context.text?.length ?? 0)), best = render(0);
  // Metadata alone cannot be discarded: fail closed for inputs impossible to represent within the cap.
  if (Buffer.byteLength(best) > MAX_UPSTREAM_BYTES) invalid();
  while (low <= high) {
    const middle = Math.floor((low + high) / 2), candidate = render(middle);
    if (Buffer.byteLength(candidate) <= MAX_UPSTREAM_BYTES) { best = candidate; low = middle + 1; }
    else high = middle - 1;
  }
  return best;
}

function interpretOutput(output: string, noAgent: boolean): CronPreflightResult {
  const text = output.trim();
  if (!text || text === "[[NO_NOTIFY]]") return { outcome: "silent" };
  if (text.startsWith("{")) {
    try {
      const value: unknown = JSON.parse(text);
      if (value && typeof value === "object" && !Array.isArray(value)) {
        const obj = value as Record<string, unknown>;
        const keys = Object.keys(obj);
        const kvPatch = Object.hasOwn(obj, "kvPatch") ? parseCronKvPatch(obj.kvPatch) : undefined;
        if (keys.every(key => ["skip", "notify", "context", "kvPatch"].includes(key)) &&
          (!Object.hasOwn(obj, "skip") || typeof obj.skip === "boolean") &&
          (!Object.hasOwn(obj, "notify") || typeof obj.notify === "string") &&
          (!Object.hasOwn(obj, "context") || typeof obj.context === "string") &&
          (!Object.hasOwn(obj, "kvPatch") || kvPatch !== undefined)) {
          const patch = kvPatch === undefined ? {} : { kvPatch };
          if (obj.skip === true) return { outcome: "silent", ...patch };
          if (!noAgent) return { outcome: "continue", context: (obj.context as string | undefined) ?? "", ...patch };
          const notification = (obj.notify as string | undefined)?.trim() || (obj.context as string | undefined)?.trim();
          return notification ? { outcome: "ok", text: notification, ...patch } : { outcome: "silent", ...patch };
        }
      }
    } catch { /* Non-protocol JSON is ordinary text, never a partial patch. */ }
  }
  return noAgent ? { outcome: "ok", text } : { outcome: "continue", context: text };
}

/** No persistence and no raw diagnostics: callers own state and closed-set lifecycle logging. */
export async function runCronPreflight(options: CronPreflightOptions): Promise<CronPreflightResult> {
  if (options.signal?.aborted) return { outcome: "cancelled" };
  try {
    const timeout = options.config.timeoutSeconds ?? 30;
    if (!Number.isInteger(timeout) || timeout < 1 || timeout > 120 || typeof options.config.noAgent !== "boolean" ||
      (options.config.args !== undefined && (!Array.isArray(options.config.args) || options.config.args.length > 32 ||
        !options.config.args.every(arg => typeof arg === "string" && arg.length <= 1024 && !arg.includes("\0"))))) return preflightError();
    // Schedules approve a canonical cwd. A queued run must not follow a replacement
    // symlink into a different workspace, a sensitive directory or the private state tree.
    const cwd = validateCwd(options.cwd, options.allowedRoots, options.stateFile);
    if (cwd !== resolve(options.cwd)) invalid();
    const env = environment(options);
    const command = validatePreflightCommand(options.config.command, cwd, options.allowedRoots, options.stateFile);
    const nodeScript = isNodeScript(command, lstatSync(command).mode);
    const args = [...(nodeScript ? [command] : []), ...(options.config.args ?? [])];
    if (options.signal?.aborted) return { outcome: "cancelled" };
    if (validateCwd(cwd, options.allowedRoots, options.stateFile) !== cwd) invalid();
    const child = spawn(nodeScript ? process.execPath : command, args, {
      cwd, env, shell: false, detached: process.platform !== "win32",
      // stderr is discarded by the OS, not buffered or emitted into application logs.
      stdio: ["ignore", "pipe", "ignore"],
    });
    const expectedStartTime = captureProcessFingerprint(child.pid)?.startTime;
    return await new Promise<CronPreflightResult>(done => {
      const chunks: Buffer[] = [];
      let bytes = 0, exited = false, closed = false, cleaning = false, cleaned = false, settled = false;
      let drainTimer: ReturnType<typeof setTimeout> | undefined;
      let code: number | null = null, forced: CronPreflightResult | undefined;
      const deadline = setTimeout(() => stop({ outcome: "timeout", errorKind: "timeout", errorCode: undefined }), timeout * 1000);
      const finish = () => {
        if (settled || !cleaned || (!closed && !forced)) return;
        settled = true;
        clearTimeout(deadline); clearTimeout(drainTimer);
        options.signal?.removeEventListener("abort", abort);
        done(forced ?? (code === 2 ? { outcome: "silent" } : code === 0
          ? interpretOutput(Buffer.concat(chunks, bytes).toString("utf8"), options.config.noAgent)
          : preflightError(code ?? undefined)));
      };
      const cleanup = () => {
        if (cleaning) return;
        cleaning = true;
        clearTimeout(deadline);
        // Also clean up on successful exit, even if only orphan workers remain.
        // Use the same identity guard for TERM, KILL and permission retries.
        void stopProcessGroup(child.pid, {
          graceMs: TERMINATE_GRACE_MS, expectedStartTime,
          ...(process.platform === "win32" ? { kill: (_pid: number, signal: NodeJS.Signals | 0) => {
            if (exited || !child.pid) throw Object.assign(new Error(), { code: "ESRCH" });
            if (signal === 0) process.kill(child.pid, 0);
            else child.kill(signal);
          } } : {}),
        }).catch(() => { forced ??= preflightError(); }).finally(() => {
          cleaned = true;
          // A refused identity check must not leave a cancelled job waiting forever
          // for a process we deliberately will not signal. Release our pipes/handle.
          if (!exited) child.unref();
          if (forced) child.stdout!.destroy();
          else if (!closed) {
            // exit can precede the last stdout data. Drain normal output first, but
            // bound the wait if an unsignalled orphan keeps the inherited pipe open.
            drainTimer = setTimeout(() => { child.stdout!.destroy(); closed = true; finish(); }, TERMINATE_GRACE_MS);
          }
          finish();
        });
      };
      const stop = (result: CronPreflightResult) => {
        if (settled) return;
        forced ??= result;
        cleanup();
      };
      const abort = () => stop({ outcome: "cancelled" });
      options.signal?.addEventListener("abort", abort, { once: true });
      child.stdout!.on("data", (chunk: Buffer) => {
        if (forced) return;
        if (bytes + chunk.length > MAX_STDOUT_BYTES) { stop(preflightError()); return; }
        bytes += chunk.length; chunks.push(chunk);
      });
      child.stdout!.on("error", () => stop(preflightError()));
      child.on("error", () => { exited = true; stop(preflightError()); });
      child.on("exit", exitCode => { exited = true; code = exitCode; cleanup(); finish(); });
      child.on("close", () => { closed = true; finish(); });
      // Covers cancellation between the last pre-spawn check and listener registration.
      if (options.signal?.aborted) abort();
    });
  } catch { return preflightError(); }
}
