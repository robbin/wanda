import { isDeepStrictEqual } from "node:util";
import { reviewableTrashPath, SANDBOXED_FS_MCP_SERVER_NAME } from "../../policy/sandboxed-fs-tools.js";
import type { PermissionRequest } from "../../backend/types.js";
import { containsHighRiskSecret } from "../../core/text-redaction.js";
import { isPlainObject as isRecord } from "../../core/values.js";
import { redact } from "../../logger.js";
import { cronInput } from "../../cron-tool-input.js";
import { cronStore, safeCronDefinition, type CronHostOptions, type CronUpsertInput } from "../cron/tools.js";
import { isFullCronMode } from "../cron/definition.js";
import type { PendingApproval } from "./types.js";

const budget = 1400;
const commands = new Set(["command", "commandline", "cmd"]);
const fields = new Set([...commands, "path", "file_path", "filepath", "cwd", "url", "query", "targetfile",
  "target_file", "absolutepath", "destination", "dest", "source", "src", "from", "to"]);

function clean(value: string): string {
  return redact(value).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, c => c === "\n" ? c : " ");
}
export function approvalLabel(value: string, max = 160): string {
  return clean(value).replace(/\s+/g, " ").trim().slice(0, max).toWellFormed();
}

type Display = Pick<PendingApproval, "text" | "omittedBefore" | "omittedAfter" | "truncated">;

// Limit whole lines around a verified command line. For other summaries, show a prefix;
// neither a redaction nor a flattened Pi summary can attest to missing source lines.
function summaryWindow(title: string, body: string, focus?: number): Display {
  const prefix = title + "\n";
  if (body.length <= budget) return { text: prefix + body, truncated: body.endsWith("…") };
  const lines = body.split("\n");
  const center = focus ?? 0;
  let start = center, end = start + 1;
  let size = lines[start]!.length;
  while (start > 0 || end < lines.length) {
    const before = start && size + lines[start - 1]!.length + 1 <= budget;
    const after = end < lines.length && size + lines[end]!.length + 1 <= budget;
    if (before && (!after || center - start < end - center)) size += lines[--start]!.length + 1;
    else if (after) size += lines[end++]!.length + 1;
    else break;
  }
  const visible = lines.slice(start, end).join("\n");
  return { text: prefix + visible.slice(0, budget).toWellFormed(), truncated: focus === undefined || size > budget,
    ...(focus === undefined ? {} : { omittedBefore: start, omittedAfter: lines.length - end }) };
}

// Review the effective job, not the caller's description or just the changed fields.
// Keep each field on one line and reserve space for risks even for very long prompts.
export function cronApprovalDisplay(name: "cron_upsert" | "cron_delete", args: unknown, host: CronHostOptions): Display | undefined {
  const input = cronInput(name, args);
  if (!input) return;
  const { id, expectedVersion, ...patch } = input as CronUpsertInput;
  try {
    const store = cronStore(host);
    const { job, created } = store.preview(id, expectedVersion, name === "cron_delete" ? undefined : patch);
    if (!job) return;
    const j = safeCronDefinition(job), p = j.preflight;
    let truncated = p?.args?.includes("…") ?? false;
    const field = (value: string, limit: number) => {
      const text = approvalLabel(value, limit + 1);
      if (text.length <= limit && !text.endsWith("…")) return text;
      truncated = true;
      return text.slice(0, limit - 1).toWellFormed() + "…";
    };
    const action = name === "cron_delete" ? "Delete" : created ? "Create" : "Update";
    const lines = [
      `${name} · ${action} ${id} · ${field(j.name, 80)}`,
      `enabled: ${j.enabled}${host.cronEnabled === false ? " (scheduler paused)" : ""} · mode: ${isFullCronMode(j.mode) ? "full — unattended actions" : "plan"}`,
      `trigger: ${field(j.cron ?? j.at ?? "every " + j.everyMinutes + " min", 128)} · timezone: ${j.timezone ?? "local"}`,
      `chatId: ${j.chatId} · threadId: ${j.threadId ?? "none"} · timeout: ${j.timeoutSeconds}s · heartbeat: ${j.heartbeat}`,
      `cwd: ${field(j.cwd, 160)}`,
      ...(p ? [`preflight: local execution · noAgent: ${p.noAgent} · timeout: ${p.timeoutSeconds}s`,
        `command: ${field(p.command, 160)} · args: ${field(JSON.stringify(p.args ?? []), 200)}`] : ["preflight: none"]),
      `prompt: ${field(j.prompt, 320) || "(none)"}`,
    ];
    return { text: lines.join("\n"), truncated };
  } catch { return; } // Changed, inaccessible or invalid definitions cannot be confirmed.
}

type ToolCall = PermissionRequest["toolCall"];
const directTrash = (name: unknown) => typeof name === "string" && /^mcp__wanda[-_]fs__fs_trash$/.test(name);
export function isTrashApproval(call: ToolCall) {
  return directTrash(call.name) || [call.rawInput, call.args].some(input => isRecord(input) &&
    typeof input.ServerName === "string" && input.ServerName.trim().toLowerCase() === SANDBOXED_FS_MCP_SERVER_NAME &&
    typeof input.ToolName === "string" && input.ToolName.trim().toLowerCase() === "fs_trash");
}

// ACP wraps MCP arguments. Never let a title, prepared summary or sibling
// path override the actual deletion target, even in an ambiguous request.
function trashDisplay({ name, rawInput, args }: ToolCall): Display | undefined {
  if (!isRecord(rawInput)) return;
  let path: unknown;
  if (directTrash(name)) {
    if (args !== undefined || Object.keys(rawInput).some(k => k !== "path" && k !== "expectedVersion")) return;
    path = rawInput.path;
  } else {
    if (name !== "call_mcp_tool" || rawInput.ServerName !== SANDBOXED_FS_MCP_SERVER_NAME || rawInput.ToolName !== "fs_trash" ||
        !isRecord(rawInput.Arguments) || args !== undefined && !isDeepStrictEqual(args, rawInput)) return;
    path = rawInput.Arguments.path;
  }
  if (!reviewableTrashPath(path) || containsHighRiskSecret(path) || redact(path) !== path) return;
  // The shared path check excludes localized markers. Check the complete
  // rendered line too, in case a registered secret spans the label boundary.
  const line = "path: " + path;
  if (redact(line) !== line) return;
  return { text: "wanda-fs.fs_trash\n" + line, truncated: false };
}

export function approvalDisplay({ toolCall, summary: prepared, commandLineCount }: PermissionRequest,
  line?: number): Display | undefined {
  if (isTrashApproval(toolCall)) return trashDisplay(toolCall);
  const input = toolCall.rawInput;
  const title = approvalLabel(toolCall.title || (typeof toolCall.name === "string" ? toolCall.name : "") || toolCall.kind || "");
  if (prepared !== undefined) return summaryWindow(title, clean(prepared));
  const entries = isRecord(input) ? Object.entries(input).filter((entry): entry is [string, string] =>
    fields.has(entry[0].toLowerCase()) && typeof entry[1] === "string") : [];
  const display = entries.map(([key, value]) => key + ": " + clean(value));
  let summary = display.join("\n");
  if (line && summary.length > budget) {
    const shell = entries.filter(([key]) => commands.has(key.toLowerCase()));
    if (shell.length === 1) {
      const command = shell[0]!, text = display[entries.indexOf(command)]!;
      const count = commandLineCount ?? command[1].split("\n").length;
      if (line <= count && count === text.split("\n").length) {
        const result = summaryWindow(title, text, line - 1);
        if (entries.length > 1) result.truncated = true;
        return result;
      }
    }
  }
  if (!summary && isRecord(input) && input.ServerName === "wanda-brain" && input.ToolName === "knowledge_capture" && isRecord(input.Arguments)) {
    const capArgs = input.Arguments;
    const lines: string[] = [];
    lines.push("mode: " + (capArgs.mode === "append" ? "append" : "note"));
    if (typeof capArgs.title === "string" && capArgs.title.trim()) {
      const cleanTitle = approvalLabel(capArgs.title, 80);
      lines.push("title: " + (containsHighRiskSecret(capArgs.title) ? "[REDACTED]" : cleanTitle));
    }
    if (typeof capArgs.content === "string") {
      lines.push(`contentLength: ${Buffer.byteLength(capArgs.content)} bytes`);
    }
    if (Array.isArray(capArgs.tags) && capArgs.tags.length) {
      lines.push(`tags: ${capArgs.tags.length}`);
    }
    summary = lines.join("\n");
  }
  const result = summaryWindow(title, summary);
  if (display.some(field => field.endsWith("…"))) result.truncated = true;
  return result;
}
