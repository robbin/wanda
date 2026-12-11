import { getOwnProcessFingerprint } from "../../ops/process-fingerprint.js";
import { constants, closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { dirname, resolve } from "node:path";
import { canonicalPath, within } from "../../config.js";
import { redactHistory } from "./history.js";
import { MAX_MEMORY_BYTES, MAX_MEMORY_FILE_BYTES, memoryLocation, optionalMemoryStat, readMemoryFile, sameMemoryFile,
  scanMemory, truncateMemory, type MemoryOptions, type MemoryWarning, type RawMemory } from "./memory.js";
import { createMemoryBackup, readMemoryBackup, type BackupEntry } from "./backups.js";
import { isTopicLocked, parseTopicFrontmatter, topicMemoryLocation, validTopicSlug } from "./topics.js";

export type MemoryOperation = { op: "add"; text: string } | { op: "patch"; oldText: string; text: string } | { op: "remove"; oldText: string };
export type MemoryWriteInput = { expectedVersion: string; topic?: string } & (MemoryOperation | { op: "batch"; operations: MemoryOperation[] });
export interface MemoryFailure {
  kind: "error"; error: string; message: string; version?: string; candidates?: string[]; warnings?: MemoryWarning[]; stopRetry?: boolean;
}
export interface MemoryReadResult {
  kind: "ok"; text: string; bytes: number; limit: number; percent: number; truncated: boolean; exists: boolean; version: string; warnings?: MemoryWarning[];
  topic?: string; locked?: boolean; until?: string; expired?: boolean;
}
export interface MemoryWriteResult {
  kind: "ok"; version: string; bytes: number; limit: number; percent: number; exists: true; topic?: string; backupId?: string;
}
export interface MemoryRestoreResult {
  kind: "ok"; dryRun: boolean; target: string; targetPath?: string; topic?: string;
  backup?: BackupEntry; backupVersion?: string; currentExists?: boolean; currentVersion?: string; currentBytes?: number;
  locked?: boolean; canRestore?: boolean; blockedReason?: string;
  restoredFrom?: string; version?: string; bytes?: number; limit?: number; percent?: number; backupId?: string;
}
function failure(error: string, message: string, extra: Partial<MemoryFailure> = {}): MemoryFailure { return { kind: "error", error, message, ...extra }; }
function metrics(bytes: number) { return { bytes, limit: MAX_MEMORY_BYTES, percent: Math.round(bytes / MAX_MEMORY_BYTES * 100) }; }
export function memoryRead(options: MemoryOptions, topic?: string): MemoryReadResult | MemoryFailure {
  if (topic !== undefined && !validTopicSlug(topic)) {
    return failure("invalid_input", "Topic name must be a lowercase slug (a-z, 0-9, -, _, max 48 chars).");
  }
  try {
    const loc = topic ? topicMemoryLocation(options, topic, false) : memoryLocation(options);
    const raw = readMemoryFile(loc), warnings = scanMemory(raw.text);
    const base: MemoryReadResult = {
      kind: "ok", text: truncateMemory(raw.text), ...metrics(raw.data.length), truncated: raw.data.length > MAX_MEMORY_BYTES,
      exists: raw.exists, version: raw.version, ...(warnings.length ? { warnings } : {}),
    };
    if (!topic) return base;
    const meta = raw.exists ? parseTopicFrontmatter(raw.text) : undefined;
    const todayYmd = new Date().toISOString().slice(0, 10);
    return {
      ...base,
      topic,
      locked: isTopicLocked(raw),
      ...(meta?.until ? { until: meta.until, expired: meta.until < todayYmd } : {}),
    };
  } catch { return failure("unavailable", "Memory could not be read safely; no file was changed."); }
}
function object(v: unknown): v is Record<string, unknown> { return !!v && typeof v === "object" && !Array.isArray(v); }
function keys(v: Record<string, unknown>, allowed: string[]): boolean { return Object.keys(v).every(k => allowed.includes(k)); }
function validText(v: unknown, nonempty = false): v is string {
  return typeof v === "string" && (!nonempty || v.length > 0) && v.isWellFormed() && !v.includes("\0") && Buffer.byteLength(v) <= MAX_MEMORY_FILE_BYTES;
}
function operation(v: unknown, top = false): v is MemoryOperation {
  if (!object(v)) return false;
  const base = ["op", ...(top ? ["expectedVersion", "topic"] : [])];
  if (v.op === "add") return keys(v, [...base, "text"]) && validText(v.text, true);
  if (v.op === "patch") return keys(v, [...base, "oldText", "text"]) && validText(v.oldText, true) && validText(v.text);
  return v.op === "remove" && keys(v, [...base, "oldText"]) && validText(v.oldText, true);
}
export function validMemoryWrite(v: unknown): v is MemoryWriteInput {
  if (!object(v) || typeof v.expectedVersion !== "string" || !/^(?:missing|[a-f0-9]{64})$/.test(v.expectedVersion)) return false;
  if (v.topic !== undefined && !validTopicSlug(v.topic)) return false;
  if (v.op !== "batch") return operation(v, true);
  return keys(v, ["expectedVersion", "topic", "op", "operations"]) && Array.isArray(v.operations) && v.operations.length > 0 && v.operations.length <= 32 && v.operations.every(o => operation(o));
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
  if (!validMemoryWrite(input)) return failure("invalid_input", "Use expectedVersion, optional lowercase topic slug, and exact add/patch/remove or a nonempty batch (maximum 32 operations).");
  const topic = input.topic;
  let release: (() => void) | undefined, temp: string | undefined, tempFd: number | undefined;
  let cleanupTemp: (() => void) | undefined;
  try {
    let loc = topic ? topicMemoryLocation(options, topic, false) : memoryLocation(options); // Fail before creating state for an invalid brain.
    const lock = acquireLock(options); release = lock.release;
    const raw = readMemoryFile(loc);
    if (topic && isTopicLocked(raw)) {
      return failure("locked", "Topic memory is locked against writes; unlock it manually on disk before editing.", { version: raw.version, stopRetry: true });
    }
    if (raw.version !== input.expectedVersion) return failure("conflict", "Memory changed. Read again and review before retrying.", { version: raw.version });
    const preview = previewMemoryWrite(raw.text, input);
    if (preview.kind === "error") return { ...preview, version: raw.version };
    const data = Buffer.from(preview.text);
    if (topic && !raw.exists) loc = topicMemoryLocation(options, topic, true);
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
    if (topic && isTopicLocked(latest)) {
      return failure("locked", "Topic memory is locked against writes; unlock it manually on disk before editing.", { version: latest.version, stopRetry: true });
    }
    if (!unchanged(raw, latest)) return failure("conflict", "Memory changed before replacement. Read again and review before retrying.", { version: latest.version });
    // Snapshot existing non-empty bytes outside workspace before replacing, then re-verify target before rename.
    let createdBackup: ReturnType<typeof createMemoryBackup> | undefined;
    if (raw.exists && raw.data.length > 0 && !raw.data.equals(data)) {
      createdBackup = createMemoryBackup(options, { topic }, raw.data, raw.version);
      const afterBackup = readMemoryFile(loc);
      if (topic && isTopicLocked(afterBackup)) {
        return failure("locked", "Topic memory was locked before replacement; unlock it manually on disk before editing.", { version: afterBackup.version, stopRetry: true });
      }
      if (!unchanged(raw, afterBackup)) {
        return failure("conflict", "Memory changed during backup before replacement. Read again and review before retrying.", { version: afterBackup.version });
      }
    }
    loc.verify(); verifyTemp(); lock.verify();
    renameSync(temp, loc.path); cleanupTemp = undefined;
    createdBackup?.prune();
    // fsync above ensures complete file data before rename. No cross-filesystem rename.
    return {
      kind: "ok",
      version: createHash("sha256").update(data).digest("hex"),
      ...metrics(data.length),
      exists: true,
      ...(topic ? { topic } : {}),
      ...(createdBackup ? { backupId: createdBackup.id } : {}),
    };
  } catch (error) {
    const code = (error as Error).message;
    if (code === "lock_timeout") return failure("lock_timeout", "Memory lock busy; retry later. For a leftover lock, an operator must confirm no writer is active before removing memory.lock; no TTL takeover.");
    if (code === "backup_unavailable") return failure("unavailable", "Pre-write backup could not be created safely outside workspace; no overwrite was attempted.");
    return failure("unavailable", "Memory could not be safely locked, read or replaced; no overwrite was attempted on an unreadable file.");
  } finally {
    if (tempFd !== undefined) { try { closeSync(tempFd); } catch { /* Closed diagnostic only. */ } }
    cleanupTemp?.(); release?.();
  }
}

/** Preview (`apply = false`) or restore (`apply = true`) a plain-text pre-write backup snapshot. */
export function memoryRestore(options: MemoryOptions, backupId: string, apply = false): MemoryRestoreResult | MemoryFailure {
  const backup = readMemoryBackup(options, backupId);
  if (backup.kind === "error") return backup;
  const topic = backup.entry.topic;

  if (!apply) {
    try {
      const loc = topic ? topicMemoryLocation(options, topic, false) : memoryLocation(options);
      const raw = readMemoryFile(loc);
      const locked = topic ? isTopicLocked(raw) : false;
      const warnings = scanMemory(backup.text);
      const overBudget = backup.data.length > MAX_MEMORY_BYTES && (raw.data.length <= MAX_MEMORY_BYTES || backup.data.length >= raw.data.length);
      const blockedReason = locked ? "locked" : warnings.length ? "unsafe_content" : overBudget ? "budget" : undefined;
      return {
        kind: "ok",
        dryRun: true,
        target: backup.entry.target,
        targetPath: loc.path,
        ...(topic ? { topic } : {}),
        backup: backup.entry,
        backupVersion: backup.version,
        currentExists: raw.exists,
        currentVersion: raw.version,
        currentBytes: raw.data.length,
        locked,
        canRestore: !blockedReason,
        ...(blockedReason ? { blockedReason } : {}),
      };
    } catch {
      return failure("unavailable", "Target memory could not be inspected safely.");
    }
  }

  let release: (() => void) | undefined, temp: string | undefined, tempFd: number | undefined;
  let cleanupTemp: (() => void) | undefined;
  try {
    let loc = topic ? topicMemoryLocation(options, topic, false) : memoryLocation(options);
    const lock = acquireLock(options); release = lock.release;
    const raw = readMemoryFile(loc);
    if (topic && isTopicLocked(raw)) {
      return failure("locked", "Topic memory is locked against writes; unlock it manually on disk before restoring.", { version: raw.version, stopRetry: true });
    }
    const warnings = scanMemory(backup.text);
    if (warnings.length) return failure("unsafe_content", "Backup safety scan rejected restore; sensitive content is not echoed.", { warnings });
    if (backup.data.length > MAX_MEMORY_BYTES && (raw.data.length <= MAX_MEMORY_BYTES || backup.data.length >= raw.data.length)) {
      return failure("budget", "Backup exceeds the 16 KiB memory budget.");
    }
    if (topic && !raw.exists) loc = topicMemoryLocation(options, topic, true);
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
    writeFileSync(tempFd, backup.data); fsyncSync(tempFd); verifyTemp();
    const latest = readMemoryFile(loc);
    if (topic && isTopicLocked(latest)) {
      return failure("locked", "Topic memory is locked against writes; unlock it manually on disk before restoring.", { version: latest.version, stopRetry: true });
    }
    if (!unchanged(raw, latest)) return failure("conflict", "Memory changed during restore. Inspect again before retrying.", { version: latest.version });
    let preRestoreBackup: ReturnType<typeof createMemoryBackup> | undefined;
    if (raw.exists && raw.data.length > 0 && !raw.data.equals(backup.data)) {
      preRestoreBackup = createMemoryBackup(options, { topic }, raw.data, raw.version);
      const afterBackup = readMemoryFile(loc);
      if (topic && isTopicLocked(afterBackup)) {
        return failure("locked", "Topic memory was locked before restore; unlock it manually on disk before restoring.", { version: afterBackup.version, stopRetry: true });
      }
      if (!unchanged(raw, afterBackup)) {
        return failure("conflict", "Memory changed during pre-restore backup. Inspect again before retrying.", { version: afterBackup.version });
      }
    }
    loc.verify(); verifyTemp(); lock.verify();
    renameSync(temp, loc.path); cleanupTemp = undefined;
    preRestoreBackup?.prune();
    return {
      kind: "ok",
      dryRun: false,
      target: backup.entry.target,
      targetPath: loc.path,
      ...(topic ? { topic } : {}),
      restoredFrom: backup.entry.id,
      version: backup.version,
      ...metrics(backup.data.length),
      ...(preRestoreBackup ? { backupId: preRestoreBackup.id } : {}),
    };
  } catch (error) {
    const code = (error as Error).message;
    if (code === "lock_timeout") return failure("lock_timeout", "Memory lock busy; retry later.");
    if (code === "backup_unavailable") return failure("unavailable", "Pre-restore backup could not be created safely; no overwrite was attempted.");
    return failure("unavailable", "Memory restore failed safely; original file was not overwritten.");
  } finally {
    if (tempFd !== undefined) { try { closeSync(tempFd); } catch { /* ignore */ } }
    cleanupTemp?.(); release?.();
  }
}
