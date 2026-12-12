import * as fs from "node:fs";
import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { request as httpsRequest } from "node:https";
import { homedir } from "node:os";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseEnv } from "node:util";
import { canonicalPath, loadBrainConfig, loadConfig, type Config } from "../config.js";
import { LOG_EVENT_SET } from "../logger.js";
import {
  checkBuiltinSkillManager, collectSkillDependencies, inspectSharedSkillsRoot, MAX_SKILL_DEPS, SKILL_DEP_NAME_PATTERN,
  type BuiltinSkillManagerStatus, type SkillDependencyInventory, type SkillOptions,
} from "../bridge/skills/skills.js";
import { loadSharedUserProfile } from "../bridge/shared-context.js";
import { KNOWLEDGE_RG_PATHS, validateInboxPrefixChain } from "../bridge/knowledge/fs.js";
import { backendCli } from "../backend/registry.js";
import { capabilitiesFor, DEFAULT_BACKEND, isAgentBackendKind } from "../backend/types.js";
import { validateGeminiApiProfile } from "../backend/agy/gemini-profile.js";
import { guardProfileDirectory, inspectServiceEnvBinding, readProfileEnv, requireProfile, type ProfileLayout } from "../profiles.js";

import { RestartGuard, RESTART_TRIPPED_MESSAGE } from "./restart-guard.js";
import { extractSafeSemver, isSemverStrictlyLess, isValidVersionString, MIN_PASEO_VERSION, parseSemverAtLeast, readWandaVersionInfo } from "../version.js";

const commands = ["doctor", "install", "uninstall", "start", "stop", "restart", "status", "logs"] as const;
type Command = typeof commands[number];
export interface Options {
  command: Command; label?: string; node?: string; envFile?: string; logFile?: string;
  lines: number; dryRun: boolean; quietIfClean?: boolean;
}
class OpsError extends Error {}
function fail(message: string): never { throw new OpsError(message); }
function clean(value: string): string {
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
  const options: Options = { command, lines: 50, dryRun: false };
  const seen = new Set<string>();
  for (let i = args[1] === "--" ? 2 : 1; i < args.length; i++) {
    const flag = args[i]!;
    if (seen.has(flag)) fail("Duplicate option.");
    seen.add(flag);
    if (flag === "--quiet-if-clean") {
      if (command !== "doctor") fail("--quiet-if-clean is only supported for doctor.");
      options.quietIfClean = true; continue;
    }
    if (flag === "--dry-run") { options.dryRun = true; continue; }
    if (!["--label", "--node", "--env-file", "--log-file", "--lines"].includes(flag)) fail("Unknown option.");
    const value = args[++i];
    if (value === undefined || value.startsWith("--")) fail("Missing option value.");
    clean(value);
    switch (flag) {
      case "--label": options.label = validateLabel(value); break;
      case "--node":
        if (!isAbsolute(value)) fail("--node must be an absolute path.");
        options.node = value; break;
      case "--env-file": case "--log-file":
        if (!value) fail("File paths must not be empty.");
        if (flag === "--env-file") options.envFile = value; else options.logFile = value;
        break;
      case "--lines":
        if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 1000) fail("--lines must be an integer from 1 to 1000.");
        options.lines = Number(value); break;
    }
  }
  return options;
}
export function isTransient(path: string): boolean {
  return /(?:^|\/)(?:fnm_multishells|\.cache|tmp)(?:\/|$)|\/var\/folders(?:\/|$)/.test(path);
}
export interface CommandResult { code: number; stdout: string }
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
function isExecutableFile(path: string, io: Pick<typeof fs, "statSync"> & Partial<Pick<typeof fs, "accessSync">>): boolean {
  if (!isAbsolute(path)) return false;
  try {
    const stat = io.statSync(path);
    if (!stat.isFile()) return false;
    if (io.accessSync) { io.accessSync(path, fs.constants.X_OK); return true; }
    return (stat.mode & 0o111) !== 0;
  } catch { return false; }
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
function servicePathDirectories(deps: Dependencies, persistentNodePath?: string): string[] {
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
function commandSearchDirs(deps: Dependencies, persistentNodePath?: string): string[] {
  if (deps.commandPaths) return [...deps.commandPaths];
  return servicePathDirectories(deps, persistentNodePath);
}
function transientCallerDirs(deps: Dependencies): string[] {
  if (deps.commandPaths) return [];
  return (deps.env.PATH ?? "").split(":").filter(p => isAbsolute(p) && isTransient(p));
}
function cliInstallHint(bin: string, mac: boolean): string {
  switch (bin) {
    case "rg": return mac ? " (install: brew install ripgrep)" : " (install: apt install ripgrep)";
    case "uv": return mac ? " (install: brew install uv)" : " (install: https://docs.astral.sh/uv/)";
    case "ffmpeg": return mac ? " (install: brew install ffmpeg)" : " (install: apt install ffmpeg)";
    case "gh": return mac ? " (install: brew install gh)" : " (install: apt install gh)";
    case "jq": return mac ? " (install: brew install jq)" : " (install: apt install jq)";
    default: return "";
  }
}
// Create/check one component at a time; never traverse a symlink parent, even during mkdir.
function serviceDirectories(io: Dependencies["fs"], directory: string) {
  const paths: string[] = [];
  for (let p = resolve(directory);; p = dirname(p)) { paths.unshift(p); if (dirname(p) === p) break; }
  const dirs: Array<{ path: string; stat: fs.Stats }> = [];
  const verify = () => {
    for (const d of dirs) {
      const now = io.lstatSync(d.path);
      if (!now.isDirectory() || now.isSymbolicLink() || now.dev !== d.stat.dev || now.ino !== d.stat.ino)
        fail("Service configuration directory changed.");
    }
  };
  for (const path of paths) {
    verify();
    try { io.mkdirSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    const stat = io.lstatSync(path);
    if (!stat.isDirectory() || stat.isSymbolicLink()) fail("Refusing a symlink service directory.");
    dirs.push({ path, stat });
  }
  verify();
  return { dirs, verify };
}
function atomicServiceWrite(io: Dependencies["fs"], target: string, content: string): void {
  const { dirs, verify } = serviceDirectories(io, dirname(target));
  const checkTarget = () => {
    verify();
    try {
      const s = io.lstatSync(target);
      if (!s.isFile() || s.isSymbolicLink() || s.nlink !== 1) fail("Refusing an unsafe service configuration.");
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  };
  const temp = target + ".tmp." + randomBytes(8).toString("hex");
  let fd: number | undefined, dir: number | undefined, created = false;
  try {
    checkTarget();
    dir = io.openSync(dirname(target), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const parent = io.fstatSync(dir), expected = dirs.at(-1)!.stat;
    if (parent.dev !== expected.dev || parent.ino !== expected.ino) fail("Service configuration directory changed.");
    fd = io.openSync(temp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o644);
    created = true;
    const checkTemp = () => {
      verify();
      const a = io.fstatSync(fd!), b = io.lstatSync(temp);
      if (!a.isFile() || !b.isFile() || b.isSymbolicLink() || a.nlink !== 1 || b.nlink !== 1 || a.dev !== b.dev || a.ino !== b.ino)
        fail("Service temporary configuration changed.");
    };
    checkTemp(); io.fchmodSync(fd, 0o644); io.writeFileSync(fd, content); io.fsyncSync(fd);
    checkTemp(); checkTarget();
    // rename replaces a raced-in symlink/hardlink entry, never truncates its referent.
    io.renameSync(temp, target); created = false; io.fsyncSync(dir);
  } finally {
    for (const descriptor of [fd, dir]) if (descriptor !== undefined) { try { io.closeSync(descriptor); } catch { /* Suppress native paths. */ } }
    if (created) { try { verify(); io.unlinkSync(temp); } catch { /* Never clean through changed parents. */ } }
  }
}
export function probeTelegramApi(timeoutMs = 5000, requestFn: typeof httpsRequest = httpsRequest): Promise<TelegramProbeOutcome> {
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
      req = requestFn("https://api.telegram.org/", { method: "HEAD", agent: false, timeout: timeoutMs }, res => {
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
const execute: Runner = (binary, args, env) => {
  try {
    return { code: 0, stdout: execFileSync(binary, args, {
      env, encoding: "utf8", timeout: 10000, maxBuffer: 1024 * 1024, stdio: ["ignore", "pipe", "pipe"],
    }) };
  } catch (error) {
    // Never propagate Error.message, stderr or command text: they may contain credentials.
    const result = error as { status?: number; stdout?: unknown };
    return { code: result.status || 1, stdout: typeof result.stdout === "string" ? result.stdout : "" };
  }
};
export function createDependencies(overrides: Partial<Dependencies> = {}): Dependencies {
  return {
    platform: process.platform, home: homedir(), repoRoot: fileURLToPath(new URL("../../", import.meta.url)),
    cwd: process.cwd(), execPath: process.execPath, uid: process.getuid?.() ?? 0,
    env: process.env, fs, run: execute, ...overrides,
  };
}
const sensitiveKey = /token|secret|password|passwd|api[_-]?key|authorization|credential|private[_-]?key|telegram_allowed_user_ids/i;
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
export interface RenderOptions {
  label: string; nodePath: string; envFile: string; distEntry: string; repoRoot: string;
  logFile: string; path: string[]; description?: string;
}
export function persistentPath(paths: string[]): string {
  return [...new Set(paths.filter(p => isAbsolute(p) && !isTransient(p)).map(clean))].join(":");
}
function validateRender(o: RenderOptions): void {
  validateLabel(o.label);
  for (const path of [o.nodePath, o.envFile, o.distEntry, o.repoRoot, o.logFile]) {
    if (!isAbsolute(clean(path))) fail("Service paths must be absolute.");
  }
  for (const path of o.path) clean(path);
}
function xml(value: string): string {
  return clean(value).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[c]!);
}
export function renderLaunchdPlist(o: RenderOptions): string {
  validateRender(o);
  const entry = (key: string, value: string) => `  <key>${key}</key><string>${xml(value)}</string>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
${entry("Label", o.label)}
  <key>ProgramArguments</key>
  <array>
${[o.nodePath, "--env-file=" + o.envFile, o.distEntry].map(s => `    <string>${xml(s)}</string>`).join("\n")}
  </array>
${entry("WorkingDirectory", o.repoRoot)}
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>${xml(persistentPath(o.path))}</string></dict>
${entry("StandardOutPath", o.logFile)}
${entry("StandardErrorPath", o.logFile)}
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>ExitTimeOut</key><integer>15</integer>
</dict>
</plist>
`;
}
function systemdQuote(value: string, exec = false): string {
  // % specifiers apply to all these directives; $ expansion applies only to ExecStart.
  let escaped = clean(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%");
  if (exec) escaped = escaped.replace(/\$/g, "$$$$");
  return '"' + escaped + '"';
}
export function renderSystemdUnit(o: RenderOptions): string {
  validateRender(o);
  return `[Unit]
Description=${clean(o.description ?? "Wanda").replace(/%/g, "%%")}
After=network-online.target
Wants=network-online.target
StartLimitIntervalSec=300
StartLimitBurst=3

[Service]
Type=simple
WorkingDirectory=${systemdQuote(o.repoRoot)}
ExecStart=${[o.nodePath, "--env-file=" + o.envFile, o.distEntry].map(s => systemdQuote(s, true)).join(" ")}
Environment=${systemdQuote("PATH=" + persistentPath(o.path))}
Restart=on-failure
RestartSec=10
TimeoutStopSec=15
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=default.target
`;
}
export function parseDotEnv(text: string): NodeJS.ProcessEnv {
  // Node's own offline dotenv grammar also supports export, quotes and inline comments.
  return parseEnv(text);
}

export function safeLogs(raw: string, lines: number): string {
  return raw.trimEnd().split("\n").slice(-lines).map(line => {
    try {
      // Journal's short format prefixes the JSON; never return that prefix or unknown fields.
      const record = JSON.parse(line.slice(line.indexOf("{"))) as Record<string, unknown>;
      if (typeof record.event !== "string" || !LOG_EVENT_SET.has(record.event)) return "[log entry suppressed]";
      const safe: Record<string, unknown> = { event: record.event };
      if (typeof record.time === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(record.time)) safe.time = record.time;
      for (const key of ["pid", "count", "attempt"])
        if (Number.isSafeInteger(record[key]) && Number(record[key]) >= 0) safe[key] = record[key];
      if (record.event === "started" && isValidVersionString(record.version)) safe.version = record.version.trim();
      return JSON.stringify(safe);
    } catch { return "[log entry suppressed]"; }
  }).join("\n");
}
function statusSummary(platform: string, result: CommandResult): string {
  if (platform === "darwin") {
    const number = (key: string) => new RegExp(`"?${key}"?\\s*=\\s*(-?\\d+)\\s*;?(?:\\s|$)`).exec(result.stdout)?.[1] ?? "unknown";
    return `PID=${number("PID")} LastExitStatus=${number("LastExitStatus")}`;
  }
  const active = /\bActive:\s+(active|inactive|failed|activating|deactivating|reloading)\b/.exec(result.stdout)?.[1];
  return `State=${active ?? "unknown"}`;
}
function launchdHasRunningPid(stdout: string): boolean {
  const match = /"?PID"?\s*=\s*(\d+)\s*;?(?:\s|$)/.exec(stdout);
  return !!match && Number(match[1]) > 0;
}
export interface ServiceResult { exitCode: number; output: string; hasWarnings?: boolean }
export async function runService(args: string[], deps = createDependencies()): Promise<ServiceResult> {
  const output: string[] = [];
  const secrets = new Set<string>();
  const remember = (env: NodeJS.ProcessEnv) => {
    for (const [key, value] of Object.entries(env)) {
      if (value && sensitiveKey.test(key)) {
        secrets.add(value);
        if (key === "TELEGRAM_ALLOWED_USER_IDS") for (const id of value.split(",")) if (id.trim()) secrets.add(id.trim());
      }
    }
  };
  remember(deps.env);
  let exitCode = 0, quietIfClean = false;
  try {
    const o = parseArgs(args);
    quietIfClean = o.quietIfClean === true;
    if (!["darwin", "linux"].includes(deps.platform)) fail("Unsupported platform: only macOS (launchd) and Linux (systemd --user) are supported.");
    const mac = deps.platform === "darwin";
    if (deps.profile && (o.label || o.envFile)) fail("Profile routing cannot be combined with --label or --env-file.");
    const label = validateLabel(deps.profile?.label ?? o.label ?? (mac ? "com.wanda.service" : "wanda"));
    const unit = label.endsWith(".service") ? label : label + ".service";
    const expand = (p: string) => resolve(deps.cwd, p === "~" ? deps.home : p.startsWith("~/") ? resolve(deps.home, p.slice(2)) : p);
    const wandaHome = deps.env.WANDA_HOME?.trim() ? expand(deps.env.WANDA_HOME.trim()) : resolve(deps.home, ".wanda");
    const repoEnv = resolve(deps.repoRoot, ".env"), homeEnv = resolve(wandaHome, ".env");
    const isFile = (path: string) => { try { return deps.fs.statSync(path).isFile(); } catch { return false; } };
    const defaultEnvFile = canonicalPath(deps.repoRoot) === canonicalPath(resolve(wandaHome, "app"))
      ? homeEnv : (isFile(repoEnv) ? repoEnv : isFile(homeEnv) ? homeEnv : repoEnv);
    const envFile = expand(deps.profile?.envFile ?? o.envFile ?? deps.env.WANDA_ENV_FILE?.trim() ?? defaultEnvFile);
    const logFile = expand(o.logFile ?? deps.profile?.logFile ?? resolve(deps.home, "Library/Logs", label + ".log"));
    const target = mac ? resolve(deps.home, "Library/LaunchAgents", label + ".plist")
      : resolve(deps.home, ".config/systemd/user", unit);
    const domain = `gui/${deps.uid}`, service = domain + "/" + label;
    if (deps.profile && deps.profile.name !== "default") requireProfile(deps.profile, deps.fs);
    let parsed: NodeJS.ProcessEnv | undefined;
    try {
      parsed = deps.profile ? readProfileEnv(deps.profile, { fs: deps.fs }) : parseDotEnv(deps.fs.readFileSync(envFile, "utf8"));
      remember(parsed);
    } catch (error) {
      if (deps.profile && (error as NodeJS.ErrnoException).code !== "ENOENT") fail("Unsafe or unreadable profile .env (details suppressed).");
      // Missing config is reported by doctor/install; stopping/removing a service remains possible.
    }
    const noSecrets = (values: string[]) => {
      if (values.some(value => [...secrets].some(secret => value.includes(secret)))) fail("A path or argument overlaps sensitive configuration; refusing to display or persist it.");
    };
    for (const value of [envFile, logFile, target, deps.repoRoot]) clean(value);
    noSecrets([label, envFile, logFile, target, deps.repoRoot, o.node ?? deps.execPath]);
    const childEnv = childEnvironment(deps.env);
    const call = (binary: string, argv: string[]) => deps.run(binary, argv, childEnv);
    const plan = (binary: string, argv: string[], ignoreFailure = false) => {
      noSecrets([binary, ...argv]);
      if (o.dryRun) { output.push(`Run: ${JSON.stringify([binary, ...argv])}`); return; }
      const result = call(binary, argv);
      if (result.code !== 0 && !ignoreFailure) fail("Service command failed; check the user service manager/session (raw output suppressed).");
    };
    const stopLaunchd = () => {
      if (o.dryRun) { plan("launchctl", ["bootout", service]); return; }
      if (call("launchctl", ["bootout", service]).code === 0) return;
      const probe = call("launchctl", ["list", label]);
      // A failed per-label query alone is ambiguous. Require a successful full
      // listing without the label, not just a missing PID or a particular exit code.
      if (probe.code !== 0 && !launchdHasRunningPid(probe.stdout)) {
        const listing = call("launchctl", ["list"]);
        const rows = listing.stdout.trim().split(/\r?\n/);
        const entries = rows.slice(1).map(row => /^(?:-|\d+)\s+-?\d+\s+(\S.*)$/.exec(row.trim()));
        if (listing.code === 0 && /^PID\s+Status\s+Label$/.test(rows[0] ?? "") &&
          entries.every(match => match !== null) && !entries.some(match => match?.[1] === label)) return;
      }
      fail("Service still loaded or stop status unknown; configuration retained.");
    };
    const statusCommand: [string, string[]] = mac ? ["launchctl", ["list", label]]
      : ["systemctl", ["--user", "status", unit, "--no-pager"]];
    const configEnv = (): NodeJS.ProcessEnv => {
      if (!parsed) fail(".env is missing or unreadable.");
      // The daemon runs in repoRoot, regardless of the invoking terminal's cwd.
      const env = { ...parsed };
      const configPath = (p: string) => p === "~" || p.startsWith("~/") ? p : resolve(deps.repoRoot, p);
      for (const key of ["DEFAULT_CWD", "STATE_FILE"]) if (env[key]) env[key] = configPath(env[key]);
      if (env.KNOWLEDGE_ROOT?.trim()) env.KNOWLEDGE_ROOT = configPath(env.KNOWLEDGE_ROOT.trim());
      if (env.ALLOWED_CWD_ROOTS?.trim()) env.ALLOWED_CWD_ROOTS = env.ALLOWED_CWD_ROOTS.split(",").map(p => configPath(p.trim())).join(",");
      return env;
    };
    const config = (): Config => {
      if (!parsed) fail(".env is missing or unreadable.");
      try { return loadConfig(configEnv(), deps.home, { readOnly: true }); }
      catch { return fail("Configuration or STATE_FILE / DEFAULT_CWD isolation invalid (values suppressed)."); }
    };
    const tryStateConfig = (): Pick<Config, "stateFile"> | undefined => {
      // Operational controls must work before Telegram credentials are filled in.
      // Reuse read-only brain validation for path/allowlist/isolation safety; never
      // guess a state path from missing or invalid configuration.
      try { return loadBrainConfig(configEnv(), deps.home, { readOnly: true }); }
      catch { return undefined; }
    };
    const distEntry = resolve(deps.repoRoot, "dist/index.js");
    const report = (level: "OK" | "WARN" | "FAIL", message: string) => {
      output.push(`[${level}] ${message}`); if (level === "FAIL") exitCode = 1;
    };
    const inspectGuard = (c: Pick<Config, "stateFile">) => {
      const guard = new RestartGuard(c.stateFile, { fs: deps.fs, log: () => {} });
      if (guard.inspect()?.trippedAt) report("FAIL", RESTART_TRIPPED_MESSAGE);
      if (guard.invalid) report("WARN", "restart-guard.json invalid or unreadable; retained without modification");
    };
    const resetGuard = (c: Pick<Config, "stateFile">) => {
      if (o.dryRun) return;
      const guard = new RestartGuard(c.stateFile, { fs: deps.fs, log: () => {} });
      if (!guard.reset()) report("WARN", "restart-guard.json invalid or unreadable; retained without modification");
    };
    const resetConfiguredGuard = () => {
      if (o.dryRun) return; // Do not even evaluate configuration during start/restart plans.
      const c = tryStateConfig();
      if (c) resetGuard(c);
    };
    if (o.command === "doctor") {
      const versionInfo = readWandaVersionInfo(deps.repoRoot, deps.fs);
      report("OK", `Wanda version: ${versionInfo.version}`);
      if (versionInfo.manifestInvalid) report("WARN", "versions.json is invalid or missing current in versions list");
      let resolvedNode: NodeResolution | undefined;
      try {
        resolvedNode = resolvePersistentNode(o.node, deps);
        report(resolvedNode.supported ? "OK" : "FAIL",
          resolvedNode.version ? `Node.js ${resolvedNode.version} (>= 24) executable/version check` : "Node.js >= 24 executable/version check");
        report(resolvedNode.persistent ? "OK" : "WARN", "Node path persistence" + (resolvedNode.persistent ? "" : "; use --node /path/to/persistent/node before install"));
      } catch { report("FAIL", "Node executable check failed"); }
      report(isFile(distEntry) ? "OK" : "FAIL", "Build artifact dist/index.js (run pnpm build or wanda update if missing)");
      report(parsed ? "OK" : "FAIL", ".env readable");
      if (parsed) report((deps.fs.statSync(envFile).mode & 0o077) ? "WARN" : "OK", ".env permissions; recommended chmod 600");
      let c: Config | undefined;
      try { c = config(); report("OK", "Configuration and STATE_FILE / DEFAULT_CWD isolation"); }
      catch { report("FAIL", "Configuration or STATE_FILE / DEFAULT_CWD isolation invalid (values suppressed)"); }
      const rawBackend = c ? c.agentBackend : parsed?.AGENT_BACKEND;
      const engine = isAgentBackendKind(rawBackend) ? rawBackend : DEFAULT_BACKEND;
      if (!capabilitiesFor(engine).providerFallback) {
        report("OK", parsed?.GEMINI_FALLBACK_API_KEY?.trim()
          ? `Gemini API fallback: ignored on ${engine} backend`
          : `Gemini API fallback: not applicable on ${engine} backend`);
      } else if (parsed?.GEMINI_FALLBACK_API_KEY?.trim()) {
        report("OK", "Gemini API fallback: configured");
        try {
          if (!c) throw new Error();
          validateGeminiApiProfile(c, deps.fs);
          report("OK", "Gemini API profile isolation and path safety (no symlinks)");
        } catch { report("FAIL", "Gemini API profile isolation or path safety invalid (values suppressed)"); }
      } else report("OK", "Gemini API fallback: not configured (optional)");
      if (parsed?.KNOWLEDGE_ROOT?.trim()) {
        let valid = false;
        try { valid = !!c && deps.fs.statSync(c.knowledgeRoot ?? c.defaultCwd).isDirectory(); } catch { /* Missing is FAIL, never mkdir. */ }
        report(valid ? "OK" : "FAIL", "KNOWLEDGE_ROOT exists, is a directory and passes isolation checks");
        if (parsed?.KNOWLEDGE_INBOX?.trim()) {
          const inboxStatus = c?.knowledgeRoot && c.knowledgeInbox
            ? validateInboxPrefixChain(c.knowledgeRoot, c.knowledgeInbox, c.stateFile, deps.fs)
            : c && !c.knowledgeRoot ? "missing" : "invalid";
          if (c && !c.knowledgeRoot) {
            report("OK", "KNOWLEDGE_INBOX ignored in same-directory mode (KNOWLEDGE_ROOT equals DEFAULT_CWD)");
          } else {
            report(inboxStatus === "invalid" ? "FAIL" : "OK",
              inboxStatus === "exists" ? "KNOWLEDGE_INBOX exists and is a safe directory"
                : inboxStatus === "missing" ? "KNOWLEDGE_INBOX valid (will be created on first capture)"
                  : "KNOWLEDGE_INBOX prefix chain is invalid or contains a symlink/non-directory");
          }
        }
      }
      if (c) {
        inspectGuard(c);
        for (const name of c.knowledgeSkills ?? []) {
          let present = false;
          try { present = deps.fs.statSync(resolve(c.knowledgeRoot ?? c.defaultCwd, ".agents/skills", name, "SKILL.md")).isFile(); } catch { /* Sync lag is advisory only. */ }
          if (!present) report("WARN", `KNOWLEDGE_SKILLS specified skill missing on disk: ${name}`);
        }
        if (!deps.fs.existsSync(c.defaultCwd)) report("WARN", "DEFAULT_CWD will be created when the bot starts");
        if (deps.fs.existsSync(c.stateFile)) report((deps.fs.statSync(c.stateFile).mode & 0o077) ? "WARN" : "OK", "state.json permissions; recommended chmod 600");
        else report("OK", "state.json not yet created");
        const ledgerFile = resolve(dirname(c.stateFile), "skill-ledger.json");
        if (deps.fs.existsSync(ledgerFile)) report((deps.fs.statSync(ledgerFile).mode & 0o077) ? "WARN" : "OK", "skill-ledger.json permissions; recommended chmod 600");
        const usingNativeFs = deps.fs.existsSync === fs.existsSync && deps.fs.lstatSync === fs.lstatSync &&
          deps.fs.openSync === fs.openSync && deps.fs.realpathSync === fs.realpathSync &&
          deps.fs.fstatSync === fs.fstatSync && deps.fs.readFileSync === fs.readFileSync &&
          deps.fs.readdirSync === fs.readdirSync && deps.fs.readSync === fs.readSync &&
          deps.fs.closeSync === fs.closeSync && deps.fs.statSync === fs.statSync &&
          deps.fs.accessSync === fs.accessSync;
        const inspectSkillManager = deps.checkSkillManager ?? (usingNativeFs ? checkBuiltinSkillManager : undefined);
        if (inspectSkillManager && c.autoSeedSkillManager !== false && deps.fs.existsSync(c.defaultCwd)) {
          const skillStatus = inspectSkillManager({ defaultCwd: c.defaultCwd, allowedRoots: c.allowedCwdRoots, stateFile: c.stateFile });
          if (skillStatus.kind === "outdated") report("WARN", "skill-manager/SKILL.md matches an older built-in template; review or remove it to re-seed updated rules on restart");
          else if (skillStatus.kind === "unsafe") report("WARN", "skill-manager/SKILL.md could not be safely inspected");
        }
        if (usingNativeFs && c.sharedContextEnabled !== false) {
          const sharedOpts = {
            defaultCwd: c.defaultCwd, allowedRoots: c.allowedCwdRoots, stateFile: c.stateFile,
            wandaHome: c.wandaHome, sharedContextEnabled: c.sharedContextEnabled,
          };
          const userProfile = loadSharedUserProfile(sharedOpts);
          if (userProfile.kind === "skipped") {
            report("WARN", "shared/USER.md could not be safely loaded (check permissions, symlinks, size <= 64 KiB, sensitive path, and ALLOWED_CWD_ROOTS)");
          } else if (userProfile.kind === "ok" && userProfile.truncated) {
            report("WARN", "shared/USER.md exceeds 8 KiB and will be truncated at session start");
          }
          const sharedSkills = inspectSharedSkillsRoot(sharedOpts);
          if (sharedSkills.kind === "outside_allowed_roots") {
            report("WARN", "shared/skills exists but is outside ALLOWED_CWD_ROOTS (add ~/.wanda/shared to ALLOWED_CWD_ROOTS or set SHARED_CONTEXT_ENABLED=false)");
          } else if (sharedSkills.kind === "unsafe") {
            report("WARN", "shared/skills exists but failed safety checks (check symlinks, directory type and sensitive path boundaries)");
          }
        }
      }
      const persistentNodePath = resolvedNode?.persistent ? resolvedNode.path : undefined;
      const searchDirs = commandSearchDirs(deps, persistentNodePath);
      const transientDirs = transientCallerDirs(deps);
      const rgStdPaths = deps.rgStandardPaths ?? KNOWLEDGE_RG_PATHS;
      const rgStandard = rgStdPaths.find(p => isExecutableFile(p, deps.fs));
      const rgAny = rgStandard ?? findExecutableCommand("rg", searchDirs, deps.fs);
      const rgTransientOnly = !rgAny && Boolean(findExecutableCommand("rg", transientDirs, deps.fs));
      const knowledgeBound = Boolean(c?.knowledgeRoot || parsed?.KNOWLEDGE_ROOT?.trim());
      if (rgStandard) {
        report("OK", "ripgrep (rg) executable available (fast knowledge search & skills)");
      } else if (rgAny) {
        report(knowledgeBound ? "WARN" : "OK", knowledgeBound
          ? "ripgrep (rg) available in service PATH, but not in /opt/homebrew/bin, /usr/local/bin or /usr/bin; knowledge MCP tools will fall back to Node scanner"
          : "ripgrep (rg) executable available in service PATH");
      } else if (rgTransientOnly) {
        report("WARN", `ripgrep (rg) found only in transient PATH; background service will not see it${cliInstallHint("rg", mac)}`);
      } else {
        report("WARN", `ripgrep (rg) not found; knowledge search falls back to slower Node scanner and rg-based skills may fail${cliInstallHint("rg", mac)}`);
      }
      if (c) {
        const usingNativeFs = deps.fs.existsSync === fs.existsSync && deps.fs.lstatSync === fs.lstatSync &&
          deps.fs.openSync === fs.openSync && deps.fs.realpathSync === fs.realpathSync &&
          deps.fs.fstatSync === fs.fstatSync && deps.fs.readFileSync === fs.readFileSync &&
          deps.fs.readdirSync === fs.readdirSync && deps.fs.readSync === fs.readSync &&
          deps.fs.closeSync === fs.closeSync && deps.fs.statSync === fs.statSync &&
          deps.fs.accessSync === fs.accessSync;
        const inspectSkillDeps = deps.collectSkillDependencies ?? (usingNativeFs ? collectSkillDependencies : undefined);
        if (inspectSkillDeps && (deps.fs.existsSync(c.defaultCwd) || (c.knowledgeRoot && deps.fs.existsSync(c.knowledgeRoot)))) {
          const inv = inspectSkillDeps({
            defaultCwd: c.defaultCwd, allowedRoots: c.allowedCwdRoots, stateFile: c.stateFile,
            knowledgeRoot: c.knowledgeRoot, knowledgeSkills: c.knowledgeSkills,
            wandaHome: c.wandaHome, sharedContextEnabled: c.sharedContextEnabled,
          });
          if (inv.invalidSkills.length > 0) {
            report("WARN", `Skill frontmatter has invalid CLI dependency name(s) in: ${inv.invalidSkills.join(", ")} (ignored)`);
          }
          if (inv.truncatedDepsSkills.length > 0) {
            report("WARN", `Skill CLI dependency list exceeded cap (${MAX_SKILL_DEPS}) in: ${inv.truncatedDepsSkills.join(", ")}; remaining dependencies were not checked`);
          }
          if (inv.bins.length > 0) {
            const hasBin = (bin: string) => bin === "rg" ? Boolean(rgAny) : Boolean(findExecutableCommand(bin, searchDirs, deps.fs));
            const missingBins = inv.bins.filter(entry => !hasBin(entry.bin));
            if (missingBins.length === 0) {
              report("OK", `Skill CLI dependencies (${inv.bins.length} checked across ${inv.skillCount} skill${inv.skillCount === 1 ? "" : "s"})`);
            } else {
              for (const entry of missingBins) {
                const transientOnly = Boolean(findExecutableCommand(entry.bin, transientDirs, deps.fs));
                report("WARN", transientOnly
                  ? `Skill CLI dependency available only in transient PATH (background service will not see it): ${entry.bin} (required by: ${entry.skills.join(", ")})${cliInstallHint(entry.bin, mac)}`
                  : `Missing skill CLI dependency: ${entry.bin} (required by: ${entry.skills.join(", ")})${cliInstallHint(entry.bin, mac)}`);
              }
            }
          }
          if (inv.truncatedList) {
            report("WARN", "Skill list truncated at discovery cap; some skill CLI dependencies may not have been checked");
          }
        }
      }
      const cli = backendCli[engine], { minimum } = cli;
      const binary = cli.binary(c, parsed);
      if (o.dryRun) output.push(cli.doctorDryRun);
      else {
        let probeStdout: string | undefined;
        try {
          const parsedVersion = await cli.checkVersion(binary, async binary => {
            clean(binary);
            const executable = binary.includes("/") ? resolve(deps.repoRoot, binary) : binary;
            const result = call(executable, ["--version"]);
            if (result.code !== 0) throw new Error();
            probeStdout = result.stdout;
            return result.stdout;
          });
          const displayVersion = extractSafeSemver(parsedVersion);
          report("OK", displayVersion ? `${engine} executable/version ${displayVersion} (>= ${minimum})` : `${engine} executable/version >= ${minimum}`);
        } catch {
          const detected = probeStdout ? extractSafeSemver(probeStdout) : undefined;
          const showDetected = detected && isSemverStrictlyLess(detected, minimum);
          report("FAIL", showDetected ? `${engine} unavailable or version < ${minimum} (found ${detected})` : `${engine} unavailable or version < ${minimum}`);
        }
      }
      const paseoBin = findExecutableCommand("paseo", searchDirs, deps.fs);
      if (paseoBin) {
        if (o.dryRun) output.push(`Check: paseo --version (>= ${MIN_PASEO_VERSION}; optional, deferred in doctor dry-run)`);
        else {
          const paseoResult = call(paseoBin, ["--version"]);
          const paseoVersion = paseoResult.code === 0 ? parseSemverAtLeast(paseoResult.stdout, MIN_PASEO_VERSION) : undefined;
          const paseoDetected = !paseoVersion && paseoResult.code === 0 ? extractSafeSemver(paseoResult.stdout) : undefined;
          const showPaseoDetected = paseoDetected && isSemverStrictlyLess(paseoDetected, MIN_PASEO_VERSION);
          report(
            paseoVersion ? "OK" : "WARN",
            paseoVersion
              ? `paseo executable/version ${paseoVersion} (>= ${MIN_PASEO_VERSION}, optional)`
              : showPaseoDetected
                ? `paseo version ${paseoDetected} < ${MIN_PASEO_VERSION} (optional; required for Paseo plugin integration)`
                : `paseo unavailable or version < ${MIN_PASEO_VERSION} (optional; required for Paseo plugin integration)`,
          );
        }
      }
      if (o.dryRun) {
        output.push("Check: Telegram API (api.telegram.org) connectivity (deferred in doctor dry-run)");
      } else {
        const checkTelegram = deps.checkTelegramReachable ?? (deps.run === execute ? () => probeTelegramApi() : undefined);
        if (checkTelegram) {
          let outcome: TelegramProbeOutcome = "unreachable";
          try { outcome = await checkTelegram(); } catch { outcome = "unreachable"; }
          report(
            outcome === "reachable" ? "OK" : "WARN",
            outcome === "reachable"
              ? "Telegram API (api.telegram.org) reachable"
              : outcome === "http_error"
                ? "Telegram API (api.telegram.org) returned an unexpected HTTP status; check your network environment"
                : "Telegram API (api.telegram.org) unreachable; check your network environment",
          );
        }
      }
      report(isFile(target) ? "OK" : "WARN", "User service configuration " + (isFile(target) ? "exists" : "not installed"));
      if (o.dryRun) plan(...statusCommand);
      else {
        const result = call(...statusCommand);
        report(result.code === 0 ? "OK" : "WARN", "User service " + statusSummary(deps.platform, result));
      }
    } else if (o.command === "install") {
      const node = resolvePersistentNode(o.node, deps);
      if (!node.supported) fail("Node executable must be version >= 24.");
      if (!node.persistent) fail("Node path is transient; use --node /path/to/persistent/node.");
      if (!isFile(distEntry)) fail("Missing dist/index.js; run pnpm build first.");
      const installConfig = config();
      const paths = servicePathDirectories(deps, node.path);
      const render = { label, nodePath: node.path, envFile, distEntry, repoRoot: deps.repoRoot, logFile, path: paths, description: deps.profile?.description };
      noSecrets([node.path, distEntry, ...paths]);
      const content = mac ? renderLaunchdPlist(render) : renderSystemdUnit(render);
      if (o.dryRun) output.push(`Write (0644): ${target}\n${content}`);
      else {
        // Refuse symlinks rather than overwrite an unrelated file through a service-file alias.
        try { if (deps.fs.lstatSync(target).isSymbolicLink()) fail("Refusing a symlink service configuration."); }
        catch (error) { if (error instanceof OpsError || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
        if (deps.profile) {
          const binding = inspectServiceEnvBinding(deps.profile, deps.fs);
          if (binding !== "missing" && binding !== "matches") {
            fail("Existing user service does not clearly bind this bot's .env (such as a legacy profiles/ or custom service); uninstall or migrate it before installing.");
          }
        }
        if (mac) serviceDirectories(deps.fs, dirname(logFile));
        atomicServiceWrite(deps.fs, target, content);
      }
      resetGuard(installConfig);
      if (mac) {
        plan("launchctl", ["bootout", service], true);
        if (o.dryRun) {
          plan("launchctl", ["bootstrap", domain, target]);
          plan("launchctl", ["kickstart", service]);
        } else {
          // bootout can finish asynchronously on macOS; retry bootstrap briefly on transient unload races.
          const wait = deps.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
          let bootstrapped = false;
          for (const delay of [0, 300, 600, 1000]) {
            if (delay > 0) await wait(delay);
            noSecrets(["launchctl", "bootstrap", domain, target]);
            if (call("launchctl", ["bootstrap", domain, target]).code === 0) { bootstrapped = true; break; }
          }
          if (!bootstrapped) fail("Service command failed; check the user service manager/session (raw output suppressed).");
          // RunAtLoad=true already starts the freshly bootstrapped service; use non-killing kickstart
          // only to ensure startup, and tolerate a transient race when launchd already reports a live PID.
          noSecrets(["launchctl", "kickstart", service]);
          if (call("launchctl", ["kickstart", service]).code !== 0) {
            const probe = call("launchctl", ["list", label]);
            if (probe.code !== 0 || !launchdHasRunningPid(probe.stdout)) {
              fail("Service command failed; check the user service manager/session (raw output suppressed).");
            }
          }
        }
      } else {
        plan("systemctl", ["--user", "daemon-reload"]);
        plan("systemctl", ["--user", "reset-failed", unit], true);
        plan("systemctl", ["--user", "enable", "--now", unit]);
      }
      output.push("[OK] Install " + (o.dryRun ? "plan only" : "completed"));
    } else if (o.command === "uninstall") {
      if (deps.profile) {
        let targetPresent = false;
        try { deps.fs.lstatSync(target); targetPresent = true; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
        if (targetPresent) {
          guardProfileDirectory(dirname(target), deps.fs);
          if (!o.dryRun) {
            const binding = inspectServiceEnvBinding(deps.profile, deps.fs);
            if (binding !== "matches") {
              fail("Existing user service does not clearly bind this bot's .env (such as a legacy profiles/, symlink, or custom service); refusing to uninstall.");
            }
          }
        }
      }
      if (mac) stopLaunchd();
      else plan("systemctl", ["--user", "disable", "--now", unit]);
      if (o.dryRun) output.push(`Remove: ${target} (keep .env, state.json and logs)`);
      else deps.fs.rmSync(target, { force: true });
      if (!mac) plan("systemctl", ["--user", "daemon-reload"]);
      output.push("[OK] Uninstall " + (o.dryRun ? "plan only" : "completed; .env, state.json and logs retained"));
    } else if (o.command === "start") {
      if (!o.dryRun && !isFile(target)) fail("User service is not installed; run install first.");
      resetConfiguredGuard();
      if (mac) {
        plan("launchctl", ["bootstrap", domain, target], true);
        plan("launchctl", ["kickstart", service]);
      } else {
        plan("systemctl", ["--user", "reset-failed", unit], true);
        plan("systemctl", ["--user", "start", unit]);
      }
      output.push("[OK] Start " + (o.dryRun ? "plan only" : "requested"));
    } else if (o.command === "stop") {
      if (mac) stopLaunchd();
      else plan("systemctl", ["--user", "stop", unit]);
      output.push("[OK] Stop " + (o.dryRun ? "plan only" : "requested"));
    } else if (o.command === "restart") {
      resetConfiguredGuard();
      if (mac) plan("launchctl", ["kickstart", "-k", service]);
      else {
        plan("systemctl", ["--user", "reset-failed", unit], true);
        plan("systemctl", ["--user", "restart", unit]);
      }
      output.push("[OK] Restart " + (o.dryRun ? "plan only" : "requested"));
    } else if (o.command === "status") {
      const c = tryStateConfig();
      if (c) inspectGuard(c);
      report(isFile(target) ? "OK" : "WARN", "User service configuration " + (isFile(target) ? "exists" : "not installed"));
      if (o.dryRun) plan(...statusCommand);
      else {
        const result = call(...statusCommand);
        report(result.code === 0 ? "OK" : "FAIL", "User service " + statusSummary(deps.platform, result));
      }
    } else {
      if (mac) {
        if (o.dryRun) output.push(`Read last ${o.lines} lines: ${logFile}`);
        else if (!isFile(logFile)) output.push("[WARN] Log file does not exist yet; check service status.");
        else output.push(safeLogs(deps.fs.readFileSync(logFile, "utf8"), o.lines));
      } else {
        const argv = ["--user", "-u", unit, "-n", String(o.lines), "--no-pager"];
        if (o.dryRun) plan("journalctl", argv);
        else {
          const result = call("journalctl", argv);
          if (result.code !== 0) fail("Journal unavailable; check the user session (raw output suppressed).");
          output.push(safeLogs(result.stdout, o.lines));
        }
      }
    }
  } catch (error) {
    exitCode = 1;
    output.push("[FAIL] " + (error instanceof OpsError ? error.message : "Operation failed (details suppressed to protect credentials)."));
  }
  let text = output.join("\n");
  const cleanReport = exitCode === 0 && !/\[(?:WARN|FAIL)\]/.test(text);
  // Defense in depth, including numerals in status/log summaries and escaped dry-run paths.
  for (const secret of [...secrets].sort((a, b) => b.length - a.length))
    for (const form of new Set([secret, JSON.stringify(secret).slice(1, -1), secret.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[c]!)]))
      text = text.split(form).join("[redacted]");
  return { exitCode, output: quietIfClean && cleanReport ? "[[NO_NOTIFY]]" : text,
    // Keep severity out-of-band: redaction can legitimately remove a literal WARN token.
    ...(output.some(line => line.includes("[WARN]")) ? { hasWarnings: true } : {}) };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void runService(process.argv.slice(2)).then(result => {
    console.log(result.output); process.exitCode = result.exitCode;
  }).catch(() => { console.error("[FAIL] Operation failed (details suppressed)."); process.exitCode = 1; });
}
