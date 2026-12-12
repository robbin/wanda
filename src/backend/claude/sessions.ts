import { constants, fstatSync, lstatSync, opendirSync, openSync, readSync, realpathSync, type Stats } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { z } from "zod";
import { close, directories, optionalStat, readSafe, same, verifyDirectories, writePrivateJson } from "../../bridge/secure-json-file.js";
import { validateCwd } from "../../config.js";
import { redact } from "../../logger.js";
import type { BrainMcpOptions } from "../brain-mcp.js";
import type { SessionInfo } from "../types.js";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const record = z.strictObject({ id: z.string().regex(uuid), cwd: z.string(), sent: z.boolean(), identity: z.string().optional() });
type Owner = z.infer<typeof record>;
const invalid = () => new Error("claude_session_unavailable");
const windowBytes = 256 * 1024, windowLines = 256;
const inspectionLimit = 2 * windowBytes + 1; // One lookbehind byte at the tail boundary.

function readWindow(fd: number, offset: number, length: number) {
  const data = Buffer.allocUnsafe(length);
  for (let pos = 0; pos < length;) {
    const n = readSync(fd, data, pos, length - pos, offset + pos);
    if (!n) throw invalid();
    pos += n;
  }
  return data;
}

function unchanged(before: Stats, after: Stats) {
  return same(before, after) && after.isFile() && after.nlink === 1 && before.size === after.size &&
    before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs;
}

/** Sample both ends through one verified descriptor. Align to LF in bytes
 * before decoding: either cut can fall inside a UTF-8 sequence or a large image. */
function transcriptEdges(file: string, owner: Owner, budget: { remaining: number }) {
  const dirs = directories(file), before = lstatSync(file);
  if (!owner.sent || !before.isFile() || before.nlink !== 1 || !before.size || realpathSync(file) !== file ||
      owner.identity && owner.identity !== `${before.dev}:${before.ino}`) throw invalid();
  const bytes = Math.min(before.size, inspectionLimit);
  if (bytes > budget.remaining) throw invalid();
  budget.remaining -= bytes;
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    verifyDirectories(dirs);
    if (!unchanged(before, stat)) throw invalid();
    const whole = stat.size <= inspectionLimit;
    const head = readWindow(fd, 0, whole ? stat.size : windowBytes);
    const tail = whole ? head : readWindow(fd, stat.size - windowBytes - 1, windowBytes + 1);
    const end = fstatSync(fd), current = lstatSync(file);
    verifyDirectories(dirs);
    if (!unchanged(stat, end) || !unchanged(stat, current) || realpathSync(file) !== file || tail.at(-1) !== 10) throw invalid();

    let headEnd = 0, tailStart = tail.length;
    for (let i = 0; i < windowLines; i++) {
      const lf = head.indexOf(10, headEnd);
      if (lf < 0) break;
      headEnd = lf + 1;
    }
    // For disjoint windows the first tail fragment may not be a complete row.
    const lower = whole ? headEnd : tail.indexOf(10) + 1;
    for (let i = 0; i < windowLines && tailStart > lower; i++) {
      tailStart = tail.lastIndexOf(10, tailStart - 2) + 1;
    }
    return { stat, head: head.subarray(0, headEnd), tail: tail.subarray(tailStart) };
  } finally { close(fd); }
}

/** Private receipts are the only discovery source. An encoded project path is neither
 * evidence of ownership nor a reversible encoding of cwd. Never enumerate HOME. */
export class ClaudeSessions {
  private readonly receipts?: string;
  private readonly projects: string;
  private readonly memory = new Map<string, Owner>();
  constructor(env: NodeJS.ProcessEnv, private brain?: BrainMcpOptions) {
    this.projects = resolve(env.CLAUDE_CONFIG_DIR ?? resolve(env.HOME || homedir(), ".claude"), "projects");
    if (brain) this.receipts = resolve(brain.stateFile + ".claude-sessions");
  }
  private file(id: string, cwd: string) {
    if (!uuid.test(id) || !cwd || /[\p{Cc}\p{Cf}]/u.test(cwd) || this.brain &&
        validateCwd(cwd, this.brain.allowedCwdRoots, this.brain.stateFile) !== cwd) throw invalid();
    return resolve(this.projects, cwd.replace(/[^a-zA-Z0-9]/g, "-"), id + ".jsonl");
  }
  private load(id: string) {
    if (!uuid.test(id)) throw invalid();
    if (!this.receipts) return { owner: this.memory.get(id) };
    const path = resolve(this.receipts, id);
    if (!optionalStat(path)) return {};
    const { data, stat } = readSafe(path, 16 * 1024);
    const owner = record.parse(JSON.parse(data.toString()));
    if (owner.id !== id || (stat.mode & 0o077)) throw invalid();
    return { owner, stat };
  }
  private save(owner: Owner, expected?: ReturnType<typeof optionalStat>) {
    if (this.receipts) writePrivateJson(resolve(this.receipts, owner.id), JSON.stringify(owner), { stat: expected });
    else this.memory.set(owner.id, owner);
  }
  create(id: string, cwd: string) {
    if (optionalStat(this.file(id, cwd)) || this.load(id).owner) throw invalid();
    this.save({ id, cwd, sent: false });
  }
  // Mark before handing any bytes to the pipe. An ambiguous write is never a new empty session.
  markSent(id: string) {
    const { owner, stat } = this.load(id);
    if (!owner) throw invalid();
    if (!owner.sent) this.save({ ...owner, sent: true }, stat);
  }
  pin(id: string) {
    const { owner, stat } = this.load(id);
    if (!owner?.sent || owner.identity) return;
    const file = optionalStat(this.file(id, owner.cwd));
    if (file?.isFile() && file.nlink === 1) this.save({ ...owner, identity: `${file.dev}:${file.ino}` }, stat);
  }
  private inspect(owner: Owner, budget: { remaining: number }): SessionInfo {
    const { id, cwd } = owner, file = this.file(id, cwd);
    const { stat, head, tail } = transcriptEdges(file, owner, budget);
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let found = false, title = "", summary = "";
    for (const data of [head, tail]) {
      for (let start = 0; start < data.length;) {
        const end = data.indexOf(10, start);
        const row = JSON.parse(decoder.decode(data.subarray(start, end))); start = end + 1;
        if (!row || typeof row.type !== "string" || row.sessionId !== undefined && row.sessionId !== id ||
            row.cwd !== undefined && row.cwd !== cwd) throw invalid();
        if (row.cwd === cwd && row.sessionId === id) found = true;
        if (row.type === "custom-title" && typeof row.customTitle === "string") title = row.customTitle;
        if (row.type === "summary" && typeof row.summary === "string") summary = row.summary;
      }
      if (!found) throw invalid(); // The tail cannot establish ownership on its own.
    }
    const updatedAt = stat.mtime.toISOString();
    const clean = redact((title || summary).slice(0, 2048)).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").trim().slice(0, 120);
    return { sessionId: id, cwd, updatedAt, title: clean || `${id.slice(0, 8)} · ${updatedAt}` };
  }
  resume(id: string, cwd: string): "--session-id" | "--resume" {
    try {
      const { owner } = this.load(id);
      if (!owner || owner.cwd !== cwd) throw invalid();
      if (!owner.sent && !optionalStat(this.file(id, cwd))) return "--session-id";
      this.inspect(owner, { remaining: inspectionLimit });
      return "--resume";
    } catch { throw invalid(); } // JSON parser diagnostics can contain private transcript bytes.
  }
  list(cwd = this.brain?.defaultCwd): SessionInfo[] {
    if (!cwd) return [];
    const results: SessionInfo[] = [], budget = { remaining: 64 * 1024 * 1024 };
    const visit = (id: string) => {
      try {
        const owner = this.load(id).owner;
        if (owner?.cwd === cwd && owner.sent) results.push(this.inspect(owner, budget));
      } catch { /* Never expose malformed or unavailable sessions. */ }
    };
    if (this.receipts) {
      try {
        if (realpathSync(this.receipts) !== this.receipts) return [];
        const dir = opendirSync(this.receipts);
        try {
          for (let n = 0; n < 1024 && budget.remaining; n++) {
            const entry = dir.readSync(); if (!entry) break;
            if (entry.isFile() && uuid.test(entry.name)) visit(entry.name);
          }
        } finally { dir.closeSync(); }
      } catch { return []; }
    } else for (const id of this.memory.keys()) visit(id);
    return results.sort((a, b) => b.updatedAt!.localeCompare(a.updatedAt!));
  }
}
