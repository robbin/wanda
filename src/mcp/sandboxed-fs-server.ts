import type { Readable, Writable } from "node:stream";
import { isAbsolute } from "node:path";
import { SandboxedFsError, sandboxedEdit, sandboxedList, sandboxedRead, sandboxedSearch, sandboxedTrash, sandboxedWrite,
  type SandboxedFsPolicy } from "../core/sandboxed-fs.js";
import { redactSecrets } from "../core/secrets.js";
import { normalizeTrashPolicy } from "../core/trash-policy.js";
import { secureSandboxPolicy } from "../policy/sandboxed-fs.js";
import { isSandboxedFsTool, sandboxedFsToolEnabled, SANDBOXED_FS_MCP_SERVER_NAME, type SandboxedFsToolName } from "../policy/sandboxed-fs-tools.js";
import { fsInputs, SANDBOXED_FS_TOOL_SCHEMAS } from "../sandboxed-fs-tool-schemas.js";
import { ToolSession, runToolSession } from "./protocol.js";

type Options = SandboxedFsPolicy & { stateFile?: string };
function invoke(name: SandboxedFsToolName, args: unknown, policy: SandboxedFsPolicy) {
  switch (name) {
    case "fs_read": {
      const a = fsInputs.fs_read.parse(args);
      const { content, version } = sandboxedRead(a.path, policy, { ...a, redactSecrets: true });
      return { content, version };
    }
    case "fs_trash": {
      const a = fsInputs.fs_trash.parse(args);
      return sandboxedTrash(a.path, a.expectedVersion, policy);
    }
    case "fs_write": {
      const a = fsInputs.fs_write.parse(args);
      const { uncertain } = sandboxedWrite(a.path, a.content, policy, a);
      return { written: true, uncertain };
    }
    case "fs_edit": {
      const a = fsInputs.fs_edit.parse(args);
      const { replacements, uncertain } = sandboxedEdit(a.path, a, policy);
      return { replacements, uncertain };
    }
    case "fs_list": {
      const a = fsInputs.fs_list.parse(args);
      return { entries: sandboxedList(a.path, policy, a) };
    }
    case "fs_search": {
      const a = fsInputs.fs_search.parse(args);
      return { matches: sandboxedSearch(a.path, a.query, policy, { ...a, redactSecrets: true }) };
    }
  }
}

export class SandboxedFsMcpSession extends ToolSession {
  protected readonly serverName = SANDBOXED_FS_MCP_SERVER_NAME;
  private readonly policy: SandboxedFsPolicy;
  constructor(options: Options) {
    super();
    const roots = [...options.allowedRoots];
    if (!roots.length || !roots.every(isAbsolute)) throw new SandboxedFsError("invalid_path");
    this.policy = secureSandboxPolicy({ ...options, allowedRoots: roots,
      trash: options.trash === undefined ? undefined : normalizeTrashPolicy(options.trash),
      deniedPaths: options.deniedPaths?.slice(), readOnlyPaths: options.readOnlyPaths?.slice() });
  }
  protected listTools(): typeof SANDBOXED_FS_TOOL_SCHEMAS {
    return SANDBOXED_FS_TOOL_SCHEMAS.filter(tool => sandboxedFsToolEnabled(tool.name, this.policy));
  }
  protected callTool(name: unknown, args: unknown) {
    if (!isSandboxedFsTool(name)) return;
    try {
      if (!sandboxedFsToolEnabled(name, this.policy)) throw new SandboxedFsError("denied_path");
      const data = invoke(name, args, this.policy);
      // Read content is already masked before slicing. Never rewrite opaque versions or receipts.
      const text = name === "fs_read" || name === "fs_trash" ? JSON.stringify(data) :
        JSON.stringify(data, (_, value) => typeof value === "string" ? redactSecrets(value) : value);
      return { content: [{ type: "text", text }] };
    } catch (error) {
      const code = error instanceof SandboxedFsError ? error.code : "invalid_input";
      const details = name === "fs_edit" && error instanceof SandboxedFsError ? error.details : undefined;
      const text = JSON.stringify({ error: code, reason: details?.reason, candidates: details?.candidates?.map(redactSecrets) });
      return { isError: true, content: [{ type: "text", text }] };
    }
  }
}
export function runSandboxedFsMcp(input: Readable, output: Writable, options: Options) {
  return runToolSession(input, output, new SandboxedFsMcpSession(options));
}
