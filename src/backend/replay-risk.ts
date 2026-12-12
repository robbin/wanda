import { unwrapMcpTool, type AgentBackendKind } from "./types.js";

export type ReplayRisk = "readonly" | "side_effect" | "unknown";
const brainReads = new Set(["memory_read", "session_search", "knowledge_search", "knowledge_overview", "knowledge_links", "knowledge_health"]);
const brainWrites = new Set(["memory_write", "knowledge_capture"]);
const reads: Record<AgentBackendKind, Set<string>> = {
  agy: new Set(["read_file", "view_file", "view_file_outline", "view_code_item", "list_dir", "find_by_name", "grep_search", "search_web", "read_resource", "list_resources", "read_url_content", "view_content_chunk"]),
  pi: new Set(["read", "grep", "find", "ls", "tool_search"]),
  claude: new Set(["Read", "Glob", "Grep", "WebFetch", "WebSearch"]),
  codex: new Set(["webSearch", "imageView"]),
};
const effects = new Set(["write_file", "edit_file", "write_to_file", "replace_file_content", "multi_replace_file_content",
  "delete_file", "move_file", "rename_file", "create_file", "patch_file", "run_command", "send_command_input", "shell", "powershell", "exec", "terminal",
  "invoke_subagent", "swarm", "run_workflow", "send_message", "manage_subagents", "write", "edit", "bash", "codemode",
  "Write", "Edit", "NotebookEdit", "Bash", "Agent", "Task", "commandExecution", "fileChange", "collabAgentToolCall", "imageGeneration"]);

/** Observation only. Never infer identity from a display title, a generic kind or a tool-name suffix. */
export function classifyReplayRisk(backendKind: AgentBackendKind, update: Readonly<Record<string, unknown>>): ReplayRisk {
  const name = update.name;
  if (typeof name !== "string") return "unknown";
  if (backendKind === "agy" && name !== "call_mcp_tool") {
    // Conflicting signals on approvals or tool updates must never downgrade a command to a read.
    if ((typeof update.kind === "string" && ["execute", "edit", "delete", "move"].includes(update.kind)) ||
        (typeof update.title === "string" && effects.has(update.title))) return "side_effect";
    for (const input of [update.rawInput, update.args]) {
      if (!input || typeof input !== "object") continue;
      if ("ServerName" in input || "ToolName" in input) return "unknown";
      if (Object.keys(input).some(key => /^(?:command|commandline|cmd)$/i.test(key))) return "side_effect";
    }
  }
  if (reads[backendKind].has(name)) return "readonly";
  if (effects.has(name)) return "side_effect";
  let tool: string | undefined;
  if (backendKind === "agy") {
    const mcp = unwrapMcpTool(update);
    if (mcp?.server !== "wanda-brain") return "unknown";
    if (update.args != null && update.rawInput != null) {
      const other = unwrapMcpTool({ name, args: update.args });
      if (other?.server !== mcp.server || other.tool !== mcp.tool) return "unknown";
    }
    tool = mcp.tool;
  } else {
    const prefix = backendKind === "pi" ? "mcp__wanda_brain__" : backendKind === "claude" ? "mcp__wanda-brain__" : undefined;
    if (prefix && name.startsWith(prefix)) tool = name.slice(prefix.length);
  }
  if (tool && brainReads.has(tool)) return "readonly";
  return tool && brainWrites.has(tool) ? "side_effect" : "unknown";
}
