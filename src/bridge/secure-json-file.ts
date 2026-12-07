// Shared bounded, no-follow reads and atomic writes for private cron state.
import { constants, closeSync, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, realpathSync, renameSync, unlinkSync, writeFileSync, type Stats } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname } from "node:path";
import { readFdBounded } from "./file-safety.js";

export const missing = (e: unknown) => (e as NodeJS.ErrnoException).code === "ENOENT";
export const same = (a: Stats, b: Stats) => a.dev === b.dev && a.ino === b.ino;
export function fail(): never { throw new Error("unsafe_cron_file"); }
export function close(fd?: number): void { if (fd !== undefined) { try { closeSync(fd); } catch { /* No native diagnostics. */ } } }
export function optionalStat(path: string): Stats | undefined { try { return lstatSync(path); } catch (e) { if (missing(e)) return; throw e; } }
// Snapshot the entire parent chain, including lexical symlink ancestors (e.g. macOS /var).
export function directories(path: string) {
  const snapshots: Array<{ path: string; canonical: string; stat: Stats }> = [];
  for (let p = dirname(path);; p = dirname(p)) {
    const canonical = realpathSync(p), stat = lstatSync(p);
    if (!stat.isDirectory() && !stat.isSymbolicLink()) fail();
    snapshots.push({ path: p, canonical, stat });
    if (dirname(p) === p) break;
  }
  if (snapshots[0]!.stat.isSymbolicLink()) fail();
  return snapshots;
}
export function verifyDirectories(dirs: ReturnType<typeof directories>): void {
  for (const d of dirs) if (!same(lstatSync(d.path), d.stat) || realpathSync(d.path) !== d.canonical) fail();
}
export function readSafe(path: string, limit: number): { data: Buffer; stat: Stats } {
  const dirs = directories(path), before = lstatSync(path);
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size > limit) fail();
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit || !same(stat, before)) fail();
    const data = readFdBounded(fd, limit), length = data.length;
    verifyDirectories(dirs);
    const after = lstatSync(path), end = fstatSync(fd);
    if (!same(after, stat) || !after.isFile() || after.isSymbolicLink() || after.nlink !== 1 || end.nlink !== 1 || end.size !== stat.size || end.mtimeMs !== stat.mtimeMs || end.ctimeMs !== stat.ctimeMs ||
      length > limit || data.subarray(0, length).includes(0)) fail();
    // Reject malformed UTF-8 rather than silently repairing JSON/prompt contents.
    new TextDecoder("utf-8", { fatal: true }).decode(data.subarray(0, length));
    return { data: data.subarray(0, length), stat };
  } finally { close(fd); }
}
// Optional validated snapshot closes the gap between schema validation and atomicWrite.
// { stat: undefined } explicitly means the destination was absent when validated.
export function writePrivateJson(path: string, data: string, expected?: { stat?: Stats }): void {
  let dir: number | undefined;
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const dirs = directories(path);
    dir = openSync(dirname(path), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!same(fstatSync(dir), dirs[0]!.stat)) fail();
    verifyDirectories(dirs); fchmodSync(dir, 0o700);
    const before = optionalStat(path);
    if (before && (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1)) fail();
    if (expected && (expected.stat ? !before || !same(expected.stat, before) || expected.stat.size !== before.size ||
      expected.stat.mtimeMs !== before.mtimeMs || expected.stat.ctimeMs !== before.ctimeMs : before !== undefined)) fail();
    atomicWrite(path, data, dirs, before);
  } finally { close(dir); }
}
export function atomicWrite(path: string, data: string, dirs: ReturnType<typeof directories>, before?: Stats): void {
  const temp = path + ".tmp." + randomBytes(8).toString("hex");
  let fd: number | undefined, dir: number | undefined, created = false;
  const verify = () => {
    verifyDirectories(dirs);
    const current = optionalStat(path);
    if (before ? !current || !same(current, before) || !current.isFile() || current.isSymbolicLink() || current.nlink !== 1 || current.mtimeMs !== before.mtimeMs || current.ctimeMs !== before.ctimeMs || current.size !== before.size : current !== undefined) fail();
  };
  try {
    verify();
    dir = openSync(dirname(path), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!same(fstatSync(dir), dirs[0]!.stat)) fail();
    fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); created = true;
    verify(); writeFileSync(fd, data); fsyncSync(fd);
    const tempStat = lstatSync(temp);
    if (!same(tempStat, fstatSync(fd)) || !tempStat.isFile() || tempStat.nlink !== 1) fail();
    verify(); renameSync(temp, path); created = false; fsyncSync(dir);
  } finally {
    close(fd); close(dir);
    if (created) { try { verifyDirectories(dirs); unlinkSync(temp); } catch { /* Never follow a changed parent to clean up. */ } }
  }
}
