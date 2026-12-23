import { DEFAULT_BACKEND, type CronToolOptions } from "../backend/types.js";
import { reviewPrompt, reviewSourceEnvironment } from "../backend/review.js";
import { ReviewService } from "../bridge/review/review.js";
import { SessionManager, sessionManagerOptions } from "../bridge/session/manager.js";
import { SkillProposalService } from "../bridge/skills/store.js";
import { StateStore } from "../bridge/state-store.js";
import { CORE_UPLOAD_DIR_NAME } from "../bridge/uploads.js";
import type { CoreRuntimeConfig } from "../config.js";
import { systemLocale } from "../i18n.js";
import type { RuntimeBotRouting } from "../runtime-routing.js";
import { createSessionClient } from "../session-client.js";

/** Assemble only. The host owns startup, scheduling, signals and shutdown order. */
export function createCore(config: CoreRuntimeConfig, routing: RuntimeBotRouting, env: NodeJS.ProcessEnv,
  { channel = "headless", cron }: { channel?: string; cron?: CronToolOptions } = {}) {
  const kind = config.agentBackend ?? DEFAULT_BACKEND;
  const store = new StateStore(config.stateFile, systemLocale(env));
  const client = createSessionClient(kind, config, routing, env);
  const manager = new SessionManager(client, store, {
    ...sessionManagerOptions({ ...config, ...cron }), channel,
    uploadDirName: channel === "telegram" ? undefined : CORE_UPLOAD_DIR_NAME,
  });
  const memory = manager.memoryOptions();
  // reviewPrompt creates a fresh, restricted backend and workspace per run.
  const review = new ReviewService({ ...memory, agentBackend: kind, historyArchiveEnabled: config.historyArchiveEnabled },
    reviewPrompt(config, reviewSourceEnvironment(kind, env)));
  const skillProposals = new SkillProposalService(memory);
  return { client, store, manager, review, skillProposals, dispose: () => manager.dispose() };
}
