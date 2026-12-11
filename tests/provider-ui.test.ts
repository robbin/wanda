import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import type { Update } from "grammy/types";
import { createTelegramBot } from "../src/telegram/bot.js";
import { ProviderActions, PROVIDER_ACTION_TTL, MAX_PROVIDER_ACTIONS, parseProviderArgument } from "../src/telegram/provider-actions.js";
import type { FrontendProvider } from "../src/bridge/state-store.js";
import type { BridgeEvent } from "../src/bridge/session/manager.js";
import type { UsageResult } from "../src/backend/agy/usage.js";
import { commands, t as text, UiError, UiErrorCode, type Locale } from "../src/i18n.js";
import { setup, until, sleep } from "./helpers.js";
import { TurnTracker } from "../src/bridge/session/turn-tracker.js";
import { registerSecret } from "../src/logger.js";
import { redactTelegramText } from "../src/telegram/provider-actions.js";
import { TEST_TOKEN, type TelegramCall } from "./telegram-helpers.js";

function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; }
const quota = (remaining = 0): UsageResult => ({ kind: "success", groups: [{ id: "gemini", name: "Gemini", buckets: [
  { id: "gemini-weekly", window: "weekly", remaining, disabled: false, reset: "2026-07-01T00:00:00.000Z" },
  { id: "gemini-5h", window: "5h", remaining: 0, disabled: false, reset: "2026-06-01T01:00:00.000Z" },
] }] });
function harness(t: TestContext, options: { configured?: boolean; locale?: Locale; query?: () => Promise<UsageResult>;
  intercept?: (method: string, payload: Record<string, unknown>) => Promise<void> } = {}) {
  const h = setup(t), locale = options.locale ?? "en";
  let provider: FrontendProvider = "subscription", revision = 1, retryable = true, busy = false, queries = 0;
  let event!: (event: BridgeEvent) => void;
  t.mock.method(h.manager, "onEvent", (listener: typeof event) => { event = listener; return () => {}; });
  t.mock.method(h.manager, "activeProvider", () => provider);
  t.mock.method(h.manager, "isRateLimitCurrent", (_key: string, r: number) => r === revision && provider === "subscription");
  t.mock.method(h.manager, "canRetryLastFailed", () => retryable);
  const switches: FrontendProvider[] = [], retries: string[] = [];
  const change = (p: FrontendProvider) => { provider = p; event({ kind: "provider-switched", provider }); };
  t.mock.method(h.manager, "switchProvider", async (p: FrontendProvider) => {
    switches.push(p);
    if (p === "gemini_api" && options.configured === false) throw new UiError(UiErrorCode.ProviderUnavailable);
    if (busy) throw new UiError(UiErrorCode.TaskRunning);
    if (provider === p) return false;
    change(p); return true;
  });
  t.mock.method(h.manager, "retryLastFailed", async (chatKey: string) => { retries.push(chatKey); change("gemini_api"); });
  const ui = createTelegramBot({ token: TEST_TOKEN, allowedIds: new Set([1, 2]), locale,
    agyBinary: "offline-never-spawn", geminiFallbackApiKey: options.configured === false ? undefined : "offline-placeholder",
    geminiFallbackModel: "gemini-test-model", geminiFallbackEffort: "medium" }, h.manager,
    () => ({ version: "fixture", pid: provider === "gemini_api" ? 222 : 111, connected: true }), {
      queryUsage: async () => { queries++; return options.query ? options.query() : quota(); },
      fetch: async () => { throw new Error("external fetch forbidden"); },
    });
  ui.bot.botInfo = { id: 42, is_bot: true, first_name: "fixture", username: "fixture_bot", can_join_groups: false,
    can_read_all_group_messages: false, supports_inline_queries: false, can_connect_to_business: false, has_main_web_app: false,
    has_topics_enabled: true, allows_users_to_create_topics: false, supports_guest_queries: false,
    needs_inline_query_location: false, has_topic_sidebar: false, can_manage_bots: false, supports_join_request_queries: false };
  let nextId = 100, updateId = 0;
  const calls: TelegramCall[] = [];
  ui.bot.api.config.use(async (_prev, method, payload) => {
    const data = payload as unknown as Record<string, unknown>;
    calls.push({ method, payload: structuredClone(data) });
    await options.intercept?.(method, data);
    const result = method === "sendMessage" ? { message_id: nextId++, date: 0, chat: { id: data.chat_id, type: "private" }, text: data.text } : true;
    return { ok: true, result } as Awaited<ReturnType<typeof _prev>>;
  });
  t.after(() => ui.dispose());
  const chat = (user: number, thread?: number) => ({ chat: { id: user, type: "private" }, ...(thread === undefined ? {} : { message_thread_id: thread, is_topic_message: true }) });
  const from = (user: number) => ({ id: user, is_bot: false, first_name: "test", language_code: locale });
  const message = (body: string, user = 1, thread?: number) => ui.bot.handleUpdate({ update_id: ++updateId,
    message: { message_id: updateId, date: 0, ...chat(user, thread), from: from(user), text: body,
      entities: body.startsWith("/") ? [{ type: "bot_command", offset: 0, length: body.split(/\s/)[0]!.length }] : [] } } as Update);
  const callback = (data: string, messageId: number, user = 1, thread?: number) => ui.bot.handleUpdate({ update_id: ++updateId,
    callback_query: { id: String(updateId), chat_instance: "fixture", from: from(user), data,
      message: { message_id: messageId, date: 0, ...chat(user, thread), text: "card" } } } as Update);
  const buttons = () => calls.filter(c => c.method === "editMessageReplyMarkup").flatMap(c => {
    const rows = (c.payload.reply_markup as { inline_keyboard: { text: string; callback_data: string }[][] }).inline_keyboard;
    return rows.flat().filter(b => b.callback_data.startsWith("pv:")).map(b => ({ ...b, messageId: Number(c.payload.message_id) }));
  });
  const sends = () => calls.filter(c => c.method === "sendMessage").map(c => String(c.payload.text));
  return { ...h, ui, message, callback, calls, buttons, sends, switches, retries, change,
    queries: () => queries, provider: () => provider, invalidate: () => revision++, busy: () => { busy = true; },
    noRetry: () => { retryable = false; }, emit: (e: BridgeEvent) => event(e),
    rate: (hadToolCalls = false, chatKey = "1") => event({ kind: "rate-limit-detected", chatKey, hadToolCalls, revision }) };
}

test("provider token binding, action integrity, expiry, sibling atomicity and bounded capacity", () => {
  let now = 100;
  const actions = new ProviderActions(() => now);
  const base = { chatKey: "1:10", messageId: 20, provider: "subscription" as const, epoch: 0 };
  const retry = actions.add({ ...base, kind: "retry" }), api = actions.add({ ...base, kind: "api" });
  assert.match(retry, /^pv:retry:[a-f0-9]{16}$/); assert.ok(Buffer.byteLength(retry) <= 64);
  assert.equal(actions.consume(retry, "1:11", 20), undefined);
  assert.equal(actions.consume(retry, "1:10", 21), undefined);
  assert.equal(actions.consume(retry.replace("retry", "api"), "1:10", 20), undefined);
  assert.equal(actions.consume(retry, "1:10", 20)?.kind, "retry");
  assert.equal(actions.consume(api, "1:10", 20), undefined);
  const expired = actions.add({ ...base, kind: "sub" }); now += PROVIDER_ACTION_TTL;
  assert.equal(actions.consume(expired, "1:10", 20), undefined);
  const first = actions.add({ ...base, kind: "api" });
  for (let i = 0; i < MAX_PROVIDER_ACTIONS; i++) actions.add({ ...base, messageId: 30 + i, kind: "api" });
  assert.equal(actions.consume(first, "1:10", 20), undefined);
  assert.equal(actions.clear().length, MAX_PROVIDER_ACTIONS);
  for (const alias of ["api", "gemini", "GEMINI_API"]) assert.equal(parseProviderArgument(alias), "gemini_api");
  for (const alias of ["sub", "subscription", "DEFAULT"]) assert.equal(parseProviderArgument(alias), "subscription");
  assert.equal(parseProviderArgument("api extra"), undefined);
});

for (const locale of ["en", "zh"] as const) test("provider registration, disabled fallback and localized errors: " + locale, async t => {
  const h = harness(t, { configured: false, locale });
  assert.ok(commands(locale).some(c => c.command === "provider"));
  await h.ui.registerCommands();
  assert.ok(h.calls.some(c => c.method === "setMyCommands" && JSON.stringify(c.payload).includes('"provider"')));
  await h.message("/provider");
  assert.ok(h.sends().at(-1)!.includes(text(locale, "providerUnavailable"))); assert.equal(h.buttons().length, 0);
  h.rate(); await sleep(10); assert.equal(h.queries(), 0); assert.equal(h.launches(), 0);
  await h.message("/provider api"); assert.equal(h.sends().at(-1), text(locale, "providerUnavailable"));
  await h.message("/provider nonsense"); assert.equal(h.sends().at(-1), text(locale, "providerUsage"));
});

test("manual aliases, same provider, active-turn refusal, status client PID and subscription usage hint", async t => {
  const h = harness(t);
  await h.message("/provider gemini"); assert.equal(h.provider(), "gemini_api");
  await h.message("/provider api"); assert.match(h.sends().at(-1)!, /Already using/);
  await h.message("/provider"); assert.match(h.sends().at(-1)!, /gemini-test-model/); assert.match(h.sends().at(-1)!, /medium/);
  await h.message("/status"); assert.match(h.sends().at(-1)!, /PID: 222/); assert.match(h.sends().at(-1)!, /no API credit used/);
  await h.message("/usage"); assert.match(h.sends().at(-1)!, /provider sub/); assert.equal(h.queries(), 1);
  await h.message("/provider default"); assert.equal(h.provider(), "subscription");
  await h.message("/status"); assert.match(h.sends().at(-1)!, /PID: 111/);
  h.busy(); await h.message("/provider api"); assert.equal(h.provider(), "subscription"); assert.equal(h.sends().at(-1), text("en", "taskRunning"));
  assert.equal(h.launches(), 0);
});

test("provider callbacks reject forged bindings and consume all sibling choices before double-click awaits", async t => {
  const h = harness(t); h.rate(false, "1:10"); await until(() => h.buttons().length === 2);
  const retry = h.buttons().find(b => b.callback_data.startsWith("pv:retry:"))!;
  const api = h.buttons().find(b => b.callback_data.startsWith("pv:api:"))!;
  await h.callback(retry.callback_data, retry.messageId, 2, 10);
  await h.callback(retry.callback_data, retry.messageId, 1, 11);
  await h.callback(retry.callback_data, retry.messageId + 1, 1, 10);
  assert.equal(h.retries.length, 0);
  await Promise.all([h.callback(retry.callback_data, retry.messageId, 1, 10), h.callback(api.callback_data, api.messageId, 1, 10)]);
  assert.deepEqual(h.retries, ["1:10"]); assert.deepEqual(h.switches, []);
  assert.ok(h.calls.some(c => c.method === "editMessageReplyMarkup" && Number(c.payload.message_id) === retry.messageId && JSON.stringify(c.payload.reply_markup) === '{"inline_keyboard":[]}'));
});

for (const mode of ["exhausted", "available", "unknown", "throw"] as const) test("asynchronous quota branch: " + mode, async t => {
  const probe = deferred<UsageResult>();
  const h = harness(t, { query: () => mode === "throw" ? Promise.reject(new Error("private failure text")) : probe.promise });
  h.rate();
  assert.equal(h.sends().length, 0);
  if (mode !== "throw") probe.resolve(mode === "unknown" ? { kind: "error", code: "timeout" } : quota(mode === "available" ? 0.4 : 0));
  await until(() => h.sends().length > 0);
  if (mode === "available") {
    assert.match(h.sends().at(-1)!, /40.0%/); assert.match(h.sends().at(-1)!, /5h remaining: 0.0%/); assert.equal(h.buttons().length, 0);
  } else {
    await until(() => h.buttons().length === 2);
    assert.match(h.sends().at(-1)!, mode === "exhausted" ? /weekly quota is exhausted/ : /Could not confirm/);
    assert.doesNotMatch(h.sends().join(""), /private failure text/);
  }
  assert.equal(h.switches.length, 0); assert.equal(h.retries.length, 0);
});

for (const hadTools of [true, false]) test("no replay when tools ran or cached input is absent: tools=" + hadTools, async t => {
  const h = harness(t); if (!hadTools) h.noRetry(); h.rate(hadTools);
  await until(() => h.buttons().length === 1);
  assert.ok(h.buttons().every(b => !b.callback_data.startsWith("pv:retry:")));
  assert.match(h.sends().at(-1)!, /duplicate side effects/);
  const api = h.buttons().find(b => b.callback_data.startsWith("pv:api:"))!;
  await h.callback(api.callback_data, api.messageId);
  assert.deepEqual(h.switches, ["gemini_api"]); assert.equal(h.retries.length, 0);
});

test("usage/probe single flight and successful cooldown cache", async t => {
  const probe = deferred<UsageResult>(); const h = harness(t, { query: () => probe.promise });
  h.rate(false, "1:10"); h.rate(false, "1:11"); const manual = h.message("/usage");
  await until(() => h.queries() === 1); probe.resolve(quota()); await manual;
  await until(() => h.buttons().length === 4);
  h.rate(false, "1:12"); await until(() => h.buttons().length === 6);
  assert.equal(h.queries(), 1);
});

for (const stale of ["input", "provider", "delete", "shutdown"] as const) test("late quota probe is discarded after " + stale, async t => {
  const probe = deferred<UsageResult>(); const h = harness(t, { query: () => probe.promise });
  h.rate(false, "1:10"); await until(() => h.queries() === 1);
  if (stale === "input") h.invalidate();
  if (stale === "provider") { h.change("gemini_api"); h.change("subscription"); }
  if (stale === "delete") { h.invalidate(); h.emit({ kind: "chat-deleted", chatKey: "1:10" }); }
  if (stale === "shutdown") h.ui.abortPendingOperations();
  probe.resolve(quota()); await sleep(25);
  assert.equal(h.buttons().length, 0); assert.equal(h.sends().length, 0);
});

test("stale revision and provider changes invalidate already delivered cards", async t => {
  const h = harness(t); h.rate(); await until(() => h.buttons().length === 2);
  const old = h.buttons()[0]!; h.invalidate(); await h.callback(old.callback_data, old.messageId);
  assert.equal(h.retries.length, 0); assert.equal(h.switches.length, 0);
  await h.message("/provider"); const manual = h.buttons().at(-1)!;
  h.change("gemini_api"); h.change("subscription"); await h.callback(manual.callback_data, manual.messageId);
  assert.equal(h.switches.length, 0);
});

test("in-flight card loses its buttons if provider changes while Telegram is editing", async t => {
  const edit = deferred<void>(); let block = true;
  const h = harness(t, { intercept: async (method, payload) => {
    if (block && method === "editMessageReplyMarkup" && JSON.stringify(payload.reply_markup).includes("pv:")) { block = false; await edit.promise; }
  } });
  const pending = h.message("/provider"); await until(() => h.buttons().length === 1);
  h.change("gemini_api"); edit.resolve(); await pending;
  const card = h.buttons()[0]!; await h.callback(card.callback_data, card.messageId);
  assert.equal(h.switches.length, 0);
  assert.equal(JSON.stringify(h.calls.filter(c => c.method === "editMessageReplyMarkup").at(-1)!.payload.reply_markup), '{"inline_keyboard":[]}');
});

test("interruption renders immediately and quota confirmation waits for final output", async t => {
  const probe = deferred<UsageResult>(); const h = harness(t, { query: () => probe.promise });
  const tracker = new TurnTracker(() => {}, () => {}), turn = tracker.register("offline-session", 1);
  turn.failureKind = "rate_limited";
  h.emit({ kind: "turn-start", chatKey: "1", turn });
  h.emit({ kind: "turn-end", chatKey: "1", turn, outcome: "failed" });
  h.rate();
  const outputs = () => h.calls.filter(c => c.method === "sendMessage" || c.method === "editMessageText").map(c => String(c.payload.text));
  await until(() => outputs().some(s => s.includes(text("en", "failedRateLimited"))));
  assert.equal(h.buttons().length, 0);
  probe.resolve(quota()); await until(() => h.buttons().length === 2);
  const output = outputs();
  assert.ok(output.findIndex(s => s.includes(text("en", "failedRateLimited"))) < output.findIndex(s => s.includes("weekly quota is exhausted")));
});

function stubMenus(t: TestContext, h: ReturnType<typeof harness>) {
  const snapshot = h.manager.snapshot.bind(h.manager);
  t.mock.method(h.manager, "snapshot", (key: string) => ({ ...snapshot(key), options: [{ id: "model", name: "Model", type: "select",
    currentValue: "subscription-model", options: [{ value: "subscription-model", name: "Subscription model" }] }] }));
  t.mock.method(h.manager, "ensureSession", async () => {});
  t.mock.method(h.manager, "listSessions", async () => [{ sessionId: "subscription-session", cwd: h.cwd, title: "Saved subscription session" }]);
  let changes = 0, resumes = 0;
  t.mock.method(h.manager, "setConfig", async () => { changes++; });
  t.mock.method(h.manager, "resumeSession", async () => { resumes++; });
  return { changes: () => changes, resumes: () => resumes };
}

test("global provider switch removes model and session menus across topics", async t => {
  const h = harness(t), menus = stubMenus(t, h);
  await h.message("/model", 1, 10); await h.message("/sessions", 1, 11);
  const cards = h.calls.filter(c => c.method === "sendMessage" && c.payload.reply_markup);
  assert.equal(cards.length, 2);
  h.change("gemini_api");
  await until(() => h.calls.filter(c => c.method === "editMessageReplyMarkup").length >= 2);
  await h.callback("m:0", 100, 1, 10); await h.callback("r:0", 101, 1, 11);
  assert.equal(menus.changes(), 0); assert.equal(menus.resumes(), 0);
});

for (const command of ["model", "sessions"]) test("in-flight " + command + " menu cannot reappear after provider switch", async t => {
  const gate = deferred<void>(); let blocked = false;
  const h = harness(t, { intercept: async (method, payload) => {
    if (!blocked && method === "sendMessage" && payload.reply_markup) { blocked = true; await gate.promise; }
  } });
  const menus = stubMenus(t, h);
  const pending = h.message("/" + command); await until(() => blocked);
  h.change("gemini_api"); gate.resolve(); await pending;
  await h.callback(command === "model" ? "m:0" : "r:0", 100);
  assert.equal(menus.changes(), 0); assert.equal(menus.resumes(), 0);
  assert.ok(h.calls.some(c => c.method === "editMessageReplyMarkup" && Number(c.payload.message_id) === 100));
});

test("Telegram display-field redaction preserves URLs, routing IDs and file bytes", () => {
  const secret = "offline-display-secret-marker"; registerSecret(secret);
  const bytes = Buffer.from(secret), url = "https://example.test/public";
  const payload = { chat_id: secret, text: secret + " " + url, caption: secret, document: bytes,
    reply_markup: { inline_keyboard: [[{ text: secret, callback_data: secret, url }]] },
    commands: [{ command: "provider", description: secret }] };
  const safe = redactTelegramText(payload);
  assert.equal(safe.chat_id, secret); assert.equal(safe.document, bytes);
  assert.equal(safe.text, "[credential hidden] " + url); assert.equal(safe.caption, "[credential hidden]");
  assert.equal(safe.reply_markup.inline_keyboard[0]![0]!.text, "[credential hidden]");
  assert.equal(safe.reply_markup.inline_keyboard[0]![0]!.callback_data, "[credential hidden]");
  assert.equal(safe.reply_markup.inline_keyboard[0]![0]!.url, url);
  assert.equal(safe.commands[0]!.description, "[credential hidden]");
  assert.equal(payload.text, secret + " " + url);
});

test("status/provider and split async output redact registered keys without hiding public URLs", async t => {
  const secret = "offline-async-secret-marker"; registerSecret(secret);
  const h = harness(t), snapshot = h.manager.snapshot.bind(h.manager);
  t.mock.method(h.manager, "snapshot", (key: string) => ({ ...snapshot(key), options: [{ id: "model", name: "Model", type: "select",
    currentValue: secret, options: [] }] }));
  await h.message("/provider"); await h.message("/status");
  h.emit({ kind: "async-output", chatKey: "1", text: "x".repeat(4090) + secret + " https://example.test/public" });
  await until(() => h.sends().some(s => s.includes("https://example.test/public")));
  const output = h.sends().join("");
  assert.ok(output.includes("[credential hidden]"));
  assert.ok(output.includes("https://example.test/public"));
  assert.ok(!output.includes(secret)); assert.ok(!output.includes("async-secret-marker"));
});
