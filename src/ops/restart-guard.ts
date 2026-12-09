import * as fs from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, resolve } from "node:path";
import { log } from "../logger.js";
import { getOwnProcessFingerprint } from "./process-fingerprint.js";

export const RESTART_WINDOW_MS = 300_000;
export const RESTART_THRESHOLD = 3;
export const RESTART_TRIPPED_MESSAGE = "Restart circuit breaker tripped (3 abnormal restarts within 5 minutes); inspect logs then run start/restart to resume";
export interface RestartGuardState {
  version: 1;
  failures: string[];
  trippedAt?: string;
  lastStart?: { pid: number; startTime?: string; startedAt: string };
}
type GuardEvent = "restart_guard_state_invalid" | "restart_circuit_open";
export type RestartGuardIO = Pick<typeof fs, "lstatSync" | "realpathSync" | "mkdirSync" | "openSync" | "closeSync" | "fstatSync" | "readSync" | "writeFileSync" | "fsyncSync" | "fchmodSync" | "renameSync" | "unlinkSync">;
export interface RestartGuardOptions {
  fs?: RestartGuardIO;
  now?: () => number;
  log?: (event: GuardEvent) => void;
  fingerprint?: () => { pid: number; startTime?: string };
}
const missing = (e: unknown) => (e as NodeJS.ErrnoException).code === "ENOENT";
const same = (a: fs.Stats, b: fs.Stats) => a.dev === b.dev && a.ino === b.ino;
const timestamp = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(v) && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;
function valid(v: unknown): v is RestartGuardState {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const s = v as RestartGuardState;
  return Object.keys(s).every(key => ["version", "failures", "trippedAt", "lastStart"].includes(key)) &&
    s.version === 1 && Array.isArray(s.failures) && s.failures.length <= 100 && s.failures.every(timestamp) &&
    (s.trippedAt === undefined || timestamp(s.trippedAt)) && (s.lastStart === undefined ||
      !!s.lastStart && typeof s.lastStart === "object" && !Array.isArray(s.lastStart) &&
      Object.keys(s.lastStart).every(key => ["pid", "startTime", "startedAt"].includes(key)) && Number.isSafeInteger(s.lastStart.pid) && s.lastStart.pid > 0 && timestamp(s.lastStart.startedAt) &&
      (s.lastStart.startTime === undefined || typeof s.lastStart.startTime === "string" && s.lastStart.startTime.length > 0 && s.lastStart.startTime.length <= 256));
}
export const restartGuardPath = (stateFile: string): string => resolve(dirname(stateFile), "restart-guard.json");

/** Optimistic, private atomic state. Invalid/unreadable/raced state is never repaired implicitly. */
export class RestartGuard {
  readonly path: string;
  invalid = false;
  private io: RestartGuardIO;
  private now: () => number;
  private emit: (event: GuardEvent) => void;
  constructor(stateFile: string, private options: RestartGuardOptions = {}) {
    this.path = restartGuardPath(stateFile);
    this.io = options.fs ?? fs; this.now = options.now ?? Date.now; this.emit = options.log ?? log;
  }
  private bad(): void {
    if (!this.invalid) this.emit("restart_guard_state_invalid");
    this.invalid = true;
  }
  private directories(create: boolean): () => void {
    const directory = dirname(this.path);
    if (create) this.io.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const dirs: Array<{ path: string; real: string; stat: fs.Stats }> = [];
    for (let p = directory;; p = dirname(p)) {
      let stat: fs.Stats;
      try { stat = this.io.lstatSync(p); }
      catch (e) { if (!create && missing(e)) continue; throw e; }
      // System aliases such as /var are allowed, but the state directory itself is not an alias.
      if (p === directory ? !stat.isDirectory() || stat.isSymbolicLink() : !stat.isDirectory() && !stat.isSymbolicLink()) throw new Error();
      dirs.push({ path: p, real: String(this.io.realpathSync(p)), stat });
      if (dirname(p) === p) break;
    }
    return () => {
      for (const d of dirs) if (!same(this.io.lstatSync(d.path), d.stat) || String(this.io.realpathSync(d.path)) !== d.real) throw new Error();
    };
  }
  private read(): { state: RestartGuardState; bytes?: Buffer; stat?: fs.Stats } {
    const verify = this.directories(false);
    let before: fs.Stats;
    try { before = this.io.lstatSync(this.path); }
    catch (e) { if (missing(e)) return { state: { version: 1, failures: [] } }; throw e; }
    if (!before.isFile() || before.nlink !== 1 || !(before.mode & 0o444) || before.size > 32 * 1024) throw new Error();
    const fd = this.io.openSync(this.path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const opened = this.io.fstatSync(fd);
      if (!same(before, opened) || !opened.isFile() || opened.nlink !== 1) throw new Error();
      const buffer = Buffer.alloc(32 * 1024 + 1); let length = 0;
      while (length < buffer.length) {
        const count = this.io.readSync(fd, buffer, length, buffer.length - length, null);
        if (!count) break; length += count;
      }
      const after = this.io.fstatSync(fd), current = this.io.lstatSync(this.path);
      verify();
      if (length > 32 * 1024 || length !== opened.size || after.size !== opened.size || after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs ||
        !same(current, opened) || !current.isFile() || current.nlink !== 1 || after.nlink !== 1) throw new Error();
      const bytes = buffer.subarray(0, length), state: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
      if (!valid(state)) throw new Error();
      return { state, bytes, stat: after };
    } finally { this.io.closeSync(fd); }
  }
  inspect(): RestartGuardState | undefined {
    if (this.invalid) return undefined;
    try { return this.read().state; } catch { this.bad(); return undefined; }
  }
  private change(update: (s: RestartGuardState) => RestartGuardState, create = true): boolean {
    if (this.invalid) return false;
    let fd: number | undefined, dir: number | undefined, own: fs.Stats | undefined;
    let verify: (() => void) | undefined, renamed = false;
    const temp = this.path + ".tmp-" + randomUUID();
    try {
      const verifyExisting = this.directories(false), before = this.read();
      if (!create && !before.bytes) return true;
      const next = update(before.state);
      verifyExisting();
      const verifyCreated = this.directories(true);
      verify = () => { verifyExisting(); verifyCreated(); }; verify();
      const unchanged = () => {
        verify!(); const current = this.read();
        if (before.bytes ? !current.bytes || !current.stat || !same(before.stat!, current.stat) || !before.bytes.equals(current.bytes) : current.bytes !== undefined) throw new Error();
      };
      dir = this.io.openSync(dirname(this.path), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      if (!same(this.io.fstatSync(dir), this.io.lstatSync(dirname(this.path)))) throw new Error();
      fd = this.io.openSync(temp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
      own = this.io.fstatSync(fd);
      const checkTemp = () => {
        verify!(); const a = this.io.fstatSync(fd!), b = this.io.lstatSync(temp);
        if (!same(a, own!) || !same(a, b) || !a.isFile() || !b.isFile() || a.nlink !== 1 || b.nlink !== 1) throw new Error();
      };
      checkTemp(); this.io.fchmodSync(fd, 0o600); this.io.writeFileSync(fd, JSON.stringify(next) + "\n"); this.io.fsyncSync(fd);
      checkTemp(); unchanged(); this.io.renameSync(temp, this.path); renamed = true; this.io.fsyncSync(dir);
      return true;
    } catch { this.bad(); return false; }
    finally {
      if (!renamed && own) try { verify?.(); const current = this.io.lstatSync(temp); if (same(current, own) && current.isFile() && current.nlink === 1) this.io.unlinkSync(temp); } catch { /* Never remove a replacement. */ }
      for (const descriptor of [fd, dir]) if (descriptor !== undefined) try { this.io.closeSync(descriptor); } catch { /* No raw paths in logs. */ }
    }
  }
  begin(): boolean {
    if (this.inspect()?.trippedAt) { this.emit("restart_circuit_open"); return false; }
    const fingerprint = this.options.fingerprint?.() ?? getOwnProcessFingerprint() ?? { pid: process.pid };
    this.change(s => ({ ...s, lastStart: { ...fingerprint, startedAt: new Date(this.now()).toISOString() } }));
    return true;
  }
  failure(): 0 | 1 {
    let tripped = false;
    this.change(s => {
      const now = this.now(), failures = s.failures.filter(time => now - Date.parse(time) >= 0 && now - Date.parse(time) <= RESTART_WINDOW_MS);
      failures.push(new Date(now).toISOString()); tripped = failures.length >= RESTART_THRESHOLD;
      return { ...s, failures, ...(tripped ? { trippedAt: new Date(now).toISOString() } : {}) };
    });
    if (tripped && !this.invalid) { this.emit("restart_circuit_open"); return 0; }
    return 1;
  }
  reset(): boolean { return this.change(s => ({ version: 1, failures: [], ...(s.lastStart ? { lastStart: s.lastStart } : {}) }), false); }
}
