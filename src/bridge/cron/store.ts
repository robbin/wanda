import { dirname } from "node:path";
import { withFileLock } from "../../core/file-lock.js";
import { writeFileAtomic } from "../../core/safe-fs.js";
import { definitionRevision, isFullCronMode, jobSchema, MAX_SCHEDULES_BYTES, projectSchedules, ScheduleError,
  schedulePath, schedules, type CronJob, type CronOptions, type RawJob } from "./definition.js";
import { validatePreflightCommand } from "./preflight.js";
import { CronState } from "./state.js";

type Snapshot = ReturnType<typeof schedules>;
export type JobPatch = { [K in Exclude<keyof RawJob, "id">]?: RawJob[K] | null };
const triggers = ["cron", "everyMinutes", "at"] as const;

function mergeJob(id: string, original: RawJob | undefined, patch: JobPatch) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new ScheduleError("Invalid job patch");
  const merged: Record<string, unknown> = { id, ...original };
  if (triggers.some(key => patch[key] != null)) for (const key of triggers) delete merged[key];
  for (const [key, value] of Object.entries(patch)) {
    if (key === "id" || !Object.hasOwn(jobSchema.shape, key) || value === undefined) throw new ScheduleError("Invalid job field");
    if (value === null) delete merged[key];
    else merged[key] = value;
  }
  return merged;
}

/** Version is the exact file snapshot (or "missing"); revision identifies one effective definition. */
export class ScheduleStore {
  constructor(private options: CronOptions) {}

  read() { return schedules(this.options); }

  // Only resolve executables for a displayed, edited or due job, not every polling wake.
  identity(job: CronJob) {
    let target: string | undefined;
    if (job.preflight) {
      try { target = validatePreflightCommand(job.preflight.command, job.cwd, this.options.allowedRoots, this.options.stateFile, this.options.commandPath); }
      catch { /* Keep invalid jobs visible and allow disabling them. */ }
    }
    return { target, valid: !job.preflight || !!target, revision: definitionRevision(job, this.options.agentBackend ?? "agy", target) };
  }

  listJobs() {
    const { jobs, raw, version } = this.read(), state = new CronState(this.options.stateFile).read();
    return { version, jobs: jobs.map((job, i) => {
      const { lastRunAt, lastStatus, consecutiveFailures, atCompletedValue } = state.jobs[job.id] ?? {};
      const { target, valid, revision } = this.identity(job);
      return { definition: job, raw: raw.jobs[i]!, revision, preflightTarget: target, valid,
        runtime: { lastRunAt, lastStatus, consecutiveFailures, atCompletedValue } };
    }) };
  }

  private edit<T>(expectedVersion: string | undefined, change: (snapshot: Snapshot, save: () => void) => T) {
    const path = schedulePath(this.options);
    return withFileLock(path + ".lock", lock => {
      const snapshot = this.read();
      if (snapshot.path !== path || expectedVersion !== undefined && expectedVersion !== snapshot.version) throw new Error("file_changed");
      return change(snapshot, () => {
        const result = writeFileAtomic(path, JSON.stringify(snapshot.raw, null, 2) + "\n", {
          expectedStat: snapshot.stat ?? null, createOnly: !snapshot.stat, maxBytes: MAX_SCHEDULES_BYTES,
          beforePublish: () => {
            lock.verify();
            if (schedulePath(this.options) !== path) throw new Error("file_changed");
          },
        });
        // A versioned caller must verify a published but not durably synced change before retrying.
        if (expectedVersion !== undefined && result.uncertain) throw new Error("uncertain");
      });
    });
  }

  private prepare({ path, raw }: Snapshot, id: string, patch: JobPatch) {
    const index = raw.jobs.findIndex(j => j.id === id), i = index < 0 ? raw.jobs.length : index;
    const jobs: unknown[] = [...raw.jobs];
    const input = mergeJob(id, raw.jobs[i], patch);
    const destination = this.options.cronDestination;
    if (index < 0 && destination) {
      input.chatId ??= destination.chatId;
      if (input.chatId === destination.chatId && !Object.hasOwn(patch, "threadId") && destination.threadId !== undefined)
        input.threadId = destination.threadId;
    }
    jobs[i] = input;
    const projected = projectSchedules({ ...raw, jobs }, this.options, dirname(path));
    const job = projected.jobs[i]!;
    if ((job.enabled || patch.preflight) && !this.identity(job).valid) throw new ScheduleError("Invalid preflight command");
    if (index < 0) projected.raw.jobs[i]!.mode = isFullCronMode(job.mode) ? "full" : "plan";
    return { job, input: projected.raw.jobs[i]!, i, created: index < 0 };
  }

  // Read-only review and locked publication use exactly the same defaults and merge rules.
  preview(id: string, expectedVersion: string, patch?: JobPatch) {
    const snapshot = this.read();
    if (snapshot.version !== expectedVersion) throw new Error("file_changed");
    if (!patch) return { job: snapshot.jobs.find(j => j.id === id), created: false };
    const { job, created } = this.prepare(snapshot, id, patch);
    return { job, created };
  }

  upsertJob(id: string, patch: JobPatch, expectedVersion: string) {
    if (typeof expectedVersion !== "string") throw new ScheduleError("Missing schedule version");
    return this.edit(expectedVersion, (snapshot, save) => {
      const { i, input } = this.prepare(snapshot, id, patch);
      snapshot.raw.jobs[i] = input;
      save();
    });
  }

  deleteJob(id: string, expectedVersion?: string) {
    return this.edit(expectedVersion, ({ raw }, save) => {
      const index = raw.jobs.findIndex(j => j.id === id);
      if (index < 0) return false;
      raw.jobs.splice(index, 1);
      save();
      return true;
    });
  }

  setEnabled(id: string, enabled: boolean, expectedRevision?: string) {
    return this.edit(undefined, ({ jobs, raw }, save) => {
      const i = jobs.findIndex(j => j.id === id), job = jobs[i];
      if (!job || typeof enabled !== "boolean") return false;
      const { valid, revision } = this.identity(job);
      if (enabled && !valid || expectedRevision !== undefined && expectedRevision !== revision) return false;
      if (job.enabled !== enabled) { raw.jobs[i]!.enabled = enabled; save(); }
      return true;
    });
  }
}
