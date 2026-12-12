import test from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { mockTelegram, type TelegramCall } from "./telegram-helpers.js";
import { until, sleep } from "./helpers.js";
import { t as text, memoryConsolidationPrompt } from "../src/i18n.js";
import { Watch } from "../src/bridge/session/watch.js";
import { MAX_MEMORY_BYTES } from "../src/bridge/memory/memory.js";
import { appendHistory } from "../src/bridge/memory/history.js";

type Harness = ReturnType<typeof mockTelegram>;
const sends = (h: Harness) => h.calls.filter(c => c.method === "sendMessage");
const answers = (h: Harness) => h.calls.filter(c => c.method === "answerCallbackQuery");
const prompts = (h: Harness) => h.sent.filter(c => c.method === "session/prompt");
const keyboard = (call: TelegramCall) => (call.payload.reply_markup as { inline_keyboard: { text: string; callback_data: string }[][] }).inline_keyboard;
const cards = (h: Harness) => sends(h).filter(c => c.payload.reply_markup && keyboard(c).flat().some(b => b.callback_data.startsWith("mem:")));
const warning = (h: Harness, chatKey = "1", tier: 1 | 2 = 1, sessionId = h.manager.snapshot(chatKey).state.activeSessionId!) => {
  h.manager["emit"]({ kind: "context-warning", chatKey, sessionId, tier, usage: { used: tier === 1 ? 8000 : 9500, size: 10000, percent: tier === 1 ? 80 : 95 } });
};
async function card(h: Harness, chatKey = "1", tier: 1 | 2 = 1) {
  const before = cards(h).length;
  warning(h, chatKey, tier); await until(() => cards(h).length > before);
  // sendMessage has returned and the token/message binding has been recorded.
  await sleep(0);
  const call = cards(h).at(-1)!;
  return { call, data: keyboard(call)[0]![0]!.callback_data, id: h.lastId() };
}

for (const locale of ["en", "zh"] as const) test("read-only memory/history UI does not start ACP: " + locale, async t => {
  const h = mockTelegram(t, {}, "normal", { languageCode: locale });
  await h.message("/memory"); assert.equal(sends(h).at(-1)?.payload.text, text(locale, "memoryMissing"));
  await h.message("/history"); assert.equal(sends(h).at(-1)?.payload.text, text(locale, "historyUsage"));
  await h.message("/history /[/"); assert.equal(sends(h).at(-1)?.payload.text, text(locale, "historyInvalidRegex"));
  await h.message("/history does-not-exist"); assert.equal(sends(h).at(-1)?.payload.text, text(locale, "historyEmpty"));
  assert.equal(h.launches(), 0); assert.equal(h.sent.length, 0);
  assert.equal(existsSync(h.stateFile), false);
});

for (const locale of ["en", "zh"] as const) test("Telegram history relaxed matching is bilingual, ordered and local: " + locale, async t => {
  const h = mockTelegram(t, {}, "normal", { languageCode: locale, messageBatchMs: 60000 });
  appendHistory(h.manager.memoryOptions(), { role: "user", chatKey: "1", kind: "message", origin: "interactive", text: "alpha-only result" });
  await h.message("/history alpha absent");
  const last = sends(h).at(-1)!.payload;
  const output = String(last.text);
  assert.equal(last.parse_mode, "HTML");
  assert.ok(output.includes(text(locale, "historyHeader", { query: "alpha absent", count: 1, unit: text(locale, "historyTurnOne") })));
  assert.ok(output.includes(text(locale, "historyRelaxed")));
  assert.ok(output.includes("<b>alpha</b>-only result")); assert.equal(existsSync(h.stateFile), false);
  await h.message("queued input"); const state = readFileSync(h.stateFile);
  for (const query of ["alpha", "alpha result", "/alpha/i", "absent missing"]) {
    await h.message("/history " + query); assert.ok(!String(sends(h).at(-1)!.payload.text).includes(text(locale, "historyRelaxed")));
  }
  assert.equal(h.launches(), 0); assert.equal(h.sent.length, 0); assert.deepEqual(readFileSync(h.stateFile), state);
});

test("memory uses configured default root, renders tables/Markdown, splits safely and never writes", async t => {
  const h = mockTelegram(t, {}, "normal");
  const content = "# Durable facts\n\n| Fact | Value |\n| --- | --- |\n| Editor | Vim |\n\n" + "Long-term preference.\n".repeat(1100);
  const file = resolve(h.cwd, "MEMORY.md"); writeFileSync(file, content);
  writeFileSync(resolve(h.other, "MEMORY.md"), "WRONG_PER_CHAT_MEMORY");
  await h.manager.setCwd("1", h.other);
  await h.message("/memory");
  const output = sends(h);
  assert.match(String(output[0]?.payload.text), /MEMORY\.md · .* \/ 16\.0 KiB/);
  assert.ok(String(output[0]?.payload.text).includes(text("zh", "memoryTruncated")));
  assert.ok(output.length > 3);
  assert.ok(output.slice(1).some(c => c.payload.parse_mode === "HTML"));
  assert.ok(output.every(c => String(c.payload.text).length <= 4096));
  assert.doesNotMatch(JSON.stringify(output), /WRONG_PER_CHAT_MEMORY/);
  assert.equal(readFileSync(file, "utf8"), content); assert.equal(h.launches(), 0);
});

for (const locale of ["en", "zh"] as const) test("memory skipped/empty views and formatting fallback: " + locale, async t => {
  let kind: "skipped" | "ok" = "skipped", body = "";
  const h = mockTelegram(t, { loadLongTermMemory: () => kind === "skipped" ? { kind } :
    { kind, text: body, bytes: 1024, limit: MAX_MEMORY_BYTES, percent: 6.25, truncated: false } }, "normal", {
    languageCode: locale, api: (method, payload) => {
      if (method === "sendMessage" && payload.parse_mode === "HTML") throw { error_code: 400, description: "Bad Request: can't parse entities" };
    },
  });
  await h.message("/memory"); assert.equal(sends(h).at(-1)?.payload.text, text(locale, "memorySkipped"));
  kind = "ok"; await h.message("/memory"); assert.equal(sends(h).at(-1)?.payload.text, text(locale, "memoryEmpty"));
  body = "**Durable preference**"; await h.message("/memory");
  assert.equal(sends(h).at(-1)?.payload.parse_mode, undefined);
  assert.equal(sends(h).at(-1)?.payload.text, body); assert.equal(h.launches(), 0);
});

for (const locale of ["en", "zh"] as const) test("history formats compact HTML cards, escapes markup, highlights matches and merges same-turn Q&A: " + locale, async t => {
  let query = "", options: unknown;
  const h = mockTelegram(t, { searchHistory: (o, q) => {
    options = o; query = q;
    return { kind: "ok", matches: [
      { ts: "2026-06-01T01:02:03.000Z", role: "assistant", chatKey: "1", sessionId: "abcdefgh-rest", kind: "message", file: "2026-06.jsonl", line: 2, offset: 120,
        excerpt: "### Summary\n\n<b>literal</b> **not markdown** " + "x".repeat(170), contextRole: "user", contextExcerpt: "/skills use query literal", contextDirection: "before", contextLine: 1, contextOffset: 0, contextChatKey: "1" },
      { ts: "2026-06-01T01:01:00.000Z", role: "user", chatKey: "1", sessionId: "abcdefgh-rest", kind: "message", file: "2026-06.jsonl", line: 1, offset: 0,
        excerpt: "/skills use query literal", contextRole: "assistant", contextExcerpt: "### Summary\n\n<b>literal</b> **not markdown**", contextDirection: "after", contextLine: 2, contextOffset: 120, contextChatKey: "1" },
      { ts: "2026-06-02T00:00:00.000Z", role: "assistant", chatKey: "1:42", threadId: 42, kind: "async", file: "2026-06.jsonl", line: 5, offset: 500,
        excerpt: "Topic literal match", contextRole: "user", contextExcerpt: "Near question", contextDirection: "before", contextChatKey: "1:42", contextThreadId: 42 },
    ], hasMore: true, budgetReached: true };
  } }, "normal", { languageCode: locale, hasTopicsEnabled: true });
  await h.message("/history /literal/i", 1, "private", 10);
  assert.equal(query, "/literal/i"); assert.deepEqual(options, h.manager.memoryOptions());
  const output = sends(h).at(-1)!.payload;
  assert.equal(output.message_thread_id, 10); assert.equal(output.chat_id, "1"); assert.equal(output.parse_mode, "HTML");
  const body = String(output.text);
  // Same-turn Q&A is deduplicated into 1 card (total 2 turns, not 3 entries), with Q before A.
  assert.ok(body.includes(text(locale, "historyHeader", { query: "/literal/i", count: 2, unit: text(locale, "historyTurnMany") })));
  assert.equal(body.match(/\/skills use query/g)?.length, 1);
  assert.ok(body.indexOf(text(locale, "historyAsk") + "/skills use query") < body.indexOf(text(locale, "historyAnswer") + "Summary"));
  // Raw HTML is escaped while matched text is highlighted and long answers become expandable blockquotes.
  assert.ok(body.includes("&lt;b&gt;<b>literal</b>&lt;/b&gt; **not markdown**"));
  assert.ok(body.includes("<blockquote expandable>"));
  assert.ok(!body.includes("### Summary"));
  // Machine noise (raw UTC ISO, [message], hex session ID) is hidden; non-default kind and source stay clear.
  for (const value of [text(locale, "mainChat"), text(locale, "topicThread", { id: 42 }), text(locale, "historyKindAsync"),
    "Near question", text(locale, "historyMore"), text(locale, "historyBudget")]) assert.ok(body.includes(value), value);
  assert.doesNotMatch(body, /2026-06-01T01:02:03\.000Z|\[message\]|abcdefgh/);
  assert.equal(h.launches(), 0);
});

test("history merges same-turn Q&A across interleaved lines and >10m turns when neighbor offset matches", async t => {
  const h = mockTelegram(t, { searchHistory: () => ({
    kind: "ok", matches: [
      { ts: "2026-12-12T09:45:39.000Z", role: "assistant", chatKey: "1", sessionId: "9fbc2ed6", kind: "message", file: "2026-12.jsonl", line: 624, offset: 9000,
        excerpt: "…middle match needle tail", contextRole: "user", contextExcerpt: "Long prefix intro…", contextDirection: "before", contextLine: 621, contextOffset: 8200 },
      { ts: "2026-12-12T09:06:44.000Z", role: "user", chatKey: "1", sessionId: "9fbc2ed6", kind: "message", file: "2026-12.jsonl", line: 621, offset: 8200,
        excerpt: "…shared overlap segment here with needle keyword at the end", contextRole: "assistant", contextExcerpt: "Assistant intro reply…", contextDirection: "after", contextLine: 624, contextOffset: 9000 },
    ], hasMore: false, budgetReached: false,
  }) }, "normal", { languageCode: "zh" });
  await h.message("/history needle");
  const body = String(sends(h).at(-1)!.payload.text);
  assert.ok(body.includes("历史搜索：needle（共 1 轮）"));
  assert.ok(body.includes("问：…shared overlap segment here with <b>needle</b> keyword at the end"));
  assert.ok(body.includes("答：…middle match <b>needle</b> tail"));
});

test("history never merges reversed adjacent turns, different topics, or disguises reverse neighbors as same-turn Q&A", async t => {
  const h = mockTelegram(t, { searchHistory: () => ({
    kind: "ok", matches: [
      // Turn 2 user (line 102) and Turn 1 assistant (line 101) are adjacent but reversed: MUST NOT merge!
      { ts: "2026-06-01T10:02:00.000Z", role: "user", chatKey: "1", sessionId: "s1", kind: "message", file: "2026-06.jsonl", line: 102, offset: 200,
        excerpt: "database index needed?", contextRole: "assistant", contextExcerpt: "database backup finished", contextDirection: "before", contextLine: 101, contextOffset: 100 },
      { ts: "2026-06-01T10:01:00.000Z", role: "assistant", chatKey: "1", sessionId: "s1", kind: "message", file: "2026-06.jsonl", line: 101, offset: 100,
        excerpt: "database backup finished", contextRole: "user", contextExcerpt: "database index needed?", contextDirection: "after", contextLine: 102, contextOffset: 200 },
      // Same sessionId but different chatKey/topic: MUST NOT merge!
      { ts: "2026-06-01T10:05:00.000Z", role: "assistant", chatKey: "1:9", threadId: 9, sessionId: "s2", kind: "message", file: "2026-06.jsonl", line: 106, offset: 600,
        excerpt: "database topic answer" },
      { ts: "2026-06-01T10:04:00.000Z", role: "user", chatKey: "1:8", threadId: 8, sessionId: "s2", kind: "message", file: "2026-06.jsonl", line: 105, offset: 500,
        excerpt: "database topic question" },
    ], hasMore: false, budgetReached: false,
  }) }, "normal", { languageCode: "zh", hasTopicsEnabled: true });
  await h.message("/history database");
  const body = String(sends(h).at(-1)!.payload.text);
  assert.ok(body.includes("历史搜索：database（共 4 轮）"));
  assert.ok(body.includes("上文答：database backup finished"));
  assert.ok(body.includes("下文问：database index needed?"));
  assert.ok(!body.includes("答：database backup finished\n\n<b>2."));
});

test("real archive search never attaches cross-topic context to single or dual hits sharing a sessionId", async t => {
  const h = mockTelegram(t, {}, "normal", { languageCode: "zh", hasTopicsEnabled: true });
  const opts = h.manager.memoryOptions();
  appendHistory(opts, { role: "user", chatKey: "1:8", threadId: 8, sessionId: "shared-sess", kind: "message", origin: "interactive", text: "database index tuning?" });
  appendHistory(opts, { role: "assistant", chatKey: "1:9", threadId: 9, sessionId: "shared-sess", kind: "message", origin: "interactive", text: "database backup complete" });

  // Single hit in topic #8 must NOT attach topic #9's reply as its answer.
  await h.message("/history tuning");
  const singleBody = String(sends(h).at(-1)!.payload.text);
  assert.ok(singleBody.includes("话题 #8"));
  assert.ok(singleBody.includes("database index <b>tuning</b>?"));
  assert.ok(!singleBody.includes("backup complete"));

  // Dual hits across topic #8 and #9 must NOT merge or attach each other's cross-topic context.
  await h.message("/history database");
  const dualBody = String(sends(h).at(-1)!.payload.text);
  assert.ok(dualBody.includes("历史搜索：database（共 2 轮）"));
  assert.equal(dualBody.match(/backup complete/g)?.length, 1);
  assert.equal(dualBody.match(/index tuning/g)?.length, 1);
});

test("history zero-width regex on emoji terminates cleanly and dotted-I case folding preserves valid UTF-16 highlights", async t => {
  const h = mockTelegram(t, { searchHistory: (_o, q) => ({
    kind: "ok", matches: [
      { ts: "2026-06-01T01:02:03.000Z", role: "assistant", chatKey: "1", kind: "message",
        excerpt: q.startsWith("/") ? "😀🎉 rocket 🚀 test" : "İABC and İ😀 and İA" },
    ], hasMore: false, budgetReached: false,
  }) }, "normal", { languageCode: "en" });
  const start = Date.now();
  await h.message("/history /a*/i");
  assert.ok(Date.now() - start < 2000);
  const regexBody = String(sends(h).at(-1)!.payload.text);
  assert.ok(regexBody.includes("😀🎉 rocket 🚀 test"));
  assert.equal(regexBody.isWellFormed(), true);

  await h.message("/history abc 😀");
  const foldBody = String(sends(h).at(-1)!.payload.text);
  assert.ok(foldBody.includes("İ<b>ABC</b> and İ<b>😀</b> and İA"));
  assert.equal(foldBody.isWellFormed(), true);
});

test("history redacts sensitive queries, clamps huge headers, keeps budget notice on zero hits, and chunks entities safely", async t => {
  let mode: "secret" | "empty-budget" | "huge" = "secret";
  const h = mockTelegram(t, { searchHistory: () => {
    if (mode === "empty-budget") return { kind: "ok", matches: [], hasMore: false, budgetReached: true };
    if (mode === "huge") {
      return {
        kind: "ok",
        matches: Array.from({ length: 8 }, (_, i) => ({
          ts: `2026-06-0${i + 1}T01:02:03.000Z`, role: "assistant" as const, chatKey: "1", kind: "message" as const,
          file: "2026-06.jsonl", line: i + 1, offset: i * 500,
          excerpt: Array.from({ length: 18 }, () => "x&<>").join(" "),
        })),
        hasMore: false, budgetReached: false,
      };
    }
    return { kind: "ok", matches: [
      { ts: "2026-06-01T01:02:03.000Z", role: "user", chatKey: "1", kind: "message", excerpt: "normal hit" },
    ], hasMore: false, budgetReached: false, relaxed: true };
  } }, "normal", { languageCode: "zh" });

  // Sensitive query must be redacted before header echo.
  await h.message("/history normal Bearer superSecretToken123456 password=MySecretPass99");
  const secretBody = String(sends(h).at(-1)!.payload.text);
  assert.doesNotMatch(secretBody, /superSecretToken123456|MySecretPass99/);
  assert.ok(secretBody.includes("[credential hidden]"));

  // Zero matches with budgetReached preserves the budget warning.
  mode = "empty-budget";
  await h.message("/history missing");
  const budgetBody = String(sends(h).at(-1)!.payload.text);
  assert.ok(budgetBody.includes(text("zh", "historyEmpty")));
  assert.ok(budgetBody.includes(text("zh", "historyBudget")));

  // Near-4096 query + 8 heavy cards stay under Telegram character and entity limits.
  mode = "huge";
  const beforeCount = sends(h).length;
  await h.message("/history " + "x ".repeat(1800));
  const sentChunks = sends(h).slice(beforeCount);
  assert.ok(sentChunks.length >= 2);
  for (const call of sentChunks) {
    const html = String(call.payload.text);
    assert.ok(html.length <= 4096);
    const openTags = (html.match(/<(?:b|i|blockquote(?:\s+expandable)?)>/g) ?? []).length;
    assert.ok(openTags <= 80, `too many entities: ${openTags}`);
  }
});

test("history falls back to plain text if Telegram rejects HTML entities", async t => {
  const h = mockTelegram(t, { searchHistory: () => ({
    kind: "ok", matches: [
      { ts: "2026-06-01T01:02:03.000Z", role: "user", chatKey: "1", kind: "scheduled", excerpt: "daily check" },
    ], hasMore: false, budgetReached: false,
  }) }, "normal", {
    languageCode: "zh",
    api: (method, payload) => {
      if (method === "sendMessage" && payload.parse_mode === "HTML") throw { error_code: 400, description: "Bad Request: can't parse entities" };
    },
  });
  await h.message("/history daily");
  const last = sends(h).at(-1)!.payload;
  assert.equal(last.parse_mode, undefined);
  assert.ok(String(last.text).includes("历史搜索：daily（共 1 轮）"));
  assert.ok(String(last.text).includes("定时"));
  assert.ok(String(last.text).includes("问：daily check"));
});

test("memory/history queries and invalid callbacks preserve guarded recovery and silence deadline", async t => {
  t.mock.method(Watch.prototype, "start", () => {});
  const h = mockTelegram(t, {}, "normal", { stallRecoveryEnabled: true, stallTimeoutMs: 1000, stallBackoffBaseMs: 0 });
  const watch = h.manager["watch"]; let now = Date.now(); watch["now"] = () => now;
  await h.message("silent-hold");
  const turn = h.manager.snapshot("1").turn!, entry = watch["entries"].get(turn.sessionId)!, activity = entry.activity;
  now += 900;
  for (const command of ["/memory", "/history", "/history keyword", "/history /[/"]) {
    await h.message(command);
    assert.equal(entry.activity, activity); assert.equal(entry.recoverySuspended, false);
    assert.equal(h.manager.snapshot("1").turn, turn);
  }
  await h.callback("mem:deadbeef", 123);
  assert.equal(entry.recoverySuspended, false); assert.equal(entry.activity, activity);
  now += 100; watch.tick(); assert.equal(turn.canceling, true);
  await until(() => h.events.filter(e => e.kind === "turn-end").length === 2);
});

test("read-only commands do not flush a queued user message", async t => {
  const h = mockTelegram(t, {}, "normal", { messageBatchMs: 60_000 });
  await h.message("pending input"); await h.message("/memory"); await h.message("/history keyword");
  assert.equal(h.launches(), 0); assert.equal(prompts(h).length, 0);
});

for (const locale of ["en", "zh"] as const) for (const tier of [1, 2] as const)
  test(`warning tier ${tier} (${locale}) has one scoped button and starts exactly one localized consolidation`, async t => {
    const h = mockTelegram(t, {}, "normal", { languageCode: locale, hasTopicsEnabled: true });
    await h.message("/new", 1, "private", 10);
    const { call, data, id } = await card(h, "1:10", tier);
    assert.match(data, /^mem:[a-f0-9]{8}$/); assert.equal(keyboard(call).flat().length, 1);
    assert.equal(keyboard(call)[0]![0]!.text, locale === "zh" ? "整理本次记忆" : "Save to MEMORY.md");
    assert.equal(call.payload.chat_id, "1"); assert.equal(call.payload.message_thread_id, 10);
    assert.equal(call.payload.text, text(locale, tier === 1 ? "contextWarning1" : "contextWarning2", {
      used: tier === 1 ? "8.0k" : "9.5k", size: "10.0k", percent: tier === 1 ? "80.0" : "95.0",
    }));
    const expected = memoryConsolidationPrompt(locale, resolve(h.cwd, "MEMORY.md"));
    await Promise.all([h.callback(data, id, 1, "first", 10), h.callback(data, id, 1, "duplicate", 10)]);
    assert.equal(prompts(h).length, 1);
    assert.ok(JSON.stringify(prompts(h)[0]).includes(JSON.stringify(expected).slice(1, -1)));
    const edits = h.calls.filter(c => c.method === "editMessageText" && c.payload.message_id === id);
    assert.ok(edits.some(c => String(c.payload.text).includes(text(locale, "memoryTriggered")) && keyboard(c).length === 0));
    assert.ok(answers(h).some(c => c.payload.text === text(locale, "memoryExpired")));
    assert.ok(answers(h).some(c => c.payload.text === text(locale, "memoryPreparing")));
    await until(() => !h.manager.snapshot("1:10").turn);
  });

test("direct manager deletion clears memory actions as well as topic-command deletion", async t => {
  const h = mockTelegram(t); await h.message("/new"); const { data, id } = await card(h);
  await h.manager.deleteChat("1"); h.calls.length = 0;
  await h.callback(data, id);
  assert.equal(answers(h).at(-1)?.payload.text, text("zh", "memoryExpired"));
  assert.equal(h.calls.some(c => c.method === "editMessageText"), false);
  assert.equal(prompts(h).length, 0);
});
test("warning action rejects cross-topic/chat/message replay without consuming its valid token", async t => {
  const h = mockTelegram(t, {}, "normal", { hasTopicsEnabled: true, allowedIds: [1, 2] });
  await h.message("/new", 1, "private", 10);
  const { data, id } = await card(h, "1:10");
  for (const [user, thread, messageId] of [[1, 20, id], [2, 10, id], [1, 10, id + 99]] as const) {
    await h.callback(data, messageId, user, undefined, thread);
    assert.equal(answers(h).at(-1)?.payload.text, text("zh", "memoryExpired"));
  }
  assert.equal(prompts(h).length, 0);
  assert.equal(h.calls.filter(c => c.method === "editMessageText" && c.payload.message_id === id).length, 0);
  await h.callback(data, id, 1, undefined, 10); assert.equal(prompts(h).length, 1);
});

for (const reason of ["ttl", "session"] as const) test("expired warning clears old button: " + reason, async t => {
  const h = mockTelegram(t, {}, "normal"); await h.message("/new");
  const { data, id } = await card(h);
  const now = Date.now() + 30 * 60 * 1000 + 1;
  const clock = reason === "ttl" ? t.mock.method(Date, "now", () => now) : undefined;
  if (reason === "session") await h.message("/new");
  await h.callback(data, id); clock?.mock.restore();
  assert.equal(answers(h).at(-1)?.payload.text, text("zh", "memoryExpired")); assert.equal(prompts(h).length, 0);
  assert.ok(h.calls.some(c => c.method === "editMessageText" && c.payload.message_id === id && keyboard(c).length === 0));
});

test("busy action waits without consuming token or invalidating recovery", async t => {
  t.mock.method(Watch.prototype, "start", () => {});
  const h = mockTelegram(t, {}, "normal", { stallRecoveryEnabled: true, stallTimeoutMs: 1000 });
  await h.message("/new"); const { data, id } = await card(h);
  await h.message("silent-hold"); const turn = h.manager.snapshot("1").turn!;
  const entry = h.manager["watch"]["entries"].get(turn.sessionId)!, activity = entry.activity;
  await h.callback(data, id);
  assert.equal(answers(h).at(-1)?.payload.text, text("zh", "memoryBusy"));
  assert.equal(entry.recoverySuspended, false); assert.equal(entry.activity, activity); assert.equal(prompts(h).length, 1);
  await h.message("/cancel"); await until(() => !h.manager.snapshot("1").turn);
  await h.callback(data, id); assert.equal(prompts(h).length, 2);
});

for (const race of ["session", "busy", "delete"] as const) test("button revalidates atomically after asynchronous Telegram edit: " + race, async t => {
  let release!: () => void, blocked = false, target = -1;
  const gate = new Promise<void>(resolve => { release = resolve; }); t.after(() => release());
  const h = mockTelegram(t, {}, "normal", { hasTopicsEnabled: true, api: async (method, payload) => {
    if (method === "editMessageText" && payload.message_id === target) { blocked = true; await gate; }
  } });
  await h.message("/new", 1, "private", 10); const { data, id } = await card(h, "1:10"); target = id;
  const clicking = h.callback(data, id, 1, undefined, 10); await until(() => blocked);
  await h.message(race === "session" ? "/new" : race === "busy" ? "silent-hold" : "/topic delete", 1, "private", 10);
  release(); await clicking;
  assert.equal(prompts(h).length, race === "busy" ? 1 : 0);
  if (race === "delete") assert.equal(h.store.get("1:10"), undefined);
  else assert.equal(sends(h).at(-1)?.payload.text, text("zh", race === "busy" ? "memoryRetry" : "memoryExpired"));
});

test("warning waits for every final chunk before entering the ordered output queue", async t => {
  let release!: () => void, blocked = false;
  const gate = new Promise<void>(resolve => { release = resolve; }); t.after(() => release());
  const h = mockTelegram(t, {}, "normal", { api: async (method, payload) => {
    if (method === "sendMessage" && String(payload.text).includes("FINAL_FIRST")) { blocked = true; await gate; }
  } });
  await h.message("silent-hold");
  const turn = h.manager.snapshot("1").turn!;
  h.manager["emit"]({ kind: "turn-end", chatKey: "1", outcome: "completed", turn: {
    ...turn, completedSegments: [], currentSegmentText: "FINAL_FIRST\n" + "x".repeat(9000) + "\nFINAL_LAST",
  } });
  warning(h); await until(() => blocked); assert.equal(cards(h).length, 0);
  release(); await until(() => cards(h).length === 1);
  const output = sends(h);
  assert.ok(output.findIndex(c => String(c.payload.text).includes("FINAL_LAST")) < output.indexOf(cards(h)[0]!));
});

test("topic deletion clears cards, blocks late clicks and queued warnings without resurrecting state", async t => {
  let release!: () => void, blocked = false;
  const gate = new Promise<void>(resolve => { release = resolve; }); t.after(() => release());
  const h = mockTelegram(t, {}, "normal", { hasTopicsEnabled: true, api: async (method, payload) => {
    if (method === "sendMessage" && payload.text === "BLOCK_QUEUE") { blocked = true; await gate; }
  } });
  await h.message("/new", 1, "private", 10);
  const { data, id } = await card(h, "1:10"), sessionId = h.manager.snapshot("1:10").state.activeSessionId!;
  h.manager["emit"]({ kind: "async-output", chatKey: "1:10", text: "BLOCK_QUEUE" }); await until(() => blocked);
  warning(h, "1:10", 2); h.calls.length = 0;
  await h.message("/topic delete", 1, "private", 10); release();
  await h.callback(data, id, 1, undefined, 10); warning(h, "1:10", 1, sessionId);
  await h.ui.dispose();
  assert.deepEqual(h.calls.map(c => c.method), ["deleteForumTopic"]);
  assert.equal(h.store.get("1:10"), undefined); assert.equal(h.manager["runtimes"].has("1:10"), false);
});

test("stale warning events and session switches during card send never leave an actionable button", async t => {
  let release!: () => void, blocked = false;
  const gate = new Promise<void>(resolve => { release = resolve; }); t.after(() => release());
  const h = mockTelegram(t, {}, "normal", { api: async (method, payload) => {
    if (method === "sendMessage" && payload.reply_markup) { blocked = true; await gate; }
  } });
  await h.message("/new"); const oldSession = h.manager.snapshot("1").state.activeSessionId!;
  warning(h); await until(() => blocked);
  const data = keyboard(cards(h)[0]!)[0]![0]!.callback_data;
  await h.message("/new"); release();
  await until(() => h.calls.some(c => c.method === "editMessageText" && keyboard(c).length === 0));
  warning(h, "1", 2, oldSession); await sleep(0); assert.equal(cards(h).length, 1);
  await h.callback(data, h.lastId()); assert.equal(prompts(h).length, 0);
  assert.equal(answers(h).at(-1)?.payload.text, text("zh", "memoryExpired"));
});

test("failed card edits/answers cannot resurrect a consumed token or duplicate its prompt", async t => {
  const h = mockTelegram(t, {}, "normal", { api: (method) => {
    if (method === "editMessageText" || method === "answerCallbackQuery") throw { error_code: 400, description: "offline failure" };
  } });
  await h.message("/new"); const { data, id } = await card(h);
  await h.callback(data, id); await h.callback(data, id);
  assert.equal(prompts(h).length, 1);
});

test("deletion while warning send is in flight cannot install a usable card", async t => {
  let release!: () => void, blocked = false;
  const gate = new Promise<void>(resolve => { release = resolve; }); t.after(() => release());
  const h = mockTelegram(t, {}, "normal", { hasTopicsEnabled: true, api: async (method, payload) => {
    if (method === "sendMessage" && payload.reply_markup) { blocked = true; await gate; }
  } });
  await h.message("/new", 1, "private", 10); warning(h, "1:10"); await until(() => blocked);
  const data = keyboard(cards(h)[0]!)[0]![0]!.callback_data;
  await h.message("/topic delete", 1, "private", 10); release(); await h.ui.dispose();
  await h.callback(data, h.lastId(), 1, undefined, 10);
  assert.equal(prompts(h).length, 0); assert.equal(h.store.get("1:10"), undefined);
});
