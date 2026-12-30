// Shared by the RPC launcher and the directly loaded extension.
import { capabilityDenial, mcpServerAllowed, type CapabilityPolicy, type CapabilityTool, type NormalizedCapabilityPolicy } from "../../policy/capability-policy.js";
import { isBrainTool } from "../../policy/brain-tools.js";
import { isSandboxedFsTool, sandboxedFsToolEnabled, SANDBOXED_FS_MCP_SERVER_NAME } from "../../policy/sandboxed-fs-tools.js";

export const PI_TOOL_NAME = /^[\w.:-]{1,128}$/;
export const INTERNAL_POLICY_COMMAND = "wanda-internal-policy";
export const POLICY_REPORT = "[WANDA_POLICY_V1] ";
const shell = ["bash", "powershell"], dynamic = ["codemode", "tool_search"];
const files = ["read", "write", "edit", "grep", "find", "ls"];
const builtins = new Set([...shell, ...dynamic, ...files]);
const aliases = new Set(["read_file", "write_file", "edit_file", "view_file", "view_file_outline", "view_code_item", "patch_file",
  "move_file", "rename_file", "create_file", "write_to_file", "replace_file_content", "multi_replace_file_content",
  "list_dir", "list_directory", "find_by_name", "grep_search", "rm_file", "delete_file", "remove_file", "unlink_file",
  "apply_patch", "multiedit", "multi_edit", "glob", "notebookedit"]);

function directPrefix(server: string) {
  return `mcp__${server.replaceAll("-", "_")}__`;
}

export function piCapabilityTool(name: string, servers?: readonly string[], filesystem?: CapabilityPolicy["filesystem"]): CapabilityTool | undefined {
  if (!PI_TOOL_NAME.test(name)) return;
  const lower = name.toLowerCase();
  if (lower.startsWith("mcp__")) {
    const parts = name.split("__"), server = parts[1], tool = parts[2];
    if (parts.length !== 3 || parts[0] !== "mcp" || !server || !tool || !/^[\w-]+$/.test(server) || !/^[\w-]+$/.test(tool)) return;
    // Only an exact, unique registration can claim the middle segment.
    const matches = servers?.filter(candidate => candidate.replaceAll("-", "_") === server);
    if (matches && matches.length !== 1) return;
    if (server === "wanda_brain" && isBrainTool(tool)) return { name, mcpServer: "wanda-brain" };
    if (server === "wanda_fs" && isSandboxedFsTool(tool) && sandboxedFsToolEnabled(tool, filesystem))
      return { name, mcpServer: SANDBOXED_FS_MCP_SERVER_NAME };
    if (/^wanda[-_](brain|fs)$/i.test(server)) return;
    return matches ? { name, mcpServer: matches[0] } : { name, mcpServer: server, untrustedExtension: true };
  }
  if (lower === "call_mcp_tool") return;
  return { name, shell: shell.includes(lower), dynamicDiscovery: dynamic.includes(lower),
    nativeFile: files.includes(lower) || aliases.has(lower), untrustedExtension: !builtins.has(name) };
}

export function piToolAllowed(policy: NormalizedCapabilityPolicy | undefined, name: string, servers?: readonly string[]) {
  const tool = piCapabilityTool(name, servers, policy?.filesystem);
  return !!tool && !capabilityDenial(policy, tool);
}

export function piMcpServerAllowed(policy: NormalizedCapabilityPolicy | undefined, server: string) {
  if (!mcpServerAllowed(policy, server)) return false;
  const tools = policy?.allowedTools;
  if (!tools || policy.allowedMcpServers && !tools.some(name => /^mcp__/i.test(name))) return true;
  return tools.some(name => name.startsWith(directPrefix(server)) && piToolAllowed(policy, name, [server]));
}

export function requiresPiProfileIsolation(policy?: CapabilityPolicy): boolean {
  return !!policy?.disableUntrustedExtensions || policy?.allowedMcpServers !== undefined ||
    policy?.allowedTools !== undefined || !!policy?.filesystem;
}

export function piPolicyArgs(policy: NormalizedCapabilityPolicy, servers: string[]) {
  const args = policy.disableUntrustedExtensions
    ? ["--no-extensions", "--no-prompt-templates", "--no-context-files", "--no-skills"] : [];
  // Project MCP configuration can override controlled registrations before the handshake.
  if (requiresPiProfileIsolation(policy)) args.push("--no-approve");
  const excluded = [...(policy.disableShell ? shell : []), ...(policy.disableDynamicToolDiscovery ? dynamic : []),
    ...(policy.filesystem ? files : [])];
  if (excluded.length) args.push("--exclude-tools", excluded.join(","));
  const allowed = policy.allowedTools?.filter(name => !name.startsWith("-") && piToolAllowed(policy, name, servers));
  if (allowed && policy.allowedMcpServers && !policy.allowedTools?.some(name => /^mcp__/i.test(name))) {
    // Pi keeps MCP tools indirectly callable by default, but --tools must name
    // them explicitly for direct exposure when discovery is disabled.
    for (const server of servers) allowed.push(directPrefix(server) + "*");
  }
  if (allowed) {
    if (allowed.length) args.push("--tools", allowed.join(","));
    else args.push("--no-tools");
  }
  if (policy.allowedMcpServers && !servers.length || allowed && !allowed.some(name => name.startsWith("mcp__"))) args.push("--no-mcp");
  // --no-extensions disables builtin:mcp as well as extension discovery.
  else if (policy.disableUntrustedExtensions) args.push(...(servers.length ? ["-e", "builtin:mcp"] : ["--no-mcp"]));
  return args;
}
