import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

// ACP hosts may merge stdio env entries into their own environment. The mounted entry
// also drops inherited variables before importing the server; never auto-load a dotenv file.
export const BRAIN_ENV_KEYS = ["DEFAULT_CWD", "ALLOWED_CWD_ROOTS", "STATE_FILE", "HISTORY_ARCHIVE_ENABLED", "WANDA_MCP_ENABLED", "KNOWLEDGE_ROOT", "KNOWLEDGE_INBOX", "RG_BINARY"] as const;
export function brainEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(BRAIN_ENV_KEYS.flatMap(key => env[key] === undefined ? [] : [[key, env[key]]]));
}

// Only the host's explicit mounted invocation may consume Cron configuration. The CLI ignores inherited flags.
export async function startMcp(env: NodeJS.ProcessEnv, mountedCron = false): Promise<void> {
  const clean = brainEnvironment(env);
  const { loadBrainConfig } = await import("../config.js");
  const { setLogStream } = await import("../logger.js");
  setLogStream("stderr");
  const { runMcp } = await import("./server.js");
  let options;
  try {
    // Explicit configuration only: never fall back to an unrelated default home brain.
    if (!clean.DEFAULT_CWD || !clean.STATE_FILE || !clean.ALLOWED_CWD_ROOTS) throw new Error();
    const config = loadBrainConfig(clean, undefined, { readOnly: true });
    let cron = {};
    if (mountedCron) {
      const { z } = await import("zod");
      const { AGENT_BACKENDS } = await import("../backend/kind.js");
      const id = z.int().positive();
      const parsed = z.strictObject({ agentBackend: z.enum(AGENT_BACKENDS), allowedIds: z.array(id).min(1), cronEnabled: z.boolean(), commandPath: z.string(),
        cronDestination: z.strictObject({ chatId: id, threadId: id.optional() }).optional() }).parse(JSON.parse(env.WANDA_CRON_CONFIG ?? ""));
      cron = { ...parsed, allowedIds: new Set(parsed.allowedIds), cronTools: z.enum(["readonly", "full"]).parse(env.WANDA_CRON_TOOLS) };
    }
    options = { ...config, ...cron, allowedRoots: config.allowedCwdRoots };
  } catch { /* Keep the protocol usable; tool calls report unavailable, without leaking paths. */ }
  await runMcp(process.stdin, process.stdout, options);
}
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const env = brainEnvironment(process.env), mountedCron = process.argv[2] === "--cron";
  if (mountedCron) {
    env.WANDA_CRON_TOOLS = process.env.WANDA_CRON_TOOLS;
    env.WANDA_CRON_CONFIG = process.env.WANDA_CRON_CONFIG;
  }
  for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
  void startMcp(env, mountedCron).catch(() => { process.stderr.write("wanda_mcp_failed\n"); process.exitCode = 1; });
}
