import { lstatSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { z } from "zod";
import { protectedStatePaths } from "../../policy/state-paths.js";
import { redact } from "../../logger.js";
import { BRAIN_TOOL_SCHEMAS } from "../../brain-tool-schemas.js";
import { SANDBOXED_FS_TOOL_SCHEMAS } from "../../sandboxed-fs-tool-schemas.js";
import { isSandboxedFsTool, reviewableTrashPath, sandboxedFsToolEnabled, SANDBOXED_FS_MCP_SERVER_NAME } from "../../policy/sandboxed-fs-tools.js";
import { capabilityDenial, mcpServerAllowed, type CapabilityPolicy } from "../../policy/capability-policy.js";
import { cronInput } from "../../cron-tool-input.js";
import { confirmInDefault, brainToolEnabled, isBrainTool } from "../../policy/brain-tools.js";
import { scheduleTarget, assessPath, assessSensitiveShell } from "../approval-safety.js";
import type { BrainMcpOptions } from "../brain-mcp.js";
import { within } from "../../core/paths.js";
import { DELETE_TOOL_RISK, targetsSchedule, isSensitiveFsWritePath, pathRisk, type ApprovalRiskReason, type ApprovalMode as Mode } from "../../policy/permission-policy.js";
import type { ElicitationRequest, ElicitationResult } from "../types.js";

export const nativeMode = (mode: Mode) => mode === "plan" ? "plan" : "default";
export const readTools = ["Read", "Glob", "Grep"];
export const tools = [...readTools, "Edit", "Write", "NotebookEdit", "Bash", "WebFetch", "WebSearch", "AskUserQuestion"];
const mcpTools = [...BRAIN_TOOL_SCHEMAS, ...SANDBOXED_FS_TOOL_SCHEMAS].map(tool => {
  const server = isBrainTool(tool.name) ? "wanda-brain" : SANDBOXED_FS_MCP_SERVER_NAME;
  return { server, tool, name: `mcp__${server}__${tool.name}`,
    schema: z.fromJSONSchema(tool.inputSchema as z.core.JSONSchema.BaseSchema) };
});
const mcp = new Map(mcpTools.map(t => [t.name, t]));
export const mcpServer = (name: string) => mcp.get(name)?.server;

export function serverEnabled(server: string, brain?: BrainMcpOptions, policy?: CapabilityPolicy) {
  if (!mcpServerAllowed(policy, server)) return false;
  return server === SANDBOXED_FS_MCP_SERVER_NAME ? !!policy?.filesystem : server === "wanda-brain" && !!brain && brain.mcpEnabled !== false;
}
function mcpDenied({ name, server, tool }: typeof mcpTools[number], mode: Mode, policy?: CapabilityPolicy) {
  return mode === "plan" && !tool.annotations.readOnlyHint ||
    isSandboxedFsTool(tool.name) && !sandboxedFsToolEnabled(tool.name, policy?.filesystem) ||
    capabilityDenial(policy, { name, mcpServer: server });
}
export function allowedNativeTools(mode: Mode, policy?: CapabilityPolicy) {
  return (mode === "plan" ? readTools : tools).filter(name => !capabilityDenial(policy, { name }));
}
export function availableTools(mode: Mode, brain?: BrainMcpOptions, policy?: CapabilityPolicy) {
  const allowed = new Set(allowedNativeTools(mode, policy));
  for (const entry of mcpTools) {
    if (!serverEnabled(entry.server, brain, policy) || mcpDenied(entry, mode, policy)) continue;
    if (!isBrainTool(entry.tool.name) || brainToolEnabled(entry.tool.name, brain)) allowed.add(entry.name);
  }
  return allowed;
}

// --tools only controls native tools. An allowed server can still expose excluded MCP tools.
export function disallowedTools(mode: Mode, brain?: BrainMcpOptions, policy?: CapabilityPolicy) {
  const denied = tools.filter(name => capabilityDenial(policy, { name }));
  for (const entry of mcpTools) {
    if (serverEnabled(entry.server, brain, policy) && mcpDenied(entry, mode, policy)) denied.push(entry.name);
  }
  return denied;
}
const nonempty = z.string().refine(v => !!v.trim() && !v.includes("\0") && v.isWellFormed());
const path = nonempty.refine(v => v.length <= 4096 && v === v.trim() && !/[\p{Cc}\p{Cf}]/u.test(v));
const count = z.int().nonnegative().optional();
const strings = z.array(nonempty).optional();
const builtin = new Map<string, z.ZodType>(Object.entries({
  Read: z.looseObject({ file_path: path, limit: count, offset: count, pages: nonempty.optional() }),
  Glob: z.looseObject({ pattern: path, path: path.optional() }),
  Grep: z.looseObject({ pattern: nonempty, path: path.optional(), glob: path.optional(), type: nonempty.optional(),
    output_mode: z.enum(["content", "files_with_matches", "count"]).optional(), "-A": count, "-B": count, "-C": count,
    context: count, "-n": z.boolean().optional(), "-i": z.boolean().optional(), head_limit: count, offset: count, multiline: z.boolean().optional() }),
  Write: z.looseObject({ file_path: path, content: z.string() }),
  Edit: z.looseObject({ file_path: path, old_string: z.string(), new_string: z.string(), replace_all: z.boolean().optional() }),
  NotebookEdit: z.looseObject({ notebook_path: path, cell_id: nonempty.optional(), new_source: z.string(),
    cell_type: z.enum(["code", "markdown"]).optional(), edit_mode: z.enum(["replace", "insert", "delete"]).optional() }),
  Bash: z.looseObject({ command: nonempty.refine(v => v.length <= 32768), timeout: count, description: z.string().optional(),
    run_in_background: z.literal(false).optional(), dangerouslyDisableSandbox: z.literal(false).optional() }),
  WebFetch: z.looseObject({ url: z.httpUrl(), prompt: nonempty }),
  WebSearch: z.looseObject({ query: nonempty, allowed_domains: strings, blocked_domains: strings }),
}));
export type Input = Record<string, unknown>;
type Verdict = "allow" | "deny" | { title: string; risk: ApprovalRiskReason; commandLineCount?: number; rawInput: Input };
export function classify(name: string, input: Input, mode: Mode, cwd: string, brain?: BrainMcpOptions, configDir?: string,
  policy?: CapabilityPolicy, unattended = false): Verdict {
  const checked = (builtin.get(name) ?? mcp.get(name)?.schema)?.safeParse(input);
  if (!checked?.success || !availableTools(mode, brain, policy).has(name)) return "deny";
  // Use only fields validated for this tool. An extra file_path must not shadow Grep.path.
  input = checked.data as Input;
  const title = `Claude: ${name}`;
  const entry = mcp.get(name);
  if (entry?.tool.name === "fs_trash") {
    if (unattended || !reviewableTrashPath(input.path) || redact(input.path) !== input.path) return "deny";
    return mode === "auto" ? "allow" : { title, risk: DELETE_TOOL_RISK, rawInput: { path: input.path } };
  }
  if (entry && confirmInDefault(entry.tool.name)) {
    if (unattended || !cronInput(entry.tool.name, input)) return "deny";
    return mode === "auto" ? "allow" : { title, risk: { category: "tool_approval" }, rawInput: input };
  }
  if (unattended) {
    const target = entry?.server === SANDBOXED_FS_MCP_SERVER_NAME && !entry.tool.annotations.readOnlyHint ? input.path :
      name === "NotebookEdit" ? input.notebook_path : name === "Write" || name === "Edit" ? input.file_path : undefined;
    if (typeof target === "string" && scheduleTarget(target, cwd) || name === "Bash" && targetsSchedule(input.command)) return "deny";
  }
  if (mode === "auto") return "allow";
  if (entry?.server === SANDBOXED_FS_MCP_SERVER_NAME && !entry.tool.annotations.readOnlyHint) {
    const target = input.path as string;
    if (isSensitiveFsWritePath(target, cwd)) return { title, risk: pathRisk(target, cwd), rawInput: { path: redact(target) } };
  }
  if (entry || name === "WebSearch" || name === "WebFetch") return "allow";
  const states = brain ? protectedStatePaths(brain.stateFile) : [];
  if (configDir) states.push(configDir);
  if (name === "Bash") {
    const command = input.command as string;
    const result = assessSensitiveShell(command, { cwd, states });
    return result.sensitive ? { title, risk: result.risk, commandLineCount: command.split("\n").length,
      rawInput: { command: redact(command) } } : "allow";
  }
  const read = readTools.includes(name);
  const base = (name === "NotebookEdit" ? input.notebook_path :
    name === "Grep" || name === "Glob" ? input.path ?? cwd : input.file_path) as string;
  const glob = (name === "Glob" ? input.pattern : name === "Grep" ? input.glob : undefined) as string | undefined;
  const unknown: ApprovalRiskReason = { category: "unverified_target", subreason: "unverified_action" };
  const check = (value: string, root: string) => value.startsWith("~") ? unknown : assessPath(value, root, read ? "read" : "write", states, brain);
  let risk = check(base, cwd);
  if (!risk) {
    if (!glob) return "allow";
    const absolute = resolve(cwd, base);
    try {
      const root = name === "Grep" && lstatSync(absolute, { throwIfNoEntry: false })?.isFile() ? dirname(absolute) : absolute;
      risk = within(resolve(root, glob), root) ? check(glob, root) : unknown;
      if (!risk) return "allow";
    } catch { /* A changed or inaccessible base is not safe to auto-approve. */ }
  }
  if (mode === "plan") return "deny";
  return { title, risk: risk ?? unknown, rawInput: { path: redact(glob ? `${base} · ${glob}` : base) } };
}

const question = z.looseObject({ question: nonempty, header: z.string().optional(), multiSelect: z.boolean(),
  options: z.array(z.looseObject({ label: nonempty, description: z.string().optional(), preview: z.string().optional() })).min(2).max(96),
}).refine(q => new Set(q.options.map(o => o.label)).size === q.options.length);
const ask = z.looseObject({ questions: z.array(question).min(1).max(4), metadata: z.looseObject({ source: z.string().optional() }).optional() })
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
