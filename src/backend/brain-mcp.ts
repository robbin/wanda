import { isPlainObject as object } from "../core/values.js";
import { existsSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isAbsolute } from "node:path";
import type { BrainMcpOptions } from "./types.js";
import { log } from "../logger.js";

export type { BrainMcpOptions } from "./types.js";
// Callers may supply a structurally compatible runtime config. Never retain it in a backend.
export function brainMcpOptions({ defaultCwd, stateFile, allowedCwdRoots, mcpEnabled, historyArchiveEnabled,
  knowledgeRoot, knowledgeInbox, rgBinary, knowledgeSkills, wandaHome, sharedContextEnabled, rosterEnabled }: BrainMcpOptions): BrainMcpOptions {
  return { defaultCwd, stateFile, allowedCwdRoots: [...allowedCwdRoots], mcpEnabled, historyArchiveEnabled,
    knowledgeRoot, knowledgeInbox, ...(rgBinary ? { rgBinary } : {}), knowledgeSkills: knowledgeSkills?.slice(), wandaHome, sharedContextEnabled, rosterEnabled };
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
  return { name: "wanda-brain", ...command, env: [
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
