import fs, { type Stats } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, resolve } from "node:path";

export class FileReadLimitError extends Error {
  constructor() { super("file_read_limit"); }
}
export class BinaryFileError extends Error {
  constructor(readonly bytesRead: number) { super("binary_file"); }
}

/** Never trust fstat.size: a file can grow in place after it was checked. */
export function readFdBounded(
  fd: number,
  limit: number,
  options: { rejectBinary?: boolean; io?: Pick<typeof fs, "readSync"> } = {},
): Buffer {
  if (!Number.isSafeInteger(limit) || limit < 0) throw new FileReadLimitError();
  const io = options.io ?? fs;
  const chunks: Buffer[] = [];
  let length = 0;
  while (true) {
    const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, limit + 1 - length));
    const count = io.readSync(fd, chunk, 0, chunk.length, null);
    if (!count) return Buffer.concat(chunks, length);
    length += count;
    if (length > limit) throw new FileReadLimitError();
    if (options.rejectBinary && chunk.subarray(0, count).includes(0)) throw new BinaryFileError(length);
    chunks.push(chunk.subarray(0, count));
  }
}

export const isMissing = (error: unknown): boolean => (error as NodeJS.ErrnoException)?.code === "ENOENT";
export const sameNode = (a: Stats, b: Stats): boolean => a.dev === b.dev && a.ino === b.ino;

export function optionalStat(path: string, io: Pick<typeof fs, "lstatSync"> = fs): Stats | undefined {
  try { return io.lstatSync(path); }
  catch (error) { if (isMissing(error)) return undefined; throw error; }
}

export function closeQuietly(fd?: number, io: Pick<typeof fs, "closeSync"> = fs): void {
  if (fd !== undefined) {
    try { io.closeSync(fd); } catch { /* Suppress native diagnostics. */ }
  }
}

export const UNSUPPORTED_DIR_FSYNC_CODES = new Set(["EINVAL", "EBADF", "ENOTSUP", "EOPNOTSUPP", "EISDIR"]);

/** Sync a directory entry table to disk. Degrades for unsupported-dir-fsync errno codes;
 * when `bestEffort` is false (default), propagates real I/O/permission failures via `onError` (or rethrows). */
export function fsyncDirectory(
  dir: string,
  options: { onError?: () => never; bestEffort?: boolean; io?: Pick<typeof fs, "openSync" | "fsyncSync" | "closeSync"> } = {},
): void {
  const io = options.io ?? fs;
  let fd: number | undefined;
  try {
    const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | (fs.constants.O_DIRECTORY ?? 0);
    fd = io.openSync(dir, flags);
    io.fsyncSync(fd);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (options.bestEffort || (code && UNSUPPORTED_DIR_FSYNC_CODES.has(code))) return;
    if (options.onError) options.onError();
    throw error;
  } finally {
    closeQuietly(fd, io);
  }
}

export interface DirChainEntry {
  path: string;
  canonical: string;
  stat: Stats;
}

/** Snapshot the entire parent chain from `directory` to root, allowing lexical symlink ancestors (e.g. macOS `/var`)
 * while requiring `directory` itself to be a real, non-symlink directory. */
export function snapshotDirChain(
  directory: string,
  fail: () => never,
  options: { allowMissingAncestors?: boolean; io?: Pick<typeof fs, "lstatSync" | "realpathSync"> } = {},
): DirChainEntry[] {
  const io = options.io ?? fs;
  const dirs: DirChainEntry[] = [];
  for (let p = directory;; p = dirname(p)) {
    let stat: Stats;
    try { stat = io.lstatSync(p); }
    catch (error) {
      if (options.allowMissingAncestors && isMissing(error)) {
        if (dirname(p) === p) break;
        continue;
      }
      throw error;
    }
    const ok = p === directory ? stat.isDirectory() && !stat.isSymbolicLink() : stat.isDirectory() || stat.isSymbolicLink();
    if (!ok) fail();
    dirs.push({ path: p, canonical: String(io.realpathSync(p)), stat });
    if (dirname(p) === p) break;
  }
  return dirs;
}

export function verifyDirChain(
  dirs: readonly DirChainEntry[],
  fail: () => never,
  io: Pick<typeof fs, "lstatSync" | "realpathSync"> = fs,
): void {
  for (const d of dirs) {
    if (!sameNode(io.lstatSync(d.path), d.stat) || String(io.realpathSync(d.path)) !== d.canonical) fail();
  }
}

export interface SafeReadSnapshot {
  data: Buffer;
  stat: Stats;
  text: string;
}

/** Bounded, no-follow UTF-8 file read with before/after inode, mtime/ctime, and parent verification.
 * Returns `undefined` when the target file does not exist (ENOENT); throws via `fail()` on any safety violation. */
export function readSafeUtf8Snapshot(
  path: string,
  limit: number,
  verify: () => void,
  fail: () => never,
  options: {
    requireReadableMode?: boolean;
    checkCanonical?: boolean;
    ignoreBOM?: boolean;
    rejectEmpty?: boolean;
    onEmpty?: () => never;
    allowMissing?: boolean;
    io?: Pick<typeof fs, "lstatSync" | "openSync" | "fstatSync" | "readSync" | "closeSync" | "realpathSync">;
  } = {},
): SafeReadSnapshot | undefined {
  const io = options.io ?? fs;
  verify();
  const before = options.allowMissing === false ? io.lstatSync(path) : optionalStat(path, io);
  if (!before) return undefined;
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size > limit ||
    (options.requireReadableMode && !(before.mode & 0o444))) fail();
  if (options.rejectEmpty && before.size === 0) (options.onEmpty ?? fail)();

  let fd: number | undefined;
  try {
    fd = io.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = io.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit || !sameNode(before, stat) ||
      (options.requireReadableMode && !(stat.mode & 0o444))) fail();
    if (options.checkCanonical) {
      const pre = io.lstatSync(path);
      verify();
      if (!pre.isFile() || pre.isSymbolicLink() || pre.nlink !== 1 || !sameNode(stat, pre) || String(io.realpathSync(path)) !== path) fail();
    }
    const data = readFdBounded(fd, limit, { io });
    if (options.rejectEmpty && data.length === 0) (options.onEmpty ?? fail)();
    const after = io.fstatSync(fd), current = io.lstatSync(path);
    verify();
    if (!sameNode(stat, current) || !current.isFile() || current.isSymbolicLink() || current.nlink !== 1 || after.nlink !== 1 ||
      (options.requireReadableMode && (!(after.mode & 0o444) || !(current.mode & 0o444))) ||
      stat.size !== data.length || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs ||
      current.size !== after.size || current.mtimeMs !== after.mtimeMs || current.ctimeMs !== after.ctimeMs ||
      data.includes(0) || (options.checkCanonical && String(io.realpathSync(path)) !== path)) fail();
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: options.ignoreBOM }).decode(data);
    return { data, stat: after, text };
  } finally {
    closeQuietly(fd, io);
  }
}

/** Identity alone cannot detect in-place substitution of an exclusive temporary file. */
export function verifyStagedFile(
  path: string,
  own: Stats,
  expected: Buffer,
  limit: number,
  fail: () => never,
): void {
  let reader: number | undefined;
  try {
    reader = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const before = fs.fstatSync(reader);
    if (!before.isFile() || before.nlink !== 1 || !sameNode(before, own)) fail();
    const data = readFdBounded(reader, limit), after = fs.fstatSync(reader), current = fs.lstatSync(path);
    if (!data.equals(expected) || after.nlink !== 1 || before.size !== data.length ||
      after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs ||
      !current.isFile() || current.nlink !== 1 || !sameNode(current, own) ||
      current.size !== after.size || current.mtimeMs !== after.mtimeMs || current.ctimeMs !== after.ctimeMs) fail();
  } finally {
    closeQuietly(reader);
  }
}

export interface ExclusiveLockHandle {
  verify(): void;
  release(): void;
}

/** Conservative cooperative lock via `O_CREAT | O_EXCL | O_NOFOLLOW` (0600).
 * Never reclaims a leftover lock by TTL; only unlinks if inode still matches `own`. */
export function acquireExclusiveLock(
  path: string,
  verifyParent: () => void,
  options: { busy: () => never; fail: () => never; waitMs?: number; payload?: string | (() => string) },
): ExclusiveLockHandle {
  const deadline = options.waitMs ? performance.now() + options.waitMs : 0;
  while (true) {
    verifyParent();
    let fd: number;
    try {
      fd = fs.openSync(path, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        if (options.waitMs && performance.now() < deadline) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
          continue;
        }
        options.busy();
      }
      throw error;
    }
    let own: Stats;
    try { own = fs.fstatSync(fd); }
    catch (error) { closeQuietly(fd); throw error; }
    const verify = () => {
      verifyParent();
      const current = fs.lstatSync(path);
      if (!own.isFile() || own.nlink !== 1 || !current.isFile() || current.nlink !== 1 || !sameNode(current, own)) options.fail();
    };
    const release = () => {
      try {
        verifyParent();
        const current = optionalStat(path);
        if (current?.isFile() && current.nlink === 1 && sameNode(current, own)) fs.unlinkSync(path);
      } catch { /* Conservative ownership check: never unlink a replacement. */ }
    };
    try {
      verify();
      const payload = typeof options.payload === "function"
        ? options.payload()
        : (options.payload ?? (JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }) + "\n"));
      fs.writeFileSync(fd, payload);
      fs.fsyncSync(fd);
    } catch (error) {
      release();
      throw error;
    } finally {
      closeQuietly(fd);
    }
    return { verify, release };
  }
}

export interface FileSnapshot {
  data?: Buffer;
  stat?: Stats;
}

export interface PrivateStateFilesOptions {
  directory: string;
  create?: boolean;
  fail: (code?: string) => never;
  assertDirectorySafe: (realDir: string) => void;
}

/** Shared private, bounded, optimistic atomic JSON state I/O + cooperative locking. */
export class PrivateStateFiles {
  private snapshots = new Map<string, FileSnapshot>();
  private dirs: DirChainEntry[] = [];
  readonly directory: string;
  private fail: (code?: string) => never;
  private assertDirectorySafe: (realDir: string) => void;

  constructor(options: PrivateStateFilesOptions) {
    this.directory = options.directory;
    this.fail = options.fail;
    this.assertDirectorySafe = options.assertDirectorySafe;
    this.assertDirectorySafe(this.directory);
    if (options.create) fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    if (!optionalStat(this.directory)) return;
    this.dirs = snapshotDirChain(this.directory, () => this.fail());
  }

  verify(): void {
    if (!this.dirs.length) {
      if (optionalStat(this.directory)) this.fail();
      return;
    }
    verifyDirChain(this.dirs, () => this.fail());
    this.assertDirectorySafe(fs.realpathSync(this.directory));
  }

  readSnapshot(name: string, maxBytes: number): FileSnapshot {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) this.fail();
    const path = resolve(this.directory, name);
    const snap = readSafeUtf8Snapshot(path, maxBytes, () => this.verify(), () => this.fail(), { requireReadableMode: true });
    return snap ? { data: snap.data, stat: snap.stat } : {};
  }

  load(name: string, maxBytes: number): unknown | undefined {
    const snapshot = this.readSnapshot(name, maxBytes);
    this.snapshots.set(name, snapshot);
    return snapshot.data === undefined ? undefined : JSON.parse(snapshot.data.toString("utf8"));
  }

  assertUnchanged(name: string, maxBytes: number): void {
    const before = this.snapshots.get(name);
    if (!before) this.fail();
    const current = this.readSnapshot(name, maxBytes);
    if (before.data
      ? !current.data || !current.stat || !sameNode(before.stat!, current.stat) || !before.data.equals(current.data)
      : current.data !== undefined) {
      this.fail();
    }
  }

  save(
    name: string,
    value: unknown,
    options: { maxBytes: number; budgetCode: string; verifyStaged?: boolean; verifySaved?: boolean },
  ): void {
    if (!this.dirs.length || !this.snapshots.has(name) || !Number.isSafeInteger(options.maxBytes) || options.maxBytes < 0) this.fail();
    const data = JSON.stringify(value) + "\n";
    if (Buffer.byteLength(data, "utf8") > options.maxBytes) this.fail(options.budgetCode);
    const unchanged = () => this.assertUnchanged(name, options.maxBytes);
    const path = resolve(this.directory, name);
    const temp = path + ".tmp-" + randomUUID();
    let fd: number | undefined, dir: number | undefined, own: Stats | undefined, renamed = false;
    const verifyTemp = () => {
      this.verify();
      const stat = fs.lstatSync(temp);
      if (!own || !stat.isFile() || stat.nlink !== 1 || !sameNode(stat, own) || fs.fstatSync(fd!).nlink !== 1) this.fail();
    };
    try {
      unchanged();
      dir = fs.openSync(this.directory, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      if (!sameNode(fs.fstatSync(dir), this.dirs[0]!.stat)) this.fail();
      fd = fs.openSync(temp, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW, 0o600);
      own = fs.fstatSync(fd);
      verifyTemp();
      fs.writeFileSync(fd, data);
      fs.fsyncSync(fd);
      verifyTemp();
      unchanged();
      const expected = options.verifyStaged || options.verifySaved ? Buffer.from(data, "utf8") : undefined;
      if (options.verifyStaged) {
        verifyStagedFile(temp, own, expected!, options.maxBytes, () => this.fail());
        verifyTemp();
      }
      fs.renameSync(temp, path);
      renamed = true;
      fs.fsyncSync(dir);
      const saved = this.readSnapshot(name, options.maxBytes);
      if (options.verifySaved && (!saved.stat || !saved.data || !sameNode(saved.stat, own) || !saved.data.equals(expected!))) {
        this.fail();
      }
      this.snapshots.set(name, saved);
    } finally {
      if (!renamed && own) { try { verifyTemp(); fs.unlinkSync(temp); } catch { /* Never unlink a replacement. */ } }
      closeQuietly(fd);
      closeQuietly(dir);
    }
  }

  lock(lockName: string, busyCode = "busy", payload?: string | (() => string)): ExclusiveLockHandle {
    if (!this.dirs.length) this.fail();
    const path = resolve(this.directory, lockName);
    return acquireExclusiveLock(path, () => this.verify(), {
      busy: () => this.fail(busyCode),
      fail: () => this.fail(),
      payload,
    });
  }
}
