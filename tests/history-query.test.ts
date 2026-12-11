import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, realpathSync, readdirSync, symlinkSync, linkSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { queryHistory, type HistoryQueryResult } from "../src/bridge/memory/history-query.js";
import { MAX_HISTORY_BYTES, scanHistory, searchHistory, type HistoryOptions } from "../src/bridge/memory/history.js";
import { formatHistoryResult, parseHistoryArgs } from "../src/bridge/memory/history-cli.js";
import { runCli } from "../src/cli.js";

function setup(t: TestContext) {
  const root = realpathSync(mkdtempSync(resolve(tmpdir(), "wanda-query-"))), cwd = resolve(root, "brain"), history = resolve(cwd, "history");
  mkdirSync(history, { recursive: true }); t.after(() => rmSync(root, { recursive: true, force: true }));
  const options: HistoryOptions = { defaultCwd: cwd, allowedRoots: [root], stateFile: resolve(root, "state.json"), now: new Date("2026-06-15T12:00:00Z") };
  const put = (text: string | Buffer, month = "2026-06") => writeFileSync(resolve(history, month + ".jsonl"), text);
  const query = (input: unknown = {}) => queryHistory(options, input);
  return { root, cwd, history, options, put, query };
}
function row(text: string, fields: Record<string, unknown> = {}) {
  return JSON.stringify({ ts: "2026-06-15T10:00:00Z", chatKey: "paseo", sessionId: "s1", role: "user", kind: "message", text, ...fields }) + "\n";
}
function ok(result: HistoryQueryResult) { assert.equal(result.kind, "ok"); if (result.kind !== "ok") throw new Error(); return result; }

test("Chinese two-character AND, punctuation, identifiers and mixed case; deterministic newest order", t => {
  const h = setup(t); h.put(row("记忆 foo_bar API.v2", { ts: "2026-06-15T09:00:00Z" }) + row("记忆", { sessionId: "s2" }) + row("API.v2 记忆 foo_bar"));
  const hits = ok(h.query({ query: "记忆 foo_bar api.v2" }));
  assert.equal(hits.messages!.length, 2); assert.equal(hits.messages![0]!.ts, "2026-06-15T10:00:00.000Z");
  const relaxed = ok(h.query({ query: "记忆 缺词" }));
  assert.equal(relaxed.relaxed, true); assert.equal(relaxed.messages!.length, 3);
  const none = ok(h.query({ query: "缺词1 缺词2" }));
  assert.equal(none.messages!.length, 0); assert.equal("relaxed" in none, false);
  assert.equal("relaxed" in hits, false);
  assert.equal(ok(h.query({ query: "记忆", sessionId: "s2" })).messages!.length, 1);
  assert.equal(ok(h.query({ query: "记忆", excludeSessionId: "s1" })).messages!.length, 1);
  assert.equal(ok(h.query({ query: "记忆", excludeSessionId: null })).messages!.length, 3);
});
test("v2 IDs are direct anchors, v1 offsets count UTF-8 bytes and hashes bind unchanged source", t => {
  const h = setup(t), first = row("中文😀"), second = row("legacy needle");
  h.put(first + second + row("v2 needle", { v: 2, id: "event-2", origin: "interactive" }));
  const before = readFileSync(resolve(h.history, "2026-06.jsonl"));
  const hits = ok(h.query({ query: "needle" })).messages!;
  assert.equal(hits[0]!.anchor, "event-2");
  assert.equal(hits[1]!.anchor, `v1:2026-06:${Buffer.byteLength(first)}:${createHash("sha256").update(second.slice(0, -1)).digest("hex").slice(0, 16)}`);
  assert.equal(ok(h.query({ sessionId: "s1", anchor: hits[1]!.anchor })).messages!.length, 3);
  assert.deepEqual(readFileSync(resolve(h.history, "2026-06.jsonl")), before);
  h.put(first + row("legacy edited") + row("v2 needle", { v: 2, id: "event-2", origin: "interactive" }));
  assert.equal(h.query({ sessionId: "s1", anchor: hits[1]!.anchor }).kind, "error");
});
test("scroll default 5 and max 20, edges and chronological order; interleaved sessions never included", t => {
  const h = setup(t);
  h.put(Array.from({ length: 51 }, (_, i) => row(`line-${i}`, { v: 2, id: `id-${i}`, origin: "interactive" }) + row("other", { sessionId: "s2" })).join(""));
  const normal = ok(h.query({ sessionId: "s1", anchor: "id-25" }));
  assert.equal(normal.messages!.length, 11); assert.equal(normal.messages![0]!.text, "line-20"); assert.equal(normal.messages!.at(-1)!.text, "line-30");
  assert.equal(normal.hasBefore, true); assert.equal(normal.hasAfter, true);
  assert.equal(ok(h.query({ sessionId: "s1", anchor: "id-25", window: 20 })).messages!.length, 41);
  const zero = ok(h.query({ sessionId: "s1", anchor: "id-0", window: 0 }));
  assert.equal(zero.messages!.length, 1); assert.equal(zero.hasBefore, false); assert.equal(zero.hasAfter, true);
  assert.equal(h.query({ sessionId: "s1", anchor: "id-1", window: 21 }).kind, "error");
});
test("scroll cannot cross malformed rows or unfinished tails, including a cross-month boundary", t => {
  const h = setup(t);
  const v2 = (id: string) => row(id, { v: 2, id, origin: "interactive" });
  h.put(v2("old") + "{unfinished", "2026-05"); h.put(v2("first") + "broken\n" + v2("last"));
  assert.deepEqual(ok(h.query({ sessionId: "s1", anchor: "first" })).messages!.map(r => r.text), ["first"]);
  h.put(v2("old"), "2026-05");
  assert.deepEqual(ok(h.query({ sessionId: "s1", anchor: "first" })).messages!.map(r => r.text), ["old", "first"]);
  h.put(v2("first") + v2("unterminated").trimEnd());
  assert.equal(ok(h.query({ query: "unterminated" })).messages!.length, 0);
});
test("strict anchor ownership, ambiguous IDs rejected, unowned legacy rows stay separate", t => {
  const h = setup(t); h.put(row("unknown A", { sessionId: undefined }) + row("unknown B", { sessionId: undefined }) + row("owned", { v: 2, id: "a", origin: "interactive" }));
  const sessions = ok(h.query()).sessions!; assert.equal(sessions.length, 3); assert.equal(new Set(sessions.map(s => s.groupId)).size, 3);
  assert.equal(sessions.filter(s => s.sessionId === undefined).length, 2);
  assert.equal(h.query({ sessionId: "s2", anchor: "a" }).kind, "error");
  const unknown = sessions.find(s => s.sessionId === undefined)!;
  assert.equal(h.query({ sessionId: "paseo", anchor: unknown.latestAnchor }).kind, "error");
  assert.equal(h.query({ sessionId: "s1", anchor: "../../escape" }).kind, "error");
  h.put(row("one", { v: 2, id: "a", origin: "interactive" }) + row("two", { v: 2, id: "a", origin: "interactive" }));
  assert.equal((h.query({ sessionId: "s1", anchor: "a" }) as { error: string }).error, "ambiguous_anchor");
});
test("time filtering is message-based across filename months, UTC boundaries echoed; before exclusive", t => {
  const h = setup(t); h.put(row("needle", { ts: "2026-06-14T12:00:00Z" }) + row("needle", { ts: "2026-06-15T00:00:00Z" }), "2025-12");
  const r = ok(h.query({ query: "needle", after: "24h", before: "2026-06-15T08:00:00+08:00" }));
  assert.equal(r.after, "2026-06-14T12:00:00.000Z"); assert.equal(r.before, "2026-06-15T00:00:00.000Z"); assert.equal(r.messages!.length, 1);
  assert.equal(ok(h.query({ after: "2w" })).after, "2026-06-01T12:00:00.000Z");
  assert.equal(ok(h.query({ after: "7d" })).after, "2026-06-08T12:00:00.000Z");
  assert.equal(ok(h.query({ after: "2026-06-15" })).sessions![0]!.messageCount, 1);
  for (const after of ["yesterday", "2026-02-30", "2026-06-15T00:00:00", "2026-06-15T24:00:00Z"]) assert.equal(h.query({ after }).kind, "error");
  assert.equal(h.query({ after: "2026-06-15", before: "2026-06-14" }).kind, "error");
});
test("scheduled flood cannot fill the interactive quota; internal origins opt-in only", t => {
  const h = setup(t);
  h.put(row("needle human", { v: 2, id: "human", origin: "interactive", ts: "2026-06-01T00:00:00Z" }) +
    Array.from({ length: 50 }, (_, i) => row("needle cron", { v: 2, id: `cron-${i}`, origin: "scheduled", kind: "scheduled" })).join("") +
    row("needle consolidation", { v: 2, id: "internal", origin: "memory_consolidation" }) + row("needle review", { v: 2, id: "review", origin: "review" }));
  const r = ok(h.query({ query: "needle", limit: 1 })); assert.equal(r.messages![0]!.anchor, "human"); assert.equal(r.hasMore, true);
  assert.equal(ok(h.query({ query: "needle", sessionId: "s1", limit: 1 })).messages![0]!.origin, "scheduled");
  assert.equal(ok(h.query({ query: "consolidation" })).messages!.length, 0);
  assert.equal(ok(h.query({ query: "review", includeInternal: true })).messages!.length, 1);
  assert.equal(h.query({ sessionId: "s1", anchor: "internal" }).kind, "error");
  assert.equal(ok(h.query({ sessionId: "s1", anchor: "internal", includeInternal: true, window: 0 })).messages!.length, 1);
});
test("recent summaries sort by message time; counts, cwd and first/last previews stay scoped", t => {
  const h = setup(t); h.put(row("first", { ts: "2026-06-01T00:00:00Z", cwd: "/synthetic" }) + row("latest", { sessionId: "s2", ts: "2026-06-15T00:00:00Z" }) + row("last", { cwd: "/synthetic" }));
  const r = ok(h.query()); assert.equal(r.sessions![0]!.sessionId, "s1"); assert.equal(r.sessions![0]!.messageCount, 2);
  assert.equal(r.sessions![0]!.first, "first"); assert.equal(r.sessions![0]!.last, "last"); assert.equal(r.sessions![0]!.cwd, "/synthetic");
});
test("secondary redaction covers metadata, bounds Unicode output, never follows stored cwd", t => {
  const h = setup(t); h.put(row("needle password=DO_NOT_RETAIN 😀".repeat(1000), { cwd: "https://a:DO_NOT_RETAIN@host/", chatKey: "token=DO_NOT_RETAIN\u001b[31m" }) +
    row("needle forbidden", { sessionId: "sk-abcdefghijklmnopqrstuvwx" }) + row("needle forged", { v: 2, id: "sk-abcdefghijklmnopqrstuvwx", origin: "interactive" }));
  const result = ok(h.query({ query: "needle" })); assert.equal(result.messages!.length, 1);
  assert.doesNotMatch(JSON.stringify(result), /DO_NOT_RETAIN|sk-abcdefghijklmnopqrstuvwx|\\u001b/);
  assert.equal(result.messages![0]!.truncated, true); assert.ok(result.messages![0]!.text.isWellFormed());
  assert.ok(Buffer.byteLength(JSON.stringify(result)) < 5000);
});
test("restricted regex is bounded and invalid combinations/path arguments are rejected", t => {
  const h = setup(t); h.put(row("中文 abc123"));
  assert.equal(ok(h.query({ query: "/ABC[0-9]{1,3}/i" })).messages!.length, 1);
  for (const query of ["/a.*b/", "/a+b/", "/(a+)+$/", "/a+a+$/", "/(?=a)/", "/a{999999}/", "/x/g", "/unterminated", "/" + "a".repeat(121) + "/"]) assert.equal(h.query({ query }).kind, "error");
  for (const input of [{ path: h.root }, { sessionId: "s1" }, { anchor: "a" }, { window: 5 }, { limit: 21 }, { query: "a", anchor: "a", sessionId: "s1" }, { includeInternal: "true" }, { query: "a ".repeat(300) }]) assert.equal(h.query(input).kind, "error");
});
test("shared byte/file budgets explicitly report partial results and preserve legacy compatibility", t => {
  const h = setup(t); h.put(Buffer.concat([Buffer.alloc(MAX_HISTORY_BYTES, 120), Buffer.from("\n" + row("needle"))]));
  assert.equal(ok(h.query({ query: "needle" })).budgetReached, true);
  assert.equal(ok(h.query({ query: "needle" })).messages!.length, 1);
  assert.equal(scanHistory(h.options).budgetReached, true);
  assert.equal(h.query({ sessionId: "s1", anchor: "absent" }).budgetReached, true);
  h.put(row("needle"));
  for (let year = 2020; year < 2023; year++) for (let month = 1; month <= 12; month++) h.put(row("needle"), `${year}-${String(month).padStart(2, "0")}`);
  assert.equal(ok(h.query()).budgetReached, true);
  assert.equal(searchHistory(h.options, "2026-06 needle").kind, "ok");
});
test("unsafe linked archives are refused, missing roots never created and flags disable new retrieval", t => {
  const h = setup(t), outside = resolve(h.root, "outside"); writeFileSync(outside, row("needle"));
  symlinkSync(outside, resolve(h.history, "2026-06.jsonl")); linkSync(outside, resolve(h.history, "2026-05.jsonl"));
  const r = ok(h.query({ query: "needle" })); assert.equal(r.messages!.length, 0); assert.equal(r.unavailable, true);
  assert.equal(queryHistory({ ...h.options, historyArchiveEnabled: false }, {}).kind, "error");
  assert.equal(ok(queryHistory({ ...h.options, defaultCwd: resolve(h.root, "missing") }, {})).unavailable, true);
  assert.equal(readdirSync(h.root).includes("missing"), false);
});
test("CLI parsing, human and JSON output, explicit env file; no state or archive writes", async t => {
  const h = setup(t); h.put(row("记忆 needle"));
  assert.deepEqual(parseHistoryArgs(["search", "记忆", "needle", "--json", "--after", "7d"]).input, { after: "7d", query: "记忆 needle" });
  assert.deepEqual(parseHistoryArgs(["scroll", "s1", "a", "--window", "0"]).input, { sessionId: "s1", anchor: "a", window: 0 });
  for (const args of [["sessions", "words"], ["search"], ["search", "a", "--window", "2"], ["scroll", "s1", "a", "--limit", "2"], ["sessions", "--json", "--json"], ["sessions", "--env-file"], ["sessions", "--include-current", "--exclude-session-id", "s1"]]) assert.throws(() => parseHistoryArgs(args));
  const envFile = resolve(h.root, "test.env"); writeFileSync(envFile, `DEFAULT_CWD=${h.cwd}\nALLOWED_CWD_ROOTS=${h.root}\nSTATE_FILE=${h.options.stateFile}\nTELEGRAM_BOT_TOKEN=DO_NOT_RETAIN\n`);
  const out: string[] = [], errors: string[] = [], before = readFileSync(resolve(h.history, "2026-06.jsonl"));
  const ctx = { home: h.root, cwd: h.root, env: {}, stdout: (s: string) => out.push(s), stderr: (s: string) => errors.push(s) };
  assert.equal(await runCli(["history", "search", "记忆", "--json", "--env-file", envFile], ctx), 0);
  assert.equal(JSON.parse(out[0]!).messages.length, 1); assert.deepEqual(errors, []);
  assert.equal(await runCli(["history", "sessions", "--env-file", envFile], ctx), 0); assert.match(out.at(-1)!, /observed messages/);
  assert.equal(await runCli(["history", "search", "a", "--env-file", resolve(h.root, "missing")], ctx), 1);
  assert.doesNotMatch([...out, ...errors].join(""), /DO_NOT_RETAIN/);
  assert.deepEqual(readFileSync(resolve(h.history, "2026-06.jsonl")), before); assert.equal(readdirSync(h.root).includes("state.json"), false);
  assert.match(formatHistoryResult({ ...ok(h.query()), budgetReached: true }), /incomplete/);
});
test("multi-term search relaxes AND to OR only on zero strict hits, ranking by matched terms while preserving scheduled demotion", t => {
  const h = setup(t);
  h.put(
    row("alpha only older", { v: 2, id: "a-old", origin: "interactive", ts: "2026-06-15T08:00:00Z" }) +
    row("alpha beta older", { v: 2, id: "ab-old", origin: "interactive", ts: "2026-06-15T09:00:00Z" }) +
    row("beta only newer", { v: 2, id: "b-new", origin: "interactive", ts: "2026-06-15T11:00:00Z" }) +
    row("alpha beta newer", { v: 2, id: "ab-new", origin: "interactive", ts: "2026-06-15T10:00:00Z" }) +
    row("alpha beta gamma cron", { v: 2, id: "cron-3", origin: "scheduled", kind: "scheduled", ts: "2026-06-15T11:30:00Z" }) +
    row("gamma cron", { v: 2, id: "cron-1", origin: "scheduled", kind: "scheduled", ts: "2026-06-15T11:45:00Z" })
  );
  // Strict AND hit exists -> no relaxation.
  const strict = ok(h.query({ query: "alpha beta" }));
  assert.equal("relaxed" in strict, false);
  assert.deepEqual(strict.messages!.map(m => m.anchor), ["ab-new", "ab-old", "cron-3"]);

  // Zero strict AND hits across 4 terms -> relaxed OR, interactive bucket before cron bucket, each ranked by matched term count desc then newest.
  const relaxed = ok(h.query({ query: "alpha beta gamma delta" }));
  assert.equal(relaxed.relaxed, true);
  assert.deepEqual(relaxed.messages!.map(m => m.anchor), ["ab-new", "ab-old", "b-new", "a-old", "cron-3", "cron-1"]);
  assert.match(formatHistoryResult(relaxed), /Relaxed OR match \(no exact all-terms match\)/);
  assert.doesNotMatch(formatHistoryResult(strict), /Relaxed OR match/);

  // Fixed sessionId merges interactive + cron buckets, ranked by matched term count desc then newest.
  const fixedSession = ok(h.query({ query: "alpha beta gamma delta", sessionId: "s1" }));
  assert.equal(fixedSession.relaxed, true);
  assert.deepEqual(fixedSession.messages!.map(m => m.anchor), ["cron-3", "ab-new", "ab-old", "cron-1", "b-new", "a-old"]);

  // Regex, single term, and all-missing multi-term never set relaxed.
  for (const query of ["/alpha.{0,10}delta/", "delta", "delta epsilon"]) {
    const r = ok(h.query({ query }));
    assert.equal(r.messages!.length, 0);
    assert.equal("relaxed" in r, false);
  }

  // Excerpt centers around earliest matched term in relaxed mode.
  const h2 = setup(t);
  h2.put(row("x".repeat(500) + "secondterm" + "y".repeat(500) + "firstterm", { v: 2, id: "long", origin: "interactive" }));
  const longRelaxed = ok(h2.query({ query: "firstterm secondterm missingterm" }));
  assert.equal(longRelaxed.relaxed, true);
  assert.match(longRelaxed.messages![0]!.text, /secondterm/);
});
