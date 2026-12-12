import { createHash } from "node:crypto";
import { z } from "zod";
import { redact } from "../../logger.js";
import type { AcpConfigOption, PromptContentBlock, SessionUpdate, SessionUsageStats } from "../types.js";
import { modes, nativeMode, type Mode } from "./approvals.js";

export const invalid = () => new Error("claude_invalid_response");
export const identifier = z.string().regex(/^[\w.:/\-]{1,256}$/);
const fields = z.record(z.string(), z.unknown());
const modelName = z.string().min(1).max(256).regex(/^[^\s\p{Cc}\p{Cf}]+$/u);
const model = z.object({ value: modelName, resolvedModel: modelName.optional(), displayName: z.string().min(1).max(512),
  supportsEffort: z.boolean().optional(), supportedEffortLevels: z.array(identifier).max(32).optional() });
const hello = z.object({ models: z.array(model).min(1).max(1024), current_permission_mode: z.string(),
  commands: z.array(z.object({ name: z.string() })), capabilities: z.union([z.array(z.string()), fields]) });
export type Models = Map<string, z.infer<typeof model>>;
export interface Settings { mode: Mode; model: string; effort?: string; models: Models }
export function initialize(value: unknown, mode: Mode): Models {
  const parsed = hello.safeParse(value);
  if (!parsed.success || parsed.data.current_permission_mode !== nativeMode(mode) || !parsed.data.commands.some(c => c.name === "compact")) throw invalid();
  const models = new Map(parsed.data.models.map(m => [m.value, m]));
  if (models.size !== parsed.data.models.length) throw invalid();
  return models;
}
export function configOptions(s: Settings): AcpConfigOption[] {
  const m = s.models.get(s.model), efforts = m?.supportsEffort ? m.supportedEffortLevels ?? [] : [];
  const choices = (values: readonly string[]) => values.map(value => ({ name: value, value }));
  return [
    { id: "model", name: "Model", type: "select", currentValue: s.model,
      options: [...s.models].map(([value, m]) => ({ value, name: redact(m.displayName) })) },
    { id: "thought_level", name: "Effort", type: "select", currentValue: s.effort ?? "", options: choices(efforts) },
    { id: "mode", name: "Mode", type: "select", currentValue: s.mode, options: choices(modes) },
  ];
}
export function userMessage(content: string | PromptContentBlock[]) {
  const blocks = typeof content === "string" ? content : content.map(b => {
    if (b.type === "text") return { type: "text", text: b.text };
    if (b.type !== "image" || !/^image\/(png|jpeg|gif|webp)$/.test(b.mimeType) || !b.data || !z.base64().safeParse(b.data).success) throw invalid();
    return { type: "image", source: { type: "base64", media_type: b.mimeType, data: b.data } };
  });
  return { type: "user", message: { role: "user", content: blocks }, parent_tool_use_id: null };
}
const count = z.int().nonnegative();
const envelope = { session_id: identifier, parent_tool_use_id: identifier.nullish() };
const block = z.looseObject({ type: identifier });
export const frameSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("control_request"), request_id: identifier, request: z.unknown(), session_id: identifier.optional() }),
  z.object({ type: z.literal("control_cancel_request"), request_id: identifier }),
  z.object({ type: z.literal("control_response"), response: z.discriminatedUnion("subtype", [
    z.object({ subtype: z.literal("success"), request_id: identifier, response: fields.optional(), error: z.never().optional() }),
    z.object({ subtype: z.literal("error"), request_id: identifier, error: z.string(), response: z.never().optional() }),
  ]) }),
  z.looseObject({ type: z.literal("system"), subtype: identifier, session_id: identifier.optional() }),
  z.object({ type: z.literal("stream_event"), ...envelope, event: z.looseObject({ type: identifier }) }),
  z.object({ type: z.literal("assistant"), ...envelope, message: z.object({ id: identifier, content: z.array(block) }) }),
  z.object({ type: z.literal("user"), ...envelope, message: z.object({ content: z.union([z.string(), z.array(block)]) }) }),
  z.object({ type: z.literal("result"), ...envelope, subtype: identifier, is_error: z.boolean(), terminal_reason: z.string().nullish(),
    result: z.string().optional(), errors: z.array(z.string()).optional(), usage: fields.optional() }),
  z.object({ type: z.enum(["keep_alive", "rate_limit_event", "thinking_tokens", "tool_progress", "tool_use_summary", "auth_status", "prompt_suggestion"]) }),
]);
export type Frame = z.infer<typeof frameSchema>;
export const initSchema = z.object({ session_id: identifier, cwd: z.string(), permissionMode: z.string(), tools: z.array(identifier),
  mcp_servers: z.array(z.object({ name: identifier, status: identifier })) });
export const boundarySchema = z.object({ pre_tokens: count, post_tokens: count.optional() });
const tool = z.object({ id: identifier, name: identifier, input: fields });
const toolResult = z.object({ tool_use_id: identifier, is_error: z.boolean().optional() });
const start = z.object({ index: count, content_block: block });
const delta = z.object({ index: count, delta: block });

/** Claude emits one assistant snapshot per stopped block, not necessarily one
 * per message. Also accept cumulative snapshots and snapshots without deltas. */
export class Output {
  private id?: string;
  private lastTextIndex?: number;
  private text = new Map<string, string>();
  private tools = new Map<string, string>();
  private bytes = 0;
  constructor(private emit: (update: SessionUpdate) => void) {}
  private append(key: string, value: unknown, snapshot = false) {
    if (typeof value !== "string") throw invalid();
    const prior = this.text.get(key) ?? "";
    if (snapshot && !value.startsWith(prior)) return;
    const chunk = snapshot ? value.slice(prior.length) : value;
    if (!chunk) return;
    if ((this.bytes += Buffer.byteLength(chunk)) > 16 * 1024 * 1024 || this.text.size >= 4096) throw invalid();
    this.text.set(key, prior + chunk);
    this.emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: chunk } });
  }
  observe(f: Frame) {
    if (f.type === "stream_event") {
      const e = f.event;
      if (e.type === "message_start") {
        this.id = z.object({ id: identifier }).parse(e.message).id; this.lastTextIndex = undefined;
      } else if (e.type === "content_block_start") {
        const b = start.parse(e);
        if (!this.id) throw invalid();
        if (b.content_block.type === "text") {
          this.lastTextIndex = b.index;
          this.append(`${this.id}:${b.index}`, b.content_block.text);
        }
      } else if (e.type === "content_block_delta") {
        const d = delta.parse(e);
        if (!this.id) throw invalid();
        if (d.delta.type === "text_delta") {
          this.lastTextIndex = d.index;
          this.append(`${this.id}:${d.index}`, d.delta.text);
        }
      }
    } else if (f.type === "assistant") {
      const { id, content } = f.message;
      for (const [i, b] of content.entries()) {
        const index = content.length === 1 && id === this.id ? this.lastTextIndex ?? i : i;
        if (b.type === "text") this.append(`${id}:${index}`, b.text, true);
        if (b.type !== "tool_use") continue;
        const t = tool.parse(b);
        if (this.tools.has(t.id)) continue;
        if (this.tools.size >= 4096) throw invalid();
        this.tools.set(t.id, t.name);
        const hash = createHash("sha256").update(JSON.stringify([t.name, t.input])).digest("hex");
        this.emit({ sessionUpdate: "tool_call", toolCallId: t.id, status: "in_progress", name: t.name,
          title: redact(`Claude: ${t.name} (${Object.keys(t.input).length} fields)`).slice(0, 160), rawInput: hash });
      }
    } else if (f.type === "user" && Array.isArray(f.message.content)) {
      for (const b of f.message.content) if (b.type === "tool_result") {
        const r = toolResult.parse(b), name = this.tools.get(r.tool_use_id);
        if (name) this.emit({ sessionUpdate: "tool_call_update", toolCallId: r.tool_use_id, name, status: r.is_error ? "failed" : "completed" });
      }
    }
  }
}

const usage = z.object({ session: z.object({ total_cost_usd: z.number().nonnegative(), model_usage: z.record(z.string(), z.object({
  inputTokens: count, outputTokens: count, cacheReadInputTokens: count, cacheCreationInputTokens: count,
})) }), subscription_type: identifier.nullish(), rate_limits_available: z.boolean().optional(), rate_limits: fields.nullish() });
const context = z.object({ totalTokens: count, maxTokens: count.positive(), percentage: z.number().nonnegative() });
const windowSchema = z.object({ utilization: z.number().min(0).max(100), resets_at: z.union([z.string(), count]).nullish() });
function rateWindow(raw: unknown, windowDurationMins: number) {
  const w = windowSchema.safeParse(raw); if (!w.success) return;
  const at = w.data.resets_at;
  let seconds = typeof at === "string" ? Date.parse(at) / 1000 : at ?? NaN;
  if (typeof at === "number" && at > 1e11) seconds = at / 1000;
  const resetsAt = seconds >= 0 && seconds <= 253402300799 ? Math.floor(seconds) : undefined;
  return { usedPercent: w.data.utilization, windowDurationMins, resetsAt };
}
export function parseStats(sessionId: string, raw: unknown, rawContext: unknown): SessionUsageStats {
  const usageResult = usage.safeParse(raw), contextResult = context.safeParse(rawContext);
  if (!usageResult.success || !contextResult.success) throw invalid();
  const u = usageResult.data, c = contextResult.data;
  const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  for (const m of Object.values(u.session.model_usage)) {
    tokens.input += m.inputTokens; tokens.output += m.outputTokens;
    tokens.cacheRead += m.cacheReadInputTokens; tokens.cacheWrite += m.cacheCreationInputTokens;
  }
  tokens.total = tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;
  if (!Number.isSafeInteger(tokens.total)) throw invalid();
  const limits = u.rate_limits_available !== false && u.rate_limits;
  return { sessionId, tokens, cost: u.session.total_cost_usd, subscriptionType: u.subscription_type ?? undefined,
    rateLimits: limits ? { primary: rateWindow(limits.five_hour, 300), secondary: rateWindow(limits.seven_day, 10080) } : undefined,
    contextUsage: { tokens: c.totalTokens, contextWindow: c.maxTokens, percent: c.percentage } };
}
