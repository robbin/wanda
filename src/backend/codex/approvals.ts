import { isAbsolute } from "node:path";
import { cronInput } from "../../cron-tool-input.js";
import { isCronTool, confirmInDefault, BRAIN_TOOLS, brainToolEnabled, isBrainTool } from "../../policy/brain-tools.js";
import { protectedStatePaths } from "../../policy/state-paths.js";
import { redact } from "../../logger.js";
import type { BrainMcpOptions } from "../brain-mcp.js";
import { capabilityDenial, type CapabilityPolicy } from "../../policy/capability-policy.js";
import { reviewableTrashPath, SANDBOXED_FS_MCP_SERVER_NAME } from "../../policy/sandboxed-fs-tools.js";
import { DELETE_TOOL_RISK, targetsSchedule, mcpCapabilityTool, type ApprovalRiskReason, type ApprovalMode as Mode } from "../../policy/permission-policy.js";
import { scheduleTarget, assessPath, assessSensitiveShell } from "../approval-safety.js";
import { isPlainObject as object } from "../../core/values.js";
import { validId, type Fields } from "./transport.js";

export const commandMethod = "item/commandExecution/requestApproval";
export const patchMethod = "item/fileChange/requestApproval";
export const mcpMethod = "mcpServer/elicitation/request";
export function validMcpServer(name: unknown): name is string {
  return validId(name) && (name === "wanda-brain" || name.toLowerCase() !== "wanda-brain");
}
export function policy(mode: Mode, protectSchedule = false) {
  return { approvalPolicy: mode === "auto" && !protectSchedule ? "never" : "untrusted", approvalsReviewer: "user" };
}
export function sandboxPolicy(mode: Mode) {
  return mode === "plan" ? { type: "readOnly", networkAccess: false } : { type: "dangerFullAccess" };
}
export function decision(method: string, allow: boolean) {
  return method === mcpMethod ? { action: allow ? "accept" : "decline", content: allow ? {} : null, _meta: null }
    : { decision: allow ? "accept" : "decline" };
}
type Verdict = "allow" | "deny" | { name?: string; title: string; risk: ApprovalRiskReason; commandLineCount?: number; rawInput: Fields };
const pathSchema = (path: unknown): path is string => typeof path === "string" && !!path.trim() && path.length <= 4096 &&
  path === path.trim() && !/[\p{Cc}\p{Cf}]/u.test(path) && path.isWellFormed();

type Patch = { kind: "ok"; paths: string[]; hasDelete: boolean };
function parsePatch(item: Fields): Patch | undefined {
  if (item.type !== "fileChange" || !Array.isArray(item.changes) || !item.changes.length || item.changes.length > 128) return;
  const paths: string[] = [];
  let hasDelete = false;
  for (const change of item.changes) {
    if (!object(change) || !pathSchema(change.path) || !object(change.kind) || typeof change.diff !== "string") return;
    paths.push(change.path);
    const kind = change.kind;
    if (kind.type !== "add" && kind.type !== "delete" && kind.type !== "update") return;
    hasDelete ||= kind.type === "delete";
    if ("move_path" in kind && "movePath" in kind) return;
    const move = kind.move_path ?? kind.movePath;
    if (move != null) {
      if (kind.type !== "update" || !pathSchema(move)) return;
      paths.push(move);
    }
  }
  return { kind: "ok", paths, hasDelete };
}

/** Per-turn FIFO. Keep tombstones for completed, duplicate and consumed ids, never diffs. */
export class PatchIndex {
  private readonly items = new Map<string, { bytes: number; patch?: Patch }>();
  private bytes = 0;
  private evicted = false;

  observe(item: Fields, completed: boolean): void {
    const id = item.id;
    if (!validId(id)) return;
    if (this.items.has(id)) { this.invalidate(id); return; }
    const patch = completed ? undefined : parsePatch(item);
    const bytes = Buffer.byteLength(id) + (patch?.paths.reduce((n, path) => n + Buffer.byteLength(path), 0) ?? 0);
    this.items.set(id, { bytes, patch });
    this.bytes += bytes;
    while (this.items.size > 2048 || this.bytes > 256 * 1024) {
      const oldest = this.items.keys().next().value!;
      this.bytes -= this.items.get(oldest)!.bytes;
      this.items.delete(oldest);
      this.evicted = true;
    }
  }
  private invalidate(id: string) {
    const bytes = Buffer.byteLength(id);
    this.bytes -= this.items.get(id)!.bytes - bytes;
    this.items.set(id, { bytes });
  }
  take(id: string): Patch | { kind: "invalid" } | { kind: "evicted" } {
    const item = this.items.get(id);
    if (!item && this.evicted) {
      this.observe({ id }, true);
      return { kind: "evicted" };
    }
    if (!item?.patch) return { kind: "invalid" };
    this.invalidate(id);
    return item.patch;
  }
}

// An unknown command is ordinary shell work, never evidence of a pure read.
function commandAccess(actions: unknown, cwd: string, states: string[]): "read" | "ordinary" | ApprovalRiskReason {
  const unknown: ApprovalRiskReason = { category: "unverified_target", subreason: "unverified_action" };
  if (actions == null) return "ordinary";
  if (!Array.isArray(actions)) return unknown;
  let pure = actions.length > 0;
  for (const action of actions) {
    if (!object(action)) return unknown;
    if (action.type === "unknown") { pure = false; continue; }
    if (action.type !== "read" && action.type !== "listFiles" && action.type !== "search") return unknown;
    // Codex reports null for list/search in the current directory, never for a file read.
    if (action.path === null && action.type !== "read") continue;
    if (!pathSchema(action.path)) return unknown;
    const risk = assessPath(action.path, cwd, "read", states);
    if (risk) return risk;
  }
  return pure ? "read" : "ordinary";
}

// With failClosed: false we can still narrow delivered callbacks, never unreported execution.
export function classify(method: string, p: Fields, patches: PatchIndex, cwd: string, mode: Mode, brain?: BrainMcpOptions,
  constraints?: CapabilityPolicy, unattended = false): Verdict {
  if (p.grantRoot != null || p.additionalPermissions != null || p.networkApprovalContext != null ||
      p.availableDecisions != null && (!Array.isArray(p.availableDecisions) || !p.availableDecisions.includes("accept"))) return "deny";
  if (method === mcpMethod) {
    const meta = p._meta;
    if (p.mode !== "form" && p.mode !== "openai/form" && p.mode !== "openaiForm" || !object(meta) || meta.codex_approval_kind !== "mcp_tool_call" || !validMcpServer(p.serverName) ||
        !validId(meta.tool_name) || meta.tool_params !== undefined && !object(meta.tool_params)) return "deny";
    const tool = meta.tool_name, name = p.serverName;
    if (constraints) {
      const identity = mcpCapabilityTool(name, tool);
      if (!identity || capabilityDenial(constraints, identity)) return "deny";
    }
    if (name === "wanda-brain" && isCronTool(tool)) {
      if (!brain || !brainToolEnabled(tool, brain)) return "deny";
      if (confirmInDefault(tool)) {
        if (mode === "plan" || unattended) return "deny";
        const rawInput = cronInput(tool, meta.tool_params);
        if (!rawInput) return "deny";
        return mode === "auto" ? "allow" : { name: `mcp__wanda-brain__${tool}`, title: `MCP: wanda-brain.${tool}`,
          risk: { category: "tool_approval" }, rawInput };
      }
      return cronInput(tool, meta.tool_params ?? {}) ? "allow" : "deny";
    }
    if (name.toLowerCase() === SANDBOXED_FS_MCP_SERVER_NAME && tool.toLowerCase() === "fs_trash") {
      if (name !== SANDBOXED_FS_MCP_SERVER_NAME || tool !== "fs_trash" || mode === "plan" || unattended) return "deny";
      const path = meta.tool_params?.path;
      if (!reviewableTrashPath(path) || redact(path) !== path) return "deny";
      return mode === "auto" ? "allow" : { name: `mcp__${name}__${tool}`, title: `MCP: ${name}.${tool}`,
        risk: DELETE_TOOL_RISK, rawInput: { path } };
    }
    if (unattended && name === SANDBOXED_FS_MCP_SERVER_NAME && (tool === "fs_edit" || tool === "fs_write") &&
        (!object(meta.tool_params) || !pathSchema(meta.tool_params.path) || scheduleTarget(meta.tool_params.path, cwd))) return "deny";
    if (mode === "auto" || name !== "wanda-brain" && mode === "default") return "allow";
    if (name === "wanda-brain" && brain && isBrainTool(tool) && brainToolEnabled(tool, brain) &&
        (BRAIN_TOOLS[tool].readOnly || mode === "default")) return "allow";
    if (mode === "plan") return "deny";
    return { title: redact(`MCP: ${name}.${tool}`).slice(0, 160), risk: { category: "tool_approval", subreason: "unknown_tool" }, rawInput: {} };
  }
  if (!validId(p.itemId)) return "deny";
  const states = brain ? protectedStatePaths(brain.stateFile) : [];
  if (method === commandMethod) {
    if (typeof p.command !== "string" || !p.command.trim() || p.command.length > 32768 || p.command.includes("\0") ||
        p.kind != null && p.kind !== "command") return "deny";
    if (p.cwd != null && (!pathSchema(p.cwd) || !isAbsolute(p.cwd))) return "deny";
    if (capabilityDenial(constraints, { name: "commandExecution", shell: true })) return "deny";
    if (unattended && targetsSchedule(p.command)) return "deny";
    if (mode === "auto") return "allow";
    const directory = p.cwd ?? cwd;
    let risk = assessPath(directory, cwd, "cwd", states, brain);
    if (!risk) {
      const shell = assessSensitiveShell(p.command, { cwd: directory, states });
      if (shell.sensitive) risk = shell.risk;
      else {
        const access = commandAccess(p.commandActions, directory, states);
        if (typeof access === "string") return mode === "default" || access === "read" && !p.command.includes(">") ? "allow" : "deny";
        risk = access;
      }
    }
    if (mode === "plan") return "deny";
    return { title: "Codex: shell", risk, commandLineCount: p.command.split("\n").length,
      rawInput: { command: redact(p.command), cwd: redact(directory) } };
  }
  if (method !== patchMethod || capabilityDenial(constraints, { name: "fileChange", nativeFile: true }) || mode === "plan") return "deny";
  if (mode === "auto" && !unattended) return "allow";
  const taken = patches.take(p.itemId);
  if (unattended && (taken.kind !== "ok" || taken.paths.some(path => scheduleTarget(path, cwd)))) return "deny";
  if (mode === "auto") return "allow";
  if (taken.kind === "invalid") return "deny";
  if (taken.kind === "evicted") return { title: "Codex: patch (targets unverified)",
    risk: { category: "unverified_target", subreason: "evicted_patch" }, rawInput: {} };
  const { paths, hasDelete } = taken;
  const sensitive = new Set<string>();
  let risk: ApprovalRiskReason | undefined = hasDelete ? DELETE_TOOL_RISK : undefined;
  for (const path of paths) {
    const hit = assessPath(path, cwd, "write", states, brain);
    if (hit) { sensitive.add(path); risk ??= hit; }
  }
  if (!risk) return "allow";
  const summary = [...sensitive, ...paths.filter(path => !sensitive.has(path))].join("\n");
  return { title: `Codex: patch (${hasDelete ? "delete, " : ""}${paths.length} paths)`, risk, rawInput: { path: redact(summary).slice(0, 1800) } };
}
