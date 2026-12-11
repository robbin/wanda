// Loaded directly by Pi as well as imported by the RPC client. Keep this module
// dependency-free: importing the client/logger here would pull in app packages.
import {
  CONSECUTIVE_DENY_LIMIT, CONSECUTIVE_DENY_STOP_REASON, isPermissionPolicy,
  isSensitiveCommand, isSensitiveReadPath, isSensitiveWritePath, type PermissionPolicy,
} from "../permission-policy.js";

export const APPROVAL_PREFIX = "[WANDA_APPROVAL] ";
export const INTERNAL_MODE_COMMAND = "wanda-internal-mode";
export const APPROVAL_MODES = ["default", "accept-edits", "auto", "plan"] as const;
export type ApprovalMode = (typeof APPROVAL_MODES)[number];

type Environment = Record<string, string | undefined>;
type Block = { block: true; reason: string };
type ToolCall = { toolName: string; input: unknown };
type Context = {
  hasUI: boolean;
  ui: { select(title: string, options: string[]): Promise<string | undefined> };
};
type ToolHandler = (event: ToolCall, ctx: Context) => Promise<Block | undefined>;
type BrainConfig = { command: string; args?: string[]; env?: Record<string, string> };

// Structural subset of Pi 1.8's API; no dependency on its runtime or type packages.
interface PiAPI {
  on(event: "tool_call", handler: ToolHandler): unknown;
  on(event: "session_start" | "session_shutdown" | "input" | "agent_start", handler: () => void): unknown;
  registerCommand(name: string, options: {
    description: string;
    handler: (args: string) => Promise<void>;
  }): void;
  registerMcpServer(name: string, config: BrainConfig & {
    exposure: "direct";
    description: string;
  }): void;
}

const BASE_READ_ONLY_TOOLS = new Set([
  "read", "grep", "find", "ls",
  // QuickJS sandbox / tool discovery: zero direct OS/FS/network access;
  // every nested tools.<name>() call re-enters tool_call and is checked individually.
  "codemode", "tool_search",
]);
const WRITE_TOOLS = new Set(["write", "edit"]);
const SHELL_TOOLS = new Set(["bash", "powershell"]);
const MEMORY_READ = "mcp__wanda_brain__memory_read";
const SESSION_SEARCH = "mcp__wanda_brain__session_search";
const KNOWLEDGE_SEARCH = "mcp__wanda_brain__knowledge_search";
const KNOWLEDGE_OVERVIEW = "mcp__wanda_brain__knowledge_overview";
const KNOWLEDGE_LINKS = "mcp__wanda_brain__knowledge_links";
const KNOWLEDGE_HEALTH = "mcp__wanda_brain__knowledge_health";
const MEMORY_WRITE = "mcp__wanda_brain__memory_write";
const KNOWLEDGE_CAPTURE = "mcp__wanda_brain__knowledge_capture";
const SPOOFED_BRAIN_MCP_PATTERN = /^mcp__wanda[-_]brain__/i;
const EXTERNAL_MCP_TOOL_PATTERN = /^mcp__(?!wanda[-_]brain__)[a-z0-9_-]+__[a-z0-9_-]+$/i;
const SUMMARY_FIELDS = ["command", "path", "file_path", "cwd", "url"] as const;
const REDACTED = "[REDACTED]";

function ownString(input: unknown, field: string): string | undefined {
  if (!isRecord(input)) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(input, field);
  return descriptor && "value" in descriptor && typeof descriptor.value === "string" ? descriptor.value : undefined;
}

function isMode(value: unknown): value is ApprovalMode {
  return typeof value === "string" && APPROVAL_MODES.some(mode => mode === value);
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function brainConfig(raw: string | undefined): BrainConfig | undefined {
  if (!raw) return;
  try {
    const value: unknown = JSON.parse(raw);
    if (!isRecord(value) || typeof value.command !== "string" || !value.command.trim()
      || value.command.includes("\0")) return;
    if (value.args !== undefined && (!Array.isArray(value.args)
      || !value.args.every(arg => typeof arg === "string" && !arg.includes("\0")))) return;
    if (value.env !== undefined && (!isRecord(value.env)
      || !Object.entries(value.env).every(([key, entry]) => key.length > 0
        && !/[=\0]/.test(key) && typeof entry === "string" && !entry.includes("\0")))) return;
    // Pick only the permitted stdio fields. Never forward URL/exposure overrides.
    return {
      command: value.command,
      ...(value.args === undefined ? {} : { args: value.args as string[] }),
      ...(value.env === undefined ? {} : { env: value.env as Record<string, string> }),
    };
  } catch { return; }
}

function summarizeField(value: string, field: string): string {
  // Fail closed for encoded/control-character material. This is a display-only
  // summary, not a shell parser or a promise that arbitrary secrets are detectable.
  let inspected = value;
  try { inspected = decodeURIComponent(value); } catch { return REDACTED; }
  if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(inspected)) return REDACTED;
  // Redact the whole field on credential markers, including unknown values after
  // sensitive flags/assignments. Prefer losing context to leaking a partial key.
  if (/(?:api[-_ ]?key|token|secret|passw(?:or)?d|authorization|bearer|cookie|credential|private[-_ ]?key|\bsk[-_]|\bgh[pousr]_|github_pat_|\bAIza|\bAKIA|\bASIA|\beyJ)/i.test(inspected)
    || /[a-z\d_+/=-]{24,}/i.test(inspected)
    || /\b\d{6,}:[a-z\d_-]+/i.test(inspected)) return REDACTED;
  // Shell literals, assignments, inline scripts and request bodies can contain
  // arbitrary private content without recognizable credential names. Treat any
  // short-option token containing a credential/payload flag as sensitive, even
  // combined/attached forms (-suuser:pass, -sHvalue). This deliberately over-redacts
  // ambiguous options rather than trying to parse shell syntax or flag arity.
  if (field === "command" && (/["'`$<>\\]/.test(inspected)
    || /(?:^|\s)[\w-]+\s*=/.test(inspected)
    || /(?:^|\s)(?:echo|printf|eval)(?:\s|$)/i.test(inspected)
    || /(?:^|\s)(?:--(?:data(?:-\w+)?|body|header|password|user)(?:[=\s]|$)|-(?!-)[^\s]*[dHuce])/i.test(inspected))) return REDACTED;
  // URLs may contain credentials or arbitrary private query/fragment values.
  // Drop those even when no recognizable credential marker was present.
  const safe = value.replace(/\b[a-z][a-z\d+.-]*:\/\/[^\s"'<>]+/gi, raw => {
    try {
      const url = new URL(raw);
      const omitted = !!(url.username || url.password || url.search || url.hash);
      url.username = ""; url.password = ""; url.search = ""; url.hash = "";
      return url.toString() + (omitted ? REDACTED : "");
    } catch { return REDACTED; }
  });
  return safe.length > 300 ? safe.slice(0, 299) + "…" : safe;
}

function summary(input: unknown, toolName?: string): Record<string, string> {
  const fields: Record<string, string> = {};
  if (!isRecord(input)) return fields;
  for (const field of SUMMARY_FIELDS) {
    // Do not invoke getters, stringify objects, or include inherited fields.
    const descriptor = Object.getOwnPropertyDescriptor(input, field);
    if (descriptor && "value" in descriptor && typeof descriptor.value === "string") {
      fields[field] = summarizeField(descriptor.value, field);
    }
  }
  if (toolName === KNOWLEDGE_CAPTURE) {
    const modeVal = ownString(input, "mode");
    fields.mode = modeVal === "append" ? "append" : "note";
    const titleVal = ownString(input, "title");
    if (titleVal && titleVal.trim()) fields.title = summarizeField(titleVal.trim(), "title").slice(0, 80);
    const contentVal = ownString(input, "content");
    if (contentVal !== undefined) fields.contentLength = `${Buffer.byteLength(contentVal)} bytes`;
  }
  return fields;
}

/** Pi extension factory; env injection is optional and intended for tests. */
export default function wandaPiExtension(pi: PiAPI, env: Environment = process.env): void {
  let mode: ApprovalMode = isMode(env.WANDA_PI_APPROVAL_MODE) ? env.WANDA_PI_APPROVAL_MODE : "default";
  const policy: PermissionPolicy = isPermissionPolicy(env.WANDA_PI_PERMISSION_POLICY) ? env.WANDA_PI_PERMISSION_POLICY : "relaxed";
  const isolated = env.WANDA_PI_ISOLATED === "1";
  const config = brainConfig(env.WANDA_PI_BRAIN_MCP);
  const brainReadTools = new Set<string>();
  const brainWriteTools = new Set<string>();
  if (config) {
    brainReadTools.add(MEMORY_READ);
    brainWriteTools.add(MEMORY_WRITE);
    if (config.env?.HISTORY_ARCHIVE_ENABLED !== "false") brainReadTools.add(SESSION_SEARCH);
    if (config.env?.KNOWLEDGE_ROOT) {
      brainReadTools.add(KNOWLEDGE_SEARCH);
      brainReadTools.add(KNOWLEDGE_OVERVIEW);
      brainReadTools.add(KNOWLEDGE_LINKS);
      brainReadTools.add(KNOWLEDGE_HEALTH);
      brainWriteTools.add(KNOWLEDGE_CAPTURE);
    }
  }
  const sessionAllowed = new Set<string>();
  let consecutiveDenies = 0;
  let revision = 0;
  const resetApprovals = () => { revision++; sessionAllowed.clear(); consecutiveDenies = 0; };
  const resetDenies = () => { consecutiveDenies = 0; };

  pi.registerCommand(INTERNAL_MODE_COMMAND, {
    description: "Set Wanda approval mode (internal client command)",
    handler: async args => {
      const next = args.trim();
      if (!isMode(next)) throw new Error("Invalid Wanda approval mode.");
      mode = next;
      // Also reset when the same mode is explicitly selected to revoke grants.
      resetApprovals();
    },
  });
  pi.on("session_start", resetApprovals);
  pi.on("session_shutdown", resetApprovals);
  // New user input / new run resets only the denial streak, keeping active session grants intact.
  pi.on("input", resetDenies);
  pi.on("agent_start", resetDenies);
  pi.on("tool_call", async (event, ctx) => {
    const deny = (countUserDenial = false): Block => {
      if (countUserDenial) {
        consecutiveDenies++;
        if (consecutiveDenies >= CONSECUTIVE_DENY_LIMIT) {
          return { block: true, reason: CONSECUTIVE_DENY_STOP_REASON };
        }
      }
      return { block: true, reason: "Denied by user." };
    };
    if (isolated && mode !== "auto") {
      return { block: true, reason: "Denied in unattended isolated task." };
    }
    if (mode === "auto") return;
    const isExactBrainRead = BASE_READ_ONLY_TOOLS.has(event.toolName) || brainReadTools.has(event.toolName);
    const isBrainWrite = brainWriteTools.has(event.toolName);
    const isSpoofedBrainMcp = SPOOFED_BRAIN_MCP_PATTERN.test(event.toolName) && !isExactBrainRead && !isBrainWrite;
    let onceOnly = isBrainWrite || event.toolName === "memory_write" || event.toolName === "knowledge_capture" || isSpoofedBrainMcp;
    const relaxedActive = policy === "relaxed" && mode !== "plan";
    if (isExactBrainRead) {
      const target = ownString(event.input, "path") ?? ownString(event.input, "file_path");
      if (!isSensitiveReadPath(target)) return;
      onceOnly = true;
    } else if (mode === "plan") {
      return { block: true, reason: "Blocked in plan mode (read-only)." };
    } else if (WRITE_TOOLS.has(event.toolName)) {
      const target = ownString(event.input, "path") ?? ownString(event.input, "file_path");
      const sensitive = isSensitiveWritePath(target);
      if (sensitive) onceOnly = true;
      else if (mode === "accept-edits" || relaxedActive) return;
    } else if (SHELL_TOOLS.has(event.toolName)) {
      const command = ownString(event.input, "command");
      const sensitive = isSensitiveCommand(command);
      if (sensitive) onceOnly = true;
      else if (relaxedActive) return;
    } else if (isBrainWrite) {
      if (relaxedActive) return;
    } else if (EXTERNAL_MCP_TOOL_PATTERN.test(event.toolName)) {
      if (relaxedActive) return;
    }
    if (!onceOnly && sessionAllowed.has(event.toolName)) return;
    if (!ctx.hasUI) return deny(false);
    const requestedRevision = revision;
    try {
      const choice = await ctx.ui.select(
        APPROVAL_PREFIX + JSON.stringify({ toolName: event.toolName, summary: summary(event.input, event.toolName) }),
        onceOnly ? ["allow_once", "deny"] : ["allow_once", "allow_session", "deny"],
      );
      // A response from an old mode/session must neither execute nor seed a grant.
      if (revision !== requestedRevision) return deny(false);
      if (choice === "allow_once") {
        consecutiveDenies = 0;
        return;
      }
      if (choice === "allow_session" && !onceOnly) {
        consecutiveDenies = 0;
        sessionAllowed.add(event.toolName);
        return;
      }
      // Count only explicit user "deny" clicks; RPC cancels/timeouts/dismissals (undefined) are not denials.
      return deny(choice === "deny");
    } catch { return deny(false); }
  });

  if (config) pi.registerMcpServer("wanda-brain", {
    ...config,
    exposure: "direct",
    description: "Wanda shared-brain read-only memory/history/knowledge search and optimistic memory_write",
  });
}
