import { schedules, ScheduleError, SCHEDULES_FILENAME } from "../../bridge/cron/definition.js";
import * as fs from "node:fs";
import { dirname, resolve } from "node:path";
import { type Config } from "../../config.js";
import { isExecutableFile } from "../../core/paths.js";
import { optionalStat } from "../../core/safe-fs.js";
import { rgBinaryPath } from "../../bridge/knowledge/paths.js";
import { checkBuiltinSkillManager, collectSkillDependencies, inspectSharedSkillsRoot, MAX_SKILL_DEPS } from "../../bridge/skills/skills.js";
import { loadSharedUserProfile } from "../../bridge/shared-context.js";
import { KNOWLEDGE_RG_PATHS, validateInboxPrefixChain } from "../../bridge/knowledge/fs.js";
import { backendCli } from "../../backend/registry.js";
import { DEFAULT_BACKEND, isAgentBackendKind } from "../../backend/types.js";
import { validateGeminiApiProfile } from "../../backend/agy/gemini-profile.js";
import { extractSafeSemver, isSemverStrictlyLess, MIN_PASEO_VERSION, parseSemverAtLeast, readWandaVersionInfo } from "../../version.js";
import {
  type Options, clean, type CommandResult, type TelegramProbeOutcome, type Dependencies,
  findExecutableCommand, commandSearchDirs, transientCallerDirs, probeTelegramApi, execute, type NodeResolution,
  resolvePersistentNode, statusSummary,
} from "./environment.js";
import { inspectInstanceLock } from "../../runtime/instance-lock.js";

interface DoctorContext {
  o: Options; deps: Dependencies; mac: boolean; parsed?: NodeJS.ProcessEnv; envFile: string; logFile: string;
  distEntry: string; target: string; output: string[]; statusCommand: [string, string[]];
  config(): Config;
  isFile(path: string): boolean;
  call(binary: string, argv: string[]): CommandResult;
  plan(binary: string, argv: string[]): void;
  report(level: "OK" | "WARN" | "FAIL", message: string): void;
  inspectGuard(config: Pick<Config, "stateFile">): void;
}

// Optional local diagnostics never execute a skill or a binary declared in its metadata.
function inspectResources(ctx: DoctorContext, c: Config | undefined, dirs: string[]) {
  const { deps, report, mac, parsed } = ctx, io = deps.fs;
  const native = (["existsSync", "lstatSync", "openSync", "realpathSync", "fstatSync", "readFileSync",
    "readdirSync", "readSync", "closeSync", "statSync", "accessSync"] as const).every(key => io[key] === fs[key]);
  const hint = (bin: string) => {
    if (!["rg", "uv", "ffmpeg", "gh", "jq"].includes(bin)) return "";
    if (!mac && bin === "uv") return " (install: https://docs.astral.sh/uv/)";
    return " (install: " + (mac ? "brew" : "apt") + " install " + (bin === "rg" ? "ripgrep" : bin) + ")";
  };
  const transient = transientCallerDirs(deps);
  const configured = c?.rgBinary ?? rgBinaryPath(parsed?.RG_BINARY, deps.home);
  const standard = (deps.rgStandardPaths ?? KNOWLEDGE_RG_PATHS).find(p => isExecutableFile(p, io));
  const find = (name: string) => findExecutableCommand(name, dirs, io);
  const temporary = (name: string) => findExecutableCommand(name, transient, io);
  if (configured || parsed?.RG_BINARY?.trim()) {
    if (configured && isExecutableFile(configured, io)) report("OK", "ripgrep (rg) executable available via RG_BINARY");
    else report("WARN", "ripgrep (rg) RG_BINARY must point to an executable file; knowledge search falls back to the Node scanner");
  } else if (standard) report("OK", "ripgrep (rg) executable available (fast knowledge search & skills)");
  else if (find("rg")) {
    if (c?.knowledgeRoot || parsed?.KNOWLEDGE_ROOT?.trim())
      report("WARN", "ripgrep (rg) available in service PATH, but not in /opt/homebrew/bin, /usr/local/bin or /usr/bin; set RG_BINARY=/path/to/rg to enable fast knowledge search");
    else report("OK", "ripgrep (rg) executable available in service PATH");
  } else report("WARN", "ripgrep (rg) " + (temporary("rg") ? "found only in transient PATH; background service will not see it"
    : "not found; knowledge search falls back to slower Node scanner and rg-based skills may fail") + hint("rg"));
  if (!c) return;
  const { defaultCwd, stateFile, knowledgeRoot, knowledgeSkills, wandaHome, sharedContextEnabled } = c;
  const options = { defaultCwd, allowedRoots: c.allowedCwdRoots, stateFile, knowledgeRoot, knowledgeSkills, wandaHome, sharedContextEnabled };
  for (const name of knowledgeSkills ?? []) if (!ctx.isFile(resolve(knowledgeRoot ?? defaultCwd, ".agents/skills", name, "SKILL.md")))
    report("WARN", "KNOWLEDGE_SKILLS specified skill missing on disk: " + name);
  const check = deps.checkSkillManager ?? (native ? checkBuiltinSkillManager : undefined);
  if (c.autoSeedSkillManager && io.existsSync(defaultCwd)) {
    const kind = check?.(options).kind;
    if (kind === "outdated") report("WARN", "skill-manager/SKILL.md matches an older built-in template; review or remove it to re-seed updated rules on restart");
    if (kind === "unsafe") report("WARN", "skill-manager/SKILL.md could not be safely inspected");
  }
  if (native && sharedContextEnabled !== false) {
    const user = loadSharedUserProfile(options), skills = inspectSharedSkillsRoot(options);
    if (user.kind === "skipped") report("WARN", "shared/USER.md could not be safely loaded (check permissions, symlinks, size <= 64 KiB, sensitive path, and ALLOWED_CWD_ROOTS)");
    if (user.kind === "ok" && user.truncated) report("WARN", "shared/USER.md exceeds 8 KiB and will be truncated at session start");
    if (skills.kind === "outside_allowed_roots") report("WARN", "shared/skills exists but is outside ALLOWED_CWD_ROOTS (add ~/.wanda/shared to ALLOWED_CWD_ROOTS or set SHARED_CONTEXT_ENABLED=false)");
    if (skills.kind === "unsafe") report("WARN", "shared/skills exists but failed safety checks (check symlinks, directory type and sensitive path boundaries)");
  }
  if (!io.existsSync(defaultCwd) && !(knowledgeRoot && io.existsSync(knowledgeRoot))) return;
  const inv = (deps.collectSkillDependencies ?? (native ? collectSkillDependencies : undefined))?.(options);
  if (!inv) return;
  if (inv.invalidSkills.length) report("WARN", "Skill frontmatter has invalid CLI dependency name(s) in: " + inv.invalidSkills.join(", ") + " (ignored)");
  if (inv.truncatedDepsSkills.length) report("WARN", `Skill CLI dependency list exceeded cap (${MAX_SKILL_DEPS}) in: ${inv.truncatedDepsSkills.join(", ")}; remaining dependencies were not checked`);
  if (inv.truncatedList) report("WARN", "Skill list truncated at discovery cap; some skill CLI dependencies may not have been checked");
  const missing = inv.bins.filter(({ bin }) => !(bin === "rg" && standard) && !find(bin));
  if (inv.bins.length && !missing.length) report("OK", `Skill CLI dependencies (${inv.bins.length} checked across ${inv.skillCount} skills)`);
  for (const { bin, skills } of missing) report("WARN", (temporary(bin) ?
    "Skill CLI dependency available only in transient PATH (background service will not see it): " : "Missing skill CLI dependency: ") +
    bin + " (required by: " + skills.join(", ") + ")" + hint(bin));
}

export async function runDoctor(context: DoctorContext): Promise<void> {
  const { o, deps, parsed, envFile, distEntry, target, output, statusCommand,
    config, isFile, call, plan, report, inspectGuard } = context;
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
  if (engine !== "agy") {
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
    if (deps.fs.existsSync(resolve(c.defaultCwd, SCHEDULES_FILENAME))) {
      try { schedules({ ...c, allowedRoots: c.allowedCwdRoots }); }
      catch (error) { report("FAIL", error instanceof ScheduleError ? error.message : "Unsafe or unreadable schedules.json"); }
    }
    const lock = inspectInstanceLock(c.stateFile, { fs: deps.fs });
    if (lock === "stale") report("WARN", "Stale wanda.lock; next startup will reclaim it.");
    if (lock === "unknown") report("WARN", "Unsafe or unreadable wanda.lock; inspect it before restarting.");
    if (!deps.fs.existsSync(c.defaultCwd)) report("WARN", "DEFAULT_CWD will be created when the bot starts");
    for (const name of ["state.json", "skill-proposals.json", "skill-history.json", "skill-ledger.json"]) {
      const path = name === "state.json" ? c.stateFile : resolve(dirname(c.stateFile), name);
      if (deps.fs.existsSync(path)) report(deps.fs.statSync(path).mode & 0o077 ? "WARN" : "OK", name + " permissions; recommended chmod 600");
      else if (path === c.stateFile) report("OK", "state.json not yet created");
    }
  }
  const searchDirs = commandSearchDirs(deps, resolvedNode?.persistent ? resolvedNode.path : undefined);
  inspectResources(context, c, searchDirs);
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
  const paseo = findExecutableCommand("paseo", searchDirs, deps.fs);
  if (paseo && o.dryRun) output.push(`Check: paseo --version (>= ${MIN_PASEO_VERSION}; optional, deferred in doctor dry-run)`);
  else if (paseo) {
    const result = call(paseo, ["--version"]), raw = result.code ? "" : result.stdout;
    const min = MIN_PASEO_VERSION, version = parseSemverAtLeast(raw, min), found = extractSafeSemver(raw);
    const issue = found && isSemverStrictlyLess(found, min) ? "version " + found + " < " : "unavailable or version < ";
    report(version ? "OK" : "WARN", version ? `paseo executable/version ${version} (>= ${min}, optional)`
      : `paseo ${issue}${min} (optional; required for Paseo plugin integration)`);
  }
  const check = deps.checkTelegramReachable ?? (deps.run === execute ? () => probeTelegramApi() : undefined);
  if (o.dryRun) output.push("Check: Telegram API (api.telegram.org) connectivity (deferred in doctor dry-run)");
  else if (check) {
    let outcome: TelegramProbeOutcome;
    try { outcome = await check(); } catch { outcome = "unreachable"; }
    const message = { reachable: "reachable", http_error: "returned an unexpected HTTP status; check your network environment",
      unreachable: "unreachable; check your network environment" };
    report(outcome === "reachable" ? "OK" : "WARN", "Telegram API (api.telegram.org) " + message[outcome]);
  }
  if (context.mac) {
    const log = optionalStat(context.logFile, deps.fs);
    if (log?.isFile() && log.size > 20 * 1024 * 1024)
      report("WARN", `Service log is ${(log.size / 1024 / 1024).toFixed(1)} MiB (${log.size} bytes, over 20 MiB); consider archiving or truncating it.`);
  }
  report(isFile(target) ? "OK" : "WARN", "User service configuration " + (isFile(target) ? "exists" : "not installed"));
  if (o.dryRun) plan(...statusCommand);
  else {
    const result = call(...statusCommand);
    report(result.code === 0 ? "OK" : "WARN", "User service " + statusSummary(deps.platform, result));
  }
}
