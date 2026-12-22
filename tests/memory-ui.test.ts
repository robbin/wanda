import test from "node:test";
import { registerHooks } from "node:module";
import assert from "node:assert/strict";
import { writeFileSync, readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import type { TelegramCall } from "./telegram-helpers.js";
import { sleep, until } from "./fixture-helpers.js";
import { memoryConsolidationPrompt } from "../src/bridge/session/prompts.js";
import { t as text } from "../src/i18n.js";
import { Watch } from "../src/bridge/session/watch.js";
import { MAX_MEMORY_BYTES } from "../src/bridge/memory/memory.js";
import { appendHistory } from "../src/bridge/memory/history.js";

// Real searches cap excerpts at 300 characters. Allow explicit renderer fixtures
// for longer bodies and budget exhaustion, delegating every normal query unchanged.
async function loadHistoryUi() {
  const history = new URL("../src/bridge/memory/history.ts", import.meta.url).href;
  const source = `export * from "${history}";
    import { queryHistory as search } from "${history}";
    export const queryHistory = (options, query) => options.fixtureResult ?? search(options, query);`;
  const hooks = registerHooks({ resolve(specifier, context, next) {
    if (context.parentURL?.endsWith("/history-ui.ts") && specifier.endsWith("/history.js"))
      return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(source) };
    return next(specifier, context);
  } });
  try { return await import("../src/telegram/history-ui.js"); }
  finally { hooks.deregister(); }
}
const { historyCards } = await loadHistoryUi();
const { mockTelegram, sends } = await import("./telegram-helpers.js");
type Harness = ReturnType<typeof mockTelegram>;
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
  await h.message("queued input"); assert.equal(existsSync(h.stateFile), false);
  for (const query of ["alpha", "alpha result", "/alpha/i", "absent missing"]) {
    await h.message("/history " + query); assert.ok(!String(sends(h).at(-1)!.payload.text).includes(text(locale, "historyRelaxed")));
  }
  assert.equal(h.launches(), 0); assert.equal(h.sent.length, 0); assert.equal(existsSync(h.stateFile), false);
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

for (const locale of ["en", "zh"] as const) test("real history cards escape markup, fold Q&A and highlight: " + locale, async t => {
  const h = mockTelegram(t, {}, "normal", { languageCode: locale });
  for (const role of ["user", "assistant"] as const) appendHistory(h.manager.memoryOptions(), {
    role, chatKey: "1", sessionId: "same", kind: "message", origin: "interactive",
    text: role === "user" ? "literal <unsafe>?" : "literal answer " + "a".repeat(200) });
  await h.message("/history /literal/i");
  const body = String(sends(h).at(-1)!.payload.text);
  assert.ok(body.includes(text(locale, "historyHeader", { query: "/literal/i", count: 1, unit: text(locale, "historyTurnOne") })));
  assert.match(body, /<b>literal<\/b> &lt;unsafe&gt;/);
  assert.match(body, /<blockquote expandable>/);
  assert.equal(body.match(/literal answer|<b>literal<\/b> answer/g)?.length, 1);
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

test("history chunks highlights and redacts the display query", async t => {
  const h = mockTelegram(t);
  for (let i = 0; i < 8; i++) appendHistory(h.manager.memoryOptions(), { role: "user", chatKey: "1", kind: "message",
    origin: "interactive", text: "normal " + "<&😀".repeat(100) });
  await h.message("/history normal password=MySecretPass99");
  assert.ok(sends(h).length > 1);
  for (const { payload } of sends(h)) {
    assert.ok(String(payload.text).length < 4096);
    assert.doesNotMatch(String(payload.text), /MySecretPass99/);
  }
});

test("history falls back to plain text if Telegram rejects HTML entities", async t => {
  const h = mockTelegram(t, {}, "normal", {
    languageCode: "zh",
    api: (method, payload) => {
      if (method === "sendMessage" && payload.parse_mode === "HTML") throw { error_code: 400, description: "Bad Request: can't parse entities" };
    },
  });
  appendHistory(h.manager.memoryOptions(), { role: "user", chatKey: "1", kind: "scheduled", origin: "scheduled", text: "daily check" });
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
  await h.startHeldTurn();
  const turn = h.manager.snapshot("1").turn!, entry = watch["entries"].get(turn.sessionId)!, activity = entry.activity;
  now += 900;
  for (const command of ["/memory", "/history", "/history keyword", "/history /[/"]) {
    await h.message(command);
    assert.equal(entry.activity, activity); assert.equal(h.client.sessions.turns.values().next().value!.recovery!["stopped"], false);
    assert.equal(h.manager.snapshot("1").turn, turn);
  }
  await h.callback("mem:deadbeef", 123);
  assert.equal(h.client.sessions.turns.values().next().value!.recovery!["stopped"], false); assert.equal(entry.activity, activity);
  h.client.sessions.turns.get(turn.sessionId)!.recovery!.tick(Date.now() + 1100); assert.ok(h.sent.some(f => f.method === "session/cancel"));
  await until(() => h.events.filter(e => e.kind === "turn-end").length === 1);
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
    const expected = memoryConsolidationPrompt(locale, resolve(h.cwd, "MEMORY.md")).replace("/compact", "／compact");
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
  await h.startHeldTurn(); const turn = h.manager.snapshot("1").turn!;
  const entry = h.manager["watch"]["entries"].get(turn.sessionId)!, activity = entry.activity;
  await h.callback(data, id);
  assert.equal(answers(h).at(-1)?.payload.text, text("zh", "memoryBusy"));
  assert.equal(h.client.sessions.turns.values().next().value!.recovery!["stopped"], false); assert.equal(entry.activity, activity); assert.equal(prompts(h).length, 1);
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
  await h.startHeldTurn();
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

const en: Parameters<typeof historyCards>[2] = (key, values) => text("en", key, values);

for (const [raw, key] of [["", "historyUsage"], ["2025-01", "historyUsage"], ["2025-00 x", "historyUsage"],
  ["2025-13 x", "historyUsage"], ["/[/", "historyInvalidRegex"], ["x".repeat(513), "historyUsage"],
  ["2025-02 needle", "historyEmpty"]] as const) test("historyCards validation: " + raw.slice(0, 20), t => {
  const options = mockTelegram(t).manager.memoryOptions();
  assert.deepEqual(historyCards(options, raw, en), [{ plain: en(key) }]);
});

for (const [kind, label, chatKey, threadId] of [
  ["async", "historyKindAsync", "1", undefined], ["partial", "historyKindPartial", "1:7", undefined],
  ["scheduled", "historyKindScheduled", "1", 9],
] as const) test("historyCards scopes month and labels " + kind, t => {
  const options = mockTelegram(t).manager.memoryOptions();
  for (const month of ["01", "02"]) appendHistory({ ...options, now: new Date("2025-" + month + "-15T12:00Z") },
    { kind, role: "assistant", origin: kind === "scheduled" ? "scheduled" : "interactive", chatKey, threadId, text: "needle-" + month });
  const [card] = historyCards(options, " 2025-01  needle ", en);
  assert.ok(card!.plain.includes(en(label))); assert.ok(card!.plain.includes(chatKey === "1" && !threadId
    ? en("mainChat") : en("topicThread", { id: threadId ?? 7 })));
  assert.match(card!.plain, /needle-01/); assert.doesNotMatch(card!.plain, /needle-02/);
});

test("historyCards highlights CJK fallback words, escapes literal punctuation and folds the neighboring turn", t => {
  const options = mockTelegram(t).manager.memoryOptions();
  for (const role of ["user", "assistant"] as const) appendHistory(options, {
    role, chatKey: "1", sessionId: "s1", kind: "message", origin: "interactive",
    text: role === "user" ? "微信 <I.Link> ixlink" : "微信 已过期 & " + "过期".repeat(12),
  });
  const [card] = historyCards(options, "微信i.link过期", en);
  assert.ok(card!.plain.includes(en("historyRelaxed")));
  assert.ok(card!.html!.includes("<b>微信</b> &lt;<b>I.Link</b>&gt; ixlink"));
  assert.ok(card!.html!.includes("<b>微信</b> 已<b>过期</b> &amp;"));
  assert.equal(card!.html!.match(/<b>过期<\/b>/g)?.length, 11);
  assert.equal(card!.html!.match(/<blockquote>/g)?.length, 2);
  const strict = historyCards(options, "微信", en)[0]!;
  assert.ok(!strict.plain.includes(en("historyRelaxed")));
  assert.ok(strict.html!.includes("<b>微信</b> 已过期"));
});

test("historyCards caps nonempty highlights at 12 and escapes the unmatched suffix", t => {
  const options = mockTelegram(t).manager.memoryOptions();
  appendHistory(options, { role: "user", chatKey: "1", kind: "message", origin: "interactive", text: "X".repeat(13) + "<&>" });
  const html = historyCards(options, "/x?/i", en)[0]!.html!;
  assert.equal(html.match(/<b>X<\/b>/g)?.length, 12);
  assert.ok(html.includes("X&lt;&amp;&gt;")); assert.ok(!html.includes("<b></b>"));
  assert.doesNotMatch(historyCards(options, "/^/", en)[0]!.html!, /<b>/);
});

test("historyCards paginates real results after five blocks and signals more matches", t => {
  const options = mockTelegram(t).manager.memoryOptions();
  for (let i = 0; i < 9; i++) appendHistory(options, { role: "user", chatKey: "1", kind: "message", origin: "interactive", text: "needle " + i });
  const pages = historyCards(options, "needle", en);
  assert.equal(pages[0]!.plain.split("\n\n").length, 5);
  assert.equal(pages.map(c => c.html).join("").match(/<blockquote>/g)?.length, 8);
  assert.ok(pages.at(-1)!.plain.endsWith(en("historyMore")));
});

function render(body: string, budgetReached = false, translate = en) {
  const messages = body ? [{ role: "user", chatKey: "1", anchor: "one", ts: "2025-01-01T12:00Z", text: body }] : [];
  const options = { defaultCwd: "", stateFile: "", allowedRoots: [], fixtureResult: { kind: "ok", messages, budgetReached } };
  return historyCards(options, "needle", translate);
}

for (const n of [160, 161, 556, 557, 560, 561]) test("historyCards quote and split limits: " + n, () => {
  const body = "a".repeat(n);
  const html = render(body).map(c => c.html).join("");
  assert.equal(html.includes("<blockquote expandable>"), n > 160);
  // splitText reserves four characters for closing a Markdown fence.
  assert.equal(html.match(/<blockquote/g)?.length, n <= 556 ? 1 : 2);
  assert.equal(html.match(/a{2,}/)?.[0].length, Math.min(n, 556));
});

test("historyCards honors the 3900 HTML admission threshold and both budget notices", () => {
  for (const body of ["", "one"]) assert.ok(render(body, true).at(-1)!.plain.endsWith(en("historyBudget")));
  const base = render("one")[0]!.html!.length - 2; // separator is appended after the admission check
  for (const size of [3899, 3900, 3901]) {
    const pages = render("one", false, (key, params) => en(key, params) + (key === "historyHeader" ? "x".repeat(size - base) : ""));
    assert.equal(pages.length, size > 3900 ? 2 : 1);
    assert.ok(pages.at(-1)!.plain.endsWith("one"));
  }
});
