import { writeFileAtomic, optionalStat, sameNode } from "../../core/safe-fs.js";
import { constants } from "node:fs";
import { dirname, resolve } from "node:path";
import { loadBrainConfig, loadConfig, type Config } from "../../config.js";
import { readEnvFileSafe, resolveEnvFile, launchPath, normalizeLaunchEnv } from "../../env-file.js";
import { redactDiagnostics } from "../../core/diagnostics.js";
import { guardProfileDirectory, inspectServiceEnvBinding, readProfileEnv, redactProfileOutput, rememberSensitive, requireProfile } from "../../profiles.js";
import { RestartGuard, RESTART_TRIPPED_MESSAGE } from "../../runtime/restart-guard.js";
import {
  OpsError, fail, clean, validateLabel, parseArgs, type Dependencies, servicePathDirectories,
  createDependencies, type CommandResult, childEnvironment, resolvePersistentNode, statusSummary,
} from "./environment.js";
import { renderLaunchdPlist } from "./launchd.js";
import { renderSystemdUnit } from "./systemd.js";

function atomicServiceWrite(io: Dependencies["fs"], target: string, content: string) {
  const verify = guardProfileDirectory(dirname(target), io, true);
  const expectedStat = optionalStat(target, io) ?? null;
  if (expectedStat && (!expectedStat.isFile() || expectedStat.nlink !== 1)) fail("Refusing an unsafe service configuration.");
  const result = writeFileAtomic(target, content, { io, expectedStat, mode: 0o644,
    beforePublish(temp, stat) {
      verify();
      const actual = io.lstatSync(temp);
      if (!sameNode(stat, actual) || actual.nlink !== 1) fail("Service temporary configuration changed.");
    },
  });
  if (result.uncertain) fail("Service configuration published; directory sync failed. Check before retrying.");
}
/** Read backwards from the opened size; never follow a replacement or read beyond the window. */
export function readLogTail(logFile: string, lines: number, io: Dependencies["fs"], maxBytes = 512 * 1024): string | undefined {
  if (lines <= 0 || maxBytes <= 0) return "";
  const before = optionalStat(logFile, io);
  if (!before) return;
  if (!before.isFile()) fail("Refusing a symlink or non-regular log file.");
  const fd = io.openSync(logFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = io.fstatSync(fd);
    if (!stat.isFile() || !sameNode(before, stat)) fail("Log file changed before reading.");
    const floor = Math.max(0, stat.size - maxBytes), chunks: Buffer[] = [];
    let offset = stat.size, breaks = 0;
    // One extra newline covers a trailing line terminator and the partial first line.
    while (offset > floor && breaks <= lines) {
      const size = Math.min(64 * 1024, offset - floor), chunk = Buffer.allocUnsafe(size);
      offset -= size;
      for (let filled = 0; filled < size;) {
        const count = io.readSync(fd, chunk, filled, size - filled, offset + filled);
        if (!count) fail("Log file was truncated while reading; retry.");
        filled += count;
      }
      chunks.push(chunk);
      for (let i = chunk.indexOf(10); i !== -1 && breaks <= lines; i = chunk.indexOf(10, i + 1)) breaks++;
    }
    const tail = Buffer.concat(chunks.reverse());
    if (offset === 0) return tail.toString("utf8");
    // A trailing LF is not a safe cut. The missing prefix could name a sensitive field.
    const end = tail.at(-1) === 10 ? tail.length - 1 : tail.length;
    const cut = tail.subarray(0, end).indexOf(10);
    if (cut < 0) return "[truncated oversized log line omitted]";

    // A PEM opener may precede the window. Leave subsequent complete blocks to safeLogs.
    const text = tail.toString("utf8", cut + 1);
    const pemBegin = /-----BEGIN [^-\n]*PRIVATE KEY-----/.exec(text);
    const pemEnd = /-----END [^-\n]*PRIVATE KEY-----/.exec(text);
    if (pemEnd && (!pemBegin || pemEnd.index < pemBegin.index))
      return "[redacted]" + text.slice(pemEnd.index + pemEnd[0].length);
    return text;
  } finally { io.closeSync(fd); }
}

export function safeLogs(raw: string, lines: number): string {
  if (lines <= 0) return "";
  return redactDiagnostics(raw).replace(/\r?\n$/, "").split(/\r?\n/).slice(-lines).join("\n");
}
function commandFailure(binary: string, result: CommandResult): string {
  const detail = redactDiagnostics(result.stderr?.trim() || result.stdout.trim());
  return `${binary} failed (exit ${result.code})` + (detail ? ": " + detail : "");
}
function launchdHasRunningPid(stdout: string): boolean {
  const match = /"?PID"?\s*=\s*(\d+)\s*;?(?:\s|$)/.exec(stdout);
  return !!match && Number(match[1]) > 0;
}
export interface ServiceResult { exitCode: number; output: string; hasWarnings?: boolean }
export async function runService(args: string[], deps = createDependencies()): Promise<ServiceResult> {
  const output: string[] = [];
  const secrets = new Set<string>();
  rememberSensitive(deps.env, secrets);
  let exitCode = 0, quietIfClean = false;
  try {
    const o = parseArgs(args);
    quietIfClean = o.quietIfClean === true;
    if (!["darwin", "linux"].includes(deps.platform)) fail("Unsupported platform: only macOS (launchd) and Linux (systemd --user) are supported.");
    const mac = deps.platform === "darwin";
    if (deps.profile && (o.label || o.envFile)) fail("Profile routing cannot be combined with --label or --env-file.");
    const label = validateLabel(deps.profile?.label ?? o.label ?? (mac ? "com.wanda.service" : "wanda"));
    const unit = label.endsWith(".service") ? label : label + ".service";
    const expand = (path: string) => launchPath(path, deps.cwd, deps.home);
    const isFile = (path: string) => { try { return deps.fs.statSync(path).isFile(); } catch { return false; } };
    const envFile = resolveEnvFile(deps.profile?.envFile ?? o.envFile, deps.repoRoot, deps.env, deps.home, deps.cwd, deps.fs.existsSync);
    const logFile = expand(o.logFile ?? deps.profile?.logFile ?? resolve(deps.home, "Library/Logs", label + ".log"));
    const target = mac ? resolve(deps.home, "Library/LaunchAgents", label + ".plist")
      : resolve(deps.home, ".config/systemd/user", unit);
    const domain = `gui/${deps.uid}`, service = domain + "/" + label;
    if (deps.profile && deps.profile.name !== "default") requireProfile(deps.profile, deps.fs);
    let parsed: NodeJS.ProcessEnv | undefined;
    try {
      parsed = deps.profile ? readProfileEnv(deps.profile, deps) : readEnvFileSafe(envFile, false, deps);
      rememberSensitive(parsed, secrets);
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
    const call = (binary: string, argv: string[]): CommandResult => {
      try { return deps.run(binary, argv, childEnv); }
      catch (error) { return fail(binary + ": " + redactDiagnostics(error instanceof Error ? error.message : String(error))); }
    };
    const plan = (binary: string, argv: string[], ignoreFailure = false) => {
      noSecrets([binary, ...argv]);
      if (o.dryRun) { output.push(`Run: ${JSON.stringify([binary, ...argv])}`); return; }
      const result = call(binary, argv);
      if (result.code !== 0 && !ignoreFailure) fail(commandFailure(binary, result));
    };
    const stopLaunchd = () => {
      if (o.dryRun) { plan("launchctl", ["bootout", service]); return; }
      const stopped = call("launchctl", ["bootout", service]);
      if (stopped.code === 0) return;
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
      fail("Service still loaded or stop status unknown; configuration retained. " + commandFailure("launchctl", stopped));
    };
    const statusCommand: [string, string[]] = mac ? ["launchctl", ["list", label]]
      : ["systemctl", ["--user", "status", unit, "--no-pager"]];
    const configEnv = (): NodeJS.ProcessEnv => {
      if (!parsed) fail(".env is missing or unreadable.");
      return normalizeLaunchEnv(parsed, deps.repoRoot, deps.home);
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
      const { runDoctor } = await import("./doctor.js");
      await runDoctor({ o, deps, mac, parsed, envFile, logFile, distEntry, target, output, statusCommand,
        config, isFile, call, plan, report, inspectGuard });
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
        if (mac) guardProfileDirectory(dirname(logFile), deps.fs, true);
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
          const args = ["bootstrap", domain, target];
          noSecrets(["launchctl", ...args]);
          let bootstrap = call("launchctl", args);
          for (const delay of [300, 600, 1000]) {
            if (bootstrap.code === 0) break;
            await wait(delay);
            bootstrap = call("launchctl", args);
          }
          if (bootstrap.code) fail(commandFailure("launchctl bootstrap", bootstrap));
          // RunAtLoad=true already starts the freshly bootstrapped service; use non-killing kickstart
          // only to ensure startup, and tolerate a transient race when launchd already reports a live PID.
          noSecrets(["launchctl", "kickstart", service]);
          const kickstart = call("launchctl", ["kickstart", service]);
          if (kickstart.code !== 0) {
            const probe = call("launchctl", ["list", label]);
            if (probe.code !== 0 || !launchdHasRunningPid(probe.stdout)) {
              fail(commandFailure("launchctl kickstart", kickstart));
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
        else {
          const tail = readLogTail(logFile, o.lines, deps.fs);
          output.push(tail === undefined ? "[WARN] Log file does not exist yet; check service status." : safeLogs(tail, o.lines));
        }
      } else {
        const argv = ["--user", "-u", unit, "-n", String(o.lines), "--no-pager"];
        if (o.dryRun) plan("journalctl", argv);
        else {
          const result = call("journalctl", argv);
          if (result.code !== 0) fail(commandFailure("journalctl", result));
          output.push(safeLogs(result.stdout, o.lines));
        }
      }
    }
  } catch (error) {
    exitCode = 1;
    output.push("[FAIL] " + redactDiagnostics(error instanceof Error ? error.message : String(error)));
  }
  let text = output.join("\n");
  const cleanReport = exitCode === 0 && !/\[(?:WARN|FAIL)\]/.test(text);
  // Defense in depth, including numerals in status/log summaries and escaped dry-run paths.
  text = redactProfileOutput(text, secrets);
  return { exitCode, output: quietIfClean && cleanReport ? "[[NO_NOTIFY]]" : text,
    // Keep severity out-of-band: redaction can legitimately remove a literal WARN token.
    ...(output.some(line => line.includes("[WARN]")) ? { hasWarnings: true } : {}) };
}
