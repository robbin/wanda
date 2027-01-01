import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { appendFileSync, chmodSync, existsSync, linkSync, mkdtempSync, mkdirSync, readdirSync, realpathSync, readFileSync, renameSync, rmdirSync, rmSync,
  statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { appendHistoryChecked, queryHistory, scanHistory, syncHistoryIndex, tokenizeForFts, withHistory } from "../src/bridge/memory/history.js";

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(resolve(tmpdir(), "wanda-index-"))), cwd = resolve(root, "work");
  mkdirSync(cwd); t.after(() => rmSync(root, { recursive: true, force: true }));
  const o = { defaultCwd: cwd, stateFile: resolve(root, "state.json"), allowedRoots: [root], now: new Date(2026, 4, 3) };
  const append = (text: string, chatKey = "1") => appendHistoryChecked(o, { text, chatKey, role: "user", kind: "message",
    sessionId: "s", origin: "interactive" });
  const search = (query: string, params = {}) => {
    const r = queryHistory(o, { query, ...params }); assert.equal(r.kind, "ok"); return r.messages!;
  };
  assert.equal(append("记忆 needle").status, "appended");
  const cache = resolve(root, "cache/history"), db = resolve(cache, readdirSync(cache).find(f => f.endsWith(".sqlite"))!);
  const file = resolve(cwd, "history/2026-05.jsonl");
  return { o, append, search, db, file, root };
}

test("append updates private WAL index and FTS immediately, with scoped bm25 and chat filters", t => {
  const h = fixture(t);
  assert.ok(tokenizeForFts("记忆 TEST").includes("test"));
  assert.equal(statSync(h.db).mode & 0o777, 0o600);
  h.append("needle needle needle", "2"); h.append("needle " + "long ".repeat(60));
  const db = new DatabaseSync(h.db, { readOnly: true });
  try {
    assert.equal(db.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal");
    assert.equal(db.prepare("SELECT line_count FROM indexed_files").get()?.line_count, 3);
    assert.equal(db.prepare("SELECT count(*) n FROM messages_fts").get()?.n, 3);
  } finally { db.close(); }
  assert.equal(withHistory(h.o, db => db.prepare("PRAGMA busy_timeout").get()?.timeout), 2000);
  assert.equal(h.search("needle", { sort: "relevance" })[0]!.chatKey, "2");
  assert.equal(h.search("needle", { chatKey: "1" }).length, 2);
  assert.equal(h.search("记忆").length, 1);
  assert.equal(h.search("ＮＥＥＤＬＥ", { sort: "relevance" }).length, 3);
});

test("pure and mixed ZWJ reactions survive JSONL, incremental indexing and a full rebuild", t => {
  const h = fixture(t);
  const reactionTarget = scanHistory(h.o).rows[0]!.anchor;
  const expected = [];
  for (const reaction of ["❤️‍🔥", "👩🏽‍💻", "🤷🏽‍♀️"]) {
    for (const pure of [true, false]) {
      const text = pure ? reaction : "Mixed reply";
      const result = appendHistoryChecked(h.o, { chatKey: "1", sessionId: "s", role: "assistant", kind: "message", origin: "interactive",
        text, reaction, reactionTarget, reactionOnly: pure ? true : undefined });
      assert.equal(result.status, "appended");
      expected.push([result.id, text, reaction, pure, reactionTarget]);
    }
  }
  const archived = readFileSync(h.file, "utf8").trim().split("\n").slice(1).map(line => JSON.parse(line));
  assert.deepEqual(archived.map(r => [r.id, r.text, r.reaction, "reactionOnly" in r, r.reactionTarget]), expected);
  for (const rebuild of [false, true]) {
    if (rebuild) assert.ok(syncHistoryIndex(h.o, true));
    const rows = scanHistory(h.o).rows.filter(r => r.role === "assistant").reverse();
    const result = queryHistory(h.o, { view: "messages" });
    assert.equal(result.kind, "ok");
    const messages = result.messages!.filter(m => m.role === "assistant").reverse();
    for (const records of [rows, messages]) {
      assert.deepEqual(records.map(r => [r.anchor, r.text, r.reaction, "reactionOnly" in r, r.reactionTarget]), expected);
      assert.ok(records.every(r => !r.truncated));
    }
    for (const row of rows.filter(r => r.reactionOnly)) assert.equal(h.search(row.text)[0]?.anchor, row.anchor);
  }
});

test("external growth, truncation, rewrite, removal, explicit rebuild and corrupt cache recovery", t => {
  const h = fixture(t), line = readFileSync(h.file, "utf8");
  appendFileSync(h.file, line.replace("needle", "extra"));
  assert.equal(h.search("extra").length, 1);
  writeFileSync(h.file, line.replace("needle", "changed"));
  assert.equal(h.search("extra").length, 0);
  const partial = new DatabaseSync(h.db);
  try { partial.exec("DROP TABLE messages_fts"); } finally { partial.close(); }
  assert.equal(h.search("changed").length, 1);
  assert.equal(syncHistoryIndex(h.o, true), true);
  for (const corrupt of [false, true]) {
    unlinkSync(h.db);
    if (corrupt) writeFileSync(h.db, "not a database");
    assert.equal(h.search("changed").length, 1);
    assert.equal(h.search("needle").length, 0);
  }
  unlinkSync(h.file);
  assert.equal(h.search("changed").length, 0);
});

test("unsafe index is not followed; JSONL remains authoritative", t => {
  const h = fixture(t), other = resolve(h.root, "outside");
  unlinkSync(h.db); symlinkSync(other, h.db);
  assert.equal(h.append("kept").status, "appended");
  assert.equal(existsSync(other), false);
  unlinkSync(h.db);
  assert.equal(h.search("kept").length, 1);
});

test("WAL search snapshot holds no writer reservation", t => {
  const h = fixture(t);
  withHistory(h.o, db => {
    assert.equal(db.prepare("SELECT count(*) n FROM messages").get()?.n, 1);
    const other = new DatabaseSync(h.db);
    try { other.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE; COMMIT"); } finally { other.close(); }
    assert.throws(() => db.exec("DELETE FROM messages"), /readonly/);
  });
});

test("clean WAL queries use one read snapshot without waiting for an uncommitted writer", t => {
  const h = fixture(t), other = new DatabaseSync(h.db);
  const baseline = queryHistory(h.o, { query: "needle", sort: "relevance" });
  assert.equal(baseline.kind, "ok"); assert.equal(baseline.messages!.length, 1);
  try {
    other.exec("BEGIN IMMEDIATE; DELETE FROM messages");
    const sql = t.mock.method(DatabaseSync.prototype, "exec");
    const start = performance.now();
    assert.deepEqual(queryHistory(h.o, { query: "needle", sort: "relevance" }), baseline);
    assert.ok(performance.now() - start < 1000, "reader waited for the 2s writer timeout");
    const statements = sql.mock.calls.map(c => c.arguments[0]).join(";");
    assert.match(statements, /query_only=ON; BEGIN/i);
    assert.doesNotMatch(statements, /IMMEDIATE|journal_mode\s*=|CREATE |DROP |ROLLBACK/i);
    assert.equal(other.isTransaction, true);
  } finally { other.close(); }
  assert.deepEqual(queryHistory(h.o, { query: "needle", sort: "relevance" }), baseline);
});

test("writes skip DDL on a complete schema and reads repair missing indexes, triggers and old file metadata", t => {
  const h = fixture(t);
  const sql = t.mock.method(DatabaseSync.prototype, "exec");
  const statements = () => sql.mock.calls.map(c => c.arguments[0]).join(";");
  assert.equal(h.append("needle updated").status, "appended");
  assert.match(statements(), /BEGIN IMMEDIATE/);
  assert.doesNotMatch(statements(), /CREATE |DROP /i);
  for (const alter of ["DROP INDEX by_source", "DROP TRIGGER forget", "ALTER TABLE indexed_files DROP COLUMN identity"]) {
    const partial = new DatabaseSync(h.db);
    try { partial.exec(alter); } finally { partial.close(); }
    sql.mock.resetCalls();
    assert.equal(h.search("needle").length, 2);
    assert.match(statements(), /CREATE TRIGGER forget/);
    sql.mock.resetCalls();
    assert.equal(h.search("needle").length, 2);
    assert.doesNotMatch(statements(), /IMMEDIATE|CREATE |DROP /i);
  }
});

test("dirty read releases its snapshot and inventories again under the write reservation", t => {
  const h = fixture(t), line = readFileSync(h.file, "utf8");
  appendFileSync(h.file, line.replace("needle", "first-change"));
  const exec = DatabaseSync.prototype.exec;
  let reserved = false;
  t.mock.method(DatabaseSync.prototype, "exec", function(this: DatabaseSync, sql: string) {
    exec.call(this, sql);
    if (/BEGIN IMMEDIATE/.test(sql)) {
      assert.equal(this.isTransaction, true);
      reserved = true;
      writeFileSync(h.file, line.replace("needle", "second-change"));
    }
  });
  const result = withHistory(h.o, db => {
    assert.equal(db.prepare("PRAGMA query_only").get()?.query_only, 1);
    return db.prepare("SELECT normalized FROM messages").all().map(r => r.normalized);
  });
  assert.equal(reserved, true);
  assert.deepEqual(result, ["记忆 second-change"]);
});

test("sidecars must be private regular single-link files before the read fast path", t => {
  const h = fixture(t), target = resolve(h.root, "target");
  writeFileSync(target, "untouched"); chmodSync(target, 0o644);
  for (const suffix of ["-shm", "-wal", "-journal"]) {
    const path = h.db + suffix;
    for (const link of [symlinkSync, linkSync]) {
      link(target, path);
      assert.equal(syncHistoryIndex(h.o), false);
      assert.equal(queryHistory(h.o, { query: "needle" }).unavailable, true);
      assert.equal(statSync(target).mode & 0o777, 0o644);
      assert.equal(readFileSync(target, "utf8"), "untouched");
      unlinkSync(path);
    }
  }
  const other = new DatabaseSync(h.db);
  try {
    other.exec("BEGIN IMMEDIATE");
    const files = [h.db, h.db + "-wal", h.db + "-shm"];
    for (const file of files) chmodSync(file, 0o644);
    assert.equal(h.search("needle").length, 1);
    for (const file of files) assert.equal(statSync(file).mode & 0o777, 0o600);
  } finally { other.close(); }
});

test("busy, read-only and full-disk SQLite errors never retire an existing cache", t => {
  const h = fixture(t), stat = statSync(h.db);
  for (const errcode of [5, 8, 13]) {
    const failure = Object.assign(new Error("sqlite error"), { errcode });
    assert.throws(() => withHistory(h.o, () => { throw failure; }), e => e === failure);
    assert.equal(statSync(h.db).ino, stat.ino);
    assert.equal(h.search("needle").length, 1);
  }
});

test("two processes can interleave appends, WAL queries and rebuilds without losing records", async t => {
  const h = fixture(t);
  const script = `import assert from "node:assert/strict";
    import { appendHistoryChecked, queryHistory, syncHistoryIndex } from "./src/bridge/memory/history.ts";
    const o = JSON.parse(process.argv[1]); o.now = new Date(o.now);
    const sessionId = process.argv[2];
    for (let i = 0; i < 10; i++) {
      const text = sessionId + "-entry-" + i;
      const r = appendHistoryChecked(o, { text, idempotencyKey: text, sessionId, origin: "interactive", chatKey: "1", role: "user", kind: "message" });
      assert.equal(r.status, "appended");
      if (i % 3 === 0) assert.equal(syncHistoryIndex(o, true), true);
      const result = queryHistory(o, { query: text, sessionId });
      assert.equal(result.unavailable, false);
      assert.equal(result.messages[0].anchor, r.id);
    }`;
  await Promise.all(["one", "two"].map(name => promisify(execFile)(process.execPath,
    ["--import", "tsx", "--input-type=module", "--eval", script, JSON.stringify(h.o), name])));
  const before = h.search("entry", { limit: 20, sort: "relevance" });
  assert.equal(new Set(before.map(m => m.anchor)).size, 20);
  assert.ok(syncHistoryIndex(h.o, true));
  assert.deepEqual(h.search("entry", { limit: 20, sort: "relevance" }), before);
});

test("busy index preserves idempotent plaintext, replays only once, and cleans only recognized old cache files", t => {
  const h = fixture(t), legacy = h.db.slice(0, -7);
  mkdirSync(legacy); const old = resolve(legacy, "index.sqlite");
  symlinkSync(h.file, old); syncHistoryIndex(h.o); assert.ok(existsSync(old));
  unlinkSync(old); writeFileSync(old, "old cache");
  const entry = { text: "pager-record", idempotencyKey: "agent:turn:user", chatKey: "1",
    role: "user", kind: "message", origin: "interactive" } as const;
  const busy = new DatabaseSync(h.db);
  try {
    busy.exec("BEGIN IMMEDIATE");
    assert.equal(appendHistoryChecked(h.o, entry).status, "appended");
    assert.match(readFileSync(h.file, "utf8"), /pager-record/);
  } finally { busy.close(); }
  const line = readFileSync(h.file, "utf8").trimEnd().split("\n").at(-1)!;
  appendFileSync(h.file, line + "\n");
  assert.equal(syncHistoryIndex(h.o, true), true);
  assert.equal(existsSync(legacy), false);
  assert.equal(h.search("pager-record").length, 1);
  assert.equal(appendHistoryChecked(h.o, entry).status, "duplicate");
});

test("moving or rewriting the winning idem month exposes the next physical copy just like a rebuild", t => {
  const h = fixture(t), dir = resolve(h.o.defaultCwd, "history"), jan = resolve(dir, "2026-01.jsonl");
  const row = (month: string) => JSON.stringify({ ...JSON.parse(readFileSync(h.file, "utf8")),
    id: "idem-" + "a".repeat(32), ts: "2026-" + month + "-01T00:00:00.000Z", text: "crossmonth " + month }) + "\n";
  writeFileSync(jan, row("01"));
  writeFileSync(resolve(dir, "2026-02.jsonl"), row("02"));
  const verify = (month: string) => {
    const incremental = h.search("crossmonth", { sort: "relevance" });
    assert.deepEqual(incremental.map(m => m.text), ["crossmonth " + month]);
    assert.ok(syncHistoryIndex(h.o, true));
    assert.deepEqual(h.search("crossmonth", { sort: "relevance" }), incremental);
  };
  verify("01");
  renameSync(jan, jan + ".away"); verify("02");
  renameSync(jan + ".away", jan); verify("01");
  writeFileSync(jan, ""); verify("02");
});

test("persistent SQLite outage preserves plaintext retries; recovery deduplicates by the first stable anchor", t => {
  const h = fixture(t), backup = h.db + ".saved";
  renameSync(h.db, backup); mkdirSync(h.db);
  const entry = { role: "assistant", kind: "message", origin: "interactive", chatKey: "paseo",
    text: "offlinefirst", idempotencyKey: "paseo:agent:turn:assistant" } as const;
  const first = appendHistoryChecked(h.o, entry);
  assert.equal(first.status, "appended"); assert.match(first.id!, /^idem-[a-f0-9]{32}$/);
  assert.deepEqual(appendHistoryChecked(h.o, { ...entry, text: "offlinesecond" }), first);
  const unavailable = queryHistory(h.o, { query: "offlinefirst" });
  assert.equal(unavailable.kind, "ok"); assert.equal(unavailable.unavailable, true); assert.deepEqual(unavailable.messages, []);
  assert.equal(syncHistoryIndex(h.o), false);
  const raw = readFileSync(h.file, "utf8");
  assert.deepEqual(raw.trimEnd().split("\n").slice(1).map(row => JSON.parse(row).id), [first.id, first.id]);
  rmdirSync(h.db); renameSync(backup, h.db);
  for (const rebuild of [false, true]) {
    assert.equal(syncHistoryIndex(h.o, rebuild), true);
    assert.deepEqual(h.search("offlinefirst").map(m => m.anchor), [first.id]);
    assert.deepEqual(h.search("offlinesecond"), []);
    assert.deepEqual(appendHistoryChecked(h.o, entry), { status: "duplicate", id: first.id });
    assert.equal(readFileSync(h.file, "utf8"), raw);
  }
});
