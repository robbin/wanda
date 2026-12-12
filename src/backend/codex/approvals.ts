import { lstatSync } from "node:fs";
import { resolve } from "node:path";
import type { Config } from "../../config.js";
import { canonicalPath, within } from "../../path-utils.js";
import { isProtectedStatePath, protectedStatePaths } from "../../bridge/file-safety.js";
import { redact } from "../../logger.js";
import type { BrainMcpOptions } from "../brain-mcp.js";
import { isSensitiveCommand, isSensitiveWritePath, type PermissionPolicy } from "../permission-policy.js";
import { object, validId, type Fields } from "./transport.js";

export type Mode = NonNullable<Config["codexApprovalMode"]>;
export const modes: Mode[] = ["default", "accept-edits", "auto", "plan"];
export const commandMethod = "item/commandExecution/requestApproval";
export const patchMethod = "item/fileChange/requestApproval";
export const mcpMethod = "mcpServer/elicitation/request";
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

function protectedTarget(path: string, cwd: string, states: string[]): boolean {
  try {
    const absolute = resolve(cwd, path);
    // Don't normalize away a symlink/.. pair, or auto-approve a dangling link/hardlink.
    if (path.split(/[\\/]/).includes("..") || canonicalPath(absolute) !== absolute || !within(absolute, cwd)) return true;
    try { const stat = lstatSync(absolute); if (stat.isSymbolicLink() || stat.nlink > 1) return true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") return true; }
    return isSensitiveWritePath(path) || isSensitiveWritePath(absolute) || isProtectedStatePath(absolute, states);
  } catch { return true; }
}

export function classify(method: string, p: Fields, patches: PatchIndex, cwd: string, mode: Mode,
  permission: PermissionPolicy, brain?: BrainMcpOptions): Verdict {
  const relaxed = mode === "default" && permission === "relaxed";
  if (method === mcpMethod) {
    const meta = p._meta;
    if (p.mode !== "form" && p.mode !== "openai/form" && p.mode !== "openaiForm" || !object(meta) || meta.codex_approval_kind !== "mcp_tool_call" || !validId(p.serverName) ||
        !validId(meta.tool_name) || !object(meta.tool_params)) return "deny";
    const tool = meta.tool_name, name = p.serverName;
    if (name === "wanda-brain" && brain && brain.mcpEnabled !== false) {
      if (brainReads.has(tool) && !(tool === "session_search" && brain.historyArchiveEnabled === false) &&
          (!tool.startsWith("knowledge_") || brain.knowledgeRoot)) return "allow";
      if (relaxed && (tool === "memory_write" || tool === "knowledge_capture" && brain.knowledgeRoot)) return "allow";
    }
    if (mode === "plan") return "deny";
    return { title: redact(`MCP: ${name}.${tool}`).slice(0, 160), rawInput: {} };
  }
  if (mode === "plan" || !validId(p.itemId)) return "deny";
  if (method === commandMethod) {
    if (typeof p.command !== "string" || !p.command.trim() || p.command.length > 32768 || p.command.includes("\0") ||
        p.kind != null && p.kind !== "command" || p.additionalPermissions != null || p.networkApprovalContext != null ||
        p.availableDecisions != null && (!Array.isArray(p.availableDecisions) || !p.availableDecisions.includes("accept"))) return "deny";
    if (relaxed && !isSensitiveCommand(p.command) && (p.cwd == null || p.cwd === cwd)) return "allow";
    return { title: "Codex: shell", rawInput: { command: redact(p.command), cwd: typeof p.cwd === "string" ? redact(p.cwd) : cwd } };
  }
  if (method !== patchMethod) return "deny";
  const paths = patches.take(p.itemId);
  if (!paths || p.grantRoot != null) return "deny";
  const states = brain ? protectedStatePaths(brain.stateFile) : [];
  const sensitive = paths.filter(path => protectedTarget(path, cwd, states));
  if (!sensitive.length && (relaxed || mode === "accept-edits")) return "allow";
  // Surface protected destinations first, even when a long benign prefix would truncate the card.
  const summary = [...sensitive, ...paths.filter(path => !sensitive.includes(path))].join("\n");
  return { title: `Codex: patch (${paths.length} paths)`, rawInput: { path: redact(summary).slice(0, 1800) } };
}
