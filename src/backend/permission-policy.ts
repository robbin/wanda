// Dependency-free permission classification and redline rules shared by the Pi
// extension (loaded directly by Pi) and Wanda's ACP permission forwarding layer.
// This is a convenience and footgun-prevention guardrail, NOT an OS sandbox.
import { isSensitivePath } from "../sensitive-paths.js";
import {
  FAIL_CLOSED_CMD, MAX_SHELL_COMMAND_CHARS, parseShellSegments, unwrapCommand,
  type LexedSegment, type ParseBudget,
} from "./shell-lexer.js";

export const PERMISSION_POLICIES = ["relaxed", "strict"] as const;
export type PermissionPolicy = (typeof PERMISSION_POLICIES)[number];

export const CONSECUTIVE_DENY_LIMIT = 3;
export const CONSECUTIVE_DENY_STOP_REASON =
  "Denied by user (3 consecutive denials in this session). Stop attempting tool calls and ask the user how to proceed.";

export function isPermissionPolicy(value: unknown): value is PermissionPolicy {
  return typeof value === "string" && PERMISSION_POLICIES.some(policy => policy === value);
}

// Bot core files, protected Wanda state, and system/shell startup files:
// writes/edits/deletes require manual once-only approval; ordinary reads are allowed.
const SENSITIVE_WRITE_ONLY_PATH_PATTERN = new RegExp([
  String.raw`(?:^|/)(?:private/)?etc(?:/|$)`,
  String.raw`(?:^|/)(?:state|restart-guard|schedules|(?:cron|review|skill)-[^/]+)\.json$`,
  String.raw`(?:^|/)state(?:/|$)`,
  String.raw`(?:^|/)pi-sessions(?:/|$)`,
  String.raw`(?:^|/)wanda\.lock(?:[./-]|$)`,
  String.raw`(?:^|/)(?:MEMORY|BOT)\.md$`,
  String.raw`(?:^|/)\.(?:zshrc|zprofile|zshenv|bashrc|bash_profile|profile)$`,
].join("|"), "i");

const PIPED_SHELL_EXECUTORS = new Set(["sh", "bash", "zsh", "dash", "ksh", "eval"]);

function normalizePath(value: string): string {
  return value.trim().replace(/\\/g, "/");
}

function isWriteOnlyProtectedPath(value: string | undefined): boolean {
  if (!value || !value.trim()) return false;
  return SENSITIVE_WRITE_ONLY_PATH_PATTERN.test(normalizePath(value));
}

function extractTargetDirectoriesAndPositionals(args: string[]): { targetDirs: string[]; positionals: string[] } {
  const targetDirs: string[] = [];
  const positionals: string[] = [];
  let endOfOpts = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (endOfOpts) { positionals.push(arg); continue; }
    if (arg === "--") { endOfOpts = true; continue; }
    if (arg === "-t" || arg === "--target-directory") {
      if (args[i + 1]) targetDirs.push(args[++i]!);
      continue;
    }
    if (arg.startsWith("--target-directory=")) { targetDirs.push(arg.slice("--target-directory=".length)); continue; }
    if (arg.startsWith("-t") && arg.length > 2) { targetDirs.push(arg.slice(2)); continue; }
    if (arg.startsWith("-")) continue;
    positionals.push(arg);
  }
  return { targetDirs, positionals };
}

function segmentTouchesCredentialPath(lexed: LexedSegment): boolean {
  const unwrapped = unwrapCommand(lexed.words);
  const candidates = [
    ...lexed.words,
    ...(unwrapped ? [unwrapped.cmd, ...unwrapped.args] : []),
    ...lexed.outputRedirects,
    ...lexed.inputRedirects,
  ];
  for (const raw of candidates) {
    const cleaned = raw.replace(/[,;:]+$/, "");
    if (isSensitiveCredentialPath(cleaned)) return true;
    const eq = cleaned.indexOf("=");
    if (eq > 0 && eq < cleaned.length - 1 && isSensitiveCredentialPath(cleaned.slice(eq + 1))) return true;
  }
  return false;
}

function segmentHasHighRiskCommand(lexed: LexedSegment, pipedIn: boolean): boolean {
  const unwrapped = unwrapCommand(lexed.words);
  if (!unwrapped) return false;
  const { cmd, args } = unwrapped;
  if (cmd === FAIL_CLOSED_CMD) return true;
  if (pipedIn && PIPED_SHELL_EXECUTORS.has(cmd)) return true;
  if (cmd === "rm") return args.some(a => /^-(?:[a-z]*[rf][a-z]*|-(?:recursive|force))$/i.test(a));
  if (cmd === "rmdir" || cmd === "shred" || cmd === "unlink" || cmd === "truncate" || /^mkfs(?:\.\w+)?$/i.test(cmd)) return true;
  if (cmd === "dd") return args.some(a => a.toLowerCase().startsWith("if="));
  if (cmd === "diskutil") return args.some(a => /^erase\w*$/i.test(a));
  if (cmd === "find") return args.includes("-delete");
  if (["sudo", "doas", "su", "launchctl", "systemctl", "service", "shutdown", "reboot", "halt", "poweroff"].includes(cmd)) return true;
  if (cmd === "security") return args.some(a => /^find-(?:generic|internet)-password$/i.test(a));
  return false;
}

function segmentMutatesProtectedPath(lexed: LexedSegment): boolean {
  if (lexed.outputRedirects.some(target => isWriteOnlyProtectedPath(target))) return true;
  const unwrapped = unwrapCommand(lexed.words);
  if (!unwrapped) return false;
  const { cmd, args } = unwrapped;

  if (cmd === "tee" || cmd === "rm" || cmd === "chmod" || cmd === "chown" || cmd === "chgrp" || cmd === "truncate") {
    return extractTargetDirectoriesAndPositionals(args).positionals.some(arg => isWriteOnlyProtectedPath(arg));
  }
  if (cmd === "mv") {
    const { targetDirs, positionals } = extractTargetDirectoriesAndPositionals(args);
    return targetDirs.some(dir => isWriteOnlyProtectedPath(dir)) || positionals.some(arg => isWriteOnlyProtectedPath(arg));
  }
  if (cmd === "cp" || cmd === "ln" || cmd === "install") {
    const { targetDirs, positionals } = extractTargetDirectoriesAndPositionals(args);
    if (targetDirs.some(dir => isWriteOnlyProtectedPath(dir))) return true;
    if (targetDirs.length > 0) return false;
    return isWriteOnlyProtectedPath(positionals.at(-1));
  }
  if (cmd === "sed" || cmd === "perl") {
    if (!args.some(a => /^-(?:[a-z]*i.*|-in-place(?:=.*)?)$/i.test(a))) return false;
    return extractTargetDirectoriesAndPositionals(args).positionals.some(arg => isWriteOnlyProtectedPath(arg));
  }
  if (cmd === "dd") {
    return args.some(a => a.toLowerCase().startsWith("of=") && isWriteOnlyProtectedPath(a.slice(3)));
  }
  return false;
}

export function isSensitiveCredentialPath(value: string | undefined): boolean {
  if (!value || !value.trim()) return false;
  return isSensitivePath(normalizePath(value));
}

export function isSensitiveReadPath(value: string | undefined): boolean {
  return isSensitiveCredentialPath(value);
}

export function isSensitiveWritePath(value: string | undefined): boolean {
  if (!value || !value.trim()) return true; // Fail closed when target path is missing.
  const normalized = normalizePath(value);
  return isSensitivePath(normalized) || SENSITIVE_WRITE_ONLY_PATH_PATTERN.test(normalized);
}

export function isSensitiveCommand(value: string | undefined): boolean {
  if (!value || !value.trim()) return true; // Fail closed when command text is missing.
  if (value.length > MAX_SHELL_COMMAND_CHARS) return true; // Fail closed on oversized commands.
  const budget: ParseBudget = { segments: 0, overflow: false };
  const segments = parseShellSegments(value, 0, budget);
  if (budget.overflow) return true; // Fail closed on deep nesting, ambiguity, or segment overflow.
  for (const lexed of segments) {
    if (segmentHasHighRiskCommand(lexed, lexed.pipedIn)) return true;
    if (segmentTouchesCredentialPath(lexed)) return true;
    if (segmentMutatesProtectedPath(lexed)) return true;
  }
  return false;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function ownStringValues(input: Record<string, unknown>, keys: readonly string[]): string[] {
  const out: string[] = [];
  for (const [key, value] of Object.entries(input)) {
    if (typeof value === "string" && keys.includes(key.toLowerCase())) out.push(value);
  }
  return out;
}

function deepEqualJson(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, index) => deepEqualJson(item, b[index]));
  }
  if (isRecord(a) && isRecord(b)) {
    const keysA = Object.keys(a), keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    return keysA.every(k => Object.prototype.hasOwnProperty.call(b, k) && deepEqualJson(a[k], b[k]));
  }
  return false;
}

const COMMAND_KEYS = ["command", "commandline", "cmd"] as const;
const PATH_KEYS = ["path", "file_path", "filepath", "targetfile", "target_file", "absolutepath", "destination", "dest", "source", "src", "from", "to"] as const;

const SHELL_TOOL_NAMES = new Set(["run_command", "bash", "powershell", "shell", "exec", "terminal"]);
const WRITE_TOOL_NAMES = new Set([
  "write_file", "edit_file", "write", "edit", "write_to_file", "replace_file_content",
  "multi_replace_file_content", "move_file", "rename_file", "create_file", "patch_file",
]);
const DELETE_TOOL_NAMES = new Set(["delete_file", "remove_file", "rm_file", "unlink_file"]);
const READ_TOOL_NAMES = new Set([
  "read_file", "view_file", "view_file_outline", "view_code_item", "list_dir",
  "find_by_name", "grep_search", "search_web", "read", "grep", "find", "ls",
  "read_resource", "list_resources",
]);

export interface ToolPermissionClassification {
  /** High-risk redline or malformed tool call: always requires manual once-only approval. */
  sensitive: boolean;
  /** Whether safe to auto-approve under `relaxed` policy (outside `plan` mode). */
  relaxedAutoApprove: boolean;
  /** Whether safe to auto-approve even in `plan` mode under `relaxed` policy (pure non-credential read). */
  readOnlySafe: boolean;
  /** Stable session-grant key for non-sensitive interactive approvals. */
  sessionKey?: string;
  /** Short classification label for diagnostics and tests. */
  reason: string;
}

function normalizedName(toolCall: Record<string, unknown>): string {
  const name = typeof toolCall.name === "string" ? toolCall.name.trim() : "";
  if (name) return name;
  return typeof toolCall.title === "string" ? toolCall.title.trim() : "";
}

/**
 * Classifies an ACP `session/request_permission` toolCall payload for Wanda's
 * permission forwarding layer (`agy` backend). Malformed or ambiguous payloads
 * fail closed (`sensitive: true`, `relaxedAutoApprove: false`).
 */
export function classifyAcpPermissionToolCall(toolCall: Record<string, unknown>): ToolPermissionClassification {
  const rawName = typeof toolCall.name === "string" ? toolCall.name.trim() : "";
  const lowerName = rawName.toLowerCase();
  const kind = typeof toolCall.kind === "string" ? toolCall.kind.trim().toLowerCase() : "";
  const title = typeof toolCall.title === "string" ? toolCall.title : "";
  const rawInput = toolCall.rawInput;
  const args = toolCall.args;
  const inputRecord = isRecord(rawInput) ? rawInput : undefined;

  // 1. Detect ANY MCP-shaped payload first so malformed/spoofed MCP calls never fall through.
  const looksLikeMcp = lowerName === "call_mcp_tool"
    || title.startsWith("MCP Tool ")
    || (inputRecord !== undefined && ("ServerName" in inputRecord || "ToolName" in inputRecord))
    || (isRecord(args) && ("ServerName" in args || "ToolName" in args));

  if (looksLikeMcp) {
    if (lowerName !== "call_mcp_tool" || kind !== "execute" || !inputRecord) {
      return { sensitive: true, relaxedAutoApprove: false, readOnlySafe: false, reason: "malformed_mcp" };
    }
    const { ServerName, ToolName, Arguments } = inputRecord;
    if (typeof ServerName !== "string" || !ServerName.trim() || typeof ToolName !== "string" || !ToolName.trim()) {
      return { sensitive: true, relaxedAutoApprove: false, readOnlySafe: false, reason: "malformed_mcp" };
    }
    if (ServerName !== ServerName.trim() || ToolName !== ToolName.trim()) {
      return { sensitive: true, relaxedAutoApprove: false, readOnlySafe: false, reason: "malformed_mcp" };
    }
    if (Arguments !== undefined && !isRecord(Arguments)) {
      return { sensitive: true, relaxedAutoApprove: false, readOnlySafe: false, reason: "malformed_mcp" };
    }
    if (title !== `MCP Tool ${ToolName}`) {
      return { sensitive: true, relaxedAutoApprove: false, readOnlySafe: false, reason: "mismatched_mcp_title" };
    }
    if (args !== undefined) {
      if (!isRecord(args) || args.ServerName !== ServerName || args.ToolName !== ToolName) {
        return { sensitive: true, relaxedAutoApprove: false, readOnlySafe: false, reason: "mismatched_mcp_args" };
      }
      if (args.Arguments !== undefined && !isRecord(args.Arguments)) {
        return { sensitive: true, relaxedAutoApprove: false, readOnlySafe: false, reason: "mismatched_mcp_args" };
      }
      if (!deepEqualJson(args.Arguments, Arguments)) {
        return { sensitive: true, relaxedAutoApprove: false, readOnlySafe: false, reason: "mismatched_mcp_args" };
      }
    }
    if (ServerName.toLowerCase() === "wanda-brain" && ServerName !== "wanda-brain") {
      return { sensitive: true, relaxedAutoApprove: false, readOnlySafe: false, reason: "spoofed_brain_server" };
    }
    if (ServerName === "wanda-brain") {
      if (ToolName === "memory_read" || ToolName === "session_search" || ToolName === "knowledge_search"
        || ToolName === "knowledge_overview" || ToolName === "knowledge_links" || ToolName === "knowledge_health") {
        return { sensitive: false, relaxedAutoApprove: false, readOnlySafe: false, reason: "brain_read_gated" };
      }
      if (ToolName === "memory_write") {
        return { sensitive: false, relaxedAutoApprove: true, readOnlySafe: false, reason: "brain_memory_write" };
      }
      if (ToolName === "knowledge_capture") {
        return { sensitive: false, relaxedAutoApprove: true, readOnlySafe: false, reason: "brain_knowledge_capture" };
      }
      return { sensitive: true, relaxedAutoApprove: false, readOnlySafe: false, reason: "unknown_brain_tool" };
    }
    return {
      sensitive: false,
      relaxedAutoApprove: true,
      readOnlySafe: false,
      sessionKey: `mcp:${ServerName}:${ToolName}`,
      reason: "mcp_tool",
    };
  }

  // 2. Delete tools
  if (kind === "delete" || DELETE_TOOL_NAMES.has(lowerName) || /\b(?:delete|remove)_file\b/i.test(lowerName)) {
    return { sensitive: true, relaxedAutoApprove: false, readOnlySafe: false, reason: "delete_tool" };
  }

  const commands = inputRecord ? ownStringValues(inputRecord, COMMAND_KEYS) : [];
  const paths = inputRecord ? ownStringValues(inputRecord, PATH_KEYS) : [];

  // 3. Shell / execute tools
  const lowerTitle = title.trim().toLowerCase();
  const isShell = kind === "execute" || SHELL_TOOL_NAMES.has(lowerName) || SHELL_TOOL_NAMES.has(lowerTitle) || commands.length > 0;
  if (isShell) {
    if (commands.length === 0 || commands.some(cmd => isSensitiveCommand(cmd))) {
      return { sensitive: true, relaxedAutoApprove: false, readOnlySafe: false, reason: "sensitive_command" };
    }
    const keyName = lowerName || lowerTitle || "execute";
    return { sensitive: false, relaxedAutoApprove: true, readOnlySafe: false, sessionKey: `tool:${keyName}`, reason: "ordinary_command" };
  }

  // 4. Write / edit / move tools
  const isWrite = kind === "edit" || kind === "move" || WRITE_TOOL_NAMES.has(lowerName) || WRITE_TOOL_NAMES.has(lowerTitle);
  if (isWrite) {
    if (paths.length === 0 || paths.some(path => isSensitiveWritePath(path))) {
      return { sensitive: true, relaxedAutoApprove: false, readOnlySafe: false, reason: "sensitive_write" };
    }
    const keyName = lowerName || lowerTitle || "edit";
    return { sensitive: false, relaxedAutoApprove: true, readOnlySafe: false, sessionKey: `tool:${keyName}`, reason: "ordinary_write" };
  }

  // 5. Read / search / fetch / think tools
  const isRead = kind === "read" || kind === "search" || kind === "fetch" || kind === "think"
    || READ_TOOL_NAMES.has(lowerName) || READ_TOOL_NAMES.has(lowerTitle);
  if (isRead) {
    if (paths.some(path => isSensitiveReadPath(path))) {
      return { sensitive: true, relaxedAutoApprove: false, readOnlySafe: false, reason: "sensitive_read" };
    }
    const keyName = lowerName || lowerTitle || "read";
    return { sensitive: false, relaxedAutoApprove: true, readOnlySafe: true, sessionKey: `tool:${keyName}`, reason: "ordinary_read" };
  }

  // 6. Other tools: fail closed if rawInput touches sensitive paths; otherwise allow in relaxed.
  if (paths.some(path => isSensitiveWritePath(path))) {
    return { sensitive: true, relaxedAutoApprove: false, readOnlySafe: false, reason: "sensitive_path_other" };
  }
  const label = normalizedName(toolCall).toLowerCase();
  if (!label) {
    return { sensitive: true, relaxedAutoApprove: false, readOnlySafe: false, reason: "unknown_unnamed" };
  }
  return { sensitive: false, relaxedAutoApprove: true, readOnlySafe: false, sessionKey: `tool:${label.slice(0, 120)}`, reason: "other_tool" };
}
