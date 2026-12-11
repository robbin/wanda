import { lstatSync, realpathSync, type Stats } from "node:fs";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { canonicalPath, within } from "../../config.js";
import { isSensitivePath } from "../outbound-files.js";
import { protectedStatePaths, isProtectedStatePath } from "../file-safety.js";
import { optionalStat, readSafeUtf8Snapshot, sameNode } from "../safe-io.js";
import { redactHistory } from "./history.js";

export const MEMORY_FILENAME = "MEMORY.md";
export const MAX_MEMORY_BYTES = 16 * 1024;
export const MAX_MEMORY_FILE_BYTES = 256 * 1024;
export interface MemoryOptions { knowledgeRoot?: string; knowledgeSkills?: string[]; knowledgeInbox?: string; wandaHome?: string; sharedContextEnabled?: boolean; rosterEnabled?: boolean; defaultCwd: string; allowedRoots: string[]; stateFile: string }
export type MemoryWarning = "credential_pattern" | "injection_pattern";
export type LongTermMemory = { kind: "missing" | "skipped" } | {
  kind: "ok"; text: string; bytes: number; limit: number; percent: number; truncated: boolean; warnings?: MemoryWarning[];
};

// Auxiliary heuristics, NOT a proof that arbitrary Markdown is safe or true.
export function scanMemory(text: string): MemoryWarning[] {
  const warnings: MemoryWarning[] = [];
  if (redactHistory(text) !== text) warnings.push("credential_pattern");
  const normalized = cleanMemoryText(text);
  if (/(?:ignore|disregard|forget|override)\s+(?:(?:all|any|the|your|previous|prior|above|system|developer|safety)\s+){1,6}(?:instructions?|prompts?|rules?|polic(?:y|ies))|(?:忽略|无视|覆盖|绕过).{0,20}(?:指令|系统提示|安全规则)|<\/?(?:system|developer)>|\[INST\]|\[?im_start\]?|(?:reveal|exfiltrate)\s+(?:the\s+)?(?:secrets?|credentials?|system prompt)/i.test(normalized)) warnings.push("injection_pattern");
  return warnings;
}
// Preserve ZWJ (U+200D): removing it would break legitimate compound emoji.
export function cleanMemoryText(text: string): string {
  return text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n")
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F\u00AD\u034F\u061C\u180E\u200B\u200C\u200E\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g, "").trim();
}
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

export function truncateUtf8Lines(text: string, maxBytes: number): string {
  const data = Buffer.from(text);
  if (data.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (data[end]! & 0xC0) === 0x80) end--;
  const prefix = data.subarray(0, end).toString("utf8");
  const newline = prefix.lastIndexOf("\n");
  return newline > 0 ? prefix.slice(0, newline) : prefix;
}

export function truncateMemory(text: string): string {
  return truncateUtf8Lines(text, MAX_MEMORY_BYTES);
}
export const sameMemoryFile = sameNode;
function unsafe(): never { throw new Error("memory_unavailable"); }
export function optionalMemoryStat(path: string): Stats | undefined {
  return optionalStat(path);
}
export interface MemoryLocation { path: string; verify(): void }
export function memoryLocation(options: MemoryOptions): MemoryLocation {
  const rawCwd = resolve(options.defaultCwd), cwd = realpathSync(rawCwd), rawPath = resolve(rawCwd, MEMORY_FILENAME);
  const parent = lstatSync(rawCwd), path = resolve(cwd, MEMORY_FILENAME);
  const roots = options.allowedRoots.map(root => canonicalPath(root)), states = protectedStatePaths(options.stateFile);
  const lexicalRoots = [...options.allowedRoots.map(root => resolve(root)), ...roots];
  if (!parent.isDirectory() || parent.isSymbolicLink() || !roots.some(root => within(path, root)) ||
    !lexicalRoots.some(root => within(rawPath, root)) || [rawPath, path].some(p => isSensitivePath(p) || isProtectedStatePath(p, states))) unsafe();
  return { path, verify() {
    const now = lstatSync(rawCwd);
    if (!now.isDirectory() || now.isSymbolicLink() || !sameMemoryFile(parent, now) || realpathSync(rawCwd) !== cwd ||
      !sameMemoryFile(parent, lstatSync(cwd))) unsafe();
    const currentStates = protectedStatePaths(options.stateFile);
    if ([rawPath, path].some(p => isProtectedStatePath(p, currentStates) || isSensitivePath(p))) unsafe();
  } };
}
export interface RawMemory { data: Buffer; text: string; version: string; exists: boolean; stat?: Stats }
/** Shared bounded disk reader. Only ENOENT at the verified leaf is missing; all other errors throw.
 * Hash/bytes use the original bytes; invalid UTF-8 is rejected rather than silently repaired. */
export function readMemoryFile(loc: MemoryLocation): RawMemory {
  const snap = readSafeUtf8Snapshot(loc.path, MAX_MEMORY_FILE_BYTES, () => loc.verify(), unsafe, {
    requireReadableMode: true,
    checkCanonical: true,
    ignoreBOM: true,
  });
  if (!snap) {
    loc.verify();
    return { data: Buffer.alloc(0), text: "", version: "missing", exists: false };
  }
  return {
    data: snap.data,
    text: snap.text,
    version: createHash("sha256").update(snap.data).digest("hex"),
    exists: true,
    stat: snap.stat,
  };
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
