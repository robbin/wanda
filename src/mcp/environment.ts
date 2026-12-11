// ACP hosts may merge stdio env entries into their own environment. The mounted entry
// also drops inherited variables before importing the server; never auto-load a dotenv file.
export const BRAIN_ENV_KEYS = ["DEFAULT_CWD", "ALLOWED_CWD_ROOTS", "STATE_FILE", "HISTORY_ARCHIVE_ENABLED", "WANDA_MCP_ENABLED", "KNOWLEDGE_ROOT", "KNOWLEDGE_INBOX"] as const;
export function brainEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(BRAIN_ENV_KEYS.flatMap(key => env[key] === undefined ? [] : [[key, env[key]]]));
}
