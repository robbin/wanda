import { resolve } from "node:path";
import { normalizeCapabilityPolicy, type CapabilityFilesystemPolicy } from "../policy/capability-policy.js";
import { SANDBOXED_FS_MCP_SERVER_NAME } from "../policy/sandboxed-fs-tools.js";
import { stdioMcpCommand, type StdioMcpServer } from "./brain-mcp.js";

export function buildSandboxedFsMcp(filesystemPolicy: CapabilityFilesystemPolicy,
  options: { stateFile?: string; defaultCwd?: string; scheduleRoot?: string } = {}): StdioMcpServer | undefined {
  const filesystem = normalizeCapabilityPolicy({ filesystem: options.scheduleRoot ? { ...filesystemPolicy,
    readOnlyPaths: [...new Set([...(filesystemPolicy.readOnlyPaths ?? []), resolve(options.scheduleRoot, "schedules.json")])] } :
    filesystemPolicy })?.filesystem;
  if (!filesystem?.allowedRoots.length) return;
  const command = stdioMcpCommand("sandboxed-fs-entry");
  if (!command) return;
  return { name: SANDBOXED_FS_MCP_SERVER_NAME, ...command, env: [
    { name: "WANDA_FS_POLICY", value: JSON.stringify(filesystem) },
    ...(options.stateFile ? [{ name: "STATE_FILE", value: options.stateFile }] : []),
    ...(options.defaultCwd ? [{ name: "DEFAULT_CWD", value: options.defaultCwd }] : []),
  ] };
}
