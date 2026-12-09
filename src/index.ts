import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import { loadConfig, sanitizeChildEnv } from "./config.js";
import { log, registerSecret } from "./logger.js";
import { createGeminiApiTransport } from "./acp/gemini-profile.js";
import { seedSkillManager } from "./bridge/skills.js";
import { StdioTransport } from "./acp/transport.js";
import { RpcAcpClient } from "./acp/client.js";
import { StateStore } from "./bridge/state-store.js";
import { CronScheduler } from "./bridge/cron.js";
import { ReviewService } from "./bridge/review.js";
import { ReviewAutoScheduler } from "./bridge/review-scheduler.js";
import { SessionManager } from "./bridge/session-manager.js";
import { createTelegramBot } from "./telegram/bot.js";

export function parseSupportedVersion(output: string): string {
  const match = /\b(\d+)\.(\d+)\.(\d+)(-[\w.-]+)?\b/.exec(output);
  if (!match) throw new Error("无法识别 agy 版本");
  const [major, minor, patch] = [Number(match[1]), Number(match[2]), Number(match[3])];
  if (major! < 1 || (major === 1 && (minor! < 5 || (minor === 5 && patch! < 15))) ||
    (major === 1 && minor === 5 && patch === 15 && match[4])) throw new Error("需要 agy >= 1.5.15");
  return match[1] + "." + match[2] + "." + match[3] + (match[4] ?? "");
}
export async function checkAgyVersion(binary: string, probe?: (binary: string) => Promise<string>): Promise<string> {
  try {
    if (probe) return parseSupportedVersion(await probe(binary));
    const env = sanitizeChildEnv();
    const { stdout } = await promisify(execFile)(binary, ["--version"], { timeout: 10000, maxBuffer: 65536, env });
    return parseSupportedVersion(stdout);
  } catch { throw new Error("agy 版本检查失败，需要本机 agy >= 1.5.15"); }
}
export async function main(): Promise<void> {
  if (Number(process.versions.node.split(".")[0]) < 24) throw new Error("需要 Node.js >= 24");
  const config = loadConfig();
  registerSecret(process.env.GEMINI_API_KEY);
  const version = await checkAgyVersion(config.agyBinary);
  seedSkillManager({ defaultCwd: config.defaultCwd, allowedRoots: config.allowedCwdRoots,
    stateFile: config.stateFile, autoSeedSkillManager: config.autoSeedSkillManager });
  const store = new StateStore(config.stateFile);
  const client = new RpcAcpClient(() => new StdioTransport({
    binary: config.agyBinary,
    args: ["acp", "--disable-telemetry", ...(config.processPerSession ? ["--process-per-session"] : [])],
    cwd: config.defaultCwd,
  }), config.startupTimeoutMs);
  const manager = new SessionManager(client, store, config, config.geminiFallbackApiKey
    ? () => new RpcAcpClient(() => createGeminiApiTransport(config), config.startupTimeoutMs) : undefined);
  const review = new ReviewService({
    ...manager.memoryOptions(),
    agyBinary: config.agyBinary,
    historyArchiveEnabled: config.historyArchiveEnabled,
  });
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
          finally { try { await polling; } finally { await telegram.dispose(); } }
        }
      }
      log("stopped");
    })();
    return stopping;
  };
  const onSignal = () => { void shutdown().catch(() => { log("startup_failed"); process.exitCode = 1; }); };
  process.on("SIGINT", onSignal); process.on("SIGTERM", onSignal);
  try {
    await client.ensureConnected(); // Cold start performs handshake only, no session.
    if (stopping) return;
    await telegram.registerCommands();
    if (stopping) return;
    scheduler.start();
    reviewAuto.start();
    log("started", { pid: client.pid });
    await telegram.bot.start({ allowed_updates: ["message", "callback_query"] });
  } finally {
    await shutdown();
    process.off("SIGINT", onSignal); process.off("SIGTERM", onSignal);
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main().catch(() => { log("startup_failed"); process.exitCode = 1; });
}
