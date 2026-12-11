import { dirname, resolve } from "node:path";
import { canonicalPath } from "../../config.js";
import { log } from "../../logger.js";
import { optionalStat, readSafe, writePrivateJson } from "../secure-json-file.js";

export const CRON_KV_FILENAME = "cron-kv.json";
export const MAX_CRON_KV_BYTES = 256 * 1024;
export const MAX_CRON_KV_JOB_BYTES = 16 * 1024;
export const MAX_CRON_KV_KEYS = 64;
export type KvScalar = string | number | boolean | null;
export type KvValue = KvScalar | KvScalar[];
export interface CronKvPatch { set?: Record<string, KvValue>; del?: string[] }
export type CronKvCommitError = "budget" | "invalid" | "state_invalid";
export type CronKvCommitResult = { ok: true } | { ok: false; reason: CronKvCommitError };
type View = Record<string, KvValue>;
const keyOK = (key: string) => /^[a-zA-Z0-9._:-]{1,64}$/.test(key) && !/\s/.test(key);
const idOK = (id: string) => /^[a-z0-9](?:[a-z0-9_-]{0,46}[a-z0-9])?$/.test(id) && !/\s/.test(id);
const put = <T>(target: Record<string, T>, key: string, value: T): void => {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
};
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const clean = (value: string) => value.toWellFormed().replace(/(?![\n\t])[\p{Cc}\p{Cf}\u034f\u2028\u2029]/gu, "");
function object(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return (proto === null || proto === Object.prototype) && Reflect.ownKeys(value).every(key =>
    typeof key === "string" && Object.hasOwn(Object.getOwnPropertyDescriptor(value, key)!, "value"));
}
function scalar(value: unknown): KvScalar | undefined {
  if (value === null || typeof value === "boolean" || typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") { const text = clean(value); if (Buffer.byteLength(text) <= 4096) return text; }
  return undefined;
}
function kvValue(value: unknown): KvValue | undefined {
  if (!Array.isArray(value)) return scalar(value);
  if (value.length > 200) return undefined;
  const result: KvScalar[] = [];
  for (const item of value) { const parsed = scalar(item); if (parsed === undefined) return undefined; result.push(parsed); }
  return result;
}
function view(value: unknown): View | undefined {
  if (!object(value) || Object.keys(value).length > MAX_CRON_KV_KEYS) return undefined;
  const result: View = {};
  for (const [key, item] of Object.entries(value)) {
    const parsed = kvValue(item);
    if (!keyOK(key) || parsed === undefined) return undefined;
    put(result, key, parsed);
  }
  return bytes(result) <= MAX_CRON_KV_JOB_BYTES ? result : undefined;
}
/** Strict, non-throwing parser shared by directives and tool entry points. */
export function parseCronKvPatch(value: unknown): CronKvPatch | undefined {
  try {
    if (!object(value) || Object.keys(value).some(key => key !== "set" && key !== "del")) return undefined;
    const patch: CronKvPatch = {};
    if (Object.hasOwn(value, "set")) { const set = view(value.set); if (!set) return undefined; patch.set = set; }
    if (Object.hasOwn(value, "del")) {
      if (!Array.isArray(value.del) || value.del.length > MAX_CRON_KV_KEYS || !Array.from(value.del).every(key => typeof key === "string" && keyOK(key))) return undefined;
      patch.del = [...new Set(value.del as string[])];
    }
    return patch;
  } catch { return undefined; }
}
/** Pure merge: delete first, then set. Invalid/over-budget merges leave the input untouched. */
export function applyCronKvPatch(current: View, input: CronKvPatch): View | undefined {
  try {
    const next = view(current), patch = parseCronKvPatch(input);
    if (!next || !patch) return undefined;
    for (const key of patch.del ?? []) delete next[key];
    for (const [key, value] of Object.entries(patch.set ?? {})) put(next, key, Array.isArray(value) ? [...value] : value);
    return view(next);
  } catch { return undefined; }
}
function parseState(value: unknown): Record<string, View> {
  if (!object(value) || Object.keys(value).length !== 2 || value.version !== 1 || !object(value.jobs)) throw new Error("invalid_kv_state");
  const jobs: Record<string, View> = {};
  for (const [id, raw] of Object.entries(value.jobs)) {
    const parsed = view(raw);
    if (!idOK(id) || !parsed || JSON.stringify(raw) !== JSON.stringify(parsed)) throw new Error("invalid_kv_state");
    put(jobs, id, parsed);
  }
  return jobs;
}
export class CronKvStore {
  readonly file: string;
  private jobs: Record<string, View> = {};
  private writable = true;
  private activeIds?: Set<string>;
  constructor(stateFile: string) {
    this.file = resolve(dirname(stateFile), CRON_KV_FILENAME);
    try { if (canonicalPath(this.file) === canonicalPath(stateFile)) throw new Error("state_collision"); this.refresh(); }
    catch { this.invalid(); }
  }
  private invalid(preserveJobs = false): void {
    if (this.writable) log("cron_kv_state_invalid");
    this.writable = false;
    if (!preserveJobs) this.jobs = {};
  }
  private refresh(): boolean {
    if (!this.writable) return false;
    try { this.jobs = optionalStat(this.file) ? parseState(JSON.parse(readSafe(this.file, MAX_CRON_KV_BYTES).data.toString("utf8"))) : {}; return true; }
    catch { this.invalid(); return false; }
  }
  isWritable(): boolean { return this.refresh(); }
  get(id: string): View { this.refresh(); return Object.hasOwn(this.jobs, id) ? structuredClone(this.jobs[id]!) : {}; }
  keyCount(id: string): number { return Object.keys(this.get(id)).length; }
  applyPatch(id: string, patch: CronKvPatch): boolean { return this.applyPatches(id, [patch]).ok; }
  /** One turn is a transaction: no patch becomes durable unless every patch fits. */
  applyPatches(id: string, patches: readonly CronKvPatch[]): CronKvCommitResult {
    if (!this.refresh()) return { ok: false, reason: "state_invalid" };
    if (!idOK(id) || this.activeIds && !this.activeIds.has(id) || !Array.isArray(patches)) return { ok: false, reason: "invalid" };
    let next = Object.hasOwn(this.jobs, id) ? this.jobs[id]! : {};
    for (const input of patches) {
      const patch = parseCronKvPatch(input);
      if (!patch) return { ok: false, reason: "invalid" };
      const merged = applyCronKvPatch(next, patch);
      if (!merged) return { ok: false, reason: "budget" };
      next = merged;
    }
    if (!patches.length) return { ok: true };
    const jobs = { ...this.jobs };
    if (Object.keys(next).length) put(jobs, id, next); else delete jobs[id];
    if (bytes({ version: 1, jobs }) + 1 > MAX_CRON_KV_BYTES) return { ok: false, reason: "budget" };
    return this.persist(jobs) ? { ok: true } : { ok: false, reason: "state_invalid" };
  }
  clear(id: string): boolean {
    if (!this.refresh() || !idOK(id)) return false;
    const next = { ...this.jobs }; delete next[id]; return this.persist(next);
  }
  /** Counts belong to this read only; callers must not reuse them across requests. */
  prune(activeIds: Set<string>): ReadonlyMap<string, number> {
    this.activeIds = new Set(activeIds);
    if (!this.refresh()) return new Map();
    const next = Object.fromEntries(Object.entries(this.jobs).filter(([id]) => activeIds.has(id)));
    if (Object.keys(next).length !== Object.keys(this.jobs).length) this.persist(next);
    return new Map(Object.entries(this.jobs).map(([id, values]) => [id, Object.keys(values).length]));
  }
  private persist(jobs: Record<string, View>): boolean {
    if (!this.writable) return false;
    const data = JSON.stringify({ version: 1, jobs }) + "\n";
    if (Buffer.byteLength(data) > MAX_CRON_KV_BYTES) return false;
    try {
      const current = optionalStat(this.file) ? readSafe(this.file, MAX_CRON_KV_BYTES) : undefined;
      if (current) parseState(JSON.parse(current.data.toString("utf8")));
      writePrivateJson(this.file, data, { stat: current?.stat }); this.jobs = jobs; return true;
    } catch { this.invalid(true); return false; } // Retain the last validated cursor, never a partially merged view.
  }
}

/** Only standalone [[cron-kv: JSON]] lines outside Markdown fences are executable. */
export function extractCronKvDirectives(text: string): { text: string; patches: CronKvPatch[]; invalid: number } {
  const patches: CronKvPatch[] = [], kept: string[] = [];
  let invalid = 0, fence: { char: string; length: number } | undefined;
  for (const raw of text.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    const line = raw.replace(/\r?\n$/, ""), marker = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      kept.push(raw);
      if (marker && marker[1]![0] === fence.char && marker[1]!.length >= fence.length && !marker[2]!.trim()) fence = undefined;
      continue;
    }
    if (marker) { fence = { char: marker[1]![0]!, length: marker[1]!.length }; kept.push(raw); continue; }
    const trimmed = line.trim();
    if (!/^\[\[cron-kv:/i.test(trimmed)) { kept.push(raw); continue; }
    // Locate the first top-level delimiter, ignoring JSON strings and nested arrays.
    // In particular, a trailing [[NO_NOTIFY]] is prose, not part of this directive.
    let depth = 0, quoted = false, escaped = false, end = -1;
    for (let i = trimmed.indexOf(":") + 1; i < trimmed.length; i++) {
      const char = trimmed[i]!;
      if (quoted) {
        if (escaped) escaped = false; else if (char === "\\") escaped = true; else if (char === '"') quoted = false;
        continue;
      }
      if (char === '"') { quoted = true; continue; }
      if (!depth && trimmed.startsWith("]]", i)) { end = i; break; }
      if (char === "{" || char === "[") depth++;
      else if (char === "}" || char === "]") depth = Math.max(0, depth - 1);
    }
    if (end >= 0 && end + 2 !== trimmed.length) { kept.push(raw); continue; }
    const match = /^\[\[cron-kv:\s*(.*)\]\]$/i.exec(trimmed);
    try {
      const patch = match ? parseCronKvPatch(JSON.parse(match[1]!)) : undefined;
      if (patch) patches.push(patch); else invalid++;
    } catch { invalid++; }
  }
  return { text: kept.join(""), patches, invalid };
}
