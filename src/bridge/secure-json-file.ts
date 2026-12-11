// Shared bounded, no-follow reads and atomic writes for private cron state.
import { constants, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, renameSync, unlinkSync, writeFileSync, type Stats } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname } from "node:path";
import {
  closeQuietly, isMissing, optionalStat, readSafeUtf8Snapshot, sameNode, snapshotDirChain, verifyDirChain,
  type DirChainEntry,
} from "./safe-io.js";

export const missing = isMissing;
export const same = sameNode;
export function fail(): never { throw new Error("unsafe_cron_file"); }
export const close = closeQuietly;
export { optionalStat };
// Snapshot the entire parent chain, including lexical symlink ancestors (e.g. macOS /var).
export function directories(path: string): DirChainEntry[] {
  return snapshotDirChain(dirname(path), fail);
}
export function verifyDirectories(dirs: DirChainEntry[]): void {
  verifyDirChain(dirs, fail);
}
export function readSafe(path: string, limit: number): { data: Buffer; stat: Stats } {
  const dirs = directories(path);
  // Returns the post-read verified fstat (identical to pre-read stat when unchanged); preserves ENOENT if missing.
  const snap = readSafeUtf8Snapshot(path, limit, () => verifyDirectories(dirs), fail, { allowMissing: false });
  if (!snap) fail();
  return { data: snap.data, stat: snap.stat };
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
