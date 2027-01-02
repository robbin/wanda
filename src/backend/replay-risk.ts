import { BRAIN_TOOLS, isBrainTool } from "../policy/brain-tools.js";
import { DISCOVERY_TOOL_NAMES, SHELL_TOOL_NAMES, type CapabilityPolicy } from "../policy/capability-policy.js";
import { DELETE_TOOL_NAMES, WRITE_TOOL_NAMES } from "../policy/file-tool-names.js";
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
  "send_command_input", "invoke_subagent", "swarm", "run_workflow", "send_message", "manage_subagents",
  "agent", "task", "commandexecution", "filechange", "collabagenttoolcall", "imagegeneration"]);
const wrappers = new Set(["mcptoolcall", "dynamictoolcall", "call_mcp_tool"]);
const fsPrefix = {
  pi: `mcp__${SANDBOXED_FS_MCP_SERVER_NAME.replaceAll("-", "_")}__`,
  claude: `mcp__${SANDBOXED_FS_MCP_SERVER_NAME}__`,
};

function declarable(name: string): boolean {
  const lower = name.toLowerCase();
  return /^[A-Za-z0-9_.:-]{1,128}$/.test(name) && !effects.has(lower) && !wrappers.has(lower) &&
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
  return !!input && typeof input === "object" && Object.keys(input).some(key => /^(?:command|commandline|cmd)$/i.test(key));
}

function writeLabel(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const label = value.trim().toLowerCase();
  if (label === "tool_search") return false; // May be the title of a Pi read continuation.
  if (effects.has(label) || /^(?:execute|delete|move)$/.test(label)) return true;
  const tool = label.replace(/^mcp__wanda[-_](?:brain|fs)__/, "");
  return isBrainTool(tool) && !BRAIN_TOOLS[tool].readOnly || isSandboxedFsTool(tool) && !SANDBOXED_FS_TOOLS[tool].readOnly;
}

/** Negative evidence can veto a read, but cannot establish a tool's identity. */
export function hasWriteSignal(update: Readonly<Record<string, unknown>>): boolean {
  if (writeLabel(update.title) || writeLabel(update.kind) || hasCommand(update)) return true;
  for (const input of [update.rawInput, update.args]) {
    if (!input || typeof input !== "object") continue;
    if (hasCommand(input) || "Arguments" in input && hasCommand(input.Arguments)) return true;
    if (update.name == null && "ToolName" in input && writeLabel(input.ToolName)) return true;
  }
  return false;
}

/** Observation only. Never infer identity from a display title, a generic kind or a tool-name suffix. */
export function classifyReplayRisk(backendKind: AgentBackendKind, update: Readonly<Record<string, unknown>>,
  readOnlyTools?: ReadonlySet<string>): ReplayRisk {
  const name = update.name;
  if (typeof name !== "string") return "unknown";
  if (backendKind === "agy") {
    if (hasWriteSignal(update)) return "side_effect";
    if (name === "call_mcp_tool") {
      const mcp = unwrapMcpTool(update);
      if (mcp?.server !== "wanda-brain" || !isBrainTool(mcp.tool)) return "unknown";
      if (update.args != null && update.rawInput != null) {
        const other = unwrapMcpTool({ name, args: update.args });
        if (other?.server !== mcp.server || other.tool !== mcp.tool) return "unknown";
      }
      return BRAIN_TOOLS[mcp.tool].readOnly ? "readonly" : "side_effect";
    }
    for (const input of [update.rawInput, update.args]) {
      if (input && typeof input === "object" && ("ServerName" in input || "ToolName" in input)) return "unknown";
    }
  }
  // Pi's exact built-in tool_search is a read; a declaration cannot grant that exception.
  if (reads[backendKind].has(name)) return "readonly";
  const lower = name.toLowerCase();
  if (wrappers.has(lower)) return "unknown";
  if (effects.has(lower)) return "side_effect";
  if (lower.startsWith("mcp__")) {
    if (backendKind === "pi" || backendKind === "claude") {
      const prefix = fsPrefix[backendKind];
      if (name.startsWith(prefix)) {
        const tool = name.slice(prefix.length);
        return !isSandboxedFsTool(tool) ? "unknown" : SANDBOXED_FS_TOOLS[tool].readOnly ? "readonly" : "side_effect";
      }
    }
    const prefix = backendKind === "pi" ? "mcp__wanda_brain__" : "mcp__wanda-brain__";
    if (backendKind === "agy" || !name.startsWith(prefix)) return "unknown";
    const tool = name.slice(prefix.length);
    return !isBrainTool(tool) ? "unknown" : BRAIN_TOOLS[tool].readOnly ? "readonly" : "side_effect";
  }
  return readOnlyTools?.has(name) && declarable(name) && !hasWriteSignal(update) ? "readonly" : "unknown";
}
