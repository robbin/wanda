import { cronMount } from "../policy/brain-tools.js";
import { isPlainObject as object } from "../core/values.js";
import { existsSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { delimiter, isAbsolute } from "node:path";
import type { BrainMcpOptions, SessionOpenOptions, AgentBackendKind } from "./types.js";
import { log } from "../logger.js";

export type { BrainMcpOptions } from "./types.js";
// Callers may supply a structurally compatible runtime config. Never retain it in a backend.
export function brainMcpOptions({ defaultCwd, stateFile, allowedCwdRoots, mcpEnabled, historyArchiveEnabled,
  knowledgeRoot, knowledgeInbox, rgBinary, knowledgeSkills, wandaHome, sharedContextEnabled, rosterEnabled,
  cronTools, agentBackend, allowedIds, cronEnabled, cronDestination }: BrainMcpOptions): BrainMcpOptions {
  return { defaultCwd, stateFile, allowedCwdRoots: [...allowedCwdRoots], mcpEnabled, historyArchiveEnabled,
    ...(cronMount(cronTools) !== "none" && allowedIds?.size ? { cronTools, agentBackend, allowedIds: new Set(allowedIds), cronEnabled,
      ...(cronDestination ? { cronDestination: { chatId: cronDestination.chatId, threadId: cronDestination.threadId } } : {}) } : {}),
    knowledgeRoot, knowledgeInbox, ...(rgBinary ? { rgBinary } : {}), knowledgeSkills: knowledgeSkills?.slice(), wandaHome, sharedContextEnabled, rosterEnabled };
}

// Never widen a host's mount. Derive a new snapshot for each session, not a global mode switch.
export function sessionBrain(brain: BrainMcpOptions | undefined, options: SessionOpenOptions, agentBackend: AgentBackendKind) {
  if (!brain || !brain.cronTools || brain.cronTools === "none") return brain;
  const unattended = options.ephemeral && !options.interactive;
  return brainMcpOptions({ ...brain, agentBackend,
    cronTools: options.cronTools === "none" ? "none" : unattended || options.cronTools === "readonly" ? "readonly" : brain.cronTools,
    cronDestination: unattended ? undefined : options.cronDestination ?? brain.cronDestination });
}

export interface StdioMcpServer { name: string; command: string; args: string[]; env: Array<{ name: string; value: string }> }
export function stdioMcpCommand(module: "entry" | "sandboxed-fs-entry") {
  try {
    let entry = fileURLToPath(new URL(`../mcp/${module}.js`, import.meta.url)), args: string[] = [];
    if (!existsSync(entry) && import.meta.url.endsWith(".ts")) {
      // Source checkout only; tsx is an existing dev dependency. Installed builds use plain Node.
      entry = fileURLToPath(new URL(`../mcp/${module}.ts`, import.meta.url));
      args = ["--import", fileURLToPath(import.meta.resolve("tsx"))];
    }
    entry = realpathSync(entry);
    return { command: realpathSync(process.execPath), args: [...args, entry] };
  } catch { log("mcp_mount_unavailable"); return; }
}
export function buildBrainMcp(config: BrainMcpOptions): StdioMcpServer | undefined {
  if (config.mcpEnabled === false) return;
  const command = stdioMcpCommand("entry");
  if (!command) return;
  const env: StdioMcpServer["env"] = [];
  const mount = cronMount(config.cronTools);
  if (mount !== "none" && config.allowedIds?.size) {
    command.args.push("--cron");
    const destination = mount === "full" && config.cronDestination;
    const data = {
      agentBackend: config.agentBackend ?? "agy", allowedIds: [...config.allowedIds], cronEnabled: config.cronEnabled !== false,
      // Validate bare preflight commands like the scheduler without restoring PATH in the child.
      commandPath: (process.env.PATH ?? "").split(delimiter).filter(isAbsolute).join(delimiter),
      ...(destination && { cronDestination: { chatId: destination.chatId, threadId: destination.threadId } }),
    };
    env.push({ name: "WANDA_CRON_TOOLS", value: mount }, { name: "WANDA_CRON_CONFIG", value: JSON.stringify(data) });
  }
  return { name: "wanda-brain", ...command, env: [...env,
      { name: "DEFAULT_CWD", value: config.defaultCwd }, { name: "ALLOWED_CWD_ROOTS", value: config.allowedCwdRoots.join(",") },
      { name: "STATE_FILE", value: config.stateFile }, { name: "HISTORY_ARCHIVE_ENABLED", value: String(config.historyArchiveEnabled !== false) },
      { name: "WANDA_MCP_ENABLED", value: "true" },
      ...(config.knowledgeRoot ? [{ name: "KNOWLEDGE_ROOT", value: config.knowledgeRoot }] : []),
      ...(config.rgBinary ? [{ name: "RG_BINARY", value: config.rgBinary }] : []),
      ...(config.knowledgeRoot && config.knowledgeInbox ? [{ name: "KNOWLEDGE_INBOX", value: config.knowledgeInbox }] : []),
  ] };
}
function pairs(value: unknown): value is Array<{ name: string; value: string }> {
  return Array.isArray(value) && value.every(e => object(e) && typeof e.name === "string" && !!e.name && !/[\0=]/.test(e.name) && typeof e.value === "string" && !e.value.includes("\0"));
}
function validServer(value: unknown): value is Record<string, unknown> {
  if (!object(value) || typeof value.name !== "string" || !value.name) return false;
  if (value.type === "http" || value.type === "sse") return typeof value.url === "string" && pairs(value.headers);
  return (value.type === undefined || value.type === "stdio") && typeof value.command === "string" && !!value.command && !value.command.includes("\0") &&
    Array.isArray(value.args) && value.args.every(a => typeof a === "string" && !a.includes("\0")) && pairs(value.env);
}
/** Missing/malformed arrays are not repaired. Conflicts preserve the host's configuration,
 * disable this augmentation and log a closed event; never overwrite or replay the request. */
export function attachBrainMcp(params: Record<string, unknown>, server?: StdioMcpServer): Record<string, unknown> {
  if (!server || typeof params.cwd !== "string" || !isAbsolute(params.cwd) || params.cwd.includes("\0") ||
    (params.sessionId !== undefined && (typeof params.sessionId !== "string" || !params.sessionId)) ||
    !Array.isArray(params.mcpServers) || !params.mcpServers.every(validServer)) return params;
  const existing = params.mcpServers.filter(s => s.name === server.name);
  const normalizedEnv = (env: StdioMcpServer["env"]) => JSON.stringify([...env].sort((a, b) => a.name.localeCompare(b.name) || a.value.localeCompare(b.value)));
  if (existing.length) {
    if (!existing.every(s => (s.type === undefined || s.type === "stdio") && s.command === server.command &&
      JSON.stringify(s.args) === JSON.stringify(server.args) && pairs(s.env) && normalizedEnv(s.env) === normalizedEnv(server.env))) {
      log("mcp_mount_conflict"); return params;
    }
    // Keep the first identical definition (including unknown extensions), remove only duplicate copies.
    let seen = false;
    const servers = params.mcpServers.filter(s => s.name !== server.name || (!seen && (seen = true)));
    return servers.length === params.mcpServers.length ? params : { ...params, mcpServers: servers };
  }
  return { ...params, mcpServers: [...params.mcpServers, server] };
}
