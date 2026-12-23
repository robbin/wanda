import { homedir } from "node:os";
import { normalizeLaunchEnv } from "./env-file.js";
import { resolveRuntimeBotRouting, type LaunchContext } from "./runtime-routing.js";
import { loadConfig } from "./config.js";
import { ensureNetworkAutoSelectFamilyTimeout } from "./core/network.js";
import { expandPath } from "./core/paths.js";
import { systemLocale, t } from "./i18n.js";
import { log, registerSecret } from "./logger.js";
import { createCore } from "./runtime/create-core.js";
import { seedSkillManager } from "./bridge/skills/skills.js";
import { backendCli } from "./backend/registry.js";
import { DEFAULT_BACKEND } from "./backend/types.js";
import { CronScheduler } from "./bridge/cron/scheduler.js";
import { autoReview } from "./bridge/review/review.js";
import { createTelegramBot } from "./telegram/bot.js";
import { RestartGuard } from "./runtime/restart-guard.js";
import { type InstanceLock } from "./runtime/instance-lock.js";
import { runGuardedRuntime, type GuardedRuntimeOptions, type RuntimeHooks } from "./runtime/guarded-runtime.js";
import { readWandaVersion } from "./version.js";

export const BOT_AUTO_REVIEW_THRESHOLDS = { minEvents: 10, minUserMessages: 4, maxWaitDays: 3 } as const;

export const { checkVersion: checkAgyVersion, parse: parseSupportedVersion } = backendCli.agy;
export { runGuardedRuntime, type GuardedRuntimeOptions, type RuntimeHooks };
export async function main(instanceLock?: InstanceLock, launchContext?: LaunchContext): Promise<number> {
  ensureNetworkAutoSelectFamilyTimeout();
  const baseDir = process.cwd(), home = homedir();
  const launch = launchContext ?? { baseDir, home, env: normalizeLaunchEnv(process.env, baseDir, home) };
  const locale = systemLocale(launch.env);
  const stateFile = expandPath(launch.env.STATE_FILE ?? "~/.wanda/state/state.json", launch.home);
  const guard = new RestartGuard(stateFile);
  return runGuardedRuntime(hooks => runBot(hooks, launch), guard, { stateFile, instanceLock, locale });
}
async function runBot(hooks: RuntimeHooks, launch: LaunchContext): Promise<void> {
  if (Number(process.versions.node.split(".")[0]) < 24) throw new Error(t(systemLocale(launch.env), "nodeVersionRequired"));
  const telegramConfig = loadConfig(launch.env, launch.home);
  const { token, allowedIds, ...config } = telegramConfig;
  const routing = resolveRuntimeBotRouting(config, launch);
  registerSecret(launch.env.GEMINI_API_KEY);
  const kind = config.agentBackend ?? DEFAULT_BACKEND, cli = backendCli[kind];
  const version = await cli.checkVersion(cli.binary(config));
  if (hooks.stopping()) return;
  seedSkillManager({ defaultCwd: config.defaultCwd, allowedRoots: config.allowedCwdRoots,
    stateFile: config.stateFile, autoSeedSkillManager: config.autoSeedSkillManager });
  const core = createCore(config, routing, launch.env, { channel: "telegram",
    cron: { cronTools: "full", allowedIds, cronEnabled: config.cronEnabled, agentBackend: kind } });
  const { client, manager, review, skillProposals } = core;
  const telegram = createTelegramBot(telegramConfig, manager, () => ({ version, pid: manager.client.pid,
    connected: manager.client.connected ?? false }), { review, skillProposals });
  const scheduler = new CronScheduler({
    allowedIds, defaultCwd: config.defaultCwd, allowedCwdRoots: config.allowedCwdRoots, stateFile: config.stateFile,
    cronEnabled: config.cronEnabled, cronMaxConcurrency: config.cronMaxConcurrency, cronModel: config.cronModel,
    cronEffort: config.cronEffort, agentBackend: kind, historyArchiveEnabled: config.historyArchiveEnabled, knowledgeRoot: config.knowledgeRoot,
  }, manager, telegram.deliverScheduledResult);
  telegram.setCronScheduler(scheduler);
  const reviewAuto = autoReview({ reviewAutoEnabled: config.reviewAutoEnabled, historyArchiveEnabled: config.historyArchiveEnabled,
    reviewAutoIntervalMinutes: config.reviewAutoIntervalMinutes, reviewAutoMaxRunsPerDay: config.reviewAutoMaxRunsPerDay },
    core.review, telegram.deliverAutoReview, telegram.isReviewBusy, BOT_AUTO_REVIEW_THRESHOLDS);
  await runBotLifecycle({ client, manager: core, telegram, scheduler, reviewAuto }, hooks);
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
