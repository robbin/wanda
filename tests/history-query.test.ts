import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, renameSync, unlinkSync, utimesSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, realpathSync, readdirSync, symlinkSync, linkSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { expandCjkFallbackTerms, queryHistory, type HistoryQueryResult } from "../src/bridge/memory/history-query.js";
import { appendHistoryChecked, syncHistoryIndex, type HistoryOptions } from "../src/bridge/memory/history.js";
import { formatHistoryResult, parseHistoryArgs } from "../src/commands/cli/brain/history.js";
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
test("CJK expansion keeps whole words and only joins adjacent Han code points", () => {
  assert.deepEqual(expandCjkFallbackTerms("深圳跨境物流"), ["深圳", "跨境", "物流"]);
  assert.deepEqual(expandCjkFallbackTerms("微信ｉＬｉｎｋ过期123"), ["微信", "ilink", "过期", "123"]);
  assert.deepEqual(expandCjkFallbackTerms("𠀀𠀁𠀂"), ["𠀀𠀁", "𠀁𠀂"]);
  assert.deepEqual(expandCjkFallbackTerms("一心一意"), ["一心一意", "一心", "心一", "一意"]);
  for (const gap of [" ", "，", "a", "1"]) assert.deepEqual(expandCjkFallbackTerms("微" + gap + "信过期v4"), ["过期", "v4"]);
  assert.deepEqual(expandCjkFallbackTerms("微信微信"), ["微信", "信微"]);
  assert.deepEqual(expandCjkFallbackTerms("微信，微信"), []);
  assert.deepEqual(expandCjkFallbackTerms("深圳"), []);
  const words = Array.from({ length: 15 }, (_, i) => "v" + i);
  assert.deepEqual(expandCjkFallbackTerms("深圳，深圳，" + words.join("，")), ["深圳", ...words.slice(0, 11)]);
});

for (const sort of ["recent", "relevance"]) test(sort + ": CJK zero-hit fallback ranks coverage within scheduled buckets and locates excerpts", t => {
  const h = setup(t);
  h.put(row("x".repeat(600) + "物流 " + "y".repeat(500) + "深圳 跨境", { v: 2, id: "all", origin: "interactive" }) +
    row("深圳的物流", { v: 2, id: "two", origin: "interactive" }) +
    row("深圳 深圳 深圳") +
    row("深圳 跨境 物流", { v: 2, id: "cron", origin: "scheduled", kind: "scheduled" }));
  const query = "深圳跨境物流";
  const fallback = ok(h.query({ query, sort }));
  assert.equal(fallback.relaxed, true);
  assert.deepEqual(fallback.messages!.map(m => m.anchor), ["all", "two", "cron"]);
  assert.match(fallback.messages![0]!.text, /物流/);
  assert.doesNotMatch(fallback.messages![0]!.text, /深圳/);
  const limited = ok(h.query({ query, sort, sessionId: "s1", limit: 2 }));
  assert.equal(limited.hasMore, true);
  assert.deepEqual(limited.messages!.map(m => m.anchor).sort(), ["all", "cron"]);
  const two = ok(h.query({ query: "深圳物流", sort }));
  assert.equal(two.relaxed, true);
  assert.equal(two.messages!.length, 3);
  appendFileSync(resolve(h.history, "2026-06.jsonl"), row(query));
  const strict = ok(h.query({ query, sort }));
  assert.equal("relaxed" in strict, false);
  assert.deepEqual(strict.messages!.map(m => m.text), [query]);
  assert.equal(strict.hasMore, false);
});

for (const sort of ["recent", "relevance"]) test(sort + ": CJK fallback requires at least two and half the unique terms", t => {
  const h = setup(t);
  h.put(row("微信和iLink") + row("微信、iLink 已过期") + row("过期") + row("微信") + row("iLink v4"));
  for (const query of ["微信iLink过期", "微信iLink过期v4"]) {
    const r = ok(h.query({ query, sort }));
    assert.equal(r.relaxed, true);
    assert.equal(r.messages![0]!.text, "微信、iLink 已过期");
    assert.equal(r.messages!.length, query.endsWith("v4") ? 3 : 2);
  }
  const five = ok(h.query({ query: "微信iLink过期v4深圳", sort }));
  assert.deepEqual(five.messages!.map(m => m.text), ["微信、iLink 已过期"]);
  for (const query of ["微信深圳", "微信iLink过期 缺词", "微信iLink过期 微信iLink过期", "/微信iLink过期/",
    "微信_iLink_过期", "微信/iLink/过期", "iLink-v4"]) {
    if (sort === "relevance" && query.startsWith("/")) {
      assert.deepEqual(h.query({ query, sort }), { kind: "error", error: "invalid_arguments" });
      continue;
    }
    const r = ok(h.query({ query, sort }));
    assert.deepEqual(r.messages, [], query);
    assert.equal("relaxed" in r, false, query);
  }
});

test("incremental, clean and rebuilt results agree across monthly edits, stale mtimes, torn lines and idem winners", t => {
  const h = setup(t), path = resolve(h.history, "2026-06.jsonl"), jan = resolve(h.history, "2026-01.jsonl");
  const id = "idem-" + "c".repeat(32);
  const event = (text: string, anchor: string) => row(text, { v: 2, id: anchor, origin: "interactive" });
  const original = row("needle 记忆 " + "x".repeat(250)) + row("needle middle-A") +
    event("needle 目知识库目 foobar", "center") + event("needle winner-june " + "z".repeat(300), id);
  const stamp = new Date("2026-01-01T00:00:00Z");
  const requests = [{}, { query: "needle", context: true, limit: 20 }, { query: "needle", sort: "relevance" },
    { query: "oob 知识库 absent", sort: "relevance" }, { query: "/middle-[A-Z]/" }, { anchor: "center", sessionId: "s1" }];
  const read = () => requests.map(q => h.query(q));
  function verify(expected: string, unavailable = false) {
    const incremental = read(), search = ok(incremental[1]!);
    assert.equal(search.unavailable, unavailable);
    assert.equal(search.budgetReached, false);
    const winners = search.messages!.filter(m => m.anchor === id);
    assert.deepEqual(winners.map(m => m.text.split(" ")[1]), [expected]);
    assert.deepEqual(read(), incremental);
    assert.equal(syncHistoryIndex(h.options, true), !unavailable);
    assert.deepEqual(read(), incremental);
    return search.messages!;
  }
  h.put(original); utimesSync(path, stamp, stamp);
  const initial = verify("winner-june");
  const middle = initial.find(m => m.text.includes("middle-A"))!.anchor;
  const edited = original.replace("middle-A", "middle-B");
  h.put(edited); utimesSync(path, stamp, stamp);
  assert.ok(!verify("winner-june").some(m => m.anchor === middle));
  const replacement = path + ".new";
  writeFileSync(replacement, original); utimesSync(replacement, stamp, stamp); renameSync(replacement, path);
  assert.ok(verify("winner-june").some(m => m.anchor === middle));

  // Same length and unchanged final 128 bytes before an append: replay the whole month.
  h.put(edited); appendFileSync(path, row("needle external"));
  const external = verify("winner-june");
  assert.ok(external.some(m => m.text.includes("middle-B")));
  assert.ok(external.some(m => m.text.includes("external")));
  // A local append must not bless an external rewrite as its own indexed prefix.
  h.put(original); utimesSync(path, stamp, stamp);
  verify("winner-june");
  h.put(edited); utimesSync(path, stamp, stamp);
  assert.equal(appendHistoryChecked(h.options, { role: "user", kind: "message", origin: "interactive",
    chatKey: "paseo", sessionId: "s1", text: "needle local" }).status, "appended");
  const local = verify("winner-june");
  assert.ok(local.some(m => m.text.includes("middle-B")));
  assert.ok(local.some(m => m.text === "needle local"));
  h.put(original + row("needle torn").trimEnd());
  assert.ok(!verify("winner-june").some(m => m.text.includes("torn")));
  const appended = appendHistoryChecked(h.options, { role: "user", kind: "message", origin: "interactive",
    chatKey: "paseo", sessionId: "s1", text: "needle after torn" });
  assert.equal(appended.status, "appended");
  const repaired = verify("winner-june");
  assert.ok(repaired.some(m => m.text === "needle torn"));
  assert.ok(repaired.some(m => m.anchor === appended.id));
  h.put(original); verify("winner-june");
  writeFileSync(jan, event("needle winner-jan", id)); verify("winner-jan");
  chmodSync(jan, 0); verify("winner-june", true);
  chmodSync(jan, 0o600); verify("winner-jan");
  unlinkSync(jan); verify("winner-june");
  writeFileSync(jan, event("needle restored", id)); verify("restored");
});

test("regex scan budget and partial results survive a read-only hit and forced rebuild", t => {
  const h = setup(t);
  h.put(row("a".repeat(16000)).repeat(530) + row("needle"));
  const search = () => ok(h.query({ query: "/needle/" }));
  const result = search();
  assert.equal(result.budgetReached, true);
  assert.equal(result.unavailable, false);
  assert.equal(result.messages!.length, 1);
  assert.deepEqual(search(), result);
  assert.ok(syncHistoryIndex(h.options, true));
  assert.deepEqual(search(), result);
});

test("only v2 interactive assistant messages may replace cleaned text with an emoji", t => {
  const h = setup(t);
  const meta = { role: "assistant", reaction: "👩🏽‍💻", reactionOnly: true, reactionTarget: "user" };
  const v2 = { ...meta, v: 2, origin: "interactive" };
  const body = "Ordi\u200Dnary";
  h.put(row(body, meta) + row(body, { ...meta, v: 1 }) +
    row(body, { ...v2, id: "user", role: "user" }) + row(body, { ...v2, id: "background", origin: "background" }) +
    row(body, { ...v2, id: "partial", kind: "partial" }) + row(body, { ...v2, id: "corrupt", reaction: {} }) +
    row(body, { ...v2, id: "mixed", reactionOnly: false, reactionTarget: "bad target" }) +
    row(body, { ...v2, id: "pure" }));
  const [pure, mixed, corrupt, ...others] = ok(h.query({ view: "messages" })).messages!;
  assert.equal(pure!.text, meta.reaction);
  assert.equal(pure!.reactionOnly, true);
  assert.equal(pure!.reactionTarget, "user");
  assert.equal(mixed!.reaction, meta.reaction);
  assert.ok(!("reactionTarget" in mixed!));
  assert.ok(!("reaction" in corrupt!) && !("reactionTarget" in corrupt!));
  assert.equal(others.length, 5);
  for (const message of [mixed!, corrupt!, ...others]) {
    assert.equal(message.text, "Ordinary");
    assert.ok(!("reactionOnly" in message));
  }
  const scroll = ok(h.query({ sessionId: "s1", anchor: "pure", window: 0 }));
  assert.deepEqual(scroll.messages, [pure]);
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
test("scroll skips malformed rows and unfinished tails, including a cross-month boundary", t => {
  const h = setup(t);
  const v2 = (id: string) => row(id, { v: 2, id, origin: "interactive" });
  h.put(v2("old") + "{unfinished", "2026-05"); h.put(v2("first") + "broken\n" + v2("last"));
  assert.deepEqual(ok(h.query({ sessionId: "s1", anchor: "first" })).messages!.map(r => r.text), ["old", "first", "last"]);
  h.put(v2("old"), "2026-05");
  assert.deepEqual(ok(h.query({ sessionId: "s1", anchor: "first" })).messages!.map(r => r.text), ["old", "first", "last"]);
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
test("CJK fallback breaks equal coverage ties by recency or FTS rank without losing substring hits", t => {
  const h = setup(t);
  h.put(row("过期 iLink") + row("过期 prefixilink"));
  const query = "微信iLink过期";
  const recent = ok(h.query({ query })), ranked = ok(h.query({ query, sort: "relevance" }));
  assert.deepEqual(recent.messages!.map(m => m.text), ["过期 prefixilink", "过期 iLink"]);
  assert.deepEqual(ranked.messages!.map(m => m.text), ["过期 iLink", "过期 prefixilink"]);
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
test("messages view is newest-first even for scheduled events, with stable filename/line ties and scoped limits", t => {
  const h = setup(t);
  h.put(row("other file"), "2026-05");
  h.put(row("latest", { ts: "2026-06-15T11:00:00Z", kind: "scheduled" }) +
    row("first") + row("second") + row("elsewhere", { chatKey: "other" }) + row("excluded", { sessionId: "s2" }) +
    row("internal", { v: 2, id: "internal", origin: "review" }));
  const input = { view: "messages", chatKey: "paseo", excludeSessionId: "s2", sort: "recent" };
  const r = ok(h.query(input));
  assert.equal(r.mode, "search"); assert.equal(r.hasMore, false);
  assert.deepEqual(r.messages!.map(m => m.text), ["latest", "second", "first", "other file"]);
  const page = ok(h.query({ ...input, sessionId: "s1", month: "2026-06", limit: 2, includeInternal: true }));
  assert.equal(page.hasMore, true);
  assert.deepEqual(page.messages!.map(m => m.text), ["latest", "internal"]);
  assert.deepEqual(ok(h.query({ ...input, month: "2026-05" })).messages!.map(m => m.text), ["other file"]);
  assert.deepEqual(h.query({ view: "sessions" }), h.query());
  h.put(row("many").repeat(21));
  assert.equal(ok(h.query({ view: "messages" })).messages!.length, 8);
  assert.equal(ok(h.query({ view: "messages", limit: 20 })).messages!.length, 20);
});

test("message neighbors stay in the same session, chat and half-open time window, even across page edges", t => {
  const h = setup(t);
  h.put(row("outside before", { ts: "2026-06-15T09:59:59Z" }) + row("left", { role: "assistant" }) +
    row("question") + row("unrelated", { role: "assistant", sessionId: "s2" }) +
    row("another chat", { chatKey: "other", role: "assistant" }) + row("answer", { role: "assistant" }) +
    row("right") + row("outside after", { role: "assistant", ts: "2026-06-15T11:00:00Z" }));
  const input = { view: "messages", sessionId: "s1", chatKey: "paseo", after: "2h", before: "2026-06-15T19:00+08:00", context: true };
  const r = ok(h.query(input));
  assert.equal(r.after, "2026-06-15T10:00:00.000Z"); assert.equal(r.before, "2026-06-15T11:00:00.000Z");
  assert.deepEqual(r.messages!.map(m => [m.text, m.neighbor?.text]), [
    ["right", undefined], ["answer", "question"], ["question", "answer"], ["left", undefined],
  ]);
  assert.equal(ok(h.query({ ...input, limit: 2 })).messages![1]!.neighbor!.text, "question");
  assert.ok(ok(h.query({ ...input, context: false })).messages!.every(m => !m.neighbor));
});

test("explicit sessions view cannot be combined with keyword search, scroll or a session filter", t => {
  const h = setup(t);
  for (const fields of [{ query: "keyword" }, { query: "" }, { sessionId: "s1" }, { sessionId: "s1", anchor: "id" }, { window: 0 }])
    assert.deepEqual(h.query({ view: "sessions", ...fields }), { kind: "error", error: "invalid_arguments" });
});

test("messages view rejects conflicting arguments and preserves its result shape without an archive or usable index", t => {
  const h = setup(t), input = { view: "messages", after: "1d" };
  for (const extra of [{ query: "anything" }, { query: " " }, { sessionId: "s1", anchor: "event" }, { window: 0 },
    { sort: "relevance" }, { view: "timeline" }, { limit: 21 }]) {
    assert.deepEqual(h.query({ ...input, ...extra }), { kind: "error", error: "invalid_arguments" });
  }
  for (const after of ["today", "yesterday"]) assert.deepEqual(h.query({ ...input, after }), { kind: "error", error: "invalid_time" });
  const empty = ok(h.query(input));
  assert.equal(empty.mode, "search"); assert.deepEqual(empty.messages, []); assert.equal(empty.unavailable, false);
  assert.equal(empty.hasMore, false);
  renameSync(h.history, resolve(h.cwd, "archived"));
  assert.deepEqual(h.query(input), empty);
  mkdirSync(h.history); h.put(row("uncached"));
  const blocked = resolve(h.root, "blocked");
  writeFileSync(blocked, "not a directory");
  assert.deepEqual(queryHistory({ ...h.options, stateFile: resolve(blocked, "state.json") }, input), { ...empty, unavailable: true });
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
test("oversized rows do not hide subsequent data or older months", t => {
  const h = setup(t); h.put(Buffer.concat([Buffer.alloc(500000, 120), Buffer.from("\n" + row("needle"))]));
  for (let year = 2020; year < 2023; year++) for (let month = 1; month <= 12; month++) h.put(row("needle"), `${year}-${String(month).padStart(2, "0")}`);
  assert.equal(ok(h.query()).sessions![0]!.messageCount, 37);
  assert.equal(ok(h.query({ query: "needle", month: "2026-06" })).messages!.length, 1);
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
  assert.deepEqual(parseHistoryArgs(["messages", "--session-id", "s1", "--chat-key", "paseo", "--context", "--include-internal",
    "--limit", "4", "--after", "7d", "--before", "24h", "--month", "2026-06", "--exclude-session-id", "s2"]).input,
    { view: "messages", sessionId: "s1", chatKey: "paseo", context: true, includeInternal: true, limit: 4,
      after: "7d", before: "24h", month: "2026-06", excludeSessionId: "s2" });
  for (const rest of [["words"], ["--query", "term"], ["--session-id", "s1", "--anchor", "a"], ["--window", "0"], ["--sort", "relevance"]])
    assert.throws(() => parseHistoryArgs(["messages", ...rest]), /invalid_arguments/);
  for (const args of [["sessions", "words"], ["search"], ["search", "a", "--window", "2"], ["scroll", "s1", "a", "--limit", "2"], ["sessions", "--json", "--json"], ["sessions", "--env-file"], ["sessions", "--include-current", "--exclude-session-id", "s1"]]) assert.throws(() => parseHistoryArgs(args));
  const envFile = resolve(h.root, "test.env"); writeFileSync(envFile, `DEFAULT_CWD=${h.cwd}\nALLOWED_CWD_ROOTS=${h.root}\nSTATE_FILE=${h.options.stateFile}\nTELEGRAM_BOT_TOKEN=DO_NOT_RETAIN\n`);
  const out: string[] = [], errors: string[] = [], before = readFileSync(resolve(h.history, "2026-06.jsonl"));
  const ctx = { home: h.root, cwd: h.root, env: {}, stdout: (s: string) => out.push(s), stderr: (s: string) => errors.push(s) };
  assert.equal(await runCli(["history", "search", "记忆", "--json", "--env-file", envFile], ctx), 0);
  assert.equal(JSON.parse(out[0]!).messages.length, 1); assert.deepEqual(errors, []);
  assert.equal(await runCli(["history", "sessions", "--env-file", envFile], ctx), 0); assert.match(out.at(-1)!, /observed messages/);
  assert.equal(await runCli(["history", "messages", "--session-id", "s1", "--after", "2026-06-15", "--json", "--env-file", envFile], ctx), 0);
  const messages = JSON.parse(out.at(-1)!);
  assert.equal(messages.mode, "search"); assert.equal(messages.messages[0].text, "记忆 needle");
  assert.equal(await runCli(["history", "search", "记忆needle", "--env-file", envFile], ctx), 0);
  assert.match(out.at(-1)!, /Relaxed CJK match/);
  assert.equal(await runCli(["history", "messages", "--help"], ctx), 0); assert.match(out.at(-1)!, /messages \[--session-id ID\]/);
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

test("CLI and structured calls request the same chat-scoped adjacent context", t => {
  const h = setup(t);
  h.put(row("question") + row("different chat", { chatKey: "other", role: "assistant" }) + row("answer", { role: "assistant" }));
  const args = parseHistoryArgs(["search", "question", "--context", "--chat-key", "paseo"]);
  const result = ok(h.query(args.input));
  assert.equal(result.messages![0]!.neighbor!.text, "answer");
  assert.doesNotMatch(formatHistoryResult(result), /different chat/);
  assert.match(formatHistoryResult(result), /Context · assistant/);
});

for (const sort of ["recent", "relevance"]) test(sort + ": substring AND wins over token-only OR", t => {
  const h = setup(t);
  h.put(row("foobar alpha 项目知识库目录 docs/Ｗanda项目/file.md") + row("alpha") + row("bar"));
  for (const query of ["bar", "oob", "bar alpha", "目知识库目", "nda项目/file.md alpha"]) {
    const result = ok(h.query({ query, sort }));
    assert.equal(result.relaxed, undefined, query);
    assert.ok(result.messages!.some(m => m.text.includes("foobar")), query);
    assert.equal(result.messages!.length, query === "bar" ? 2 : 1);
  }
  assert.equal(ok(h.query({ query: "oob absent", sort })).relaxed, true);
});
