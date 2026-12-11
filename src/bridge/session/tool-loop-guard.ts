import { createHash } from "node:crypto";
import { unwrapMcpTool } from "../../backend/types.js";
import type { SessionUpdate } from "../../backend/types.js";
import { redact } from "../../logger.js";

export interface ToolLoopAction { action: "hint" | "abort"; tool: string; count: number }
function canonical(value: unknown): unknown {
  if (typeof value === "string") return value.replace(/\r\n/g, "\n");
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") return Object.fromEntries(
    Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, v]) => [key, canonical(v)]));
  return value;
}
/** Per-turn observer. Only digests are retained, including for short arguments and IDs. */
export class ToolLoopGuard {
  private seen = new Set<string>();
  private signature?: string;
  private count = 0;
  constructor(private hintThreshold = 3, private abortThreshold = 5) {}
  observe(update: SessionUpdate): ToolLoopAction | undefined {
    if (!["tool_call", "tool_call_update"].includes(update.sessionUpdate) || !update.toolCallId) return;
    const mcp = unwrapMcpTool(update);
    const input = mcp ? mcp.arguments : update.rawInput ?? update.args;
    const name = mcp?.qualifiedName ?? (typeof update.name === "string" && update.name ? update.name :
      input !== undefined && typeof update.kind === "string" && typeof update.title === "string" ? `${update.kind}:${update.title}` : undefined);
    // Even a named status-only frame is insufficient evidence of an identical call.
    if (!name || input === undefined) return;
    const digest = (text: string) => createHash("sha256").update(text).digest("hex");
    const id = digest(update.toolCallId);
    if (this.seen.has(id)) return;
    let signature: string;
    // Presentation-only summaries must not let identical calls evade the guard.
    const args = input && typeof input === "object" && !Array.isArray(input)
      ? Object.fromEntries(Object.entries(input).filter(([key]) => key !== "toolSummary")) : input;
    try { signature = digest(name + "\0" + JSON.stringify(canonical(args))); } catch { return; }
    this.seen.add(id);
    if (this.seen.size > 2048) this.seen.delete(this.seen.values().next().value!);
    this.count = signature === this.signature ? this.count + 1 : 1;
    this.signature = signature;
    const action = this.count === this.abortThreshold ? "abort" : this.count === this.hintThreshold ? "hint" : undefined;
    if (action) return { action, count: this.count, tool: redact(name).replace(/[\p{Cc}\p{Cf}]/gu, " ").slice(0, 80) };
  }
}
export function toolLoopHint({ tool, count }: ToolLoopAction): string {
  return `[Runtime Guard] You have invoked the same tool (${tool}) with identical arguments ${count} times in a row. Stop repeating the exact same call—change your approach, inspect why previous attempts did not advance, or explain the blocker to the user.`;
}
