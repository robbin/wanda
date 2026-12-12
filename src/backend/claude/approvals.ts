import { lstatSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { z } from "zod";
import { protectedStatePaths } from "../../bridge/file-safety.js";
import { redact } from "../../logger.js";
import { MEMORY_READ_TOOL, MEMORY_WRITE_TOOL, SESSION_SEARCH_TOOL, KNOWLEDGE_SEARCH_TOOL, KNOWLEDGE_OVERVIEW_TOOL,
  KNOWLEDGE_LINKS_TOOL, KNOWLEDGE_HEALTH_TOOL, KNOWLEDGE_CAPTURE_TOOL } from "../../mcp/tools.js";
import { safePath, sensitiveShell } from "../approval-safety.js";
import type { BrainMcpOptions } from "../brain-mcp.js";
import type { PermissionPolicy } from "../permission-policy.js";
import type { ElicitationRequest, ElicitationResult } from "../types.js";

export const modes = ["default", "accept-edits", "auto", "plan"] as const;
export type Mode = typeof modes[number];
export const nativeMode = (mode: Mode) => mode === "plan" ? "plan" : "default";
export const readTools = ["Read", "Glob", "Grep"];
export const tools = [...readTools, "Edit", "Write", "NotebookEdit", "Bash", "WebFetch", "WebSearch", "AskUserQuestion"];
const prefix = "mcp__wanda-brain__";
const brainTools = [MEMORY_READ_TOOL, SESSION_SEARCH_TOOL, KNOWLEDGE_SEARCH_TOOL, KNOWLEDGE_OVERVIEW_TOOL,
  KNOWLEDGE_LINKS_TOOL, KNOWLEDGE_HEALTH_TOOL, MEMORY_WRITE_TOOL, KNOWLEDGE_CAPTURE_TOOL];
export const deniedInPlan = brainTools.filter(t => !t.annotations.readOnlyHint).map(t => prefix + t.name);
const schemas = new Map(brainTools.map(t => [prefix + t.name, z.fromJSONSchema(t.inputSchema as z.core.JSONSchema.BaseSchema)]));
export function availableTools(mode: Mode, brain?: BrainMcpOptions) {
  const allowed = new Set(mode === "plan" ? readTools : tools);
  if (brain && brain.mcpEnabled !== false) for (const t of brainTools) {
    if (mode === "plan" && !t.annotations.readOnlyHint || t.name.startsWith("knowledge_") && !brain.knowledgeRoot ||
        t.name === "session_search" && brain.historyArchiveEnabled === false) continue;
    allowed.add(prefix + t.name);
  }
  return allowed;
}
const nonempty = z.string().refine(v => !!v.trim() && !v.includes("\0") && v.isWellFormed());
const path = nonempty.refine(v => v.length <= 4096 && v === v.trim() && !/[\p{Cc}\p{Cf}]/u.test(v));
const count = z.int().nonnegative().optional();
const strings = z.array(nonempty).optional();
const builtin = new Map<string, z.ZodType>(Object.entries({
  Read: z.strictObject({ file_path: path, limit: count, offset: count, pages: nonempty.optional() }),
  Glob: z.strictObject({ pattern: path, path: path.optional() }),
  Grep: z.strictObject({ pattern: nonempty, path: path.optional(), glob: path.optional(), type: nonempty.optional(),
    output_mode: z.enum(["content", "files_with_matches", "count"]).optional(), "-A": count, "-B": count, "-C": count,
    context: count, "-n": z.boolean().optional(), "-i": z.boolean().optional(), head_limit: count, offset: count, multiline: z.boolean().optional() }),
  Write: z.strictObject({ file_path: path, content: z.string() }),
  Edit: z.strictObject({ file_path: path, old_string: z.string(), new_string: z.string(), replace_all: z.boolean().optional() }),
  NotebookEdit: z.strictObject({ notebook_path: path, cell_id: nonempty.optional(), new_source: z.string(),
    cell_type: z.enum(["code", "markdown"]).optional(), edit_mode: z.enum(["replace", "insert", "delete"]).optional() }),
  Bash: z.strictObject({ command: nonempty.refine(v => v.length <= 32768), timeout: count, description: z.string().optional(),
    run_in_background: z.literal(false).optional(), dangerouslyDisableSandbox: z.literal(false).optional() }),
  WebFetch: z.strictObject({ url: z.httpUrl(), prompt: nonempty }),
  WebSearch: z.strictObject({ query: nonempty, allowed_domains: strings, blocked_domains: strings }),
}));
export type Input = Record<string, unknown>;
type Verdict = "allow" | "deny" | { title: string; rawInput: Input };
export function classify(name: string, input: Input, mode: Mode, policy: PermissionPolicy, cwd: string, brain?: BrainMcpOptions, configDir?: string): Verdict {
  if (!availableTools(mode, brain).has(name) || !(builtin.get(name) ?? schemas.get(name))?.safeParse(input).success) return "deny";
  if (mode === "auto") return "allow";
  const relaxed = policy === "relaxed", title = `Claude: ${name}`;
  if (schemas.has(name)) return !deniedInPlan.includes(name) || relaxed ? "allow" : { title, rawInput: {} };
  const states = brain ? protectedStatePaths(brain.stateFile) : [];
  if (configDir) states.push(configDir);
  if (name === "Bash") {
    const command = input.command as string;
    return relaxed && !sensitiveShell(command, { cwd, states }) ? "allow" : { title, rawInput: { command: redact(command) } };
  }
  if (name === "WebSearch") return relaxed ? "allow" : { title, rawInput: { query: redact(String(input.query)) } };
  if (name === "WebFetch") {
    if (relaxed) return "allow";
    // redact() hides whole URLs. Show the destination without userinfo, path or query.
    const url = String(input.url);
    return { title: `${title} (${redact(new URL(url).host)})`, rawInput: { url: redact(url) } };
  }
  const read = readTools.includes(name);
  const base = (input.file_path ?? input.notebook_path ?? input.path ?? cwd) as string;
  const glob = (name === "Glob" ? input.pattern : input.glob) as string | undefined;
  const safe = (value: string, root: string) => !value.startsWith("~") && safePath(value, root, read ? "read" : "write", states, brain);
  if ((read || relaxed || mode === "accept-edits") && safe(base, cwd)) {
    if (!glob) return "allow";
    const absolute = resolve(cwd, base);
    try {
      const root = name === "Grep" && lstatSync(absolute, { throwIfNoEntry: false })?.isFile() ? dirname(absolute) : absolute;
      if (safe(glob, root)) return "allow";
    } catch { /* A changed or inaccessible base is not safe to auto-approve. */ }
  }
  if (mode === "plan") return "deny";
  return { title, rawInput: { path: redact(glob ? `${base} · ${glob}` : base) } };
}

const question = z.strictObject({ question: nonempty, header: z.string().optional(), multiSelect: z.boolean(),
  options: z.array(z.strictObject({ label: nonempty, description: z.string().optional(), preview: z.string().optional() })).min(2).max(96),
}).refine(q => new Set(q.options.map(o => o.label)).size === q.options.length);
const ask = z.strictObject({ questions: z.array(question).min(1).max(4), metadata: z.strictObject({ source: z.string().optional() }).optional() })
  .refine(v => new Set(v.questions.map(q => q.question)).size === v.questions.length);

/** Claude keys answers by exact question text. Only opaque field IDs cross the form boundary. */
export class Questions {
  private index = 0;
  private answers: Record<string, string> = Object.create(null);
  private constructor(private input: z.infer<typeof ask>) {}
  static parse(input: Input) {
    const parsed = ask.safeParse(input);
    if (parsed.success) return new Questions(parsed.data);
  }
  request(sessionId: string, rpcId: number): ElicitationRequest {
    const q = this.input.questions[this.index]!, field = `q${this.index}`;
    const items = { type: "string", oneOf: q.options.map(o => ({ const: o.label, title: redact(o.label) })) };
    return { sessionId, rpcId, mode: "form", message: redact([q.question, ...q.options.filter(o => o.description)
      .map(o => `${o.label}: ${o.description}`)].join("\n")), requestedSchema: { type: "object", required: [field],
      properties: { [field]: q.multiSelect ? { type: "array", minItems: 1, uniqueItems: true, items } : items } } };
  }
  answer(result: ElicitationResult): Input | "next" | undefined {
    if (result.action !== "accept" || Object.keys(result.content).length !== 1) return;
    const q = this.input.questions[this.index]!, value = result.content[`q${this.index}`];
    if (q.multiSelect !== Array.isArray(value)) return;
    const values = Array.isArray(value) ? value : [value];
    if (!values.length || new Set(values).size !== values.length || values.some(v => !q.options.some(o => o.label === v))) return;
    this.answers[q.question] = values.join(", ");
    return ++this.index < this.input.questions.length ? "next" : { ...this.input, answers: this.answers };
  }
}
