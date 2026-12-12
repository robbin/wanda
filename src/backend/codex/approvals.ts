import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import type { Config } from "../../config.js";
import { within } from "../../path-utils.js";
import { isProtectedStatePath, protectedStatePaths } from "../../bridge/file-safety.js";
import { redact } from "../../logger.js";
import type { BrainMcpOptions } from "../brain-mcp.js";
import { isSensitiveCommand, isSensitiveReadPath, isSensitiveWritePath, type PermissionPolicy } from "../permission-policy.js";
import { MAX_SHELL_PARSE_DEPTH, parseShellSegments, unwrapCommand } from "../shell-lexer.js";
import { object, validId, type Fields } from "./transport.js";

export type Mode = NonNullable<Config["codexApprovalMode"]>;
export const modes: Mode[] = ["default", "accept-edits", "auto", "plan"];
export const commandMethod = "item/commandExecution/requestApproval";
export const patchMethod = "item/fileChange/requestApproval";
export const mcpMethod = "mcpServer/elicitation/request";
export function validMcpServer(name: unknown): name is string {
  return validId(name) && (name === "wanda-brain" || name.toLowerCase() !== "wanda-brain");
}
export function policy(mode: Mode) {
  return { approvalPolicy: mode === "auto" ? "never" : "untrusted", approvalsReviewer: "user" };
}
export function sandboxPolicy(mode: Mode) {
  return mode === "plan" ? { type: "readOnly", networkAccess: false } : { type: "dangerFullAccess" };
}
export function decision(method: string, allow: boolean) {
  return method === mcpMethod ? { action: allow ? "accept" : "decline", content: allow ? {} : null, _meta: null }
    : { decision: allow ? "accept" : "decline" };
}
type Verdict = "allow" | "deny" | { title: string; rawInput: Fields };
const brainReads = new Set(["memory_read", "session_search", "knowledge_search", "knowledge_overview", "knowledge_links", "knowledge_health"]);
const pathSchema = (path: unknown): path is string => typeof path === "string" && !!path.trim() && path.length <= 4096 &&
  path === path.trim() && !/[\p{Cc}\p{Cf}]/u.test(path) && path.isWellFormed();

/** One index per live (connection, thread, turn). Never retain diffs. A duplicate, even
 * after completion, cannot resurrect an item. Exhaustion disables further approval. */
export class PatchIndex {
  private readonly items = new Map<string, string[] | null>();
  private bytes = 0;
  private overflow = false;
  observe(item: Fields, completed: boolean): void {
    if (this.overflow || !validId(item.id)) return;
    if (this.items.has(item.id)) { this.items.set(item.id, null); return; }
    this.bytes += Buffer.byteLength(item.id);
    if (this.items.size >= 512 || this.bytes > 128 * 1024) { this.overflow = true; this.items.clear(); return; }
    this.items.set(item.id, null);
    if (completed || item.type !== "fileChange" || !Array.isArray(item.changes) || !item.changes.length || item.changes.length > 128) return;
    const paths: string[] = [];
    for (const change of item.changes) {
      if (!object(change) || !pathSchema(change.path) || !object(change.kind) || typeof change.diff !== "string" ||
          Object.keys(change).some(key => !["path", "kind", "diff"].includes(key))) return;
      paths.push(change.path);
      const kind = change.kind;
      if (kind.type !== "add" && kind.type !== "delete" && kind.type !== "update") return;
      if (Object.keys(kind).some(k => k !== "type" && !(kind.type === "update" && (k === "move_path" || k === "movePath")))) return;
      if ("move_path" in kind && "movePath" in kind) return;
      const move = kind.move_path ?? kind.movePath;
      if (move != null) {
        if (!pathSchema(move)) return;
        paths.push(move);
      }
    }
    for (const path of paths) this.bytes += Buffer.byteLength(path);
    if (this.bytes > 128 * 1024) { this.overflow = true; this.items.clear(); return; }
    this.items.set(item.id, paths);
  }
  take(id: string) {
    const paths = this.items.get(id);
    if (paths) this.items.set(id, null);
    return paths;
  }
}

function inScope(path: string, cwd: string, brain?: BrainMcpOptions): boolean {
  return within(path, cwd) || !!brain?.knowledgeRoot && within(path, brain.knowledgeRoot) ||
    !!brain?.allowedCwdRoots.some(root => within(path, root));
}

function safePath(path: string, base: string, kind: "read" | "write" | "cwd", states: string[], brain?: BrainMcpOptions): boolean {
  try {
    const absolute = resolve(base, path);
    // Do not normalize away symlink/.. pairs. Directory link counts include subdirectories.
    if (path.split(/[\\/]/).includes("..")) return false;
    const sensitive = kind === "read" ? isSensitiveReadPath : isSensitiveWritePath;
    if (sensitive(path) || sensitive(absolute) || isProtectedStatePath(absolute, states)) return false;
    if (kind !== "read" && !inScope(absolute, base, brain)) return false;
    // For new targets, verify the nearest existing parent. lstat (not existsSync)
    // distinguishes a missing directory from a dangling symlink.
    for (let node = absolute; ; node = dirname(node)) {
      let stat;
      try { stat = lstatSync(node); }
      catch (error) {
        if (kind === "cwd" || (error as NodeJS.ErrnoException).code !== "ENOENT" || node === dirname(node)) return false;
        continue;
      }
      if (stat.isSymbolicLink() || realpathSync(node) !== node) return false;
      if (node !== absolute) return stat.isDirectory();
      if (stat.isDirectory()) return kind !== "write";
      return kind !== "cwd" && stat.isFile() && stat.nlink === 1;
    }
  } catch { return false; }
}

// app-server sends e.g. /bin/zsh -lc 'cat readme.txt'. The quoted script is
// one argument to the outer shell; run the shared redline checks inside it too.
function sensitiveShell(command: string, depth = 0): boolean {
  if (depth > MAX_SHELL_PARSE_DEPTH || isSensitiveCommand(command)) return true;
  return parseShellSegments(command).some(({ words }) => {
    const exec = unwrapCommand(words);
    if (!exec || !/^(?:sh|bash|zsh|dash|ksh)$/.test(exec.cmd)) return false;
    const flag = exec.args.findIndex(arg => /^-[a-z]*c[a-z]*$/i.test(arg));
    return flag >= 0 && sensitiveShell(exec.args[flag + 1] ?? "", depth + 1);
  });
}

// Unknown commands are ordinary shell work in relaxed mode, never evidence
// of a pure read. Explicitly unsafe paths may not fall back to ordinary work.
function commandAccess(actions: unknown, cwd: string, states: string[]): "read" | "ordinary" | "unsafe" {
  if (actions == null) return "ordinary";
  if (!Array.isArray(actions)) return "unsafe";
  let pure = actions.length > 0;
  for (const action of actions) {
    if (!object(action)) return "unsafe";
    if (action.type === "unknown") { pure = false; continue; }
    if (action.type !== "read" && action.type !== "listFiles" && action.type !== "search") return "unsafe";
    // Codex reports null for list/search in the current directory, never for a file read.
    if (action.path === null && action.type !== "read") continue;
    if (!pathSchema(action.path) || !safePath(action.path, cwd, "read", states)) return "unsafe";
  }
  return pure ? "read" : "ordinary";
}

export function classify(method: string, p: Fields, patches: PatchIndex, cwd: string, mode: Mode,
  permission: PermissionPolicy, brain?: BrainMcpOptions): Verdict {
  const relaxed = permission === "relaxed" && mode !== "plan";
  if (method === mcpMethod) {
    const meta = p._meta;
    if (p.mode !== "form" && p.mode !== "openai/form" && p.mode !== "openaiForm" || !object(meta) || meta.codex_approval_kind !== "mcp_tool_call" || !validMcpServer(p.serverName) ||
        !validId(meta.tool_name) || !object(meta.tool_params)) return "deny";
    const tool = meta.tool_name, name = p.serverName;
    if (name !== "wanda-brain" && relaxed) return "allow";
    if (name === "wanda-brain" && brain && brain.mcpEnabled !== false) {
      if (brainReads.has(tool) && !(tool === "session_search" && brain.historyArchiveEnabled === false) &&
          (!tool.startsWith("knowledge_") || brain.knowledgeRoot)) return "allow";
      if (relaxed && (tool === "memory_write" || tool === "knowledge_capture" && brain.knowledgeRoot)) return "allow";
    }
    if (mode === "plan") return "deny";
    return { title: redact(`MCP: ${name}.${tool}`).slice(0, 160), rawInput: {} };
  }
  if (!validId(p.itemId)) return "deny";
  const states = brain ? protectedStatePaths(brain.stateFile) : [];
  if (method === commandMethod) {
    if (typeof p.command !== "string" || !p.command.trim() || p.command.length > 32768 || p.command.includes("\0") ||
        p.kind != null && p.kind !== "command" || p.additionalPermissions != null || p.networkApprovalContext != null ||
        p.availableDecisions != null && (!Array.isArray(p.availableDecisions) || !p.availableDecisions.includes("accept"))) return "deny";
    if (p.cwd != null && (!pathSchema(p.cwd) || !isAbsolute(p.cwd))) return "deny";
    const directory = p.cwd ?? cwd;
    if (safePath(directory, cwd, "cwd", states, brain) && !sensitiveShell(p.command)) {
      const access = commandAccess(p.commandActions, directory, states);
      if (relaxed ? access !== "unsafe" : access === "read" && !p.command.includes(">")) return "allow";
    }
    if (mode === "plan") return "deny";
    return { title: "Codex: shell", rawInput: { command: redact(p.command), cwd: typeof p.cwd === "string" ? redact(p.cwd) : cwd } };
  }
  if (mode === "plan" || method !== patchMethod) return "deny";
  const paths = patches.take(p.itemId);
  if (!paths || p.grantRoot != null) return "deny";
  const sensitive = paths.filter(path => !safePath(path, cwd, "write", states, brain));
  if (!sensitive.length && (relaxed || mode === "accept-edits")) return "allow";
  // Surface protected destinations first, even when a long benign prefix would truncate the card.
  const summary = [...sensitive, ...paths.filter(path => !sensitive.includes(path))].join("\n");
  return { title: `Codex: patch (${paths.length} paths)`, rawInput: { path: redact(summary).slice(0, 1800) } };
}
