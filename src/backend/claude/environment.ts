import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { registerSecret } from "../../logger.js";

const credentialName = /authorization|token|secret|key|cookie|password|signature|credential/i;

// Registration affects every subsequent message, not just the Claude child.
function registerUrlCredentials(value: string) {
  const url = URL.parse(value);
  if (!url) return;
  if (url.password) {
    registerSecret(url.password);
    try { registerSecret(decodeURIComponent(url.password)); } catch { /* malformed escape; keep the encoded form */ }
  }
  for (const [name, secret] of url.searchParams) if (credentialName.test(name) && secret.length >= 8) {
    registerSecret(secret); registerSecret(encodeURIComponent(secret));
  }
}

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
    result[key] = value;
    if (key === "ANTHROPIC_BASE_URL") registerUrlCredentials(value);
    else if (key === "ANTHROPIC_CUSTOM_HEADERS") {
      for (const header of value.split("\n")) {
        const colon = header.indexOf(":");
        if (colon < 1 || !credentialName.test(header.slice(0, colon))) continue;
        const secret = header.slice(colon + 1).trim().replace(/^Bearer\s+/i, "");
        if (secret.length >= 8) registerSecret(secret);
      }
    } else registerSecret(value);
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
