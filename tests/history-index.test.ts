import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { prepareOutboundFile } from "../src/bridge/outbound-files.js";
import { registerSecret } from "../src/logger.js";
import { runCli } from "../src/cli.js";
import { resolve } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { parseHistoryArgs } from "../src/bridge/memory/history-cli.js";
import { ftsExpression, readHistoryIndex, syncHistoryIndex, tokenizeForFts } from "../src/bridge/memory/history-index.js";
import { startHistoryMaintenance } from "../src/bridge/memory/history-maintenance.js";
import { candidates } from "../src/bridge/memory/history-index-query.js";
import { queryHistory } from "../src/bridge/memory/history-query.js";
import { appendHistoryChecked, scanHistory, searchHistory, type HistoryOptions } from "../src/bridge/memory/history.js";

function fixture(t: TestContext) {
  const root = fs.realpathSync(fs.mkdtempSync(resolve(tmpdir(), "wanda-sqlite-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const defaultCwd = resolve(root, "brain"), dir = resolve(defaultCwd, "history");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const options: HistoryOptions = { defaultCwd, allowedRoots: [root], stateFile: resolve(root, "state.json") };
  const file = resolve(dir, "2026-05.jsonl"), cache = resolve(root, "cache/history");
  const db = () => resolve(cache, fs.readdirSync(cache)[0]!, "index.sqlite");
  const count = () => readHistoryIndex(options, v => v.db.prepare(`SELECT count(*) AS n FROM ${v.messages}`).get()?.n);
  return { root, dir, options, file, cache, db, count };
}
function line(text: string, extra: Record<string, unknown> = {}) {
  return JSON.stringify({ ts: "2026-05-10T12:34:56.000Z", role: "user", kind: "message", chatKey: "chat", sessionId: "s", text, ...extra }) + "\n";
}

test("published rollback index resumes a partial UTF-8 line; memory merge leaves all files untouched", t => {
  const h = fixture(t), head = line("跨月"), tail = line("😀").trimEnd();
  fs.writeFileSync(h.file, head + tail);
  assert.equal(h.count(), undefined); assert.ok(!fs.existsSync(h.cache));
  assert.equal(syncHistoryIndex(h.options), true);
  const db = h.db(), snapshot = fs.readFileSync(db);
  assert.equal(fs.statSync(db).mode & 0o777, 0o600);
  assert.equal(readHistoryIndex(h.options, v => v.db.prepare("PRAGMA journal_mode").get()?.journal_mode), "delete");
  assert.equal(h.count(), 1);
  fs.appendFileSync(h.file, "\n");
  assert.equal(h.count(), 2);
  assert.equal(readHistoryIndex(h.options, v => v.db.prepare(`SELECT count(*) n FROM ${v.barriers}`).get()?.n), 0);
  assert.deepEqual(fs.readFileSync(db), snapshot);
  assert.equal(syncHistoryIndex(h.options), true);
  assert.equal(readHistoryIndex(h.options, v => v.db.prepare("SELECT offset FROM messages WHERE line=2").get()?.offset), Buffer.byteLength(head));
  assert.equal(fs.readdirSync(resolve(db, "..")).length, 1);
});

test("bot worker indexes startup and external appends without touching appendHistoryChecked", async t => {
  const h = fixture(t);
  fs.writeFileSync(h.file, line("hello"));
  const stop = startHistoryMaintenance(h.options);
  const waitFor = async (n: number) => {
    for (let i = 0; i < 100; i++) {
      if (readHistoryIndex(h.options, v => v.db.prepare("SELECT count(*) n FROM messages").get()?.n) === n) return;
      await delay(75);
    }
    assert.fail("worker did not publish");
  };
  try {
    await waitFor(1);
    assert.equal(appendHistoryChecked(h.options, { role: "user", kind: "message", chatKey: "x", origin: "interactive", text: "second" }).status, "appended");
    await waitFor(2);
  } finally { await stop(); }
});

const v2 = (id: string, text = id, extra: Record<string, unknown> = {}) => line(text, { v: 2, id, origin: "interactive", ...extra });
function overflow(h: ReturnType<typeof fixture>) {
  // Empty older months don't affect results, but make silent fallback observable via budgetReached.
  for (let i = 0; i < 25; i++) fs.writeFileSync(resolve(h.dir, `${1980 + i}-01.jsonl`), "");
  assert.equal(scanHistory(h.options).budgetReached, true);
}

test("strict SQL hydrates only the rare row; both searches relax only after zero valid hits", t => {
  const h = fixture(t), rare = "wanda 独家稀缺针眼";
  fs.writeFileSync(h.file, v2("oldest", "WANDA 独家稀缺针眼 OpenAI") +
    Array.from({ length: 64 }, (_, i) => v2("common-" + i, "Wanda ordinary")).join(""));
  overflow(h);
  assert.ok(syncHistoryIndex(h.options));
  assert.deepEqual(readHistoryIndex(h.options, view => [...candidates(view, rare.split(" "))].map(r => r.anchor)), ["oldest"]);
  assert.deepEqual(readHistoryIndex(h.options, view =>
    [...candidates(view, ["ai"], { expression: ftsExpression("ai") })].map(r => r.score), undefined, true), [undefined]);

  const check = (query: string, relaxed: boolean) => {
    for (const sort of ["recent", "relevance"]) {
      const r = queryHistory(h.options, { query, sort });
      assert.ok(r.kind === "ok" && !r.budgetReached);
      assert.equal(r.relaxed, relaxed || undefined);
      assert.equal(r.hasMore, relaxed);
      assert.equal(r.messages!.length, relaxed ? 8 : 1);
      assert.equal(r.messages![0]!.anchor, "oldest");
    }
    const telegram = searchHistory(h.options, query);
    assert.ok(telegram.kind === "ok" && !telegram.budgetReached);
    assert.equal(telegram.relaxed, relaxed || undefined);
    assert.equal(telegram.hasMore, relaxed);
    assert.deepEqual(telegram.matches.map(m => m.id), relaxed
      ? ["oldest", ...Array.from({ length: 7 }, (_, i) => "common-" + (63 - i))]
      : ["oldest"]);
  };
  check(rare, false);
  check(rare + " absent", true);
});

test("a strict candidate reduced to a partial hit by local redaction is returned only once", t => {
  const h = fixture(t), query = "wanda maskedAfterIndexing";
  fs.writeFileSync(h.file, v2("old", query) + v2("new", "wanda"));
  assert.ok(syncHistoryIndex(h.options));
  registerSecret("maskedAfterIndexing");
  for (const sort of ["recent", "relevance"]) {
    const r = queryHistory(h.options, { query, sort });
    assert.ok(r.kind === "ok" && r.relaxed && !r.hasMore);
    assert.deepEqual(r.messages!.map(m => m.anchor).sort(), ["new", "old"]);
    assert.doesNotMatch(JSON.stringify(r), /maskedAfterIndexing/);
  }
  const telegram = searchHistory(h.options, query);
  assert.ok(telegram.kind === "ok" && telegram.relaxed && !telegram.hasMore);
  assert.deepEqual(telegram.matches.map(m => m.id), ["new", "old"]);
});

test("ineligible strict SQL hit does not suppress relaxed search, including an unsynced tail", t => {
  const h = fixture(t);
  fs.writeFileSync(h.file, v2("excluded", "common special", { sessionId: "x".repeat(257) }));
  assert.ok(syncHistoryIndex(h.options));
  fs.appendFileSync(h.file, v2("tail", "common"));
  for (const sort of ["recent", "relevance"]) {
    const r = queryHistory(h.options, { query: "common special", sort });
    assert.ok(r.kind === "ok" && r.relaxed && !r.hasMore);
    assert.deepEqual(r.messages!.map(m => m.anchor), ["tail"]);
  }
});

test("differential: exact, relaxed, regex, groups, ownership, barriers and Telegram physical neighbors", t => {
  const h = fixture(t);
  const legacy = line("legacy needle 😀", { v: 1, kind: "scheduled", sessionId: undefined, ts: "2026-08-01T00:00:00Z" });
  const prev = resolve(h.dir, "2026-04.jsonl");
  fs.writeFileSync(prev, legacy + v2("dup", "internal", { origin: "review", sessionId: "different" }) +
    v2("prev", "needle oldest file latest time", { ts: "2026-09-01T00:00:00Z" }));
  fs.writeFileSync(h.file, v2("start", "needle OpenAI a.b") + line("other", { sessionId: "other" }) +
    v2("next", "a*b answer", { role: "assistant" }) + "broken\n" + v2("dup") + v2("hidden", "internal needle", { origin: "memory_consolidation" }) +
    v2("block", "blocked needle", { origin: "background" }) + v2("role", "same role") + v2("answer", "later", { role: "assistant" }) +
    line("sensitive needle", { sessionId: "sk-abcdefghijklmnopqrstuvwx" }) + line("sensitive needle", { v: 2, id: "sk-abcdefghijklmnopqrstuvwx", origin: "background" }) +
    line("safe needle pa\u001bssword=DO_NOT_RETAIN", { chatKey: "token=DO_NOT_RETAIN", cwd: "https://a:DO_NOT_RETAIN@host" }) +
    line("abc".repeat(1000) + "x😀needle", { sessionId: undefined }) + line("no owner", { sessionId: undefined, role: "assistant" }) +
    Array.from({ length: 40 }, (_, i) => v2("cron" + i, "needle a.b cron", { origin: "scheduled" })).join("") +
    v2("partial").trimEnd());
  const legacyAnchor = scanHistory(h.options).rows.at(-1)!.anchor;
  const compare = () => [
    ...[{}, { includeInternal: true }, { excludeSessionId: "s" }, { before: "2026-08-01", after: "2026-05-10" },
      ...["needle", "ai", "a.b", "needle a.b", "needle a.b absent", "abcabc", "😀", "/NeEdle/i", "sensitive", "nothing"].map(query => ({ query })),
      { query: "/needle/", limit: 1 }, { query: "needle", sessionId: "s" }, { query: "needle", excludeSessionId: "s" },
      { query: "needle", includeInternal: true }, { sessionId: "s", anchor: "block", includeInternal: true, window: 2 },
      { sessionId: "s", anchor: "start", before: "2026-06-01" },
      ...["dup", "prev", "start", "block", "hidden", "next", "partial", legacyAnchor].map(anchor => ({ anchor, sessionId: "s" })),
    ].map(input => queryHistory(h.options, input)),
    ...["needle", "AI", "blocked", "oldest", "😀needle", "a.b", "/needle/i", "a.b needle missing", "sensitive", "2026-04 needle"]
      .map(q => searchHistory(h.options, q)),
  ];
  const expected = compare();
  assert.doesNotMatch(JSON.stringify(expected), /DO_NOT_RETAIN|sk-abcdefghijklmnopqrstuvwx/);
  overflow(h);
  assert.equal(syncHistoryIndex(h.options), true);
  assert.deepEqual(compare(), expected);
  fs.appendFileSync(h.file, "\n");
  const tail = compare();
  assert.equal(syncHistoryIndex(h.options), true);
  assert.deepEqual(compare(), tail);
  assert.notDeepEqual(tail, expected);
});

test("FTS literals, word segmentation, substring recall and relevance-only keyword validation", t => {
  const h = fixture(t);
  const words = ["中文", "English", "日本語", "한국어", "Straße", "café", "🚀", "a.b", "foo_bar", "AI"];
  fs.writeFileSync(h.file, v2("mixed", "中文 English 日本語 한국어 Straße café 🚀 a.b foo_bar OpenAI") +
    v2("syntax", 'body:NEAR "OR" * NOT (x)') + v2("other", "a*b"));
  overflow(h);
  assert.ok(syncHistoryIndex(h.options));
  assert.deepEqual(tokenizeForFts("ABC 🚀 Straße café"), ["abc", "straße", "café"]);
  assert.match(ftsExpression('tokens:NEAR "OR" * NOT (x)')!, /^"tokens(?::|" OR ")near" OR "or" OR "not" OR "x"$/);
  assert.equal(ftsExpression(Array.from({ length: 33 }, (_, i) => "w" + i).join(" ")), undefined);
  assert.equal(ftsExpression("🚀"), undefined);
  for (const query of [...words, 'body:NEAR "OR" * NOT (x)']) {
    for (const sort of ["recent", "relevance"]) {
      const r = queryHistory(h.options, { query, sort });
      assert.ok(r.kind === "ok" && !r.budgetReached, query);
      assert.deepEqual(r.messages!.map(m => m.anchor), [words.includes(query) ? "mixed" : "syntax"]);
    }
  }
  for (const input of [{}, { sessionId: "s", anchor: "mixed" }, { query: "/mixed/i" }]) {
    assert.deepEqual(queryHistory(h.options, { ...input, sort: "relevance" }), { kind: "error", error: "invalid_arguments" });
  }
  for (const args of [["sessions"], ["scroll", "s", "mixed"], ["search", "/x/"]]) {
    assert.throws(() => parseHistoryArgs([...args, "--sort", "relevance"]));
  }
  assert.throws(() => parseHistoryArgs(["search", "x", "--sort", "DROP TABLE"]));
  assert.equal(parseHistoryArgs(["search", "x", "--sort", "relevance"]).input.sort, "relevance");
});

test("bm25 breaks ties inside matched-term and schedule buckets, including a stale index tail", t => {
  const h = fixture(t);
  fs.writeFileSync(h.file, v2("dense", "wanda wanda wanda") + v2("recent", "wanda with extra unrelated words") +
    v2("cron", "wanda ".repeat(10), { origin: "scheduled" }));
  assert.ok(syncHistoryIndex(h.options));
  function ids(query: string, sort = "relevance", sessionId?: string) {
    const result = queryHistory(h.options, { query, sort, sessionId });
    assert.ok(result.kind === "ok" && !result.budgetReached);
    return result.messages!.map(m => m.anchor);
  }
  assert.deepEqual(ids("wanda", "recent"), ["recent", "dense", "cron"]);
  assert.deepEqual(ids("wanda"), ["dense", "recent", "cron"]);
  assert.deepEqual(ids("wanda", "relevance", "s"), ["cron", "dense", "recent"]);
  assert.deepEqual(ids("wanda extra missing"), ["recent", "dense", "cron"]);
  fs.appendFileSync(h.file, v2("tail", "wanda ".repeat(6)));
  assert.deepEqual(ids("wanda"), ["tail", "dense", "recent", "cron"]);
  assert.ok(syncHistoryIndex(h.options));
  assert.deepEqual(ids("wanda"), ["tail", "dense", "recent", "cron"]);
});

function indexed(t: TestContext) {
  const h = fixture(t);
  fs.writeFileSync(h.file, v2("original", "source"));
  assert.ok(syncHistoryIndex(h.options));
  return { ...h, path: h.db() };
}
function hits(o: HistoryOptions, query: string) {
  const result = queryHistory(o, { query });
  assert.ok(result.kind === "ok");
  return result.messages!.map(r => r.anchor);
}

for (const abuse of ["db symlink", "db hardlink", "journal symlink", "journal hardlink", "shm mode", "wal mode",
  "rebuild symlink", "cache symlink", "parent symlink", "directory mode", "db mode", "state mode"]) {
  test("refuse unsafe " + abuse + " without repairing it or affecting the authority", t => {
    const h = indexed(t), target = resolve(h.root, "other");
    const alias = (p: string) => { fs.renameSync(p, target); fs.symlinkSync(target, p); };
    switch (abuse) {
      case "db symlink": alias(h.path); break;
      case "db hardlink": fs.linkSync(h.path, target); break;
      case "journal symlink": fs.symlinkSync(h.file, h.path + "-journal"); break;
      case "journal hardlink": fs.writeFileSync(target, "other", { mode: 0o600 }); fs.linkSync(target, h.path + "-journal"); break;
      case "shm mode": case "wal mode": fs.writeFileSync(h.path + "-" + abuse.slice(0, 3), "", { mode: 0o644 }); break;
      case "rebuild symlink": fs.symlinkSync(h.file, h.path + ".tmp-stale"); break;
      case "cache symlink": alias(resolve(h.root, "cache")); break;
      case "parent symlink": alias(h.cache); break;
      case "directory mode": fs.chmodSync(resolve(h.path, ".."), 0o770); break;
      case "db mode": fs.chmodSync(h.path, 0o640); break;
      case "state mode": fs.chmodSync(h.root, 0o755); break;
    }
    const before = fs.readFileSync(h.path);
    assert.equal(h.count(), undefined);
    assert.equal(syncHistoryIndex(h.options), false);
    assert.deepEqual(hits(h.options, "source"), ["original"]);
    assert.deepEqual(fs.readFileSync(h.path), before);
    assert.equal(fs.readFileSync(h.file, "utf8"), v2("original", "source"));
  });
}

test("refuse even a cleanly closed WAL database before readOnly can recreate shared memory", t => {
  const h = indexed(t), db = new DatabaseSync(h.path);
  try { db.exec("PRAGMA journal_mode=WAL"); } finally { db.close(); }
  const dir = resolve(h.path, "..");
  assert.deepEqual(fs.readdirSync(dir), ["index.sqlite"]);
  assert.equal(h.count(), undefined);
  assert.deepEqual(hits(h.options, "source"), ["original"]);
  assert.deepEqual(fs.readdirSync(dir), ["index.sqlite"]);
});

test("archive identity isolates cwd; /send refuses the db, sidecars and symlink aliases", t => {
  const h = indexed(t), cwd = resolve(h.root, "another");
  fs.mkdirSync(resolve(cwd, "history"), { recursive: true });
  fs.writeFileSync(resolve(cwd, "history/2026-05.jsonl"), v2("private", "different"));
  const other = { ...h.options, defaultCwd: cwd };
  assert.equal(readHistoryIndex(other, () => true), undefined);
  assert.ok(syncHistoryIndex(other));
  assert.equal(fs.readdirSync(h.cache).length, 2);
  assert.deepEqual(hits(other, "source"), []);
  assert.deepEqual(hits(h.options, "different"), []);
  const alias = resolve(h.root, "out.txt");
  fs.symlinkSync(h.path, alias);
  for (const path of [alias, h.path, ...["-journal", "-shm", "-wal", ".lock", ".tmp"].map(s => h.path + s)]) {
    if (!fs.existsSync(path)) fs.writeFileSync(path, "private", { mode: 0o600 });
    assert.throws(() => prepareOutboundFile(path, { ...h.options, baseCwd: h.root }), { code: "blocked" });
  }
  assert.deepEqual(fs.readdirSync(h.dir), ["2026-05.jsonl"]);
});

test("readonly permissions: tail, ranking, regex and sessions never create files, change modes or timestamps", t => {
  const h = indexed(t), dir = resolve(h.path, "..");
  fs.chmodSync(h.path, 0o400); fs.chmodSync(dir, 0o500);
  try {
    const stat = (path: string) => {
      const s = fs.lstatSync(path, { bigint: true });
      return [s.mode, s.ino, s.ctimeNs, s.mtimeNs, s.size];
    };
    const snapshot = () => [fs.readdirSync(dir), stat(dir), stat(h.path)];
    const before = snapshot();
    fs.appendFileSync(h.file, v2("new", "source tail"));
    assert.equal(h.count(), 2);
    assert.equal(readHistoryIndex(h.options, v => v.db.prepare("PRAGMA query_only").get()?.query_only), 1);
    for (const q of [{ query: "source", sort: "relevance" }, {}, { sessionId: "s", anchor: "new" }, { query: "/tail/" }]) {
      assert.equal(queryHistory(h.options, q).kind, "ok");
    }
    assert.deepEqual(hits(h.options, "tail"), ["new"]);
    assert.deepEqual(snapshot(), before);
  } finally { fs.chmodSync(dir, 0o700); }
});

test("equal-length edits with restored mtime, rewrites, growth, replacement and removal are visible before and after sync", t => {
  const h = indexed(t);
  const check = (expected: string[]) => {
    const verify = () => {
      assert.equal(h.count(), expected.length);
      assert.deepEqual(hits(h.options, "source"), expected);
    };
    verify(); assert.ok(syncHistoryIndex(h.options)); verify();
  };
  const stamp = fs.statSync(h.file).mtime;
  fs.writeFileSync(h.file, v2("changed1", "source")); fs.utimesSync(h.file, stamp, stamp); check(["changed1"]);
  fs.writeFileSync(h.file, v2("a", "source")); check(["a"]);
  fs.writeFileSync(h.file, v2("b", "source") + v2("added", "source")); check(["added", "b"]);
  const replacement = resolve(h.dir, "replacement");
  fs.writeFileSync(replacement, v2("c", "source")); fs.renameSync(replacement, h.file); check(["c"]);
  const old = resolve(h.dir, "2026-04.jsonl");
  fs.writeFileSync(old, v2("old", "source")); check(["c", "old"]);
  fs.appendFileSync(old, v2("late", "source")); check(["c", "late", "old"]);
  const scroll = queryHistory(h.options, { anchor: "c", sessionId: "s" });
  assert.ok(scroll.kind === "ok");
  assert.deepEqual(scroll.messages!.map(r => r.anchor), ["old", "late", "c"]);
  fs.unlinkSync(h.file); check(["late", "old"]);
  assert.equal(readHistoryIndex(h.options, v => v.db.prepare("SELECT count(*) n FROM messages_fts").get()?.n), 2);
});

test("an unsafe month is unavailable and blocks scroll; deleted months leave no stale records", t => {
  const h = indexed(t);
  fs.writeFileSync(resolve(h.dir, "2026-04.jsonl"), v2("prev"));
  fs.writeFileSync(resolve(h.dir, "2026-06.jsonl"), v2("next"));
  assert.ok(syncHistoryIndex(h.options));
  const outside = resolve(h.root, "old");
  fs.renameSync(h.file, outside); fs.symlinkSync(outside, h.file);
  const verify = () => {
    assert.equal(h.count(), 2);
    const result = queryHistory(h.options, { sessionId: "s", anchor: "next" });
    assert.ok(result.kind === "ok" && result.unavailable);
    assert.deepEqual(result.messages!.map(r => r.anchor), ["next"]);
    assert.deepEqual(hits(h.options, "source"), []);
  };
  verify(); assert.ok(syncHistoryIndex(h.options)); verify();
});

test("invalid UTF-8, oversized, malformed and partial lines are explicit physical barriers beyond 20 MiB", t => {
  const h = fixture(t);
  fs.writeFileSync(h.file, Buffer.concat([Buffer.from(v2("old") + "bad\n"), Buffer.from([0xff, 10]),
    Buffer.alloc(21 * 1024 * 1024, 65), Buffer.from("\n" + v2("fresh") + "{")]));
  assert.ok(scanHistory(h.options).budgetReached);
  assert.ok(syncHistoryIndex(h.options));
  assert.deepEqual(readHistoryIndex(h.options, v => v.db.prepare("SELECT reason FROM barriers ORDER BY offset").all().map(r => r.reason)),
    ["malformed", "invalid_utf8", "oversized", "partial_tail"]);
  assert.deepEqual(hits(h.options, "old"), ["old"]);
  const result = queryHistory(h.options, { anchor: "fresh", sessionId: "s" });
  assert.ok(result.kind === "ok" && !result.budgetReached);
  assert.deepEqual(result.messages!.map(r => r.anchor), ["fresh"]);
});

test("corrupt and incompatible generations fall back read-only and are atomically replaced only by the maintainer", t => {
  const h = indexed(t);
  for (const key of ["icu_version", "parser_version", "redaction_version", "schema_version", "resolved_locale", "tokenizer_version", "corrupt"]) {
    const ino = fs.statSync(h.path).ino;
    if (key === "corrupt") fs.writeFileSync(h.path, "damaged");
    else {
      const db = new DatabaseSync(h.path);
      try { db.prepare("UPDATE meta SET value='obsolete' WHERE key=?").run(key); } finally { db.close(); }
    }
    const before = fs.readFileSync(h.path);
    assert.equal(h.count(), undefined);
    assert.deepEqual(hits(h.options, "source"), ["original"]);
    assert.deepEqual(fs.readFileSync(h.path), before);
    assert.ok(syncHistoryIndex(h.options));
    assert.notEqual(fs.statSync(h.path).ino, ino);
    assert.equal(h.count(), 1);
  }
});

test("registered secrets learned after publication are redacted at output; credentials never enter tokens or metadata", t => {
  const h = fixture(t);
  fs.writeFileSync(h.file, v2("valid", "needle latePrivateWord pa\u001bssword=DO_NOT_RETAIN",
    { chatKey: "token=DO_NOT_RETAIN", cwd: "https://a:DO_NOT_RETAIN@host", extra: "DO_NOT_RETAIN" }) +
    line("needle", { sessionId: "sk-abcdefghijklmnopqrstuvwx" }));
  assert.ok(syncHistoryIndex(h.options));
  assert.doesNotMatch(fs.readFileSync(h.db(), "latin1"), /DO_NOT_RETAIN|sk-abcdefghijklmnopqrstuvwx/i);
  registerSecret("latePrivateWord");
  for (const result of [queryHistory(h.options, { query: "needle" }), searchHistory(h.options, "needle"), queryHistory(h.options, {})]) {
    assert.doesNotMatch(JSON.stringify(result), /latePrivateWord|DO_NOT_RETAIN|sk-abcdefghijklmnopqrstuvwx/);
  }
  assert.deepEqual(hits(h.options, "latePrivateWord"), []);
});

test("maintenance CLI is explicit, accepts --rebuild, and never clobbers an occupied lock", async t => {
  const h = fixture(t), envFile = resolve(h.root, "test.env");
  fs.writeFileSync(h.file, line("test"));
  fs.writeFileSync(envFile, `DEFAULT_CWD=${h.options.defaultCwd}\nALLOWED_CWD_ROOTS=${h.root}\nSTATE_FILE=${h.options.stateFile}\n`);
  const output: string[] = [], print = (s: string) => output.push(s);
  const cli = (...args: string[]) => runCli(["history", ...args, "--env-file", envFile],
    { home: h.root, env: {}, cwd: h.root, stdout: print, stderr: print });
  assert.equal(await cli("search", "test", "--sort", "relevance"), 0);
  assert.ok(!fs.existsSync(h.cache));
  assert.equal(await cli("index"), 0);
  const ino = fs.statSync(h.db()).ino;
  assert.equal(await cli("index", "--rebuild"), 0);
  assert.notEqual(fs.statSync(h.db()).ino, ino);
  const lock = h.db() + ".lock";
  fs.writeFileSync(lock, "another owner", { mode: 0o600 });
  assert.equal(await cli("index", "--rebuild"), 1);
  assert.equal(await cli("index", "--json"), 1);
  assert.equal(fs.readFileSync(lock, "utf8"), "another owner");
  assert.equal(h.count(), 1);
});

test("a real cross-process EXCLUSIVE lock causes safe fallback, never a corruption rebuild", async t => {
  const h = indexed(t), ino = fs.statSync(h.path).ino;
  const child = spawn(process.execPath, ["-e", `
    const db = new (require("node:sqlite").DatabaseSync)(process.argv[1]);
    db.exec("BEGIN EXCLUSIVE"); console.log("ready");
    process.stdin.once("data", () => { db.exec("ROLLBACK"); db.close(); process.exit(0); });
  `, h.path]);
  const exited = new Promise(resolve => child.once("close", resolve));
  try {
    await new Promise<void>((done, reject) => { child.stdout.once("data", () => done()); child.once("exit", () => reject(new Error("lock failed"))); });
    fs.appendFileSync(h.file, v2("tail", "source"));
    assert.equal(h.count(), undefined);
    assert.deepEqual(hits(h.options, "source"), ["tail", "original"]);
    assert.equal(syncHistoryIndex(h.options), false);
    assert.equal(fs.statSync(h.path).ino, ino);
  } finally { child.stdin.end("release"); await exited; }
  assert.ok(syncHistoryIndex(h.options));
  assert.equal(h.count(), 2);
});

test("independent silent O_APPEND writer races queries and maintenance without duplicates", async t => {
  const h = indexed(t);
  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import { appendHistoryChecked } from "./src/bridge/memory/history.ts";
    const options = { ...JSON.parse(process.argv[1]), now: new Date(2026,4,10) };
    for (let i = 0; i < 16; i++) {
      const r = appendHistoryChecked(options, { role: "user", kind: "message", chatKey: "chat", text: "race " + i, origin: "interactive" });
      if (r.status !== "appended") process.exit(1);
      await new Promise(done => setTimeout(done, 15));
    }
  `, JSON.stringify(h.options)]);
  let stderr = "", done = false;
  child.stderr.on("data", chunk => { stderr += chunk; });
  const exited = new Promise(resolve => child.once("close", code => { done = true; resolve(code); }));
  while (!done) {
    syncHistoryIndex(h.options);
    const rows = hits(h.options, "race");
    assert.equal(new Set(rows).size, rows.length);
    await delay(10);
  }
  assert.equal(await exited, 0); assert.equal(stderr, "");
  assert.ok(syncHistoryIndex(h.options));
  assert.equal(h.count(), 17);
  assert.equal(scanHistory(h.options).rows.length, 17);
});

test("independent regex limits signal truncation, exact indexed recall survives both legacy limits", t => {
  const h = fixture(t);
  fs.writeFileSync(h.file, v2("first", "rare") + line("ordinary").repeat(50_001));
  overflow(h);
  assert.ok(syncHistoryIndex(h.options));
  const regex = queryHistory(h.options, { query: "/absent/" });
  assert.ok(regex.kind === "ok" && regex.budgetReached);
  const telegram = searchHistory(h.options, "/absent/");
  assert.ok(telegram.kind === "ok" && telegram.budgetReached);
  assert.deepEqual(hits(h.options, "rare"), ["first"]);
  assert.deepEqual(queryHistory({ ...h.options, historyArchiveEnabled: false }, {}), { kind: "error", error: "disabled" });
  const disabled = searchHistory({ ...h.options, historyArchiveEnabled: false }, "rare");
  assert.ok(disabled.kind === "ok" && !disabled.budgetReached && disabled.matches.length === 1);
});
