import { dirname, resolve } from "node:path";
import { z } from "zod";
import { canonicalPath } from "../../config.js";
import { log } from "../../logger.js";
import { MAX_CRON_JOBS } from "./delivery.js";
import { optionalStat, readSafe, writePrivateJson } from "../secure-json-file.js";
import type { CronExecStatus } from "./scheduler.js";

export const CRON_OUTPUTS_FILENAME = "cron-outputs.json";
export const MAX_CRON_OUTPUTS_BYTES = 512 * 1024;
export const MAX_CRON_OUTPUT_TEXT_BYTES = 16 * 1024;
export { MAX_CRON_JOBS } from "./delivery.js";
export interface CronOutputRecord { runId: string; finishedAt: string; text: string; truncated: boolean }
export type CronOutputInput = Omit<CronOutputRecord, "truncated"> & { truncated?: boolean; execStatus?: CronExecStatus };
const id = z.string().regex(/^[a-z0-9](?:[a-z0-9_-]{0,46}[a-z0-9])?$/)
  .refine(value => !/\s/.test(value));
const clean = (value: string) => value.toWellFormed().replace(/(?![\n\t])[\p{Cc}\p{Cf}\u034f\u2028\u2029]/gu, "");
const recordSchema = z.object({
  runId: z.string().length(16).regex(/^[a-f0-9]{16}$/), finishedAt: z.string().datetime({ offset: true }),
  text: z.string().refine(value => !!value.trim() && clean(value) === value && Buffer.byteLength(value) <= MAX_CRON_OUTPUT_TEXT_BYTES),
  truncated: z.boolean(),
}).strict();
const schema = z.object({ version: z.literal(1), outputs: z.record(id, recordSchema) }).strict()
  .refine(value => Object.keys(value.outputs).length <= MAX_CRON_JOBS);
function bounded(text: string): string {
  let result = "", bytes = 0;
  for (const char of text) { const size = Buffer.byteLength(char); if (bytes + size > MAX_CRON_OUTPUT_TEXT_BYTES) break; result += char; bytes += size; }
  return result;
}
export class CronOutputStore {
  readonly file: string;
  private outputs: Record<string, CronOutputRecord> = {};
  private writable = true;
  private activeIds?: Set<string>;
  constructor(stateFile: string) {
    this.file = resolve(dirname(stateFile), CRON_OUTPUTS_FILENAME);
    try { if (canonicalPath(this.file) === canonicalPath(stateFile)) throw new Error("state_collision"); this.refresh(); }
    catch { this.invalid(); }
  }
  private invalid(): void { if (this.writable) log("cron_output_state_invalid"); this.writable = false; this.outputs = {}; }
  private refresh(): boolean {
    if (!this.writable) return false;
    try { this.outputs = optionalStat(this.file) ? schema.parse(JSON.parse(readSafe(this.file, MAX_CRON_OUTPUTS_BYTES).data.toString("utf8"))).outputs : {}; return true; }
    catch { this.invalid(); return false; }
  }
  isWritable(): boolean { return this.refresh(); }
  get(jobId: string): CronOutputRecord | undefined {
    this.refresh(); return Object.hasOwn(this.outputs, jobId) ? { ...this.outputs[jobId]! } : undefined;
  }
  getMany(jobIds: string[]): Array<CronOutputRecord & { id: string }> {
    this.refresh();
    return jobIds.flatMap(id => Object.hasOwn(this.outputs, id) ? [{ id, ...this.outputs[id]! }] : []);
  }
  set(jobId: string, record: CronOutputInput): boolean {
    if (!this.refresh() || !id.safeParse(jobId).success || this.activeIds && !this.activeIds.has(jobId) ||
      !record || record.execStatus !== undefined && record.execStatus !== "ok" || typeof record.text !== "string") return false;
    const sanitized = clean(record.text), text = bounded(sanitized);
    const parsed = recordSchema.safeParse({ runId: record.runId, finishedAt: record.finishedAt, text,
      truncated: record.truncated === true || text !== sanitized });
    if (!parsed.success) return false;
    const next = { ...this.outputs, [jobId]: parsed.data };
    const encode = () => JSON.stringify({ version: 1, outputs: next }) + "\n";
    const older = Object.keys(next).filter(id => id !== jobId).sort((a, b) => Date.parse(next[a]!.finishedAt) - Date.parse(next[b]!.finishedAt));
    while ((Object.keys(next).length > MAX_CRON_JOBS || Buffer.byteLength(encode()) > MAX_CRON_OUTPUTS_BYTES) && older.length) delete next[older.shift()!];
    return this.persist(next);
  }
  prune(activeIds: Set<string>): void {
    this.activeIds = new Set(activeIds);
    if (!this.refresh()) return;
    const next = Object.fromEntries(Object.entries(this.outputs).filter(([id]) => activeIds.has(id)));
    if (Object.keys(next).length !== Object.keys(this.outputs).length) this.persist(next);
  }
  private persist(outputs: Record<string, CronOutputRecord>): boolean {
    if (!this.writable) return false;
    const data = JSON.stringify({ version: 1, outputs }) + "\n";
    if (Buffer.byteLength(data) > MAX_CRON_OUTPUTS_BYTES) return false;
    try {
      const current = optionalStat(this.file) ? readSafe(this.file, MAX_CRON_OUTPUTS_BYTES) : undefined;
      if (current) schema.parse(JSON.parse(current.data.toString("utf8")));
      writePrivateJson(this.file, data, { stat: current?.stat }); this.outputs = outputs; return true;
    } catch { this.invalid(); return false; }
  }
}
