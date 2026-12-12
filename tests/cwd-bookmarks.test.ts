import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import type { Update } from "grammy/types";
import { loadBrainConfig, loadConfig, sanitizeChildEnv, validateBookmarkCwd, validateCwd, type CwdBookmark } from "../src/config.js";
import { t as text } from "../src/i18n.js";
import { redact } from "../src/logger.js";
import { MENU_TTL } from "../src/telegram/ui-host.js";
import { setup, temp, until } from "./helpers.js";
import { mockTelegram, TEST_TOKEN } from "./telegram-helpers.js";

type Harness = ReturnType<typeof mockTelegram>;
type Button = { text: string; callback_data: string };
const env = { TELEGRAM_BOT_TOKEN: TEST_TOKEN, TELEGRAM_ALLOWED_USER_IDS: "1" };
function dir(root: string, name: string) {
  const path = resolve(root, name);
  mkdirSync(path, { recursive: true });
  return path;
}
function bookmark(label: string, path: string, rawPath = path): CwdBookmark { return { label, rawPath, path }; }
async function card(h: Harness, thread?: number) {
  const start = h.calls.length;
  await h.message("/cwd", 1, "private", thread);
  const calls = h.calls.slice(start), sent = calls.find(c => c.method === "sendMessage")!;
  assert.ok(sent); assert.equal(sent.payload.reply_markup, undefined);
  const edit = calls.find(c => c.method === "editMessageReplyMarkup" && c.payload.message_id === h.lastId());
  assert.ok(edit);
  const rows = (edit.payload.reply_markup as { inline_keyboard: Button[][] }).inline_keyboard;
  assert.ok(rows.every(row => row.length > 0 && row.length <= 2));
  const buttons = rows.flat(), id = Number(edit.payload.message_id);
  for (const button of buttons) assert.match(button.callback_data, /^cwd:[a-f0-9]{16}$/);
  return { id, body: sent.payload.text, labels: buttons.map(b => b.text), token: (i: number) => buttons[i]!.callback_data,
    click: (i: number) => h.callback(buttons[i]!.callback_data, id, 1, undefined, thread) };
}

test("Telegram-only config: bare paths, empty labels, first '=', home expansion, canonical deduplication and child isolation", t => {
  const root = temp(t), home = dir(root, "home"), alias = resolve(home, "alias"), path = dir(home, "a=b");
  symlinkSync(path, alias);
  const bare = dir(home, "bare"), empty = dir(home, "empty"), equal = dir(home, "x=y");
  const opts = { ...env, STATE_FILE: resolve(root, "state/state.json"),
    CWD_BOOKMARKS: ` Project = ~/alias , Other=~/a=b,${bare},=${empty},Equals=~/x=y,~` };
  assert.deepEqual(loadConfig(opts, home).cwdBookmarks, [bookmark("Project", path, alias), bookmark("bare", bare),
    bookmark("empty", empty), bookmark("Equals", equal), bookmark("home", home)]);
  assert.ok(!("cwdBookmarks" in loadBrainConfig(opts, home)));
  assert.deepEqual(sanitizeChildEnv({ ...opts, OTHER: "keep" }), { STATE_FILE: opts.STATE_FILE, OTHER: "keep" });
  assert.ok(opts.CWD_BOOKMARKS);
});

test("invalid, missing, non-directory, outside, sensitive aliases and state overlap fail closed without mkdir or log disclosure", t => {
  const root = temp(t), home = dir(root, "private-home"), safe = dir(home, "safe"), outside = dir(root, "outside");
  const state = dir(home, "runtime"), stateFile = resolve(state, "state.json"), cache = dir(state, "cache/private");
  const ssh = dir(home, ".ssh"), aws = dir(home, ".aws"), pgp = dir(home, ".gnupg");
  const alias = (name: string, target: string) => { const path = resolve(home, name); symlinkSync(target, path); return path; };
  const missing = resolve(home, "missing-private"), file = resolve(home, "plain"); writeFileSync(file, "");
  const invalid = ["", "relative", "~other/path", missing, file, outside, ssh, aws, pgp, alias("alias", ssh),
    alias(".kube", safe), alias("outside-alias", outside), home, state, cache, alias("cache-alias", cache), alias("runtime/cache-alt", safe)];
  const logs: string[] = [];
  t.mock.method(console, "log", (line: string) => { logs.push(line); });
  const opts = { ...env, STATE_FILE: stateFile, CWD_BOOKMARKS: [...invalid.map(p => "PrivateLabel=" + p), safe].join(",") };
  assert.deepEqual(loadConfig(opts, home).cwdBookmarks, [bookmark("safe", safe)]);
  assert.equal(existsSync(missing), false);
  assert.deepEqual(logs.map(line => { const { time, ...fields } = JSON.parse(line); return fields; }),
    [{ event: "cwd_bookmark_invalid", count: invalid.length }]);
  assert.ok(!logs.join("").includes(root) && !logs.join("").includes("PrivateLabel"));
  for (const path of invalid) assert.throws(() => validateBookmarkCwd(path, [home], stateFile, home));
  assert.equal(validateCwd(ssh, [home], stateFile), ssh); // Legacy callers retain their original policy.
});

test("at most 20 custom entries, count-only warning, 22 compact buttons including both automatic roots", async t => {
  const root = temp(t), paths = Array.from({ length: 23 }, (_, i) => dir(root, `entry-${i}`));
  const logs: string[] = [];
  t.mock.method(console, "log", (line: string) => { logs.push(line); });
  const { cwdBookmarks } = loadConfig({ ...env, CWD_BOOKMARKS: paths.join(",") }, root);
  assert.deepEqual(cwdBookmarks?.map(b => b.path), paths.slice(0, 20));
  assert.equal(logs.length, 1); assert.equal(JSON.parse(logs[0]!).event, "cwd_bookmark_limit");
  assert.equal(JSON.parse(logs[0]!).count, 3); assert.ok(!logs[0]!.includes(root));
  const h = mockTelegram(t, {}, "normal", { knowledgeWorkspace: true, cwdBookmarks });
  assert.equal((await card(h)).labels.length, 22);
});

test("no config preserves exact /cwd body and no markup; the sole built-in bookmark restores a manual change", async t => {
  const h = mockTelegram(t, {}, "normal", { languageCode: "en" });
  await h.message("/cwd");
  assert.deepEqual(h.calls.map(c => c.method), ["sendMessage"]);
  const body = text("en", "cwdView", { cwd: text("en", "notCreated"), defaultCwd: h.cwd });
  assert.equal(h.calls[0]!.payload.text, body); assert.equal(h.calls[0]!.payload.reply_markup, undefined);
  await h.message("/cwd " + h.other);
  const menu = await card(h); assert.deepEqual(menu.labels, [text("en", "cwdDefault")]);
  await menu.click(0);
  assert.equal(h.store.get("1")!.defaultCwd, h.cwd);
  const edit = h.calls.find(c => c.method === "editMessageText")!.payload;
  assert.equal(edit.message_id, menu.id); assert.equal(edit.text, body + "\n" + text("en", "cwdUpdated"));
  assert.deepEqual(edit.reply_markup, { inline_keyboard: [] }); assert.equal(h.launches(), 0);
});

test("custom labels override built-ins by canonical path; controls, secrets, Unicode, collisions and empty fallbacks", async t => {
  const cwdBookmarks: CwdBookmark[] = [];
  const h = mockTelegram(t, {}, "normal", { knowledgeWorkspace: true, cwdBookmarks, languageCode: "en" });
  const knowledge = h.config.knowledgeRoot!, alias = resolve(h.root, "shortcut"); symlinkSync(knowledge, alias);
  const secret = "sk-" + "a".repeat(48), long = "🌍".repeat(32);
  cwdBookmarks.push(bookmark("M\nain\u202e", h.cwd), bookmark("Notes", knowledge, alias), bookmark("No\u0000tes", h.other),
    bookmark("\u2066\n", dir(h.root, "fallback")), bookmark(long + "a", dir(h.root, "long")),
    bookmark(long + "b", dir(h.root, "long2")), bookmark("12345678901234567890 " + secret, dir(h.root, "hidden")),
    bookmark("https://private.invalid/secret", dir(h.root, "url")));
  const menu = await card(h);
  assert.deepEqual(menu.labels, ["✓ Main", "Notes", "Notes (2)", "fallback", long, "🌍".repeat(28) + " (2)",
    redact("12345678901234567890 " + secret).slice(0, 32), "[URL hidden]"]);
  assert.ok(!JSON.stringify(h.calls).includes("sk-"));
  await menu.click(1); assert.equal(h.store.get("1")!.defaultCwd, knowledge);
  assert.equal((await card(h)).labels[1], "✓ Notes");
});

test("pending input flushes in the old cwd after ACK; an active session, turn and queue survive a switch", async t => {
  const h = mockTelegram(t, {}, "phase2", { knowledgeWorkspace: true, messageBatchMs: 5000 });
  const menu = await card(h), knowledge = h.config.knowledgeRoot!;
  await h.message("hold"); assert.equal(h.launches(), 0);
  const prompt = h.manager.prompt.bind(h.manager);
  t.mock.method(h.manager, "prompt", async (key: string, content: string) => {
    assert.ok(h.calls.some(c => c.method === "answerCallbackQuery" && c.payload.text === text("zh", "processing")));
    assert.equal(h.manager.snapshot(key).state.defaultCwd, h.cwd);
    await prompt(key, content);
  });
  await menu.click(1);
  const before = h.manager.snapshot("1");
  assert.equal(before.state.activeSessionCwd, h.cwd); assert.equal(before.state.defaultCwd, knowledge); assert.ok(before.turn);
  await h.manager.enqueueTask("1", "later");
  const queue = h.manager.listQueue("1"); assert.equal(queue.items.length, 1);
  const next = await card(h); await next.click(0);
  const after = h.manager.snapshot("1");
  assert.equal(after.state.defaultCwd, h.cwd); assert.equal(after.state.activeSessionCwd, h.cwd);
  assert.equal(after.state.activeSessionId, before.state.activeSessionId); assert.equal(after.turn, before.turn);
  assert.deepEqual(h.manager.listQueue("1"), queue); assert.equal(h.sent.filter(f => f.method === "session/new").length, 1);
  const result = h.calls.find(c => c.method === "editMessageText" && c.payload.message_id === menu.id)!;
  assert.equal(result.payload.text, [text("zh", "cwdView", { cwd: h.cwd, defaultCwd: knowledge }),
    text("zh", "knowledgeRoot", { path: knowledge }), text("zh", "cwdUpdated")].join("\n"));
});

for (const change of ["missing", "retarget", "sensitive"] as const) test(`revalidate at commit: ${change}`, async t => {
  const cwdBookmarks: CwdBookmark[] = [], h = mockTelegram(t, {}, "normal", { cwdBookmarks });
  const target = dir(h.root, "target"), alias = resolve(h.root, "alias"); symlinkSync(target, alias);
  cwdBookmarks.push(bookmark("Target", target, alias));
  const menu = await card(h);
  if (change === "missing") rmdirSync(target);
  else { unlinkSync(alias); symlinkSync(change === "retarget" ? h.other : dir(h.root, ".ssh"), alias); }
  await menu.click(1);
  assert.equal(h.manager.snapshot("1").state.defaultCwd, h.cwd); assert.equal(h.store.get("1")!.defaultCwd, h.cwd);
  assert.ok(String(h.calls.find(c => c.method === "editMessageText")?.payload.text).endsWith(text("zh", "operationExpired")));
});

test("forged tokens, other users/topics/messages, unchanged and replayed siblings never flush, persist locale or invalidate recovery", async t => {
  const h = mockTelegram(t, {}, "normal", { knowledgeWorkspace: true, allowedIds: [1, 2], messageBatchMs: 5000 });
  const menu = await card(h, 7);
  await h.message("pending", 1, "private", 7); h.setLanguage("en");
  const prompt = t.mock.method(h.manager, "prompt", async () => {}), input = t.mock.method(h.manager, "userInput");
  const locale = t.mock.method(h.manager, "setLocale"), save = t.mock.method(h.store, "set");
  for (const [data, id, user, thread] of [["cwd:garbage", menu.id, 1, 7], [menu.token(1), menu.id, 2, 7],
    [menu.token(1), menu.id, 1, 8], [menu.token(1), menu.id + 1, 1, 7]] as const) {
    await h.callback(data, id, user, undefined, thread);
    assert.equal(h.calls.at(-1)!.payload.text, text("en", "menuExpired"));
  }
  // Keep the signed private chat and message but spoof a second authorized sender.
  await h.ui.bot.handleUpdate({ update_id: 1000, callback_query: { id: "spoof", chat_instance: "test",
    from: { id: 2, is_bot: false, first_name: "other", language_code: "en" }, data: menu.token(1),
    message: { chat: { id: 1, type: "private" }, message_id: menu.id, message_thread_id: 7, date: 0, text: "menu" } } } as Update);
  assert.equal(h.calls.at(-1)!.payload.text, text("en", "menuExpired"));
  await menu.click(0);
  assert.ok(h.calls.some(c => c.method === "answerCallbackQuery" && c.payload.text === text("en", "cwdUnchanged")));
  await menu.click(1); await menu.click(0);
  assert.equal(await h.manager.setCwdBookmark("1:7", h.cwd, h.cwd), "unchanged");
  for (const method of [prompt, input, locale, save]) assert.equal(method.mock.callCount(), 0);
  assert.equal(h.store.get("1:7")!.locale, "zh"); assert.equal(h.store.get("1:7")!.defaultCwd, h.cwd);
  assert.equal(h.store.get("1:8"), undefined); assert.equal(h.store.get("2:7"), undefined);
});

test("TTL expires the whole card before any await or side effect", async t => {
  const h = mockTelegram(t, {}, "normal", { knowledgeWorkspace: true, messageBatchMs: 5000 });
  const menu = await card(h); await h.message("pending"); h.setLanguage("en");
  const future = Date.now() + MENU_TTL;
  t.mock.method(Date, "now", () => future);
  const prompt = t.mock.method(h.manager, "prompt", async () => {});
  await menu.click(1);
  assert.equal(h.calls.at(-1)!.payload.text, text("en", "menuExpired")); assert.equal(prompt.mock.callCount(), 0);
  assert.equal(h.store.get("1")!.locale, "zh"); assert.equal(h.store.get("1")!.defaultCwd, h.cwd);
});

test("double click consumes the entire message synchronously, before ACK completes", async t => {
  const gate = Promise.withResolvers<void>(); let blocked = false;
  const h = mockTelegram(t, {}, "normal", { knowledgeWorkspace: true, api: async method => {
    if (method === "answerCallbackQuery" && !blocked) { blocked = true; await gate.promise; }
  } });
  const menu = await card(h), save = t.mock.method(h.store, "set");
  const first = menu.click(1); await until(() => blocked);
  await menu.click(1); await menu.click(0); assert.equal(save.mock.callCount(), 0);
  gate.resolve(); await first; await menu.click(0);
  assert.equal(save.mock.callCount(), 1); assert.equal(h.store.get("1")!.defaultCwd, h.config.knowledgeRoot);
});

for (const replace of ["view", "path", "reset"]) test(`old keyboard invalidated by ${replace}, independently per topic`, async t => {
  const h = mockTelegram(t, {}, "normal", { knowledgeWorkspace: true });
  const old = await card(h), other = await card(h, 7);
  await h.message(replace === "view" ? "/cwd" : replace === "reset" ? "/cwd reset" : "/cwd " + h.other);
  assert.ok(h.calls.some(c => c.method === "editMessageReplyMarkup" && c.payload.message_id === old.id &&
    (c.payload.reply_markup as { inline_keyboard: unknown[] }).inline_keyboard.length === 0));
  await old.click(1); assert.equal(h.store.get("1")!.defaultCwd, replace === "path" ? h.other : h.cwd);
  await other.click(1); assert.equal(h.store.get("1:7")!.defaultCwd, h.config.knowledgeRoot);
});

for (const event of ["delete", "provider", "shutdown"] as const) test(`${event} during inbound flush prevents late writes and replay`, async t => {
  const h = mockTelegram(t, {}, "normal", { knowledgeWorkspace: true, messageBatchMs: 5000, hasTopicsEnabled: true });
  const menu = await card(h, 7), gate = Promise.withResolvers<void>();
  const prompt = t.mock.method(h.manager, "prompt", () => gate.promise);
  await h.message("pending", 1, "private", 7);
  const pending = menu.click(1); await until(() => prompt.mock.callCount() === 1);
  if (event === "delete") await h.message("/topic delete force", 1, "private", 7);
  else if (event === "provider") h.manager["emit"]({ kind: "provider-switched", provider: "gemini_api" });
  else h.ui.abortPendingOperations();
  const save = t.mock.method(h.store, "set");
  gate.resolve(); await pending; await menu.click(1);
  assert.equal(save.mock.callCount(), 0);
  if (event === "delete") {
    assert.equal(h.store.get("1:7"), undefined); assert.ok(!h.manager["runtimes"].has("1:7"));
  } else assert.equal(h.store.get("1:7")!.defaultCwd, h.cwd);
});

test("deletion starting during ACK suppresses pending input even before chat-deleted is emitted", async t => {
  const ack = Promise.withResolvers<void>(), control = Promise.withResolvers<void>();
  const h = mockTelegram(t, {}, "normal", { knowledgeWorkspace: true, messageBatchMs: 5000, api: method => {
    if (method === "answerCallbackQuery") return ack.promise;
  } });
  const menu = await card(h, 7);
  await h.message("pending", 1, "private", 7);
  const prompt = t.mock.method(h.manager, "prompt", async () => {});
  const pending = menu.click(1);
  await until(() => h.calls.some(c => c.method === "answerCallbackQuery"));
  const blocker = h.manager["control"]("1:7", () => control.promise);
  const deleting = h.manager.deleteChat("1:7");
  ack.resolve();
  try { await pending; assert.equal(prompt.mock.callCount(), 0); }
  finally { control.resolve(); await blocker; await deleting; }
  assert.equal(h.store.get("1:7"), undefined);
});

test("manager generation guard expires controls queued before, during and after deletion, and during shutdown", async t => {
  const h = setup(t), key = "1:7";
  h.manager.setLocale(key, "zh");
  const apply = () => h.manager.setCwdBookmark(key, h.other, h.other);
  const queued = apply(), deleting = h.manager.deleteChat(key), during = apply();
  assert.equal(await queued, "expired"); assert.equal(await during, "expired");
  await deleting; assert.equal(await apply(), "expired"); assert.equal(h.store.get(key), undefined);
  assert.ok(!h.manager["runtimes"].has(key));
  const stopping = h.manager.setCwdBookmark("1", h.other, h.other);
  await h.manager.dispose(); assert.equal(await stopping, "expired");
  assert.equal(await h.manager.setCwdBookmark("1", h.other, h.other), "expired");
  assert.equal(h.store.get("1"), undefined);
});

test("shutdown while a valid callback waits inside the control queue cancels its commit", async t => {
  const h = mockTelegram(t, {}, "normal", { knowledgeWorkspace: true });
  const menu = await card(h), gate = Promise.withResolvers<void>();
  const blocker = h.manager["control"]("1", () => gate.promise);
  const apply = t.mock.method(h.manager, "setCwdBookmark");
  const pending = menu.click(1); await until(() => apply.mock.callCount() === 1);
  h.ui.abortPendingOperations(); gate.resolve(); await blocker; await pending;
  assert.equal(h.store.get("1")!.defaultCwd, h.cwd);
});

test("manual and bookmark save failures restore the original state object including updatedAt", async t => {
  const h = mockTelegram(t, {}, "normal", { knowledgeWorkspace: true });
  const menu = await card(h), runtime = h.manager["runtimes"].get("1")!, original = runtime.state, before = { ...original };
  const save = t.mock.method(h.store, "set", () => { throw new Error("write failed"); });
  const future = Date.now() + 1000;
  t.mock.timers.enable({ apis: ["Date"], now: future });
  await h.message("/cwd " + h.other);
  assert.equal(runtime.state, original); assert.deepEqual(runtime.state, before);
  await menu.click(1); assert.equal(save.mock.callCount(), 2);
  assert.equal(runtime.state, original); assert.deepEqual(runtime.state, before); assert.deepEqual(h.store.get("1"), before);
  assert.ok(!h.calls.some(c => String(c.payload.text).includes(text("zh", "cwdUpdated"))));
});

test("card edit failure is only a delivery error after a successful save", async t => {
  const h = mockTelegram(t, {}, "normal", { knowledgeWorkspace: true,
    api: method => { if (method === "editMessageText") throw new Error("offline"); } });
  const menu = await card(h); await menu.click(1);
  assert.equal(h.manager.snapshot("1").state.defaultCwd, h.config.knowledgeRoot);
  assert.equal(h.store.get("1")!.defaultCwd, h.config.knowledgeRoot);
  assert.equal(h.calls.filter(c => c.method === "sendMessage").length, 1);
  assert.equal(h.calls.filter(c => c.method === "editMessageText").length, 1);
});
