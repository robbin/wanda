import { lstatSync, type Stats } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { dirname, resolve } from "node:path";
import { z } from "zod";
import { canonicalPath, validateCwd, within, type Config } from "../config.js";
import { log } from "../logger.js";
import { isSensitivePath } from "./outbound-files.js";
import { protectedStatePaths, isProtectedStatePath } from "./file-safety.js";
import { fail, optionalStat, directories, verifyDirectories, readSafe, atomicWrite, writePrivateJson } from "./secure-json-file.js";
import { isValidTimeZone, matchesCron, nextCronRun, parseCronExpression, slotKeyAt } from "./cron-expr.js";
import { CronDeliveryStore, createPendingDelivery, deliverySummary, MAX_CRON_JOBS, MAX_AUTO_DELIVERY_RETRIES, AUTO_DELIVERY_RETRY_BACKOFF_MS, type PendingCronDelivery, type PendingCronDeliverySummary } from "./cron-delivery.js";
import type { OutboundFileRequest } from "./outbound-files.js";
import type { IsolatedTaskOptions, IsolatedTaskResult } from "./session-manager.js";

export const SCHEDULES_FILENAME = "schedules.json";
export const MAX_SCHEDULES_BYTES = 128 * 1024;
export { MAX_CRON_JOBS } from "./cron-delivery.js";
export const MAX_CRON_STATE_BYTES = 512 * 1024;
export const MAX_RECENT_SLOTS = 240;
const SLOT_PROTECTION_MS = 180 * 60000;
export const AT_MISFIRE_GRACE_MS = 5 * 60 * 1000;
export const CRON_STATE_FILENAME = "cron-state.json";
export type CronExecStatus = "ok" | "silent" | "error" | "timeout" | "cancelled";
export type CronDeliveryStatus = "pending" | "delivering" | "delivered" | "silent" | "failed" | "uncertain" | "topic_not_found" | "cancelled";
export type CronRunStatus = "ok" | "silent" | "error" | "timeout" | "cancelled" | "topic_not_found";
export interface CronJobState {
  lastRunId?: string; lastExecStatus?: CronExecStatus; lastDeliveryStatus?: CronDeliveryStatus; lastDeliveryAt?: string;
  lastRunAt?: string; lastFinishedAt?: string; lastDurationMs?: number; lastStatus?: CronRunStatus;
  lastTriggeredSlot?: string; atCompletedAt?: string; atCompletedValue?: string;
  approvedDigest?: string; recentSlots?: string[];
}
export interface CronOptions {
  defaultCwd: string; allowedRoots: string[]; stateFile: string; allowedIds: Set<number>;
}
const idSchema = z.string().regex(/^[a-z0-9](?:[a-z0-9_-]{0,46}[a-z0-9])?$/);
const timestamp = z.string().regex(/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/)
  .refine(value => Number.isFinite(Date.parse(value)));
const jobSchema = z.object({
  id: idSchema, name: z.string().trim().min(1).max(80).optional(), enabled: z.boolean().default(true),
  cron: z.string().transform(value => value.trim().split(/\s+/).join(" "))
    .refine(value => { try { parseCronExpression(value); return true; } catch { return false; } }).optional(),
  everyMinutes: z.number().int().min(1).max(10080).optional(), at: timestamp.optional(),
  timezone: z.string().refine(isValidTimeZone).optional(), prompt: z.string().trim().min(1).max(16000),
  chatId: z.number().int().positive().safe().optional(), threadId: z.number().int().positive().safe().optional(),
  cwd: z.string().trim().min(1).optional(), mode: z.enum(["full", "auto", "accept-edits", "default", "plan"]).default("full"),
  model: z.string().trim().min(1).max(120).optional(), effort: z.string().trim().min(1).max(64).optional(),
  timeoutSeconds: z.number().int().min(30).max(1800).default(300), heartbeat: z.boolean().default(false),
}).strict().refine(j => [j.cron, j.everyMinutes, j.at].filter(v => v !== undefined).length === 1)
  .refine(j => !j.cron || `${j.timezone ?? "local"}|${j.cron}|2000-01-01T00:00`.length <= 512);
const schedulesSchema = z.object({ version: z.literal(1), jobs: z.array(jobSchema).max(MAX_CRON_JOBS) }).strict()
  .refine(c => new Set(c.jobs.map(j => j.id.toLowerCase())).size === c.jobs.length);
export type CronJob = z.infer<typeof jobSchema> & { name: string; chatId: number; cwd: string };
// Fixed field order and normalized schema defaults; enabled deliberately does not revoke approval.
export function jobDigest(job: CronJob): string {
  const fields = ["id", "name", "cron", "everyMinutes", "at", "timezone", "prompt", "chatId", "threadId", "cwd", "mode", "model", "effort", "timeoutSeconds", "heartbeat"] as const;
  return createHash("sha256").update(JSON.stringify(Object.fromEntries(fields.map(key => [key, job[key] ?? null])))).digest("hex");
}
function cronHash(cron: string): string { return createHash("sha256").update(cron).digest("hex").slice(0, 8); }
function cronSlot(job: CronJob, slot: string): string { return `${job.timezone ?? "local"}|${cronHash(job.cron!)}|${slot}`; }
function slotIdentity(value: string): string { return value.replace(/^\d+:/, ""); }
function protectedSlots(state: CronJobState, nowMs: number): string[] {
  return (state.recentSlots ?? []).map(value => {
    if (/^\d+:/.test(value)) return value;
    // Migrate legacy slots conservatively; never discard a live rollback guard on upgrade.
    const [tz, cron, slot] = value.split("|");
    const accepted = state.lastRunAt ? Date.parse(state.lastRunAt) : nowMs;
    return `${Math.floor(accepted / 60000)}:${tz}|${cronHash(cron!)}|${slot}`;
  }).filter(value => Number(value.slice(0, value.indexOf(":"))) * 60000 >= Math.floor(nowMs / 60000) * 60000 - SLOT_PROTECTION_MS);
}
export type SchedulesResult = { kind: "invalid" } | { kind: "ok"; config: { version: 1; jobs: CronJob[] }; exists: boolean };
function checkSchedulePath(options: CronOptions, path: string): void {
  const canonical = canonicalPath(path), roots = options.allowedRoots.map(canonicalPath);
  const lexical = [...options.allowedRoots.map(p => resolve(p)), ...roots];
  if (!lexical.some(r => within(path, r)) || !roots.some(r => within(canonical, r))) fail();
  const states = protectedStatePaths(options.stateFile);
  for (const name of [path, canonical]) for (let p = name;; p = dirname(p)) {
    if (isSensitivePath(p) || isProtectedStatePath(p, states)) fail();
    if (dirname(p) === p) break;
  }
}
export class SchedulesStore {
  private signature = "";
  constructor(readonly options: CronOptions) {}
  private readCurrent(): { result: Extract<SchedulesResult, { kind: "ok" }>; raw?: { version: 1; jobs: Array<Record<string, unknown>> }; stat?: Stats } {
    const path = resolve(this.options.defaultCwd, SCHEDULES_FILENAME);
    checkSchedulePath(this.options, path);
    if (!optionalStat(path)) {
      this.signature = "missing";
      return { result: { kind: "ok", config: { version: 1, jobs: [] }, exists: false } };
    }
    const { data, stat } = readSafe(path, MAX_SCHEDULES_BYTES);
    checkSchedulePath(this.options, path);
    const signature = createHash("sha256").update(data).digest("hex");
    try {
      const raw = JSON.parse(data.toString("utf8")), parsed = schedulesSchema.parse(raw);
      const jobs = parsed.jobs.map(job => {
        const chatId = job.chatId ?? this.options.allowedIds.values().next().value;
        if (!chatId || !this.options.allowedIds.has(chatId)) fail();
        return { ...job, name: job.name ?? job.id, chatId,
          cwd: validateCwd(job.cwd ?? this.options.defaultCwd, this.options.allowedRoots, this.options.stateFile) };
      });
      this.signature = "ok:" + signature;
      return { result: { kind: "ok", config: { version: 1, jobs }, exists: true }, raw, stat };
    } catch { this.invalid(signature); throw new Error("invalid_cron_config_logged"); }
  }
  private invalid(signature: string): void {
    if (this.signature !== "invalid:" + signature) log("cron_config_invalid");
    this.signature = "invalid:" + signature;
  }
  read(): SchedulesResult {
    try { return this.readCurrent().result; }
    catch (e) {
      if (!(e instanceof Error && e.message === "invalid_cron_config_logged")) {
        let signature = "unsafe";
        try { const s = lstatSync(resolve(this.options.defaultCwd, SCHEDULES_FILENAME)); signature += `:${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}`; } catch { /* Stable failure state. */ }
        this.invalid(signature);
      }
      return { kind: "invalid" };
    }
  }
  setEnabled(id: string, enabled: boolean): "ok" | "missing" | "invalid" {
    try {
      const path = resolve(this.options.defaultCwd, SCHEDULES_FILENAME), dirs = directories(path);
      const current = this.readCurrent();
      if (!current.raw) return "missing";
      const job = current.raw.jobs.find(j => j.id === id.toLowerCase());
      if (!job) return "missing";
      job.enabled = enabled;
      checkSchedulePath(this.options, path); verifyDirectories(dirs);
      const data = JSON.stringify(current.raw, null, 2) + "\n";
      if (Buffer.byteLength(data) > MAX_SCHEDULES_BYTES) fail();
      atomicWrite(path, data, dirs, current.stat);
      return this.read().kind === "ok" ? "ok" : "invalid";
    } catch (e) {
      if (!(e instanceof Error && e.message === "invalid_cron_config_logged")) this.invalid("write_failed");
      return "invalid";
    }
  }
}
const jobStateSchema = z.object({
  lastRunId: z.string().regex(/^[a-f0-9]{16}$/).optional(),
  lastExecStatus: z.enum(["ok", "silent", "error", "timeout", "cancelled"]).optional(),
  lastDeliveryStatus: z.enum(["pending", "delivering", "delivered", "silent", "failed", "uncertain", "topic_not_found", "cancelled"]).optional(),
  lastDeliveryAt: timestamp.optional(),
  lastRunAt: timestamp.optional(), lastFinishedAt: timestamp.optional(), lastDurationMs: z.number().nonnegative().finite().optional(),
  lastStatus: z.enum(["ok", "silent", "error", "timeout", "cancelled", "topic_not_found"]).optional(),
  lastTriggeredSlot: z.string().regex(/^\d{4}-\d\d-\d\dT\d\d:\d\d$/).optional(), atCompletedAt: timestamp.optional(),
  atCompletedValue: timestamp.optional(), approvedDigest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  recentSlots: z.array(z.string().max(512).regex(/^[^|\r\n]+\|[^|\r\n]+\|\d{4}-\d\d-\d\dT\d\d:\d\d$/)).max(MAX_RECENT_SLOTS).optional(),
}).strict();
const stateSchema = z.object({ version: z.literal(1), jobs: z.record(idSchema, jobStateSchema) }).strict();
export class CronStateStore {
  readonly file: string;
  private jobs: Record<string, CronJobState> = Object.create(null);
  private writable = true;
  private activeIds?: Set<string>;
  private nowMs = Date.now();
  isWritable(): boolean { return this.writable; }
  constructor(stateFile: string) {
    this.file = resolve(dirname(stateFile), CRON_STATE_FILENAME);
    try {
      // ENOENT is normal only if the file itself is absent, not a broken symlink.
      if (canonicalPath(this.file) === canonicalPath(stateFile)) fail();
      if (!optionalStat(this.file)) return;
      this.jobs = stateSchema.parse(JSON.parse(readSafe(this.file, MAX_CRON_STATE_BYTES).data.toString("utf8"))).jobs;
    } catch { this.writable = false; log("cron_state_invalid"); }
  }
  get(id: string): CronJobState {
    const state = Object.hasOwn(this.jobs, id) ? this.jobs[id]! : {};
    return { ...state, ...(state.recentSlots ? { recentSlots: [...state.recentSlots] } : {}) };
  }
  prune(activeIds: Set<string>, nowMs: number): void {
    this.activeIds = new Set(activeIds); this.nowMs = nowMs;
    let changed = false;
    for (const id of Object.keys(this.jobs)) {
      if (!activeIds.has(id)) { delete this.jobs[id]; changed = true; continue; }
      const state = this.jobs[id]!;
      if (state.recentSlots) {
        const slots = protectedSlots(state, nowMs);
        if (JSON.stringify(slots) !== JSON.stringify(state.recentSlots)) { state.recentSlots = slots; changed = true; }
      }
    }
    if (changed) this.persist();
  }
  set(id: string, patch: CronJobState): boolean {
    if (this.activeIds && !this.activeIds.has(id)) return false;
    // Authorization is transactional: failed persistence must never grant even in-memory approval.
    if (patch.approvedDigest !== undefined && !this.writable) return false;
    const previous = this.jobs;
    try {
      idSchema.parse(id);
      const next = { ...this.get(id), ...patch };
      if (next.recentSlots) next.recentSlots = protectedSlots(next, this.nowMs);
      this.jobs = { ...this.jobs, [id]: jobStateSchema.parse(next) };
    } catch { this.writable = false; log("cron_state_invalid"); return false; }
    const saved = this.persist();
    if (!saved && patch.approvedDigest !== undefined) this.jobs = previous;
    return saved;
  }
  private persist(): boolean {
    if (!this.writable) return false;
    try {
      // Prune first; never write bytes that a fresh process would refuse to read.
      if (this.activeIds) for (const id of Object.keys(this.jobs)) if (!this.activeIds.has(id)) delete this.jobs[id];
      for (const state of Object.values(this.jobs)) if (state.recentSlots) state.recentSlots = protectedSlots(state, this.nowMs);
      const data = JSON.stringify({ version: 1, jobs: this.jobs }, null, 2) + "\n";
      // Protected slots are authorization-adjacent safety state: fail closed, never trim to fit.
      if (Buffer.byteLength(data) > MAX_CRON_STATE_BYTES) fail();
      writePrivateJson(this.file, data);
      return true;
    } catch { this.writable = false; log("cron_state_invalid"); return false; }
  }
}
export interface CronJobView extends CronJob, CronJobState { pendingDelivery?: PendingCronDeliverySummary; approved: boolean; pendingApproval: boolean; running: boolean; queued: boolean; nextRunAt?: string; expired: boolean; completed: boolean }
export interface CronDeliveryOutcome { delivered: boolean; mayDuplicate: boolean; archived: boolean; topicNotFound?: boolean; cancelled?: boolean }
export interface CronDeliveryContext {
  source: "manual" | "scheduled" | "resend"; sourceChatKey?: string; signal: AbortSignal;
  recoveryNotice?: "interrupted"; textTruncated?: boolean; alreadyArchived?: boolean;
  preExtracted?: { text: string; requests: OutboundFileRequest[]; truncated: number };
  onAttemptStart?: () => void; onOutcome?: (outcome: CronDeliveryOutcome) => void;
}
export type CronDelivery = (job: CronJob, result: IsolatedTaskResult, context: CronDeliveryContext) => Promise<CronRunStatus>;
interface PendingRun { job: CronJob; source: "manual" | "scheduled"; sourceChatKey?: string; controller: AbortController }
export class CronScheduler {
  private schedules: SchedulesStore;
  private state: CronStateStore;
  private deliveries: CronDeliveryStore;
  private resending = new Map<string, { controller: AbortController; done: Promise<void> }>();
  private explicitlyCancelled = new WeakSet<AbortController>();
  private now: () => Date;
  private startedAt: number;
  private timer?: ReturnType<typeof setInterval>;
  private stopped = false;
  private queue: PendingRun[] = [];
  private unapproved = new Map<string, string>();
  private running = new Map<string, { run: PendingRun; done: Promise<void> }>();
  constructor(private config: Pick<Config, "defaultCwd" | "allowedCwdRoots" | "stateFile" | "allowedIds" | "cronEnabled" | "cronMaxConcurrency">,
    private manager: { runIsolatedTask(options: IsolatedTaskOptions): Promise<IsolatedTaskResult> }, private deliver: CronDelivery,
    private options: { now?: () => Date; tickIntervalMs?: number } = {}) {
    this.now = options.now ?? (() => new Date()); this.startedAt = this.now().getTime();
    this.schedules = new SchedulesStore({ ...config, allowedRoots: config.allowedCwdRoots }); this.state = new CronStateStore(config.stateFile);
    this.deliveries = new CronDeliveryStore(config.stateFile, () => this.now().getTime());
    this.readSchedules();
  }
  start(): void {
    if (this.timer || this.stopped) return;
    this.tick(); this.timer = setInterval(() => this.tick(), this.options.tickIntervalMs ?? 15000); this.timer.unref();
  }
  private readSchedules(): SchedulesResult {
    const current = this.schedules.read();
    if (current.kind === "ok") {
      const ids = new Set(current.config.jobs.map(job => job.id));
      this.state.prune(ids, this.now().getTime());
      this.deliveries.prune(ids);
      for (const record of this.deliveries.list()) {
        const state = this.state.get(record.jobId);
        if (this.state.isWritable() && state.lastRunId === record.runId &&
          (state.lastDeliveryStatus === "delivering" || state.lastDeliveryStatus === "pending") && record.deliveryStatus === "uncertain")
          this.state.set(record.jobId, { lastDeliveryStatus: "uncertain", lastStatus: "error" });
      }
      for (const id of this.unapproved.keys()) if (!ids.has(id)) this.unapproved.delete(id);
    }
    return current;
  }
  tick(): void {
    this.deliveries.prune();
    if (this.stopped || !this.config.cronEnabled) return;
    const current = this.readSchedules(); if (current.kind !== "ok") return;
    const now = this.now(), ms = now.getTime();
    if (this.deliveries.isWritable()) for (const record of this.deliveries.list()) {
      if (!record.mayDuplicate && (record.deliveryStatus === "pending" || record.deliveryStatus === "failed") &&
        record.autoRetries < MAX_AUTO_DELIVERY_RETRIES && (!record.nextRetryAt || ms >= Date.parse(record.nextRetryAt)) &&
        !this.busy(record.jobId) && this.validDelivery(record)) {
        const job = current.config.jobs.find(j => j.id === record.jobId);
        if (job) this.startResend(job, record, true);
      }
    }
    for (const job of current.config.jobs) {
      if (!job.enabled) continue;
      const state = this.state.get(job.id), digest = jobDigest(job);
      if (!this.state.isWritable() || state.approvedDigest !== digest) {
        if (this.unapproved.get(job.id) !== digest) log("cron_skipped_unapproved");
        this.unapproved.set(job.id, digest); continue;
      }
      this.unapproved.delete(job.id);
      const slot = job.cron ? slotKeyAt(now, job.timezone) : undefined;
      const due = job.cron ? matchesCron(parseCronExpression(job.cron), now, job.timezone) &&
          !(state.recentSlots ? state.recentSlots.some(value => slotIdentity(value) === cronSlot(job, slot!)) : state.lastTriggeredSlot === slot)
        : job.everyMinutes !== undefined ? ms - (state.lastRunAt ? Date.parse(state.lastRunAt) : this.startedAt) >= job.everyMinutes * 60000
        : state.atCompletedValue !== job.at && ms >= Date.parse(job.at!) && ms - Date.parse(job.at!) <= AT_MISFIRE_GRACE_MS;
      if (!due) continue;
      if (this.busy(job.id)) { log("cron_skipped_busy"); continue; }
      this.enqueue(job, "scheduled", undefined, slot);
    }
  }
  private busy(id: string): boolean { return this.running.has(id) || this.resending.has(id) || this.queue.some(r => r.job.id === id); }
  listJobs(): { enabled: boolean; configStatus: "ok" | "invalid"; jobs: CronJobView[] } {
    const current = this.readSchedules();
    return { enabled: this.config.cronEnabled, configStatus: current.kind, jobs: current.kind === "ok" ? current.config.jobs.map(j => this.view(j)) : [] };
  }
  private view(job: CronJob): CronJobView {
    const state = this.state.get(job.id), now = this.now();
    const approved = this.state.isWritable() && state.approvedDigest === jobDigest(job);
    const completed = !!job.at && state.atCompletedValue === job.at, expired = !!job.at && !completed && now.getTime() - Date.parse(job.at) > AT_MISFIRE_GRACE_MS;
    let next: Date | undefined;
    if (job.enabled && approved && this.config.cronEnabled && !completed && !expired) {
      next = job.cron ? nextCronRun(parseCronExpression(job.cron), now, job.timezone) : job.everyMinutes !== undefined
        ? new Date(Math.max(now.getTime(), (state.lastRunAt ? Date.parse(state.lastRunAt) : this.startedAt) + job.everyMinutes * 60000))
        : new Date(Math.max(now.getTime(), Date.parse(job.at!)));
    }
    const pending = this.deliveries.get(job.id);
    return { ...job, ...state, pendingDelivery: pending ? deliverySummary(pending) : undefined, approved, pendingApproval: job.enabled && !approved, running: this.running.has(job.id) || this.resending.has(job.id), queued: this.queue.some(r => r.job.id === job.id), completed, expired, nextRunAt: next?.toISOString() };
  }
  getJob(id: string): { kind: "ok"; job: CronJobView } | { kind: "missing" | "invalid" } {
    const current = this.readSchedules(); if (current.kind !== "ok") return current;
    const job = current.config.jobs.find(j => j.id === id.toLowerCase());
    return job ? { kind: "ok", job: this.view(job) } : { kind: "missing" };
  }
  approveJob(id: string, expectedDigest: string): { kind: "ok"; job: CronJobView } | { kind: "missing" | "invalid" | "state_invalid" | "digest_mismatch" } {
    const current = this.readSchedules(); if (current.kind !== "ok") return current;
    const job = current.config.jobs.find(j => j.id === id.toLowerCase());
    if (!job) return { kind: "missing" };
    const actual = jobDigest(job);
    if (!/^[a-f0-9]{64}$/i.test(expectedDigest) || actual !== expectedDigest.toLowerCase()) return { kind: "digest_mismatch" };
    const found = { job };
    if (!this.state.isWritable() || !this.state.set(found.job.id, { approvedDigest: actual })) return { kind: "state_invalid" };
    this.unapproved.delete(found.job.id);
    return { kind: "ok", job: this.view(found.job) };
  }
  setJobEnabled(id: string, enabled: boolean): "ok" | "missing" | "invalid" {
    const result = this.schedules.setEnabled(id, enabled);
    if (result === "ok") this.readSchedules();
    return result;
  }
  triggerJob(id: string, sourceChatKey?: string): "started" | "busy" | "missing" | "invalid" | "stopped" {
    if (this.stopped) return "stopped";
    const current = this.getJob(id); if (current.kind !== "ok") return current.kind;
    if (this.busy(current.job.id)) return "busy";
    this.enqueue(current.job, "manual", sourceChatKey); return "started";
  }
  private enqueue(job: CronJob, source: "manual" | "scheduled", sourceChatKey?: string, slot?: string): void {
    const time = this.now().toISOString();
    // Persist acceptance before execution/queueing: restart must not replay accepted cron/at slots.
    const saved = this.state.set(job.id, { lastRunAt: time,
      ...(slot ? { lastTriggeredSlot: slot, recentSlots: [...protectedSlots(this.state.get(job.id), this.now().getTime()), `${Math.floor(Date.parse(time) / 60000)}:${cronSlot(job, slot)}`] } : {}),
      ...(source === "scheduled" && job.at ? { atCompletedAt: time, atCompletedValue: job.at } : {}) });
    if (source === "scheduled" && !saved) return;
    this.queue.push({ job, source, sourceChatKey, controller: new AbortController() }); this.drain();
  }
  private drain(): void {
    while (!this.stopped && this.queue.length && this.running.size < this.config.cronMaxConcurrency) {
      const run = this.queue.shift()!;
      const done = Promise.resolve().then(() => this.execute(run)).finally(() => { this.running.delete(run.job.id); this.drain(); });
      this.running.set(run.job.id, { run, done });
    }
  }
  private async execute(run: PendingRun): Promise<void> {
    const { job, controller } = run; log("cron_run_started");
    const start = this.now().getTime(), runId = randomBytes(8).toString("hex");
    let result: IsolatedTaskResult;
    try { result = await this.manager.runIsolatedTask({ ...job, source: run.source, now: this.now(), signal: controller.signal }); }
    catch { result = { status: controller.signal.aborted ? "cancelled" : "error", text: "", cwd: job.cwd, durationMs: Math.max(0, this.now().getTime() - start) }; }
    const execStatus = controller.signal.aborted ? "cancelled" : result.status;
    this.state.set(job.id, { lastRunId: runId, lastFinishedAt: this.now().toISOString(), lastDurationMs: result.durationMs,
      lastExecStatus: execStatus, lastDeliveryStatus: execStatus === "silent" ? "silent" : execStatus === "cancelled" ? "cancelled" : "pending",
      lastStatus: execStatus, lastDeliveryAt: undefined });
    if (execStatus === "cancelled") { log("cron_run_cancelled"); return; }
    if (execStatus === "silent") {
      // Retain any older undelivered result; a silent heartbeat is not a replacement.
      try { await this.deliver(job, result, { source: run.source, sourceChatKey: run.sourceChatKey, signal: controller.signal }); } catch { /* Best effort manual acknowledgement. */ }
      if (controller.signal.aborted) this.setDeliveryState(job.id, runId, { lastStatus: "cancelled" });
      log("cron_run_silent"); return;
    }
    const record = createPendingDelivery(job, result, runId, run.source, this.now().getTime());
    await this.attemptDelivery(job, result, record, controller, run.source, run.sourceChatKey);
    const status = this.state.get(job.id).lastStatus;
    log(status === "ok" ? "cron_run_completed" : status === "timeout" ? "cron_run_timeout" : status === "cancelled" ? "cron_run_cancelled" : "cron_run_failed");
  }
  private setDeliveryState(id: string, runId: string, patch: CronJobState): void {
    if (this.state.get(id).lastRunId === runId) this.state.set(id, patch);
  }
  private validDelivery(record: PendingCronDelivery): boolean {
    if (!this.config.allowedIds.has(record.chatId)) return false;
    try { validateCwd(record.cwd, this.config.allowedCwdRoots, this.config.stateFile); return true; } catch { return false; }
  }
  private async attemptDelivery(job: CronJob, result: IsolatedTaskResult, record: PendingCronDelivery,
    controller: AbortController, source: CronDeliveryContext["source"], sourceChatKey?: string, preFenced = false): Promise<void> {
    const save = () => {
      // Never resurrect a deleted, expired, evicted or newer record.
      return this.deliveries.get(record.jobId)?.runId === record.runId && this.deliveries.set(record);
    };
    if (!preFenced) {
      record = { ...record, attempts: Math.min(100, record.attempts + 1), lastAttemptAt: this.now().toISOString(),
        deliveryStatus: "delivering", nextRetryAt: undefined };
      // First persistence is already crash-fenced: never leave a replayable pending record on
      // disk if a subsequent write fails but immediate delivery must still proceed.
      // Resends require a durable fence; otherwise a crash could replay an attempted send.
      if (source === "resend") { if (!save()) return; }
      else this.deliveries.set(record);
    }
    this.setDeliveryState(job.id, record.runId, { lastDeliveryStatus: "delivering" });
    let outcome: CronDeliveryOutcome | undefined, attempted = false, returned: CronRunStatus | undefined;
    try {
      returned = await this.deliver(job, result, {
        source, sourceChatKey, signal: controller.signal,
        ...(source === "resend" ? { recoveryNotice: record.mayDuplicate ? "interrupted" as const : undefined,
          alreadyArchived: record.archived, textTruncated: record.textTruncated,
          preExtracted: { text: record.text, requests: record.files ?? [], truncated: record.filesTruncated ?? 0 } } : {}),
        onAttemptStart: () => { attempted = true; },
        onOutcome: value => { outcome = value; },
      });
    } catch { /* Native errors and output never enter logs. */ }
    // Compatibility with injected legacy delivery callbacks, which do not report outcomes.
    outcome ??= { delivered: returned === result.status && !controller.signal.aborted,
      topicNotFound: returned === "topic_not_found", cancelled: returned === "cancelled" || controller.signal.aborted,
      mayDuplicate: attempted || returned !== "topic_not_found", archived: record.archived };
    record.archived ||= outcome.archived;
    record.mayDuplicate ||= outcome.mayDuplicate;
    const cancelled = outcome.cancelled || controller.signal.aborted;
    if (outcome.topicNotFound) {
      this.deliveries.delete(job.id, record.runId);
      this.setDeliveryState(job.id, record.runId, { lastDeliveryStatus: "topic_not_found", lastStatus: "topic_not_found" });
      log("cron_delivery_failed"); return;
    }
    if (cancelled) {
      // Only explicit cancelJob() marks user cancellation; shutdown aborts (including telegram.abortPendingOperations()
      // invoked before scheduler.stop()) must preserve restart recovery semantics.
      record.deliveryStatus = this.explicitlyCancelled.has(controller) ? "cancelled" : record.mayDuplicate ? "uncertain" : "pending";
      record.nextRetryAt = record.deliveryStatus === "pending" ? this.now().toISOString() : undefined;
      save(); this.setDeliveryState(job.id, record.runId, { lastDeliveryStatus: record.deliveryStatus, lastStatus: "cancelled" }); return;
    }
    if (outcome.delivered) {
      this.deliveries.delete(job.id, record.runId);
      this.setDeliveryState(job.id, record.runId, { lastDeliveryStatus: "delivered", lastDeliveryAt: this.now().toISOString(), lastStatus: record.execStatus });
      if (source === "resend") log("cron_delivery_resent");
      return;
    }
    record.deliveryStatus = record.mayDuplicate ? "uncertain" : "failed";
    record.nextRetryAt = !record.mayDuplicate && record.autoRetries < MAX_AUTO_DELIVERY_RETRIES
      ? new Date(this.now().getTime() + AUTO_DELIVERY_RETRY_BACKOFF_MS[record.autoRetries]!).toISOString() : undefined;
    save();
    this.setDeliveryState(job.id, record.runId, { lastDeliveryStatus: record.deliveryStatus, lastStatus: "error" });
    log(record.mayDuplicate ? "cron_delivery_uncertain" : "cron_delivery_failed");
  }
  private startResend(job: CronJob, record: PendingCronDelivery, automatic = false): boolean {
    const fenced: PendingCronDelivery = {
      ...record, attempts: Math.min(100, record.attempts + 1),
      autoRetries: automatic ? record.autoRetries + 1 : record.autoRetries,
      lastAttemptAt: this.now().toISOString(), deliveryStatus: "delivering", nextRetryAt: undefined,
    };
    // Persist the durable delivering fence synchronously before reporting "started" or consuming autoRetries.
    if (this.deliveries.get(fenced.jobId)?.runId !== fenced.runId || !this.deliveries.set(fenced)) return false;
    const controller = new AbortController();
    const target = { ...job, name: fenced.jobName, chatId: fenced.chatId, threadId: fenced.threadId, cwd: fenced.cwd };
    const result: IsolatedTaskResult = { status: fenced.execStatus, text: fenced.text, cwd: fenced.cwd, sessionId: fenced.sessionId, durationMs: 0 };
    const done = Promise.resolve().then(() => this.attemptDelivery(target, result, fenced, controller, "resend", undefined, true))
      .finally(() => { this.resending.delete(job.id); });
    this.resending.set(job.id, { controller, done });
    return true;
  }
  resendDelivery(id: string, expectedRunId?: string): "started" | "busy" | "missing" | "no_pending" | "stale" | "invalid" | "state_invalid" | "stopped" {
    if (this.stopped) return "stopped";
    if (!this.deliveries.isWritable()) return "state_invalid";
    const found = this.getJob(id); if (found.kind !== "ok") return found.kind;
    id = found.job.id;
    if (this.busy(id)) return "busy";
    const record = this.deliveries.get(id);
    if (!this.deliveries.isWritable()) return "state_invalid";
    if (!record) return "no_pending";
    if (expectedRunId !== undefined && expectedRunId !== record.runId) return "stale";
    if (!this.validDelivery(record)) return "invalid";
    return this.startResend(found.job, record) ? "started" : "state_invalid";
  }
  discardDelivery(id: string, expectedRunId?: string): "ok" | "busy" | "missing" | "no_pending" | "stale" | "invalid" | "state_invalid" {
    if (!this.deliveries.isWritable()) return "state_invalid";
    const found = this.getJob(id); if (found.kind !== "ok") return found.kind;
    id = found.job.id;
    if (this.busy(id)) return "busy";
    const record = this.deliveries.get(id);
    if (!this.deliveries.isWritable()) return "state_invalid";
    if (!record) return "no_pending";
    if (expectedRunId !== undefined && expectedRunId !== record.runId) return "stale";
    if (!this.deliveries.delete(id, record.runId)) return "state_invalid";
    log("cron_delivery_discarded"); return "ok";
  }
  cancelJob(id: string): boolean {
    id = id.toLowerCase(); const index = this.queue.findIndex(r => r.job.id === id);
    if (index >= 0) {
      this.queue.splice(index, 1); this.state.set(id, { lastRunId: randomBytes(8).toString("hex"), lastFinishedAt: this.now().toISOString(), lastExecStatus: "cancelled", lastDeliveryStatus: "cancelled", lastStatus: "cancelled", lastDurationMs: 0 });
      log("cron_run_cancelled"); return true;
    }
    const controller = this.running.get(id)?.run.controller ?? this.resending.get(id)?.controller;
    if (!controller) return false;
    this.explicitlyCancelled.add(controller); controller.abort(); return true;
  }
  async stop(timeoutMs = 5000): Promise<void> {
    this.stopped = true; clearInterval(this.timer); this.timer = undefined;
    for (const run of [...this.queue]) this.cancelJob(run.job.id);
    for (const { run } of this.running.values()) run.controller.abort();
    for (const { controller } of this.resending.values()) controller.abort();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([Promise.allSettled([...this.running.values(), ...this.resending.values()].map(r => r.done)), new Promise<void>(resolve => {
        timer = setTimeout(resolve, timeoutMs); timer.unref();
      })]);
    } finally { clearTimeout(timer); }
  }
}
