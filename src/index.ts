import { homedir } from "node:os";
import { normalizeLaunchEnv } from "./env-file.js";
import { resolveRuntimeBotRouting, type LaunchContext, type RuntimeBotRouting } from "./runtime-routing.js";
import { pathToFileURL } from "node:url";
import { expandPath, loadConfig, type Config } from "./config.js";
import { log, registerSecret } from "./logger.js";
import { createGeminiApiTransport } from "./backend/agy/gemini-profile.js";
import { seedSkillManager } from "./bridge/skills/skills.js";
import { StdioTransport } from "./backend/agy/transport.js";
import { RpcAcpClient } from "./backend/agy/client.js";
import { ClaudeCodeClient } from "./backend/claude/client.js";
import { CodexAppServerClient } from "./backend/codex/client.js";
import { PiRpcClient } from "./backend/pi/rpc-client.js";
import { backendCli } from "./backend/registry.js";
import { DEFAULT_BACKEND, type AgentBackend, type AgentBackendKind } from "./backend/types.js";
import { startHistoryMaintenance } from "./bridge/memory/history-maintenance.js";
import { StateStore } from "./bridge/state-store.js";
import { CronScheduler } from "./bridge/cron/scheduler.js";
import { ReviewService } from "./bridge/review/review.js";
import { ReviewAutoScheduler } from "./bridge/review/scheduler.js";
import { SessionManager } from "./bridge/session/manager.js";
import { createTelegramBot } from "./telegram/bot.js";
import { RestartGuard, RESTART_WINDOW_MS } from "./ops/restart-guard.js";
import { acquireInstanceLock, instanceLockPath, InstanceLockError, type InstanceLock } from "./ops/instance-lock.js";
import { readWandaVersion } from "./version.js";

export { checkAgyVersion, parseSupportedVersion } from "./backend/agy/version.js";

const createClient: Record<AgentBackendKind, (config: Config, runtimeRouting: RuntimeBotRouting, env: NodeJS.ProcessEnv) => AgentBackend> = {
  agy: (config, runtimeRouting, env) => new RpcAcpClient(() => new StdioTransport({
    runtimeRouting, env,
    binary: config.agyBinary,
    args: ["acp", "--disable-telemetry", ...(config.processPerSession ? ["--process-per-session"] : [])],
    cwd: config.defaultCwd,
  }), config.startupTimeoutMs),
  claude: (config, runtimeRouting, env) => new ClaudeCodeClient({
    runtimeRouting, env,
    binary: config.claudeBinary, model: config.claudeModel, effort: config.claudeEffort,
    approvalMode: config.claudeApprovalMode, permissionPolicy: config.permissionPolicy, startupTimeoutMs: config.startupTimeoutMs,
  }),
  codex: (config, runtimeRouting, env) => new CodexAppServerClient({
    runtimeRouting, env,
    binary: config.codexBinary, model: config.codexModel, effort: config.codexEffort, serviceTier: config.codexServiceTier,
    approvalMode: config.codexApprovalMode, permissionPolicy: config.permissionPolicy, startupTimeoutMs: config.startupTimeoutMs,
  }),
  pi: (config, runtimeRouting, env) => new PiRpcClient({
    runtimeRouting, env,
    binary: config.piBinary, stateFile: config.stateFile, model: config.piModel, thinking: config.piThinking,
    approvalMode: config.piApprovalMode, permissionPolicy: config.permissionPolicy, startupTimeoutMs: config.startupTimeoutMs,
  }),
};

export interface RuntimeHooks {
  stopping(): boolean;
  started(): void;
  shutdown(callback: () => Promise<void>): void;
}
export interface GuardedRuntimeOptions {
  stateFile?: string;
  instanceLock?: InstanceLock;
  events?: Pick<NodeJS.Process, "on" | "off">;
  exit?: (code: number) => void;
  setExitCode?: (code: number) => void;
  schedule?: (callback: () => void, ms: number, keepAlive?: boolean) => () => void;
}
/** Injectable lifecycle seam: tests never initialize ACP, Telegram or a service manager. */
export async function runGuardedRuntime(run: (hooks: RuntimeHooks) => Promise<void>, guard: RestartGuard,
  options: GuardedRuntimeOptions = {}): Promise<number> {
  let lock: InstanceLock | undefined;
  try {
    const stateFile = options.stateFile ?? guard.path;
    lock = options.instanceLock ?? acquireInstanceLock(stateFile);
    if (lock.path !== instanceLockPath(stateFile)) throw new InstanceLockError("unsafe");
    lock.verify();
  } catch (error) {
    if (!options.instanceLock) lock?.release();
    log(error instanceof InstanceLockError && error.reason === "occupied" ? "instance_already_running" : "instance_lock_failed");
    return 1;
  }
  try {
    if (lock.recovered) log("instance_lock_recovered");
    return await runLockedRuntime(run, guard, options);
  } finally { lock.release(); }
}
async function runLockedRuntime(run: (hooks: RuntimeHooks) => Promise<void>, guard: RestartGuard,
  options: GuardedRuntimeOptions): Promise<number> {
  if (!guard.begin()) return 0;
  const events = options.events ?? process;
  const schedule = options.schedule ?? ((callback, ms, keepAlive) => {
    const timer = setTimeout(callback, ms); if (!keepAlive) timer.unref(); return () => clearTimeout(timer);
  });
  let cancelStable: (() => void) | undefined, cleanup: (() => Promise<void>) | undefined;
  let cleanupPromise: Promise<void> | undefined, fatalCleanup: Promise<number> | undefined;
  let signalCleanup: Promise<void> | undefined, cancelSignalWatchdog: (() => void) | undefined;
  let signalled = false, terminated = false, shutdownFailedLogged = false, failureCode: number | undefined;
  const clean = () => cleanupPromise ??= Promise.resolve().then(() => cleanup?.());
  const logShutdownFailure = () => {
    if (!shutdownFailedLogged) { shutdownFailedLogged = true; log("shutdown_failed"); }
  };
  const terminate = (code: number) => {
    if (!terminated) { terminated = true; (options.exit ?? (code => process.exit(code)))(code); }
  };
  const armSignalWatchdog = () => {
    // Watchdog covers both cleanup and run() exit after a signal; must stay referenced.
    cancelSignalWatchdog ??= schedule(() => terminate(failureCode ?? 0), 10_000, true);
  };
  const startSignalShutdown = () => {
    if (!signalled || !cleanup || signalCleanup || fatalCleanup || failureCode !== undefined) return;
    armSignalWatchdog();
    signalCleanup = clean().catch(() => { logShutdownFailure(); });
  };
  const fatal = (): Promise<number> => {
    if (fatalCleanup) return fatalCleanup;
    // Account before cleanup: shutdown may hang or cross the stable-window deadline.
    cancelStable?.();
    if (!signalled) log("startup_failed");
    const code = failureCode = signalled ? 0 : guard.failure();
    (options.setExitCode ?? (code => { process.exitCode = code; }))(code);
    fatalCleanup = (async () => {
      // This watchdog MUST stay referenced; unresolved promises do not keep Node alive.
      const cancelExit = cancelSignalWatchdog ? undefined : schedule(() => terminate(code), 10_000, true);
      try { await clean(); } catch { if (signalled) logShutdownFailure(); /* Unsignalled fatal failure already accounted. */ }
      finally { cancelExit?.(); }
      return code;
    })();
    return fatalCleanup;
  };
  const onSignal = () => {
    signalled = true; cancelStable?.();
    if (failureCode === undefined) { armSignalWatchdog(); startSignalShutdown(); }
  };
  const onFatal = () => {
    if (failureCode !== undefined) return;
    void fatal().then(terminate);
  };
  events.on("SIGINT", onSignal); events.on("SIGTERM", onSignal);
  events.on("uncaughtException", onFatal); events.on("unhandledRejection", onFatal);
  try {
    await run({
      stopping: () => signalled || failureCode !== undefined,
      started: () => { if (!signalled && failureCode === undefined && !cancelStable) cancelStable = schedule(() => { guard.reset(); }, RESTART_WINDOW_MS); },
      shutdown: callback => { cleanup = callback; if (signalled) startSignalShutdown(); },
    });
    cancelStable?.();
    if (signalled) {
      startSignalShutdown();
      await (signalCleanup ?? clean().catch(() => { logShutdownFailure(); }));
      return failureCode ?? 0;
    }
    if (cleanup) {
      const cancelExit = schedule(() => terminate(failureCode ?? 0), 10_000, true);
      try { await clean(); } finally { cancelExit(); }
    }
    return failureCode ?? 0;
  } catch { return await fatal(); }
  finally {
    cancelStable?.();
    cancelSignalWatchdog?.();
    events.off("SIGINT", onSignal); events.off("SIGTERM", onSignal);
    events.off("uncaughtException", onFatal); events.off("unhandledRejection", onFatal);
  }
}
export async function main(instanceLock?: InstanceLock, launchContext?: LaunchContext): Promise<number> {
  const baseDir = process.cwd(), home = homedir();
  const launch = launchContext ?? { baseDir, home, env: normalizeLaunchEnv(process.env, baseDir, home) };
  const stateFile = expandPath(launch.env.STATE_FILE ?? "~/.wanda/state/state.json", launch.home);
  const guard = new RestartGuard(stateFile);
  return runGuardedRuntime(hooks => runBot(hooks, launch), guard, { stateFile, instanceLock });
}
async function runBot(hooks: RuntimeHooks, launch: LaunchContext): Promise<void> {
  if (Number(process.versions.node.split(".")[0]) < 24) throw new Error("需要 Node.js >= 24");
  const config = loadConfig(launch.env, launch.home);
  const routing = resolveRuntimeBotRouting(config, launch);
  registerSecret(launch.env.GEMINI_API_KEY);
  const kind = config.agentBackend ?? DEFAULT_BACKEND, cli = backendCli[kind];
  const version = await cli.checkVersion(cli.binary(config));
  if (hooks.stopping()) return;
  seedSkillManager({ defaultCwd: config.defaultCwd, allowedRoots: config.allowedCwdRoots,
    stateFile: config.stateFile, autoSeedSkillManager: config.autoSeedSkillManager });
  const store = new StateStore(config.stateFile);
  const client = createClient[kind](config, routing, launch.env);
  // loadConfig supplies the production idle timeout; standalone managers default to disabled.
  const manager = new SessionManager(client, store, config, client.capabilities.providerFallback && config.geminiFallbackApiKey
    ? () => new RpcAcpClient(() => createGeminiApiTransport(config, routing, launch.env), config.startupTimeoutMs) : undefined);
  const review = new ReviewService({
    ...manager.memoryOptions(),
    agyBinary: config.agyBinary,
    claudeBinary: config.claudeBinary, claudeModel: config.claudeModel, claudeEffort: config.claudeEffort,
    codexBinary: config.codexBinary, codexModel: config.codexModel, codexEffort: config.codexEffort,
    agentBackend: config.agentBackend, piBinary: config.piBinary, piModel: config.piModel, piThinking: config.piThinking,
    historyArchiveEnabled: config.historyArchiveEnabled,
  }, { env: launch.env });
  const telegram = createTelegramBot(config, manager, () => ({ version, pid: manager.client.pid,
    connected: manager.client.connected ?? false }), { review });
  const scheduler = new CronScheduler(config, manager, telegram.deliverScheduledResult);
  telegram.setCronScheduler(scheduler);
  const reviewAuto = new ReviewAutoScheduler(
    {
      enabled: config.reviewAutoEnabled,
      intervalMinutes: config.reviewAutoIntervalMinutes,
      maxRunsPerDay: config.reviewAutoMaxRunsPerDay,
      historyArchiveEnabled: config.historyArchiveEnabled,
    },
    {
      review,
      isBusy: () => telegram.isReviewBusy(),
      deliver: (payload, signal) => telegram.deliverAutoReview(payload, signal),
      onEvent: (event, fields) => {
        const events = {
          started: "review_auto_started",
          completed: "review_run_completed",
          failed: "review_run_failed",
          skipped_limit: "review_auto_skipped_limit",
          skipped_busy: "review_auto_skipped_busy",
          state_invalid: "review_state_invalid",
        } as const;
        log(events[event], fields);
      },
    },
  );
  const stopMaintenance = startHistoryMaintenance({ defaultCwd: config.defaultCwd, allowedRoots: config.allowedCwdRoots,
    stateFile: config.stateFile, historyArchiveEnabled: config.historyArchiveEnabled });
  try { await runBotLifecycle({ client, manager, telegram, scheduler, reviewAuto }, hooks); }
  finally { await stopMaintenance(); }
}

export interface BotLifecycleDeps {
  client: { ensureConnected(): Promise<unknown>; readonly pid?: number };
  manager: { dispose(): Promise<void> };
  telegram: {
    bot: { isRunning(): boolean; stop(): Promise<void>; start(options?: { allowed_updates?: ReadonlyArray<"message" | "callback_query"> }): Promise<void> };
    registerCommands(): Promise<void>;
    abortPendingOperations(): void;
    dispose(): Promise<void>;
  };
  scheduler: { start(): void; stop(): Promise<void> };
  reviewAuto: { start(): void; stop(): Promise<void> };
}

export async function runBotLifecycle(deps: BotLifecycleDeps, hooks: RuntimeHooks): Promise<void> {
  const { client, manager, telegram, scheduler, reviewAuto } = deps;
  const isAbortError = (error: unknown) => error instanceof Error && error.name === "AbortError";
  let stopping: Promise<void> | undefined;
  const shutdown = () => {
    stopping ??= (async () => {
      telegram.abortPendingOperations();
      const polling = telegram.bot.isRunning() ? telegram.bot.stop() : Promise.resolve();
      // Observe polling rejection immediately, then preserve cleanup ordering even on failure.
      void polling.catch(() => {});
      try { await reviewAuto.stop(); }
      finally {
        try { await scheduler.stop(); }
        finally {
          try { await manager.dispose(); }
          finally {
            try { await polling.catch(error => { if (!isAbortError(error)) throw error; }); }
            finally { await telegram.dispose(); }
          }
        }
      }
      log("stopped");
    })();
    return stopping;
  };
  hooks.shutdown(shutdown);
  if (hooks.stopping()) return;
  await client.ensureConnected(); // Cold start performs handshake only, no session.
  if (hooks.stopping() || stopping) return;
  await telegram.registerCommands();
  if (hooks.stopping() || stopping) return;
  scheduler.start();
  reviewAuto.start();
  log("started", { pid: client.pid, version: readWandaVersion() });
  hooks.started();
  await telegram.bot.start({ allowed_updates: ["message", "callback_query"] });
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main().then(code => { process.exitCode = code; }).catch(() => { log("startup_failed"); process.exitCode = 1; });
}
