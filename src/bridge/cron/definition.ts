import { redactDiagnostics } from "../../core/diagnostics.js";
import { dirname, resolve } from "node:path";
import { z } from "zod";
import { expandPath } from "../../core/paths.js";
import { validateCwd } from "../../workspace-paths.js";
import { hash, canonicalReview } from "../../core/canonical-hash.js";
import { optionalStat, readBoundedFile } from "../../core/safe-fs.js";
import { isGuardedApproval, type AgentBackendKind, type CronDestination } from "../../backend/types.js";
import { isProtectedStatePath, protectedStatePaths } from "../../policy/state-paths.js";
import { isSensitivePath } from "../../policy/sensitive-paths.js";
import { isValidTimeZone, parseCronExpression } from "./expr.js";

export const MAX_SCHEDULES_BYTES = 128 * 1024, SCHEDULES_FILENAME = "schedules.json";
export const MAX_CRON_JOBS = 50;
export const idSchema = z.string().regex(/^[a-z0-9](?:[a-z0-9_-]{0,46}[a-z0-9])?$/);
export const timestamp = z.string().regex(/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/)
  .refine(value => Number.isFinite(Date.parse(value)));
export const preflightSchema = z.strictObject({
  command: z.string().trim().min(1).max(1024).regex(/^[^\x00-\x1f\x7f]+$/),
  args: z.array(z.string().max(1024).refine(v => !v.includes("\0"))).max(32).optional(),
  timeoutSeconds: z.number().int().min(1).max(120).default(30), noAgent: z.boolean().default(false),
});
export const jobSchema = z.object({
  id: idSchema, name: z.string().trim().min(1).max(80).optional(), enabled: z.boolean().default(true),
  cron: z.string().transform(value => value.trim().split(/\s+/).join(" "))
    .refine(value => { try { parseCronExpression(value); return true; } catch { return false; } }).optional(),
  everyMinutes: z.number().int().min(1).max(10080).optional(), at: timestamp.optional(),
  timezone: z.string().refine(isValidTimeZone).optional(), prompt: z.string().trim().min(1).max(16000).optional(),
  chatId: z.number().int().positive().safe().optional(), threadId: z.number().int().positive().safe().optional(),
  cwd: z.string().trim().min(1).optional(), mode: z.enum(["full", "auto", "accept-edits", "default", "plan"]).optional(),
  timeoutSeconds: z.number().int().min(30).max(3600).default(300), heartbeat: z.boolean().default(false),
  preflight: preflightSchema.optional(),
}).strict().refine(j => !!j.prompt || j.preflight?.noAgent === true)
  .refine(j => [j.cron, j.everyMinutes, j.at].filter(v => v !== undefined).length === 1)
  .refine(j => !j.cron || j.cron.length <= 448);
export const schedulesSchema = z.strictObject({ version: z.literal(1), jobs: z.array(jobSchema).max(MAX_CRON_JOBS) })
  .refine(c => new Set(c.jobs.map(j => j.id)).size === c.jobs.length);
export interface CronOptions {
  cronDestination?: CronDestination;
  commandPath?: string;
  defaultCwd: string; allowedRoots: string[]; stateFile: string; allowedIds: Set<number>; agentBackend?: AgentBackendKind;
}
export type RawJob = z.input<typeof jobSchema>;
type Parsed = z.infer<typeof jobSchema>;
export type CronJob = Parsed & { chatId: number; name: string; prompt: string; cwd: string; mode: NonNullable<Parsed["mode"]> };
export const isFullCronMode = (mode: CronJob["mode"]) => mode === "full" || mode === "auto";
export const toCronExecutionMode = (mode: CronJob["mode"]) =>
  mode === "full" || mode === "auto" ? mode : "plan";

// Ephemeral identity for queued work and controls, never persisted as authority.
export const definitionRevision = (job: CronJob, agentBackend: AgentBackendKind, preflightTarget?: string) =>
  hash(canonicalReview({ agentBackend, job, preflightTarget: preflightTarget ?? null }));

export class ScheduleError extends Error {
  constructor(message: string, readonly reason: "invalid JSON or UTF-8" | "invalid schema" | "invalid destination" |
    "invalid working directory" = "invalid schema") { super(message); }
}
const removedFields = new Set(["backend", "model", "provider", "effort", "contextFrom", "approvalScope", "backendDefaults", "mirrorToSession"]);
function jobLabel(raw: unknown, i: number) {
  const id = idSchema.safeParse((raw as { jobs?: { id?: unknown }[] })?.jobs?.[i]?.id);
  return "jobs[" + i + "]" + (id.success ? " (" + redactDiagnostics(id.data) + ")" : "");
}

// Only a polling hint. Reads and writes still resolve and validate the workspace below.
export function schedulesStat(defaultCwd: string) {
  return optionalStat(resolve(expandPath(defaultCwd), SCHEDULES_FILENAME));
}

export function schedulePath({ defaultCwd, allowedRoots, stateFile }: CronOptions) {
  return resolve(validateCwd(defaultCwd, allowedRoots, stateFile), SCHEDULES_FILENAME);
}

export function schedules(options: CronOptions) {
  const { allowedRoots, stateFile } = options;
  const path = schedulePath(options);
  const states = protectedStatePaths(stateFile);
  const file = optionalStat(path) && readBoundedFile(path, MAX_SCHEDULES_BYTES, {
    noFollow: true, singleLink: true, rejectBinary: true, allowedRoots, isSensitivePath,
    isProtectedStatePath: p => isProtectedStatePath(p, states),
  });
  let raw: unknown;
  try { raw = file ? JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(file.data)) : { version: 1, jobs: [] }; }
  catch { throw new ScheduleError("schedules.json: invalid JSON or UTF-8", "invalid JSON or UTF-8"); }
  return { path, stat: file?.stat, version: file ? hash(file.data) : "missing", ...projectSchedules(raw, options, dirname(path)) };
}

export function projectSchedules(raw: unknown, options: CronOptions, cwdRoot: string) {
  const { allowedIds, allowedRoots, stateFile } = options;
  const parsed = schedulesSchema.safeParse(raw);
  if (!parsed.success) {
    // Never print rejected values, Zod input snippets or arbitrary unknown key names.
    const details = parsed.error.issues.slice(0, 5).map(issue => {
      const [, i, ...fields] = issue.path;
      const where = typeof i === "number" ? [jobLabel(raw, i), ...fields].join(".") : String(issue.path[0] ?? "version/jobs");
      const legacy = issue.code === "unrecognized_keys" && issue.keys.filter(k => removedFields.has(k));
      return where + ": " + (legacy && legacy.length ? "remove obsolete fields " + legacy.join(", ") + "; use /cron model for bot-wide settings" : issue.code);
    });
    throw new ScheduleError("schedules.json: " + details.join("; "));
  }
  const guarded = isGuardedApproval(options.agentBackend ?? "agy");
  const jobs: CronJob[] = parsed.data.jobs.map((j, i) => {
    const chatId = j.chatId ?? allowedIds.values().next().value;
    if (!chatId || !allowedIds.has(chatId)) throw new ScheduleError("schedules.json: " + jobLabel(raw, i) + ".chatId: invalid_destination", "invalid destination");
    let cwd;
    try {
      const path = j.cwd === "~" || j.cwd?.startsWith("~/") ? j.cwd : resolve(cwdRoot, j.cwd ?? ".");
      cwd = j.cwd ? validateCwd(path, allowedRoots, stateFile) : cwdRoot;
    }
    catch { throw new ScheduleError("schedules.json: " + jobLabel(raw, i) + ".cwd: invalid or outside allowed roots", "invalid working directory"); }
    return { ...j, chatId, name: j.name ?? j.id, prompt: j.prompt ?? "", mode: j.mode ?? (guarded ? "plan" : "full"),
      cwd };
  });
  // Zod's output includes defaults and transforms; only the validated input is editable.
  return { jobs, raw: raw as z.input<typeof schedulesSchema> };
}
