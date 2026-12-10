import * as fs from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, resolve } from "node:path";
import { canonicalPath } from "../config.js";
import { captureProcessFingerprint, getOwnProcessFingerprint, isSameProcess, type ProcessFingerprint } from "./process-fingerprint.js";

export interface InstanceLockRecord {
  version: 1; pid: number; startTime?: string; token: string; acquiredAt: string;
}
export interface InstanceLockDependencies {
  fs?: typeof fs;
  probe?: (pid: number) => void;
  capture?: (pid: number) => ProcessFingerprint | undefined;
  ownFingerprint?: () => ProcessFingerprint | undefined;
}
export type InstanceLockStatus = "missing" | "stale" | "occupied" | "unknown";
export interface InstanceLock { readonly path: string; readonly recovered: boolean; verify(): void; release(): void }
export class InstanceLockError extends Error {
  constructor(readonly reason: "occupied" | "unsafe") { super("Instance lock " + reason + "."); }
}
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
const same = (a: fs.Stats, b: fs.Stats) => a.dev === b.dev && a.ino === b.ino;
const unsafe = (): never => { throw new InstanceLockError("unsafe"); };
export const instanceLockPath = (stateFile: string): string => resolve(dirname(canonicalPath(stateFile)), "wanda.lock");

function directory(stateFile: string, io: typeof fs, create: boolean) {
  const raw = dirname(resolve(stateFile)), path = instanceLockPath(stateFile), parent = dirname(path);
  // Permit system ancestor aliases (/var -> /private/var), never an aliased state directory.
  const checkRaw = () => {
    try { const s = io.lstatSync(raw); if (!s.isDirectory() || s.isSymbolicLink()) unsafe(); }
    catch (error) { if (!missing(error)) throw error; }
    if (instanceLockPath(stateFile) !== path) unsafe();
  };
  checkRaw();
  const paths: string[] = [];
  for (let p = parent;; p = dirname(p)) { paths.unshift(p); if (p === dirname(p)) break; }
  const pinned: Array<{ path: string; stat: fs.Stats }> = [];
  const verify = () => {
    checkRaw();
    for (const item of pinned) {
      const now = io.lstatSync(item.path);
      if (!now.isDirectory() || now.isSymbolicLink() || !same(now, item.stat)) unsafe();
    }
  };
  for (const p of paths) {
    verify();
    let s: fs.Stats;
    try { s = io.lstatSync(p); }
    catch (error) {
      if (!missing(error)) throw error;
      if (!create) continue;
      try { io.mkdirSync(p, { mode: 0o700 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
      s = io.lstatSync(p);
    }
    if (!s.isDirectory() || s.isSymbolicLink()) unsafe();
    pinned.push({ path: p, stat: s });
  }
  verify();
  return { path, verify };
}
function read(path: string, io: typeof fs, verify: () => void): { record: InstanceLockRecord; stat: fs.Stats } | undefined {
  verify();
  let before: fs.Stats;
  try { before = io.lstatSync(path); } catch (error) { if (missing(error)) return; throw error; }
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size > 4096) unsafe();
  const fd = io.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const opened = io.fstatSync(fd);
    if (!same(before, opened) || !opened.isFile() || opened.nlink !== 1) unsafe();
    const buffer = Buffer.alloc(4097); let length = 0;
    while (length < buffer.length) {
      const n = io.readSync(fd, buffer, length, buffer.length - length, null);
      if (!n) break; length += n;
    }
    const after = io.fstatSync(fd), current = io.lstatSync(path);
    verify();
    if (length > 4096 || length !== opened.size || after.size !== opened.size ||
      after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs || after.nlink !== 1 ||
      !same(current, opened) || !current.isFile() || current.nlink !== 1) unsafe();
    const record = JSON.parse(buffer.subarray(0, length).toString("utf8")) as InstanceLockRecord;
    if (!record || record.version !== 1 || !Number.isSafeInteger(record.pid) || record.pid <= 0 ||
      typeof record.token !== "string" || !/^[a-f0-9-]{36}$/.test(record.token) ||
      typeof record.acquiredAt !== "string" || !Number.isFinite(Date.parse(record.acquiredAt)) ||
      (record.startTime !== undefined && (typeof record.startTime !== "string" || !record.startTime.trim() || record.startTime.length > 256))) unsafe();
    return { record, stat: after };
  } finally { io.closeSync(fd); }
}
function status(record: InstanceLockRecord, deps: InstanceLockDependencies): "stale" | "occupied" {
  try { (deps.probe ?? (pid => { process.kill(pid, 0); }))(record.pid); }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH" ? "stale" : "occupied"; }
  if (record.startTime) {
    const current = (deps.capture ?? captureProcessFingerprint)(record.pid);
    if (current && !isSameProcess({ pid: record.pid, startTime: record.startTime }, current)) return "stale";
  }
  return "occupied";
}
/** No mkdir, reclamation, or state writes. Unreadable/ambiguous locks fail closed. */
export function inspectInstanceLock(stateFile: string, deps: InstanceLockDependencies = {}): InstanceLockStatus {
  try {
    const io = deps.fs ?? fs, d = directory(stateFile, io, false), entry = read(d.path, io, d.verify);
    return entry ? status(entry.record, deps) : "missing";
  } catch { return "unknown"; }
}
export function acquireInstanceLock(stateFile: string, deps: InstanceLockDependencies = {}): InstanceLock {
  const io = deps.fs ?? fs;
  try {
    const d = directory(stateFile, io, true), path = d.path;
    const create = (recovered: boolean): InstanceLock => {
      d.verify();
      const token = randomUUID(), own = (deps.ownFingerprint ?? getOwnProcessFingerprint)();
      const record: InstanceLockRecord = { version: 1, pid: process.pid,
        ...(own?.pid === process.pid ? { startTime: own.startTime } : {}), token, acquiredAt: new Date().toISOString() };
      const fd = io.openSync(path, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
      let stat: fs.Stats;
      try {
        stat = io.fstatSync(fd);
        d.verify();
        const now = io.lstatSync(path);
        if (!same(stat, now) || !stat.isFile() || stat.nlink !== 1 || now.nlink !== 1) unsafe();
        io.fchmodSync(fd, 0o600); io.writeFileSync(fd, JSON.stringify(record) + "\n"); io.fsyncSync(fd);
        d.verify();
      } finally { io.closeSync(fd); }
      let released = false;
      const verify = () => {
        if (released) unsafe();
        const current = read(path, io, d.verify);
        if (!current || !same(stat, current.stat) || current.record.token !== token) unsafe();
      };
      verify();
      return { path, recovered, verify, release() {
        if (released) return;
        try { verify(); io.unlinkSync(path); } catch { /* Never remove a successor or traverse replaced parents. */ }
        released = true;
      } };
    };
    try { return create(false); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    const old = read(path, io, d.verify);
    if (!old || status(old.record, deps) !== "stale") throw new InstanceLockError("occupied");
    // Serialize reclaimers for THIS generation. A delayed contender must recheck both
    // inode and token under this exclusive claim before unlinking. Never rename over
    // a possibly newer lock. Interrupted claims intentionally require manual inspection.
    const claim = path + ".reclaim." + old.record.token;
    d.verify();
    try { io.mkdirSync(claim, { mode: 0o700 }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new InstanceLockError("occupied");
      throw error;
    }
    const claimStat = io.lstatSync(claim);
    try {
      const current = read(path, io, d.verify);
      if (!current || !same(current.stat, old.stat) || current.record.token !== old.record.token ||
        status(current.record, deps) !== "stale") throw new InstanceLockError("occupied");
      d.verify(); io.unlinkSync(path);
      try { return create(true); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new InstanceLockError("occupied");
        throw error;
      }
    } finally {
      try { d.verify(); if (same(claimStat, io.lstatSync(claim))) io.rmdirSync(claim); } catch { /* Fail closed on changed parents/claims. */ }
    }
  } catch (error) {
    if (error instanceof InstanceLockError) throw error;
    throw new InstanceLockError("unsafe");
  }
}
