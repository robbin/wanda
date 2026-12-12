import { lstatSync, type Stats } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { dirname, resolve } from "node:path";
import { z } from "zod";
import { canonicalPath, validateCwd, within, type Config } from "../../config.js";
import { log } from "../../logger.js";
import { extractOutboundFiles, isSensitivePath } from "../outbound-files.js";
import { CronKvStore, applyCronKvPatch, type CronKvPatch, type CronKvCommitError } from "./kv.js";
import { CronOutputStore } from "./outputs.js";
import { CronBroadcastStore } from "./broadcasts.js";
import { runCronPreflight } from "./preflight.js";
import { protectedStatePaths, isProtectedStatePath } from "../file-safety.js";
import { fail, optionalStat, directories, verifyDirectories, readSafe, atomicWrite, writePrivateJson } from "../secure-json-file.js";
import { isValidTimeZone, matchesCron, nextCronRun, parseCronExpression, slotKeyAt } from "./expr.js";
import { CronDeliveryStore, createPendingDelivery, deliverySummary, MAX_CRON_JOBS, MAX_AUTO_DELIVERY_RETRIES, AUTO_DELIVERY_RETRY_BACKOFF_MS, type PendingCronDelivery, type PendingCronDeliverySummary } from "./delivery.js";
import type { OutboundFileRequest } from "../outbound-files.js";
import type { IsolatedTaskOptions, IsolatedTaskResult } from "../session/manager.js";

export const SCHEDULES_FILENAME = "schedules.json";
export const MAX_SCHEDULES_BYTES = 128 * 1024;
export { MAX_CRON_JOBS } from "./delivery.js";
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
  approvedDigest?: string; recentSlots?: string[]; incident?: CronIncident;
  lastKvError?: CronKvCommitError; lastKvErrorAt?: string;
}
export interface CronOptions {
  knowledgeRoot?: string;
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
  timezone: z.string().refine(isValidTimeZone).optional(), prompt: z.string().trim().min(1).max(16000).optional(),
  chatId: z.number().int().positive().safe().optional(), threadId: z.number().int().positive().safe().optional(),
  cwd: z.string().trim().min(1).optional(), mode: z.enum(["full", "auto", "accept-edits", "default", "plan"]).default("full"),
  model: z.string().trim().min(1).max(120).optional(), effort: z.string().trim().min(1).max(64).optional(),
  timeoutSeconds: z.number().int().min(30).max(3600).default(300), heartbeat: z.boolean().default(false),
  preflight: z.object({
    command: z.string().trim().min(1).max(1024),
    args: z.array(z.string().max(1024).refine(v => !v.includes("\0"))).max(32).optional(),
    timeoutSeconds: z.number().int().min(1).max(120).default(30), noAgent: z.boolean().default(false),
  }).strict().optional(),
  contextFrom: z.array(idSchema).min(1).max(5).optional(), mirrorToSession: z.boolean().optional(),
}).strict().refine(j => !!j.prompt || j.preflight?.noAgent === true)
  .refine(j => !j.contextFrom || (new Set(j.contextFrom).size === j.contextFrom.length && !j.contextFrom.includes(j.id))).refine(j => [j.cron, j.everyMinutes, j.at].filter(v => v !== undefined).length === 1)
  .refine(j => !j.cron || `${j.timezone ?? "local"}|${j.cron}|2000-01-01T00:00`.length <= 512);
const schedulesSchema = z.object({ version: z.literal(1), jobs: z.array(jobSchema).max(MAX_CRON_JOBS) }).strict()
  .refine(c => new Set(c.jobs.map(j => j.id.toLowerCase())).size === c.jobs.length)
  .refine(c => c.jobs.every(j => !j.contextFrom || j.contextFrom.every(id => c.jobs.some(upstream => upstream.id === id))));
export type CronJob = z.infer<typeof jobSchema> & { name: string; chatId: number; cwd: string; prompt: string; approvalScope?: string };
// Fixed field order and normalized schema defaults; enabled deliberately does not revoke approval.
export function jobDigest(job: CronJob): string {
  const fields = ["id", "name", "cron", "everyMinutes", "at", "timezone", "prompt", "chatId", "threadId", "cwd", "mode", "model", "effort", "timeoutSeconds", "heartbeat"] as const;
  const payload: Record<string, unknown> = Object.fromEntries(fields.map(key => [key, job[key] ?? null]));
  // Do not serialize absent new fields (or false mirror): legacy approvals are byte-identical.
  if (job.preflight !== undefined) payload.preflight = {
    command: job.preflight.command, args: job.preflight.args ?? [],
    timeoutSeconds: job.preflight.timeoutSeconds, noAgent: job.preflight.noAgent,
  };
  if (job.contextFrom?.length) payload.contextFrom = job.contextFrom;
  if (job.mirrorToSession === true) payload.mirrorToSession = true;
  // Do not transfer a legacy implicit-full approval across a backend switch.
  if (job.approvalScope) payload.approvalScope = job.approvalScope;
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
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
  constructor(readonly options: CronOptions, private fullApprovalScope?: string) {}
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
      const jobs = parsed.jobs.map((job, index) => {
        if (this.fullApprovalScope && !Object.hasOwn(raw.jobs[index], "mode")) job.mode = "plan";
        const chatId = job.chatId ?? this.options.allowedIds.values().next().value;
        if (!chatId || !this.options.allowedIds.has(chatId)) fail();
        return { ...job, ...(this.fullApprovalScope && job.mode === "full" ? { approvalScope: this.fullApprovalScope } : {}), prompt: job.prompt ?? "", name: job.name ?? job.id, chatId,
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
const incidentSchema = z.object({
  signature: z.string().regex(/^[a-z0-9:_-]{1,64}$/).refine(value => !/\s/.test(value)), firstSeenAt: timestamp, lastSeenAt: timestamp,
  count: z.number().int().positive().safe(), acked: z.boolean(), lastNotifiedAt: timestamp.optional(),
}).strict();
const quotaBackoffSchema = z.object({
  until: timestamp, reason: z.enum(["rate_limited", "overloaded"]),
  consecutive: z.number().int().positive().safe(), updatedAt: timestamp,
}).strict();
export type CronIncident = z.infer<typeof incidentSchema>;
export type CronQuotaBackoff = z.infer<typeof quotaBackoffSchema>;
const jobStateSchema = z.object({
  incident: incidentSchema.optional(),
  lastKvError: z.enum(["budget", "invalid", "state_invalid"]).optional(), lastKvErrorAt: timestamp.optional(),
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
const stateSchema = z.object({ version: z.literal(1), jobs: z.record(idSchema, jobStateSchema), quotaBackoff: quotaBackoffSchema.optional() }).strict();
export class CronStateStore {
  readonly file: string;
  private jobs: Record<string, CronJobState> = Object.create(null);
  private quotaBackoff?: CronQuotaBackoff;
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
      const parsed = stateSchema.parse(JSON.parse(readSafe(this.file, MAX_CRON_STATE_BYTES).data.toString("utf8")));
      this.jobs = parsed.jobs; this.quotaBackoff = parsed.quotaBackoff;
    } catch { this.writable = false; log("cron_state_invalid"); }
  }
  get(id: string): CronJobState {
    const state = Object.hasOwn(this.jobs, id) ? this.jobs[id]! : {};
    return structuredClone(state);
  }
  getQuotaBackoff(): CronQuotaBackoff | undefined { return this.quotaBackoff && { ...this.quotaBackoff }; }
  setQuotaBackoff(backoff: CronQuotaBackoff | undefined): boolean {
    if (!this.writable) return false;
    const parsed = quotaBackoffSchema.optional().safeParse(backoff);
    if (!parsed.success) return false;
    const previous = this.quotaBackoff;
    this.quotaBackoff = parsed.data;
    if (this.persist()) return true;
    this.quotaBackoff = previous; return false;
  }
  clearIncident(id: string): boolean { return !this.get(id).incident || this.set(id, { incident: undefined }); }
  ackIncident(id: string): boolean {
    const incident = this.get(id).incident;
    if (!incident || !this.writable) return false;
    const previous = this.jobs;
    if (!this.set(id, { incident: { ...incident, acked: true } })) { this.jobs = previous; return false; }
    log("cron_incident_acked"); return true;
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
      const next = stateSchema.parse({ version: 1, jobs: this.jobs, quotaBackoff: this.quotaBackoff });
      const data = JSON.stringify(next, null, 2) + "\n";
      // Protected slots are authorization-adjacent safety state: fail closed, never trim to fit.
      if (Buffer.byteLength(data) > MAX_CRON_STATE_BYTES) fail();
      // Refuse to overwrite state corrupted or replaced since construction.
      const current = optionalStat(this.file) ? readSafe(this.file, MAX_CRON_STATE_BYTES) : undefined;
      if (current) stateSchema.parse(JSON.parse(current.data.toString("utf8")));
      writePrivateJson(this.file, data, { stat: current?.stat });
      return true;
    } catch { this.writable = false; log("cron_state_invalid"); return false; }
  }
}
export interface CronJobView extends CronJob, CronJobState {
  kvKeyCount: number; pendingDelivery?: PendingCronDeliverySummary; approved: boolean; pendingApproval: boolean;
  running: boolean; queued: boolean; nextRunAt?: string; expired: boolean; completed: boolean;
  activeKind?: "running" | "delivering" | "queued" | "resending";
  activeStartedAt?: string; activeElapsedMs?: number;
}
export interface CronDeliveryOutcome { messageIds?: number[]; delivered: boolean; mayDuplicate: boolean; archived: boolean; topicNotFound?: boolean; cancelled?: boolean }
export interface CronDeliveryContext {
  runId?: string; incident?: CronIncident; mirrorToSession?: boolean; kvError?: CronKvCommitError;
  source: "manual" | "scheduled" | "resend"; sourceChatKey?: string; signal: AbortSignal;
  recoveryNotice?: "interrupted"; textTruncated?: boolean; alreadyArchived?: boolean;
  preExtracted?: { text: string; requests: OutboundFileRequest[]; truncated: number };
  onAttemptStart?: () => void; onOutcome?: (outcome: CronDeliveryOutcome) => void;
}
export type CronDelivery = (job: CronJob, result: IsolatedTaskResult, context: CronDeliveryContext) => Promise<CronRunStatus>;
interface PendingRun { job: CronJob; source: "manual" | "scheduled"; sourceChatKey?: string; controller: AbortController; queuedAt: string }
export class CronScheduler {
  private schedules: SchedulesStore;
  private state: CronStateStore;
  private deliveries: CronDeliveryStore;
  private kv: CronKvStore;
  private outputs: CronOutputStore;
  readonly broadcasts: CronBroadcastStore;
  private loggedBackoffUntil?: string;
  private quotaGeneration = 0;
  private resending = new Map<string, { controller: AbortController; done: Promise<void>; startedAt: string }>();
  private explicitlyCancelled = new WeakSet<AbortController>();
  private now: () => Date;
  private startedAt: number;
  private timer?: ReturnType<typeof setInterval>;
  private stopped = false;
  private queue: PendingRun[] = [];
  private unapproved = new Map<string, string>();
  private running = new Map<string, { run: PendingRun; done: Promise<void>; runId: string; startedAt: string }>();
  constructor(private config: Pick<Config, "knowledgeRoot" | "defaultCwd" | "allowedCwdRoots" | "stateFile" | "allowedIds" | "cronEnabled" | "cronMaxConcurrency">,
    private manager: { backendCapabilities?(): { requiresApprovedFull: boolean; kind: string }; runIsolatedTask(options: IsolatedTaskOptions): Promise<IsolatedTaskResult> }, private deliver: CronDelivery,
    private options: { now?: () => Date; tickIntervalMs?: number } = {}) {
    this.now = options.now ?? (() => new Date()); this.startedAt = this.now().getTime();
    const caps = manager.backendCapabilities?.();
    this.schedules = new SchedulesStore({ ...config, allowedRoots: config.allowedCwdRoots }, caps?.requiresApprovedFull ? caps.kind : undefined);
    this.state = new CronStateStore(config.stateFile);
    this.deliveries = new CronDeliveryStore(config.stateFile, () => this.now().getTime());
    this.kv = new CronKvStore(config.stateFile);
    this.outputs = new CronOutputStore(config.stateFile);
    this.broadcasts = new CronBroadcastStore(config.stateFile, () => this.now().getTime());
    this.readSchedules();
  }
  start(): void {
    if (this.timer || this.stopped) return;
    this.tick(); this.timer = setInterval(() => this.tick(), this.options.tickIntervalMs ?? 15000); this.timer.unref();
  }
  private readSchedules(kvCounts?: Map<string, number>): SchedulesResult {
    const current = this.schedules.read();
    if (current.kind === "ok") {
      const ids = new Set(current.config.jobs.map(job => job.id));
      this.state.prune(ids, this.now().getTime());
      this.deliveries.prune(ids);
      const counts = this.kv.prune(ids);
      if (kvCounts) for (const [id, count] of counts) kvCounts.set(id, count);
      this.outputs.prune(ids);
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
    this.deliveries.prune(); this.broadcasts.prune();
    if (this.stopped || !this.config.cronEnabled) return;
    const current = this.readSchedules(); if (current.kind !== "ok") return;
    const now = this.now(), ms = now.getTime();
    if (this.deliveries.isWritable()) for (const record of this.deliveries.list()) {
      if (!record.mayDuplicate && (record.deliveryStatus === "pending" || record.deliveryStatus === "failed") &&
        !(record.execStatus !== "ok" && this.state.get(record.jobId).incident?.acked) &&
        record.autoRetries < MAX_AUTO_DELIVERY_RETRIES && (!record.nextRetryAt || ms >= Date.parse(record.nextRetryAt)) &&
        !this.busy(record.jobId) && this.validDelivery(record)) {
        const job = current.config.jobs.find(j => j.id === record.jobId);
        if (job) this.startResend(job, record, true);
      }
    }
    // Resume already accepted work when a quota window expires, even if no new job is due.
    this.drain();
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
      if (this.skipForBackoff(job, "scheduled")) continue;
      if (this.busy(job.id)) { log("cron_skipped_busy"); continue; }
      this.enqueue(job, "scheduled", undefined, slot);
    }
  }
  getJobKv(id: string) { return this.kv.get(id.toLowerCase()); }
  isKvWritable(): boolean { return this.kv.isWritable(); }
  clearJobKv(id: string): boolean { return this.clearJobKvDetailed(id) === "ok"; }
  clearJobKvDetailed(id: string): "ok" | "missing" | "invalid" | "state_invalid" {
    const found = this.getJob(id); if (found.kind !== "ok") return found.kind;
    if (!this.kv.isWritable()) return "state_invalid";
    if (!this.kv.clear(found.job.id)) return "state_invalid";
    return this.state.set(found.job.id, { lastKvError: undefined, lastKvErrorAt: undefined }) ? "ok" : "state_invalid";
  }
  ackIncident(id: string): boolean { return this.ackIncidentDetailed(id) === "ok"; }
  ackIncidentDetailed(id: string, expectedSignature?: string): "ok" | "missing" | "no_incident" | "stale" | "invalid" | "state_invalid" {
    const found = this.getJob(id); if (found.kind !== "ok") return found.kind;
    if (!this.state.isWritable()) return "state_invalid";
    const incident = this.state.get(found.job.id).incident;
    if (!incident) return "no_incident";
    if (expectedSignature !== undefined && expectedSignature !== incident.signature) return "stale";
    return this.state.ackIncident(found.job.id) ? "ok" : "state_invalid";
  }
  getQuotaBackoff(): CronQuotaBackoff | undefined { return this.state.getQuotaBackoff(); }
  private skipForBackoff(job: CronJob, source: "manual" | "scheduled"): boolean {
    const backoff = this.state.getQuotaBackoff();
    if (source !== "scheduled" || job.preflight?.noAgent || !backoff || this.now().getTime() >= Date.parse(backoff.until)) return false;
    if (this.loggedBackoffUntil !== backoff.until) { log("cron_skipped_backoff"); this.loggedBackoffUntil = backoff.until; }
    return true;
  }
  private busy(id: string): boolean { return this.running.has(id) || this.resending.has(id) || this.queue.some(r => r.job.id === id); }
  listJobs(): { enabled: boolean; configStatus: "ok" | "invalid"; jobs: CronJobView[] } {
    const counts = new Map<string, number>(), current = this.readSchedules(counts);
    return { enabled: this.config.cronEnabled, configStatus: current.kind, jobs: current.kind === "ok" ? current.config.jobs.map(j => this.view(j, counts.get(j.id) ?? 0)) : [] };
  }
  private view(job: CronJob, kvCount = this.kv.keyCount(job.id)): CronJobView {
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
    const runningEntry = this.running.get(job.id), resendingEntry = this.resending.get(job.id), queuedEntry = this.queue.find(r => r.job.id === job.id);
    // Persisted statuses may still describe the previous run; only a matching runId belongs to this run.
    const activeKind = runningEntry ? state.lastRunId === runningEntry.runId ? "delivering" : "running"
      : resendingEntry ? "resending" : queuedEntry ? "queued" : undefined;
    const activeStartedAt = runningEntry?.startedAt ?? resendingEntry?.startedAt ?? queuedEntry?.queuedAt;
    const activeElapsedMs = activeStartedAt === undefined ? undefined : Math.max(0, now.getTime() - Date.parse(activeStartedAt));
    return { ...job, ...state, kvKeyCount: kvCount, pendingDelivery: pending ? deliverySummary(pending) : undefined, approved, pendingApproval: job.enabled && !approved, running: this.running.has(job.id) || this.resending.has(job.id), queued: this.queue.some(r => r.job.id === job.id), completed, expired, nextRunAt: next?.toISOString(),
      activeKind, activeStartedAt, activeElapsedMs };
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
    this.queue.push({ job, source, sourceChatKey, controller: new AbortController(), queuedAt: time }); this.drain();
  }
  private drain(): void {
    while (!this.stopped && this.queue.length && this.running.size < this.config.cronMaxConcurrency) {
      // Acceptance (especially atCompletedValue) is already durable. Defer blocked work;
      // never silently drop it, and let manual/script-only work pass a blocked Agent run.
      const index = this.queue.findIndex(run => !this.skipForBackoff(run.job, run.source));
      if (index < 0) return;
      const run = this.queue.splice(index, 1)[0]!;
      const runId = randomBytes(8).toString("hex"), startedAt = this.now().toISOString();
      const done = Promise.resolve().then(() => this.execute(run, runId)).finally(() => { this.running.delete(run.job.id); this.drain(); });
      this.running.set(run.job.id, { run, done, runId, startedAt });
    }
  }
  private async execute(run: PendingRun, runId: string): Promise<void> {
    const { job, controller } = run; log("cron_run_started");
    const start = this.now().getTime();
    let result: IsolatedTaskResult, preflightPatch: CronKvPatch | undefined, agentRan = false;
    let agentQuotaGeneration = this.quotaGeneration;
    let preflightFailed = false;
    const kv = this.kv.get(job.id), upstreamContexts = this.outputs.getMany(job.contextFrom ?? []);
    const scriptResult = (status: IsolatedTaskResult["status"], text = ""): IsolatedTaskResult =>
      ({ status, text, cwd: job.cwd, durationMs: Math.max(0, this.now().getTime() - start) });
    try {
      let preflightContext: string | undefined, agentKv = kv;
      let completed: IsolatedTaskResult | undefined;
      if (job.preflight) {
        const preflight = await runCronPreflight({ config: job.preflight, jobId: job.id, cwd: job.cwd,
          allowedRoots: this.config.allowedCwdRoots, stateFile: this.config.stateFile, source: run.source,
          time: this.now().toISOString(), kv, upstreamContexts, signal: controller.signal });
        if (preflight.outcome === "error" || preflight.outcome === "timeout") {
          preflightFailed = true; log("cron_preflight_failed");
          completed = { ...scriptResult(preflight.outcome), errorKind: preflight.errorKind, errorCode: preflight.errorCode };
        } else if (preflight.outcome === "cancelled") completed = scriptResult("cancelled");
        else {
          preflightPatch = preflight.kvPatch;
          if (preflight.outcome === "silent") { log("cron_preflight_silent"); completed = scriptResult("silent"); }
          else if (preflight.outcome === "ok") completed = scriptResult("ok", preflight.text);
          else {
            preflightContext = preflight.context;
            if (preflightPatch) agentKv = applyCronKvPatch(kv, preflightPatch) ?? kv;
          }
        }
      }
      if (completed) result = completed;
      else {
        agentRan = true; agentQuotaGeneration = this.quotaGeneration;
        const approvedFull = this.manager.backendCapabilities?.().requiresApprovedFull && job.mode === "full" &&
          this.state.isWritable() && this.state.get(job.id).approvedDigest === jobDigest(job);
        result = await this.manager.runIsolatedTask({ ...job, ...(approvedFull ? { approvedFull } : {}), source: run.source, now: this.now(),
          signal: controller.signal, kv: agentKv, preflightContext, upstreamContexts });
      }
    } catch {
      preflightFailed = !!job.preflight && !agentRan;
      if (preflightFailed) log("cron_preflight_failed");
      result = { ...scriptResult(controller.signal.aborted ? "cancelled" : "error"), errorKind: preflightFailed ? "preflight" : "unknown" };
    }
    const execStatus = controller.signal.aborted ? "cancelled" : result.status;
    let kvError: CronKvCommitError | undefined;
    const kvState: Pick<CronJobState, "lastKvError" | "lastKvErrorAt"> = {};
    if (execStatus === "ok" || execStatus === "silent") {
      const patches = [...(preflightPatch ? [preflightPatch] : []), ...(result.kvPatches ?? [])];
      // No updates means no commit/read and no new warning; retain any earlier failure marker.
      if (patches.length > 0) {
        const committed = this.kv.applyPatches(job.id, patches);
        if (!committed.ok) { kvError = committed.reason; log("cron_kv_commit_failed"); }
        kvState.lastKvError = kvError; kvState.lastKvErrorAt = kvError ? this.now().toISOString() : undefined;
      }
      // Script-only health is not evidence that the backend's quota has recovered.
      if (agentRan && agentQuotaGeneration === this.quotaGeneration && this.state.getQuotaBackoff()) this.state.setQuotaBackoff(undefined);
      this.state.clearIncident(job.id);
      if (execStatus === "ok") this.outputs.set(job.id, { runId, finishedAt: this.now().toISOString(),
        text: extractOutboundFiles(result.text).text, truncated: result.text.includes("[output truncated]") });
    }
    let suppressed = false;
    if (execStatus === "error" || execStatus === "timeout") {
      if (agentRan && (result.errorKind === "rate_limited" || result.errorKind === "overloaded")) {
        const previous = this.state.getQuotaBackoff(), reason = result.errorKind;
        const consecutive = previous?.reason === reason ? Math.min(Number.MAX_SAFE_INTEGER, previous.consecutive + 1) : 1;
        const minutes = reason === "rate_limited" ? [5, 15, 30, 60] : [2, 5, 15, 30];
        this.quotaGeneration++;
        this.state.setQuotaBackoff({ reason, consecutive, updatedAt: this.now().toISOString(),
          until: new Date(this.now().getTime() + minutes[Math.min(consecutive - 1, 3)]! * 60_000).toISOString() });
        log("cron_quota_backoff");
      }
      const code = Number.isSafeInteger(result.errorCode) ? ":" + result.errorCode : "";
      const signature = preflightFailed ? execStatus === "timeout" ? "preflight:timeout" : "preflight:exit" + code
        : execStatus === "timeout" ? "agent:timeout" : "agent:" + (result.errorKind ?? "unknown") + code;
      const previous = this.state.get(job.id).incident, same = previous?.signature === signature;
      const time = this.now().toISOString();
      const incident: CronIncident = same ? { ...previous, lastSeenAt: time, count: Math.min(Number.MAX_SAFE_INTEGER, previous.count + 1) }
        : { signature, firstSeenAt: time, lastSeenAt: time, count: 1, acked: false };
      suppressed = run.source === "scheduled" && !!same && (incident.acked ||
        (!!incident.lastNotifiedAt && this.now().getTime() - Date.parse(incident.lastNotifiedAt) < 6 * 60 * 60_000 && incident.count > 1));
      if (!suppressed) incident.lastNotifiedAt = time;
      this.state.set(job.id, { incident });
    }
    this.state.set(job.id, { ...kvState, lastRunId: runId, lastFinishedAt: this.now().toISOString(), lastDurationMs: result.durationMs,
      lastExecStatus: execStatus, lastDeliveryStatus: execStatus === "silent" || suppressed ? "silent" : execStatus === "cancelled" ? "cancelled" : "pending",
      lastStatus: execStatus, lastDeliveryAt: undefined });
    if (execStatus === "cancelled") { log("cron_run_cancelled"); return; }
    if (suppressed) { log("cron_incident_suppressed"); return; }
    if (execStatus === "silent") {
      // Retain any older undelivered result; a silent heartbeat is not a replacement.
      try { await this.deliver(job, result, { source: run.source, sourceChatKey: run.sourceChatKey, signal: controller.signal, runId, mirrorToSession: job.mirrorToSession, kvError }); } catch { /* Best effort manual acknowledgement. */ }
      if (controller.signal.aborted) this.setDeliveryState(job.id, runId, { lastStatus: "cancelled" });
      log("cron_run_silent"); return;
    }
    const record = { ...createPendingDelivery(job, result, runId, run.source, this.now().getTime()), ...(kvError ? { kvError } : {}) };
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
        source, sourceChatKey, signal: controller.signal, runId: record.runId,
        // A stale resend must not present confirmation controls for a newer incident.
        incident: (record.execStatus === "error" || record.execStatus === "timeout") && this.state.get(job.id).lastRunId === record.runId
          ? this.state.get(job.id).incident : undefined,
        mirrorToSession: record.mirrorToSession === true, kvError: record.kvError,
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
    const target = { ...job, name: fenced.jobName, chatId: fenced.chatId, threadId: fenced.threadId, cwd: fenced.cwd, mirrorToSession: fenced.mirrorToSession === true };
    const result: IsolatedTaskResult = { status: fenced.execStatus, text: fenced.text, cwd: fenced.cwd, sessionId: fenced.sessionId, durationMs: 0 };
    const done = Promise.resolve().then(() => this.attemptDelivery(target, result, fenced, controller, "resend", undefined, true))
      .finally(() => { this.resending.delete(job.id); });
    this.resending.set(job.id, { controller, done, startedAt: this.now().toISOString() });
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
