import { redactDiagnostics } from "../../core/diagnostics.js";
import { spawn } from "node:child_process";
import { stopProcessGroup } from "../../backend/process-group.js";
import { captureProcessFingerprint } from "../../core/process-fingerprint.js";
import { accessSync, constants, lstatSync } from "node:fs";
import { delimiter, dirname, isAbsolute, resolve } from "node:path";
import { validateCwd } from "../../workspace-paths.js";
import { canonicalPath, within } from "../../core/paths.js";
import { isProtectedStatePath, protectedStatePaths } from "../../policy/state-paths.js";
import { isSensitivePath } from "../../policy/sensitive-paths.js";
import { optionalStat } from "../../core/safe-fs.js";
import { preflightSchema, type CronJob } from "./definition.js";

export interface CronPreflightOptions {
  config: NonNullable<CronJob["preflight"]>;
  expectedTarget?: string | null;
  jobId: string; cwd: string; allowedRoots: string[]; stateFile: string;
  source: "manual" | "scheduled"; time: string; signal?: AbortSignal;
}
export type CronPreflightResult = { outcome: "cancelled" | "silent" } | { outcome: "ok"; text: string } |
  { outcome: "continue"; context: string } | { outcome: "timeout" | "error"; errorKind: "preflight" | "timeout"; errorCode?: number; stderr?: string };

export function validatePreflightCommand(command: string, cwd: string, roots: string[], stateFile: string, commandPath = process.env.PATH ?? "") {
  const fail = (): never => { throw new Error("invalid_preflight_command"); };
  if (!command.trim() || /[\x00-\x1f\x7f]/.test(command)) fail();
  const local = resolve(cwd, command);
  const usePath = !command.includes("/");
  const path = usePath ? commandPath.split(delimiter).filter(p => isAbsolute(p))
    .map(p => resolve(p, command)).find(p => optionalStat(p)?.isFile() || optionalStat(p)?.isSymbolicLink()) ?? fail() : local;
  const real = canonicalPath(path), states = protectedStatePaths(stateFile);
  if (!usePath && (!roots.some(root => (within(path, resolve(root)) || within(path, canonicalPath(root))) && within(real, canonicalPath(root))) || lstatSync(path).isSymbolicLink())) fail();
  for (const p of [path, real]) for (let dir = p; dir !== dirname(dir); dir = dirname(dir))
    if (isSensitivePath(dir) || isProtectedStatePath(dir, states)) fail();
  const stat = lstatSync(real);
  if (!stat.isFile() || !usePath && stat.nlink !== 1) fail();
  accessSync(real, !usePath && /\.m?js$/.test(real) && !(stat.mode & 0o111) ? constants.R_OK : constants.X_OK);
  return real;
}

export async function runCronPreflight(o: CronPreflightOptions): Promise<CronPreflightResult> {
  const { signal } = o;
  if (signal?.aborted) return { outcome: "cancelled" };
  try {
    const config = preflightSchema.parse(o.config);
    const cwd = validateCwd(o.cwd, o.allowedRoots, o.stateFile);
    if (cwd !== resolve(o.cwd)) throw new Error("cwd_changed");
    const file = validatePreflightCommand(config.command, cwd, o.allowedRoots, o.stateFile);
    if (o.expectedTarget !== undefined && file !== o.expectedTarget) return { outcome: "error", errorKind: "preflight" };
    const node = /\.m?js$/.test(file) && !(lstatSync(file).mode & 0o111);
    const env: NodeJS.ProcessEnv = { WANDA_CRON_JOB_ID: o.jobId, WANDA_CRON_SOURCE: o.source, WANDA_CRON_TIME: o.time };
    for (const key of ["PATH", "HOME", "USER", "LANG", "LC_ALL", "TZ", "TMPDIR"]) env[key] = process.env[key];
    const child = spawn(node ? process.execPath : file, [...(node ? [file] : []), ...config.args ?? []],
      { cwd, env, shell: false, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    const expectedStartTime = captureProcessFingerprint(child.pid)?.startTime;
    return await new Promise<CronPreflightResult>(done => {
      let stderr: Buffer = Buffer.alloc(0), bytes = 0, cleanup: Promise<void> | undefined;
      const chunks: Buffer[] = [];
      const stop = () => cleanup ??= stopProcessGroup(child.pid, { expectedStartTime, graceMs: 500 }).catch(() => {});
      const finish = async (code: number | null, forced?: "cancelled" | "timeout" | "error") => {
        if (settled) return;
        settled = true; clearTimeout(timer); signal?.removeEventListener("abort", abort);
        await stop();
        child.stdout.destroy(); child.stderr.destroy(); child.unref();
        if (forced === "cancelled" || signal?.aborted) return done({ outcome: "cancelled" });
        if (forced || code !== 0 && code !== 2) {
          const tail = Buffer.from(redactDiagnostics(stderr.toString()).trim()).subarray(-4096).toString().replace(/^\uFFFD+/, "");
          return done({ outcome: forced ?? "error", errorKind: forced === "timeout" ? "timeout" : "preflight",
            ...(code != null ? { errorCode: code } : {}), ...(tail ? { stderr: tail } : {}) });
        }
        const text = Buffer.concat(chunks).toString().trim();
        if (code === 2 || !text || text === "[[NO_NOTIFY]]") return done({ outcome: "silent" });
        done(config.noAgent ? { outcome: "ok", text } : { outcome: "continue", context: text });
      };
      let settled = false;
      const abort = () => void finish(null, "cancelled"), error = () => void finish(null, "error");
      const timer = setTimeout(() => void finish(null, "timeout"), (config.timeoutSeconds ?? 30) * 1000);
      signal?.addEventListener("abort", abort, { once: true });
      child.stdout.on("data", (b: Buffer) => { if ((bytes += b.length) > 65536) error(); else chunks.push(b); });
      child.stderr.on("data", (b: Buffer) => { stderr = Buffer.concat([stderr, b]).subarray(-8192); });
      child.once("error", error).once("exit", stop).once("close", code => void finish(code));
      child.stderr.once("error", error); child.stdout.once("error", error);
      if (signal?.aborted) abort();
    });
  } catch { return { outcome: "error", errorKind: "preflight" }; }
}
