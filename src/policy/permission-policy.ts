// Shared with the directly loaded Pi extension. A guardrail, not an OS sandbox.
import { isPlainObject as isRecord } from "../core/values.js";
import { DISCOVERY_TOOL_NAMES, SHELL_TOOL_NAMES, type CapabilityTool } from "./capability-policy.js";
import { BRAIN_TOOLS, confirmInDefault, isBrainTool, type BrainToolName } from "./brain-tools.js";
import { SANDBOXED_FS_MCP_SERVER_NAME } from "./sandboxed-fs-tools.js";
import { isSensitivePath } from "./sensitive-paths.js";
import { DYNAMIC, FAIL_CLOSED_CMD, parseShellSegments, unwrapCommand, type LexedSegment, type ParseBudget } from "./shell-lexer.js";

export const APPROVAL_RISK_CATEGORIES = [
  "destructive_delete", "credential_access", "protected_write", "protected_state", "privilege_escalation",
  "piped_shell", "destructive_git", "unsupported_shell_syntax", "unverified_target", "malformed_request", "tool_approval",
] as const;
export const APPROVAL_RISK_SUBREASONS = [
  "heredoc", "command_substitution", "backtick", "process_substitution", "subshell", "unclosed_quote", "parse_budget",
  "dynamic_target", "trap_action", "wrapper_option", "eval_or_case", "force_push", "force_with_lease", "hard_reset",
  "clean_force", "env_dump", "credential_expansion", "sensitive_path", "delete_tool", "missing_target",
  "conflicting_input", "evicted_patch", "unverified_cwd", "unverified_action", "unknown_tool", "other",
] as const;
export type ApprovalRiskCategory = typeof APPROVAL_RISK_CATEGORIES[number];
export type ApprovalRiskSubreason = typeof APPROVAL_RISK_SUBREASONS[number];
export interface ApprovalRiskReason {
  category: ApprovalRiskCategory;
  subreason?: ApprovalRiskSubreason;
  line?: number;
  operation?: string;
}
export const DELETE_TOOL_RISK: ApprovalRiskReason = Object.freeze({ category: "destructive_delete", subreason: "delete_tool" });
export type ShellAssessment = { sensitive: false } | { sensitive: true; risk: ApprovalRiskReason };

export const APPROVAL_MODES = ["default", "auto", "plan"] as const;
export type ApprovalMode = (typeof APPROVAL_MODES)[number];

export function isApprovalMode(value: unknown): value is ApprovalMode {
  return APPROVAL_MODES.some(mode => mode === value);
}

export function migrateApprovalMode(value: unknown): { mode: ApprovalMode; deprecated: boolean } | undefined {
  if (value === "accept-edits") return { mode: "default", deprecated: true };
  if (isApprovalMode(value)) return { mode: value, deprecated: false };
}

export const CONSECUTIVE_DENY_LIMIT = 3;

const protectedWrites = new RegExp([
  /(?:^|\/)(?:\.agents|shared)\/(?:\.\/)*skills(?:\/|$)/,
  /(?:^|\/)(?:etc|state|pi-sessions|memory-backups|gemini-api-profile)(?:\/|$)/,
  /(?:^|\/)(?:state|restart-guard|schedules|(?:cron|review|skill)-[^/]+)\.json(?:[./-]|$)/,
  /(?:^|\/)(?:wanda|skills?|skill-usage|memory|review)\.lock(?:[./-]|$)/,
  /(?:^|\/)(?:MEMORY|BOT)\.md$/,
  /(?:^|\/)\.(?:zshrc|zprofile|zshenv|zlogin|bashrc|bash_profile|bash_login|profile)$/,
].map(pattern => pattern.source).join("|"), "i");

// Check before any unattended auto-approval, including native tools and shell redirects.
export function targetsSchedule(value: unknown): boolean {
  return typeof value === "string" && /(?:^|[^\w.-])schedules\.json(?:$|[^\w.-])/i.test(value);
}

export function isSensitiveCredentialPath(value?: string): boolean {
  return !!value && isSensitivePath(value.trim());
}
export const isSensitiveReadPath = isSensitiveCredentialPath;
export function isSensitiveWritePath(value?: string): boolean {
  return !value?.trim() || isSensitiveCredentialPath(value) || protectedWrites.test(value.trim().replace(/[\\/]+/g, "/"));
}

const privileged = new Set([
  "sudo", "doas", "su", "launchctl", "systemctl", "service", "shutdown", "reboot", "halt", "poweroff",
]);
const dangerous = new Set([
  FAIL_CLOSED_CMD, "env", "printenv", "rmdir", "shred", "unlink", "truncate", "dd", ...privileged,
]);
const dangerousArgs = new Map([
  ["rm", /^-(?:[a-z]*[rf][a-z]*|-(?:recursive|force))$/i],
  ["diskutil", /^erase/i], ["find", /^-(?:delete|exec(?:dir)?|ok(?:dir)?)$/], ["security", /^find-.*-password$/i],
]);
const shells = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish"]);
const mutators = new Set(["tee", "rm", "mv", "chmod", "chown", "chgrp", "touch"]);

type WriteCheck = (target?: string) => ApprovalRiskReason | undefined;
function protectedDestination(args: string[], destinationOnly: boolean, sensitive: WriteCheck): ApprovalRiskReason | undefined {
  let options = true, targeted = false, last: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (options && arg === "--") { options = false; continue; }
    if (options && arg.startsWith("-")) {
      if (arg.includes(DYNAMIC)) return dynamicTarget;
      const target = /^(?:-t|--target-directory=?)(.*)$/.exec(arg);
      if (target) {
        targeted = true;
        const risk = sensitive(target[1] || args[++i]);
        if (risk) return risk;
      }
    } else {
      const risk = destinationOnly ? undefined : sensitive(arg);
      if (risk) return risk;
      last = arg;
    }
  }
  if (destinationOnly && !targeted) return sensitive(last);
}

function outputRisk(cmd: string, args: string[], sensitive: WriteCheck): ApprovalRiskReason | undefined {
  const short = cmd === "wget" ? "-O" : "-o", long = cmd === "wget" ? "--output-document" : "--output";
  const directory = cmd === "wget" ? /^(?:-[qnv]*P|--directory-prefix(?==|$))/ : /^--output-dir(?==|$)/;
  let dir: string | undefined;
  const files: string[] = [];
  for (const [i, arg] of args.entries()) {
    if (cmd === "dd" && arg.startsWith("of=")) {
      const risk = sensitive(arg.slice(3));
      if (risk) return risk;
    }
    if (cmd !== "curl" && cmd !== "wget") continue;
    const prefix = directory.exec(arg)?.[0];
    if (prefix) {
      const path = arg === prefix ? args[i + 1] : arg.slice(prefix.length).replace(/^=/, "");
      if (!path) return pathRisk();
      const risk = sensitive(path);
      if (risk) return risk;
      if (dir && dir !== path) return { category: "unverified_target", subreason: "conflicting_input" };
      dir = path;
      continue;
    }
    const flag = arg.replace(cmd === "wget" ? /^-[qnv]+O/ : /^-[sSfLk]+o/, short);
    if (flag === short || flag === long) {
      files.push(args[i + 1] ?? "");
    } else if (flag.startsWith(short) || flag.startsWith(long + "=")) {
      files.push(flag.slice(flag.startsWith(short) ? short.length : long.length).replace(/^=/, ""));
    }
  }
  for (const file of files) {
    const risk = sensitive(file) ?? (dir && cmd === "curl" && !file.startsWith("/") ? sensitive(dir + "/" + file) : undefined);
    if (risk) return risk;
  }
}

// Lexical only: the Pi extension must load without Node built-ins.
function lexicalPath(cwd: string, path: string) {
  const parts: string[] = [];
  for (const part of (path.startsWith("/") ? path : cwd + "/" + path).split("/")) {
    if (part === "..") parts.pop();
    else if (part && part !== ".") parts.push(part);
  }
  return "/" + parts.join("/");
}

// wanda-fs resolves relative targets against the session cwd and rejects traversal and links.
export function isSensitiveFsWritePath(path?: string, cwd = "."): boolean {
  return !path || isSensitiveWritePath(path) || isSensitiveWritePath(lexicalPath(cwd, path));
}

// Only these fixed identifiers are safe to copy into audit metadata.
const operations = new Set([...dangerous, ...dangerousArgs.keys(), ...shells, ...mutators, "curl", "wget", "set",
  "export", "declare", "typeset", "xargs", "cp", "ln", "install", "sed", "perl", "cat", "echo", "printf", "mkfs",
  "git", "trap", "python", "python3", "node", "nodejs", "tsx", "bun", "deno"]);

export function isApprovalOperation(value: string): boolean {
  return operations.has(value);
}

export function pathRisk(path?: string, cwd?: string): ApprovalRiskReason {
  if (!path?.trim()) return { category: "unverified_target", subreason: "missing_target" };
  const credential = isSensitiveCredentialPath(path) || !!cwd && isSensitiveCredentialPath(lexicalPath(cwd, path));
  return { category: credential ? "credential_access" : "protected_write", subreason: "sensitive_path" };
}

export interface ShellAssessmentOptions {
  depth?: number;
  cwd?: string;
  isExtraProtectedPath?: (path: string, cwd: string) => boolean;
}
interface ShellContext {
  cwd: string;
  guarded: boolean;
  depth: number;
  budget: ParseBudget;
  isExtraProtectedPath?: ShellAssessmentOptions["isExtraProtectedPath"];
}
const dynamicTarget: ApprovalRiskReason = { category: "unverified_target", subreason: "dynamic_target" };

function extraProtected(path: string, context: ShellContext): boolean {
  return !!context.isExtraProtectedPath && !path.includes(DYNAMIC) && context.isExtraProtectedPath(path, context.cwd);
}

function changeDirectory(context: ShellContext, path: string): ApprovalRiskReason | undefined {
  if (path.includes(DYNAMIC)) return dynamicTarget;
  if (extraProtected(path, context)) return { category: "protected_state" };
  context.cwd = lexicalPath(context.cwd, path);
  context.guarded ||= path.includes("$") || isSensitiveWritePath(context.cwd);
}

function shellRisk(parts: LexedSegment[], context: ShellContext): ApprovalRiskReason | undefined {
  for (const part of parts) {
    // Substitutions run in the outer directory, before wrappers or cd take effect.
    for (const sub of part.substitutions ?? []) {
      const risk = shellRisk(sub.segments, { ...context, depth: context.depth + 1 });
      if (risk) return risk;
    }
    if (part.failure) return { category: "unsupported_shell_syntax", subreason: part.failure, line: part.line };
    const local = { ...context };
    const sensitive: WriteCheck = path => {
      if (path?.includes(DYNAMIC)) return dynamicTarget;
      if (path && extraProtected(path, local)) return { category: "protected_state" };
      if (!path || isSensitiveWritePath(path)) return pathRisk(path);
      const resolved = lexicalPath(local.cwd, path);
      if (isSensitiveWritePath(resolved)) return pathRisk(resolved);
      if (local.guarded && !path.startsWith("/")) return dynamicTarget;
    };
    // Shell redirections use the outer cwd. env -C affects only its wrapped command.
    let target: ApprovalRiskReason | undefined;
    for (const path of part.outputRedirects) target ??= sensitive(path);
    if (part.inputRedirects.some(path => extraProtected(path, context))) target ??= { category: "protected_state" };
    const exec = unwrapCommand(part.words, (kind, path) => {
      target ??= kind === "output" ? sensitive(path) : changeDirectory(local, path);
    });
    let risk = target ?? segmentRisk(part, exec, sensitive, local);
    if (!risk && (exec?.cmd === "cd" || exec?.cmd === "pushd")) {
      // A conditional cd may not run. Keep relative writes guarded once a
      // protected directory is possible, without turning reads into writes.
      const path = exec.args.at(-1);
      if (exec.args.some(arg => arg.includes(DYNAMIC))) risk = dynamicTarget;
      else if (!path || path.startsWith("-") || path.includes("$")) context.guarded = true;
      else risk = changeDirectory(context, path);
    }
    if (risk) {
      const operation = exec && isApprovalOperation(exec.cmd) ? exec.cmd : undefined;
      return { ...(operation ? { operation } : {}), line: part.line, ...risk };
    }
  }
}

// Only inspect direct literals and path-like tokens, never try to evaluate
// Python/JS or interpret a quoted heredoc as shell syntax.
function literalRisk(body: string, firstLine: number, context: ShellContext): ApprovalRiskReason | undefined {
  for (const [offset, source] of body.split("\n").entries()) {
    const line = firstLine + offset;
    // Quoted paths can contain spaces. Also check tokens within longer strings.
    for (const match of source.matchAll(/"([^"]+)"|'([^']+)'|\x60([^\x60]+)\x60/g)) {
      const path = match[1] ?? match[2] ?? match[3]!;
      if (extraProtected(path, context)) return { category: "protected_state", line };
      if (isSensitiveCredentialPath(path) || /[./\\]/.test(path) && isSensitiveWritePath(path))
        return { ...pathRisk(path), line };
    }
    for (const [path] of source.matchAll(/[\w~./\\*?$-]+/g)) {
      if (extraProtected(path, context)) return { category: "protected_state", line };
      // Bare identifiers like "state" are common in ordinary programs.
      if (isSensitiveCredentialPath(path) || /[./\\]/.test(path) && isSensitiveWritePath(path))
        return { ...pathRisk(path), line };
    }
  }
}

const runtimes = new Set(["node", "nodejs", "tsx", "bun", "deno"]);
function inlineRisk(cmd: string, args: string[], part: LexedSegment, context: ShellContext): ApprovalRiskReason | undefined {
  const python = /^python(?:3(?:\.\d+)?)?$/.test(cmd);
  if (!python && !runtimes.has(cmd)) return;
  for (const [i, arg] of args.entries()) {
    if (arg === "--") break;
    const option = python ? /^-[a-zA-Z]*?c/.exec(arg) : /^(?:--(?:eval|print)(?==|$)|-pe$|-[ep])/.exec(arg);
    if (!option) continue;
    const index = arg === option[0] ? i + 1 : i;
    const body = index === i ? arg.slice(option[0].length).replace(/^=/, "") : args[index];
    if (!body) continue;
    if (body.includes(DYNAMIC)) return dynamicTarget;
    const line = part.wordLines[part.words.length - args.length + index]!;
    const risk = literalRisk(body, line, context);
    if (risk) return risk;
  }
}

const gitValues = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--config-env", "--super-prefix"]);
function gitRisk(args: string[], context: ShellContext): ApprovalRiskReason | undefined {
  let i = 0;
  while (args[i]?.startsWith("-")) {
    const arg = args[i++]!;
    if (arg === "--") break;
    const flag = /^-[Cc]/.test(arg) ? arg.slice(0, 2) : arg.split("=", 1)[0]!;
    if (!gitValues.has(flag)) continue;
    const value = arg === flag ? args[i++] : arg.slice(flag.length).replace(/^=/, "");
    if (flag === "-C" && value) {
      const risk = changeDirectory(context, value);
      if (risk) return risk;
    }
  }
  const verb = args[i++];
  if (verb?.includes(DYNAMIC)) return dynamicTarget;
  if (verb !== "push" && verb !== "reset" && verb !== "clean") return;
  let options = true, force = false, lease = false, dryRun = false;
  for (; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") { options = false; continue; }
    if (verb === "push" && arg.startsWith("+") && arg.length > 1) force = true;
    if (!options) continue;
    if (verb === "reset" && arg === "--hard") return { category: "destructive_git", subreason: "hard_reset" };
    if (verb === "push") {
      if (["-o", "--push-option", "--receive-pack", "--exec", "--repo"].includes(arg)) { i++; continue; }
      force ||= arg === "--force" || arg === "--mirror" || /^-[a-zA-Z]*f[a-zA-Z]*$/.test(arg);
      lease ||= /^--force-with-lease(?:=|$)/.test(arg) || arg === "--force-if-includes";
    }
    if (verb === "clean") {
      if (arg === "-e" || arg === "--exclude") { i++; continue; }
      const flags = /^-([dfinqxX]+)(?:e.*)?$/.exec(arg)?.[1];
      // In -fe PATTERN, the next argument is an exclusion, not a dry-run flag.
      if (flags && arg === "-" + flags + "e") i++;
      force ||= arg === "--force" || !!flags?.includes("f");
      dryRun ||= arg === "--dry-run" || !!flags?.includes("n");
    }
  }
  if (verb === "push" && (force || lease)) return { category: "destructive_git", subreason: force ? "force_push" : "force_with_lease" };
  if (verb === "clean" && force && !dryRun) return { category: "destructive_git", subreason: "clean_force" };
}

function segmentRisk(part: LexedSegment, exec: ReturnType<typeof unwrapCommand>, sensitive: WriteCheck,
  context: ShellContext): ApprovalRiskReason | undefined {
  if (exec?.cmd === "trap") {
    const [flag, ...signals] = exec.args;
    const listing = flag === "-l" || flag === "-p";
    const reset = flag === "-" && signals.length && signals.every(s => /^[a-z0-9]+$/i.test(s));
    if (part.heredoc || !listing && !reset) return { category: "unsupported_shell_syntax", subreason: "trap_action" };
  }
  if (part.heredoc) {
    if (!exec) return { category: "unsupported_shell_syntax", subreason: "heredoc" };
    if (shells.has(exec.cmd)) return { category: "piped_shell", subreason: "heredoc" };
    const hit = literalRisk(part.heredoc.body, part.heredoc.line, context);
    if (hit) return hit;
  }
  if (exec) {
    const hit = exec.cmd === "git" ? gitRisk(exec.args, context) : inlineRisk(exec.cmd, exec.args, part, context);
    if (hit) return hit;
  }
  const credentials: ApprovalRiskReason = { category: "credential_access", subreason: "env_dump" };
  if (part.expansions?.some(name => /(?:^|_)(?:API_KEY|BOT_TOKEN|SECRET_KEY|PRIVATE_KEY|ACCESS_TOKEN|AUTH_TOKEN|CLIENT_SECRET|SIGNING_KEY)$/i.test(name)))
    return { category: "credential_access", subreason: "credential_expansion" };
  // A -c script is not a path argument. Check its words in the nested lexer
  // so quoted examples, cwd changes and physical source lines remain intact.
  const shell = exec && shells.has(exec.cmd);
  const flag = shell ? exec.args.findIndex(arg => /^-[a-z]*c[a-z]*$/i.test(arg)) : -1;
  const scriptIndex = exec && flag >= 0 ? part.words.length - exec.args.length + flag + 1 : -1;
  const words = [...part.words, ...part.inputRedirects, ...part.outputRedirects];
  for (const [index, word] of words.entries()) {
    if (index === scriptIndex && index < part.words.length) continue;
    // Model the shell's numeric PID in paths such as /proc/$$/environ.
    const path = word.replace(/[,;:]+$/, "").replaceAll("$$", "0");
    const eq = path.indexOf("=");
    if (index < part.words.length && extraProtected(eq > 0 ? path.slice(eq + 1) : path, context))
      return { category: "protected_state", line: part.wordLines[index] };
    if (isSensitiveCredentialPath(path) || (eq >= 0 && isSensitiveCredentialPath(path.slice(eq + 1))))
      return { category: "credential_access", subreason: "sensitive_path" };
  }
  if (!exec) return;
  const { cmd, args } = exec;
  if (cmd === "set" && !args.length) return credentials;
  if (cmd === "export" || cmd === "declare" || cmd === "typeset") {
    const listing = cmd === "export" ? /p/ : /[px]/;
    for (const arg of args) {
      if (!/^-[a-zA-Z]+$/.test(arg)) break;
      if (listing.test(arg)) return credentials;
    }
    if (!args.length || args.length === 1 && args[0] === "--") return credentials;
  }
  const output = outputRisk(cmd, args, sensitive);
  if (output) return output;
  // An external ACP adapter is arbitrary execution. Do not interpret its argv.
  const runtime = runtimes.has(cmd);
  const wanda = /^wanda(?:\.cmd)?$/.test(cmd) || /^cli\.[cm]?[jt]s$/.test(cmd) ||
    runtime && args.some(a => /(?:^|\/)cli\.[cm]?[jt]s$/.test(a));
  const entry = args.findIndex(arg => (wanda && arg === "acp-proxy") || (runtime && /(?:^|\/)acp-proxy\.[cm]?[jt]s$/.test(arg)));
  if (entry >= 0 || /^acp-proxy\.[cm]?[jt]s$/.test(cmd)) {
    for (const arg of args.slice(entry + 1)) {
      if (arg === "--") break;
      if (arg === "--exec" || arg.startsWith("--exec=")) return { category: "unverified_target", subreason: "unverified_action" };
    }
  }
  // Selectors and dotenv options can precede the operation (including review --json approve).
  if (wanda) {
    const words = new Set(args);
    if ((words.has("skills") || words.has("review")) && (words.has("approve") || words.has("rollback")) ||
        words.has("memory") && words.has("restore")) return { category: "protected_state" };
  }
  const risk = dangerousArgs.get(cmd);
  if (dangerous.has(cmd) || cmd.startsWith("mkfs") || (risk && args.some(arg => risk.test(arg)))) {
    if (cmd === "env" || cmd === "printenv") return credentials;
    if (cmd === "security") return { category: "credential_access" };
    if (cmd === "find" && !args.includes("-delete")) return { category: "unverified_target", subreason: "unverified_action" };
    if (privileged.has(cmd)) return { category: "privilege_escalation" };
    return { category: "destructive_delete" };
  }
  // xargs constructs argv from untrusted input. Only allow a fixed display-only target.
  if (cmd === "xargs" && !/^(?:-0 )?(?:echo|wc(?: -l)?)$/.test(args.join(" ")))
    return { category: "unverified_target", subreason: "dynamic_target" };
  if (shell) {
    if (part.pipedIn) return { category: "piped_shell" };
    if (scriptIndex < 0) return;
    const script = part.words[scriptIndex];
    if (!script?.trim()) return { category: "malformed_request", subreason: "missing_target" };
    if (script.includes(DYNAMIC)) return dynamicTarget;
    const line = part.wordLines[scriptIndex]!;
    const depth = context.depth + 1;
    return shellRisk(parseShellSegments(script, depth, context.budget, line), { ...context, depth });
  }
  if (["cp", "ln", "install"].includes(cmd)) return protectedDestination(args, true, sensitive);
  const inPlace = ["sed", "perl"].includes(cmd) && args.some(a => /^-(?:[a-z]*i|-in-place)/i.test(a));
  if (inPlace || mutators.has(cmd)) {
    if (args.some(arg => arg.includes(DYNAMIC))) return dynamicTarget;
    return protectedDestination(args, false, sensitive);
  }
}

export function assessShellCommand(value?: string, options: number | ShellAssessmentOptions = 0): ShellAssessment {
  if (!value?.trim()) return { sensitive: true, risk: { category: "malformed_request", subreason: "missing_target" } };
  const { depth = 0, cwd = ".", isExtraProtectedPath } = typeof options === "number" ? { depth: options } : options;
  const budget: ParseBudget = { segments: 0, chars: 0, overflow: false };
  const risk = shellRisk(parseShellSegments(value, depth, budget), { cwd, guarded: false, depth, budget, isExtraProtectedPath });
  return risk ? { sensitive: true, risk } : { sensitive: false };
}

export function isSensitiveCommand(value?: string, depth = 0): boolean {
  return assessShellCommand(value, depth).sensitive;
}

const COMMAND_KEYS = ["command", "commandline", "cmd"];
const PATH_KEYS = ["path", "file_path", "filepath", "targetfile", "target_file", "absolutepath", "destination", "dest", "source", "src", "from", "to"];

const shellTools = new Set(SHELL_TOOL_NAMES);
const WRITE_TOOL_NAMES = new Set([
  "write_file", "edit_file", "write", "edit", "write_to_file", "replace_file_content",
  "multi_replace_file_content", "move_file", "rename_file", "create_file", "patch_file",
]);
const DELETE_TOOL_NAMES = new Set(["delete_file", "remove_file", "rm_file", "unlink_file"]);
const FILE_READ_TOOL_NAMES = new Set(["read_file", "view_file", "view_file_outline", "view_code_item", "read"]);
const READ_TOOL_NAMES = new Set(["list_dir", "find_by_name", "grep_search", "grep", "find", "ls",
  "read_resource", "list_resources"]);
const NETWORK_TOOL_NAMES = new Set(["fetch", "search_web"]);

export interface ToolPermissionClassification {
  sensitive: boolean;
  allowInDefault: boolean;
  allowInPlan: boolean;
  brainTool?: BrainToolName;
  reason: string;
  risk?: ApprovalRiskReason;
}
const gate = (reason: string, risk: ApprovalRiskReason = { category: "malformed_request" }): ToolPermissionClassification =>
  ({ sensitive: true, allowInDefault: false, allowInPlan: false, reason, risk });
const ordinary = (reason: string, allowInPlan = false): ToolPermissionClassification =>
  ({ sensitive: false, allowInDefault: true, allowInPlan, reason });
const mcpShaped = (value: unknown) => isRecord(value) && ("ServerName" in value || "ToolName" in value);
const identifier = (v: unknown): v is string => typeof v === "string" && !!v && v.trim() === v;

function mcpIdentity(call: Record<string, unknown>) {
  const { name, rawInput, args } = call;
  if (name !== "call_mcp_tool" || !isRecord(rawInput)) return "malformed_mcp";
  const { ServerName: server, ToolName: tool, Arguments: input } = rawInput;
  if (!identifier(server) || !identifier(tool) || (input !== undefined && !isRecord(input))) return "malformed_mcp";
  if (args !== undefined && (!isRecord(args) || args.ServerName !== server || args.ToolName !== tool ||
      args.Arguments !== undefined && !isRecord(args.Arguments))) return "mismatched_mcp_args";
  return { server, tool };
}

function classifyMcp(call: Record<string, unknown>): ToolPermissionClassification {
  const identity = mcpIdentity(call);
  if (typeof identity === "string") return gate(identity, { category: "malformed_request",
    subreason: identity === "mismatched_mcp_args" ? "conflicting_input" : "other" });
  const { server, tool } = identity;
  if (server.toLowerCase() === SANDBOXED_FS_MCP_SERVER_NAME && tool.toLowerCase() === "fs_trash")
    return gate("delete_tool", DELETE_TOOL_RISK);
  if (server.toLowerCase() !== "wanda-brain") return ordinary("mcp_tool");
  if (server !== "wanda-brain") return gate("spoofed_brain_server");
  if (!isBrainTool(tool)) return gate("unknown_brain_tool", { category: "tool_approval", subreason: "unknown_tool" });
  if (confirmInDefault(tool)) return { ...gate("brain_confirm", { category: "tool_approval" }), brainTool: tool };
  const read = BRAIN_TOOLS[tool].readOnly;
  return { ...ordinary(read ? "brain_read" : "brain_write", read), brainTool: tool };
}

const lower = (v: unknown) => typeof v === "string" ? v.trim().toLowerCase() : "";
function acpTargets(call: Record<string, unknown>) {
  type Target = { value: string; conflict: boolean };
  const commands: Target[] = [], paths: Target[] = [], extraPaths: Target[] = [];
  if (call.locations != null) {
    if (!Array.isArray(call.locations)) return "malformed_locations";
    for (const location of call.locations) {
      if (!isRecord(location) || typeof location.path !== "string" || !location.path.trim()) return "malformed_locations";
      paths.push({ value: location.path, conflict: false });
    }
  }
  for (const source of [call.rawInput, call.args]) {
    if (source === undefined) continue;
    const malformed = source === call.rawInput ? "malformed_input" : "malformed_args";
    if (!isRecord(source)) return malformed;
    for (const [key, value] of Object.entries(source)) {
      const field = key.toLowerCase();
      const conflict = source !== call.rawInput && (!isRecord(call.rawInput) || call.rawInput[key] !== value);
      const target = COMMAND_KEYS.includes(field) ? commands : PATH_KEYS.includes(field) ? paths : undefined;
      if (!target) {
        // Extra fields may veto a decision but cannot supply required targets.
        if (/path|dir|file/.test(field) && typeof value === "string" && value.trim()) extraPaths.push({ value, conflict });
        continue;
      }
      if (typeof value !== "string" || !value.trim()) return malformed;
      if (source !== call.rawInput && !target.length) return "ambiguous_input";
      target.push({ value, conflict });
    }
  }
  return { commands, paths, extraPaths };
}

// Reuse ACP target extraction; prompts and file contents are not file targets.
export function acpScheduleWrite(call: Record<string, unknown>, isSchedule: (path: string) => boolean) {
  // This veto runs before unattended auto-approval. Trash is never an unattended operation.
  if ([call.rawInput, call.args].some(value => isRecord(value) && lower(value.ServerName) === SANDBOXED_FS_MCP_SERVER_NAME &&
      lower(value.ToolName) === "fs_trash")) return true;
  if (isRecord(call.rawInput) && call.rawInput.ServerName === SANDBOXED_FS_MCP_SERVER_NAME &&
      ["fs_write", "fs_edit"].includes(String(call.rawInput.ToolName))) {
    const args = call.rawInput.Arguments;
    return !isRecord(args) || typeof args.path !== "string" || isSchedule(args.path);
  }
  const name = lower(call.name), kind = lower(call.kind);
  if (FILE_READ_TOOL_NAMES.has(name) && !["delete", "edit", "move"].includes(kind)) return false;
  const targets = acpTargets(call);
  if (typeof targets === "string") return WRITE_TOOL_NAMES.has(name) || DELETE_TOOL_NAMES.has(name);
  return targets.commands.some(({ value }) => targetsSchedule(value)) ||
    [...targets.paths, ...targets.extraPaths].some(({ value }) => isSchedule(value));
}

const toolIdentifier = (value: unknown): value is string => typeof value === "string" && /^[\w.:-]{1,128}$/.test(value);
const dynamicTools = new Set(DISCOVERY_TOOL_NAMES);

export function mcpCapabilityTool(server: string, tool: string): CapabilityTool | undefined {
  if (!toolIdentifier(server) || !toolIdentifier(tool) || server.includes("__") || tool.includes("__") ||
      server.toLowerCase() === "wanda-brain" && (server !== "wanda-brain" || !isBrainTool(tool))) return;
  return { name: `mcp__${server}__${tool}`, mcpServer: server, shell: shellTools.has(tool.toLowerCase()),
    dynamicDiscovery: dynamicTools.has(tool.toLowerCase()), untrustedExtension: server !== "wanda-brain" };
}

// A constrained callback needs a real identity, not a display title. Never
// authorize a generic MCP wrapper on behalf of every tool behind it.
export function acpCapabilityTool(call: Record<string, unknown>): CapabilityTool | undefined {
  if (!isRecord(call) || !toolIdentifier(call.name) || call.kind != null && typeof call.kind !== "string" ||
      call.title != null && typeof call.title !== "string") return;
  const name = call.name.toLowerCase(), title = lower(call.title), kind = lower(call.kind);
  if (name === "call_mcp_tool" || title.startsWith("mcp tool ") || mcpShaped(call.rawInput) || mcpShaped(call.args)) {
    const mcp = mcpIdentity(call);
    if (typeof mcp === "string" || kind === "execute" || [call.rawInput, call.args].some(input => isRecord(input) &&
        Object.keys(input).some(k => !["ServerName", "ToolName", "Arguments"].includes(k)))) return;
    return mcpCapabilityTool(mcp.server, mcp.tool);
  }
  if (name.startsWith("mcp__")) return;
  const targets = acpTargets(call);
  if (typeof targets === "string") return;
  const matches = (names: Set<string>) => names.has(name) || names.has(title);
  const shell = kind === "execute" || matches(shellTools) || !!targets.commands.length;
  const file = matches(FILE_READ_TOOL_NAMES) || matches(WRITE_TOOL_NAMES) || matches(DELETE_TOOL_NAMES);
  if (shell && !targets.commands.length || file && !targets.paths.length) return;
  const nativeFile = file || ["read", "edit", "move", "delete", "search"].includes(kind) || matches(READ_TOOL_NAMES) ||
    !!targets.paths.length || !!targets.extraPaths.length;
  const known = [shellTools, FILE_READ_TOOL_NAMES, WRITE_TOOL_NAMES, DELETE_TOOL_NAMES, READ_TOOL_NAMES,
    NETWORK_TOOL_NAMES, dynamicTools].some(names => names.has(name));
  return { name: call.name, shell, nativeFile, dynamicDiscovery: matches(dynamicTools), untrustedExtension: !known };
}

export function classifyAcpPermissionToolCall(call: Record<string, unknown>): ToolPermissionClassification {
  const name = lower(call.name), kind = lower(call.kind), title = lower(call.title);
  const label = name || title;
  const matches = (set: Set<string>) => set.has(name) || set.has(title);
  if (name === "call_mcp_tool" || title.startsWith("mcp tool ") || mcpShaped(call.rawInput) || mcpShaped(call.args))
    return classifyMcp(call);
  if (kind === "delete" || matches(DELETE_TOOL_NAMES) || /\b(?:delete|remove)_file\b/.test(label)) return gate("delete_tool", DELETE_TOOL_RISK);

  const targets = acpTargets(call);
  if (targets === "malformed_args") return gate("malformed_input", { category: "malformed_request", subreason: "conflicting_input" });
  if (typeof targets === "string") return gate(targets, { category: "malformed_request",
    subreason: targets === "ambiguous_input" ? "conflicting_input" : "other" });
  const { commands, paths, extraPaths } = targets;
  const gated = (reason: string, target: { value: string; conflict: boolean }, risk = pathRisk(target.value)) =>
    gate(reason, target.conflict ? { category: risk.category, subreason: "conflicting_input",
      ...(risk.operation ? { operation: risk.operation } : {}) } : risk);
  const write = ["edit", "move"].includes(kind) || matches(WRITE_TOOL_NAMES);
  const sensitive = ({ value }: { value: string }) => write ? isSensitiveWritePath(value) : isSensitiveReadPath(value);
  const extra = extraPaths.find(sensitive);
  if (extra) return gated("sensitive_path", extra);

  const shell = kind === "execute" || matches(shellTools) || commands.length > 0;
  if (shell && !commands.length) return gate("sensitive_command", pathRisk());
  for (const command of commands) {
    const assessment = assessShellCommand(command.value);
    if (assessment.sensitive) return gated("sensitive_command", command, assessment.risk);
  }
  if (write && !paths.length) return gate("sensitive_write", pathRisk());
  const target = paths.find(sensitive);
  if (target) return gated(write ? "sensitive_write" : "sensitive_read", target);
  if (shell) return ordinary("ordinary_command");
  if (write) return ordinary("ordinary_write");
  const fileRead = matches(FILE_READ_TOOL_NAMES);
  if (fileRead && !paths.length) return gate("missing_read_path", pathRisk());
  if (kind === "fetch" || matches(NETWORK_TOOL_NAMES)) return ordinary("network");
  if (fileRead || ["read", "search", "think"].includes(kind) || matches(READ_TOOL_NAMES))
    return ordinary("ordinary_read", true);
  const other = paths.find(({ value }) => isSensitiveWritePath(value));
  if (other) return gated("sensitive_path_other", other);
  return label ? ordinary("other_tool") : gate("unknown_unnamed", { category: "malformed_request", subreason: "unknown_tool" });
}
