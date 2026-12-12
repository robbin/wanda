import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { registerSecret } from "../../logger.js";

/** Do not inherit nested-session markers, flags, plugin paths, NODE_OPTIONS or unrelated provider secrets. */
export function claudeAuthEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  const dir = env.CLAUDE_CONFIG_DIR;
  if (dir) {
    try {
      const stat = lstatSync(dir);
      if (!isAbsolute(dir) || realpathSync(dir) !== resolve(dir) || !stat.isDirectory() || (stat.mode & 0o022) || stat.uid !== process.getuid?.()) throw new Error();
      result.CLAUDE_CONFIG_DIR = resolve(dir);
    } catch { throw new Error("claude_unsafe_config_dir"); }
  }
  for (const key of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "ANTHROPIC_CUSTOM_HEADERS", "CLAUDE_CODE_OAUTH_TOKEN"]) {
    const value = env[key]; if (!value) continue;
    result[key] = value; registerSecret(value);
    if (key === "ANTHROPIC_CUSTOM_HEADERS") for (const header of value.split("\n")) registerSecret(header.slice(header.indexOf(":") + 1).trim());
  }
  return result;
}
export function claudeEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result = claudeAuthEnvironment(env);
  for (const key of ["HOME", "USER", "LOGNAME", "PATH", "LANG", "LC_ALL", "SHELL", "TMPDIR", "__CF_USER_TEXT_ENCODING",
    "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy",
    "ANTHROPIC_MODEL", "ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL"]) {
    if (env[key]) result[key] = env[key];
  }
  return result;
}
