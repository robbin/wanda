import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { setImmediate as tick } from "node:timers/promises";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import type { Message, MessageOrigin, User } from "grammy/types";
import { applyMessageContext, extractMessageContext, hasForwardOrigin } from "../src/telegram/context.js";
import { InboundBatcher, type InboundEntry, type InboundBatcherOptions } from "../src/telegram/inbound-batcher.js";
import { MAX_ATTACHMENT_BYTES, MAX_INLINE_IMAGE_BYTES } from "../src/telegram/attachments.js";
import { MAX_FRAME_BYTES } from "../src/backend/agy/transport.js";
import { loadConfig } from "../src/config.js";
import { Watch } from "../src/bridge/session/watch.js";
import { documentPrompt, t as text, UiErrorCode, type Locale } from "../src/i18n.js";
import type { PromptContentBlock } from "../src/backend/types.js";
import { mockTelegram, TEST_TOKEN, elicit } from "./telegram-helpers.js";
import { setup, sleep, temp, until } from "./helpers.js";

const user: User = { id: 7, is_bot: false, first_name: "Ada", last_name: "Lovelace", username: "ada" };
const origins: MessageOrigin[] = [
  { type: "user", sender_user: user, date: 1704067200 },
  { type: "hidden_user", sender_user_name: "Hidden", date: 1704067200 },
  { type: "chat", sender_chat: { id: -1, type: "supergroup", title: "Group", username: "group" }, author_signature: "Author", date: 1704067200 },
  { type: "channel", chat: { id: -2, type: "channel", title: "News", username: "news" }, author_signature: "Editor", message_id: 3, date: 1704067200 },
];
const context = (message: Record<string, unknown>, locale: Locale = "en", botId?: number) =>
  extractMessageContext(message as Partial<Message>, { locale, botId });
const frames = (h: ReturnType<typeof setup>) => h.sent.filter(f => f.method === "session/prompt");
const prompts = (h: ReturnType<typeof setup>) => frames(h).map(f => (f.params as { prompt: PromptContentBlock[] }).prompt);
const promptText = (h: ReturnType<typeof setup>, index = 0) => prompts(h)[index]!.filter(b => b.type === "text").map(b => b.text).join("\n");
const photo = (id = "p", extra: Record<string, unknown> = {}) => ({ photo: [{ file_id: id, file_unique_id: id, width: 10, height: 10 }], ...extra });
const doc = (id = "d", extra: Record<string, unknown> = {}) => ({ document: { file_id: id, file_unique_id: id, mime_type: "text/plain", file_name: id + ".txt" }, ...extra });
const fast = { messageBatchMs: 70, albumDebounceMs: 40 };

for (const locale of ["en", "zh"] as const) {
  test("reply, bot identity, partial quote, external reply and original URLs: " + locale, () => {
    const original = "first\nhttps://example.org/code?q=1\n\tconst x = 1;";
    assert.equal(context({ reply_to_message: { from: user, text: original } }, locale),
      text(locale, "contextReplyTo", { sender: "Ada Lovelace (@ada)" }) + "\n> " + original.replaceAll("\n", "\n> "));
    for (const from of [{ ...user, is_bot: true }, { ...user, id: 42 }]) {
      assert.ok(context({ reply_to_message: { from, text: "answer" } }, locale, 42)!.startsWith(
        text(locale, "contextReplyTo", { sender: text(locale, "contextSenderAssistant") })));
    }
    assert.equal(context({ reply_to_message: { from: user, text: "whole" }, quote: { text: "selection" } }, locale),
      text(locale, "contextQuotedFrom", { sender: "Ada Lovelace (@ada)" }) + "\n> selection");
    assert.ok(context({ reply_to_message: { text: "fallback" }, quote: { text: "  " } }, locale)!.endsWith("> fallback"));
    const external = context({ external_reply: { origin: origins[3], photo: [{}] }, quote: { text: "external excerpt" } }, locale)!;
    assert.ok(external.includes(text(locale, "contextChannelPrefix") + "News (@news) — Editor"));
    assert.ok(external.endsWith("> external excerpt"));
    assert.ok(context({ external_reply: { origin: origins[1], voice: {} } }, locale)!.endsWith("> " + text(locale, "contextVoice")));
  });
  test("media-only replies and caption fallback: " + locale, () => {
    for (const [media, key] of [["photo", "contextPhoto"], ["voice", "contextVoice"], ["audio", "contextAudio"],
      ["video", "contextVideo"], ["video_note", "contextVideo"], ["sticker", "contextSticker"], ["animation", "contextAnimation"], ["poll", "contextMedia"]] as const) {
      assert.ok(context({ reply_to_message: { [media]: {} } }, locale)!.endsWith("> " + text(locale, key)));
      assert.ok(context({ reply_to_message: { [media]: {}, caption: "caption" } }, locale)!.endsWith("> caption"));
    }
    assert.ok(context({ reply_to_message: { document: { file_name: "a\n\u0000b.txt" } } }, locale)!.endsWith("> " + text(locale, "contextFile", { name: "a b.txt" })));
    assert.ok(context({ reply_to_message: { document: {} } }, locale)!.includes(text(locale, "contextUnnamedFile")));
  });
  for (const origin of origins) test("forward origin " + origin.type + ": " + locale, () => {
    const result = context({ forward_origin: origin }, locale)!;
    assert.ok(result.includes("2024-01-01 00:00 UTC"));
    assert.ok(result.includes(({ user: "Ada Lovelace (@ada)", hidden_user: "Hidden", chat: "Group (@group) — Author", channel: "News (@news) — Editor" })[origin.type]));
    if (origin.type === "chat") assert.ok(result.includes(text(locale, "contextChatPrefix")));
    if (origin.type === "channel") assert.ok(result.includes(text(locale, "contextChannelPrefix")));
    for (const date of [0, -1, 1.5, NaN, Infinity, 1e20]) assert.ok(!context({ forward_origin: { ...origin, date } }, locale)!.includes("UTC"));
    assert.equal(hasForwardOrigin({ forward_origin: origin }), true);
  });
  test("reply and forward combine, with nested forwarded reply attribution: " + locale, () => {
    const result = context({ reply_to_message: { text: "old", from: user, forward_origin: origins[1] }, forward_origin: origins[0] }, locale)!;
    assert.ok(result.includes("Hidden")); assert.ok(result.includes("Ada Lovelace"));
    assert.ok(result.includes("\n> old\n\n"));
    assert.equal(applyMessageContext("current", result), result + "\n\ncurrent");
  });
}
test("metadata controls, Unicode character bounds, quote controls and truncation never forge headers", () => {
  const sender = " A\r\n\u202e\u2028\u2029\tB " + "😀".repeat(150);
  const result = context({ forward_origin: { type: "hidden_user", sender_user_name: sender, date: 0 } })!;
  assert.equal(result, text("en", "contextForwardedFrom", { sender: [...("A B " + "😀".repeat(150))].slice(0, 100).join("") }));
  const quote = context({ quote: { text: "a\u0000\u0001\u007f\u202e\r\nb\t" + "x".repeat(1600) } })!;
  assert.doesNotMatch(quote, /[\u0000\u0001\u007f\u202e]/);
  const quoted = quote.split("\n").slice(1);
  assert.ok(quoted.every(line => line.startsWith("> ")));
  assert.equal(quoted.map(line => line.slice(2)).join("\n").length, 1501);
  assert.ok(quote.endsWith("…"));
  assert.equal(context({ text: "ordinary" }), undefined); assert.equal(hasForwardOrigin({}), false);
  assert.equal(applyMessageContext("  original\n", undefined), "  original\n");
});
test("legacy forwarding is read-only fallback; modern origin takes precedence", () => {
  const legacy = { forward_from: user, forward_date: 1704067200 };
  assert.equal(hasForwardOrigin(legacy), true); assert.ok(context(legacy)!.includes("Ada"));
  assert.ok(context({ forward_sender_name: "Hidden" })!.includes("Hidden"));
  assert.ok(context({ forward_from_chat: { type: "channel", id: -1, title: "Old channel" } })!.includes("Old channel"));
  assert.ok(!context({ ...legacy, forward_origin: origins[1] })!.includes("Ada"));
});

function batching(t: TestContext, options: Partial<InboundBatcherOptions<InboundEntry>> = {}) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  const flushed: Array<{ chat: string; items: InboundEntry[] }> = [], typing: string[] = [];
  const b = new InboundBatcher<InboundEntry>({ messageBatchMs: 0, albumDebounceMs: 800,
    onFlush: (chat, items) => { flushed.push({ chat, items }); }, onTyping: chat => { typing.push(chat); },
    ...options });
  t.after(() => b.dispose());
  return { b, flushed, typing, tick: (ms: number) => t.mock.timers.tick(ms),
    add: (messageId: number, mediaGroupId?: string, textLength = 1, chat = "1") => b.enqueue(chat, { messageId, mediaGroupId, textLength }) };
}
test("album debounce reorders only adjacent same-group segments and records arrival sequence", t => {
  const h = batching(t, { messageBatchMs: 100 });
  h.add(3, "A"); h.tick(400); h.add(1, "A"); h.add(9); h.add(8, "A"); h.add(7, "A"); h.add(5, "B");
  h.tick(799); assert.equal(h.flushed.length, 0); h.tick(1);
  assert.deepEqual(h.flushed[0]!.items.map(i => i.messageId), [1, 3, 9, 7, 8, 5]);
  assert.deepEqual(h.flushed[0]!.items.map(i => i.seq), [1, 0, 2, 4, 3, 5]);
  assert.equal(h.typing.length, 6); assert.equal(h.b.hasPending("1"), false);
});
test("zero batching flushes album A before B, then immediately delivers ordinary text without timers", async t => {
  const h = batching(t);
  h.add(2, "A"); h.add(1, "A"); h.add(4, "B");
  assert.deepEqual(h.flushed[0]!.items.map(i => i.messageId), [1, 2]);
  const delivered = h.add(5);
  assert.deepEqual(h.flushed.map(f => f.items.map(i => i.messageId)), [[1, 2], [4], [5]]);
  assert.equal(h.b.hasPending("1"), false); await delivered;
  h.tick(10000); assert.equal(h.flushed.length, 3);
});
test("short-message debounce signals typing to delivery independently per chat", t => {
  const h = batching(t, { messageBatchMs: 1200 });
  h.add(1); h.tick(1000); h.add(2); h.add(3, undefined, 1, "2");
  h.tick(1199); assert.equal(h.flushed.length, 0); h.tick(1);
  assert.deepEqual(h.flushed.map(f => [f.chat, f.items.length]), [["1", 2], ["2", 1]]);
  assert.deepEqual(h.typing, ["1", "1", "2"]);
});
test("maxItems immediately flushes; maxChars flushes before overflow and accepts a single oversized item", t => {
  const h = batching(t, { messageBatchMs: 100, maxItems: 2, maxChars: 5 });
  h.add(1, undefined, 2); h.add(2, undefined, 2); assert.equal(h.flushed.length, 1);
  h.add(3, undefined, 4); h.add(4, undefined, 2); assert.equal(h.flushed.length, 2);
  h.add(5, undefined, 10); assert.equal(h.flushed.length, 3); h.tick(100);
  assert.deepEqual(h.flushed.map(f => f.items.map(i => i.messageId)), [[1, 2], [3], [4], [5]]);
});
test("maxWait never resets on arrival and overrides debounce", t => {
  const h = batching(t, { messageBatchMs: 100, maxWaitMs: 250 });
  h.add(1); h.tick(90); h.add(2); h.tick(90); h.add(3); h.tick(69);
  assert.equal(h.flushed.length, 0); h.tick(1); assert.equal(h.flushed[0]!.items.length, 3);
  h.tick(1000); assert.equal(h.flushed.length, 1);
});
test("default hard wait is at least 3000ms and three times the larger debounce", t => {
  const h = batching(t, { messageBatchMs: 2000, maxItems: 100 });
  h.add(1); for (let i = 2; i <= 6; i++) { h.tick(1000); h.add(i); }
  h.tick(999); assert.equal(h.flushed.length, 0); h.tick(1); assert.equal(h.flushed.length, 1);
});
for (const operation of ["flush", "drop", "dispose"] as const) test(operation + " clears both timers, is idempotent, and removes state before callbacks", t => {
  const h = batching(t, { messageBatchMs: 100 });
  h.add(1); h.add(2, "A", 1, "2");
  if (operation === "dispose") { h.b.dispose(); h.add(3); }
  else { h.b[operation]("1"); h.b[operation]("2"); h.b[operation]("1"); }
  assert.equal(h.b.hasPending("1"), false); assert.equal(h.b.hasPending("2"), false);
  assert.equal(h.b.drop("missing"), false);
  h.tick(10000); assert.equal(h.flushed.length, operation === "flush" ? 2 : 0);
});
test("every real batching timer is unref'ed and destroyed on flush/drop/dispose", t => {
  const timers: ReturnType<typeof setTimeout>[] = [];
  const original = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", ((...args: Parameters<typeof setTimeout>) => {
    const timer = original(...args); timers.push(timer); return timer;
  }) as typeof setTimeout);
  const clear = t.mock.method(globalThis, "clearTimeout");
  const b = new InboundBatcher<InboundEntry>({ messageBatchMs: 100, albumDebounceMs: 800, onFlush: () => {} });
  t.after(() => b.dispose());
  for (const chat of ["1", "2", "3"]) b.enqueue(chat, { messageId: 1, textLength: 1 });
  assert.equal(timers.length, 6); assert.ok(timers.every(timer => !timer.hasRef()));
  b.flush("1"); b.drop("2"); b.dispose();
  for (const timer of timers) assert.ok(clear.mock.calls.some(call => call.arguments[0] === timer));
});
test("flush callback reentrancy cannot consume the next batch", t => {
  let b!: InboundBatcher<InboundEntry>; let count = 0;
  const h = batching(t, { messageBatchMs: 100, onFlush: key => {
    count++; assert.equal(b.hasPending(key), false);
    if (count === 1) b.enqueue(key, { messageId: 2, textLength: 1 });
  } }); b = h.b;
  h.add(1); h.b.flush("1"); assert.ok(h.b.hasPending("1")); h.tick(100); assert.equal(count, 2);
});

test("slash paths reach ordinary inbound handling even with a leading command entity", async t => {
  const h = mockTelegram(t, {}, "phase2", { locale: "en", messageBatchMs: 0 });
  await h.message("/Users/alice/a.txt 帮我看看");
  await h.message("/etc/hosts");
  await h.media({ text: "/help/index", entities: [{ type: "bot_command", offset: 0, length: 5 }] });
  await until(() => prompts(h).length === 3);
  assert.deepEqual(prompts(h).map((_, i) => promptText(h, i)), ["/Users/alice/a.txt 帮我看看", "/etc/hosts", "/help/index"]);
  const count = h.calls.length;
  await h.message("/help@OtherBot");
  assert.equal(h.calls.length, count);
  await h.message("/unknown");
  assert.equal(h.calls.findLast(c => c.method === "sendMessage")?.payload.text, text("en", "unknownCommand"));
  assert.equal(prompts(h).length, 3);
});

for (const locale of ["en", "zh"] as const) test("integration: reply/forward context and forwarded slash commands remain user text: " + locale, async t => {
  const h = mockTelegram(t, {}, "phase2", { languageCode: locale });
  await h.media({ text: "current", reply_to_message: { from: user, text: "old" } });
  await until(() => prompts(h).length === 1);
  assert.equal(promptText(h), applyMessageContext("current", context({ reply_to_message: { from: user, text: "old" } }, locale)));
  for (const body of ["/usr/local/bin", "/new force", "/compact"]) {
    const count = prompts(h).length;
    await h.media({ text: body, forward_origin: origins[0], entities: [{ type: "bot_command", offset: 0, length: body.split(" ")[0]!.length }] });
    await until(() => prompts(h).length === count + 1);
    assert.equal(promptText(h, prompts(h).length - 1), applyMessageContext(body, context({ forward_origin: origins[0] }, locale)));
  }
  assert.equal(h.sent.filter(f => f.method === "session/new").length, 1);
});
for (const messageBatchMs of [0, 5000]) test("pending text forms bypass context and debounce immediately: " + messageBatchMs, async t => {
  const h = mockTelegram(t, {}, "phase2", { messageBatchMs });
  await h.manager.prompt("1", "hold"); await elicit(h, { kind: "text" });
  assert.equal(h.manager.hasPendingTextQuestion("1"), true); assert.equal(h.manager.hasPendingTextQuestion("2"), false);
  const original = "  raw\nhttps://example.org\tanswer  ";
  await h.media({ text: original, reply_to_message: { text: "not an instruction" }, forward_origin: origins[1] });
  assert.equal(h.manager.hasPendingTextQuestion("1"), false);
  const answer = h.sent.find(f => (f.result as { action?: string } | undefined)?.action === "accept");
  assert.deepEqual(answer?.result, { action: "accept", content: { answer: original } });
  assert.equal(prompts(h).length, 1);
});
for (const locale of ["en", "zh"] as const) test("album photos form one sorted multi-image prompt with localized fallback: " + locale, async t => {
  const h = mockTelegram(t, { fetch: async url => new Response(String(url).endsWith("one") ? "one" : "two") }, "phase2", { albumDebounceMs: 30, languageCode: locale });
  h.files.set("one", { file_path: "one" }); h.files.set("two", { file_path: "two" });
  await h.media(photo("two", { media_group_id: "A", message_id: 20 }));
  await h.media(photo("one", { media_group_id: "A", message_id: 10 }));
  assert.equal(prompts(h).length, 0); await until(() => prompts(h).length === 1);
  assert.deepEqual(prompts(h)[0], [
    { type: "image", data: Buffer.from("one").toString("base64"), mimeType: "image/jpeg" },
    { type: "image", data: Buffer.from("two").toString("base64"), mimeType: "image/jpeg" },
    { type: "text", text: text(locale, "imagesPrompt", { count: 2 }) },
  ]);
  assert.ok(h.calls.some(c => c.method === "sendChatAction" && c.payload.action === "typing"));
});
test("album documents are placed in the active cwd, with all metadata in one prompt and 0600 permissions", async t => {
  const h = mockTelegram(t, { fetch: async () => new Response("file data") }, "phase2", fast);
  await h.manager.ensureSession("1"); await h.manager.setCwd("1", h.other);
  for (const id of ["one", "two"]) { h.files.set(id, { file_path: id }); await h.media(doc(id, { media_group_id: "A", caption: id })); }
  await until(() => prompts(h).length === 1);
  const directory = resolve(h.cwd, ".telegram-uploads"), names = readdirSync(directory);
  assert.equal(names.length, 2); assert.ok(!readdirSync(h.other).includes(".telegram-uploads"));
  for (const name of names) {
    const path = resolve(directory, name);
    assert.equal(statSync(path).mode & 0o777, 0o600); assert.equal(readFileSync(path, "utf8"), "file data");
    assert.ok(promptText(h).includes(path));
  }
  assert.equal(promptText(h).split("MIME：text/plain").length - 1, 2); assert.ok(promptText(h).startsWith("one\n\ntwo\n\n"));
});
test("five 4MB images stay below the 16MB frame cap with no lost bytes, spilling three files", async t => {
  assert.equal(MAX_INLINE_IMAGE_BYTES, MAX_ATTACHMENT_BYTES); assert.equal(MAX_FRAME_BYTES, 16 * 1024 * 1024);
  const bytes = Buffer.alloc(4 * 1024 * 1024, 7);
  const h = mockTelegram(t, { fetch: async () => new Response(new Uint8Array(bytes)) }, "phase2", fast);
  h.files.set("p", { file_path: "p.jpg" });
  for (let i = 0; i < 5; i++) await h.media(photo("p", { media_group_id: "A" }));
  await until(() => prompts(h).length === 1);
  assert.ok(Buffer.byteLength(JSON.stringify(frames(h)[0])) < MAX_FRAME_BYTES);
  const images = prompts(h)[0]!.filter(b => b.type === "image"); assert.equal(images.length, 2);
  for (const image of images) assert.deepEqual(Buffer.from(image.data, "base64"), bytes);
  const directory = resolve(h.cwd, ".telegram-uploads"), names = readdirSync(directory);
  assert.equal(names.length, 3);
  for (const name of names) {
    assert.match(name, /\.jpg$/); assert.ok(promptText(h).includes(name));
    const path = resolve(directory, name); assert.deepEqual(readFileSync(path), bytes); assert.equal(statSync(path).mode & 0o777, 0o600);
  }
});
for (const allFail of [false, true]) test("failed/oversized album members are isolated; never start an empty turn: " + allFail, async t => {
  const logs: string[] = []; t.mock.method(console, "log", (...args: unknown[]) => { logs.push(args.join(" ")); });
  const h = mockTelegram(t, { fetch: async () => new Response("ok") }, "phase2", fast);
  h.files.set("ok", { file_path: "ok" });
  await h.media(photo("missing", { media_group_id: "A" }));
  await h.media({ photo: [{ file_id: "large", file_unique_id: "large", width: 1, height: 1, file_size: MAX_ATTACHMENT_BYTES + 1 }], media_group_id: "A" });
  if (!allFail) await h.media(photo("ok", { media_group_id: "A", caption: "kept" }));
  await until(() => h.calls.some(c => c.payload.text === text("zh", "attachmentTooLarge")));
  if (allFail) { assert.equal(prompts(h).length, 0); assert.equal(h.launches(), 0); }
  else { await until(() => prompts(h).length === 1); assert.equal(prompts(h)[0]!.filter(b => b.type === "image").length, 1); assert.equal(promptText(h), "kept"); }
  assert.ok(h.calls.some(c => c.payload.text === text("zh", "attachmentDownloadFailed")));
  assert.ok(!JSON.stringify([h.calls, logs]).includes(TEST_TOKEN)); assert.doesNotMatch(JSON.stringify([h.calls, logs]), /api\.telegram\.org\/file/);
});
test("failed attachment retains caption/context as useful input, even if error notice also fails", async t => {
  const h = mockTelegram(t, {}, "phase2", fast);
  h.ui.bot.api.config.use(async (prev, method, payload, signal) => {
    if (method === "sendMessage" && (payload as { text?: string }).text === text("zh", "attachmentDownloadFailed")) throw new Error(TEST_TOKEN);
    return prev(method, payload, signal);
  });
  await h.media(photo("missing", { media_group_id: "A", caption: "keep", reply_to_message: { text: "reference" } }));
  await until(() => prompts(h).length === 1); assert.ok(promptText(h).endsWith("\n\nkeep")); assert.ok(promptText(h).includes("> reference"));
});
for (const kind of ["texts", "forward", "image"] as const) test("short batching merges " + kind + " and comments, with throttled waiting typing", async t => {
  const h = mockTelegram(t, { fetch: async () => new Response("image") }, "phase2", fast);
  h.files.set("p", { file_path: "p" });
  if (kind === "image") await h.media(photo());
  else await h.media({ text: "first", ...(kind === "forward" ? { forward_origin: origins[1] } : {}) });
  await h.message("comment");
  assert.equal(prompts(h).length, 0);
  assert.equal(h.calls.filter(c => c.method === "sendChatAction").length, 1);
  await until(() => prompts(h).length === 1);
  assert.ok(promptText(h).endsWith("comment"));
  if (kind === "texts") assert.equal(promptText(h), "first\n\ncomment");
  if (kind === "forward") assert.ok(promptText(h).includes("Hidden"));
  if (kind === "image") assert.equal(prompts(h)[0]![0]!.type, "image");
});
for (const phase of ["download", "cold start", "maxItems"]) test(phase + " does not block polling but registers a same-chat FIFO barrier", { timeout: 3000 }, async t => {
  const gate = Promise.withResolvers<void>(), order: string[] = [];
  const h = mockTelegram(t, { fetch: async () => {
    order.push("download"); await gate.promise; return new Response("data");
  } }, "normal", { messageBatchMs: phase === "maxItems" ? 5000 : 0, allowedIds: [1, 2] });
  h.files.set("d", { file_path: "doc" });
  t.mock.method(h.manager, "submitBatch", async (key: string) => {
    order.push("submit " + key);
    if (key === "1") { await gate.promise; order.push("registered"); }
  });
  t.mock.method(h.manager, "newSession", async () => { order.push("new"); });
  // Sequential handleUpdate calls model grammY polling. No release until another chat is handled.
  if (phase === "download") await h.media(doc());
  else for (let i = 0; i < (phase === "maxItems" ? 10 : 1); i++) await h.message("item " + i);
  await tick();
  const first = phase === "download" ? ["download"] : ["submit 1"];
  assert.deepEqual(order, first);
  await h.message("other", 2); await tick();
  assert.ok(h.calls.some(c => c.method === "sendMessage" && String(c.payload.chat_id) === "2"));
  const next = h.message("/new"); await tick();
  assert.deepEqual(order, phase === "maxItems" ? first : [...first, "submit 2"]);
  gate.resolve(); await next;
  assert.deepEqual(order.slice(-2), ["registered", "new"]);
});

test("a busy chat uses debounce typing and starts a fallback ack only once idle at flush", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10000 });
  const h = mockTelegram(t, {}, "normal", { messageBatchMs: 300 });
  let idle = false;
  t.mock.method(h.manager, "isChatIdleForTurn", () => idle);
  const submit = t.mock.method(h.manager, "submitBatch", async () => { await tick(); });
  await h.message("waiting"); await h.message("still waiting"); await tick();
  assert.deepEqual(h.calls.map(c => c.method), ["sendChatAction"]);
  idle = true; t.mock.timers.tick(300); await tick();
  assert.equal(submit.mock.callCount(), 1);
  assert.deepEqual(h.calls.filter(c => c.method === "sendMessage").map(c => c.payload.text), [text("zh", "processing")]);
  assert.equal(h.calls.filter(c => c.method === "sendChatAction").length, 1);
});

test("slow download cannot be overtaken by same-chat text; another chat remains independent", async t => {
  let release!: (response: Response) => void, started = false;
  const h = mockTelegram(t, { fetch: async () => new Promise<Response>(done => { release = done; started = true; }) }, "phase2", { allowedIds: [1, 2], albumDebounceMs: 30 });
  h.files.set("p", { file_path: "p" });
  await h.media(photo("p", { media_group_id: "A", caption: "first" }));
  const next = h.message("second"); await until(() => started);
  await h.message("other chat", 2); await until(() => prompts(h).length === 1); assert.equal(promptText(h), "other chat");
  release(new Response("image")); await next; await until(() => prompts(h).length === 3);
  assert.deepEqual([promptText(h, 1), promptText(h, 2)], ["first", "second"]);
  const ids = frames(h).map(f => (f.params as { sessionId: string }).sessionId);
  assert.equal(ids[1], ids[2]); assert.notEqual(ids[0], ids[1]);
});
for (const command of ["/cancel", "/new force"]) test(command + " drops pending messages without starting an old prompt", async t => {
  const h = mockTelegram(t, {}, "phase2", { messageBatchMs: 5000 });
  await h.message("discard"); await h.message(command);
  assert.equal(prompts(h).length, 0);
  await until(() => h.calls.some(c => c.method === "deleteMessage"));
  const ack = h.calls.find(c => c.method === "sendMessage" && c.payload.text === text("zh", "processing"));
  assert.ok(ack); assert.equal(h.calls.find(c => c.method === "deleteMessage")?.payload.message_id, ack.resultId);
  if (command === "/cancel") assert.ok(h.calls.some(c => c.payload.text === text("zh", "cancelled")));
  else assert.equal(h.sent.filter(f => f.method === "session/new").length, 1);
});
for (const command of ["/compact", "/native-test args"]) test(command + " flushes short input before registering command", async t => {
  const h = mockTelegram(t, {}, "phase2", { messageBatchMs: 5000 });
  await h.message("first"); await h.message(command);
  assert.deepEqual(prompts(h).map((_, i) => promptText(h, i)), command === "/compact" ? ["first"] : ["first", command]);
  if (command === "/compact") assert.ok(h.calls.some(call => call.payload.text === text("zh", "compactBusy")));
});
for (const command of ["/new", "/resume history", "/model carbon", "/effort low", "/mode plan", "/cwd"]) test(command + " flushes old input before session/config controls", async t => {
  const h = mockTelegram(t, {}, "phase2", { messageBatchMs: 5000 });
  const order: string[] = [];
  t.mock.method(h.manager, "prompt", async () => { order.push("prompt"); });
  const method = command.startsWith("/new") ? "newSession" : command.startsWith("/resume") ? "resumeSession" : "ensureSession";
  t.mock.method(h.manager, method, async () => { order.push("control"); });
  t.mock.method(h.manager, "resolveSession", async () => { order.push("resolve"); return { sessionId: "history", cwd: h.cwd }; });
  await h.message("first"); await h.message(command);
  assert.equal(order[0], "prompt");
  if (command !== "/cwd") assert.ok(order.length > 1);
});
test("real /new and /resume refuse to move a freshly flushed active turn to another session", async t => {
  const h = mockTelegram(t, {}, "phase2", { messageBatchMs: 5000 });
  await h.message("hold"); await h.message("/new");
  const id = h.manager.snapshot("1").state.activeSessionId;
  assert.ok(id); assert.equal(prompts(h).length, 1);
  assert.ok(h.calls.some(c => c.payload.text === text("zh", "taskRunning")));
  await h.message("next"); await h.message("/resume history-11");
  assert.equal(prompts(h).length, 2); assert.equal(h.manager.snapshot("1").state.activeSessionId, id);
  assert.ok(h.calls.some(c => c.payload.text === text("zh", "resumeWhileRunning")));
});
test("read-only commands neither drop nor flush pending messages", async t => {
  const h = mockTelegram(t, { queryUsage: async () => ({ kind: "success", groups: [] }) }, "phase2", { messageBatchMs: 5000 });
  await h.message("pending");
  for (const command of ["/help", "/status", "/usage", "/commands", "/sessions", "/send"]) await h.message(command);
  assert.equal(prompts(h).length, 0); await h.message("/compact"); assert.equal(promptText(h), "pending");
});
test("dispose aborts and waits for started downloads and deliveries, drops unflushed input", async t => {
  let started = false, aborted = false;
  const h = mockTelegram(t, { fetch: async (_url, options) => new Promise<Response>((_done, reject) => {
    started = true; options!.signal!.addEventListener("abort", () => { aborted = true; reject(new Error(TEST_TOKEN)); }, { once: true });
  }) }, "phase2", fast);
  h.files.set("p", { file_path: "p" }); await h.media(photo()); await until(() => started);
  await h.message("drop on shutdown"); await h.ui.dispose();
  assert.ok(aborted); assert.equal(prompts(h).length, 0);
  const count = h.calls.length; await sleep(100); assert.equal(h.calls.length, count);
});
for (const shutdown of ["dispose", "abortPendingOperations"] as const) test(shutdown + " silently abandons a captioned album and queued input during its first download", async t => {
  let started = false, aborted = false, downloads = 0;
  const logs: string[] = []; t.mock.method(console, "log", (...args: unknown[]) => { logs.push(args.join(" ")); });
  const h = mockTelegram(t, { fetch: async (_url, options) => new Promise<Response>((_done, reject) => {
    downloads++; started = true;
    options!.signal!.addEventListener("abort", () => { aborted = true; reject(new Error(TEST_TOKEN)); }, { once: true });
  }) }, "phase2", { messageBatchMs: 0, albumDebounceMs: 30 });
  const prompt = t.mock.method(h.manager, "prompt"), submitBatch = t.mock.method(h.manager, "submitBatch");
  for (const id of ["first", "second", "third"]) {
    h.files.set(id, { file_path: id + ".jpg" });
    await h.media(photo(id, { media_group_id: "A", caption: "keep only if the batch completes" }));
  }
  await until(() => started);
  // Immediate text is already queued behind the album; shutdown must also stop it at entry.
  const queued = h.message("queued after the album");
  await h.ui[shutdown](); await queued;
  if (shutdown === "abortPendingOperations") await h.ui.dispose();
  assert.ok(aborted); assert.equal(downloads, 1);
  assert.deepEqual(h.calls.filter(c => c.method === "getFile").map(c => c.payload.file_id), ["first"]);
  const sends = h.calls.filter(c => c.method === "sendMessage");
  assert.ok(sends.length <= 1 && sends.every(c => c.payload.text === text("zh", "processing")));
  assert.ok(!h.calls.some(c => c.method === "editMessageText"));
  assert.ok(!logs.some(line => line.includes('"event":"telegram_error"')));
  assert.equal(prompt.mock.callCount(), 0); assert.equal(submitBatch.mock.callCount(), 0);
  assert.equal(prompts(h).length, 0); assert.equal(h.launches(), 0);
  const count = h.calls.length; await sleep(100); assert.equal(h.calls.length, count);
});
test("untrusted album/forward input is blocked before getFile, batching, downloads and backend startup", async t => {
  let fetched = false;
  const h = mockTelegram(t, { fetch: async () => { fetched = true; return new Response(""); } }, "phase2", fast);
  await h.media(photo("p", { media_group_id: "A", forward_origin: origins[0] }), 2);
  await h.media({ text: "/new", forward_origin: origins[0] }, 2);
  await h.media(photo("p", { media_group_id: "A" }), 1, "group");
  await sleep(100); assert.equal(fetched, false); assert.equal(h.calls.length, 0); assert.equal(h.launches(), 0);
});
test("pending albums and text invalidate Recovery immediately, before any download or debounce", async t => {
  t.mock.method(Watch.prototype, "start", () => {});
  const h = mockTelegram(t, {}, "normal", { messageBatchMs: 5000, stallRecoveryEnabled: true, stallTimeoutMs: 1000, stallBackoffBaseMs: 60000 });
  const watch = h.manager["watch"]; let now = Date.now(); watch["now"] = () => now;
  for (const body of [{ text: "new text" }, photo("p", { media_group_id: "A" }), doc("d", { media_group_id: "B" })]) {
    await h.manager.prompt("1", "silent-hold"); const recovery = h.client.sessions.turns.values().next().value!.recovery!;
    recovery.tick(Date.now() + 1100);
    await until(() => !!recovery["wake"]);
    await h.media(body);
    assert.equal(recovery["stopped"], true);
    assert.ok(!h.calls.some(c => c.method === "getFile"));
    await h.message("/cancel");
  }
});
for (const menu of ["config", "resume"] as const) test("callback flushes pending old-session input before " + menu + " action", async t => {
  const h = mockTelegram(t, {}, "phase2", { messageBatchMs: 5000 });
  await h.message("/new");
  await h.message(menu === "config" ? "/model" : "/sessions");
  const messageId = h.lastId(), sessionId = h.manager.snapshot("1").state.activeSessionId;
  await h.message("hold"); await h.callback(menu === "config" ? "m:1" : "r:0", messageId);
  assert.equal(promptText(h), "hold");
  assert.equal((frames(h)[0]!.params as { sessionId: string }).sessionId, sessionId);
  if (menu === "config") {
    const promptIndex = h.sent.findIndex(f => f.method === "session/prompt");
    assert.ok(h.sent.findIndex(f => f.method === "session/set_config_option") > promptIndex);
  } else {
    assert.equal(h.manager.snapshot("1").state.activeSessionId, sessionId);
    assert.ok(h.calls.some(c => c.method === "answerCallbackQuery" && c.payload.text === text("zh", "cancelFirst")));
  }
});
test("slow file registration finishes in the old session before /new force switches cwd", async t => {
  let release!: (response: Response) => void, started = false;
  const h = mockTelegram(t, { fetch: async () => new Promise<Response>(done => { release = done; started = true; }) }, "phase2");
  await h.manager.ensureSession("1"); const old = h.manager.snapshot("1").state.activeSessionId;
  h.files.set("d", { file_path: "d.txt" });
  const upload = h.media(doc()); await until(() => started);
  const switching = h.message("/new force " + h.other);
  await sleep(20); assert.equal(h.manager.snapshot("1").state.activeSessionId, old);
  release(new Response("original")); await Promise.all([upload, switching]);
  assert.equal((frames(h)[0]!.params as { sessionId: string }).sessionId, old);
  assert.notEqual(h.manager.snapshot("1").state.activeSessionId, old);
  assert.equal(readdirSync(resolve(h.cwd, ".telegram-uploads")).length, 1);
  assert.ok(!readdirSync(h.other).includes(".telegram-uploads"));
});
test("submitBatch uploads and registers within the same control transaction as ensure", async t => {
  const h = setup(t, { mode: "phase2" }); await h.manager.ensureSession("1");
  const old = h.manager.snapshot("1").state.activeSessionId;
  const batch = h.manager.submitBatch("1", { images: [], documents: [
    { name: "one.txt", data: Buffer.from("one"), mimeType: "text/\n\r\u202eplain" },
    { name: "two.txt", data: Buffer.from("two"), mimeType: "text/plain" },
  ] });
  // Queue a competing switch before ensure's await finishes. File placement must not escape the transaction.
  const switching = h.manager.newSession("1", h.other, true);
  await Promise.all([batch, switching]);
  assert.equal((frames(h)[0]!.params as { sessionId: string }).sessionId, old);
  assert.equal(readdirSync(resolve(h.cwd, ".telegram-uploads")).length, 2);
  assert.ok(!readdirSync(h.other).includes(".telegram-uploads"));
  assert.equal(h.manager.snapshot("1").state.activeSessionCwd, h.other);
  assert.doesNotMatch(promptText(h), /\r|\u202e/); assert.ok(promptText(h).includes("MIME: text/plain"));
});
test("submitBatch canceling guard runs before saving documents", async t => {
  const h = setup(t); await h.manager.prompt("1", "hold");
  h.manager["runtimes"].get("1")!.tracker.activeTurn!.canceling = true;
  await assert.rejects(h.manager.submitBatch("1", { images: [], documents: [{ name: "no.txt", mimeType: "text/plain", data: Buffer.from("no") }] }), { code: UiErrorCode.Canceling });
  assert.ok(!readdirSync(h.cwd).includes(".telegram-uploads")); assert.equal(prompts(h).length, 1);
});
for (const [mime, extension] of [["image/png", ".png"], ["image/webp", ".webp"], ["image/gif", ".gif"]]) test("overflow image document receives safe extension " + extension, async t => {
  const h = mockTelegram(t, { fetch: async url => new Response(new Uint8Array(String(url).endsWith("full") ? MAX_INLINE_IMAGE_BYTES : 1)) }, "phase2", fast);
  h.files.set("full", { file_path: "full" }); h.files.set("extra", { file_path: "extra" });
  await h.media(photo("full", { media_group_id: "A" }));
  await h.media({ document: { file_id: "extra", file_unique_id: "extra", mime_type: mime, file_name: "../../bad.exe" }, media_group_id: "A" });
  await until(() => prompts(h).length === 1);
  const names = readdirSync(resolve(h.cwd, ".telegram-uploads"));
  assert.equal(names.length, 1); assert.ok(names[0]!.endsWith(extension!)); assert.ok(!names[0]!.includes("bad.exe"));
  assert.ok(Buffer.byteLength(JSON.stringify(frames(h)[0])) < MAX_FRAME_BYTES);
});
test("ordinary messages with batching disabled preserve prompt bytes, without waiting typing", async t => {
  const h = mockTelegram(t, {}, "phase2", { messageBatchMs: 0 });
  const original = "  original\nhttps://example.org/code\t😀  ";
  await h.message(original); await until(() => prompts(h).length === 1);
  assert.deepEqual(prompts(h)[0], [{ type: "text", text: original }]);
  // No debounce typing: the ack and renderer share a single post-send typing indication.
  assert.equal(h.calls.find(c => c.method.startsWith("send"))?.method, "sendMessage");
  const typing = h.calls.filter(c => c.method === "sendChatAction"); assert.ok(typing.length <= 1);
});
test("config defaults, boundaries and strict integer-string validation", t => {
  const root = temp(t), env = { TELEGRAM_BOT_TOKEN: TEST_TOKEN, TELEGRAM_ALLOWED_USER_IDS: "1" };
  assert.equal(loadConfig(env, root).messageBatchMs, 300); assert.equal(loadConfig(env, root).albumDebounceMs, 800);
  for (const [key, field, good, bad] of [
    ["MESSAGE_BATCH_MS", "messageBatchMs", ["0", "1", "1200", "10000"], ["-1", "10001"]],
    ["ALBUM_DEBOUNCE_MS", "albumDebounceMs", ["100", "800", "5000"], ["0", "99", "5001"]],
  ] as const) {
    for (const value of good) assert.equal(loadConfig({ ...env, [key]: value }, root)[field], Number(value));
    for (const value of [...bad, "", " ", " 800", "800 ", "1.0", "1e3", "+100", "NaN", "Infinity", "9".repeat(100)])
      assert.throws(() => loadConfig({ ...env, [key]: value }, root));
  }
});
for (const caption of [undefined, "original caption"]) test("submitBatch single document exactly matches legacy documentPrompt: " + caption, async t => {
  const h = setup(t);
  await h.manager.submitBatch("1", { images: [], documents: [{ data: Buffer.from("abc"), name: "test.txt", mimeType: "text/plain" }], text: caption });
  const directory = resolve(h.cwd, ".telegram-uploads"), path = resolve(directory, readdirSync(directory)[0]!);
  assert.equal(promptText(h), documentPrompt("en", path, "text/plain", 3, caption));
});
test("submitBatch validates all attachments before opening a session, rejects over-budget images and does not create empty turns", async t => {
  const h = setup(t), large = Buffer.alloc(MAX_ATTACHMENT_BYTES + 1);
  for (const batch of [
    { images: [{ data: large, mimeType: "image/png" }], documents: [] },
    { images: [], documents: [{ data: large, name: "large", mimeType: "text/plain" }] },
    { images: [{ data: Buffer.alloc(6 * 1024 * 1024), mimeType: "image/png" }, { data: Buffer.alloc(6 * 1024 * 1024), mimeType: "image/png" }], documents: [] },
  ]) await assert.rejects(h.manager.submitBatch("1", batch), { code: UiErrorCode.UploadFailed });
  await h.manager.submitBatch("1", { images: [], documents: [] }); assert.equal(h.launches(), 0);
});
