import * as fs from "node:fs";
import { execFileSync } from "node:child_process";
import { request as httpsRequest } from "node:https";
import * as net from "node:net";
import { homedir } from "node:os";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv, parseArgs as parseOptions } from "node:util";
import {
  SKILL_DEP_NAME_PATTERN, type BuiltinSkillManagerStatus,
  type SkillDependencyInventory, type SkillOptions,
} from "../../bridge/skills/skills.js";
import { isExecutableFile } from "../../core/paths.js";
import { KNOWLEDGE_RG_PATHS } from "../../bridge/knowledge/fs.js";
import { redactDiagnostics } from "../../core/diagnostics.js";
import { DEFAULT_AUTO_SELECT_FAMILY_ATTEMPT_TIMEOUT_MS, ensureNetworkAutoSelectFamilyTimeout } from "../../core/network.js";
import { type ProfileLayout } from "../../profiles.js";

const commands = ["doctor", "install", "uninstall", "start", "stop", "restart", "status", "logs"] as const;
type Command = typeof commands[number];
export interface Options {
  command: Command; label?: string; node?: string; envFile?: string; logFile?: string;
  lines: number; dryRun: boolean; quietIfClean?: boolean;
}
export class OpsError extends Error {}
export function fail(message: string): never { throw new OpsError(message); }
export function clean(value: string): string {
  if (/[\x00-\x1f\x7f-\x9f\u2028\u2029]/u.test(value)) fail("Paths and arguments must not contain control characters.");
  return value;
}
export function validateLabel(label: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(label)) fail("Invalid --label: use 1–128 letters, digits, dots, underscores or hyphens; start with a letter or digit.");
  return label;
}
export function parseArgs(args: string[]): Options {
  const command = args[0] as Command;
  if (!commands.includes(command)) fail("Expected command: doctor, install, uninstall, start, stop, restart, status or logs.");
  const string = { type: "string" } as const, flag = { type: "boolean" } as const;
  const result = (() => {
    try {
      return parseOptions({ args: args.slice(args[1] === "--" ? 2 : 1), tokens: true, options: {
        label: string, node: string, "env-file": string, "log-file": string, lines: string, "dry-run": flag, "quiet-if-clean": flag,
      } });
    } catch { return fail("Unknown option. Check required values."); }
  })();
  const { values: v, tokens } = result;
  if (tokens.some(t => t.kind !== "option")) fail("Unknown option.");
  if (tokens.length !== Object.keys(v).length) fail("Duplicate option.");
  for (const value of Object.values(v)) if (typeof value === "string") clean(value);
  if (v["quiet-if-clean"] && command !== "doctor") fail("--quiet-if-clean is only supported for doctor.");
  if (v.node !== undefined && !isAbsolute(v.node)) fail("--node must be an absolute path.");
  if (v["env-file"] === "" || v["log-file"] === "") fail("File paths must not be empty.");
  const lines = v.lines ?? "50";
  if (!/^\d+$/.test(lines) || +lines < 1 || +lines > 1000) fail("--lines must be an integer from 1 to 1000.");
  return { command, lines: +lines, dryRun: !!v["dry-run"], quietIfClean: v["quiet-if-clean"],
    label: v.label === undefined ? undefined : validateLabel(v.label), node: v.node, envFile: v["env-file"], logFile: v["log-file"] };
}
export function isTransient(path: string): boolean {
  return /(?:^|\/)(?:fnm_multishells|\.cache|tmp)(?:\/|$)|\/var\/folders(?:\/|$)/.test(path);
}
export interface CommandResult { code: number; stdout: string; stderr?: string }
export type Runner = (binary: string, args: string[], env: NodeJS.ProcessEnv) => CommandResult;
export type TelegramProbeOutcome = "reachable" | "http_error" | "unreachable";
export interface Dependencies {
  platform: string; home: string; repoRoot: string; cwd: string; execPath: string; uid: number;
  env: NodeJS.ProcessEnv;
  profile?: ProfileLayout;
  fs: Pick<typeof fs, "accessSync" | "readSync" | "readdirSync" | "existsSync" | "readFileSync" | "statSync" | "realpathSync" | "mkdirSync" | "writeFileSync" | "chmodSync" | "rmSync" | "lstatSync" | "openSync" | "closeSync" | "fstatSync" | "fsyncSync" | "fchmodSync" | "renameSync" | "unlinkSync">;
  run: Runner;
  sleep?: (ms: number) => Promise<void>;
  checkSkillManager?: (options: { defaultCwd: string; allowedRoots: string[]; stateFile: string }) => BuiltinSkillManagerStatus;
  collectSkillDependencies?: (options: SkillOptions) => SkillDependencyInventory;
  commandPaths?: readonly string[];
  rgStandardPaths?: readonly string[];
  checkTelegramReachable?: () => Promise<TelegramProbeOutcome>;
}
/** Static, zero-execution lookup of a validated CLI command name across absolute search directories. */
export function findExecutableCommand(
  name: string,
  searchDirs: readonly string[],
  io: Pick<typeof fs, "statSync"> & Partial<Pick<typeof fs, "accessSync">> = fs,
): string | undefined {
  if (!SKILL_DEP_NAME_PATTERN.test(name)) return undefined;
  const seen = new Set<string>();
  for (const dir of searchDirs) {
    const trimmed = dir.trim();
    if (!trimmed || !isAbsolute(trimmed) || seen.has(trimmed)) continue;
    seen.add(trimmed);
    const candidate = resolve(trimmed, name);
    if (isExecutableFile(candidate, io)) return candidate;
  }
  return undefined;
}
export function servicePathDirectories(deps: Dependencies, persistentNodePath?: string): string[] {
  return [
    ...(persistentNodePath ? [dirname(persistentNodePath)] : []),
    resolve(deps.home, ".local/bin"),
    ...KNOWLEDGE_RG_PATHS.map(p => dirname(p)),
    "/bin",
    ...(deps.env.PATH ?? "").split(":"),
  ].filter(p => isAbsolute(p) && !isTransient(p)).map(p => {
    try { return String(deps.fs.realpathSync(p)); } catch { return p; }
  });
}
export function commandSearchDirs(deps: Dependencies, persistentNodePath?: string): string[] {
  if (deps.commandPaths) return [...deps.commandPaths];
  return servicePathDirectories(deps, persistentNodePath);
}
export function transientCallerDirs(deps: Dependencies): string[] {
  if (deps.commandPaths) return [];
  return (deps.env.PATH ?? "").split(":").filter(p => isAbsolute(p) && isTransient(p));
}
export function probeTelegramApi(timeoutMs = 5000, requestFn: typeof httpsRequest = httpsRequest): Promise<TelegramProbeOutcome> {
  ensureNetworkAutoSelectFamilyTimeout();
  return new Promise<TelegramProbeOutcome>(resolve => {
    let settled = false;
    let req: ReturnType<typeof httpsRequest> | undefined;
    const done = (outcome: TelegramProbeOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { req?.destroy(); } catch { /* Ignore socket teardown errors. */ }
      resolve(outcome);
    };
    const timer = setTimeout(() => done("unreachable"), timeoutMs);
    timer.unref();
    try {
      const options = {
        method: "HEAD", agent: false as const, timeout: timeoutMs,
        autoSelectFamilyAttemptTimeout: Math.max(net.getDefaultAutoSelectFamilyAttemptTimeout(), DEFAULT_AUTO_SELECT_FAMILY_ATTEMPT_TIMEOUT_MS),
      };
      req = requestFn("https://api.telegram.org/", options, res => {
        res.resume();
        const status = res.statusCode ?? 0;
        done(status >= 200 && status < 400 ? "reachable" : "http_error");
      });
      req.once("timeout", () => done("unreachable"));
      // Keep listening for errors so any late/secondary socket error after teardown stays handled.
      req.on("error", () => done("unreachable"));
      req.end();
    } catch {
      done("unreachable");
    }
  });
}
export const execute: Runner = (binary, args, env) => {
  try {
    return { code: 0, stdout: execFileSync(binary, args, {
      env, encoding: "utf8", timeout: 10000, maxBuffer: 1024 * 1024, stdio: ["ignore", "pipe", "pipe"],
    }) };
  } catch (error) {
    const result = error as { status?: number; stdout?: string; stderr?: string; message?: string };
    return { code: result.status || 1, stdout: result.stdout ?? "",
      stderr: redactDiagnostics(result.stderr?.trim() || result.message || "Command failed") };
  }
};
export function createDependencies(overrides: Partial<Dependencies> = {}): Dependencies {
  return {
    platform: process.platform, home: homedir(), repoRoot: fileURLToPath(new URL("../../../", import.meta.url)),
    cwd: process.cwd(), execPath: process.execPath, uid: process.getuid?.() ?? 0,
    env: process.env, fs, run: execute, ...overrides,
  };
}
export function childEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  // Allowlist instead of copying process.env: no dotenv values or NODE_OPTIONS reach probes.
  const result: NodeJS.ProcessEnv = {};
  for (const key of ["HOME", "PATH", "USER", "LOGNAME", "LANG", "LC_ALL", "TMPDIR", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"])
    if (env[key] !== undefined) result[key] = env[key];
  return result;
}
export interface NodeResolution { path: string; persistent: boolean; version: string; supported: boolean }
export function resolvePersistentNode(explicit: string | undefined, deps: Dependencies): NodeResolution {
  const requested = explicit ?? deps.execPath;
  if (!isAbsolute(clean(requested))) fail("Node must have an absolute path.");
  let path = requested, located = false;
  try { path = String(deps.fs.realpathSync(requested)); located = true; }
  catch { /* A vanished transient shell link may still have a persistent fnm alias. */ }
  if (isTransient(path)) {
    const roots = [deps.env.FNM_DIR, resolve(deps.home, "Library/Application Support/fnm"), resolve(deps.home, ".local/share/fnm")];
    for (const root of roots) {
      if (!root || !isAbsolute(root)) continue;
      try {
        const candidate = String(deps.fs.realpathSync(resolve(root, "aliases/default/bin/node")));
        if (!isTransient(candidate)) { path = candidate; located = true; break; }
      } catch { /* Missing aliases are normal on non-fnm installations. */ }
    }
  }
  if (!located) return { path, persistent: false, version: "", supported: false };
  clean(path);
  const result = deps.run(path, ["--version"], childEnvironment(deps.env));
  const match = /^v(\d+)\.(\d+)\.(\d+)\s*$/.exec(result.stdout);
  return { path, persistent: !isTransient(path), version: match ? match[0].trim() : "",
    supported: result.code === 0 && !!match && Number(match[1]) >= 24 };
}
export function parseDotEnv(text: string): NodeJS.ProcessEnv {
  // Node's own offline dotenv grammar also supports export, quotes and inline comments.
  return parseEnv(text);
}

export function statusSummary(platform: string, result: CommandResult): string {
  if (result.code && result.stderr) return redactDiagnostics(result.stderr);
  if (platform === "darwin") {
    const number = (key: string) => new RegExp(`"?${key}"?\\s*=\\s*(-?\\d+)\\s*;?(?:\\s|$)`).exec(result.stdout)?.[1] ?? "unknown";
    return `PID=${number("PID")} LastExitStatus=${number("LastExitStatus")}`;
  }
  const active = /\bActive:\s+(active|inactive|failed|activating|deactivating|reloading)\b/.exec(result.stdout)?.[1];
  return `State=${active ?? "unknown"}`;
}
