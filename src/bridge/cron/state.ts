import { dirname, resolve } from "node:path";
import { z } from "zod";
import { localFileReason } from "../../core/diagnostics.js";
import { optionalStat, PrivateJsonStore } from "../../core/safe-fs.js";
import { canonicalPath } from "../../core/paths.js";
import { idSchema, timestamp } from "./definition.js";

export const modelSchema = z.strictObject({
  model: z.string().min(1).max(120).regex(/^\S+$/).optional(),
  effort: z.string().min(1).max(64).regex(/^\S+$/).optional(),
});
export type CronModel = z.infer<typeof modelSchema>;
const jobState = z.object({
  lastRunAt: timestamp.optional(), atCompletedValue: timestamp.optional(),
  lastTriggeredSlot: z.string().max(512).optional(), lastTriggeredZone: z.string().max(128).optional(), lastTriggeredMinute: z.int().optional(),
  lastStatus: z.enum(["ok", "silent", "error", "timeout", "cancelled", "topic_not_found"]).optional(),
  consecutiveFailures: z.int().nonnegative().optional(), lastErrorNotifiedAt: timestamp.optional(),
});
const broadcast = z.strictObject({
  jobId: idSchema, jobName: z.string(), deliveredAt: timestamp, chatKey: z.string(), summary: z.string(),
  messageIds: z.array(z.int().positive()).max(100),
});
// Strip obsolete v1 fields on the next write.
const schema = z.object({ version: z.literal(1), jobs: z.record(idSchema, jobState),
  modelOverride: modelSchema.optional(), recentBroadcasts: z.array(broadcast).max(30).default([]) });
export type CronJobState = z.infer<typeof jobState>;
export type CronRunStatus = NonNullable<CronJobState["lastStatus"]>;
type State = z.infer<typeof schema>;
export class CronStateError extends Error {
  constructor(readonly reason: ReturnType<typeof localFileReason> | "invalid schema" | "state file collision") {
    super(reason);
  }
}

function stateIO<T>(action: () => T): T {
  try { return action(); }
  catch (error) {
    throw new CronStateError(error instanceof z.ZodError ? "invalid schema" : localFileReason(error));
  }
}

export class CronState {
  constructor(private stateFile: string) {}
  private get path() { return resolve(dirname(this.stateFile), "cron-state.json"); }
  stat() { return stateIO(() => optionalStat(this.path)); }
  read() { return this.access(); }
  update(change: (state: State) => void) { this.access(change); }
  private access(change?: (state: State) => void) {
    const path = this.path;
    if (canonicalPath(path) === canonicalPath(this.stateFile)) throw new CronStateError("state file collision");
    const store = new PrivateJsonStore(path, schema, 512 * 1024);
    const state: State = stateIO(() => store.read()) ?? { version: 1, jobs: {}, recentBroadcasts: [] };
    if (change) { change(state); stateIO(() => store.write(state)); }
    return state;
  }
  patch(id: string, patch: CronJobState) {
    this.update(({ jobs }) => { jobs[id] = { ...jobs[id], ...patch }; });
  }
}
