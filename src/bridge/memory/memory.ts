import { lstatSync, realpathSync, type Stats } from "node:fs";
import { truncateUtf8Lines } from "../../core/utf8.js";
import { hash } from "../../core/canonical-hash.js";
import { resolve } from "node:path";
import { canonicalPath, within } from "../../core/paths.js";
import { isSensitivePath } from "../../policy/sensitive-paths.js";
import { protectedStatePaths, isProtectedStatePath } from "../../policy/state-paths.js";
import { optionalStat, readBoundedFile } from "../../core/safe-fs.js";
import { cleanMemoryText, scanMemory, type MemoryWarning } from "../../core/reference-text.js";
import { MAX_MEMORY_BYTES, MAX_MEMORY_FILE_BYTES } from "../../core/memory-budget.js";

export { cleanMemoryText, scanMemory, type MemoryWarning, MAX_MEMORY_BYTES, MAX_MEMORY_FILE_BYTES };
export const MEMORY_FILENAME = "MEMORY.md";
export interface MemoryOptions { knowledgeRoot?: string; knowledgeSkills?: string[]; knowledgeInbox?: string; rgBinary?: string | null; wandaHome?: string; sharedContextEnabled?: boolean; rosterEnabled?: boolean; defaultCwd: string; allowedRoots: string[]; stateFile: string }
export type LongTermMemory = { kind: "missing" | "skipped" } | {
  kind: "ok"; text: string; bytes: number; limit: number; percent: number; truncated: boolean; warnings?: MemoryWarning[];
};

// Match only explicit end-of-line expiry markers (`· until YYYY-MM-DD` or `(until YYYY-MM-DD)` / `（until YYYY-MM-DD）`),
// never Markdown table pipes `|` or mid-sentence commas.
export const INLINE_UNTIL_RE = /(?:·\s*until\s+(\d{4}-\d{2}-\d{2})|[(\uff08]\s*until\s+(\d{4}-\d{2}-\d{2})\s*[)\uff09])\s*[.。;；!?！？]?\s*$/i;

export function isValidCalendarDate(ymd: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  if (!m) return false;
  const year = Number(m[1]), month = Number(m[2]), day = Number(m[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  return dt.getUTCFullYear() === year && dt.getUTCMonth() === month - 1 && dt.getUTCDate() === day;
}

export function truncateMemory(text: string): string {
  return truncateUtf8Lines(text, MAX_MEMORY_BYTES);
}

export const TOPIC_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
function memoryDirectory(options: MemoryOptions, topics: boolean, dormant = false) {
  const raw = resolve(options.defaultCwd), cwd = realpathSync(raw);
  const active = topics ? resolve(cwd, "memory") : cwd;
  const dir = dormant ? resolve(active, ".dormant") : active;
  const states = protectedStatePaths(options.stateFile);
  const blocked = (path: string) => isSensitivePath(path) || isProtectedStatePath(path, states);
  if (!lstatSync(raw).isDirectory() || !options.allowedRoots.some(root => within(cwd, canonicalPath(root))) ||
      (topics && (dormant ? [active, dir] : [active]).some(p => canonicalPath(p) !== p || optionalStat(p)?.isDirectory() === false)) ||
      [raw, cwd, active, dir].some(blocked)) throw new Error("memory_unavailable");
  return (filename: string) => {
    const path = resolve(dir, filename);
    if (blocked(path)) throw new Error("memory_unavailable");
    return path;
  };
}

/** Resolve policy once per synchronous topic traversal, never across reads or writes. */
export function topicLocations(options: MemoryOptions, dormant = false) {
  const locate = memoryDirectory(options, true, dormant);
  return (topic: string) => {
    if (!TOPIC_NAME_RE.test(topic)) throw new Error("invalid_topic");
    return locate(topic + ".md");
  };
}
export function memoryLocation(options: MemoryOptions, topic?: string) {
  if (topic !== undefined && !TOPIC_NAME_RE.test(topic)) throw new Error("invalid_topic");
  return memoryDirectory(options, topic !== undefined)(topic ? topic + ".md" : MEMORY_FILENAME);
}
export interface RawMemory { data: Buffer; text: string; version: string; exists: boolean; stat?: Stats }
export function readMemoryFile(path: string, singleLink = false): RawMemory {
  if (!optionalStat(path)) return { data: Buffer.alloc(0), text: "", version: "missing", exists: false };
  const { data, stat, canonical } = readBoundedFile(path, MAX_MEMORY_FILE_BYTES, { noFollow: "all", singleLink, rejectBinary: true });
  if (!(stat.mode & 0o444) || canonical !== path) throw new Error("memory_unavailable");
  return { data, stat, text: new TextDecoder("utf8", { fatal: true, ignoreBOM: true }).decode(data), version: hash(data), exists: true };
}
export function loadLongTermMemory(options: MemoryOptions): LongTermMemory {
  try {
    const raw = readMemoryFile(memoryLocation(options)), text = cleanMemoryText(raw.text);
    if (!text) return { kind: "missing" };
    const bytes = Buffer.byteLength(text), truncated = bytes > MAX_MEMORY_BYTES, warnings = scanMemory(raw.text);
    return { kind: "ok", text: truncated ? truncateMemory(text) : text, bytes, limit: MAX_MEMORY_BYTES,
      percent: Math.min(999, Math.round(bytes / MAX_MEMORY_BYTES * 100)), truncated, ...(warnings.length ? { warnings } : {}) };
  } catch { return { kind: "skipped" }; }
}
