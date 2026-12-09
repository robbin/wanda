// Loaded directly by Pi as well as imported by the RPC client. Keep this module
// dependency-free: importing the client/logger here would pull in app packages.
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
  on(event: "session_start" | "session_shutdown", handler: () => void): unknown;
  registerCommand(name: string, options: {
    description: string;
    handler: (args: string) => Promise<void>;
  }): void;
  registerMcpServer(name: string, config: BrainConfig & {
    exposure: "direct";
    description: string;
  }): void;
}

const READ_ONLY_TOOLS = new Set([
  "read", "grep", "find", "ls",
  // QuickJS sandbox / tool discovery: zero direct OS/FS/network access;
  // every nested tools.<name>() call re-enters tool_call and is checked individually.
  "codemode", "tool_search",
  "mcp__wanda_brain__memory_read",
  "mcp__wanda_brain__session_search",
  "mcp__wanda_brain__knowledge_search",
]);
const WRITE_TOOLS = new Set(["write", "edit"]);
const SHELL_TOOLS = new Set(["bash", "powershell"]);
const MEMORY_WRITE = "mcp__wanda_brain__memory_write";
const SUMMARY_FIELDS = ["command", "path", "file_path", "cwd", "url"] as const;
const REDACTED = "[REDACTED]";

const SENSITIVE_PATH_PATTERN = new RegExp([
  String.raw`(?:^|/)\.env(?:\.[^/]+)?$`,
  String.raw`(?:^|/)\.(?:ssh|aws|gnupg|kube)(?:/|$)`,
  String.raw`(?:^|/)(?:private/)?etc(?:/|$)`,
  String.raw`(?:^|/)(?:auth|mcp-auth|state|cron-state|cron-deliveries|cron-kv|restart-guard|review-state|review-proposals|skill-proposals|skill-ledger|skill-usage|schedules)\.json$`,
  String.raw`(?:^|/)\.wanda/(?:state|profiles/[^/]+/state)(?:/|$)`,
  String.raw`(?:^|/)pi-sessions(?:/|$)`,
  String.raw`(?:^|/)MEMORY\.md$`,
  String.raw`(?:^|/)\.(?:zshrc|zprofile|zshenv|bashrc|bash_profile|profile|netrc|npmrc|pypirc)$`,
  String.raw`(?:^|/)(?:id_rsa|id_ed25519|id_ecdsa|credentials)(?:\.[^/]+)?$`,
  String.raw`\.(?:pem|key|p12|pfx)$`,
].join("|"), "i");

const SENSITIVE_COMMAND_PATTERNS: readonly RegExp[] = [
  /(?:^|[;&|]\s*|\s)rm\s+(?:[^\n;&|]*\s)?-(?:[a-z]*[rf]|-(?:recursive|force))\b/i,
  /(?:^|[;&|]\s*|\s)(?:rmdir|shred|unlink|mkfs(?:\.\w+)?|dd\s+if=|truncate)\b/i,
  /\bdiskutil\s+erase\w*\b/i,
  /\bfind\b[^\n;&|]*\s-delete\b/i,
  /(?:^|[;&|]\s*|\s)(?:sudo|doas|su|chmod|chown|chgrp|launchctl|systemctl|service|kill|killall|pkill|shutdown|reboot|halt|poweroff)\b/i,
  /\bgit\s+(?:push|reset\s+--hard|clean\s+[^\n;&|]*-f|checkout\s+--(?:\s|$)|branch\s+-D|rebase|filter-branch|filter-repo)\b/i,
  /(?:^|[;&|]\s*|\s)(?:ssh|scp|sftp|rsync|nc|ncat|netcat)\b/i,
  /\b(?:npm|pnpm|yarn|uv)\s+publish\b/i,
  /\bgh\s+(?:pr|issue|release|repo|gist)\s+(?:create|delete|merge|close|edit|comment)\b/i,
  /\b(?:curl|wget)\b[^\n;&|]*(?:-X\s*(?:POST|PUT|DELETE|PATCH)|--request(?:=|\s+)(?:POST|PUT|DELETE|PATCH)|(?:\s|^)-(?!-)[a-zA-Z]*[dFT]|--data(?:-\w+)?|--form|--upload-file|--post-(?:data|file))\b/i,
  /\|\s*(?:sh|bash|zsh|dash|ksh|eval)\b/i,
  /(?:^|[\s"'`=/])(?:\.env(?:\.[^/\s"'`]+)?|\.ssh\/|\.aws\/|\.gnupg\/|auth\.json|mcp-auth\.json|id_rsa|id_ed25519|schedules\.json|\/etc\/|\/private\/etc\/)/i,
  /\bsecurity\s+find-(?:generic|internet)-password\b/i,
];

function ownString(input: unknown, field: string): string | undefined {
  if (!isRecord(input)) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(input, field);
  return descriptor && "value" in descriptor && typeof descriptor.value === "string" ? descriptor.value : undefined;
}
function isSensitiveFilePath(value: string | undefined): boolean {
  if (!value || !value.trim()) return true; // Fail closed when target path is missing.
  const normalized = value.trim().replace(/\\/g, "/");
  return SENSITIVE_PATH_PATTERN.test(normalized);
}
function isSensitiveCommand(value: string | undefined): boolean {
  if (!value || !value.trim()) return true; // Fail closed when command text is missing.
  return SENSITIVE_COMMAND_PATTERNS.some(pattern => pattern.test(value));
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

function summary(input: unknown): Partial<Record<(typeof SUMMARY_FIELDS)[number], string>> {
  const fields: Partial<Record<(typeof SUMMARY_FIELDS)[number], string>> = {};
  if (!isRecord(input)) return fields;
  for (const field of SUMMARY_FIELDS) {
    // Do not invoke getters, stringify objects, or include inherited fields.
    const descriptor = Object.getOwnPropertyDescriptor(input, field);
    if (descriptor && "value" in descriptor && typeof descriptor.value === "string") {
      fields[field] = summarizeField(descriptor.value, field);
    }
  }
  return fields;
}

/** Pi extension factory; env injection is optional and intended for tests. */
export default function wandaPiExtension(pi: PiAPI, env: Environment = process.env): void {
  let mode: ApprovalMode = isMode(env.WANDA_PI_APPROVAL_MODE) ? env.WANDA_PI_APPROVAL_MODE : "default";
  const isolated = env.WANDA_PI_ISOLATED === "1";
  const sessionAllowed = new Set<string>();
  let revision = 0;
  const resetApprovals = () => { revision++; sessionAllowed.clear(); };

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
  pi.on("tool_call", async (event, ctx) => {
    const deny = (): Block => ({ block: true, reason: "Denied by user." });
    if (isolated && mode !== "auto") {
      return { block: true, reason: "Denied in unattended isolated task." };
    }
    if (mode === "auto" || READ_ONLY_TOOLS.has(event.toolName)) return;
    if (mode === "plan") return { block: true, reason: "Blocked in plan mode (read-only)." };
    if (mode === "default" && event.toolName === MEMORY_WRITE) return;
    let onceOnly = event.toolName === MEMORY_WRITE || event.toolName === "memory_write";
    if (WRITE_TOOLS.has(event.toolName)) {
      const target = ownString(event.input, "path") ?? ownString(event.input, "file_path");
      if (!isSensitiveFilePath(target)) return;
      onceOnly = true;
    } else if (SHELL_TOOLS.has(event.toolName)) {
      const command = ownString(event.input, "command");
      const sensitive = isSensitiveCommand(command);
      if (mode === "default" && !sensitive) return;
      if (sensitive) onceOnly = true;
    }
    if (!onceOnly && sessionAllowed.has(event.toolName)) return;
    if (!ctx.hasUI) return deny();
    const requestedRevision = revision;
    try {
      const choice = await ctx.ui.select(
        APPROVAL_PREFIX + JSON.stringify({ toolName: event.toolName, summary: summary(event.input) }),
        onceOnly ? ["allow_once", "deny"] : ["allow_once", "allow_session", "deny"],
      );
      // A response from an old mode/session must neither execute nor seed a grant.
      if (revision !== requestedRevision) return deny();
      if (choice === "allow_once") return;
      if (choice === "allow_session" && !onceOnly) {
        sessionAllowed.add(event.toolName);
        return;
      }
      return deny();
    } catch { return deny(); }
  });

  const config = brainConfig(env.WANDA_PI_BRAIN_MCP);
  if (config) pi.registerMcpServer("wanda-brain", {
    ...config,
    exposure: "direct",
    description: "Wanda shared-brain read-only memory/history/knowledge search and optimistic memory_write",
  });
}
