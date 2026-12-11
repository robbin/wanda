import { constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { dirname, resolve } from "node:path";
import { canonicalPath, within } from "../../config.js";
import { getOwnProcessFingerprint } from "../../ops/process-fingerprint.js";
import { acquireExclusiveLock, closeQuietly, fsyncDirectory, type ExclusiveLockHandle } from "../safe-io.js";
import { redactHistory } from "./history.js";
import { MAX_MEMORY_BYTES, MAX_MEMORY_FILE_BYTES, memoryLocation, readMemoryFile, sameMemoryFile,
  scanMemory, truncateMemory, type MemoryLocation, type MemoryOptions, type MemoryWarning, type RawMemory } from "./memory.js";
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
function acquireLock(options: MemoryOptions): ExclusiveLockHandle {
  const rawDir = resolve(dirname(options.stateFile)), expectedDir = canonicalPath(rawDir), cwd = canonicalPath(options.defaultCwd);
  if (within(expectedDir, cwd)) throw new Error("lock_unavailable");
  mkdirSync(rawDir, { recursive: true, mode: 0o700 });
  const dir = realpathSync(rawDir), parent = lstatSync(rawDir);
  if (dir !== expectedDir || !parent.isDirectory() || parent.isSymbolicLink()) throw new Error("lock_unavailable");
  const verifyParent = () => {
    const stat = lstatSync(rawDir);
    if (!stat.isDirectory() || stat.isSymbolicLink() || !sameMemoryFile(parent, stat) || realpathSync(rawDir) !== dir) throw new Error("lock_unavailable");
  };
  try {
    return acquireExclusiveLock(resolve(dir, "memory.lock"), verifyParent, {
      busy: () => { throw new Error("lock_timeout"); },
      fail: () => { throw new Error("lock_unavailable"); },
      waitMs: LOCK_WAIT_MS,
      payload: () => JSON.stringify({ pid: process.pid, startTime: getOwnProcessFingerprint()?.startTime, createdAt: new Date().toISOString() }) + "\n",
    });
  } catch (error) {
    if (error instanceof Error && (error.message === "lock_timeout" || error.message === "lock_unavailable")) throw error;
    throw new Error("lock_unavailable");
  }
}

export function isOverMemoryBudget(nextBytes: number, originalBytes: number): boolean {
  return nextBytes > MAX_MEMORY_BYTES && (originalBytes <= MAX_MEMORY_BYTES || nextBytes >= originalBytes);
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
  if (isOverMemoryBudget(bytes, originalBytes))
    return failure("budget", "Memory must fit 16 KiB; an already oversized file must strictly shrink.");
  return { kind: "ok", text };
}
function unchanged(a: RawMemory, b: RawMemory): boolean {
  return a.version === b.version && a.exists === b.exists && (!a.stat || !!b.stat && sameMemoryFile(a.stat, b.stat));
}

interface CommitMessages {
  locked: string;
  lockedDuringBackup: string;
  conflict: string;
  conflictDuringBackup: string;
  lockTimeout: string;
  backupUnavailable: string;
  unavailable: string;
}

/** Shared locked, optimistic atomic replacement with pre-write plain-text backup and best-effort parent dir fsync. */
function commitMemoryReplacement(
  options: MemoryOptions,
  topic: string | undefined,
  prepare: (raw: RawMemory) => { kind: "ok"; data: Buffer } | MemoryFailure,
  messages: CommitMessages,
): { kind: "ok"; loc: MemoryLocation; data: Buffer; backupId?: string } | MemoryFailure {
  let release: (() => void) | undefined, tempFd: number | undefined;
  let cleanupTemp: (() => void) | undefined;
  try {
    let loc = topic ? topicMemoryLocation(options, topic, false) : memoryLocation(options); // Fail before creating state for an invalid brain.
    const lock = acquireLock(options); release = lock.release;
    const raw = readMemoryFile(loc);
    if (topic && isTopicLocked(raw)) return failure("locked", messages.locked, { version: raw.version, stopRetry: true });
    const prepared = prepare(raw);
    if (prepared.kind === "error") return prepared;
    const data = prepared.data;
    if (topic && !raw.exists) loc = topicMemoryLocation(options, topic, true);
    loc.verify();
    const temp = loc.path + ".tmp-" + randomUUID();
    tempFd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    const own = fstatSync(tempFd);
    const verifyTemp = () => {
      loc.verify(); const current = lstatSync(temp);
      if (!own.isFile() || own.nlink !== 1 || !current.isFile() || current.nlink !== 1 || !sameMemoryFile(current, own)) throw new Error("memory_unavailable");
    };
    cleanupTemp = () => { try { verifyTemp(); unlinkSync(temp); } catch { /* Never unlink a replacement. */ } };
    verifyTemp(); lock.verify();
    writeFileSync(tempFd, data); fsyncSync(tempFd); verifyTemp();
    const latest = readMemoryFile(loc);
    if (topic && isTopicLocked(latest)) return failure("locked", messages.locked, { version: latest.version, stopRetry: true });
    if (!unchanged(raw, latest)) return failure("conflict", messages.conflict, { version: latest.version });
    // Snapshot existing non-empty bytes outside workspace before replacing, then re-verify target before rename.
    let createdBackup: ReturnType<typeof createMemoryBackup> | undefined;
    if (raw.exists && raw.data.length > 0 && !raw.data.equals(data)) {
      createdBackup = createMemoryBackup(options, { topic }, raw.data, raw.version);
      const afterBackup = readMemoryFile(loc);
      if (topic && isTopicLocked(afterBackup)) return failure("locked", messages.lockedDuringBackup, { version: afterBackup.version, stopRetry: true });
      if (!unchanged(raw, afterBackup)) return failure("conflict", messages.conflictDuringBackup, { version: afterBackup.version });
    }
    loc.verify(); verifyTemp(); lock.verify();
    renameSync(temp, loc.path); cleanupTemp = undefined;
    fsyncDirectory(dirname(loc.path), { bestEffort: true });
    createdBackup?.prune();
    return { kind: "ok", loc, data, ...(createdBackup ? { backupId: createdBackup.id } : {}) };
  } catch (error) {
    const code = (error as Error).message;
    if (code === "lock_timeout") return failure("lock_timeout", messages.lockTimeout);
    if (code === "backup_unavailable") return failure("unavailable", messages.backupUnavailable);
    return failure("unavailable", messages.unavailable);
  } finally {
    closeQuietly(tempFd);
    cleanupTemp?.(); release?.();
  }
}

/** Cooperative serial writes + optimistic hash checking, NOT an OS sandbox. Native editors
 * can bypass the lock; the final re-read narrows but cannot eliminate the pre-rename race. */
export function memoryWrite(options: MemoryOptions, input: unknown): MemoryWriteResult | MemoryFailure {
  if (!validMemoryWrite(input)) return failure("invalid_input", "Use expectedVersion, optional lowercase topic slug, and exact add/patch/remove or a nonempty batch (maximum 32 operations).");
  const topic = input.topic;
  const committed = commitMemoryReplacement(
    options,
    topic,
    raw => {
      if (raw.version !== input.expectedVersion) return failure("conflict", "Memory changed. Read again and review before retrying.", { version: raw.version });
      const preview = previewMemoryWrite(raw.text, input);
      if (preview.kind === "error") return { ...preview, version: raw.version };
      return { kind: "ok", data: Buffer.from(preview.text) };
    },
    {
      locked: "Topic memory is locked against writes; unlock it manually on disk before editing.",
      lockedDuringBackup: "Topic memory was locked before replacement; unlock it manually on disk before editing.",
      conflict: "Memory changed before replacement. Read again and review before retrying.",
      conflictDuringBackup: "Memory changed during backup before replacement. Read again and review before retrying.",
      lockTimeout: "Memory lock busy; retry later. For a leftover lock, an operator must confirm no writer is active before removing memory.lock; no TTL takeover.",
      backupUnavailable: "Pre-write backup could not be created safely outside workspace; no overwrite was attempted.",
      unavailable: "Memory could not be safely locked, read or replaced; no overwrite was attempted on an unreadable file.",
    },
  );
  if (committed.kind === "error") return committed;
  return {
    kind: "ok",
    version: createHash("sha256").update(committed.data).digest("hex"),
    ...metrics(committed.data.length),
    exists: true,
    ...(topic ? { topic } : {}),
    ...(committed.backupId ? { backupId: committed.backupId } : {}),
  };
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
      const overBudget = isOverMemoryBudget(backup.data.length, raw.data.length);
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

  const committed = commitMemoryReplacement(
    options,
    topic,
    raw => {
      const warnings = scanMemory(backup.text);
      if (warnings.length) return failure("unsafe_content", "Backup safety scan rejected restore; sensitive content is not echoed.", { warnings });
      if (isOverMemoryBudget(backup.data.length, raw.data.length)) return failure("budget", "Backup exceeds the 16 KiB memory budget.");
      return { kind: "ok", data: backup.data };
    },
    {
      locked: "Topic memory is locked against writes; unlock it manually on disk before restoring.",
      lockedDuringBackup: "Topic memory was locked before restore; unlock it manually on disk before restoring.",
      conflict: "Memory changed during restore. Inspect again before retrying.",
      conflictDuringBackup: "Memory changed during pre-restore backup. Inspect again before retrying.",
      lockTimeout: "Memory lock busy; retry later.",
      backupUnavailable: "Pre-restore backup could not be created safely; no overwrite was attempted.",
      unavailable: "Memory restore failed safely; original file was not overwritten.",
    },
  );
  if (committed.kind === "error") return committed;
  return {
    kind: "ok",
    dryRun: false,
    target: backup.entry.target,
    targetPath: committed.loc.path,
    ...(topic ? { topic } : {}),
    restoredFrom: backup.entry.id,
    version: backup.version,
    ...metrics(backup.data.length),
    ...(committed.backupId ? { backupId: committed.backupId } : {}),
  };
}
