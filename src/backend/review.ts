import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { resolve } from "node:path";
import { registerSecret } from "../core/secrets.js";
import type { BrainConfig } from "../config.js";
import { readBoundedFile, writeFileAtomic } from "../core/safe-fs.js";
import type { AgentBackend } from "./types.js";
import { AgyBackend } from "./agy/client.js";
import { StdioTransport } from "./agy/transport.js";
import { ClaudeCodeClient } from "./claude/client.js";
import { CLAUDE_AUTH_KEYS, claudeAuthEnvironment } from "./claude/environment.js";
import { CodexAppServerClient } from "./codex/client.js";
import { copyPiReviewModelsFile, isPiFileSource, resolvePiReviewAgentDir } from "./pi/resources.js";
import { PiRpcClient } from "./pi/rpc-client.js";

export interface ReviewPromptOptions {
  extraEnv?: Record<string, string>;
  isolatedPiAgentDir?: boolean;
  /** Private models.json source, read into a fresh isolated Pi profile for each review. */
  piModelsFile?: string;
  /** Disable automatic retries and idle cache warming in a fresh isolated Pi profile. */
  piDisableRetries?: boolean;
  thinking?: string;
  effort?: string;
}

// Accept provider credentials only, never arbitrary launch flags, paths or loader settings.
function credentials(extra: Record<string, string>) {
  const entries = Object.entries(extra);
  for (const [key, value] of entries) {
    if (!/^[A-Z][A-Z0-9_]*_(?:API_KEY|AUTH_TOKEN|ACCESS_TOKEN|OAUTH_TOKEN)$/.test(key) ||
        /^(?:WECHAT|TELEGRAM|XDG|WANDA|PI|NODE|GEMINI_FALLBACK)_/.test(key) ||
        typeof value !== "string" || !value || /[\0\r\n]/.test(value)) throw new Error("invalid_review_env");
  }
  for (const [, value] of entries) registerSecret(value);
  return Object.fromEntries(entries);
}

function baseEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  for (const key of ["HOME", "PATH", "LANG", "LC_ALL"]) if (env[key] !== undefined) result[key] = env[key];
  for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy"]) {
    const value = env[key]; if (!value) continue;
    if (/no_proxy/i.test(key)) { if (/^[\w.*,:\-\[\] ]+$/.test(value)) result[key] = value; continue; }
    try { const u = new URL(value); if (["http:", "https:", "socks5:", "socks5h:"].includes(u.protocol) && !u.username && !u.password && !u.search && !u.hash) result[key] = value; } catch { /* No credential-bearing proxy forwarding. */ }
  }
  return result;
}

// Keep the runner independent of the interactive client's launch environment.
// Provider-specific validation and private auth copies still happen per sandbox.
export function reviewSourceEnvironment(kind: BrainConfig["agentBackend"], env: NodeJS.ProcessEnv) {
  const source = baseEnvironment(env);
  if (kind === "pi" && env.PI_CODING_AGENT_DIR !== undefined) source.PI_CODING_AGENT_DIR = env.PI_CODING_AGENT_DIR;
  if (kind === "codex") source.CODEX_HOME = env.CODEX_HOME;
  if (kind === "claude") {
    for (const key of ["CLAUDE_CONFIG_DIR", ...CLAUDE_AUTH_KEYS]) if (env[key]) source[key] = env[key];
  }
  return source;
}

export function reviewChildEnvironment(env: NodeJS.ProcessEnv, root: string): NodeJS.ProcessEnv {
  return { ...baseEnvironment(env), TMPDIR: root, XDG_CONFIG_HOME: resolve(root, "config"), XDG_CACHE_HOME: resolve(root, "cache"), XDG_DATA_HOME: resolve(root, "data") };
}

// No brain, runtime route, project directory or fallback API. Plan is not an OS sandbox.
function client(config: Partial<BrainConfig>, source: NodeJS.ProcessEnv, root: string, cwd: string, options: ReviewPromptOptions): AgentBackend {
  const env = { ...reviewChildEnvironment(source, root), ...options.extraEnv };
  switch (config.agentBackend) {
    case "pi": {
      const isolated = options.isolatedPiAgentDir === true || options.extraEnv !== undefined ||
        options.piModelsFile !== undefined || options.piDisableRetries === true;
      const agentDir = isolated ? undefined : source.PI_CODING_AGENT_DIR;
      if (agentDir === "" && options.isolatedPiAgentDir === false) throw new Error("pi_unsafe_agent_dir");
      if (isolated || agentDir === "") {
        env.HOME = root;
        env.PI_CODING_AGENT_DIR = resolve(root, "pi-agent");
        mkdirSync(env.PI_CODING_AGENT_DIR, { mode: 0o700 });
        if (options.piModelsFile !== undefined) copyPiReviewModelsFile(options.piModelsFile, env.PI_CODING_AGENT_DIR);
        if (options.piDisableRetries === true) {
          const result = writeFileAtomic(resolve(env.PI_CODING_AGENT_DIR, "settings.json"), JSON.stringify({
            retry: { enabled: false, maxRetries: 0, provider: { maxRetries: 0, maxRetryDelayMs: 0 } },
            cacheWarming: "off",
          }), { mode: 0o600, createOnly: true });
          if (result.uncertain) throw new Error("directory_sync_failed");
        }
      } else if (agentDir !== undefined) {
        env.PI_CODING_AGENT_DIR = resolvePiReviewAgentDir(agentDir, source.HOME);
      }
      return new PiRpcClient({ env, binary: config.piBinary, stateFile: resolve(root, "state.json"),
        geminiApiKey: options.extraEnv?.GEMINI_API_KEY, model: config.piModel, thinking: options.thinking ?? config.piThinking, noTools: true });
    }
    case "claude": return new ClaudeCodeClient({ env: options.extraEnv ? env : { ...env, ...claudeAuthEnvironment(source) },
      binary: config.claudeBinary, model: config.claudeModel, effort: options.effort ?? config.claudeEffort, noTools: true });
    case "codex": {
      // Don't load user plugins, hooks or MCP servers. A refresh only modifies this private copy.
      const home = resolve(root, "codex");
      mkdirSync(home, { mode: 0o700 });
      if (!options.extraEnv) {
        const auth = readBoundedFile(resolve(source.CODEX_HOME || resolve(source.HOME || homedir(), ".codex"), "auth.json"),
          256 * 1024, { noFollow: true, singleLink: true });
        try {
          if (auth.stat.mode & 0o077 || auth.stat.uid !== process.getuid?.()) throw new Error("unsafe_auth");
          writeFileSync(resolve(home, "auth.json"), auth.data, { flag: "wx", mode: 0o600 });
        } finally { auth.data.fill(0); }
      }
      writeFileSync(resolve(home, "config.toml"), `cli_auth_credentials_store = "file"
web_search = "disabled"
sandbox_mode = "read-only"
[skills]
config = []
include_instructions = false
[skills.bundled]
enabled = false
[features]
hooks = false
plugins = false
shell_tool = false
shell_snapshot = false
image_generation = false
view_image = false
multi_agent = false
skill_mcp_dependency_install = false
apps = false
`, { mode: 0o600 });
      return new CodexAppServerClient({ binary: config.codexBinary, env: { ...env, HOME: root, CODEX_HOME: home },
        model: config.codexModel, effort: options.effort ?? config.codexEffort, toolsDisabledCwd: cwd });
    }
    default: return new AgyBackend(() => new StdioTransport({ cwd, env, binary: config.agyBinary ?? "agy", geminiApiKey: options.extraEnv?.GEMINI_API_KEY,
      args: ["acp", "--process-per-session", "--gemini-dir", resolve(root, "gemini"), "--app-data-dir", "wanda-review",
        "--include-default-customizations=false", "--disable-telemetry", "--sandbox", "--log-file", resolve(root, "agy.log")] }));
  }
}

export function reviewPrompt(config: Partial<BrainConfig>, env: NodeJS.ProcessEnv, options: ReviewPromptOptions = {}) {
  const { piModelsFile, piDisableRetries, isolatedPiAgentDir, extraEnv, thinking, effort } = options;
  if (extraEnv !== undefined && isolatedPiAgentDir === false) throw new Error("invalid_review_env");
  if ((piDisableRetries !== undefined && typeof piDisableRetries !== "boolean") ||
      (piDisableRetries === true && isolatedPiAgentDir === false))
    throw new Error("invalid_review_pi_retries");
  if (piModelsFile !== undefined && (!isPiFileSource(piModelsFile) ||
      (isolatedPiAgentDir !== undefined && isolatedPiAgentDir !== true)))
    throw new Error("invalid_review_pi_models_file");
  if (thinking !== undefined && !/^[a-z][a-z0-9_-]{0,63}$/.test(thinking))
    throw new Error("invalid_review_thinking");
  const { agentBackend, agyBinary, piBinary, piModel, piThinking, claudeBinary, claudeModel, claudeEffort,
    codexBinary, codexModel, codexEffort } = config;
  const backendOptions = { agentBackend, agyBinary, piBinary, piModel, piThinking, claudeBinary, claudeModel, claudeEffort,
    codexBinary, codexModel, codexEffort };
  const settings = { piModelsFile, piDisableRetries, isolatedPiAgentDir, thinking, effort,
    extraEnv: extraEnv === undefined ? undefined : credentials(extraEnv) };
  return async (prompt: string, signal: AbortSignal, referenceStart?: number) => {
    signal.throwIfAborted();
    if (Buffer.byteLength(prompt) > 128 * 1024) throw new Error("review_input_too_large");
    const temp = mkdtempSync(resolve(tmpdir(), "wanda-review-"));
    try {
      const root = realpathSync(temp), cwd = resolve(root, "work");
      mkdirSync(cwd, { mode: 0o700 });
      const backend = client(backendOptions, env, root, cwd, settings);
      const blocked = new AbortController(), stop = AbortSignal.any([signal, blocked.signal]);
      const deny = () => blocked.abort(new Error("review_tool_denied"));
      let id: string | undefined, output = "", bytes = 0;
      let disposing: Promise<void> | undefined;
      const dispose = () => { disposing ??= backend.dispose(); void disposing.catch(() => {}); };
      stop.addEventListener("abort", dispose, { once: true });
      try {
        backend.onPermissionRequest(deny);
        backend.onElicitationRequest(deny);
        backend.onSessionUpdate((session, update) => {
          if (update.sessionUpdate.startsWith("tool_call")) return deny();
          if (session !== id) return;
          const content = update.content as { text?: string } | undefined;
          if (update.sessionUpdate === "agent_message_chunk" && typeof content?.text === "string") {
            bytes += Buffer.byteLength(content.text);
            if (bytes > 128 * 1024) return blocked.abort(new Error("review_output_too_large"));
            output += content.text;
          }
        });
        await backend.ensureConnected();
        stop.throwIfAborted();
        const session = await backend.newSession(cwd, { ephemeral: true, approvalMode: "plan", signal: stop });
        id = session.sessionId;
        const mode = session.configOptions.find(o => o.id === "mode");
        if (mode?.currentValue !== "plan" && (!mode?.options.some(o => o.value === "plan") ||
          !(await backend.setConfigOption(id, "mode", "plan", { signal: stop })).some(o => o.id === "mode" && o.currentValue === "plan")))
          throw new Error("plan_required");
        stop.throwIfAborted();
        if (referenceStart !== undefined && backend.sanitizeInjectedContext) {
          prompt = prompt.slice(0, referenceStart) + backend.sanitizeInjectedContext(id, prompt.slice(referenceStart), { format: "json" });
          // The raw window is capped at 128 KiB. JSON escaping adds five bytes per token of at least two.
          if (Buffer.byteLength(prompt) > 512 * 1024) throw new Error("review_input_too_large");
        }
        const result = await backend.prompt(id, prompt, { signal: stop }).promise;
        stop.throwIfAborted();
        if (result.stopReason !== "end_turn" || result.interrupted) throw new Error("review_interrupted");
        return output;
      } catch (e) {
        stop.throwIfAborted();
        throw e;
      } finally {
        stop.removeEventListener("abort", dispose);
        await (disposing ?? backend.dispose());
      }
    } finally { rmSync(temp, { recursive: true, force: true }); }
  };
}
