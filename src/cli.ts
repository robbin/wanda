#!/usr/bin/env node
import * as fs from "node:fs";
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseEnv } from "node:util";
import { canonicalPath, expandPath, loadBrainConfig } from "./config.js";
import { runService, createDependencies } from "./ops/service.js";
import { log, setLogStream } from "./logger.js";

const SERVICE_COMMANDS = new Set(["doctor", "install", "uninstall", "start", "stop", "restart", "status", "logs"]);
const DEFAULT_ENV_TEMPLATE = `TELEGRAM_BOT_TOKEN=
TELEGRAM_ALLOWED_USER_IDS=
BOT_LOCALE=auto
DEFAULT_CWD=~/.wanda/workspace
STATE_FILE=~/.wanda/state/state.json
AGY_BINARY=agy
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
}

export function resolveWandaHome(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  const raw = env.WANDA_HOME?.trim();
  return raw ? expandPath(raw, home) : resolve(home, ".wanda");
}

export function resolveEnvFile(explicit: string | undefined, appRoot: string, env: NodeJS.ProcessEnv, home: string, cwd: string): string {
  const expand = (p: string) => resolve(cwd, expandPath(p, home));
  if (explicit) return expand(explicit);
  if (env.WANDA_ENV_FILE?.trim()) return expand(env.WANDA_ENV_FILE.trim());
  const wandaHome = resolveWandaHome(env, home);
  const homeEnv = resolve(wandaHome, ".env");
  const repoEnv = resolve(appRoot, ".env");
  if (canonicalPath(appRoot) === canonicalPath(resolve(wandaHome, "app"))) return homeEnv;
  if (fs.existsSync(repoEnv)) return repoEnv;
  if (fs.existsSync(homeEnv)) return homeEnv;
  return homeEnv;
}

function readPackageVersion(appRoot: string): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(resolve(appRoot, "package.json"), "utf8")) as { version?: unknown };
    return typeof pkg.version === "string" ? pkg.version : "0.0.0";
  } catch { return "0.0.0"; }
}

function helpText(version: string): string {
  return `Wanda ${version} — local shared-brain Telegram bridge and ACP proxy for agy

Usage:
  wanda <command> [options]

Setup & Runtime:
  init [--env-file <path>] [--force] [--non-interactive]
                               Initialize ~/.wanda directories and .env (0600)
  run [--env-file <path>]      Run Wanda in the foreground
  acp-proxy [args...]          Run the shared-brain ACP proxy (passes args to agy)
  history search|scroll|sessions [options]
                               Read archived history (--json, --env-file supported)
  memory read|write [options]   Cooperative MEMORY.md maintenance (--json, --env-file supported)
  review run|list|show|approve|reject [options]
                               Manual incremental review and pending proposals (--json, --env-file)
  skills propose|proposals|show|approve|reject|history|rollback|audit [options]
                               Skill proposals, approval, history, rollback and read-only audit (--stdin, --all, --limit, --json, --env-file)
  mcp                          Brain stdio MCP; explicit brain environment only (no .env)
  update [--version <tag>] [--from-source] [--local <dir>] [--no-restart]
                               Update ~/.wanda/app in place (keeps .env, state, workspace)

Service Management (also available as: wanda gateway <cmd> / wanda service <cmd>):
  doctor                       Check Node >= 24, .env, isolation, agy and service status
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

function loadEnvIntoProcess(envFile: string, target: NodeJS.ProcessEnv): void {
  if (!fs.existsSync(envFile)) return;
  const parsed = parseEnv(fs.readFileSync(envFile, "utf8"));
  for (const [key, value] of Object.entries(parsed)) {
    if (target[key] === undefined) target[key] = value;
  }
}

function setEnvValue(template: string, key: string, value: string): string {
  const line = `${key}=${value}`;
  const pattern = new RegExp(`^${key}=.*$`, "m");
  return pattern.test(template) ? template.replace(pattern, line) : template.trimEnd() + "\n" + line + "\n";
}

function writeSecretEnvFile(target: string, content: string, force: boolean): void {
  fs.mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  if (fs.existsSync(target)) {
    const stat = fs.lstatSync(target);
    if (stat.isSymbolicLink() || !stat.isFile()) throw new Error("Refusing to write to a symlink or non-file .env path.");
    if (!force) throw new Error(`.env already exists at ${target} (use --force to overwrite).`);
  }
  const fd = fs.openSync(target, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_NOFOLLOW, 0o600);
  try {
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
  const wandaHome = resolveWandaHome(ctx.env, ctx.home);
  const workspace = resolve(wandaHome, "workspace");
  const stateDir = resolve(wandaHome, "state");
  const envFile = explicitEnv ? resolve(ctx.cwd, expandPath(explicitEnv, ctx.home)) : resolve(wandaHome, ".env");

  fs.mkdirSync(wandaHome, { recursive: true, mode: 0o700 });
  fs.mkdirSync(workspace, { recursive: true, mode: 0o700 });
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });

  const exists = fs.existsSync(envFile);
  if (exists && !force) {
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
    const ask = ctx.prompt ?? (async (question: string) => {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try { return await rl.question(question); } finally { rl.close(); }
    });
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
    ctx.stdout("  1. Run: wanda doctor");
    ctx.stdout("  2. Run: wanda install");
    return 0;
  }

  const examplePath = resolve(ctx.appRoot, ".env.example");
  let content = fs.existsSync(examplePath) ? fs.readFileSync(examplePath, "utf8") : DEFAULT_ENV_TEMPLATE;
  if (wandaHome !== resolve(ctx.home, ".wanda")) {
    content = setEnvValue(content, "DEFAULT_CWD", workspace);
    content = setEnvValue(content, "STATE_FILE", resolve(stateDir, "state.json"));
  }

  if (!nonInteractive) {
    const ask = ctx.prompt ?? (async (question: string) => {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try { return await rl.question(question); } finally { rl.close(); }
    });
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
  ctx.stdout("  2. Run: wanda doctor");
  ctx.stdout("  3. Run: wanda install");
  return 0;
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
  const result = spawnSync("bash", [installer, "--update", ...passThrough], {
    stdio: "inherit",
    env: { ...ctx.env, WANDA_HOME: resolveWandaHome(ctx.env, ctx.home) },
  });
  if (result.status !== 0) return result.status ?? 1;

  if (!noRestart) {
    const status = await runService(["status"], createDependencies({ repoRoot: ctx.appRoot, home: ctx.home, cwd: ctx.cwd, env: ctx.env }));
    if (status.exitCode === 0) {
      const restarted = await runService(["restart"], createDependencies({ repoRoot: ctx.appRoot, home: ctx.home, cwd: ctx.cwd, env: ctx.env }));
      ctx.stdout(restarted.output);
      return restarted.exitCode;
    }
  }
  return 0;
}

export async function runCli(argv: string[], overrides: Partial<CliContext> = {}): Promise<number> {
  if (argv[0] === "mcp" || argv[0] === "acp-proxy") setLogStream("stderr");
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
  const version = readPackageVersion(ctx.appRoot);
  const [rawCommand, ...rest] = argv;
  if (!rawCommand || rawCommand === "help" || rawCommand === "-h" || rawCommand === "--help") {
    ctx.stdout(helpText(version));
    return 0;
  }
  if (rawCommand === "version" || rawCommand === "-v" || rawCommand === "--version") {
    const wandaHome = resolveWandaHome(ctx.env, ctx.home);
    ctx.stdout(`wanda ${version}`);
    ctx.stdout(`app: ${resolve(ctx.appRoot)}`);
    ctx.stdout(`home: ${wandaHome}`);
    ctx.stdout(`env: ${resolveEnvFile(undefined, ctx.appRoot, ctx.env, ctx.home, ctx.cwd)}`);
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

  if (SERVICE_COMMANDS.has(command)) {
    const normalized = command === "logs" ? normalizeLogFlags(args) : args;
    const result = await runService([command, ...normalized], createDependencies({
      repoRoot: ctx.appRoot, home: ctx.home, cwd: ctx.cwd, env: ctx.env,
    }));
    ctx.stdout(result.output);
    return result.exitCode;
  }

  if (command === "init") {
    try { return await runInit(args, ctx); }
    catch (error) { ctx.stderr(`[FAIL] ${(error as Error).message}`); return 1; }
  }

  if (command === "update") {
    return await runUpdate(args, ctx);
  }

  if (command === "history") {
    const { parseHistoryArgs, formatHistoryResult, HISTORY_USAGE } = await import("./bridge/history-cli.js");
    if (args.includes("--help")) { ctx.stdout(HISTORY_USAGE); return 0; }
    let parsed;
    try { parsed = parseHistoryArgs(args); }
    catch { ctx.stderr(HISTORY_USAGE); return 1; }
    try {
      const env = { ...ctx.env };
      const file = resolveEnvFile(parsed.envFile, ctx.appRoot, env, ctx.home, ctx.cwd);
      if (parsed.envFile && !fs.existsSync(file)) throw new Error();
      loadEnvIntoProcess(file, env); // CLI only; never mutate the caller environment.
      const config = loadBrainConfig(env, ctx.home, { readOnly: true });
      const { queryHistory } = await import("./bridge/history-query.js");
      const result = queryHistory({ ...config, allowedRoots: config.allowedCwdRoots }, parsed.input);
      ctx.stdout(parsed.json ? JSON.stringify(result) : formatHistoryResult(result));
      return result.kind === "error" ? 1 : 0;
    } catch { ctx.stderr("History configuration/read failed (details omitted)."); return 1; }
  }

  if (command === "memory") {
    const { parseMemoryArgs, formatMemoryResult, MEMORY_USAGE } = await import("./bridge/memory-cli.js");
    if (args.includes("--help")) { ctx.stdout(MEMORY_USAGE); return 0; }
    let parsed;
    try { parsed = parseMemoryArgs(args); }
    catch { ctx.stderr(MEMORY_USAGE); return 1; }
    try {
      const env = { ...ctx.env };
      const file = resolveEnvFile(parsed.envFile, ctx.appRoot, env, ctx.home, ctx.cwd);
      if (parsed.envFile && !fs.existsSync(file)) throw new Error();
      loadEnvIntoProcess(file, env);
      const config = loadBrainConfig(env, ctx.home, { readOnly: true });
      const { memoryRead, memoryWrite } = await import("./bridge/memory-store.js");
      const options = { ...config, allowedRoots: config.allowedCwdRoots };
      const result = parsed.action === "read" ? memoryRead(options) : memoryWrite(options, parsed.input);
      ctx.stdout(parsed.json ? JSON.stringify(result) : formatMemoryResult(result));
      return result.kind === "error" ? 1 : 0;
    } catch { ctx.stderr("Memory configuration/read/write failed (details omitted)."); return 1; }
  }

  if (command === "review") {
    const { parseReviewArgs, executeReviewArgs, formatReviewResult, REVIEW_USAGE } = await import("./bridge/review-cli.js");
    if (args.includes("--help")) { ctx.stdout(REVIEW_USAGE); return 0; }
    let parsed;
    try { parsed = parseReviewArgs(args); } catch { ctx.stderr(REVIEW_USAGE); return 1; }
    try {
      const env = { ...ctx.env };
      const file = resolveEnvFile(parsed.envFile, ctx.appRoot, env, ctx.home, ctx.cwd);
      if (parsed.envFile && !fs.existsSync(file)) throw new Error();
      loadEnvIntoProcess(file, env);
      const config = loadBrainConfig(env, ctx.home, { readOnly: true });
      const { ReviewService } = await import("./bridge/review.js");
      const { runReviewModel } = await import("./bridge/review-runner.js");
      const service = new ReviewService({ ...config, allowedRoots: config.allowedCwdRoots }, {
        model: (input, signal) => runReviewModel(config.agyBinary, input.prompt, signal, { env }),
      });
      const result = await executeReviewArgs(service, parsed);
      ctx.stdout(parsed.json ? JSON.stringify(result) : formatReviewResult(result));
      return result.kind === "error" ? 1 : 0;
    } catch { ctx.stderr("Review configuration/read/write failed (details omitted)."); return 1; }
  }

  if (command === "skills") {
    const { parseSkillsArgs, executeSkillsArgs, formatSkillsCliResult, SKILLS_USAGE } = await import("./bridge/skill-cli.js");
    if (args.includes("--help") || args.includes("-h")) { ctx.stdout(SKILLS_USAGE); return 0; }
    let parsed;
    try { parsed = parseSkillsArgs(args); } catch { ctx.stderr(SKILLS_USAGE); return 1; }
    try {
      const env = { ...ctx.env };
      const file = resolveEnvFile(parsed.envFile, ctx.appRoot, env, ctx.home, ctx.cwd);
      if (parsed.envFile && !fs.existsSync(file)) throw new Error();
      loadEnvIntoProcess(file, env);
      const config = loadBrainConfig(env, ctx.home, { readOnly: true });
      if (parsed.action === "audit") {
        const { auditBotSkills, formatSkillAuditReport } = await import("./bridge/skill-audit.js");
        const report = auditBotSkills({ ...config, allowedRoots: config.allowedCwdRoots }, parsed);
        ctx.stdout(parsed.json ? JSON.stringify(report) : formatSkillAuditReport(report, env.BOT_LOCALE === "zh" ? "zh" : "en", parsed));
        return 0;
      }
      const { SkillProposalService } = await import("./bridge/skill-proposals.js");
      const service = new SkillProposalService({ ...config, allowedRoots: config.allowedCwdRoots });
      const result = executeSkillsArgs(service, parsed);
      ctx.stdout(parsed.json ? JSON.stringify(result) : formatSkillsCliResult(result));
      return result.kind === "error" ? 1 : 0;
    } catch { ctx.stderr("Skills configuration/read/write failed (details omitted)."); return 1; }
  }

  if (command === "mcp") {
    setLogStream("stderr");
    if (args.length) { ctx.stderr("wanda mcp accepts no arguments; configure brain environment explicitly."); return 1; }
    const { startMcp } = await import("./mcp/entry.js");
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
    const envFile = resolveEnvFile(explicitEnv, ctx.appRoot, ctx.env, ctx.home, ctx.cwd);
    if (explicitEnv && !fs.existsSync(envFile)) { ctx.stderr(`[FAIL] .env not found: ${envFile}`); return 1; }
    loadEnvIntoProcess(envFile, process.env);
    const { main } = await import("./index.js");
    await main();
    return 0;
  }

  if (command === "acp-proxy") {
    setLogStream("stderr");
    const hasEnvArg = args.includes("--env-file");
    const proxyEnv: NodeJS.ProcessEnv = { ...ctx.env };
    if (!hasEnvArg && !proxyEnv.WANDA_ENV_FILE && !proxyEnv.AGY_BOT_ENV_FILE) {
      const candidate = resolveEnvFile(undefined, ctx.appRoot, ctx.env, ctx.home, ctx.cwd);
      if (fs.existsSync(candidate)) proxyEnv.WANDA_ENV_FILE = candidate;
    }
    const { runProxy } = await import("./acp/proxy.js");
    try {
      const result = await runProxy(args, proxyEnv);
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
