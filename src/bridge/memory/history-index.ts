import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, renameSync, unlinkSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { workerData } from "node:worker_threads";
import { acquireExclusiveLock, optionalStat, sameNode, snapshotDirChain, verifyDirChain } from "../safe-io.js";
import { cleanHistoryField, historyLocation, redactHistory, type HistoryOptions } from "./history.js";
import { digest, months, openMonth, type Archive, type Checkpoint, type Entry } from "./history-index-source.js";

let words: Intl.Segmenter | undefined;
function segmenter() { return words ??= new Intl.Segmenter("und", { granularity: "word" }); }
export function tokenizeForFts(text: string): string[] {
  const tokens: string[] = [];
  for (const part of segmenter().segment(text.normalize("NFKC").toLowerCase())) {
    if (part.isWordLike) tokens.push(part.segment);
  }
  return tokens;
}
/** MATCH sees quoted literals and our separators only. Non-word/over-budget input still has exact search. */
export function ftsExpression(query: string): string | undefined {
  if (query.length > 512) return;
  const tokens = [...new Set(tokenizeForFts(query))];
  if (!tokens.length || tokens.length > 32) return;
  const expression = tokens.map(t => '"' + t.replaceAll('"', '""') + '"').join(" OR ");
  if (Buffer.byteLength(expression) <= 1024) return expression;
}
const ftsDefinition = "USING fts5(tokens, tokenize='unicode61 remove_diacritics 2')";

function fail(): never { throw new Error("history cache unavailable"); }
class InvalidIndex extends Error {}
function privateDirectory(path: string, create: boolean) {
  if (create && !optionalStat(path)) mkdirSync(path, { mode: 0o700 });
  const s = lstatSync(path);
  if (!s.isDirectory() || s.uid !== process.getuid?.() || (s.mode & 0o7077)) fail();
}
function privateFile(path: string) {
  const s = optionalStat(path);
  if (s && (!s.isFile() || s.nlink !== 1 || s.uid !== process.getuid?.() || (s.mode & 0o7177))) fail();
  return s;
}
function cache(options: HistoryOptions, archive: Archive, create: boolean) {
  const hash = digest(archive.directory), state = dirname(resolve(options.stateFile));
  const root = resolve(state, "cache"), parent = resolve(root, "history"), dir = resolve(parent, hash.slice(0, 24));
  const directories = [state, root, parent, dir];
  for (const path of directories) privateDirectory(path, create);
  const chain = snapshotDirChain(dir, fail), path = resolve(dir, "index.sqlite");
  const verify = () => {
    verifyDirChain(chain, fail);
    for (const directory of directories) privateDirectory(directory, false);
  };
  const checkFiles = () => {
    verify();
    for (const name of readdirSync(dir)) privateFile(resolve(dir, name));
    // Even querying journal_mode on a read-only WAL database can create files.
    if (privateFile(path + "-wal") || privateFile(path + "-shm")) fail();
    return privateFile(path);
  };
  return { path, verify, checkFiles, meta: { schema_version: "2", parser_version: "1", redaction_version: "1", archive_dir_hash: hash,
    tokenizer_version: "word-nfkc-lower-1", icu_version: process.versions.icu ?? "unknown", resolved_locale: segmenter().resolvedOptions().locale } };
}
type Cache = ReturnType<typeof cache>;

// POSIX close() drops process-wide file locks. Serialize *all* header probes and connections
// to the published file in the bot and its worker. Other processes use SQLite's own locks.
export const historyConnectionGuard: Int32Array = workerData?.historyConnectionGuard ?? new Int32Array(new SharedArrayBuffer(4));
function published<T>(c: Cache, readOnly: boolean, use: (db: DatabaseSync) => T): T {
  if (Atomics.compareExchange(historyConnectionGuard, 0, 0, 1) !== 0) fail();
  try {
    const stat = c.checkFiles();
    if (!stat) fail();
    const fd = openSync(c.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!sameNode(stat, fstatSync(fd))) fail();
      const header = Buffer.alloc(20);
      if (readSync(fd, header, 0, header.length, 0) !== header.length || header.toString("ascii", 0, 16) !== "SQLite format 3\0") throw new InvalidIndex();
      if (header[18] === 2 || header[19] === 2) fail();
    } finally { closeSync(fd); }
    return connect(c.path, readOnly, db => {
      const current = c.checkFiles();
      if (!current || !sameNode(stat, current)) fail();
      if (readOnly) db.exec("BEGIN"); // One consistent snapshot through validation, tail merge and result projection.
      const required = db.prepare(`SELECT count(*) n FROM sqlite_schema WHERE type='table'
        AND name IN ('meta','messages','barriers','sync_state','messages_fts')`).get();
      if (required?.n !== 5) throw new InvalidIndex();
      const meta = new Map(db.prepare("SELECT key,value FROM meta").all().map(r => [r.key, r.value]));
      if (Object.entries(c.meta).some(([key, value]) => meta.get(key) !== value)) throw new InvalidIndex();
      return use(db);
    });
  } finally { Atomics.store(historyConnectionGuard, 0, 0); }
}
function connect<T>(path: string, readOnly: boolean, use: (db: DatabaseSync) => T): T {
  // Loading the experimental module on older Node 24 releases emits a warning, even without opening a DB.
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
  const db = new DatabaseSync(path, { readOnly, allowExtension: false, defensive: true });
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY");
    if (!readOnly) db.exec("PRAGMA busy_timeout=500; PRAGMA journal_mode=DELETE");
    return use(db);
  } finally { db.close(); }
}

const schema = `
CREATE VIRTUAL TABLE messages_fts ${ftsDefinition};
CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE sync_state(file TEXT PRIMARY KEY, dev TEXT NOT NULL, ino TEXT NOT NULL, size INTEGER NOT NULL,
  mtime_ns TEXT NOT NULL, ctime_ns TEXT NOT NULL, synced_offset INTEGER NOT NULL, line_count INTEGER NOT NULL,
  head_hash TEXT NOT NULL, tail_hash TEXT NOT NULL, has_partial_tail INTEGER NOT NULL DEFAULT 0);
CREATE TABLE messages(rowid INTEGER PRIMARY KEY, file TEXT NOT NULL, line INTEGER NOT NULL, offset INTEGER NOT NULL,
  anchor TEXT NOT NULL, v INTEGER NOT NULL, id TEXT, origin TEXT NOT NULL, is_scheduled INTEGER NOT NULL,
  is_internal INTEGER NOT NULL, ts TEXT NOT NULL, ts_ms INTEGER NOT NULL, role TEXT NOT NULL, kind TEXT NOT NULL,
  chat_key TEXT NOT NULL, thread_id INTEGER, session_id TEXT, cwd TEXT, text TEXT NOT NULL, truncated INTEGER NOT NULL,
  folded TEXT NOT NULL, source_ts TEXT NOT NULL, chat_identity TEXT NOT NULL, UNIQUE(file, offset));
CREATE TABLE barriers(file TEXT NOT NULL, offset INTEGER NOT NULL, reason TEXT NOT NULL, PRIMARY KEY(file, offset));
CREATE INDEX idx_messages_session_pos ON messages(session_id, file, offset);
CREATE INDEX idx_messages_anchor ON messages(anchor);
CREATE INDEX idx_messages_ts ON messages(ts_ms DESC, file DESC, offset DESC);
CREATE INDEX idx_messages_bucket ON messages(is_scheduled, ts_ms DESC, file DESC, offset DESC);`;

// Preserve distinct ownership and duplicate anchors without storing credentials as identifiers.
export function indexIdentifier(value: string): string {
  return /[\p{Cc}\p{Cf}]/u.test(value) || redactHistory(value) !== value ? "\x7f" + digest(value) : value;
}
function writer(db: DatabaseSync, memory = false) {
  const insert = db.prepare(`INSERT INTO ${memory ? "tail" : "messages"} VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const barrier = db.prepare(`INSERT INTO ${memory ? "tail_barriers" : "barriers"} VALUES (?,?,?)`);
  const fts = memory ? undefined : db.prepare("INSERT INTO messages_fts(rowid,tokens) VALUES(?,?)");
  let tailId = 0;
  return (file: string, entry: Entry) => {
    const r = entry.row;
    if (!r) { barrier.run(file, entry.offset, entry.reason!); return; }
    const origin = r.origin ?? "legacy", text = r.text, ts = Date.parse(r.ts);
    const anchor = indexIdentifier(r.anchor);
    const result = insert.run(memory ? --tailId : null, file, r.line, r.offset, anchor, r.v ?? 1, r.id ? anchor : null, origin,
      Number(origin === "scheduled" || r.kind === "scheduled"), Number(origin === "memory_consolidation" || origin === "review"),
      new Date(ts).toISOString(), ts, r.role, r.kind, cleanHistoryField(r.chatKey), r.threadId ?? null,
      r.sessionId ? indexIdentifier(r.sessionId) : null, typeof r.cwd === "string" ? cleanHistoryField(r.cwd) : null,
      text, Number(r.truncated === true), text.toLowerCase(),
      /^[0-9:.T+Z -]+$/.test(r.ts) ? r.ts : new Date(ts).toISOString(), digest(r.chatKey));
    fts?.run(result.lastInsertRowid, tokenizeForFts(text).join(" "));
  };
}
function checkpoints(db: DatabaseSync) {
  const rows = db.prepare("SELECT * FROM sync_state").all() as unknown as Checkpoint[];
  return new Map(rows.map(r => [r.file, r]));
}
function transaction(db: DatabaseSync, action: () => void) {
  db.exec("BEGIN IMMEDIATE");
  try { action(); db.exec("COMMIT"); }
  catch (error) { db.exec("ROLLBACK"); throw error; }
}
function forget(db: DatabaseSync, file: string) {
  db.prepare("DELETE FROM messages_fts WHERE rowid IN (SELECT rowid FROM messages WHERE file=?)").run(file);
  db.prepare("DELETE FROM messages WHERE file=?").run(file);
  db.prepare("DELETE FROM barriers WHERE file=?").run(file);
  db.prepare("DELETE FROM sync_state WHERE file=?").run(file);
}
function synchronize(db: DatabaseSync, loc: Archive) {
  const previous = checkpoints(db), names = new Set(months(loc)), put = writer(db);
  const save = db.prepare("INSERT OR REPLACE INTO sync_state VALUES(?,?,?,?,?,?,?,?,?,?,?)");
  for (const file of previous.keys()) if (!names.has(file)) transaction(db, () => forget(db, file));
  for (const file of names) {
    let source;
    try { source = openMonth(loc, file, previous.get(file)); }
    catch { if (previous.has(file)) transaction(db, () => forget(db, file)); continue; }
    try {
      if (source.unchanged) continue;
      const entries = source.entries(), resume = source.resume;
      let offset = resume?.synced_offset ?? 0, count = resume?.line_count ?? 0, first = true, done = false;
      do {
        transaction(db, () => {
          if (first && !resume) forget(db, file);
          else if (first) db.prepare("DELETE FROM barriers WHERE file=? AND offset>=?").run(file, offset);
          const start = offset, deadline = performance.now() + 75;
          let partial = false;
          do {
            const next = entries.next();
            if (next.done) { done = true; break; }
            put(file, next.value);
            if (next.value.reason === "partial_tail") { done = partial = true; break; }
            offset = next.value.end; count = next.value.line;
          } while (offset - start < 1024 * 1024 && performance.now() < deadline);
          const s = source.checkpoint(offset, count, partial);
          source.verify();
          save.run(file, s.dev, s.ino, s.size, s.mtime_ns, s.ctime_ns, offset, count, s.head_hash, s.tail_hash, s.has_partial_tail);
        });
        first = false;
      } while (!done);
    } finally { source.close(); }
  }
}
function rebuild(c: Cache, loc: Archive, verifyLock: () => void) {
  const temp = c.path + ".tmp-" + randomUUID();
  const fd = openSync(temp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
  const own = fstatSync(fd); closeSync(fd);
  try {
    connect(temp, false, db => {
      db.exec(schema);
      const set = db.prepare("INSERT INTO meta VALUES(?,?)");
      for (const [key, value] of Object.entries(c.meta)) set.run(key, value);
      synchronize(db, loc);
      db.exec("INSERT INTO messages_fts(messages_fts) VALUES('integrity-check')");
      if (db.prepare("PRAGMA integrity_check").get()?.integrity_check !== "ok") fail();
    });
    verifyLock(); c.checkFiles();
    if (!sameNode(own, lstatSync(temp)) || privateFile(c.path + "-journal")) fail();
    renameSync(temp, c.path);
  } finally {
    c.verify();
    const left = privateFile(temp);
    if (left && sameNode(left, own)) unlinkSync(temp);
  }
}
/** Only called by the maintenance worker or an explicit administrative command. */
export function syncHistoryIndex(options: HistoryOptions, force = false): boolean {
  if (options.historyArchiveEnabled === false) return false;
  try {
    const loc = historyLocation(options, false), c = cache(options, loc, true);
    const lock = acquireExclusiveLock(c.path + ".lock", c.verify, { busy: fail, fail });
    try {
      if (c.checkFiles() && !force) {
        try { published(c, false, db => synchronize(db, loc)); return true; }
        catch (error) {
          const code = (error as { errcode?: number }).errcode;
          // SQLITE_CORRUPT / NOTADB only. Busy, I/O errors, read-only, full etc. never trigger replacement.
          if (!(error instanceof InvalidIndex) && !(code && [11, 26].includes(code & 255))) throw error;
        }
      }
      rebuild(c, loc, lock.verify);
      return true;
    } finally { lock.release(); }
  } catch { return false; }
}

export interface HistoryIndex {
  budgetReached?: boolean;
  ranking?: "messages_fts" | "merged_fts";
  db: DatabaseSync; messages: "messages" | "visible_messages"; barriers: "barriers" | "visible_barriers"; unavailable: boolean;
}
// TEMP is connection-private RAM (temp_store=MEMORY). The main DB is opened SQLITE_OPEN_READONLY;
// no ATTACH, writable cache handle, on-disk temporary sort, repair or publication in consumers.
function overlay(db: DatabaseSync, loc: Archive, month?: string, rank = false): HistoryIndex {
  const states = checkpoints(db), names = new Set(months(loc, month));
  const view: HistoryIndex = { db, messages: "messages", barriers: "barriers", unavailable: false };
  let put: ReturnType<typeof writer> | undefined, bytes = 0, rows = 0;
  function init() {
    if (put) return put;
    db.exec(`CREATE TEMP TABLE hidden(file TEXT PRIMARY KEY, cutoff INTEGER NOT NULL);
      CREATE TEMP TABLE tail AS SELECT * FROM messages WHERE 0;
      CREATE TEMP TABLE tail_barriers AS SELECT * FROM barriers WHERE 0;
      CREATE TEMP VIEW visible_messages AS SELECT * FROM messages m WHERE NOT EXISTS
        (SELECT 1 FROM hidden h WHERE h.file=m.file AND m.offset>=h.cutoff) UNION ALL SELECT * FROM tail;
      CREATE TEMP VIEW visible_barriers AS SELECT * FROM barriers b WHERE NOT EXISTS
        (SELECT 1 FROM hidden h WHERE h.file=b.file AND b.offset>=h.cutoff) UNION ALL SELECT * FROM tail_barriers;`);
    view.messages = "visible_messages"; view.barriers = "visible_barriers";
    return put = writer(db, true);
  }
  const hide = (file: string, cutoff = 0) => { init(); db.prepare("INSERT INTO hidden VALUES(?,?)").run(file, cutoff); };
  for (const file of states.keys()) if (!names.has(file)) hide(file);
  for (const file of names) {
    let source;
    try { source = openMonth(loc, file, states.get(file)); }
    catch {
      hide(file); view.unavailable = true;
      db.prepare("INSERT INTO tail_barriers VALUES(?,0,'unavailable')").run(file);
      continue;
    }
    try {
      if (source.unchanged) continue;
      if ((bytes += source.bytes) > 8 * 1024 * 1024) fail();
      hide(file, source.resume?.synced_offset);
      const add = init();
      for (const entry of source.entries()) {
        if (++rows > 32_768) fail();
        add(file, entry);
      }
      source.verify();
    } finally { source.close(); }
  }
  if (rank && !put) view.ranking = "messages_fts";
  else if (rank) {
    // BM25 scores from two independent corpora aren't comparable. Use one bounded RAM corpus
    // with the published tokens (no re-segmentation) and only tokenize the fresh tail.
    const size = db.prepare("SELECT count(*) n, sum(length(CAST(tokens AS BLOB))) bytes FROM messages_fts").get()!;
    if (Number(size.n) <= 100_000 && Number(size.bytes) <= 32 * 1024 * 1024) {
      db.exec(`CREATE VIRTUAL TABLE temp.merged_fts ${ftsDefinition};
        INSERT INTO merged_fts(rowid,tokens) SELECT m.rowid,f.tokens FROM visible_messages m JOIN messages_fts f ON f.rowid=m.rowid`);
      const add = db.prepare("INSERT INTO merged_fts(rowid,tokens) VALUES(?,?)");
      for (const r of db.prepare("SELECT rowid,text FROM tail").iterate()) add.run(r.rowid!, tokenizeForFts(String(r.text)).join(" "));
      view.ranking = "merged_fts";
    } else view.budgetReached = true;
  }
  db.exec("PRAGMA query_only=ON");
  return view;
}
export function readHistoryIndex<T>(options: HistoryOptions, query: (view: HistoryIndex) => T, month?: string, rank = false): T | undefined {
  try {
    const loc = historyLocation(options, false), c = cache(options, loc, false);
    return published(c, true, db => query(overlay(db, loc, month, rank)));
  } catch { return undefined; } // Caller restarts the whole operation against scanHistory, never a partial mix.
}
