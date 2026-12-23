import type { CronToolOptions } from "../../backend/types.js";
import { cronInput } from "../../cron-tool-input.js";
import { redactDiagnostics } from "../../core/diagnostics.js";
import { LockError } from "../../core/file-lock.js";
import { FileReadLimitError } from "../../core/safe-fs.js";
import { redactHistory } from "../../core/text-redaction.js";
import { brainToolEnabled, isCronTool, type CronToolName } from "../../policy/brain-tools.js";
import { ScheduleError, type CronJob, type CronOptions } from "./definition.js";
import { ScheduleStore, type JobPatch } from "./store.js";

export type CronHostOptions = CronToolOptions & Pick<CronOptions, "defaultCwd" | "allowedRoots" | "stateFile" | "commandPath"> & { mcpEnabled?: boolean };
export type CronUpsertInput = Omit<JobPatch, "mode" | "enabled"> & {
  id: string; expectedVersion: string; mode?: "plan" | "full" | null; enabled?: boolean;
};
export type CronDeleteInput = Pick<CronUpsertInput, "id" | "expectedVersion">;
export type CronListInput = { id?: string };
const messages = {
  file_changed: "Schedules changed. Read cron_list again and review before retrying.",
  invalid_input: "Invalid schedule input. Check the trigger, prompt, destination, working directory and preflight.",
  not_found: "Scheduled task not found.",
  lock_busy: "Schedules are being edited. Try again later.",
  unavailable: "Schedules are unavailable or disabled.",
  uncertain: "Schedule published but durability is uncertain. Read cron_list and verify; do not retry.",
};
function failure(error: keyof typeof messages) { return { kind: "error" as const, error, message: messages[error] }; }

export function cronStore(options: CronHostOptions) {
  if (!options.allowedIds?.size || options.cronDestination && !options.allowedIds.has(options.cronDestination.chatId))
    throw new Error("unavailable");
  const { defaultCwd, allowedRoots, stateFile, agentBackend, cronDestination, allowedIds, commandPath } = options;
  return new ScheduleStore({ defaultCwd, allowedRoots, stateFile, agentBackend, cronDestination, allowedIds, commandPath });
}

export function safeCronDefinition(job: CronJob) {
  const clean = (s: string) => redactHistory(redactDiagnostics(s));
  const { preflight } = job;
  const sensitive = /^--?[^=]*(?:token|secret|password|key|auth|cookie|credential)/i;
  return { ...job, name: clean(job.name), prompt: clean(job.prompt), cwd: clean(job.cwd),
    ...(preflight && { preflight: { ...preflight, command: clean(preflight.command),
      args: preflight.args?.map((arg, i, args) => sensitive.test(args[i - 1] ?? "") ||
        sensitive.test(arg) && arg.includes("=") ? "[redacted]" : clean(arg)) } }) };
}

export function runCronTool(options: CronHostOptions, name: CronToolName, args: unknown) {
  if (!isCronTool(name) || !brainToolEnabled(name, options)) return failure("unavailable");
  const input = cronInput(name, args);
  if (!input) return failure("invalid_input");
  try {
    const store = cronStore(options);
    if (name === "cron_list") {
      const { version, jobs } = store.listJobs();
      const snapshot = { kind: "ok" as const, version, schedulerEnabled: options.cronEnabled !== false, source: "disk" as const, runtimeAvailable: false as const };
      if (input.id !== undefined) {
        const found = jobs.find(j => j.definition.id === input.id);
        if (!found) return failure("not_found");
        const { definition, revision, valid, runtime } = found;
        return { ...snapshot, job: { ...safeCronDefinition(definition), revision, valid, ...runtime } };
      }
      return { ...snapshot, jobs: jobs.map(({ definition, revision, valid, runtime }) => {
        const { id, name, enabled, cron, everyMinutes, at, timezone, mode, chatId, threadId } = definition;
        return { id, name: redactHistory(redactDiagnostics(name)), enabled, cron, everyMinutes, at, timezone, mode,
          chatId, threadId, revision, valid, ...runtime };
      }) };
    }
    const { id, expectedVersion, ...patch } = input as CronUpsertInput;
    if (name === "cron_upsert") store.upsertJob(id, patch, expectedVersion);
    else if (!store.deleteJob(id, expectedVersion)) return failure("not_found");
    return { kind: "ok" as const, tool: name, id };
  } catch (error) {
    if (error instanceof Error && error.message === "uncertain") return { ...failure("uncertain"), stopRetry: true };
    if (error instanceof LockError && error.reason === "occupied") return failure("lock_busy");
    if (error instanceof Error && ["file_changed", "file_exists"].includes(error.message)) return failure("file_changed");
    if (error instanceof ScheduleError || error instanceof FileReadLimitError) return failure("invalid_input");
    return failure("unavailable");
  }
}
export type CronToolResult = ReturnType<typeof runCronTool>;
