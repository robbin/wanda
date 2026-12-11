import { dirname, resolve } from "node:path";
import { z } from "zod";
import { canonicalPath } from "../../config.js";
import { log, redact } from "../../logger.js";
import { redactHistory } from "../memory/history.js";
import { extractOutboundFiles } from "../outbound-files.js";
import { optionalStat, readSafe, writePrivateJson } from "../secure-json-file.js";
import type { CronJob } from "./scheduler.js";
import type { IsolatedTaskResult } from "../session/manager.js";

export const CRON_DELIVERIES_FILENAME = "cron-deliveries.json";
export const MAX_CRON_JOBS = 50;
export const MAX_CRON_DELIVERIES_BYTES = 512 * 1024;
export const MAX_CRON_DELIVERY_TEXT_BYTES = 64 * 1024;
export const CRON_DELIVERY_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_AUTO_DELIVERY_RETRIES = 2;
export const AUTO_DELIVERY_RETRY_BACKOFF_MS = [60_000, 300_000] as const;
const id = z.string().regex(/^[a-z0-9](?:[a-z0-9_-]{0,46}[a-z0-9])?$/);
const timestamp = z.string().datetime({ offset: true });
const recordSchema = z.object({
  runId: z.string().regex(/^[a-f0-9]{16}$/), jobId: id, jobName: z.string().min(1).max(80),
  source: z.enum(["manual", "scheduled"]), execStatus: z.enum(["ok", "timeout", "error"]),
  deliveryStatus: z.enum(["pending", "delivering", "failed", "uncertain", "cancelled"]),
  mayDuplicate: z.boolean(), archived: z.boolean(), createdAt: timestamp, expiresAt: timestamp,
  lastAttemptAt: timestamp.optional(), nextRetryAt: timestamp.optional(),
  attempts: z.number().int().min(0).max(100), autoRetries: z.number().int().min(0).max(MAX_AUTO_DELIVERY_RETRIES),
  chatId: z.number().int().positive().safe(), threadId: z.number().int().positive().safe().optional(),
  cwd: z.string().min(1).max(4096), sessionId: z.string().max(1024).optional(),
  text: z.string().refine(value => value.isWellFormed() && Buffer.byteLength(value) <= MAX_CRON_DELIVERY_TEXT_BYTES),
  textTruncated: z.boolean().optional(), mirrorToSession: z.boolean().optional(),
  kvError: z.enum(["budget", "invalid", "state_invalid"]).optional(),
  files: z.array(z.object({ rawPath: z.string().min(1).max(4096), caption: z.string().max(1024).optional() }).strict()).max(10).optional(),
  filesTruncated: z.number().int().nonnegative().safe().optional(),
}).strict().refine(r => Date.parse(r.expiresAt) > Date.parse(r.createdAt) && Date.parse(r.expiresAt) - Date.parse(r.createdAt) <= CRON_DELIVERY_TTL_MS);
const schema = z.object({ version: z.literal(1), deliveries: z.record(id, recordSchema) }).strict()
  .refine(s => Object.keys(s.deliveries).length <= MAX_CRON_JOBS && Object.entries(s.deliveries).every(([id, r]) => id === r.jobId));
export type PendingCronDelivery = z.infer<typeof recordSchema>;
export interface PendingCronDeliverySummary {
  runId: string; execStatus: PendingCronDelivery["execStatus"]; deliveryStatus: PendingCronDelivery["deliveryStatus"];
  mayDuplicate: boolean; attempts: number; createdAt: string; expiresAt: string; fileCount: number;
  textTruncated: boolean; preview: string;
}
export function deliverySummary(r: PendingCronDelivery): PendingCronDeliverySummary {
  // Redact before shortening: truncation must not hide the credential's recognizable suffix.
  const preview = redact(redactHistory(r.text)).replace(/(^|[\s"'(\[=:])(?:~\/|\/|[A-Za-z]:\\)[^\s"'<>)\]]+/g, "$1[path hidden]")
    .replace(/(?!\u200D)[\p{Cc}\p{Cf}\u034F\u2028\u2029]/gu, " ").slice(0, 160);
  return { runId: r.runId, execStatus: r.execStatus, deliveryStatus: r.deliveryStatus, mayDuplicate: r.mayDuplicate,
    attempts: r.attempts, createdAt: r.createdAt, expiresAt: r.expiresAt, fileCount: r.files?.length ?? 0,
    textTruncated: !!r.textTruncated, preview };
}
export function createPendingDelivery(job: CronJob, result: IsolatedTaskResult, runId: string,
  source: "manual" | "scheduled", nowMs: number): PendingCronDelivery {
  if (result.status === "silent" || result.status === "cancelled") throw new Error("invalid_delivery_status");
  // Extract before bounding text, so even a directive at the very end survives.
  // Never persist raw partial output for timeout/error runs, which only deliver sanitized notices.
  const extracted = result.status === "ok" ? extractOutboundFiles(result.text) : { text: "", requests: [], truncated: 0 };
  const clean = extracted.text.toWellFormed().replace(/(?![\n\t\u200D])[\p{Cc}\p{Cf}\u034F\u2028\u2029]/gu, "");
  let text = "", bytes = 0;
  for (const ch of clean) {
    const size = Buffer.byteLength(ch);
    if (bytes + size > MAX_CRON_DELIVERY_TEXT_BYTES) break;
    text += ch; bytes += size;
  }
  const files = extracted.requests.filter(r => r.rawPath.length <= 4096 && (r.caption?.length ?? 0) <= 1024);
  return { runId, jobId: job.id, jobName: job.name, source, execStatus: result.status,
    deliveryStatus: "pending", mayDuplicate: false, archived: false, createdAt: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + CRON_DELIVERY_TTL_MS).toISOString(), attempts: 0, autoRetries: 0,
    chatId: job.chatId, threadId: job.threadId, cwd: result.cwd, mirrorToSession: job.mirrorToSession === true,
    sessionId: result.sessionId && result.sessionId.length <= 1024 ? result.sessionId : undefined, text,
    textTruncated: text.length !== clean.length, files, filesTruncated: extracted.truncated + extracted.requests.length - files.length };
}

export class CronDeliveryStore {
  readonly file: string;
  private records: Record<string, PendingCronDelivery> = Object.create(null);
  private writable = true;
  private activeIds?: Set<string>;
  constructor(stateFile: string, private now: () => number = Date.now) {
    this.file = resolve(dirname(stateFile), CRON_DELIVERIES_FILENAME);
    try {
      if (canonicalPath(this.file) === canonicalPath(stateFile)) throw new Error("state_collision");
      if (!optionalStat(this.file)) return;
      this.records = schema.parse(JSON.parse(readSafe(this.file, MAX_CRON_DELIVERIES_BYTES).data.toString("utf8"))).deliveries;
      let changed = this.clean();
      for (const r of Object.values(this.records)) if (r.deliveryStatus === "delivering") {
        r.deliveryStatus = "uncertain"; r.mayDuplicate = true; delete r.nextRetryAt; changed = true;
      }
      if (changed) this.persist(this.records);
    } catch { this.invalid(); }
  }
  private invalid(): void { this.writable = false; this.records = Object.create(null); log("cron_delivery_state_invalid"); }
  isWritable(): boolean { return this.writable; }
  private clean(): boolean {
    let changed = false;
    for (const [id, r] of Object.entries(this.records)) if (Date.parse(r.expiresAt) <= this.now() || (this.activeIds && !this.activeIds.has(id))) {
      delete this.records[id]; changed = true;
    }
    return changed;
  }
  prune(activeIds?: Set<string>): void {
    if (activeIds) this.activeIds = new Set(activeIds);
    if (this.clean()) this.persist(this.records);
  }
  get(id: string): PendingCronDelivery | undefined {
    this.prune();
    return Object.hasOwn(this.records, id) ? structuredClone(this.records[id]) : undefined;
  }
  list(): PendingCronDelivery[] { this.prune(); return structuredClone(Object.values(this.records)); }
  set(record: PendingCronDelivery): boolean {
    this.prune();
    if (!this.writable || (this.activeIds && !this.activeIds.has(record.jobId)) || Date.parse(record.expiresAt) <= this.now()) return false;
    const parsed = recordSchema.safeParse(record);
    // An uncacheable result must not poison the store or prevent immediate delivery.
    if (!parsed.success) return false;
    const next = { ...this.records, [record.jobId]: parsed.data };
    const encode = () => JSON.stringify({ version: 1, deliveries: next }) + "\n";
    const older = Object.values(next).filter(r => r.jobId !== record.jobId).sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
    while ((Buffer.byteLength(encode()) > MAX_CRON_DELIVERIES_BYTES || Object.keys(next).length > MAX_CRON_JOBS) && older.length) delete next[older.shift()!.jobId];
    if (Buffer.byteLength(encode()) > MAX_CRON_DELIVERIES_BYTES) return false;
    return this.persist(next);
  }
  delete(id: string, runId: string): boolean {
    this.prune();
    if (!this.writable || this.records[id]?.runId !== runId) return false;
    const next = { ...this.records }; delete next[id];
    return this.persist(next);
  }
  private persist(next: Record<string, PendingCronDelivery>): boolean {
    if (!this.writable) return false;
    try {
      schema.parse({ version: 1, deliveries: next });
      const data = JSON.stringify({ version: 1, deliveries: next }) + "\n";
      if (Buffer.byteLength(data) > MAX_CRON_DELIVERIES_BYTES) return false;
      // Revalidate the current file too: do not overwrite externally corrupted/replaced state.
      if (optionalStat(this.file)) schema.parse(JSON.parse(readSafe(this.file, MAX_CRON_DELIVERIES_BYTES).data.toString("utf8")));
      writePrivateJson(this.file, data); this.records = next; return true;
    } catch { this.invalid(); return false; }
  }
}
