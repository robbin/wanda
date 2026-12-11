import { getOwnProcessFingerprint } from "../../ops/process-fingerprint.js";
import { constants, closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { dirname, resolve } from "node:path";
import { canonicalPath, within } from "../../config.js";
import { redactHistory } from "./history.js";
import { MAX_MEMORY_BYTES, MAX_MEMORY_FILE_BYTES, memoryLocation, optionalMemoryStat, readMemoryFile, sameMemoryFile,
  scanMemory, truncateMemory, type MemoryOptions, type MemoryWarning, type RawMemory } from "./memory.js";

export type MemoryOperation = { op: "add"; text: string } | { op: "patch"; oldText: string; text: string } | { op: "remove"; oldText: string };
export type MemoryWriteInput = { expectedVersion: string } & (MemoryOperation | { op: "batch"; operations: MemoryOperation[] });
export interface MemoryFailure {
  kind: "error"; error: string; message: string; version?: string; candidates?: string[]; warnings?: MemoryWarning[]; stopRetry?: boolean;
}
export interface MemoryReadResult {
  kind: "ok"; text: string; bytes: number; limit: number; percent: number; truncated: boolean; exists: boolean; version: string; warnings?: MemoryWarning[];
}
export interface MemoryWriteResult { kind: "ok"; version: string; bytes: number; limit: number; percent: number; exists: true }
function failure(error: string, message: string, extra: Partial<MemoryFailure> = {}): MemoryFailure { return { kind: "error", error, message, ...extra }; }
function metrics(bytes: number) { return { bytes, limit: MAX_MEMORY_BYTES, percent: Math.round(bytes / MAX_MEMORY_BYTES * 100) }; }
export function memoryRead(options: MemoryOptions): MemoryReadResult | MemoryFailure {
  try {
    const raw = readMemoryFile(memoryLocation(options)), warnings = scanMemory(raw.text);
    return { kind: "ok", text: truncateMemory(raw.text), ...metrics(raw.data.length), truncated: raw.data.length > MAX_MEMORY_BYTES,
      exists: raw.exists, version: raw.version, ...(warnings.length ? { warnings } : {}) };
  } catch { return failure("unavailable", "Memory could not be read safely; no file was changed."); }
}
function object(v: unknown): v is Record<string, unknown> { return !!v && typeof v === "object" && !Array.isArray(v); }
function keys(v: Record<string, unknown>, allowed: string[]): boolean { return Object.keys(v).every(k => allowed.includes(k)); }
function validText(v: unknown, nonempty = false): v is string {
  return typeof v === "string" && (!nonempty || v.length > 0) && v.isWellFormed() && !v.includes("\0") && Buffer.byteLength(v) <= MAX_MEMORY_FILE_BYTES;
}
function operation(v: unknown, top = false): v is MemoryOperation {
  if (!object(v)) return false;
  const base = ["op", ...(top ? ["expectedVersion"] : [])];
  if (v.op === "add") return keys(v, [...base, "text"]) && validText(v.text, true);
  if (v.op === "patch") return keys(v, [...base, "oldText", "text"]) && validText(v.oldText, true) && validText(v.text);
  return v.op === "remove" && keys(v, [...base, "oldText"]) && validText(v.oldText, true);
}
export function validMemoryWrite(v: unknown): v is MemoryWriteInput {
  if (!object(v) || typeof v.expectedVersion !== "string" || !/^(?:missing|[a-f0-9]{64})$/.test(v.expectedVersion)) return false;
  if (v.op !== "batch") return operation(v, true);
  return keys(v, ["expectedVersion", "op", "operations"]) && Array.isArray(v.operations) && v.operations.length > 0 && v.operations.length <= 32 && v.operations.every(o => operation(o));
}
// Redact the WHOLE source before clipping, so a clipped credential cannot evade redaction.
function candidates(text: string): string[] {
  return redactHistory(text).split(/\r?\n/).filter(line => line.trim()).slice(0, 3)
    .map(line => scanMemory(line).includes("injection_pattern") ? "[unsafe reference omitted]" : Array.from(line).slice(0, 160).join(""));
}
const LOCK_WAIT_MS = 400;
/** Conservative stale-lock policy: never unlink someone else's lock, even for a dead PID.
 * PID reuse, partial metadata and remote filesystems make automatic reclamation ambiguous.
 * An operator must confirm no writer is active before removing a leftover lock. */
function acquireLock(options: MemoryOptions): { release(): void; verify(): void } {
  const rawDir = resolve(dirname(options.stateFile)), expectedDir = canonicalPath(rawDir), cwd = canonicalPath(options.defaultCwd);
  if (within(expectedDir, cwd)) throw new Error("lock_unavailable");
  mkdirSync(rawDir, { recursive: true, mode: 0o700 });
  const dir = realpathSync(rawDir), parent = lstatSync(rawDir);
  if (dir !== expectedDir || !parent.isDirectory() || parent.isSymbolicLink()) throw new Error("lock_unavailable");
  const path = resolve(dir, "memory.lock"), deadline = performance.now() + LOCK_WAIT_MS;
  const verifyParent = () => {
    const stat = lstatSync(rawDir);
    if (!stat.isDirectory() || stat.isSymbolicLink() || !sameMemoryFile(parent, stat) || realpathSync(rawDir) !== dir) throw new Error("lock_unavailable");
  };
  while (true) {
    verifyParent();
    let fd: number;
    try { fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw new Error("lock_unavailable");
      if (performance.now() >= deadline) throw new Error("lock_timeout");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      continue;
    }
    let own;
    try { own = fstatSync(fd); }
    catch (error) { closeSync(fd); throw error; } // Unknown identity: leave the lock for conservative operator recovery.
    const release = () => {
      try { verifyParent(); const current = optionalMemoryStat(path); if (current?.isFile() && current.nlink === 1 && sameMemoryFile(current, own)) unlinkSync(path); }
      catch { /* Never remove a changed lock or expose native errors. */ }
    };
    try {
      verifyParent();
      const current = lstatSync(path);
      if (!own.isFile() || own.nlink !== 1 || !current.isFile() || current.nlink !== 1 || !sameMemoryFile(current, own)) throw new Error("lock_unavailable");
      writeFileSync(fd, JSON.stringify({ pid: process.pid, startTime: getOwnProcessFingerprint()?.startTime, createdAt: new Date().toISOString() }) + "\n"); fsyncSync(fd);
    } catch (error) { release(); throw error; }
    finally { closeSync(fd); }
    return { release, verify() {
      verifyParent(); const current = lstatSync(path);
      if (!current.isFile() || current.nlink !== 1 || !sameMemoryFile(current, own)) throw new Error("lock_unavailable");
    } };
  }
}
/** Pure preview shared by manual review and the cooperative writer. No disk side effects. */
export function previewMemoryWrite(original: string, input: MemoryWriteInput): { kind: "ok"; text: string } | MemoryFailure {
  let text = original;
  for (const op of input.op === "batch" ? input.operations : [input]) {
    if (op.op === "add") text += op.text;
    else {
      const at = text.indexOf(op.oldText);
      if (at < 0 || text.indexOf(op.oldText, at + 1) >= 0)
        return failure(at < 0 ? "no_match" : "multiple_matches", "oldText must match exactly once. Candidates are read-only references, not replacements.", { candidates: candidates(text) });
      text = text.slice(0, at) + (op.op === "patch" ? op.text : "") + text.slice(at + op.oldText.length);
    }
    if (Buffer.byteLength(text) > MAX_MEMORY_FILE_BYTES * 2) return failure("budget", "Intermediate batch exceeds the safety budget.");
  }
  if (!text.isWellFormed()) return failure("invalid_text", "An operation would split a Unicode character.");
  const warnings = scanMemory(text), bytes = Buffer.byteLength(text), originalBytes = Buffer.byteLength(original);
  if (warnings.length) return failure("unsafe_content", "Memory safety scan rejected the result; sensitive content is not echoed.", { warnings });
  if (bytes > MAX_MEMORY_BYTES && (originalBytes <= MAX_MEMORY_BYTES || bytes >= originalBytes))
    return failure("budget", "Memory must fit 16 KiB; an already oversized file must strictly shrink.");
  return { kind: "ok", text };
}
function unchanged(a: RawMemory, b: RawMemory): boolean {
  return a.version === b.version && a.exists === b.exists && (!a.stat || !!b.stat && sameMemoryFile(a.stat, b.stat));
}
/** Cooperative serial writes + optimistic hash checking, NOT an OS sandbox. Native editors
 * can bypass the lock; the final re-read narrows but cannot eliminate the pre-rename race. */
export function memoryWrite(options: MemoryOptions, input: unknown): MemoryWriteResult | MemoryFailure {
  if (!validMemoryWrite(input)) return failure("invalid_input", "Use expectedVersion and exact add/patch/remove or a nonempty batch (maximum 32 operations).");
  let release: (() => void) | undefined, temp: string | undefined, tempFd: number | undefined;
  let cleanupTemp: (() => void) | undefined;
  try {
    const loc = memoryLocation(options); // Fail before creating state for an invalid brain.
    const lock = acquireLock(options); release = lock.release;
    const raw = readMemoryFile(loc);
    if (raw.version !== input.expectedVersion) return failure("conflict", "Memory changed. Read again and review before retrying.", { version: raw.version });
    const preview = previewMemoryWrite(raw.text, input);
    if (preview.kind === "error") return { ...preview, version: raw.version };
    const data = Buffer.from(preview.text);
    loc.verify();
    temp = loc.path + ".tmp-" + randomUUID();
    tempFd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    const own = fstatSync(tempFd), tempPath = temp;
    const verifyTemp = () => {
      loc.verify(); const current = lstatSync(tempPath);
      if (!own.isFile() || own.nlink !== 1 || !current.isFile() || current.nlink !== 1 || !sameMemoryFile(current, own)) throw new Error("memory_unavailable");
    };
    cleanupTemp = () => { try { verifyTemp(); unlinkSync(tempPath); } catch { /* Never unlink a replacement. */ } };
    verifyTemp(); lock.verify();
    writeFileSync(tempFd, data); fsyncSync(tempFd); verifyTemp();
    const latest = readMemoryFile(loc);
    if (!unchanged(raw, latest)) return failure("conflict", "Memory changed before replacement. Read again and review before retrying.", { version: latest.version });
    loc.verify(); verifyTemp(); lock.verify();
    renameSync(temp, loc.path); cleanupTemp = undefined;
    // fsync above ensures complete file data before rename. No cross-filesystem rename.
    return { kind: "ok", version: createHash("sha256").update(data).digest("hex"), ...metrics(data.length), exists: true };
  } catch (error) {
    const code = (error as Error).message;
    return code === "lock_timeout" ? failure("lock_timeout", "Memory lock busy; retry later. For a leftover lock, an operator must confirm no writer is active before removing memory.lock; no TTL takeover.")
      : failure("unavailable", "Memory could not be safely locked, read or replaced; no overwrite was attempted on an unreadable file.");
  } finally {
    if (tempFd !== undefined) { try { closeSync(tempFd); } catch { /* Closed diagnostic only. */ } }
    cleanupTemp?.(); release?.();
  }
}
