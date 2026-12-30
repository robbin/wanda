import { z } from "zod";
import { classifyMemoryBudget, MAX_MEMORY_BYTES, MAX_MEMORY_FILE_BYTES, TOPIC_SOFT_HINT_BYTES, type MemoryBudgetState } from "../core/memory-budget.js";
import { isPlainObject } from "../core/values.js";
import { confirmInDefault, type BrainWriteTool } from "../policy/brain-tools.js";
export type { BrainWriteTool };
export type BrainWriteTargetKind = "core" | "topic" | "knowledge" | "cron" | "unknown";
export type BrainWriteOutcome = "ok" | "error" | "uncertain" | "cancelled";
const errorCodes = ["budget", "conflict", "no_match", "multiple_matches", "unsafe_content", "sensitive_content",
  "file_changed", "not_found", "lock_busy", "invalid_input", "invalid_text", "lock_timeout", "uncertain", "circuit_open", "unavailable", "unknown"] as const;
export type BrainWriteErrorCode = typeof errorCodes[number];
export interface BrainWriteReceipt {
  seq: number;
  tool: BrainWriteTool;
  targetKind: BrainWriteTargetKind;
  outcome: BrainWriteOutcome;
  errorCode?: BrainWriteErrorCode;
  stopRetry?: true;
  budgetState?: MemoryBudgetState;
}
export type BrainWriteReceiptDraft = Omit<BrainWriteReceipt, "seq">;

// Private correlation data, never spread into an update or a receipt.
export interface BrainWriteCall {
  tool: BrainWriteTool;
  targetKind: BrainWriteTargetKind;
  topic?: string;
  jobId?: string;
  mode?: "note" | "append";
}

export function brainWriteCall(name: unknown, args: unknown): BrainWriteCall | undefined {
  const cron = typeof name === "string" && /^(?:wanda-brain\.|mcp__wanda[-_]brain__)(\w+)$/.exec(name)?.[1];
  if (confirmInDefault(cron)) return { tool: cron, targetKind: "cron",
    jobId: isPlainObject(args) && typeof args.id === "string" ? args.id : undefined };
  if (name === "wanda-brain.memory_write" || name === "mcp__wanda_brain__memory_write" || name === "mcp__wanda-brain__memory_write") {
    const tool = "memory_write";
    if (isPlainObject(args)) {
      if (args.topic === undefined) return { tool, targetKind: "core" };
      if (typeof args.topic === "string" && /^[a-z0-9][a-z0-9_-]{0,47}$/.test(args.topic))
        return { tool, targetKind: "topic", topic: args.topic };
    }
    return { tool, targetKind: "unknown" };
  }
  if (name === "wanda-brain.knowledge_capture" || name === "mcp__wanda_brain__knowledge_capture" || name === "mcp__wanda-brain__knowledge_capture") {
    const mode = isPlainObject(args) ? args.mode : null;
    return { tool: "knowledge_capture", targetKind: "knowledge",
      mode: mode === undefined || mode === "note" ? "note" : mode === "append" ? "append" : undefined };
  }
}

// Verify distinct wire shapes, not just a shared "ok" marker (e.g. memory_read).
const memorySuccess = z.strictObject({
  kind: z.literal("ok"), exists: z.literal(true), version: z.string().regex(/^[a-f0-9]{64}$/),
  bytes: z.int().min(0).max(MAX_MEMORY_FILE_BYTES), limit: z.literal(MAX_MEMORY_BYTES), percent: z.int(),
  topic: z.string().optional(), backupId: z.string().optional(), hint: z.enum(["topic_growing_large"]).optional(),
});
const cronSuccess = z.strictObject({ kind: z.literal("ok"), tool: z.string(), id: z.string().min(1).max(48) });
const captureSuccess = z.strictObject({
  kind: z.literal("ok"), mode: z.enum(["note", "append"]), path: z.string().min(1), created: z.boolean(),
  inbox: z.string(), inboxSource: z.enum(["configured", "detected", "created_default"]), bytes: z.int().nonnegative(),
});

/** Parse exactly one complete business result, after the adapter verifies its envelope. */
export function parseBrainWriteReceipt(call: BrainWriteCall, text: unknown, isError: unknown): BrainWriteReceiptDraft {
  const { tool, targetKind } = call;
  const uncertain: BrainWriteReceiptDraft = { tool, targetKind, outcome: "uncertain" };
  if (typeof isError !== "boolean" || typeof text !== "string" || Buffer.byteLength(text) > 64 * 1024) return uncertain;
  let result: unknown;
  try { result = JSON.parse(text); } catch { return uncertain; }
  if (!isPlainObject(result)) return uncertain;
  const target = tool !== "memory_write" || targetKind === "unknown" ? undefined : call.topic ? "memory/" + call.topic + ".md" : "MEMORY.md";
  if (result.target !== undefined && result.target !== target ||
      result.topic !== undefined && result.topic !== call.topic ||
      result.mode !== undefined && result.mode !== call.mode) return uncertain;
  if (tool === "memory_write" && result.hint !== undefined && result.kind !== "ok") return uncertain;
  if (result.kind === "error" && typeof result.error === "string") {
    const errorCode = errorCodes.find(code => code === result.error) ?? "unknown";
    return { tool, targetKind, outcome: isError && errorCode !== "uncertain" ? "error" : "uncertain", errorCode,
      ...(result.stopRetry === true ? { stopRetry: true } : {}) };
  }
  if (isError || result.kind !== "ok" || targetKind === "unknown") return uncertain;
  if (tool === "memory_write") {
    const saved = memorySuccess.safeParse(result).data;
    if (!saved || saved.topic !== call.topic || saved.percent !== Math.round(saved.bytes / saved.limit * 100)) return uncertain;
    if (saved.hint && (targetKind !== "topic" || !saved.topic || saved.bytes <= TOPIC_SOFT_HINT_BYTES)) return uncertain;
    return { tool, targetKind, outcome: "ok", budgetState: classifyMemoryBudget(saved.bytes) };
  }
  if (confirmInDefault(tool)) {
    if (result.tool !== tool || result.id !== call.jobId || !cronSuccess.safeParse(result).success) return uncertain;
    return { tool, targetKind, outcome: "ok" };
  }
  if (!call.mode || result.mode !== call.mode || !captureSuccess.safeParse(result).success) return uncertain;
  return { tool, targetKind, outcome: "ok" };
}
