import { getOwnProcessFingerprint } from "../../ops/process-fingerprint.js";
import { constants, closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, realpathSync, renameSync, unlinkSync, writeFileSync, type Stats } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { dirname, resolve } from "node:path";
import { canonicalPath, within } from "../../config.js";
import { readFdBounded } from "../file-safety.js";
import { optionalMemoryStat, sameMemoryFile, type MemoryOptions } from "../memory/memory.js";

export const MAX_REVIEW_STATE_BYTES = 8 * 1024 * 1024;
export const hash = (value: string | Buffer): string => createHash("sha256").update(value).digest("hex");
export class ReviewError extends Error {
  constructor(readonly code: string) { super(code); }
}
export function reviewFail(code = "state_invalid"): never { throw new ReviewError(code); }
const close = (fd?: number) => { if (fd !== undefined) closeSync(fd); };
interface Snapshot { data?: Buffer; stat?: Stats }
/** Private, bounded, optimistic atomic state I/O. This is a cooperative lock, not a sandbox.
 * No TTL takeover: a leftover lock requires explicit operator investigation/removal. */
export class ReviewFiles {
  private snapshots = new Map<string, Snapshot>();
  private dirs: Array<{ path: string; real: string; stat: Stats }> = [];
  readonly directory: string;
  constructor(private options: MemoryOptions, create = false) {
    this.directory = resolve(dirname(options.stateFile));
    const canonical = canonicalPath(this.directory), brain = canonicalPath(options.defaultCwd);
    if (within(canonical, brain) || ["review.lock", "review-state.json", "review-proposals.json"].some(n => canonicalPath(resolve(this.directory, n)) === canonicalPath(options.stateFile))) reviewFail();
    if (create) mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    if (!optionalMemoryStat(this.directory)) return;
    for (let p = this.directory;; p = dirname(p)) {
      const stat = lstatSync(p), real = realpathSync(p);
      if (p === this.directory ? !stat.isDirectory() || stat.isSymbolicLink() : !stat.isDirectory() && !stat.isSymbolicLink()) reviewFail();
      this.dirs.push({ path: p, real, stat });
      if (dirname(p) === p) break;
    }
  }
  verify(): void {
    if (!this.dirs.length) { if (optionalMemoryStat(this.directory)) reviewFail(); return; }
    for (const d of this.dirs) if (!sameMemoryFile(lstatSync(d.path), d.stat) || realpathSync(d.path) !== d.real) reviewFail();
    if (within(realpathSync(this.directory), canonicalPath(this.options.defaultCwd))) reviewFail();
  }
  private read(name: string): Snapshot {
    this.verify(); const path = resolve(this.directory, name), before = optionalMemoryStat(path);
    if (!before) return {};
    if (!before.isFile() || before.nlink !== 1 || before.size > MAX_REVIEW_STATE_BYTES || !(before.mode & 0o444)) reviewFail();
    let fd: number | undefined;
    try {
      fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || !sameMemoryFile(before, stat)) reviewFail();
      const data = readFdBounded(fd, MAX_REVIEW_STATE_BYTES), after = fstatSync(fd), current = lstatSync(path);
      this.verify();
      if (!sameMemoryFile(stat, current) || !current.isFile() || current.nlink !== 1 || after.nlink !== 1 ||
        stat.size !== data.length || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs || data.includes(0)) reviewFail();
      new TextDecoder("utf-8", { fatal: true }).decode(data);
      return { data, stat: after };
    } finally { close(fd); }
  }
  load(name: "review-state.json" | "review-proposals.json"): unknown | undefined {
    const snapshot = this.read(name); this.snapshots.set(name, snapshot);
    return snapshot.data === undefined ? undefined : JSON.parse(snapshot.data.toString("utf8"));
  }
  save(name: "review-state.json" | "review-proposals.json", value: unknown): void {
    if (!this.dirs.length || !this.snapshots.has(name)) reviewFail();
    const data = JSON.stringify(value) + "\n";
    if (Buffer.byteLength(data) > MAX_REVIEW_STATE_BYTES) reviewFail("state_budget");
    const before = this.snapshots.get(name)!;
    const unchanged = () => {
      const current = this.read(name);
      if (before.data ? !current.data || !current.stat || !sameMemoryFile(before.stat!, current.stat) || !before.data.equals(current.data) : current.data !== undefined) reviewFail();
    };
    const path = resolve(this.directory, name), temp = path + ".tmp-" + randomUUID();
    let fd: number | undefined, dir: number | undefined, own: Stats | undefined, renamed = false;
    const verifyTemp = () => {
      this.verify(); const stat = lstatSync(temp);
      if (!own || !stat.isFile() || stat.nlink !== 1 || !sameMemoryFile(stat, own) || fstatSync(fd!).nlink !== 1) reviewFail();
    };
    try {
      unchanged();
      dir = openSync(this.directory, constants.O_RDONLY | constants.O_NOFOLLOW);
      if (!sameMemoryFile(fstatSync(dir), this.dirs[0]!.stat)) reviewFail();
      fd = openSync(temp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600); own = fstatSync(fd);
      verifyTemp(); writeFileSync(fd, data); fsyncSync(fd); verifyTemp(); unchanged();
      renameSync(temp, path); renamed = true; fsyncSync(dir);
      this.snapshots.set(name, this.read(name));
    } finally {
      if (!renamed && own) { try { verifyTemp(); unlinkSync(temp); } catch { /* Never unlink a replacement. */ } }
      close(fd); close(dir);
    }
  }
  lock(): { verify(): void; release(): void } {
    if (!this.dirs.length) reviewFail();
    this.verify(); const path = resolve(this.directory, "review.lock");
    let fd: number;
    try { fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); }
    catch (e) { if ((e as NodeJS.ErrnoException).code === "EEXIST") reviewFail("busy"); throw e; }
    const own = fstatSync(fd);
    const verify = () => {
      this.verify(); const current = lstatSync(path);
      if (!current.isFile() || current.nlink !== 1 || !sameMemoryFile(current, own)) reviewFail();
    };
    const release = () => { try { verify(); unlinkSync(path); } catch { /* Conservative ownership check. */ } };
    try { verify(); writeFileSync(fd, JSON.stringify({ pid: process.pid, startTime: getOwnProcessFingerprint()?.startTime, createdAt: new Date().toISOString() }) + "\n"); fsyncSync(fd); }
    catch (e) { release(); throw e; }
    finally { close(fd); }
    return { verify, release };
  }
}
