import type { ElicitationRequest, ElicitationResult, PermissionRequest } from "../types.js";
import { containsHighRiskSecret } from "../../core/text-redaction.js";
import { redact } from "../../logger.js";
import { cronInput } from "../../cron-tool-input.js";
import { confirmInDefault } from "../../policy/brain-tools.js";
import { reviewableTrashPath } from "../../policy/sandboxed-fs-tools.js";
import { piCronTool, APPROVAL_PREFIX, PI_TOOL_NAME, SUMMARY_FIELDS } from "./extension.js";
import { APPROVAL_RISK_CATEGORIES, APPROVAL_RISK_SUBREASONS, isApprovalOperation, type ApprovalRiskReason } from "../../policy/permission-policy.js";
import type { TypedFrame } from "../jsonl.js";

export type PiDialog =
  | { kind: "permission"; request: PermissionRequest; choices: string[] }
  | { kind: "elicitation"; request: ElicitationRequest; method: "select" | "confirm" | "input" | "editor"; choices?: string[] };
const object = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const clean = (value: string, max = 1000) => redact(value).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").slice(0, max);
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.length > 0 && value.length <= 96 &&
  value.every(v => typeof v === "string" && v.length <= 1000) && new Set(value).size === value.length;

function validRisk(value: unknown): value is ApprovalRiskReason {
  const risk = object(value);
  return !!risk && Object.keys(risk).every(k => ["category", "subreason", "line", "operation"].includes(k)) &&
    APPROVAL_RISK_CATEGORIES.some(c => c === risk.category) &&
    (risk.subreason === undefined || APPROVAL_RISK_SUBREASONS.some(s => s === risk.subreason)) &&
    (risk.line === undefined || typeof risk.line === "number" && Number.isInteger(risk.line) && risk.line >= 1 && risk.line <= 100000) &&
    (risk.operation === undefined || typeof risk.operation === "string" && /^[a-z0-9._-]{1,32}$/i.test(risk.operation));
}

/** Untrusted extension messages are bounded and converted to the bridge's small form dialect. */
export function decodePiDialog(frame: TypedFrame, sessionId: string): PiDialog | undefined {
  if (typeof frame.id !== "string" || !frame.id || frame.id.length > 200 ||
    typeof frame.title !== "string" || frame.title.length > 4096) return;
  if (frame.title.startsWith(APPROVAL_PREFIX)) {
    if (frame.method !== "select" || !strings(frame.options) ||
      frame.options.length !== 2 || frame.options[0] !== "allow_once" || frame.options[1] !== "deny") return;
    let data: Record<string, unknown> | undefined;
    try { data = object(JSON.parse(frame.title.slice(APPROVAL_PREFIX.length))); } catch { return; }
    if (!data || Object.keys(data).some(k => !["toolName", "summary", "risk"].includes(k)) ||
      data.risk !== undefined && !validRisk(data.risk) ||
      typeof data.toolName !== "string" || !PI_TOOL_NAME.test(data.toolName)) return;
    // A valid identifier is not necessarily a known operation. Never forward
    // arbitrary extension strings as structured audit metadata.
    const risk = data.risk;
    if (risk?.operation && !isApprovalOperation(risk.operation)) delete risk.operation;
    const summary = object(data.summary);
    const capture = data.toolName === "mcp__wanda_brain__knowledge_capture";
    const allowedSummaryKeys: readonly string[] = capture
      ? [...SUMMARY_FIELDS, "mode", "title", "contentLength"]
      : SUMMARY_FIELDS;
    const cron = piCronTool(data.toolName);
    let rawInput: Record<string, unknown> | undefined;
    if (confirmInDefault(cron)) {
      rawInput = cronInput(cron, summary);
      if (!rawInput) return;
    } else {
      if (!summary || Object.entries(summary).some(([k, v]) => !allowedSummaryKeys.includes(k) || typeof v !== "string" || v.length > (k === "command" ? 1000 : 500))) return;
      if (data.toolName === "mcp__wanda_fs__fs_trash" && (Object.keys(summary).length !== 1 ||
          !reviewableTrashPath(summary.path) || redact(summary.path) !== summary.path)) return;
      rawInput = Object.fromEntries(Object.entries(summary).map(([k, v]) => [k,
        k === "title" && containsHighRiskSecret(String(v)) ? "[REDACTED]" : clean(String(v), k === "title" ? 80 : k === "command" ? 1000 : 500)]));
    }
    const kind = ["bash", "powershell"].includes(data.toolName) ? "execute" : ["write", "edit"].includes(data.toolName) ? "edit" : "other";
    return { kind: "permission", choices: frame.options, request: { rpcId: frame.id, sessionId, risk,
      ...(capture ? { summary: Object.entries(rawInput).map(([key, value]) => key + ": " + value).join("\n") } : {}),
      toolCall: { name: data.toolName, title: data.toolName, kind, rawInput }, options: frame.options.map(optionId => ({ optionId,
        name: optionId === "allow_once" ? "Allow once" : "Deny",
        kind: optionId === "allow_once" ? "allow_once" : "reject_once" })) } };
  }
  const method = frame.method;
  if (!["select", "confirm", "input", "editor"].includes(String(method))) return;
  if ((frame.message !== undefined && (typeof frame.message !== "string" || frame.message.length > 10000)) ||
    (frame.placeholder !== undefined && (typeof frame.placeholder !== "string" || frame.placeholder.length > 10000)) ||
    (frame.prefill !== undefined && (typeof frame.prefill !== "string" || frame.prefill.length > 10000))) return;
  let choices: string[] | undefined;
  let field: Record<string, unknown> = { type: "string", maxLength: 10000 };
  if (method === "select") {
    if (!strings(frame.options)) return;
    choices = frame.options;
    // Keep exact originals private for the return trip, while Telegram only sees redacted labels.
    field = { type: "string", oneOf: choices.map((value, i) => ({ const: String(i), title: clean(value) })) };
  } else if (method === "confirm") field = { type: "string", oneOf: [{ const: "yes", title: "Yes / 是" }, { const: "no", title: "No / 否" }] };
  else if (typeof frame.prefill === "string") field.default = clean(frame.prefill, 10000);
  const message = [frame.title, frame.message, frame.placeholder, frame.prefill].filter((v): v is string => typeof v === "string" && !!v).map(v => clean(v, 2000)).join("\n");
  return { kind: "elicitation", method: method as "select" | "confirm" | "input" | "editor", choices,
    request: { rpcId: frame.id, sessionId, mode: "form", message,
      requestedSchema: { type: "object", properties: { value: field }, required: ["value"], additionalProperties: false } } };
}

export function encodePiAnswer(dialog: Extract<PiDialog, { kind: "elicitation" }>, result: ElicitationResult): Record<string, unknown> {
  if (result.action !== "accept") return { cancelled: true };
  const value = result.content.value;
  if (typeof value !== "string" || Object.keys(result.content).some(key => key !== "value")) return { cancelled: true };
  if (dialog.method === "confirm") return value === "yes" || value === "no" ? { confirmed: value === "yes" } : { cancelled: true };
  if (dialog.method === "select") {
    const index = dialog.choices?.findIndex((_, i) => String(i) === value) ?? -1;
    return index >= 0 ? { value: dialog.choices![index] } : { cancelled: true };
  }
  return [...value].length <= 10000 ? { value } : { cancelled: true };
}
