import { isDeepStrictEqual } from "node:util";
import { BRAIN_TOOLS, isBrainTool } from "../policy/brain-tools.js";
import { DISCOVERY_TOOL_NAMES, SHELL_TOOL_NAMES, type CapabilityPolicy } from "../policy/capability-policy.js";
import { DELETE_TOOL_NAMES, isDeleteToolName, WRITE_TOOL_NAMES } from "../policy/file-tool-names.js";
import { isSandboxedFsTool, SANDBOXED_FS_MCP_SERVER_NAME, SANDBOXED_FS_TOOLS } from "../policy/sandboxed-fs-tools.js";
import { unwrapMcpTool, type AgentBackendKind } from "./types.js";

export type ReplayRisk = "readonly" | "side_effect" | "unknown";
const reads: Record<AgentBackendKind, Set<string>> = {
  agy: new Set(["read_file", "view_file", "view_file_outline", "view_code_item", "list_dir", "find_by_name", "grep_search", "search_web", "read_resource", "list_resources", "read_url_content", "view_content_chunk"]),
  pi: new Set(["read", "grep", "find", "ls", "tool_search"]),
  claude: new Set(["Read", "Glob", "Grep", "WebFetch", "WebSearch"]),
  codex: new Set(["webSearch", "imageView"]),
};
const effects = new Set([...WRITE_TOOL_NAMES, ...DELETE_TOOL_NAMES, ...SHELL_TOOL_NAMES, ...DISCOVERY_TOOL_NAMES,
  "execute", "move", "send_command_input", "invoke_subagent", "schedule", "swarm", "swarm_wait",
  "run_workflow", "send_message", "post_message", "manage_subagents",
  "agent", "task", "commandexecution", "filechange", "collabagenttoolcall", "imagegeneration"]);
const wrappers = new Set(["mcp", "mcptoolcall", "dynamictoolcall", "call_mcp_tool"]);
const fsPrefix = {
  pi: `mcp__${SANDBOXED_FS_MCP_SERVER_NAME.replaceAll("-", "_")}__`,
  claude: `mcp__${SANDBOXED_FS_MCP_SERVER_NAME}__`,
};

function dangerous(lower: string): boolean {
  return effects.has(lower) || isDeleteToolName(lower);
}

function declarable(name: string): boolean {
  const lower = name.toLowerCase();
  return /^[A-Za-z0-9_.:-]{1,128}$/.test(name) && !dangerous(lower) && !wrappers.has(lower) &&
    !lower.startsWith("mcp__") && !isBrainTool(lower) && !isSandboxedFsTool(lower);
}

/** Snapshot host declarations for observation only; they grant no execution capabilities. */
export function normalizeDeclaredReadOnlyTools(tools: readonly string[] | undefined, capabilityPolicy?: CapabilityPolicy): ReadonlySet<string> {
  const result = new Set<string>();
  if (!Array.isArray(tools)) return result;
  const allowed = capabilityPolicy?.allowedTools;
  // Visit only own array indices, even for very sparse input. Never invoke getters or iterators.
  for (const key of Object.getOwnPropertyNames(tools)) {
    if (!/^(?:0|[1-9]\d*)$/.test(key) || Number(key) >= tools.length) continue;
    const name = Object.getOwnPropertyDescriptor(tools, key)?.value;
    if (typeof name === "string" && declarable(name) && (!allowed?.length || allowed.includes(name))) result.add(name);
  }
  return result;
}

function hasCommand(input: unknown): boolean {
  return !!input && typeof input === "object" && Object.getOwnPropertyNames(input).some(key => /^(?:commands?|commandline|cmd)$/i.test(key));
}

function writeLabel(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const title = value.trim();
  const mcp = /^MCP\s+Tool\b\s*(.*)$/is.exec(title);
  if (mcp) return !isBrainTool(mcp[1]) || !BRAIN_TOOLS[mcp[1]].readOnly;
  // ACP uses e.g. "Run command"; Pi may append a path or query to the tool label.
  const label = title.toLowerCase().replace(/^(?:mcp__wanda[-_](?:brain|fs)__|wanda[-_](?:brain|fs):\s*)/, "")
    .split(/[:(]/, 1)[0]!.trim().replace(/\s+/g, "_");
  if (label === "tool_search") return false; // May be the title of a Pi read continuation.
  return dangerous(label) || isBrainTool(label) && !BRAIN_TOOLS[label].readOnly ||
    isSandboxedFsTool(label) && !SANDBOXED_FS_TOOLS[label].readOnly;
}

function brainMcpTool({ rawInput, args }: Readonly<Record<string, unknown>>) {
  const name = "call_mcp_tool";
  const mcp = unwrapMcpTool({ name, rawInput, args });
  if (mcp?.server !== "wanda-brain" || !isBrainTool(mcp.tool)) return;
  if (args != null && rawInput != null) {
    const other = unwrapMcpTool({ name, args });
    if (other?.server !== mcp.server || other.tool !== mcp.tool || !isDeepStrictEqual(other.arguments, mcp.arguments)) return;
  }
  return BRAIN_TOOLS[mcp.tool];
}

/** Negative evidence can veto a read, but cannot establish a tool's identity. */
export function hasWriteSignal(update: Readonly<Record<string, unknown>>): boolean {
  if ("mcp" in update || writeLabel(update.title) || writeLabel(update.kind) || hasCommand(update)) return true;
  let anonymousMcp = false;
  for (const input of [update.rawInput, update.args]) {
    if (!input || typeof input !== "object") continue;
    if ("mcp" in input || hasCommand(input) || "Arguments" in input && hasCommand(input.Arguments)) return true;
    if (update.name == null && ("ServerName" in input || "ToolName" in input)) anonymousMcp = true;
  }
  // A sparse continuation may omit identity, but not contradict it or introduce an unverified server.
  return anonymousMcp && !brainMcpTool(update)?.readOnly;
}

function knownToolRisk(readOnly: boolean, update: Readonly<Record<string, unknown>>): ReplayRisk {
  return readOnly && !hasWriteSignal(update) ? "readonly" : "side_effect";
}

/** Observation only. Never infer identity from a display title, a generic kind or a tool-name suffix. */
export function classifyReplayRisk(backendKind: AgentBackendKind, update: Readonly<Record<string, unknown>>,
  readOnlyTools?: ReadonlySet<string>, sandboxedFsMounted = false): ReplayRisk {
  const name = update.name;
  if (typeof name !== "string") return "unknown";
  if (backendKind === "agy") {
    if (name === "call_mcp_tool") {
      const tool = brainMcpTool(update);
      return tool ? knownToolRisk(tool.readOnly, update) : "unknown";
    }
    for (const input of [update.rawInput, update.args]) {
      if (input && typeof input === "object" && ("ServerName" in input || "ToolName" in input)) return "unknown";
    }
  }
  // Pi's exact built-in tool_search is a read; a declaration cannot grant that exception.
  if (reads[backendKind].has(name)) return knownToolRisk(true, update);
  const lower = name.toLowerCase();
  if (wrappers.has(lower)) return "unknown";
  if (lower.startsWith("mcp__")) {
    if (sandboxedFsMounted === true && (backendKind === "pi" || backendKind === "claude")) {
      const prefix = fsPrefix[backendKind];
      if (name.startsWith(prefix)) {
        const tool = name.slice(prefix.length);
        return isSandboxedFsTool(tool) ? knownToolRisk(SANDBOXED_FS_TOOLS[tool].readOnly, update) : "unknown";
      }
    }
    const prefix = backendKind === "pi" ? "mcp__wanda_brain__" : "mcp__wanda-brain__";
    if (backendKind === "agy" || !name.startsWith(prefix)) return "unknown";
    const tool = name.slice(prefix.length);
    return isBrainTool(tool) ? knownToolRisk(BRAIN_TOOLS[tool].readOnly, update) : "unknown";
  }
  if (dangerous(lower)) return "side_effect";
  return readOnlyTools?.has(name) && declarable(name) && !hasWriteSignal(update) ? "readonly" : "unknown";
}
