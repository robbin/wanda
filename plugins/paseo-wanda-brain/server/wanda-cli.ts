import { spawn } from "node:child_process";
import type { ResolvedProviderBinding } from "./config.js";

const MAX_STDOUT_BYTES = 512 * 1024;
const CLI_TIMEOUT_MS = 10_000;

// Minimal OS/runtime allowlist for child wanda CLI processes so host secrets and ambient Wanda vars never leak.
const ALLOWED_CHILD_ENV_KEYS = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "TMPDIR",
  "TEMP",
  "TMP",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_STATE_HOME",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "SYSTEMROOT",
  "COMSPEC",
  "PATHEXT",
  "APPDATA",
  "LOCALAPPDATA",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
]);

export interface BrainMcpSpec {
  name: string;
  type: "stdio";
  command: string;
  args: string[];
  env: Record<string, string>;
}

export interface BrainContextPayload {
  profile: string;
  defaultCwd: string;
  historyArchiveEnabled: boolean;
  mcpEnabled: boolean;
  proxySource: string;
  instructions: string;
  mcpServer: BrainMcpSpec | null;
}

export interface HistoryAppendRequest {
  role: "user" | "assistant";
  kind: "message" | "partial";
  origin?: "interactive";
  chatKey?: string;
  sessionId: string;
  cwd: string;
  expectedDefaultCwd?: string;
  text: string;
  idempotencyKey: string;
}

export interface HistoryAppendResponse {
  kind: "ok" | "error";
  status: "appended" | "duplicate" | "disabled" | "empty" | "failed" | "target_mismatch";
  id?: string;
}

export interface WandaCliRunner {
  fetchBrainContext(
    binding: ResolvedProviderBinding,
    sessionCwd: string,
    signal?: AbortSignal,
  ): Promise<BrainContextPayload>;
  appendHistory(
    binding: ResolvedProviderBinding,
    payload: HistoryAppendRequest,
    signal?: AbortSignal,
  ): Promise<HistoryAppendResponse>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function buildChildEnv(binding: ResolvedProviderBinding, baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined || !ALLOWED_CHILD_ENV_KEYS.has(key)) continue;
    clean[key] = value;
  }
  clean.WANDA_HOME = binding.wandaHome;
  return clean;
}

export function buildSelectorArgs(binding: ResolvedProviderBinding): { prefix: string[]; suffix: string[] } {
  if (binding.envFile) {
    return { prefix: [], suffix: ["--env-file", binding.envFile] };
  }
  // Always pass explicit -p <profile> (including "default") to prevent ambient selector drift.
  return { prefix: ["-p", binding.profile ?? "default"], suffix: [] };
}

function runWandaCommand(
  binary: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  stdinText?: string,
  signal?: AbortSignal,
): Promise<{ stdout: string; code: number | null }> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, {
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      env,
    });

    const stdoutChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let settled = false;

    const finish = (err?: Error, result?: { stdout: string; code: number | null }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (err) reject(err);
      else resolve(result!);
    };

    const killChild = () => {
      try { child.kill("SIGTERM"); } catch { /* ignore */ }
    };

    const onAbort = () => {
      killChild();
      finish(new Error("wanda_cli_aborted"));
    };

    const timer = setTimeout(() => {
      killChild();
      finish(new Error("wanda_cli_timeout"));
    }, CLI_TIMEOUT_MS);

    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.byteLength;
      if (stdoutBytes > MAX_STDOUT_BYTES) {
        killChild();
        finish(new Error("wanda_cli_stdout_overflow"));
        return;
      }
      stdoutChunks.push(chunk);
    });

    // Drain stderr without echoing raw output into logs.
    child.stderr.resume();

    child.on("error", () => finish(new Error("wanda_cli_spawn_failed")));
    child.on("close", (code) => {
      finish(undefined, {
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        code,
      });
    });

    child.stdin.on("error", () => { /* handled via close/error */ });
    if (stdinText !== undefined) {
      child.stdin.end(stdinText, "utf8");
    } else {
      child.stdin.end();
    }
  });
}

function parseMcpSpec(raw: unknown): BrainMcpSpec | null {
  if (raw === null || raw === undefined) return null;
  if (!isPlainObject(raw)) throw new Error("invalid_mcp_spec");
  if (
    typeof raw.name !== "string" || !raw.name ||
    raw.type !== "stdio" ||
    typeof raw.command !== "string" || !raw.command ||
    !Array.isArray(raw.args) || !raw.args.every((a) => typeof a === "string") ||
    !isPlainObject(raw.env)
  ) {
    throw new Error("invalid_mcp_spec");
  }
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw.env)) {
    if (typeof v !== "string") throw new Error("invalid_mcp_spec");
    env[k] = v;
  }
  return {
    name: raw.name,
    type: "stdio",
    command: raw.command,
    args: raw.args,
    env,
  };
}

function parseBrainContextPayload(stdout: string): BrainContextPayload {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout);
  } catch {
    throw new Error("invalid_brain_context_json");
  }
  if (
    !isPlainObject(raw) ||
    typeof raw.profile !== "string" ||
    typeof raw.defaultCwd !== "string" ||
    typeof raw.historyArchiveEnabled !== "boolean" ||
    typeof raw.mcpEnabled !== "boolean" ||
    typeof raw.proxySource !== "string" ||
    typeof raw.instructions !== "string"
  ) {
    throw new Error("invalid_brain_context_shape");
  }
  return {
    profile: raw.profile,
    defaultCwd: raw.defaultCwd,
    historyArchiveEnabled: raw.historyArchiveEnabled,
    mcpEnabled: raw.mcpEnabled,
    proxySource: raw.proxySource,
    instructions: raw.instructions,
    mcpServer: parseMcpSpec(raw.mcpServer),
  };
}

export const defaultWandaCliRunner: WandaCliRunner = {
  async fetchBrainContext(binding, sessionCwd, signal) {
    const { prefix, suffix } = buildSelectorArgs(binding);
    const args = [...prefix, "brain-context", "--cwd", sessionCwd, "--json", ...suffix];
    const { stdout, code } = await runWandaCommand(
      binding.wandaBinary,
      args,
      buildChildEnv(binding),
      undefined,
      signal,
    );
    if (code !== 0) {
      throw new Error(`wanda_brain_context_exit_${code ?? "signal"}`);
    }
    const payload = parseBrainContextPayload(stdout);
    if (binding.profile && payload.profile !== binding.profile) {
      throw new Error("brain_profile_mismatch");
    }
    return payload;
  },

  async appendHistory(binding, payload, signal) {
    const { prefix, suffix } = buildSelectorArgs(binding);
    const args = [...prefix, "history", "append", "--stdin", "--json", ...suffix];
    const { stdout, code } = await runWandaCommand(
      binding.wandaBinary,
      args,
      buildChildEnv(binding),
      JSON.stringify(payload),
      signal,
    );
    let raw: unknown;
    try {
      raw = stdout.trim() ? JSON.parse(stdout) : undefined;
    } catch {
      raw = undefined;
    }
    if (isPlainObject(raw) && (raw.kind === "ok" || raw.kind === "error") && typeof raw.status === "string") {
      if (code === 0 || raw.status === "target_mismatch") {
        return {
          kind: raw.kind,
          status: raw.status as HistoryAppendResponse["status"],
          ...(typeof raw.id === "string" ? { id: raw.id } : {}),
        };
      }
    }
    if (code !== 0) {
      throw new Error(`wanda_history_append_exit_${code ?? "signal"}`);
    }
    throw new Error(raw === undefined ? "invalid_history_append_json" : "invalid_history_append_shape");
  },
};
