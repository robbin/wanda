#!/usr/bin/env node
import * as fs from "node:fs";
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseEnv } from "node:util";
import { Writable } from "node:stream";
import { canonicalPath, expandPath, loadBrainConfig } from "./config.js";
import {
  runService, createDependencies, parseArgs as parseServiceArgs, probeTelegramApi,
  type Dependencies, type ServiceResult, type TelegramProbeOutcome,
} from "./ops/service.js";
import {
  BOTS_DIR_NAME, ProfileError, validateProfileName, resolveProfileLayout, resolveSharedDir, discoverProfiles, checkCrossProfileConflicts,
  guardProfileDirectory, inspectServiceEnvBinding, legacyProfileExists, requireProfile, readProfileEnv, profileServiceInstalled, rememberSensitive, redactProfileOutput,
  type ProfileLayout,
} from "./profiles.js";
import {
  SHARED_USER_FILENAME, readBotSummary, renderBotTemplate, renderSharedUserTemplate, resolveBotWorkspace,
} from "./bridge/shared-context.js";
import { log, registerSecret, setLogStream } from "./logger.js";
import { launchPath, mergeLaunchEnv, readEnvFileSafe, resolveWandaHome } from "./env-file.js";
import { decodeRuntimeRouting, loadRuntimeLaunch, type LaunchContext, type RuntimeBotRouting } from "./runtime-routing.js";
import { RestartGuard } from "./ops/restart-guard.js";
import { acquireInstanceLock, inspectInstanceLock, type InstanceLock } from "./ops/instance-lock.js";
import { readWandaVersion } from "./version.js";

const SERVICE_COMMANDS = new Set(["doctor", "install", "uninstall", "start", "stop", "restart", "status", "logs"]);
const DEFAULT_ENV_TEMPLATE = `TELEGRAM_BOT_TOKEN=
TELEGRAM_ALLOWED_USER_IDS=
BOT_LOCALE=auto
DEFAULT_CWD=~/.wanda/workspace
STATE_FILE=~/.wanda/state/state.json
AGY_BINARY=agy
# Optional: KNOWLEDGE_ROOT=  (see .env.example or docs/reference.md for all options)
`;

export interface CliContext {
  appRoot: string;
  home: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  isTTY: boolean;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  prompt?: (question: string) => Promise<string>;
  stdinText?: string;
  profile?: ProfileLayout;
  runtimeLaunch?: LaunchContext;
  unbound?: boolean;
  secrets?: Set<string>;
  jsonOutput?: (text: string) => void;
  serviceDependencies?: Partial<Dependencies>;
  executeInstaller?: (installer: string, args: string[], env: NodeJS.ProcessEnv) => number;
  runForeground?: (env: NodeJS.ProcessEnv) => Promise<void>;
  runProxy?: (args: string[], env: NodeJS.ProcessEnv, launch?: LaunchContext) => Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  startMcp?: (env: NodeJS.ProcessEnv) => Promise<unknown>;
  execPaseo?: (binary: string, args: string[]) => { status: number; stdout: string; stderr: string };
  wandaBinary?: string;
}

export { resolveWandaHome };

export function resolveEnvFile(explicit: string | undefined, appRoot: string, env: NodeJS.ProcessEnv, home: string, cwd: string): string {
  const expand = (p: string) => launchPath(p, cwd, home);
  if (explicit) return expand(explicit);
  if (env.WANDA_ENV_FILE?.trim()) return expand(env.WANDA_ENV_FILE.trim());
  const wandaHome = resolveWandaHome(env, home, cwd);
  const homeEnv = resolve(wandaHome, ".env");
  const repoEnv = resolve(appRoot, ".env");
  if (canonicalPath(appRoot) === canonicalPath(resolve(wandaHome, "app"))) return homeEnv;
  if (fs.existsSync(repoEnv)) return repoEnv;
  if (fs.existsSync(homeEnv)) return homeEnv;
  return homeEnv;
}

function helpText(version: string): string {
  return `Wanda ${version} — local shared-brain Telegram bridge and ACP proxy for agy

Usage:
  wanda [-p|--profile|-b|--bot <name>] <command> [options]
  --profile=<name> and --bot=<name> are also supported.
  WANDA_PROFILE (or WANDA_BOT) selects a bot unless overridden by -p/-b (default: single Bot).

Bots (alias: profile):
  bot create <name> [-y]       Create ~/.wanda/bots/<name> (config, workspace/BOT.md, state) & shared/
  bot list [--json]            List bots, role summaries and service status (no credentials)
  bot remove <name> [-y] [--force]
                               Delete bot directory only; --force uninstalls its service first
  status|start|stop|restart|doctor --all
                               Process all bots sequentially (also gateway/service aliases)

Setup & Runtime:
  init [--env-file <path>] [--force] [--non-interactive]
                               Initialize ~/.wanda directories and .env (0600)
  run [--env-file <path>]      Run Wanda in the foreground
  acp-proxy [args...]          Run the shared-brain ACP proxy (passes args to agy)
  brain-context [--cwd <path>] [--json] [--env-file <path>]
                               Emit shared-brain instructions and wanda-brain MCP config
  paseo status|sync|unlink [options]
                               Inspect or sync Wanda bots as Paseo providers (--all, --dry-run, --reload, --json)
  history search|scroll|sessions|append|index [options]
                               Read or safely append archived history (--json, --env-file supported)
  memory read|write [options]   Cooperative MEMORY.md maintenance (--json, --env-file supported)
  review run|list|show|approve|reject [options]
                               Manual incremental review and pending proposals (--json, --env-file)
  skills propose|proposals|show|approve|reject|history|rollback|audit [options]
                               Skill proposals, approval, history, rollback and read-only audit (--stdin, --all, --limit, --json, --env-file)
  mcp                          Brain stdio MCP; explicit brain environment only (no .env)
  update [--version <tag>] [--from-source] [--local <dir>] [--no-restart]
                               Update shared app; restart previously running profiles (rejects -p/--profile)

Service Management (also available as: wanda gateway <cmd> / wanda service <cmd>):
  doctor [--quiet-if-clean]     Check Node >= 24, .env, isolation, agy and service status
  install                      Install and start launchd (macOS) / systemd --user (Linux)
  uninstall                    Remove user service (keeps .env, state, workspace and logs)
  start                        Start an installed user service
  stop                         Stop the user service without uninstalling
  restart                      Restart the user service
  status                       Show user service status
  logs [-n|--lines <1-1000>]   Show recent redacted service logs

General:
  version, -v, --version       Show Wanda version and paths
  help, -h, --help             Show this help message`;
}

function normalizeLogFlags(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    out.push(args[i] === "-n" ? "--lines" : args[i]!);
  }
  return out;
}

function loadCliLaunch(ctx: CliContext, explicitEnvFile?: string): LaunchContext {
  if (ctx.runtimeLaunch) return ctx.runtimeLaunch;
  const { cwd: baseDir, home, profile } = ctx;
  const envFile = resolveEnvFile(explicitEnvFile, ctx.appRoot, ctx.env, home, baseDir);
  const required = Boolean(explicitEnvFile || ctx.env.WANDA_ENV_FILE?.trim());
  const fileEnv = profile ? readProfileEnv(profile) : required || fs.existsSync(envFile) ? readEnvFileSafe(envFile, false) : undefined;
  return {
    env: mergeLaunchEnv(ctx.env, fileEnv ?? {}, baseDir, home), baseDir, home,
    source: fileEnv ? { envFile, profile: profile?.name, fileEnv } : undefined,
  };
}

function loadCliBrainConfig(ctx: CliContext, explicitEnvFile?: string) {
  const { env } = loadCliLaunch(ctx, explicitEnvFile);
  rememberSensitive(env, ctx.secrets!);
  for (const secret of ctx.secrets!) registerSecret(secret);
  const config = loadBrainConfig(env, ctx.home, { readOnly: true });
  return { env, config, options: { ...config, allowedRoots: config.allowedCwdRoots } };
}

async function readStdinText(ctx: CliContext, limitBytes = 256 * 1024): Promise<string> {
  if (ctx.stdinText !== undefined) {
    if (Buffer.byteLength(ctx.stdinText, "utf8") > limitBytes) throw new Error("stdin_too_large");
    return ctx.stdinText;
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > limitBytes) throw new Error("stdin_too_large");
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function setEnvValue(template: string, key: string, value: string): string {
  const line = `${key}=${value}`;
  const pattern = new RegExp(`^${key}=.*$`, "m");
  return pattern.test(template) ? template.replace(pattern, () => line) : template.trimEnd() + "\n" + line + "\n";
}

// Shared by profile creation and init; preserve spaces/# and refuse dotenv injection.
function quoteEnvPath(value: string): string {
  if (/[\r\n\x00'"]/u.test(value)) throw new ProfileError("Unsupported characters in profile path.");
  return /[\s#]/u.test(value) ? `'${value}'` : value;
}

function writeSecretEnvFile(target: string, content: string, force: boolean): void {
  const verify = guardProfileDirectory(dirname(target), fs, true);
  if (fs.existsSync(target)) {
    const stat = fs.lstatSync(target);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) throw new ProfileError("Refusing to write to a symlink, hardlink or non-file .env path.");
    if (!force) throw new Error(`.env already exists at ${target} (use --force to overwrite).`);
  }
  verify();
  const fd = fs.openSync(target, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW | (force ? 0 : fs.constants.O_EXCL), 0o600);
  try {
    verify();
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.nlink !== 1) throw new ProfileError("Unsafe .env file.");
    fs.ftruncateSync(fd, 0);
    fs.fchmodSync(fd, 0o600);
    fs.writeFileSync(fd, content, "utf8");
  } finally {
    fs.closeSync(fd);
  }
}

async function runInit(args: string[], ctx: CliContext): Promise<number> {
  let explicitEnv: string | undefined;
  let force = false;
  let nonInteractive = !ctx.isTTY;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--force") { force = true; continue; }
    if (arg === "--non-interactive" || arg === "-y") { nonInteractive = true; continue; }
    if (arg === "--env-file") {
      const value = args[++i];
      if (!value || value.startsWith("--")) { ctx.stderr("[FAIL] Missing --env-file path."); return 1; }
      explicitEnv = value;
      continue;
    }
    ctx.stderr(`[FAIL] Unknown option for init: ${arg}`);
    return 1;
  }
  const nextCommand = ctx.profile && ctx.profile.name !== "default" ? `wanda -p ${ctx.profile.name}` : "wanda";
  const wandaHome = resolveWandaHome(ctx.env, ctx.home);
  const workspace = ctx.profile?.workspace ?? resolve(wandaHome, "workspace");
  const stateDir = ctx.profile ? dirname(ctx.profile.stateFile) : resolve(wandaHome, "state");
  const selectedEnv = explicitEnv ?? ctx.env.WANDA_ENV_FILE?.trim();
  const envFile = ctx.profile?.envFile ?? (selectedEnv ? launchPath(selectedEnv, ctx.cwd, ctx.home) : resolve(wandaHome, ".env"));
  if (ctx.profile) {
    guardProfileDirectory(ctx.profile.profileDir, fs, true);
    guardProfileDirectory(workspace, fs, true);
    guardProfileDirectory(stateDir, fs, true);
  }

  fs.mkdirSync(wandaHome, { recursive: true, mode: 0o700 });
  fs.mkdirSync(workspace, { recursive: true, mode: 0o700 });
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });

  const exists = fs.existsSync(envFile);
  if (exists && !force) {
    if (ctx.profile) readProfileEnv(ctx.profile, { secrets: ctx.secrets });
    const existing = fs.readFileSync(envFile, "utf8");
    const parsed = parseEnv(existing);
    const missingToken = !parsed.TELEGRAM_BOT_TOKEN?.trim();
    const missingUsers = !parsed.TELEGRAM_ALLOWED_USER_IDS?.trim();
    if (nonInteractive || (!missingToken && !missingUsers)) {
      ctx.stdout(`[OK] Workspace ready: ${workspace}`);
      ctx.stdout(`[OK] State directory ready: ${stateDir}`);
      ctx.stdout(`[OK] Existing .env kept: ${envFile} (pass --force to recreate)`);
      return 0;
    }
    const ask = (question: string) => askProfile(ctx, question, true);
    let updated = existing;
    if (missingToken) {
      const token = (await ask("Telegram Bot Token (from @BotFather, leave blank to fill later): ")).trim();
      if (token) updated = setEnvValue(updated, "TELEGRAM_BOT_TOKEN", token);
    }
    if (missingUsers) {
      const userIds = (await ask("Allowed Telegram User ID(s), comma-separated (leave blank to fill later): ")).trim();
      if (userIds) updated = setEnvValue(updated, "TELEGRAM_ALLOWED_USER_IDS", userIds);
    }
    if (updated !== existing) {
      writeSecretEnvFile(envFile, updated, true);
      ctx.stdout(`[OK] Updated .env (0600): ${envFile}`);
    } else {
      ctx.stdout(`[OK] Existing .env kept: ${envFile}`);
    }
    ctx.stdout("Next steps:");
    ctx.stdout(`  1. Run: ${nextCommand} doctor`);
    ctx.stdout(`  2. Run: ${nextCommand} install`);
    return 0;
  }

  let content = DEFAULT_ENV_TEMPLATE;
  if (ctx.profile || wandaHome !== resolve(ctx.home, ".wanda")) {
    content = setEnvValue(content, "DEFAULT_CWD", quoteEnvPath(workspace));
    content = setEnvValue(content, "STATE_FILE", quoteEnvPath(resolve(stateDir, "state.json")));
  }

  if (!nonInteractive) {
    const ask = (question: string) => askProfile(ctx, question, true);
    const token = (await ask("Telegram Bot Token (from @BotFather, leave blank to fill later): ")).trim();
    const userIds = (await ask("Allowed Telegram User ID(s), comma-separated (leave blank to fill later): ")).trim();
    if (token) content = setEnvValue(content, "TELEGRAM_BOT_TOKEN", token);
    if (userIds) content = setEnvValue(content, "TELEGRAM_ALLOWED_USER_IDS", userIds);
  }

  writeSecretEnvFile(envFile, content, force);
  ctx.stdout(`[OK] Initialized Wanda home: ${wandaHome}`);
  ctx.stdout(`[OK] Created .env (0600): ${envFile}`);
  ctx.stdout("Next steps:");
  ctx.stdout(`  1. Edit ${envFile} to set TELEGRAM_BOT_TOKEN and TELEGRAM_ALLOWED_USER_IDS (if not already set)`);
  ctx.stdout(`  2. Run: ${nextCommand} doctor`);
  ctx.stdout(`  3. Run: ${nextCommand} install`);
  return 0;
}

function serviceDeps(ctx: CliContext, profile = ctx.profile): Dependencies {
  return createDependencies({ ...ctx.serviceDependencies, repoRoot: ctx.appRoot, home: ctx.home, cwd: ctx.cwd, env: ctx.env, profile });
}
function profileDeps(ctx: CliContext) {
  return { home: ctx.home, platform: ctx.serviceDependencies?.platform ?? process.platform, repoRoot: ctx.appRoot, secrets: ctx.secrets };
}
function profilesFor(ctx: CliContext) {
  const found = discoverProfiles(resolveWandaHome(ctx.env, ctx.home), profileDeps(ctx));
  // Read every safe .env before emitting any profile names/paths or per-service output.
  for (const profile of found.profiles) {
    try { readProfileEnv(profile, { secrets: ctx.secrets }); } catch { /* Doctor/list report unreadable configuration. */ }
  }
  return found;
}
async function profileService(command: string, args: string[], ctx: CliContext, profile: ProfileLayout): Promise<ServiceResult> {
  try { return await runService([command, ...args], serviceDeps(ctx, profile)); }
  catch { return { exitCode: 1, output: "[FAIL] Profile service operation failed (details suppressed)." }; }
}
async function askProfile(ctx: CliContext, question: string, secret = false): Promise<string> {
  if (ctx.prompt) return ctx.prompt(question);
  if (!secret) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try { return await rl.question(question); } finally { rl.close(); }
  }
  // readline's terminal mode owns raw input; its echo output goes only to a sink.
  ctx.stderr(question);
  const sink = new Writable({ write(_chunk, _encoding, done) { done(); } });
  const rl = createInterface({ input: process.stdin, output: sink, terminal: true });
  try { return await rl.question(""); } finally { rl.close(); sink.end(); ctx.stderr(""); }
}
function profileTemplate(ctx: CliContext, profile: ProfileLayout): string {
  let text = DEFAULT_ENV_TEMPLATE;
  const home = resolveWandaHome(ctx.env, ctx.home);
  const short = (path: string) => home === resolve(ctx.home, ".wanda") ? "~/.wanda/" + path.slice(home.length + 1) : path;
  text = setEnvValue(text, "DEFAULT_CWD", quoteEnvPath(short(profile.workspace)));
  text = setEnvValue(text, "STATE_FILE", quoteEnvPath(short(profile.stateFile)));
  text = setEnvValue(text, "TELEGRAM_BOT_TOKEN", "");
  return setEnvValue(text, "TELEGRAM_ALLOWED_USER_IDS", "");
}
function writeExclusiveTextFile(target: string, content: string, verifyParent: () => void, mode = 0o600): boolean {
  verifyParent();
  let fd: number;
  try {
    fd = fs.openSync(target, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, mode);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
  try {
    verifyParent();
    const a = fs.fstatSync(fd), b = fs.lstatSync(target);
    if (!a.isFile() || !b.isFile() || b.isSymbolicLink() || a.nlink !== 1 || b.nlink !== 1 || a.ino !== b.ino || a.dev !== b.dev)
      throw new ProfileError("Target file changed while creating.");
    fs.fchmodSync(fd, mode);
    fs.writeFileSync(fd, content, "utf8");
    fs.fsyncSync(fd);
    verifyParent();
    return true;
  } finally { fs.closeSync(fd); }
}
async function runProfiles(args: string[], ctx: CliContext): Promise<number> {
  const [action, ...rest] = args;
  const wandaHome = resolveWandaHome(ctx.env, ctx.home), deps = profileDeps(ctx);
  if (action === "list") {
    if (rest.length && !(rest.length === 1 && rest[0] === "--json")) throw new ProfileError("Usage: wanda bot list [--json]");
    const found = profilesFor(ctx), rows = [];
    for (const profile of found.profiles) {
      let envStatus = "readable";
      try { readProfileEnv(profile); } catch {
        envStatus = "unreadable";
        try { fs.lstatSync(profile.envFile); }
        catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") envStatus = "missing"; }
      }
      const installed = profileServiceInstalled(profile);
      const status = installed ? await profileService("status", [], ctx, profile) : undefined;
      const workspace = resolveBotWorkspace(profile, ctx.home, ctx.appRoot);
      const summary = readBotSummary(workspace, { allowedRoots: [wandaHome, ctx.home, workspace], stateFile: profile.stateFile });
      rows.push({ name: profile.name, envFile: profile.envFile, envStatus, installed,
        status: !installed ? "not installed" : status?.exitCode === 0 ? "running" : "stopped",
        ...(summary ? { summary } : {}) });
    }
    if (rest[0] === "--json") {
      // Redact string values before serialization; never corrupt JSON booleans or escapes.
      const safe = JSON.stringify({ profiles: rows, warnings: found.warnings }, (_key, value: unknown) =>
        typeof value === "string" ? redactProfileOutput(value, ctx.secrets!) : value);
      // The outer text sink is intentionally bypassed for this already-sanitized JSON.
      ctx.jsonOutput!(safe);
    }
    else {
      for (const warning of found.warnings) ctx.stdout(warning);
      for (const row of rows) ctx.stdout(`${row.name}\t${row.envFile}\t.env: ${row.envStatus}\t${row.status}${row.summary ? `\t${row.summary}` : ""}`);
      if (!rows.length) ctx.stdout("No bots initialized. Run wanda init or wanda bot create <name>.");
    }
    return 0;
  }
  if (action !== "create" && action !== "remove") throw new ProfileError("Usage: wanda bot create|list|remove");
  const [name, ...flags] = rest;
  if (!name) throw new ProfileError("Missing profile name.");
  validateProfileName(name);
  const allowed = action === "create" ? ["--non-interactive", "-y"] : ["--yes", "-y", "--force"];
  if (flags.some(flag => !allowed.includes(flag)) || new Set(flags).size !== flags.length) throw new ProfileError("Unknown or duplicate profile option.");
  const profile = resolveProfileLayout(wandaHome, name, deps.platform, ctx.home);
  if (action === "create") {
    // Fail before prompts or writes if any existing ancestor/leaf, legacy bot, service binding or shared path is unsafe or occupied.
    if (legacyProfileExists(wandaHome, name)) {
      throw new ProfileError(
        `Legacy bot exists under profiles/${name}; migrate or remove it before creating bots/${name} to avoid service label conflicts.`,
      );
    }
    if (inspectServiceEnvBinding(profile) !== "missing") {
      throw new ProfileError(`Existing user service for ${name} is already installed; uninstall or migrate it before creating bots/${name}.`);
    }
    const sharedDir = resolveSharedDir(wandaHome);
    const sharedSkillsDir = resolve(sharedDir, "skills");
    const sharedUserPath = resolve(sharedDir, SHARED_USER_FILENAME);
    for (const checkPath of [sharedDir, sharedSkillsDir]) {
      try {
        const s = fs.lstatSync(checkPath);
        if (s.isSymbolicLink() || !s.isDirectory()) throw new ProfileError("Unsafe shared directory (must be a regular directory, not a symlink or file).");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    try {
      const us = fs.lstatSync(sharedUserPath);
      if (us.isSymbolicLink() || !us.isFile() || us.nlink !== 1) throw new ProfileError("Unsafe shared USER.md path (must be a regular unlinked file).");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    guardProfileDirectory(wandaHome, fs, true);
    const parent = resolve(wandaHome, BOTS_DIR_NAME);
    const verifyParent = guardProfileDirectory(parent, fs, true);
    try { fs.lstatSync(profile.profileDir); throw new ProfileError("Profile already exists; refusing to overwrite."); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    let content = profileTemplate(ctx, profile);
    if (ctx.isTTY && !flags.includes("--non-interactive") && !flags.includes("-y")) {
      for (const [key, question] of [["TELEGRAM_BOT_TOKEN", "Telegram Bot Token (hidden; leave blank to fill later): "],
        ["TELEGRAM_ALLOWED_USER_IDS", "Allowed Telegram User IDs (hidden; leave blank to fill later): "]] as const) {
        const value = (await askProfile(ctx, question, true)).trim();
        rememberSensitive({ [key]: value }, ctx.secrets!);
        if (/[\x00-\x1f\x7f-\x9f\u2028\u2029]/u.test(value) || value && (key === "TELEGRAM_ALLOWED_USER_IDS" ? !/^[1-9]\d*(\s*,\s*[1-9]\d*)*$/.test(value) : /[\s'"#]/u.test(value)))
          throw new ProfileError("Invalid credential format (value omitted).");
        content = setEnvValue(content, key, value);
      }
    }
    // Prepare shared base before creating the bot leaf so any shared path failure never leaves a half-created bot behind.
    const verifyShared = guardProfileDirectory(sharedDir, fs, true);
    guardProfileDirectory(sharedSkillsDir, fs, true);
    writeExclusiveTextFile(sharedUserPath, renderSharedUserTemplate(), verifyShared, 0o600);
    verifyParent();
    fs.mkdirSync(profile.profileDir, { mode: 0o700 }); // exclusive: never reuse an existing leaf
    const verify = guardProfileDirectory(profile.profileDir);
    for (const directory of [profile.workspace, dirname(profile.stateFile)]) { verify(); fs.mkdirSync(directory, { mode: 0o700 }); }
    verify();
    const fd = fs.openSync(profile.envFile, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    try {
      const verifyFile = () => {
        verify();
        const a = fs.fstatSync(fd), b = fs.lstatSync(profile.envFile);
        if (!a.isFile() || !b.isFile() || b.isSymbolicLink() || a.nlink !== 1 || b.nlink !== 1 || a.ino !== b.ino || a.dev !== b.dev)
          throw new ProfileError("Profile .env changed while creating.");
      };
      verifyFile(); fs.fchmodSync(fd, 0o600); fs.writeFileSync(fd, content); fs.fsyncSync(fd); verifyFile();
    } finally { fs.closeSync(fd); }
    const verifyWorkspace = guardProfileDirectory(profile.workspace);
    writeExclusiveTextFile(resolve(profile.workspace, "BOT.md"), renderBotTemplate(name), verifyWorkspace, 0o600);
    ctx.stdout(`[OK] Created bot: ${name}\n  Role & boundaries: ${resolve(profile.workspace, "BOT.md")}\n  Shared user profile: ${sharedUserPath}\n  wanda -p ${name} doctor\n  wanda -p ${name} install`);
    return 0;
  }
  const verify = requireProfile(profile);
  // realpath equality + ancestor lstat ensure deletion cannot escape the physical bots root.
  if (fs.realpathSync(profile.profileDir) !== resolve(fs.realpathSync(resolve(wandaHome, BOTS_DIR_NAME)), name))
    throw new ProfileError("Unsafe profile removal path.");
  let removalEnv: NodeJS.ProcessEnv | undefined;
  try { removalEnv = readProfileEnv(profile, { secrets: ctx.secrets }); } catch { /* Removal does not need readable credentials. */ }
  const installed = profileServiceInstalled(profile);
  if (installed) {
    const binding = inspectServiceEnvBinding(profile);
    if (binding !== "matches") {
      throw new ProfileError(`Installed user service for ${name} does not clearly belong to bots/${name}; refusing to uninstall an unrelated, unknown, or legacy service.`);
    }
    if (!flags.includes("--force")) throw new ProfileError(`User service installed; run wanda -p ${name} uninstall first or use --force.`);
  }
  if (!flags.includes("--yes") && !flags.includes("-y")) {
    if (!ctx.isTTY) throw new ProfileError("Non-interactive profile removal requires --yes or -y.");
    if (await askProfile(ctx, `Type ${name} to confirm removal: `) !== name) throw new ProfileError("Profile removal cancelled.");
  }
  verify();
  if (profileServiceInstalled(profile)) {
    const binding = inspectServiceEnvBinding(profile);
    if (binding !== "matches") {
      throw new ProfileError(`Installed user service for ${name} does not clearly belong to bots/${name}; refusing to uninstall an unrelated, unknown, or legacy service.`);
    }
    if (!flags.includes("--force")) throw new ProfileError("Service installation changed; uninstall first or use --force.");
    const result = await profileService("uninstall", [], ctx, profile);
    ctx.stdout(result.output);
    if (result.exitCode) return result.exitCode;
  }
  verify();
  // Custom state may live outside the profile: inspect only, never mkdir/acquire there.
  const customState = removalEnv?.STATE_FILE?.trim();
  if (customState) {
    const paths = customState.startsWith("~") ? [expandPath(customState, ctx.home)]
      : [resolve(ctx.appRoot, customState), resolve(ctx.cwd, customState)];
    for (const path of new Set(paths)) if (path !== profile.stateFile) {
      const status = inspectInstanceLock(path);
      if (status === "occupied" || status === "unknown") throw new ProfileError("Custom profile state is running or its instance lock is unsafe; data retained.");
    }
  }
  // Hold the same exclusion as foreground/daemon startup across the deletion window.
  const status = inspectInstanceLock(profile.stateFile);
  if (status === "occupied" || status === "unknown") throw new ProfileError("Profile is running or its instance lock is unsafe; data retained.");
  let removalLock: InstanceLock;
  try { removalLock = acquireInstanceLock(profile.stateFile); }
  catch { throw new ProfileError("Profile instance lock unavailable; data retained."); }
  try {
    verify(); removalLock.verify();
    fs.rmSync(profile.profileDir, { recursive: true }); // Child symlinks are removed, never followed.
  } finally { removalLock.release(); }
  ctx.stdout(`[OK] Removed profile: ${name} (external directories retained)`);
  return 0;
}
async function runAll(command: string, args: string[], ctx: CliContext): Promise<number> {
  // Buffer the entire report, including discovery warnings and cross-profile checks.
  parseServiceArgs([command, ...args.filter(arg => arg !== "--all")]);
  if (!args.includes("--quiet-if-clean")) return runAllReport(command, args, ctx);
  const output: string[] = []; let hasWarnings = false;
  const code = await runAllReport(command, args.filter(arg => arg !== "--quiet-if-clean"), { ...ctx, stdout: text => output.push(text) }, () => { hasWarnings = true; });
  const report = output.join("\n");
  if (code === 0 && !hasWarnings && !/\[(?:WARN|FAIL)\]/.test(report)) ctx.jsonOutput!("[[NO_NOTIFY]]");
  else ctx.stdout(report);
  return code;
}
async function runAllReport(command: string, args: string[], ctx: CliContext, warning?: () => void): Promise<number> {
  if (!["status", "start", "stop", "restart", "doctor"].includes(command)) throw new ProfileError("--all is not supported for this command; operate on each profile individually.");
  if (args.filter(arg => arg === "--all").length !== 1 || args.some(arg => ["--env-file", "--label", "--log-file"].includes(arg)))
    throw new ProfileError("--all cannot be combined with target overrides or duplicate --all.");
  const flags = args.filter(arg => arg !== "--all");
  parseServiceArgs([command, ...flags]);
  const found = profilesFor(ctx);
  if (found.warnings.length) warning?.();
  for (const message of found.warnings) ctx.stdout(message);
  if (!found.profiles.length) {
    ctx.stdout("No bots initialized. Run wanda init or wanda bot create <name>.");
    return command === "doctor" ? 1 : 0;
  }
  let sharedCtx = ctx;
  if (command === "doctor" && !flags.includes("--dry-run")) {
    // Share one Telegram API probe across all profiles in a single `doctor --all` run so silent drops
    // cannot multiply timeouts across profiles and trip the Cron preflight deadline.
    const baseCheck = ctx.serviceDependencies?.checkTelegramReachable
      ?? (!ctx.serviceDependencies?.run ? () => probeTelegramApi() : undefined);
    if (baseCheck) {
      let cached: Promise<TelegramProbeOutcome> | undefined;
      const checkTelegramReachable = () => (cached ??= Promise.resolve().then(baseCheck).catch(() => "unreachable" as const));
      sharedCtx = { ...ctx, serviceDependencies: { ...ctx.serviceDependencies, checkTelegramReachable } };
    }
  }
  let failed = 0, skipped = 0;
  for (const profile of found.profiles) {
    ctx.stdout(`=== profile: ${profile.name} ===`);
    try {
      if (["start", "stop", "restart"].includes(command) && !profileServiceInstalled(profile)) {
        ctx.stdout("[SKIP] User service not installed"); skipped++; continue;
      }
      const result = await profileService(command, flags, sharedCtx, profile);
      if (result.hasWarnings) warning?.();
      ctx.stdout(result.output);
      if (result.exitCode) failed++;
    } catch {
      ctx.stdout("[FAIL] Cannot inspect profile service (details suppressed)."); failed++;
    }
  }
  let conflicts = 0;
  if (command === "doctor") {
    ctx.stdout("=== cross-profile checks ===");
    const result = checkCrossProfileConflicts(found.profiles, profileDeps(ctx));
    ctx.stdout(result.output); conflicts = result.exitCode;
  }
  ctx.stdout(`Summary: ${found.profiles.length} profiles, ${failed} failed, ${skipped} skipped; cross-profile failures: ${conflicts}`);
  return failed || conflicts ? 1 : 0;
}

async function runUpdate(args: string[], ctx: CliContext): Promise<number> {
  const passThrough: string[] = [];
  let noRestart = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--no-restart") { noRestart = true; continue; }
    if (arg === "--from-source") { passThrough.push(arg); continue; }
    if (arg === "--version" || arg === "--local") {
      const value = args[++i];
      if (!value || value.startsWith("--")) { ctx.stderr(`[FAIL] Missing value for ${arg}.`); return 1; }
      passThrough.push(arg, value);
      continue;
    }
    ctx.stderr(`[FAIL] Unknown option for update: ${arg}`);
    return 1;
  }
  const installer = resolve(ctx.appRoot, "install.sh");
  if (!fs.existsSync(installer)) {
    ctx.stderr("[FAIL] install.sh not found in app directory. Re-run the remote installer instead.");
    return 1;
  }
  try { guardProfileDirectory(resolveWandaHome(ctx.env, ctx.home)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  const found = profilesFor(ctx), running: ProfileLayout[] = [];
  for (const warning of found.warnings) ctx.stdout(warning);
  for (const profile of found.profiles) {
    if (profileServiceInstalled(profile) && (await profileService("status", [], ctx, profile)).exitCode === 0) running.push(profile);
  }
  const env = { ...ctx.env, WANDA_HOME: resolveWandaHome(ctx.env, ctx.home) };
  let status: number;
  if (ctx.executeInstaller) status = ctx.executeInstaller(installer, ["--update", ...passThrough], env);
  else {
    ctx.stdout("Updating shared runtime (profiles and user data are preserved)...");
    const result = spawnSync("bash", [installer, "--update", ...passThrough], { stdio: ["inherit", "pipe", "pipe"], encoding: "utf8", env, maxBuffer: 16 * 1024 * 1024 });
    if (result.stdout) ctx.stdout(result.stdout.trimEnd());
    if (result.stderr) ctx.stderr(result.stderr.trimEnd());
    status = result.status ?? 1;
  }
  if (status !== 0) return status;
  const failed: string[] = [];
  if (!noRestart) for (const profile of running) {
    ctx.stdout(`=== profile: ${profile.name} ===`);
    const result = await profileService("restart", [], ctx, profile);
    ctx.stdout(result.output);
    if (result.exitCode) failed.push(profile.name);
  }
  if (failed.length) ctx.stderr(`[FAIL] Rolling restart failed: ${failed.join(", ")}`);
  return failed.length ? 1 : 0;
}

const versionCommands = new Set(["version", "-v", "--version"]);
const brainCommands = new Set(["skills", "memory", "history", "review", "brain-context", "run", "acp-proxy"]);
const allCommands = new Set(["status", "doctor", "start", "stop", "restart", "paseo"]);

function helpRequested(options: string[]): boolean {
  return options.includes("--help") || options.includes("-h");
}

function applyRuntimeDefault(ctx: CliContext, route: RuntimeBotRouting | undefined, command: string, options: string[]): void {
  if (command !== "acp-proxy" && helpRequested(options)) return;
  const version = versionCommands.has(command);
  const service = SERVICE_COMMANDS.has(command) || command === "paseo" || command === "init";
  if (!version && !service && !brainCommands.has(command)) return;
  if (allCommands.has(command) && options.includes("--all")) return;
  if (command === "acp-proxy" && (!options.includes("acp") || ctx.env.AGY_BOT_ENV_FILE?.trim())) return;
  const selector = options.find(arg => arg === "--env-file" || arg.startsWith("--env-file="));
  if (selector) {
    if (!version) return;
    const file = selector === "--env-file" ? options[options.indexOf(selector) + 1] : selector.slice("--env-file=".length);
    if (!file || file.startsWith("--")) throw new ProfileError("Missing --env-file path.");
    ctx.env.WANDA_ENV_FILE = file;
  }
  if (ctx.env.WANDA_ENV_FILE?.trim()) {
    const file = resolveEnvFile(undefined, ctx.appRoot, ctx.env, ctx.home, ctx.cwd);
    // init may create this file; service recovery and inspection must work after its deletion.
    if (brainCommands.has(command) && !fs.existsSync(file)) throw new ProfileError("Selected WANDA_ENV_FILE is missing.");
    ctx.env.WANDA_ENV_FILE = file;
    return;
  }
  delete ctx.env.WANDA_ENV_FILE;
  if (!route) return;
  if (route.kind === "unresolved") {
    if (version) { ctx.unbound = true; return; }
    throw new ProfileError("Runtime Bot is unbound. Specify -p <name> or --env-file <path> explicitly.");
  }
  if (service && route.kind !== "profile")
    throw new ProfileError("No service is bound to this env file. Specify -p <name> explicitly.");
  const launch = loadRuntimeLaunch(route, ctx.env, ctx.home);
  rememberSensitive(launch.env, ctx.secrets!);
  ctx.runtimeLaunch = launch;
  if (route.wandaHome) ctx.env.WANDA_HOME = route.wandaHome;
  if (route.kind === "profile")
    ctx.profile = resolveProfileLayout(route.wandaHome, route.profile, profileDeps(ctx).platform, ctx.home);
}

export async function runCli(argv: string[], overrides: Partial<CliContext> = {}): Promise<number> {
  const appRoot = overrides.appRoot ?? fileURLToPath(new URL("..", import.meta.url));
  const ctx: CliContext = {
    appRoot,
    home: homedir(),
    cwd: process.cwd(),
    env: process.env,
    isTTY: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    stdout: text => console.log(text),
    stderr: text => console.error(text),
    ...overrides,
  };
  ctx.env = { ...ctx.env };
  const route = decodeRuntimeRouting(ctx.env.WANDA_RUNTIME_ROUTE);
  delete ctx.env.WANDA_RUNTIME_ROUTE;
  if (ctx.env.WANDA_HOME?.trim()) ctx.env.WANDA_HOME = resolveWandaHome(ctx.env, ctx.home, ctx.cwd);
  ctx.secrets = new Set<string>();
  rememberSensitive(ctx.env, ctx.secrets);
  const stdout = ctx.stdout, stderr = ctx.stderr;
  ctx.jsonOutput = stdout;
  ctx.stdout = text => stdout(redactProfileOutput(text, ctx.secrets!));
  ctx.stderr = text => stderr(redactProfileOutput(text, ctx.secrets!));
  try {
    let explicit: string | undefined;
    argv = [...argv];
    while (argv[0] === "-p" || argv[0] === "--profile" || argv[0]?.startsWith("--profile=") ||
      argv[0] === "-b" || argv[0] === "--bot" || argv[0]?.startsWith("--bot=")) {
      const flag = argv.shift()!;
      if (explicit !== undefined) throw new ProfileError("Duplicate profile selector.");
      explicit = flag.startsWith("--profile=") ? flag.slice("--profile=".length)
        : flag.startsWith("--bot=") ? flag.slice("--bot=".length) : argv.shift();
      if (!explicit || explicit.startsWith("-")) throw new ProfileError("Missing profile name.");
    }
    if (argv[0] === "mcp" || argv[0] === "acp-proxy" || argv[0] === "brain-context") setLogStream("stderr");
    if (argv[0] === "mcp") {
      if (explicit !== undefined) throw new ProfileError("wanda mcp rejects -p/--profile; configure brain environment explicitly (no .env).");
      // WANDA_PROFILE/WANDA_BOT must never cause MCP to discover bots or load a dotenv file.
      delete ctx.env.WANDA_PROFILE;
      delete ctx.env.WANDA_BOT;
    } else if (argv[0] === "profile" || argv[0] === "bot") {
      if (explicit !== undefined) throw new ProfileError("Profile lifecycle commands do not accept -p/--profile.");
    } else if (argv[0] === "update") {
      if (explicit !== undefined) throw new ProfileError("update operates on the shared runtime and all previously running profiles; it cannot accept -p/--profile.");
      // An ambient selector must neither scope the update nor load that profile's dotenv.
      delete ctx.env.WANDA_PROFILE;
      delete ctx.env.WANDA_BOT;
    } else {
      const selected = explicit || ctx.env.WANDA_PROFILE?.trim() || ctx.env.WANDA_BOT?.trim();
      const endOfOptions = argv.indexOf("--");
      const options = endOfOptions < 0 ? argv : argv.slice(0, endOfOptions);
      const command = (argv[0] === "gateway" || argv[0] === "service" ? argv[1] : argv[0]) ?? "";
      if (selected) {
        if (options.some(arg => arg === "--env-file" || arg.startsWith("--env-file=")))
          throw new ProfileError("Profile selection cannot be combined with --env-file.");
        if (SERVICE_COMMANDS.has(command) && options.includes("--all"))
          throw new ProfileError("Profile selection cannot be combined with service --all.");
        if (command === "paseo" && options.includes("--all"))
          throw new ProfileError("Profile selection cannot be combined with paseo --all.");
        ctx.profile = resolveProfileLayout(resolveWandaHome(ctx.env, ctx.home), selected, profileDeps(ctx).platform, ctx.home);
        if (selected !== "default") requireProfile(ctx.profile);
        else if (fs.existsSync(ctx.profile.profileDir)) guardProfileDirectory(ctx.profile.profileDir);
        try { if (command !== "run") readProfileEnv(ctx.profile, { secrets: ctx.secrets }); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
        ctx.env.WANDA_ENV_FILE = ctx.profile.envFile;
        ctx.env.WANDA_PROFILE = selected;
      } else applyRuntimeDefault(ctx, route, command, options);
    }
    return await executeCli(argv, ctx);
  } catch (error) {
    ctx.stderr("[FAIL] " + (error instanceof ProfileError ? error.message : "Profile operation failed (details suppressed to protect credentials)."));
    return 1;
  }
}

async function executeCli(argv: string[], ctx: CliContext): Promise<number> {
  const version = readWandaVersion(ctx.appRoot);
  const [rawCommand, ...rest] = argv;
  const actualCommand = rawCommand === "gateway" || rawCommand === "service" ? rest[0] : rawCommand;
  // Only Wanda-owned options are subject to this gate. After -- they are literal
  // arguments; acp-proxy owns its parsing and forwards backend options unchanged.
  const endOfOptions = argv.indexOf("--");
  const options = endOfOptions < 0 ? argv : argv.slice(0, endOfOptions);
  if (rawCommand !== "acp-proxy" && options.includes("--quiet-if-clean") && actualCommand !== "doctor" && !(rawCommand === "skills" && rest[0] === "audit")) {
    ctx.stderr("[FAIL] --quiet-if-clean is only supported for doctor or skills audit."); return 1;
  }
  const help = rawCommand !== "acp-proxy" && helpRequested(options);
  if (!rawCommand || rawCommand === "help" || rawCommand === "-h" || rawCommand === "--help" ||
    (help && (SERVICE_COMMANDS.has(actualCommand ?? "") || rawCommand === "run" || rawCommand === "init" || versionCommands.has(rawCommand)))) {
    ctx.stdout(helpText(version));
    return 0;
  }
  if (versionCommands.has(rawCommand)) {
    const wandaHome = resolveWandaHome(ctx.env, ctx.home);
    ctx.stdout(`wanda ${version}`);
    ctx.stdout(`app: ${resolve(ctx.appRoot)}`);
    if (ctx.unbound) { ctx.stdout("runtime: unbound (unresolved)"); return 0; }
    if (!ctx.runtimeLaunch || ctx.profile) ctx.stdout(`home: ${wandaHome}`);
    if (ctx.profile) ctx.stdout(`profile: ${ctx.profile.name}`);
    ctx.stdout(`env: ${ctx.runtimeLaunch?.source?.envFile ?? resolveEnvFile(undefined, ctx.appRoot, ctx.env, ctx.home, ctx.cwd)}`);
    return 0;
  }

  let command = rawCommand;
  let args = rest;
  if (command === "gateway" || command === "service") {
    if (!args.length || !SERVICE_COMMANDS.has(args[0]!)) {
      ctx.stderr(`[FAIL] Expected service command after "${command}": doctor, install, uninstall, start, stop, restart, status or logs.`);
      return 1;
    }
    [command, ...args] = args as [string, ...string[]];
  }

  if (command === "profile" || command === "bot") return runProfiles(args, ctx);

  if (SERVICE_COMMANDS.has(command)) {
    if (options.includes("--all")) return runAll(command, args, ctx);
    const normalized = command === "logs" ? normalizeLogFlags(args) : args;
    const result = await runService([command, ...normalized], serviceDeps(ctx));
    // A fixed protocol marker is not user data and must stay byte-exact after redaction.
    if (command === "doctor" && args.includes("--quiet-if-clean") && result.exitCode === 0 && !result.hasWarnings && result.output === "[[NO_NOTIFY]]") ctx.jsonOutput!("[[NO_NOTIFY]]");
    else ctx.stdout(result.output);
    return result.exitCode;
  }

  if (command === "init") {
    try { return await runInit(args, ctx); }
    catch (error) { ctx.stderr(`[FAIL] ${error instanceof ProfileError ? error.message : "Initialization failed (details suppressed)."}`); return 1; }
  }

  if (command === "update") {
    return await runUpdate(args, ctx);
  }

  if (command === "paseo") {
    const { parsePaseoArgs, runPaseoCommand, formatPaseoResult, PASEO_USAGE } = await import("./ops/paseo.js");
    if (!args.length || help) {
      ctx.stdout(PASEO_USAGE);
      return 0;
    }
    let parsed;
    try { parsed = parsePaseoArgs(args); }
    catch { ctx.stderr(PASEO_USAGE); return 1; }
    try {
      const result = runPaseoCommand(parsed, {
        home: ctx.home,
        appRoot: ctx.appRoot,
        env: ctx.env,
        platform: profileDeps(ctx).platform,
        wandaHome: resolveWandaHome(ctx.env, ctx.home),
        selectedProfile: ctx.profile,
        wandaBinary: ctx.wandaBinary,
        execPaseo: ctx.execPaseo,
      });
      if (parsed.json) ctx.jsonOutput!(JSON.stringify(result));
      else ctx.stdout(formatPaseoResult(result));
      return result.exitCode;
    } catch (error) {
      if (error instanceof ProfileError) {
        ctx.stderr(`[FAIL] ${error.message}`);
        return 1;
      }
      ctx.stderr("[FAIL] Paseo configuration sync failed (details omitted).");
      return 1;
    }
  }

  if (command === "brain-context") {
    setLogStream("stderr");
    const usage = "Usage: wanda [-p <name>] brain-context [--cwd <path>] [--env-file <path>] [--json]";
    if (help) { ctx.stdout(usage); return 0; }
    let json = false, envFile: string | undefined, sessionCwd: string | undefined;
    const seen = new Set<string>();
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      if (seen.has(arg)) { ctx.stderr(usage); return 1; }
      seen.add(arg);
      if (arg === "--json") { json = true; continue; }
      if (arg === "--cwd" || arg === "--env-file") {
        const value = args[++i];
        if (!value || value.startsWith("--")) { ctx.stderr(usage); return 1; }
        if (arg === "--cwd") sessionCwd = expandPath(value, ctx.home);
        else envFile = value;
        continue;
      }
      ctx.stderr(usage); return 1;
    }
    try {
      const { config, options } = loadCliBrainConfig(ctx, envFile);
      const { seedSkillManager } = await import("./bridge/skills/skills.js");
      if (config.autoSeedSkillManager) {
        try { seedSkillManager(options); } catch { log("skill_seed_failed"); }
      }
      const { buildSessionInstructions } = await import("./bridge/session/instructions.js");
      const { buildBrainMcp } = await import("./backend/brain-mcp.js");
      const built = buildSessionInstructions({
        ...options,
        sessionCwd: sessionCwd ?? ctx.cwd,
        channel: "acp",
      });
      const rawMcp = buildBrainMcp(config);
      const mcpServer = rawMcp
        ? {
            name: rawMcp.name,
            type: "stdio" as const,
            command: rawMcp.command,
            args: rawMcp.args,
            env: Object.fromEntries(rawMcp.env.map(({ name, value }) => [name, value])),
          }
        : null;
      const redactedInstructions = redactProfileOutput(built.text, ctx.secrets!);
      const payload = {
        profile: ctx.profile?.name ?? "default",
        defaultCwd: canonicalPath(config.defaultCwd),
        historyArchiveEnabled: config.historyArchiveEnabled,
        mcpEnabled: config.mcpEnabled,
        proxySource: config.proxySource,
        instructions: redactedInstructions,
        mcpServer,
      };
      if (json) ctx.jsonOutput!(JSON.stringify(payload));
      else ctx.stdout(redactedInstructions);
      return 0;
    } catch { ctx.stderr("Brain context configuration/read failed (details omitted)."); return 1; }
  }

  if (command === "history") {
    const {
      parseHistoryArgs, parseHistoryAppendArgs, parseHistoryAppendPayload,
      formatHistoryResult, HISTORY_USAGE,
    } = await import("./bridge/memory/history-cli.js");
    if (help) { ctx.stdout(HISTORY_USAGE); return 0; }
    if (args[0] === "index") {
      try {
        const rest = args.slice(1), force = rest.includes("--rebuild");
        if (force) rest.splice(rest.indexOf("--rebuild"), 1);
        if (rest.length && (rest.length !== 2 || rest[0] !== "--env-file" || !rest[1] || rest[1].startsWith("--"))) throw new Error();
        const { options } = loadCliBrainConfig(ctx, rest[1]);
        const { syncHistoryIndex } = await import("./bridge/memory/history-index.js");
        if (!syncHistoryIndex(options, force)) throw new Error();
        ctx.stdout("History index updated.");
        return 0;
      } catch { ctx.stderr("History index maintenance unavailable (details omitted)."); return 1; }
    }
    if (args[0] === "append") {
      setLogStream("stderr");
      let appendArgs;
      try { appendArgs = parseHistoryAppendArgs(args); }
      catch { ctx.stderr(HISTORY_USAGE); return 1; }
      try {
        const raw = await readStdinText(ctx, 512 * 1024);
        const payload = parseHistoryAppendPayload(raw);
        const { config, options } = loadCliBrainConfig(ctx, appendArgs.envFile);
        if (payload.expectedDefaultCwd && canonicalPath(config.defaultCwd) !== payload.expectedDefaultCwd) {
          const out = { kind: "error", status: "target_mismatch" };
          if (appendArgs.json) ctx.jsonOutput!(JSON.stringify(out));
          else ctx.stderr("History append skipped: target brain directory mismatch.");
          return 1;
        }
        const { appendHistoryChecked } = await import("./bridge/memory/history.js");
        const result = appendHistoryChecked(options, {
          role: payload.role,
          kind: payload.kind,
          origin: payload.origin,
          chatKey: payload.chatKey ?? config.proxySource,
          sessionId: payload.sessionId,
          cwd: payload.cwd,
          text: payload.text,
          idempotencyKey: payload.idempotencyKey,
        });
        const out = { kind: result.status === "failed" ? "error" : "ok", ...result };
        if (appendArgs.json) ctx.jsonOutput!(JSON.stringify(out));
        else ctx.stdout(`History append: ${result.status}`);
        return result.status === "failed" ? 1 : 0;
      } catch { ctx.stderr("History append failed (details omitted)."); return 1; }
    }
    let parsed;
    try { parsed = parseHistoryArgs(args); }
    catch { ctx.stderr(HISTORY_USAGE); return 1; }
    try {
      const { options } = loadCliBrainConfig(ctx, parsed.envFile);
      const { queryHistory } = await import("./bridge/memory/history-query.js");
      const result = queryHistory(options, parsed.input);
      ctx.stdout(parsed.json ? JSON.stringify(result) : formatHistoryResult(result));
      return result.kind === "error" ? 1 : 0;
    } catch { ctx.stderr("History configuration/read failed (details omitted)."); return 1; }
  }

  if (command === "memory") {
    const { parseMemoryArgs, formatMemoryResult, MEMORY_USAGE } = await import("./bridge/memory/cli.js");
    if (help) { ctx.stdout(MEMORY_USAGE); return 0; }
    let parsed;
    try { parsed = parseMemoryArgs(args); }
    catch { ctx.stderr(MEMORY_USAGE); return 1; }
    try {
      const { options } = loadCliBrainConfig(ctx, parsed.envFile);
      const { memoryRead, memoryWrite, memoryRestore } = await import("./bridge/memory/store.js");
      let result;
      if (parsed.action === "read") result = memoryRead(options, parsed.topic);
      else if (parsed.action === "write") result = memoryWrite(options, parsed.input);
      else if (parsed.action === "topics") {
        const { listTopicMemories } = await import("./bridge/memory/topics.js");
        const listed = listTopicMemories(options);
        result = { kind: "ok" as const, ...listed };
      } else if (parsed.action === "backups") {
        const { listMemoryBackups } = await import("./bridge/memory/backups.js");
        result = listMemoryBackups(options, parsed.topic);
      } else {
        result = memoryRestore(options, parsed.backupId, parsed.yes);
      }
      ctx.stdout(parsed.json ? JSON.stringify(result) : formatMemoryResult(result));
      return result.kind === "error" ? 1 : 0;
    } catch { ctx.stderr("Memory configuration/read/write failed (details omitted)."); return 1; }
  }

  if (command === "review") {
    const { parseReviewArgs, executeReviewArgs, formatReviewResult, REVIEW_USAGE } = await import("./bridge/review/cli.js");
    if (help) { ctx.stdout(REVIEW_USAGE); return 0; }
    let parsed;
    try { parsed = parseReviewArgs(args); } catch { ctx.stderr(REVIEW_USAGE); return 1; }
    try {
      const { env, options } = loadCliBrainConfig(ctx, parsed.envFile);
      const { ReviewService } = await import("./bridge/review/review.js");
      const service = new ReviewService(options, { env });
      const result = await executeReviewArgs(service, parsed);
      ctx.stdout(parsed.json ? JSON.stringify(result) : formatReviewResult(result));
      return result.kind === "error" ? 1 : 0;
    } catch { ctx.stderr("Review configuration/read/write failed (details omitted)."); return 1; }
  }

  if (command === "skills") {
    const { parseSkillsArgs, executeSkillsArgs, formatSkillsCliResult, SKILLS_USAGE } = await import("./bridge/skills/cli.js");
    if (help) { ctx.stdout(SKILLS_USAGE); return 0; }
    let parsed;
    try { parsed = parseSkillsArgs(args); } catch { ctx.stderr(SKILLS_USAGE); return 1; }
    try {
      const { env, options } = loadCliBrainConfig(ctx, parsed.envFile);
      if (parsed.action === "audit") {
        const { auditBotSkills, formatSkillAuditReport } = await import("./bridge/skills/audit.js");
        const report = auditBotSkills(options, parsed);
        ctx.stdout(parsed.json ? JSON.stringify(report) : formatSkillAuditReport(report, env.BOT_LOCALE === "zh" ? "zh" : "en", parsed));
        return 0;
      }
      const { SkillProposalService } = await import("./bridge/skills/proposals.js");
      const service = new SkillProposalService(options);
      const result = executeSkillsArgs(service, parsed);
      ctx.stdout(parsed.json ? JSON.stringify(result) : formatSkillsCliResult(result));
      return result.kind === "error" ? 1 : 0;
    } catch { ctx.stderr("Skills configuration/read/write failed (details omitted)."); return 1; }
  }

  if (command === "mcp") {
    setLogStream("stderr");
    if (args.length) { ctx.stderr("wanda mcp accepts no arguments; configure brain environment explicitly."); return 1; }
    const startMcp = ctx.startMcp ?? (await import("./mcp/entry.js")).startMcp;
    try { await startMcp(ctx.env); return 0; }
    catch { ctx.stderr("wanda_mcp_failed"); return 1; }
  }

  if (command === "run") {
    let explicitEnv: string | undefined;
    for (let i = 0; i < args.length; i++) {
      if (args[i] === "--env-file") {
        const value = args[++i];
        if (!value || value.startsWith("--")) { ctx.stderr("[FAIL] Missing --env-file path."); return 1; }
        explicitEnv = value;
      } else {
        ctx.stderr(`[FAIL] Unknown option for run: ${args[i]}`);
        return 1;
      }
    }
    const launch = loadCliLaunch(ctx, explicitEnv);
    rememberSensitive(launch.env, ctx.secrets!);
    const { env } = launch;
    // Explicit foreground invocation is a human recovery action, unlike the daemon entry.
    const stateFile = expandPath(env.STATE_FILE ?? "~/.wanda/state/state.json", ctx.home);
    const status = inspectInstanceLock(stateFile);
    if (status === "occupied" || status === "unknown") {
      ctx.stderr("[FAIL] Instance already running or lock unsafe; restart guard retained."); return 1;
    }
    let lock: InstanceLock;
    try { lock = acquireInstanceLock(stateFile); }
    catch { ctx.stderr("[FAIL] Instance lock unavailable; restart guard retained."); return 1; }
    try {
      new RestartGuard(stateFile).reset();
      if (ctx.runForeground) { await ctx.runForeground(env); return 0; }
      const { main } = await import("./index.js");
      return await main(lock, launch);
    } finally { lock.release(); }
  }

  if (command === "acp-proxy") {
    setLogStream("stderr");
    const endOfOptions = args.indexOf("--");
    const hasEnvArg = (endOfOptions < 0 ? args : args.slice(0, endOfOptions)).some(arg => arg === "--env-file" || arg.startsWith("--env-file="));
    const proxyEnv: NodeJS.ProcessEnv = { ...ctx.env };
    if (ctx.runtimeLaunch) proxyEnv.WANDA_ENV_FILE = ctx.runtimeLaunch.source!.envFile;
    else if (!hasEnvArg && !proxyEnv.WANDA_ENV_FILE?.trim() && !proxyEnv.AGY_BOT_ENV_FILE?.trim()) {
      const candidate = resolveEnvFile(undefined, ctx.appRoot, ctx.env, ctx.home, ctx.cwd);
      if (fs.existsSync(candidate)) proxyEnv.WANDA_ENV_FILE = candidate;
    }
    const runProxy = ctx.runProxy ?? (await import("./backend/agy/proxy.js")).runProxy;
    try {
      const result = await runProxy(args, proxyEnv, ctx.runtimeLaunch);
      if (result.signal) { process.kill(process.pid, result.signal); return 1; }
      return result.code ?? 1;
    } catch {
      log("startup_failed");
      return 1;
    }
  }

  ctx.stderr(`[FAIL] Unknown command: ${rawCommand}. Run "wanda help" for usage.`);
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  void runCli(process.argv.slice(2)).then(code => {
    process.exitCode = code;
  }).catch(() => {
    log("startup_failed");
    process.exitCode = 1;
  });
}
