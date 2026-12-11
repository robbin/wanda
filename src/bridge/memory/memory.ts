import { constants, closeSync, fstatSync, lstatSync, openSync, realpathSync, type Stats } from "node:fs";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { canonicalPath, within } from "../../config.js";
import { isSensitivePath } from "../outbound-files.js";
import { protectedStatePaths, isProtectedStatePath, readFdBounded } from "../file-safety.js";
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
export function truncateMemory(text: string): string {
  const data = Buffer.from(text);
  if (data.length <= MAX_MEMORY_BYTES) return text;
  let end = MAX_MEMORY_BYTES;
  while (end > 0 && (data[end]! & 0xC0) === 0x80) end--;
  const prefix = data.subarray(0, end).toString("utf8");
  const newline = prefix.lastIndexOf("\n");
  return newline > 0 ? prefix.slice(0, newline) : prefix;
}
export function sameMemoryFile(a: Stats, b: Stats): boolean { return a.dev === b.dev && a.ino === b.ino; }
function unsafe(): never { throw new Error("memory_unavailable"); }
export function optionalMemoryStat(path: string): Stats | undefined {
  try { return lstatSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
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
  loc.verify();
  const before = optionalMemoryStat(loc.path);
  if (!before) { loc.verify(); return { data: Buffer.alloc(0), text: "", version: "missing", exists: false }; }
  if (!before.isFile() || before.nlink !== 1 || before.size > MAX_MEMORY_FILE_BYTES || !(before.mode & 0o444)) unsafe();
  let fd: number | undefined;
  try {
    fd = openSync(loc.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const verify = (): Stats => {
      loc.verify();
      const stat = fstatSync(fd!), after = lstatSync(loc.path);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_MEMORY_FILE_BYTES || !(stat.mode & 0o444) ||
        !after.isFile() || after.nlink !== 1 || !sameMemoryFile(before, stat) || !sameMemoryFile(stat, after) || realpathSync(loc.path) !== loc.path) unsafe();
      return stat;
    };
    const stat = verify(), data = readFdBounded(fd, MAX_MEMORY_FILE_BYTES), after = verify();
    if (data.includes(0) || stat.size !== data.length || stat.size !== after.size || stat.mtimeMs !== after.mtimeMs || stat.ctimeMs !== after.ctimeMs) unsafe();
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
    return { data, text, version: createHash("sha256").update(data).digest("hex"), exists: true, stat: after };
  } finally { if (fd !== undefined) closeSync(fd); }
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
