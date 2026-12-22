import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

// ACP hosts may merge stdio env entries into their own environment. The mounted entry
// also drops inherited variables before importing the server; never auto-load a dotenv file.
export const BRAIN_ENV_KEYS = ["DEFAULT_CWD", "ALLOWED_CWD_ROOTS", "STATE_FILE", "HISTORY_ARCHIVE_ENABLED", "WANDA_MCP_ENABLED", "KNOWLEDGE_ROOT", "KNOWLEDGE_INBOX", "RG_BINARY"] as const;
export function brainEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(BRAIN_ENV_KEYS.flatMap(key => env[key] === undefined ? [] : [[key, env[key]]]));
}

export async function startMcp(env: NodeJS.ProcessEnv): Promise<void> {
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
    options = { ...config, allowedRoots: config.allowedCwdRoots };
  } catch { /* Keep the protocol usable; tool calls report unavailable, without leaking paths. */ }
  await runMcp(process.stdin, process.stdout, options);
}
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const env = brainEnvironment(process.env);
  for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
  void startMcp(env).catch(() => { process.stderr.write("wanda_mcp_failed\n"); process.exitCode = 1; });
}
