import { randomUUID } from "node:crypto";
import fs, { type Stats } from "node:fs";
import { dirname, extname, resolve } from "node:path";
import { hash } from "./canonical-hash.js";
import { withFileLock } from "./file-lock.js";
import { canonicalPath, within } from "./paths.js";
import { fsyncDirectory, optionalStat, readBoundedFile, sameNode, writeFileAtomic } from "./safe-fs.js";
import type { TrashPolicy } from "./trash-policy.js";

const idPattern = /^\d{13}-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const privateDir = { mode: 0o700 };
const safeRead = { noFollow: "all", singleLink: true } as const;
const maxMetaBytes = 16 * 1024;

export class TrashStoreError extends Error {
  constructor(readonly code: "limit_exceeded" | "edit_conflict" | "denied_path") { super(code); }
}

function ensureStore(dir: string) {
  if (canonicalPath(dir) !== dir) throw new TrashStoreError("denied_path");
  const first = fs.mkdirSync(dir, { ...privateDir, recursive: true });
  const stat = optionalStat(dir);
  if (!stat?.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== privateDir.mode)
    throw new TrashStoreError("denied_path");
  if (first) {
    for (let path = dir; within(path, first); path = dirname(path)) fsyncDirectory(dirname(path));
  }
}

// Unknown or damaged history still consumes capacity, but is never automatically expired.
function expired(entry: string, id: string, size: number, now: number) {
  try {
    const meta = JSON.parse(readBoundedFile(resolve(entry, "meta.json"), maxMetaBytes, safeRead).data.toString());
    return Object.keys(meta).length === 7 && meta.id === id && meta.size === size && typeof meta.sha256 === "string" &&
      /^[a-f0-9]{64}$/.test(meta.sha256) && typeof meta.originalPath === "string" && typeof meta.mimeType === "string" &&
      typeof meta.deletedAt === "string" && typeof meta.expiresAt === "string" &&
      Date.parse(meta.deletedAt) <= Date.parse(meta.expiresAt) && Date.parse(meta.expiresAt) <= now;
  } catch { return false; }
}

// A partial recursive removal must never leave a damaged live entry.
function purgeEntry(dir: string, entry: string) {
  const purge = resolve(dir, ".purge-" + randomUUID());
  fs.renameSync(entry, purge);
  fsyncDirectory(dir);
  fs.rmSync(purge, { recursive: true });
}

function reserve(policy: TrashPolicy, size: number, now: number) {
  const { dir } = policy, names = fs.readdirSync(dir);
  for (const name of names) {
    if (!/^\.(stage|purge)-/.test(name)) continue;
    const path = resolve(dir, name), stat = optionalStat(path);
    if (stat?.isDirectory() && stat.mtimeMs < now - 3600000) fs.rmSync(path, { recursive: true });
  }
  let count = 1, total = size;
  for (const id of names) {
    if (!idPattern.test(id)) continue;
    const entry = resolve(dir, id);
    if (!optionalStat(entry)?.isDirectory()) throw new TrashStoreError("denied_path");
    const content = optionalStat(resolve(entry, "content.bin"));
    if (!content?.isFile() || content.nlink !== 1) throw new TrashStoreError("denied_path");
    if (!optionalStat(resolve(dir, ".stage-" + id)) && expired(entry, id, content.size, now)) {
      purgeEntry(dir, entry);
      continue;
    }
    count++;
    total += content.size;
  }
  if (count > policy.maxEntries || total > policy.maxTotalBytes) throw new TrashStoreError("limit_exceeded");
}

function mimeType(path: string) {
  switch (extname(path).toLowerCase()) {
    case ".md": case ".markdown": return "text/markdown";
    case ".txt": return "text/plain";
    case ".json": return "application/json";
    case ".yaml": case ".yml": return "application/yaml";
    case ".csv": return "text/csv";
    case ".pdf": return "application/pdf";
    case ".jpg": case ".jpeg": return "image/jpeg";
    case ".png": return "image/png";
    case ".gif": return "image/gif";
    case ".webp": return "image/webp";
    case ".svg": return "image/svg+xml";
    case ".avif": return "image/avif";
    default: return "application/octet-stream";
  }
}

interface TrashTarget {
  path: string;
  originalPath: string;
  stat: Stats;
  expectedVersion: string;
  verify: (opened: Stats) => void;
  beforeUnlink: () => void;
}

/** The caller holds the writer lock. Keep the store lock through unlink and stage cleanup. */
export function trashWithStore(policy: TrashPolicy, target: TrashTarget) {
  const { dir, lockPath } = policy;
  if (canonicalPath(lockPath) !== lockPath) throw new TrashStoreError("denied_path");
  return withFileLock(lockPath, lock => {
    ensureStore(dir);
    const now = Date.now(), id = String(now).padStart(13, "0") + "-" + randomUUID();
    if (!idPattern.test(id)) throw new TrashStoreError("limit_exceeded");
    reserve(policy, target.stat.size, now);
    const readOriginal = () => readBoundedFile(target.path, policy.maxFileBytes, {
      ...safeRead, checkOpened: (_, stat) => target.verify(stat),
    }).data;
    const data = readOriginal(), sha256 = hash(data);
    if (data.length !== target.stat.size || sha256 !== target.expectedVersion) throw new TrashStoreError("edit_conflict");
    const expiresAt = new Date(now + policy.retentionDays * 86400000).toISOString();
    const meta = { id, size: data.length, sha256, originalPath: target.originalPath, deletedAt: new Date(now).toISOString(),
      expiresAt, mimeType: mimeType(target.originalPath) };
    const stage = resolve(dir, ".stage-" + id), entry = resolve(stage, "entry"), published = resolve(dir, id);
    fs.mkdirSync(stage, privateDir);
    let staged: Stats | undefined;
    try {
      fs.mkdirSync(entry, privateDir);
      const options = { expectedStat: null, mode: 0o600 } as const;
      if (writeFileAtomic(resolve(entry, "content.bin"), data, options).uncertain ||
          writeFileAtomic(resolve(entry, "meta.json"), JSON.stringify(meta), { ...options, maxBytes: maxMetaBytes }).uncertain)
        throw new Error("trash_sync_failed");
      staged = fs.lstatSync(entry);
      fs.renameSync(entry, published);
      fsyncDirectory(dir);
      lock.verify();
      target.beforeUnlink();
    } catch (error) {
      // A rename can report an error after publication. Only remove our own entry.
      try {
        const current = optionalStat(published);
        if (staged && current && sameNode(staged, current)) purgeEntry(dir, published);
      } finally { fs.rmSync(stage, { recursive: true, force: true }); }
      throw error;
    }

    let uncertain = false;
    try { fs.unlinkSync(target.path); }
    catch (error) {
      // An unlink error does not prove that the original survived. Re-open the
      // same inode and verify the bytes before discarding the recovery copy.
      let intact = false;
      try { intact = hash(readOriginal()) === sha256; } catch { /* retain the copy */ }
      if (intact) {
        try { purgeEntry(dir, published); } finally { fs.rmdirSync(stage); }
        throw error;
      }
      uncertain = true;
    }
    // Beyond this point no failure may discard the copy or invite another deletion.
    try { fsyncDirectory(dirname(target.path)); } catch { uncertain = true; }
    try { fs.rmdirSync(stage); } catch { uncertain = true; }
    return { trashed: true as const, trashId: id, expiresAt, uncertain, ...(uncertain ? { stopRetry: true as const } : {}) };
  });
}
