import { dirname } from "node:path";
import { z } from "zod";
import { listBotSkills } from "../../bridge/skills/skills.js";
import { redact } from "../../logger.js";
import { buildBrainMcp, type BrainMcpOptions } from "../brain-mcp.js";
import { verifiedSkillRoot } from "../skill-tree.js";
import type { AccountRateLimits, AcpConfigOption, PromptContentBlock } from "../types.js";
import { modes, type Mode } from "./approvals.js";
import { object, type CodexServer, type Fields } from "./transport.js";

const identifier = z.string().regex(/^[\w.:/-]{1,200}$/);
const modelSchema = z.object({
  id: identifier, model: identifier.optional(), displayName: z.string().max(256), hidden: z.boolean().optional(),
  supportedReasoningEfforts: z.array(z.object({ reasoningEffort: identifier })).max(32),
  defaultReasoningEffort: identifier, isDefault: z.boolean().optional(),
});
export type Model = z.infer<typeof modelSchema>;
export async function listPages(server: CodexServer, method: string, params: Fields, signal?: AbortSignal) {
  const items: unknown[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 10; page++) {
    const reply = await server.call(method, { ...params, cursor, limit: 100 }, { signal });
    if (!object(reply) || !Array.isArray(reply.data) || items.length + reply.data.length > 4096) throw new Error("codex_invalid_list");
    items.push(...reply.data);
    if (!reply.nextCursor) break;
    if (typeof reply.nextCursor !== "string" || reply.nextCursor.length > 4096 || reply.nextCursor === cursor) throw new Error("codex_invalid_cursor");
    cursor = reply.nextCursor;
  }
  return items;
}
export async function loadModels(server: CodexServer, signal: AbortSignal) {
  const models = new Map<string, Model>();
  for (const entry of await listPages(server, "model/list", {}, signal)) {
    const parsed = modelSchema.safeParse(entry);
    if (parsed.success && !parsed.data.hidden) models.set(parsed.data.model ?? parsed.data.id, parsed.data);
  }
  if (!models.size) throw new Error("codex_no_models");
  return models;
}
export interface Settings { model: string; effort?: string; mode: Mode }
export function configOptions(models: Map<string, Model>, settings: Settings): AcpConfigOption[] {
  const model = models.get(settings.model);
  const efforts = model?.supportedReasoningEfforts.map(e => e.reasoningEffort) ?? [];
  const choices = (values: string[]) => values.map(value => ({ value, name: value }));
  return [
    { id: "model", name: "Model", type: "select", currentValue: settings.model,
      options: [...models].map(([value, m]) => ({ value, name: redact(m.displayName) })) },
    { id: "thought_level", name: "Reasoning effort", type: "select", currentValue: settings.effort ?? model?.defaultReasoningEffort ?? "", options: choices(efforts) },
    { id: "mode", name: "Mode", type: "select", currentValue: settings.mode, options: choices(modes) },
  ];
}
export function inputBlocks(content: string | PromptContentBlock[]) {
  const blocks: PromptContentBlock[] = typeof content === "string" ? [{ type: "text", text: content }] : content;
  return blocks.map(block => {
    if (block.type === "text") return { type: "text", text: block.text, text_elements: [] };
    if (!/^image\/(png|jpeg|webp|gif)$/.test(block.mimeType) || !/^[a-zA-Z0-9+/]+={0,2}$/.test(block.data)) throw new Error("codex_invalid_image");
    return { type: "image", url: `data:${block.mimeType};base64,${block.data}` };
  });
}
export function skillRoots(brain?: BrainMcpOptions): string[] {
  if (!brain?.knowledgeRoot || brain.knowledgeSkills?.length === 0 || !verifiedSkillRoot({ ...brain, defaultCwd: brain.knowledgeRoot })) return [];
  // Codex accepts individual skill directories. Never expose the entire tree past an allowlist or private shadow.
  return listBotSkills({ ...brain, allowedRoots: brain.allowedCwdRoots }).skills
    .filter(s => s.source === "knowledge" && !s.invalidFrontmatter && !s.nameMismatch && !s.skipped).map(s => dirname(s.filePath));
}
export function threadConfig(brain?: BrainMcpOptions): Fields | undefined {
  const mcp = brain && buildBrainMcp(brain);
  if (!mcp) return;
  return { [`mcp_servers.${mcp.name}`]: { command: mcp.command, args: mcp.args, env: Object.fromEntries(mcp.env.map(e => [e.name, e.value])) } };
}
const windowSchema = z.object({ usedPercent: z.number().nonnegative(), windowDurationMins: z.number().int().positive().nullish(),
  resetsAt: z.number().int().nonnegative().max(253402300799).nullish() });
const rateSchema = z.object({ rateLimits: z.object({ primary: windowSchema.nullish(), secondary: windowSchema.nullish(),
  credits: z.object({ hasCredits: z.boolean(), unlimited: z.boolean(), balance: z.string().regex(/^-?\d{1,16}(?:\.\d{1,10})?$/).nullish() }).nullish(),
}) });
export function parseRateLimits(raw: unknown): AccountRateLimits {
  const parsed = rateSchema.safeParse(raw);
  if (!parsed.success) throw new Error("codex_invalid_limits");
  const { primary, secondary, credits } = parsed.data.rateLimits;
  const window = (w: typeof primary) => w ? { usedPercent: w.usedPercent, windowDurationMins: w.windowDurationMins ?? undefined,
    resetsAt: w.resetsAt ?? undefined } : undefined;
  return { primary: window(primary), secondary: window(secondary), credits: credits ? { ...credits, balance: credits.balance ?? undefined } : undefined };
}
