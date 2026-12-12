import { opendirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { z } from "zod";
import { optionalStat, readSafe, writePrivateJson } from "../../bridge/secure-json-file.js";
import { validateCwd } from "../../config.js";
import { redact } from "../../logger.js";
import type { BrainMcpOptions } from "../brain-mcp.js";
import type { SessionInfo } from "../types.js";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const record = z.strictObject({ id: z.string().regex(uuid), cwd: z.string(), sent: z.boolean(), identity: z.string().optional() });
type Owner = z.infer<typeof record>;
const invalid = () => new Error("claude_session_unavailable");
const fileLimit = 32 * 1024 * 1024;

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
    // readSafe uses O_NOFOLLOW|O_NONBLOCK, checks parent chains, nlink and both
    // fstats, and decodes fatal UTF-8. Reject partial or oversized transcripts.
    const size = optionalStat(file)?.size;
    if (!owner.sent || !size || size > fileLimit || size > budget.remaining || realpathSync(file) !== file) throw invalid();
    budget.remaining -= size;
    const { stat, data } = readSafe(file, size);
    if (owner.identity && owner.identity !== `${stat.dev}:${stat.ino}` || data.at(-1) !== 10) throw invalid();
    let found = false, title = "", summary = "", start = 0;
    for (let lines = 0; start < data.length; lines++) {
      const end = data.indexOf(10, start);
      if (end < 0 || end - start > 16 * 1024 * 1024 || lines >= 50_000) throw invalid();
      const row = JSON.parse(data.toString("utf8", start, end)); start = end + 1;
      if (!row || typeof row.type !== "string" || row.sessionId !== undefined && row.sessionId !== id ||
          row.cwd !== undefined && row.cwd !== cwd) throw invalid();
      if (row.cwd === cwd && row.sessionId === id) found = true;
      if (row.type === "custom-title" && typeof row.customTitle === "string") title = row.customTitle;
      if (row.type === "summary" && typeof row.summary === "string") summary = row.summary;
    }
    if (!found) throw invalid();
    const updatedAt = stat.mtime.toISOString();
    const clean = redact((title || summary).slice(0, 2048)).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").trim().slice(0, 120);
    return { sessionId: id, cwd, updatedAt, title: clean || `${id.slice(0, 8)} · ${updatedAt}` };
  }
  resume(id: string, cwd: string): "--session-id" | "--resume" {
    try {
      const { owner } = this.load(id);
      if (!owner || owner.cwd !== cwd) throw invalid();
      if (!owner.sent && !optionalStat(this.file(id, cwd))) return "--session-id";
      this.inspect(owner, { remaining: fileLimit });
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
