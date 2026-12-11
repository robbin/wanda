import {
  constants, closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, realpathSync, renameSync,
  unlinkSync, writeFileSync, type Stats,
} from "node:fs";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { dirname, resolve } from "node:path";
import { canonicalPath, within } from "../../config.js";
import { readFdBounded } from "../file-safety.js";
import { MAX_MEMORY_FILE_BYTES, optionalMemoryStat, sameMemoryFile, type MemoryOptions } from "./memory.js";
import { validTopicSlug } from "./topics.js";

export const MEMORY_BACKUPS_DIR = "memory-backups";
export const MAX_MEMORY_BACKUPS_PER_TARGET = 10;
export const MAX_MEMORY_BACKUPS_TOTAL = 100;

// Example: MEMORY.20261211T112030123Z.abcdef012345.9f2a.md
//          topic.wanda.20261211T112030123Z.abcdef012345.9f2a.md
const BACKUP_FILENAME_RE = /^(MEMORY|topic\.([a-z0-9][a-z0-9_-]{0,47}))\.(\d{8}T\d{9}Z)\.([a-f0-9]{12})\.([a-f0-9]{4})\.md$/;

export interface BackupEntry {
  id: string;
  target: string;
  topic?: string;
  createdAt: string;
  bytes: number;
  versionPrefix: string;
}

export interface CreatedMemoryBackup {
  id: string;
  prune(): void;
}

interface ParsedBackupName {
  prefix: string;
  topic?: string;
  stamp: string;
  createdAt: string;
  versionPrefix: string;
}

function formatStamp(date: Date): string {
  // YYYYMMDDTHHMMSSmmmZ (lexicographically sortable, filesystem-safe on macOS/Linux/Windows).
  return date.toISOString().replace(/[-:.]/g, "");
}

function parseStampToIso(stamp: string): string {
  return `${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}T${stamp.slice(9, 11)}:${stamp.slice(11, 13)}:${stamp.slice(13, 15)}.${stamp.slice(15, 18)}Z`;
}

export function parseBackupFilename(id: string): ParsedBackupName | undefined {
  const m = BACKUP_FILENAME_RE.exec(id);
  if (!m) return undefined;
  const prefix = m[1]!;
  const topic = m[2] || undefined;
  const stamp = m[3]!;
  const versionPrefix = m[4]!;
  const createdAt = parseStampToIso(stamp);
  if (!Number.isFinite(Date.parse(createdAt))) return undefined;
  return { prefix, topic, stamp, createdAt, versionPrefix };
}

function isOwnedByCurrentUser(stat: Stats): boolean {
  return typeof process.getuid !== "function" || stat.uid === process.getuid();
}

function isSafeStateParent(stat: Stats): boolean {
  // State dir must be owned by current user and never group/world-writable.
  return stat.isDirectory() && !stat.isSymbolicLink() && isOwnedByCurrentUser(stat) && (stat.mode & 0o022) === 0;
}

function isPrivateBackupDir(stat: Stats): boolean {
  // Backup dir must be strictly private (0700 or tighter, owned by current user); never silently chmod an unsafe dir.
  return stat.isDirectory() && !stat.isSymbolicLink() && isOwnedByCurrentUser(stat) && (stat.mode & 0o077) === 0;
}

function resolveBackupDir(options: MemoryOptions, create: boolean): { dir: string; verify(): void } | undefined {
  const rawStateDir = resolve(dirname(options.stateFile));
  const expectedStateDir = canonicalPath(rawStateDir);
  const cwd = canonicalPath(options.defaultCwd);
  if (within(expectedStateDir, cwd)) throw new Error("backup_unavailable");

  if (create) mkdirSync(rawStateDir, { recursive: true, mode: 0o700 });
  const stateStat = optionalMemoryStat(rawStateDir);
  if (!stateStat) {
    if (create) throw new Error("backup_unavailable");
    return undefined;
  }
  if (!isSafeStateParent(stateStat) || realpathSync(rawStateDir) !== expectedStateDir) {
    throw new Error("backup_unavailable");
  }

  const rawBackupDir = resolve(expectedStateDir, MEMORY_BACKUPS_DIR);
  let createdBackupDir = false;
  if (create) {
    try { mkdirSync(rawBackupDir, { mode: 0o700 }); createdBackupDir = true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw new Error("backup_unavailable"); }
  }
  const backupStat = optionalMemoryStat(rawBackupDir);
  if (!backupStat) {
    if (create) throw new Error("backup_unavailable");
    return undefined;
  }
  if (!isPrivateBackupDir(backupStat) || realpathSync(rawBackupDir) !== rawBackupDir) {
    throw new Error("backup_unavailable");
  }
  if (createdBackupDir) {
    fsyncDirectory(expectedStateDir);
    const afterParentSync = lstatSync(rawBackupDir);
    if (!isPrivateBackupDir(afterParentSync) || !sameMemoryFile(backupStat, afterParentSync) ||
      realpathSync(rawBackupDir) !== rawBackupDir) throw new Error("backup_unavailable");
  }

  return {
    dir: rawBackupDir,
    verify() {
      const nowState = lstatSync(rawStateDir);
      if (!isSafeStateParent(nowState) || !sameMemoryFile(stateStat, nowState) ||
        realpathSync(rawStateDir) !== expectedStateDir) throw new Error("backup_unavailable");
      const nowBackup = lstatSync(rawBackupDir);
      if (!isPrivateBackupDir(nowBackup) || !sameMemoryFile(backupStat, nowBackup) ||
        realpathSync(rawBackupDir) !== rawBackupDir) throw new Error("backup_unavailable");
    },
  };
}

const UNSUPPORTED_DIR_FSYNC_CODES = new Set(["EINVAL", "EBADF", "ENOTSUP", "EOPNOTSUPP", "EISDIR"]);

/** Sync a directory entry table to disk. Degrades only for explicit unsupported-dir-fsync errno codes;
 * propagates real I/O, permission, or space failures as `backup_unavailable`. */
function fsyncDirectory(dir: string): void {
  let fd: number | undefined;
  try {
    const flags = constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_DIRECTORY ?? 0);
    fd = openSync(dir, flags);
    fsyncSync(fd);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code && UNSUPPORTED_DIR_FSYNC_CODES.has(code)) return;
    throw new Error("backup_unavailable");
  } finally {
    if (fd !== undefined) { try { closeSync(fd); } catch { /* ignore */ } }
  }
}

function safeUnlinkBackup(dir: string, filename: string, verifyDir: () => void): void {
  try {
    verifyDir();
    const targetPath = resolve(dir, filename);
    const stat = optionalMemoryStat(targetPath);
    if (!stat || !stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) return;
    verifyDir();
    unlinkSync(targetPath);
  } catch { /* Best-effort pruning never fails a committed write. */ }
}

function pruneBackups(dir: string, currentPrefix: string, keepFilename: string, verifyDir: () => void): void {
  let names: string[];
  try { verifyDir(); names = readdirSync(dir); } catch { return; }

  const valid = names
    .map(name => ({ name, parsed: parseBackupFilename(name) }))
    .filter((item): item is { name: string; parsed: ParsedBackupName } => !!item.parsed);

  // Sort oldest first by timestamp, then filename (keeping the just-written snapshot strictly last).
  valid.sort((a, b) => {
    if (a.name === keepFilename) return 1;
    if (b.name === keepFilename) return -1;
    return a.parsed.stamp.localeCompare(b.parsed.stamp) || a.name.localeCompare(b.name);
  });

  const removed = new Set<string>();
  const forTarget = valid.filter(v => v.parsed.prefix === currentPrefix);
  if (forTarget.length > MAX_MEMORY_BACKUPS_PER_TARGET) {
    const excess = forTarget.length - MAX_MEMORY_BACKUPS_PER_TARGET;
    for (let i = 0; i < excess; i++) {
      safeUnlinkBackup(dir, forTarget[i]!.name, verifyDir);
      removed.add(forTarget[i]!.name);
    }
  }

  const remaining = valid.filter(v => !removed.has(v.name));
  if (remaining.length > MAX_MEMORY_BACKUPS_TOTAL) {
    const excess = remaining.length - MAX_MEMORY_BACKUPS_TOTAL;
    for (let i = 0; i < excess; i++) {
      safeUnlinkBackup(dir, remaining[i]!.name, verifyDir);
    }
  }
}

/** Atomically publish a plain-text pre-write snapshot under `<stateDir>/memory-backups/` (outside workspace).
 * Uses an un-enumerated temp file + fsync + atomic rename + dir fsync so crashes never leave partial snapshots.
 * Returns a deferred `prune()` handle so callers can prune after committing the main memory replacement. */
export function createMemoryBackup(
  options: MemoryOptions,
  target: { topic?: string },
  data: Buffer,
  version: string,
  now: Date = new Date(),
): CreatedMemoryBackup {
  if (data.length === 0) throw new Error("backup_unavailable");
  if (target.topic !== undefined && !validTopicSlug(target.topic)) throw new Error("backup_unavailable");
  const resolved = resolveBackupDir(options, true);
  if (!resolved) throw new Error("backup_unavailable");
  const prefix = target.topic ? `topic.${target.topic}` : "MEMORY";
  const stamp = formatStamp(now);
  const actualHash = createHash("sha256").update(data).digest("hex");
  const ver12 = /^[a-f0-9]{64}$/.test(version) && version === actualHash ? version.slice(0, 12) : actualHash.slice(0, 12);

  const tempName = `.tmp-${randomUUID()}`;
  const tempPath = resolve(resolved.dir, tempName);
  let fd: number | undefined;
  let tempOwned = false;
  let tempOwnStat: Stats | undefined;
  const cleanupTemp = () => {
    if (!tempOwned || !tempOwnStat) return;
    try {
      resolved.verify();
      const cur = optionalMemoryStat(tempPath);
      if (cur && cur.isFile() && !cur.isSymbolicLink() && cur.nlink === 1 && sameMemoryFile(cur, tempOwnStat)) {
        unlinkSync(tempPath);
      }
    } catch { /* Never unlink a replacement. */ }
    tempOwned = false;
  };

  try {
    resolved.verify();
    fd = openSync(tempPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    tempOwnStat = fstatSync(fd);
    tempOwned = true;
    const checkTemp = () => {
      resolved.verify();
      const current = lstatSync(tempPath);
      if (!tempOwnStat!.isFile() || tempOwnStat!.nlink !== 1 || !current.isFile() || current.isSymbolicLink() ||
        current.nlink !== 1 || !sameMemoryFile(tempOwnStat!, current)) throw new Error("backup_unavailable");
    };
    checkTemp();
    writeFileSync(fd, data);
    fsyncSync(fd);
    checkTemp();
    closeSync(fd);
    fd = undefined;

    for (let attempt = 0; attempt < 3; attempt++) {
      const rand = randomBytes(2).toString("hex");
      const filename = `${prefix}.${stamp}.${ver12}.${rand}.md`;
      const filePath = resolve(resolved.dir, filename);
      resolved.verify();
      if (optionalMemoryStat(filePath)) {
        if (attempt < 2) continue;
        throw new Error("backup_unavailable");
      }
      checkTemp();
      renameSync(tempPath, filePath);
      tempOwned = false;
      fsyncDirectory(resolved.dir);
      // Re-verify backup directory ownership/mode and published snapshot identity after dir fsync before returning.
      resolved.verify();
      const published = lstatSync(filePath);
      if (!published.isFile() || published.isSymbolicLink() || published.nlink !== 1 ||
        !sameMemoryFile(tempOwnStat!, published) || realpathSync(filePath) !== filePath) {
        throw new Error("backup_unavailable");
      }
      return {
        id: filename,
        prune: () => pruneBackups(resolved.dir, prefix, filename, resolved.verify),
      };
    }
    throw new Error("backup_unavailable");
  } catch (error) {
    if (fd !== undefined) { try { closeSync(fd); } catch { /* ignore */ } }
    cleanupTemp();
    if (error instanceof Error && error.message === "backup_unavailable") throw error;
    throw new Error("backup_unavailable");
  }
}

/** List available pre-write plain-text snapshots (newest first). Never creates directories. */
export function listMemoryBackups(
  options: MemoryOptions,
  filterTopic?: string,
): { kind: "ok"; backups: BackupEntry[] } | { kind: "error"; error: string; message: string } {
  if (filterTopic !== undefined && !validTopicSlug(filterTopic)) {
    return { kind: "error", error: "invalid_input", message: "Topic name must be a lowercase slug (a-z, 0-9, -, _, max 48 chars)." };
  }
  let resolved: { dir: string; verify(): void } | undefined;
  try { resolved = resolveBackupDir(options, false); }
  catch { return { kind: "error", error: "unavailable", message: "Memory backup directory is unavailable or unsafe." }; }
  if (!resolved) return { kind: "ok", backups: [] };

  let names: string[];
  try { resolved.verify(); names = readdirSync(resolved.dir); }
  catch { return { kind: "error", error: "unavailable", message: "Memory backup directory could not be read safely." }; }

  const entries: Array<BackupEntry & { stamp: string }> = [];
  for (const name of names) {
    const parsed = parseBackupFilename(name);
    if (!parsed) continue;
    if (filterTopic !== undefined && parsed.topic !== filterTopic) continue;
    try {
      resolved.verify();
      const filePath = resolve(resolved.dir, name);
      const stat = lstatSync(filePath);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size === 0 || stat.size > MAX_MEMORY_FILE_BYTES) continue;
      entries.push({
        id: name,
        target: parsed.topic ? `memory/${parsed.topic}.md` : "MEMORY.md",
        ...(parsed.topic ? { topic: parsed.topic } : {}),
        createdAt: parsed.createdAt,
        bytes: stat.size,
        versionPrefix: parsed.versionPrefix,
        stamp: parsed.stamp,
      });
    } catch { /* Skip vanished or unreadable entry. */ }
  }
  entries.sort((a, b) => b.stamp.localeCompare(a.stamp) || b.id.localeCompare(a.id));
  return { kind: "ok", backups: entries.map(({ stamp: _stamp, ...entry }) => entry) };
}

/** Safely read a specific backup snapshot by its exact filename ID, verifying non-empty bytes and SHA-256 prefix match. */
export function readMemoryBackup(
  options: MemoryOptions,
  backupId: string,
): { kind: "ok"; entry: BackupEntry; data: Buffer; text: string; version: string } | { kind: "error"; error: string; message: string } {
  const parsed = parseBackupFilename(backupId);
  if (!parsed) {
    return { kind: "error", error: "invalid_input", message: "Invalid backup ID format." };
  }
  let resolved: { dir: string; verify(): void } | undefined;
  try { resolved = resolveBackupDir(options, false); }
  catch { return { kind: "error", error: "unavailable", message: "Memory backup directory is unavailable or unsafe." }; }
  if (!resolved) return { kind: "error", error: "missing", message: "Backup snapshot not found." };

  const filePath = resolve(resolved.dir, backupId);
  let fd: number | undefined;
  try {
    resolved.verify();
    const before = optionalMemoryStat(filePath);
    if (!before) return { kind: "error", error: "missing", message: "Backup snapshot not found." };
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size > MAX_MEMORY_FILE_BYTES) {
      return { kind: "error", error: "unavailable", message: "Backup snapshot failed safety validation." };
    }
    if (before.size === 0) {
      return { kind: "error", error: "corrupt_backup", message: "Backup snapshot is empty or corrupted." };
    }
    fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const verify = () => {
      resolved!.verify();
      const stat = fstatSync(fd!), after = lstatSync(filePath);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_MEMORY_FILE_BYTES ||
        !after.isFile() || after.isSymbolicLink() || after.nlink !== 1 ||
        !sameMemoryFile(before, stat) || !sameMemoryFile(stat, after) || realpathSync(filePath) !== filePath) {
        throw new Error("backup_unavailable");
      }
      return stat;
    };
    const stat = verify();
    const data = readFdBounded(fd, MAX_MEMORY_FILE_BYTES);
    const after = verify();
    if (data.length === 0) {
      return { kind: "error", error: "corrupt_backup", message: "Backup snapshot is empty or corrupted." };
    }
    if (data.includes(0) || stat.size !== data.length || stat.size !== after.size || stat.mtimeMs !== after.mtimeMs || stat.ctimeMs !== after.ctimeMs) {
      return { kind: "error", error: "unavailable", message: "Backup snapshot changed or is binary." };
    }
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
    const version = createHash("sha256").update(data).digest("hex");
    if (version.slice(0, 12) !== parsed.versionPrefix) {
      return { kind: "error", error: "corrupt_backup", message: "Backup snapshot digest does not match filename; refusing to use corrupted or modified snapshot." };
    }
    return {
      kind: "ok",
      entry: {
        id: backupId,
        target: parsed.topic ? `memory/${parsed.topic}.md` : "MEMORY.md",
        ...(parsed.topic ? { topic: parsed.topic } : {}),
        createdAt: parsed.createdAt,
        bytes: data.length,
        versionPrefix: parsed.versionPrefix,
      },
      data,
      text,
      version,
    };
  } catch {
    return { kind: "error", error: "unavailable", message: "Backup snapshot could not be read safely." };
  } finally {
    if (fd !== undefined) { try { closeSync(fd); } catch { /* ignore */ } }
  }
}
