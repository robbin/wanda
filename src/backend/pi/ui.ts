import type { ElicitationRequest, ElicitationResult, PermissionRequest } from "../types.js";
import { redact } from "../../logger.js";
import { APPROVAL_PREFIX } from "./extension.js";
import type { PiFrame } from "./jsonl.js";

export type PiDialog =
  | { kind: "permission"; request: PermissionRequest; choices: string[] }
  | { kind: "elicitation"; request: ElicitationRequest; method: "select" | "confirm" | "input" | "editor"; choices?: string[] };
const object = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const clean = (value: string, max = 1000) => redact(value).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").slice(0, max);
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.length > 0 && value.length <= 96 &&
  value.every(v => typeof v === "string" && v.length <= 1000) && new Set(value).size === value.length;

/** Untrusted extension messages are bounded and converted to the bridge's small form dialect. */
export function decodePiDialog(frame: PiFrame, sessionId: string): PiDialog | undefined {
  if (typeof frame.id !== "string" || !frame.id || frame.id.length > 200 ||
    typeof frame.title !== "string" || frame.title.length > 4096) return;
  if (frame.title.startsWith(APPROVAL_PREFIX)) {
    if (frame.method !== "select" || !strings(frame.options) ||
      !frame.options.includes("allow_once") || !frame.options.includes("deny") ||
      frame.options.some(v => !["allow_once", "allow_session", "deny"].includes(v))) return;
    let data: Record<string, unknown> | undefined;
    try { data = object(JSON.parse(frame.title.slice(APPROVAL_PREFIX.length))); } catch { return; }
    if (!data || Object.keys(data).some(k => !["toolName", "summary"].includes(k)) ||
      typeof data.toolName !== "string" || !/^[A-Za-z0-9_.:-]{1,200}$/.test(data.toolName)) return;
    const summary = object(data.summary);
    const allowedSummaryKeys = data.toolName === "mcp__wanda_brain__knowledge_capture"
      ? ["command", "path", "file_path", "cwd", "url", "mode", "title", "contentLength"]
      : ["command", "path", "file_path", "cwd", "url"];
    if (!summary || Object.entries(summary).some(([k, v]) => !allowedSummaryKeys.includes(k) || typeof v !== "string" || v.length > 500)) return;
    const rawInput = Object.fromEntries(Object.entries(summary).map(([k, v]) => [k, clean(v as string, 300)]));
    const kind = ["bash", "powershell"].includes(data.toolName) ? "execute" : ["write", "edit"].includes(data.toolName) ? "edit" : "other";
    return { kind: "permission", choices: frame.options, request: { rpcId: frame.id, sessionId,
      toolCall: { name: data.toolName, title: data.toolName, kind, rawInput }, options: frame.options.map(optionId => ({ optionId,
        name: optionId === "allow_once" ? "Allow once" : optionId === "allow_session" ? "Allow this tool for session" : "Deny",
        kind: optionId === "allow_once" ? "allow_once" : optionId === "allow_session" ? "allow_always" : "reject_once" })) } };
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
