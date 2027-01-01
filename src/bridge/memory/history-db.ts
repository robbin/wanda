import { constants as C, chmodSync, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readSync,
  readdirSync, realpathSync, rmdirSync, unlinkSync, writeSync, type Stats } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { closeQuietly, optionalStat, sameNode } from "../../core/safe-fs.js";
import { createHash, randomUUID } from "node:crypto";
import { dirname, resolve } from "node:path";
import { normalizeStandardEmoji } from "../../core/emoji.js";
import { canonicalPath, within } from "../../core/paths.js";
import { tokenizeForFts } from "../../core/search-terms.js";
import { log } from "../../logger.js";
import { cleanHistoryField, redactHistory } from "../../core/text-redaction.js";
import { isSensitivePath } from "../../policy/sensitive-paths.js";
import { protectedStatePaths, isProtectedStatePath } from "../../policy/state-paths.js";

export interface HistoryOptions {
  defaultCwd: string; allowedRoots: string[]; stateFile: string; historyArchiveEnabled?: boolean; now?: Date;
}
export type HistoryKind = "message" | "async" | "partial" | "scheduled";
const historyOrigins = ["interactive", "scheduled", "memory_consolidation", "review", "background"] as const;
export type HistoryOrigin = typeof historyOrigins[number];
export interface HistoryReactionMetadata {
  reaction?: string; reactionOnly?: true; reactionTarget?: string;
}
export interface HistoryEntry extends HistoryReactionMetadata {
  role: "user" | "assistant"; chatKey: string; threadId?: number; sessionId?: string; cwd?: string;
  kind: HistoryKind; text: string;
  origin: HistoryOrigin; // Selected by the caller, never inferred from agent/user text.
}
export const MAX_HISTORY_TEXT_CHARS = 16_000;
export const MAX_HISTORY_TEXT_CHARACTERS = MAX_HISTORY_TEXT_CHARS;
export const monthName = /^\d{4}-(?:0[1-9]|1[0-2])$/;
const archiveName = /^\d{4}-(?:0[1-9]|1[0-2])\.jsonl$/;

function fail(): never { throw new Error("unsafe history path"); }

function location(options: HistoryOptions, create: boolean) {
  const raw = resolve(options.defaultCwd), cwd = realpathSync(raw), directory = resolve(cwd, "history");
  const states = protectedStatePaths(options.stateFile);
  if (!options.allowedRoots.some(root => within(cwd, canonicalPath(root)) &&
      (within(raw, resolve(root)) || within(raw, canonicalPath(root)))) || states.some(s => within(s, cwd))) fail();
  for (const name of [raw, cwd]) {
    for (let p = name;; p = dirname(p)) {
      if (isSensitivePath(p) || isProtectedStatePath(p, states)) fail();
      if (p === dirname(p)) break;
    }
  }
  if (create) mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = optionalStat(directory);
  if (!create && !stat) throw new EmptyArchive();
  if (!stat?.isDirectory() || realpathSync(directory) !== directory) fail();
  if (create && (stat.mode & 0o7777) !== 0o700) chmodSync(directory, 0o700);
  return directory;
}

export { tokenizeForFts };

function limitText(text: string, maximum: number): string {
  let end = 0, count = 0;
  for (const char of text) { if (count++ >= maximum) break; end += char.length; }
  return text.slice(0, end);
}

export type AppendHistoryStatus = "appended" | "duplicate" | "disabled" | "empty" | "failed";
export interface AppendHistoryResult { status: AppendHistoryStatus; id?: string }

export interface HistoryRow extends Omit<HistoryEntry, "origin"> {
  ts: string; file: string; line: number; offset: number; anchor: string; truncated?: boolean; v?: 1 | 2; id?: string; origin?: HistoryOrigin;
}
function reactionMetadata(entry: HistoryReactionMetadata, allowOnly: boolean): HistoryReactionMetadata | undefined {
  if (typeof entry.reaction !== "string") return;
  const reaction = normalizeStandardEmoji(entry.reaction);
  if (!reaction) return;
  const metadata: HistoryReactionMetadata = { reaction };
  if (allowOnly && entry.reactionOnly === true) metadata.reactionOnly = true;
  const target = entry.reactionTarget;
  if (typeof target === "string" && target.length > 0 && target.length <= 256 &&
      !/[\p{Cc}\p{Cf}\s]/u.test(target) && redactHistory(target) === target) metadata.reactionTarget = target;
  return metadata;
}

type Row = HistoryRow;
export function parseHistoryRow(line: string, file: string, number: number, offset: number): Row | undefined {
  try {
    const row = JSON.parse(line) as Partial<Row> | null;
    if (!row || typeof row !== "object" || Array.isArray(row)) return;
    // v1 (including the original unversioned schema) carries no trusted source metadata.
    if (row.v === 2) {
      if (typeof row.id !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(row.id) ||
        !historyOrigins.includes(row.origin as HistoryOrigin)) return;
    } else if ((row.v !== undefined && row.v !== 1) || row.id !== undefined || row.origin !== undefined) return;
    if (typeof row.ts !== "string" || !Number.isFinite(Date.parse(row.ts)) ||
      !["user", "assistant"].includes(row.role ?? "") || typeof row.chatKey !== "string" ||
      !["message", "async", "partial", "scheduled"].includes(row.kind ?? "") || typeof row.text !== "string" || !row.text.trim() ||
      (row.sessionId !== undefined && typeof row.sessionId !== "string") ||
      (row.threadId !== undefined && (!Number.isSafeInteger(row.threadId) || row.threadId <= 0))) return;
    const anchor = row.v === 2 ? row.id! : `v1:${file.slice(0, -6)}:${offset}:${createHash("sha256").update(line).digest("hex").slice(0, 16)}`;
    const metadata = reactionMetadata(row, row.v === 2 && row.role === "assistant" && row.origin === "interactive" && row.kind === "message");
    // Only a validated emoji may bypass field cleaning, which removes ZWJ characters.
    const text = metadata?.reactionOnly && metadata.reaction ? metadata.reaction : limitText(cleanHistoryField(row.text), MAX_HISTORY_TEXT_CHARACTERS);
    if (redactHistory(anchor) !== anchor || row.sessionId && (row.sessionId.length > 256 || cleanHistoryField(row.sessionId) !== row.sessionId)) return;
    return { ts: new Date(row.ts).toISOString(), file, line: number, offset, anchor, text, ...metadata, v: row.v, id: row.id,
      role: row.role!, kind: row.kind!, origin: row.origin, chatKey: cleanHistoryField(row.chatKey).slice(0, 128),
      threadId: row.threadId, sessionId: row.sessionId, truncated: !!row.truncated || text.length < row.text.length,
      cwd: typeof row.cwd === "string" ? cleanHistoryField(row.cwd).slice(0, 512) : undefined };
  } catch { return; }
}


// SQLite stores each CREATE statement without its trailing semicolon. Check the actual
// definitions, including the FTS deletion trigger, rather than just a schema version.
const schema = [
  `CREATE TABLE indexed_files(filename TEXT PRIMARY KEY, mtime_ms REAL, size INTEGER, line_count INTEGER, identity TEXT)`,
  `CREATE TABLE messages(id INTEGER PRIMARY KEY, filename TEXT, line INTEGER, anchor TEXT,
  ts TEXT, sessionId TEXT, chatKey TEXT, origin TEXT, kind TEXT, role TEXT, body TEXT, normalized TEXT)`,
  `CREATE INDEX by_source ON messages(filename,line)`,
  `CREATE INDEX by_time ON messages(ts)`,
  `CREATE INDEX by_session ON messages(sessionId,chatKey,ts)`,
  `CREATE INDEX by_anchor ON messages(anchor)`,
  `CREATE VIRTUAL TABLE messages_fts USING fts5(tokens)`,
  `CREATE TRIGGER forget AFTER DELETE ON messages BEGIN DELETE FROM messages_fts WHERE rowid=old.id; END`,
];
function schemaReady(db: DatabaseSync) {
  const installed = new Set(db.prepare("SELECT sql FROM sqlite_schema").all().map(row => row.sql));
  return schema.every(sql => installed.has(sql));
}

// Size/mtime alone miss a same-length replacement or an edit with a restored mtime.
function identity(stat: Stats) { return `${stat.dev}:${stat.ino}:${stat.ctimeMs}`; }
function matches(file: Record<string, unknown> | undefined, stat: Stats) {
  return file?.size === stat.size && file.mtime_ms === stat.mtimeMs && file.identity === identity(stat);
}

function writer(db: DatabaseSync) {
  const add = db.prepare("INSERT INTO messages VALUES(NULL,?,?,?,?,?,?,?,?,?,?,?)");
  let seen: ReturnType<DatabaseSync["prepare"]> | undefined;
  const fts = db.prepare("INSERT INTO messages_fts(rowid,tokens) VALUES(?,?)");
  const save = db.prepare("INSERT OR REPLACE INTO indexed_files VALUES(?,?,?,?,?)");
  return {
    row(r: Row, tokens?: string) {
      // Offline retries can leave multiple physical records. Do not collapse
      // unrelated hand-edited/ambiguous anchors, only our idempotent IDs.
      if (r.id && /^idem-[a-f0-9]{32}$/.test(r.id)) {
        seen ??= db.prepare("SELECT 1 FROM messages WHERE anchor=?");
        if (seen.get(r.id)) return;
      }
      const { lastInsertRowid } = add.run(r.file, r.line, r.anchor, r.ts, r.sessionId ?? null, r.chatKey,
        r.origin ?? (r.kind === "scheduled" ? "scheduled" : "legacy"), r.kind, r.role, JSON.stringify(r), r.text.normalize("NFKC").toLowerCase());
      fts.run(lastInsertRowid, tokens ?? tokenizeForFts(r.text).join(" "));
    },
    file(name: string, stat: Stats, lines: number) { save.run(name, stat.mtimeMs, stat.size, lines, identity(stat)); },
  };
}

// Stream bounded lines, discarding incomplete tails and oversized rows.
function replay(path: string, filename: string, stat: Stats, write: ReturnType<typeof writer>) {
  const fd = openSync(path, C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK);
  try {
    const opened = fstatSync(fd);
    if (!sameNode(stat, opened) || opened.nlink !== 1 || !(opened.mode & 0o444) || realpathSync(path) !== path) fail();
    const buf = Buffer.allocUnsafe(256 * 1024), decoder = new TextDecoder("utf8", { fatal: true });
    const empty = Buffer.alloc(0);
    let offset = 0, lines = 0, start = 0, pending: Buffer = empty;
    while (offset < stat.size) {
      const n = readSync(fd, buf, 0, Math.min(buf.length, stat.size - offset), null);
      if (!n) fail();
      const chunk = buf.subarray(0, n);
      let pos = 0;
      while (pos < n) {
        const lf = chunk.indexOf(10, pos), end = lf < 0 ? n : lf;
        if (offset + end - start <= buf.length) {
          const part = buf.subarray(pos, end);
          // Complete lines need no copy. Only carry bytes across a buffer refill.
          pending = !pending.length && lf >= 0 ? part : Buffer.concat([pending, part]);
        }
        if (lf < 0) break;
        lines++;
        if (pending.length === offset + end - start) {
          let row;
          try { row = parseHistoryRow(decoder.decode(pending), filename, lines, start); } catch { /* invalid UTF-8 */ }
          if (row) write.row(row);
        }
        pos = lf + 1; start = offset + pos; pending = empty;
      }
      offset += n;
    }
    const end = fstatSync(fd);
    if (end.size !== stat.size || end.mtimeMs !== stat.mtimeMs || identity(end) !== identity(stat)) fail();
    write.file(filename, stat, lines);
  } finally { closeQuietly(fd); }
}
function inventory(db: DatabaseSync, dir: string) {
  const files = new Map(db.prepare("SELECT filename,mtime_ms,size,identity FROM indexed_files").all().map(r => [String(r.filename), r]));
  const current = new Map<string, Stats>(), dirty = new Set<string>();
  let unavailable = false;
  for (const name of readdirSync(dir).filter(n => archiveName.test(n)).sort()) {
    const stat = lstatSync(dir + "/" + name); // Canonical directory and exact YYYY-MM.jsonl basenames.
    if (!stat.isFile() || stat.nlink !== 1 || !(stat.mode & 0o444)) { unavailable = true; continue; }
    const old = files.get(name); files.delete(name);
    current.set(name, stat);
    if (!matches(old, stat)) dirty.add(name);
  }
  for (const name of files.keys()) dirty.add(name);
  return { current, dirty, removed: files.keys(), unavailable };
}
function sync(db: DatabaseSync, dir: string) {
  const { current, dirty, removed, unavailable } = inventory(db, dir);
  if (!dirty.size) return unavailable;
  // The earliest physical idem row wins. Removing its month can unmask a later
  // copy; inserting an earlier month can also displace the current winner.
  const first = [...dirty].sort()[0]!;
  if (db.prepare("SELECT 1 FROM messages WHERE filename>=? AND anchor GLOB 'idem-*' LIMIT 1").get(first))
    for (const name of current.keys()) if (name >= first) dirty.add(name);
  const write = writer(db), drop = db.prepare("DELETE FROM messages WHERE filename=?");
  for (const name of dirty) drop.run(name);
  const forget = db.prepare("DELETE FROM indexed_files WHERE filename=?");
  for (const name of removed) forget.run(name);
  for (const [name, stat] of current) if (dirty.has(name)) replay(resolve(dir, name), name, stat, write);
  return unavailable;
}

export class EmptyArchive extends Error {}

function retireLegacyCache(dir: string, stateFile: string) {
  try {
    const stat = optionalStat(dir);
    if (!stat?.isDirectory() || stat.uid !== process.getuid?.() || realpathSync(dir) !== dir ||
        within(canonicalPath(stateFile), dir)) return;
    const names = readdirSync(dir);
    if (!names.includes("index.sqlite") || !names.every(name => {
      if (!/^index\.sqlite(?:-wal|-shm|-journal)?$/.test(name)) return false;
      const file = lstatSync(resolve(dir, name));
      return file.isFile() && file.uid === stat.uid && file.nlink === 1;
    })) return;
    for (const name of names) unlinkSync(resolve(dir, name));
    rmdirSync(dir);
  } catch { /* Optional cache maintenance must never block the archive. */ }
}

export function withHistory<T>(options: HistoryOptions, work: (db: DatabaseSync, unavailable: boolean) => T, rebuild = false): T {
  return historyTransaction(options, work, rebuild);
}

function beginHistory(db: DatabaseSync, dir: string, existing: boolean, rebuild: boolean, writing: boolean) {
  db.exec("PRAGMA busy_timeout=2000");
  if (existing && !writing && !rebuild) {
    db.exec("PRAGMA query_only=ON; BEGIN");
    if (schemaReady(db) && db.prepare("PRAGMA journal_mode").get()?.journal_mode === "wal") {
      const { dirty, unavailable } = inventory(db, dir);
      if (!dirty.size) return unavailable; // Keep this WAL snapshot through work().
    }
    // Never upgrade a stale read snapshot (SQLITE_BUSY_SNAPSHOT). Recheck everything
    // after obtaining the reservation: another process may already have synced it.
    db.exec("ROLLBACK; PRAGMA query_only=OFF");
  }
  db.exec("PRAGMA journal_mode=WAL; BEGIN IMMEDIATE");
  if (rebuild || !schemaReady(db)) {
    db.exec("DROP TABLE IF EXISTS messages; DROP TABLE IF EXISTS messages_fts; DROP TABLE IF EXISTS indexed_files;");
    db.exec(schema.join(";\n"));
  }
  const unavailable = sync(db, dir);
  if (!writing) db.exec("COMMIT; PRAGMA query_only=ON; BEGIN");
  return unavailable;
}

function historyTransaction<T>(options: HistoryOptions, work: (db: DatabaseSync, unavailable: boolean) => T, rebuild: boolean, appendDir?: string): T {
  const dir = appendDir ?? location(options, false), parent = resolve(canonicalPath(dirname(options.stateFile)), "cache", "history");
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
  const path = resolve(parent, createHash("sha256").update(dir).digest("hex").slice(0, 24) + ".sqlite");
  if (within(parent, dir) || canonicalPath(options.stateFile) === path) fail();
  if (!optionalStat(parent)) {
    if (canonicalPath(parent) !== parent) fail();
    mkdirSync(parent, { recursive: true, mode: 0o700 });
  }
  if (realpathSync(parent) !== parent) fail();
  const files = ["", "-wal", "-shm", "-journal"].map(s => path + s);
  for (let attempt = 0;; attempt++) {
    let existing = false;
    for (const file of files) {
      const stat = optionalStat(file);
      if (file === path && stat) existing = true;
      if (stat && (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.())) fail();
      if (stat && stat.mode & 0o7177) chmodSync(file, 0o600); // No extra permission or special bits.
    }
    // Do not open/close a second raw descriptor on an existing SQLite database:
    // closing it can release POSIX locks held by other connections in this process.
    if (!existing) {
      const fd = openSync(path, C.O_CREAT | C.O_RDWR | C.O_NOFOLLOW, 0o600);
      try { fchmodSync(fd, 0o600); } finally { closeQuietly(fd); }
    }
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(path);
      const unavailable = beginHistory(db, dir, existing, rebuild, appendDir !== undefined);
      const result = work(db, unavailable);
      db.exec("COMMIT");
      retireLegacyCache(path.slice(0, -7), options.stateFile);
      return result;
    } catch (e) {
      // Never discard an index for contention, permissions, disk-full or application errors.
      if (attempt || ![11, 26].includes(Number((e as { errcode?: number }).errcode) & 255)) throw e;
      db?.close(); db = undefined;
      for (const file of files) if (optionalStat(file)) unlinkSync(file);
    } finally { db?.close(); }
  }
}
export function syncHistoryIndex(options: HistoryOptions, rebuild = false) {
  if (options.historyArchiveEnabled === false) return false;
  try { return withHistory(options, (_, unavailable) => !unavailable, rebuild); } catch { return false; }
}

export function appendHistoryChecked(options: HistoryOptions, entry: HistoryEntry & { idempotencyKey?: string }): AppendHistoryResult {
  if (options.historyArchiveEnabled === false) return { status: "disabled" };
  let saved: AppendHistoryResult | undefined;
  try {
    const redacted = redactHistory(entry.text), text = limitText(redacted, MAX_HISTORY_TEXT_CHARS);
    if (!text.trim()) return { status: "empty" };
    if (!historyOrigins.includes(entry.origin)) fail();
    const now = options.now ?? new Date(), ts = now.toISOString();
    const name = `${String(now.getFullYear()).padStart(4, "0")}-${String(now.getMonth() + 1).padStart(2, "0")}.jsonl`;
    if (!archiveName.test(name)) fail();
    const dir = location(options, true), path = resolve(dir, name);
    const id = entry.idempotencyKey ? "idem-" + createHash("sha256").update(entry.idempotencyKey).digest("hex").slice(0, 32) : randomUUID();
    const record = { v: 2, id, origin: entry.origin, ts, role: entry.role, chatKey: cleanHistoryField(entry.chatKey),
      ...(entry.threadId !== undefined ? { threadId: entry.threadId } : {}),
      ...(entry.sessionId ? { sessionId: cleanHistoryField(entry.sessionId) } : {}), ...(entry.cwd ? { cwd: cleanHistoryField(entry.cwd) } : {}), kind: entry.kind, text,
      ...reactionMetadata(entry, true), ...(text !== redacted ? { truncated: true } : {}) };
    const serialized = JSON.stringify(record), data = Buffer.from(serialized + "\n", "utf8");
    // v2 anchors are independent of physical position. Segment before taking the writer lock.
    const row = parseHistoryRow(serialized, name, 0, 0);
    let tokens: string | undefined, started = false;
    const append = (db?: DatabaseSync): AppendHistoryResult => {
      if (saved) return saved;
      if (entry.idempotencyKey && db?.prepare("SELECT 1 FROM messages WHERE anchor=?").get(id)) return { status: "duplicate", id };
      const previous = db?.prepare("SELECT * FROM indexed_files WHERE filename=?").get(name);
      started = true;
      const fd = openSync(path, C.O_RDWR | C.O_CREAT | C.O_APPEND | C.O_NOFOLLOW | C.O_NONBLOCK, 0o600);
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.nlink !== 1 || realpathSync(path) !== path || !sameNode(stat, lstatSync(path))) fail();
        if ((stat.mode & 0o7777) !== 0o600) fchmodSync(fd, 0o600);
        const last = Buffer.alloc(1);
        if (stat.size) readSync(fd, last, 0, 1, stat.size - 1);
        const torn = stat.size && last[0] !== 10;
        const bytes = torn ? Buffer.concat([Buffer.from("\n"), data]) : data;
        if (writeSync(fd, bytes, 0, bytes.length) !== bytes.length) fail();
        saved = { status: "appended", id };
        if (db) {
          const end = fstatSync(fd);
          const unchanged = previous ? matches(previous, stat) : stat.size === 0;
          if (torn || !unchanged || end.size !== stat.size + bytes.length) sync(db, dir);
          else {
            const write = writer(db), line = Number(previous?.line_count ?? 0) + 1;
            if (row) write.row({ ...row, line, offset: stat.size }, tokens);
            write.file(name, end, line);
          }
        }
        return saved;
      } finally { closeQuietly(fd); }
    };
    try {
      tokens = row && tokenizeForFts(row.text).join(" ");
      return historyTransaction(options, append, false, dir);
    } catch (e) {
      if (saved) return saved;
      if (started) throw e;
      return append(); // The plaintext archive remains writable even when SQLite isn't.
    }
  } catch {
    try { log("history_write_failed"); } catch { /* never interrupt the chat */ }
    return saved ?? { status: "failed" };
  }
}
export function appendHistory(options: HistoryOptions, entry: HistoryEntry) { appendHistoryChecked(options, entry); }

// Existing handoff consumers need full rows, not search excerpts.
export function scanHistory(options: HistoryOptions, scope?: {
  chatKey: string; sessionId: string; since: string; until: string; limit: number;
}) {
  try {
    if (options.historyArchiveEnabled === false) fail();
    return withHistory(options, (db, unavailable) => ({
      // Scope before LIMIT. Indexed timestamps are normalized ISO UTC strings.
      rows: (scope ? db.prepare(`SELECT body FROM messages
        WHERE sessionId=? AND chatKey=? AND ts BETWEEN ? AND ? AND origin='interactive' AND kind!='scheduled'
        ORDER BY ts DESC,filename DESC,line DESC LIMIT ?`)
        .all(scope.sessionId, scope.chatKey, scope.since, scope.until, scope.limit)
        : db.prepare("SELECT body FROM messages ORDER BY ts DESC,filename DESC,line DESC LIMIT 1000").all())
        .map(r => JSON.parse(String(r.body)) as HistoryRow), unavailable, budgetReached: false,
    }));
  } catch { return { rows: [] as HistoryRow[], unavailable: true, budgetReached: false }; }
}
