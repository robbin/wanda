import { constants, closeSync, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { z } from "zod";
import type { SessionInfo } from "../types.js";
import { redact } from "../../logger.js";
import { directories, optionalStat, same, verifyDirectories } from "../../bridge/secure-json-file.js";

export const MAX_SESSION_HEADER_BYTES = 64 * 1024;
export const MAX_SESSION_SCAN_BYTES = 256 * 1024;
const headerSchema = z.object({ type: z.literal("session"), version: z.number().int().positive().optional(),
  id: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/), timestamp: z.string().refine(s => Number.isFinite(Date.parse(s))),
  cwd: z.string().refine(s => isAbsolute(s) && !/[\p{Cc}\p{Cf}]/u.test(s)),
});
export const piSessionDirectory = (stateFile: string): string => resolve(dirname(stateFile), "pi-sessions");
function fail(): never { throw new Error("unsafe_pi_sessions"); }
export function ensurePiSessionDirectory(stateFile: string): string {
  const path = piSessionDirectory(stateFile), missing: string[] = [];
  for (let p = path; !optionalStat(p); p = dirname(p)) missing.unshift(p);
  for (const p of missing) {
    const parents = directories(p); verifyDirectories(parents);
    try { mkdirSync(p, { mode: 0o700 }); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") fail(); }
    verifyDirectories(parents);
    if (!lstatSync(p).isDirectory() || lstatSync(p).isSymbolicLink()) fail();
  }
  const dirs = directories(resolve(path, ".probe"));
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!same(fstatSync(fd), dirs[0]!.stat)) fail();
    verifyDirectories(dirs); fchmodSync(fd, 0o700);
  } finally { if (fd !== undefined) closeSync(fd); }
  return path;
}
interface Scanned { file: string; info: SessionInfo }
function inspect(file: string): Scanned | undefined {
  let fd: number | undefined;
  try {
    const dirs = directories(file), before = lstatSync(file);
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1) return;
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || !same(stat, before)) return;
    const data = Buffer.alloc(MAX_SESSION_SCAN_BYTES);
    let length = 0;
    while (length < data.length) {
      const n = readSync(fd, data, length, data.length - length, null);
      if (!n) break;
      length += n;
    }
    const firstLf = data.subarray(0, length).indexOf(10);
    if (firstLf < 0 || firstLf > MAX_SESSION_HEADER_BYTES) return;
    const decode = (bytes: Buffer) => new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const header = headerSchema.parse(JSON.parse(decode(data.subarray(0, firstLf))));
    let name: string | undefined, excerpt: string | undefined, start = firstLf + 1;
    // Do not parse a cut-off last line. Real session transcripts may be arbitrarily large.
    for (let lines = 0; lines < 128 && start < length; lines++) {
      const lf = data.subarray(0, length).indexOf(10, start);
      if (lf < 0) {
        if (length < data.length) return; // Incomplete trailing JSONL in the inspected prefix is corrupt.
        break;
      }
      const entry: unknown = JSON.parse(decode(data.subarray(start, lf))); start = lf + 1;
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return;
      const e = entry as Record<string, unknown>;
      if (e.type === "session_info" && typeof e.name === "string") name = e.name;
      if (!excerpt && e.type === "message" && e.message && typeof e.message === "object") {
        const m = e.message as { role?: unknown; content?: unknown };
        if (m.role === "user") {
          if (typeof m.content === "string") excerpt = m.content;
          else if (Array.isArray(m.content)) excerpt = m.content.filter(b => b?.type === "text" && typeof b.text === "string").map(b => b.text).join(" ");
        }
      }
    }
    verifyDirectories(dirs);
    const end = fstatSync(fd), current = lstatSync(file);
    if (!same(current, stat) || !current.isFile() || current.nlink !== 1 || end.nlink !== 1 ||
      end.size !== stat.size || end.mtimeMs !== stat.mtimeMs || end.ctimeMs !== stat.ctimeMs) return;
    const title = redact(name || excerpt || "").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").trim().slice(0, 120);
    return { file, info: { sessionId: header.id, cwd: header.cwd, ...(title ? { title } : {}), updatedAt: stat.mtime.toISOString() } };
  } catch { return undefined; }
  finally { if (fd !== undefined) closeSync(fd); }
}
function scan(sessionDir: string): Scanned[] {
  try {
    const dirs = directories(resolve(sessionDir, ".probe"));
    const results: Scanned[] = [];
    // Flat directory: never descend into symlinks or another engine's sessions.
    for (const entry of readdirSync(sessionDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
      const item = inspect(resolve(sessionDir, entry.name)); if (item) results.push(item);
    }
    verifyDirectories(dirs);
    return results.sort((a, b) => b.info.updatedAt!.localeCompare(a.info.updatedAt!));
  } catch { return []; }
}
export function listPiSessions(sessionDir: string, cwd?: string): SessionInfo[] {
  const all = scan(sessionDir), counts = new Map<string, number>();
  for (const { info } of all) counts.set(info.sessionId, (counts.get(info.sessionId) ?? 0) + 1);
  return all.filter(({ info }) => counts.get(info.sessionId) === 1 && (!cwd || resolve(info.cwd!) === resolve(cwd))).map(s => s.info);
}
export function findPiSessionFile(sessionDir: string, sessionId: string): string | undefined {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)) return;
  const matches = scan(sessionDir).filter(s => s.info.sessionId === sessionId);
  return matches.length === 1 ? matches[0]!.file : undefined;
}
