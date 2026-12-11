import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync, openSync, closeSync, statSync, unlinkSync, readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { Api, Context } from "grammy";
import type { Update } from "grammy/types";
import { encodeChatKey, parseChatKey, parentChatKey, threadOption, extractThreadId, chatKeyFromContext,
  isTopicServiceMessage, isThreadNotFoundError, sanitizeTopicName } from "../src/telegram/topics.js";
import { SessionManager } from "../src/bridge/session/manager.js";
import { StateStore } from "../src/bridge/state-store.js";
import { TurnTracker } from "../src/bridge/session/turn-tracker.js";
import { ProgressRenderer } from "../src/telegram/progress-renderer.js";
import { sendOutboundFile } from "../src/telegram/outbound.js";
import { safeLogs } from "../src/ops/service.js";
import { commands, help, t as text, UiError, UiErrorCode } from "../src/i18n.js";
import type { PromptContentBlock } from "../src/backend/types.js";
import { setup, sleep, until, fixture } from "./helpers.js";
import { RpcAcpClient } from "../src/backend/agy/client.js";
import { StdioTransport } from "../src/backend/agy/transport.js";
import { mockTelegram, emitUpdate, elicit, TEST_TOKEN, type TelegramCall } from "./telegram-helpers.js";

const deleted = { error_code: 400, description: "Bad Request: message thread not found" };
const lifecycle = ["forum_topic_created", "forum_topic_edited", "forum_topic_closed", "forum_topic_reopened",
  "general_forum_topic_hidden", "general_forum_topic_unhidden"];
const keys = ["1", "1:10", "1:20"];
const sends = (h: { calls: TelegramCall[] }) => h.calls.filter(c => c.method === "sendMessage");
const mediaCalls = (h: { calls: TelegramCall[] }) => h.calls.filter(c => ["sendPhoto", "sendAudio", "sendDocument"].includes(c.method));
const promptCalls = (h: ReturnType<typeof setup>) => h.sent.filter(f => f.method === "session/prompt")
  .map(f => f.params as { sessionId: string; prompt: PromptContentBlock[] });
const promptText = (blocks: PromptContentBlock[]) => blocks.filter(b => b.type === "text").map(b => b.text).join("\n");
const chunk = (value: string) => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: value } });
async function finish(h: ReturnType<typeof setup>, chatKey: string) {
  await h.client["request"]("test/finish", { sessionId: h.manager.snapshot(chatKey).state.activeSessionId }).promise;
  await until(() => !h.manager.snapshot(chatKey).turn);
}
function logs(t: TestContext) {
  const result: string[] = [];
  t.mock.method(console, "log", (line: unknown) => result.push(String(line)));
  return result;
}
function assertRoute(call: TelegramCall, threadId?: number) {
  assert.equal(String(call.payload.chat_id), "1");
  assert.equal(call.payload.message_thread_id, threadId);
  if (threadId === undefined) assert.equal(Object.hasOwn(call.payload, "message_thread_id"), false);
}

test("chat keys strictly validate safe positive thread IDs and preserve legacy keys", () => {
  for (const invalid of [undefined, 0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "10" as unknown as number]) {
    assert.equal(encodeChatKey(1, invalid), "1"); assert.deepEqual(threadOption(invalid), {});
  }
  for (const id of [1, 10, Number.MAX_SAFE_INTEGER]) {
    assert.equal(encodeChatKey("-123", id), `-123:${id}`);
    assert.deepEqual(parseChatKey(`-123:${id}`), { chatId: "-123", threadId: id });
    assert.equal(parentChatKey(`-123:${id}`), "-123"); assert.deepEqual(threadOption(id), { message_thread_id: id });
  }
  for (const key of ["1", "abc", "1:0", "1:-1", "1:01", "1:1.5", "1:9007199254740992", "x:10", "1:10:20"]) {
    assert.deepEqual(parseChatKey(key), { chatId: key }); assert.equal(parentChatKey(key), undefined);
  }
});
test("context routing handles private messages, callbacks and inaccessible messages", () => {
  const api = new Api(TEST_TOKEN);
  const context = (message: Record<string, unknown>, callback = false) => new Context({ update_id: 1,
    ...(callback ? { callback_query: { id: "q", chat_instance: "test", from: { id: 1, is_bot: false, first_name: "x" }, message } } : { message }),
  } as unknown as Update, api, {} as Context["me"]);
  for (const callback of [false, true]) {
    const ctx = context({ message_id: 1, date: 1, chat: { id: 1, type: "private" }, message_thread_id: 10 }, callback);
    assert.equal(extractThreadId(ctx), 10); assert.equal(chatKeyFromContext(ctx), "1:10");
  }
  for (const type of ["group", "supergroup", "channel"]) {
    const ctx = context({ chat: { id: 1, type }, message_thread_id: 10 });
    assert.equal(extractThreadId(ctx), undefined);
  }
  for (const id of [undefined, 0, -1, 1.2, "10", Number.MAX_SAFE_INTEGER + 1]) {
    const ctx = context({ message_id: 1, date: 0, chat: { id: 1, type: "private" }, ...(id === undefined ? {} : { message_thread_id: id }) }, true);
    assert.equal(extractThreadId(ctx), undefined); assert.equal(chatKeyFromContext(ctx), "1");
  }
  assert.equal(extractThreadId(new Context({ update_id: 1 } as Update, api, {} as Context["me"])), undefined);
});
test("topic service messages, Telegram errors and Unicode name validation", () => {
  assert.equal(isTopicServiceMessage(undefined), false);
  assert.equal(isTopicServiceMessage({ text: "hello" } as Context["message"]), false);
  for (const field of lifecycle) assert.equal(isTopicServiceMessage({ [field]: {} } as unknown as Context["message"]), true);
  for (const description of ["message thread not found", "TOPIC_DELETED", "Thread Not Found"]) {
    assert.equal(isThreadNotFoundError({ error_code: 400, description }), true);
    assert.equal(isThreadNotFoundError({ error: { error_code: 400, description } }), true);
    assert.equal(isThreadNotFoundError({ error_code: 403, description }), false);
  }
  for (const e of [undefined, null, "thread not found", {}, new Error("thread not found"), { error_code: 400, description: "other" }])
    assert.equal(isThreadNotFoundError(e), false);
  assert.equal(sanitizeTopicName(" \u0000a\u200bb\u2028c\u2029d\n "), "a b c d");
  assert.equal(sanitizeTopicName("🙂".repeat(128)), "🙂".repeat(128));
  for (const name of ["", "  ", "\u0000\u200b", "a".repeat(129), "🙂".repeat(129)]) assert.equal(sanitizeTopicName(name), undefined);
});

test("legacy non-threaded private chats retain key 1 and version 1 without thread options", async t => {
  const h = mockTelegram(t);
  await h.message("hello"); await until(() => !h.manager.snapshot("1").turn);
  await h.ui.dispose();
  const state = JSON.parse(readFileSync(h.stateFile, "utf8"));
  assert.equal(state.version, 1); assert.deepEqual(Object.keys(state.chats), ["1"]);
  assert.ok(h.events.every(e => "chatKey" in e && e.chatKey === "1"));
  for (const call of h.calls.filter(c => "chat_id" in c.payload)) assertRoute(call);
  const legacy = new StateStore(h.stateFile);
  assert.deepEqual(legacy.get("1"), h.store.get("1"));
});
test("service messages are silent and never initialize or persist empty topics", async t => {
  const h = mockTelegram(t, {}, "normal", { hasTopicsEnabled: true });
  for (const field of lifecycle) await h.media({ [field]: {} }, 1, "private", 10);
  assert.deepEqual(h.calls, []); assert.equal(h.launches(), 0); assert.deepEqual(h.store.entries(), []);
  assert.equal(existsSync(h.stateFile), false); assert.equal(h.manager["runtimes"].size, 0);
});
test("non-private and unauthorized topic commands never reach Telegram or ACP", async t => {
  logs(t); const h = mockTelegram(t, {}, "normal", { hasTopicsEnabled: true });
  for (const type of ["group", "supergroup", "channel"]) await h.message("/topic private", 1, type, 10);
  await h.message("/topic private", 2, "private", 10);
  assert.deepEqual(h.calls, []); assert.deepEqual(h.store.entries(), []); assert.equal(h.launches(), 0);
});

test("new topic inherits only initial preferences, uses global cwd and reads without writes", async t => {
  const h = setup(t, { sessionInstructions: true });
  h.manager.setLocale("1", "zh"); await h.manager.setCwd("1", h.other);
  await h.manager.newSession("1");
  await h.manager.setConfig("1", "model", "carbon"); await h.manager.setConfig("1", "thought_level", "low");
  await h.manager.setConfig("1", "mode", "plan");
  const before = readFileSync(h.stateFile, "utf8"), parent = h.manager.snapshot("1").state;
  const child = h.manager.snapshot("1:10").state;
  assert.equal(child.defaultCwd, h.cwd);
  for (const field of ["locale", "preferredModel", "preferredEffort", "preferredMode"] as const) assert.equal(child[field], parent[field]);
  for (const field of ["activeSessionId", "activeSessionCwd", "sessionInstructionsPending"] as const) assert.equal(child[field], undefined);
  assert.equal(readFileSync(h.stateFile, "utf8"), before); assert.equal(h.store.get("1:10"), undefined);
  await h.manager.ensureSession("1:10");
  assert.deepEqual(h.manager.snapshot("1:10").options.map(o => o.currentValue), ["carbon", "low", "plan"]);
  h.manager.setLocale("1:10", "en"); await h.manager.setCwd("1:10", h.other);
  await h.manager.setConfig("1:10", "model", "neon"); await h.manager.setConfig("1:10", "thought_level", "xhigh");
  await h.manager.setConfig("1:10", "mode", "auto");
  assert.deepEqual(h.manager.snapshot("1").state, parent);
  assert.equal(h.manager.snapshot("1:20").state.defaultCwd, h.cwd);
  assert.equal(h.manager.snapshot("1:20").state.preferredModel, "carbon");
  assert.equal(h.manager.snapshot("1:20").state.locale, "zh");
  const entries = h.store.entries(); entries[0]![1].defaultCwd = "changed"; entries.pop();
  assert.equal(h.store.get("1")?.defaultCwd, h.other); assert.equal(h.store.entries().length, 2);
});
test("persisted parent preferences inherit after restart; existing topic states never re-inherit", async t => {
  const h = setup(t);
  h.store.set("1", { defaultCwd: h.other, updatedAt: "old", locale: "zh", preferredModel: "carbon", preferredEffort: "low", preferredMode: "plan", activeSessionId: "parent" });
  h.store.set("1:20", { defaultCwd: h.other, updatedAt: "old", locale: "en", preferredModel: "neon" });
  assert.equal(h.manager["runtimes"].size, 0);
  const child = h.manager.snapshot("1:10").state;
  assert.equal(child.defaultCwd, h.cwd); assert.equal(child.preferredModel, "carbon"); assert.equal(child.activeSessionId, undefined);
  assert.equal(h.manager.snapshot("1:20").state.locale, "en");
  assert.equal(h.manager.snapshot("1:20").state.defaultCwd, h.other);
  assert.equal(h.manager.snapshot("1:20").state.preferredModel, "neon");
});
test("resume ownership survives restart and ensure rejects conflicting persisted bindings", async t => {
  const h = setup(t); await h.manager.resumeSession("1:10", { sessionId: "history-1", cwd: h.cwd });
  const inUse = (error: unknown) => error instanceof UiError && error.code === UiErrorCode.SessionInUse;
  await assert.rejects(h.manager.resumeSession("1:20", { sessionId: "history-1" }), inUse);
  await h.manager.dispose();
  const client = new RpcAcpClient(() => new StdioTransport({ binary: process.execPath, args: [fixture], cwd: h.cwd }), 2000);
  const fresh = new SessionManager(client, h.store, h.config); t.after(() => fresh.dispose());
  assert.equal(fresh["runtimes"].has("1:10"), false);
  await assert.rejects(fresh.resumeSession("1:20", { sessionId: "history-1" }), inUse);
  // Simulate an externally edited state loaded by a new manager.
  h.store.set("1:20", { ...h.store.get("1:10")! });
  const corrupt = new SessionManager(client, new StateStore(h.stateFile), h.config); t.after(() => corrupt.dispose());
  const resume = t.mock.method(client, "resumeSession");
  await assert.rejects(corrupt.ensureSession("1:20"), inUse);
  assert.equal(resume.mock.callCount(), 0);
});
test("concurrent resume attempts cannot claim the same unbound session", async t => {
  const h = setup(t);
  const results = await Promise.allSettled(["1:10", "1:20"].map(key => h.manager.resumeSession(key, { sessionId: "history-1" })));
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  const failure = results.find(r => r.status === "rejected");
  assert.ok(failure?.status === "rejected" && failure.reason instanceof UiError && failure.reason.code === UiErrorCode.SessionInUse);
});
test("Telegram /resume refuses a session owned by another topic", async t => {
  const h = mockTelegram(t, {}, "normal", { hasTopicsEnabled: true });
  await h.message("/resume history-1", 1, "private", 10);
  await h.message("/resume history-1", 1, "private", 20);
  assert.equal(sends(h).at(-1)?.payload.text, text("zh", "sessionInUse")); assertRoute(sends(h).at(-1)!, 20);
  assert.equal(h.manager.snapshot("1:20").state.activeSessionId, undefined);
});

test("main chat and two topics isolate cwd, preferences, menus, new sessions and concurrent turns", async t => {
  const h = mockTelegram(t, {}, "phase2", { hasTopicsEnabled: true });
  await h.message("/cwd " + h.other, 1, "private", 10);
  for (const [id, model, effort, mode] of [[undefined, "neon", "high", "default"], [10, "carbon", "low", "plan"], [20, "neon", "xhigh", "auto"]] as const) {
    await h.message("/model " + model, 1, "private", id); await h.message("/effort " + effort, 1, "private", id); await h.message("/mode " + mode, 1, "private", id);
    assert.deepEqual(h.manager.snapshot(encodeChatKey(1, id)).options.map(o => o.currentValue), [model, effort, mode]);
  }
  assert.equal(h.manager.snapshot("1:10").state.activeSessionCwd, h.other);
  assert.equal(h.manager.snapshot("1:20").state.activeSessionCwd, h.cwd);
  const ids = keys.map(key => h.manager.snapshot(key).state.activeSessionId);
  assert.equal(new Set(ids).size, 3);
  await h.message("/model", 1, "private", 10); const menuId = h.lastId();
  await h.message("/model", 1, "private", 20); const otherMenuId = h.lastId();
  await h.callback("m:1", menuId, 1, undefined, 20);
  assert.equal(h.calls.at(-1)?.payload.text, text("zh", "menuExpired"));
  await h.callback("m:0", menuId, 1, undefined, 10);
  await h.callback("m:1", otherMenuId, 1, undefined, 20);
  assert.equal(h.manager.snapshot("1:10").state.preferredModel, "neon");
  assert.equal(h.manager.snapshot("1:20").state.preferredModel, "carbon");
  await h.message("/new", 1, "private", 10);
  assert.notEqual(h.manager.snapshot("1:10").state.activeSessionId, ids[1]);
  assert.equal(h.manager.snapshot("1").state.activeSessionId, ids[0]); assert.equal(h.manager.snapshot("1:20").state.activeSessionId, ids[2]);
  h.calls.length = 0;
  await Promise.all([undefined, 10, 20].map(id => h.message("silent-hold", 1, "private", id)));
  await until(() => sends(h).length === 3);
  assert.equal(new Set(keys.map(k => h.manager.snapshot(k).turn?.turnId)).size, 3);
  for (const key of keys) await emitUpdate(h, chunk("ONLY-" + key), key);
  for (const key of keys) await finish(h, key);
  await h.ui.dispose();
  const edits = h.calls.filter(c => c.method === "editMessageText");
  assert.equal(edits.length, 3); assert.equal(new Set(edits.map(c => c.payload.message_id)).size, 3);
  for (const edit of edits) assertRoute(edit);
  for (const id of [undefined, 10, 20]) {
    const sent = sends(h).find(c => c.payload.message_thread_id === id); assert.ok(sent); assertRoute(sent, id);
  }
  assert.deepEqual(edits.map(c => c.payload.text).sort(), keys.map(k => "ONLY-" + k).sort());
});
test("input batches and async buffers/typing remain independent per topic", async t => {
  const h = mockTelegram(t, {}, "phase2", { hasTopicsEnabled: true, messageBatchMs: 50,
    asyncOutput: { textSettleMs: 30, usageSettleMs: 20, typingIntervalMs: 10 } });
  for (const id of [undefined, 10, 20]) await h.message("one-" + id, 1, "private", id);
  for (const id of [undefined, 10, 20]) await h.message("two-" + id, 1, "private", id);
  await until(() => promptCalls(h).length === 3);
  for (const id of [undefined, 10, 20]) {
    const key = encodeChatKey(1, id), sessionId = h.manager.snapshot(key).state.activeSessionId;
    assert.equal(promptText(promptCalls(h).find(p => p.sessionId === sessionId)!.prompt), `one-${id}\n\ntwo-${id}`);
  }
  await until(() => keys.every(k => !h.manager.snapshot(k).turn));
  await until(() => h.calls.filter(c => c.method === "editMessageText").length === 3);
  h.calls.length = 0;
  for (const key of keys) await emitUpdate(h, chunk("BACKGROUND-" + key), key);
  await until(() => sends(h).length === 3);
  for (const key of keys) {
    const id = parseChatKey(key).threadId;
    const sent = sends(h).find(c => c.payload.text === "BACKGROUND-" + key); assert.ok(sent); assertRoute(sent, id);
    const typing = h.calls.find(c => c.method === "sendChatAction" && c.payload.message_thread_id === id); assert.ok(typing); assertRoute(typing, id);
  }
});
test("slow topic output cannot block other topics or overtake its own serial queue", async t => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  t.after(() => release());
  const completed: string[] = [];
  const h = mockTelegram(t, {}, "normal", { hasTopicsEnabled: true, asyncOutput: { textSettleMs: 60_000 },
    api: async (method, payload) => {
      if (method !== "sendMessage") return;
      const value = String(payload.text);
      if (value === "FIRST") await gate;
      completed.push(value);
    } });
  for (const key of keys) await h.manager.ensureSession(key);
  const output = async (key: string, value: string) => {
    await emitUpdate(h, chunk(value), key); h.manager["asyncOutput"].flush(key);
  };
  await output("1:10", "FIRST"); await until(() => sends(h).length === 1);
  await output("1:10", "SECOND"); await output("1:20", "OTHER"); await output("1", "MAIN");
  await until(() => completed.includes("OTHER") && completed.includes("MAIN"));
  assert.equal(sends(h).some(c => c.payload.text === "SECOND"), false);
  release(); await until(() => completed.includes("SECOND"));
  assert.ok(completed.indexOf("SECOND") > completed.indexOf("FIRST"));
  for (const [value, id] of [["FIRST", 10], ["SECOND", 10], ["OTHER", 20], ["MAIN", undefined]] as const)
    assertRoute(sends(h).find(c => c.payload.text === value)!, id);
});
test("a blocked download stays ordered only within its own topic", async t => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  t.after(() => release());
  let downloading = false;
  const h = mockTelegram(t, { fetch: async () => { downloading = true; await gate; return new Response("bytes"); } }, "normal", { hasTopicsEnabled: true });
  h.files.set("doc", { file_path: "doc" });
  const first = h.media({ document: { file_id: "doc", file_unique_id: "doc", file_name: "input.txt" } }, 1, "private", 10);
  await until(() => downloading);
  const second = h.message("after file", 1, "private", 10);
  await h.message("other topic", 1, "private", 20); await h.message("main", 1, "private");
  assert.equal(promptCalls(h).length, 2); assert.equal(h.manager.snapshot("1:10").state.activeSessionId, undefined);
  release(); await Promise.all([first, second]);
  const id = h.manager.snapshot("1:10").state.activeSessionId;
  const prompts = promptCalls(h).filter(p => p.sessionId === id).map(p => promptText(p.prompt));
  assert.equal(prompts.length, 2); assert.ok(prompts[0]!.includes("input.txt")); assert.equal(prompts[1], "after file");
});
test("session-list buttons remain scoped to their original topic and menu", async t => {
  const h = mockTelegram(t, {}, "normal", { hasTopicsEnabled: true });
  await h.message("/sessions", 1, "private", 10); const a = h.lastId();
  await h.message("/sessions", 1, "private", 20); const b = h.lastId();
  await h.callback("r:0", a, 1, undefined, 20);
  assert.equal(h.calls.at(-1)?.payload.text, text("zh", "sessionsExpired"));
  assert.equal(h.manager.snapshot("1:20").state.activeSessionId, undefined);
  await h.callback("r:0", a, 1, undefined, 10);
  assert.ok(h.manager.snapshot("1:10").state.activeSessionId);
  // An independent menu in B remains usable; choose a different historical session.
  await h.callback("r:1", b, 1, undefined, 20);
  assert.ok(h.manager.snapshot("1:20").state.activeSessionId);
  assert.notEqual(h.manager.snapshot("1:10").state.activeSessionId, h.manager.snapshot("1:20").state.activeSessionId);
});
test("each topic gets channel protocol and BOT.md exactly once on its first ordinary turn", async t => {
  const h = mockTelegram(t, {}, "phase2", { sessionInstructions: true, hasTopicsEnabled: true });
  writeFileSync(resolve(h.cwd, "BOT.md"), "TOPIC CUSTOM RULES");
  for (const id of [undefined, 10, 20]) {
    const key = encodeChatKey(1, id);
    await h.message("first", 1, "private", id); await until(() => !h.manager.snapshot(key).turn);
    await h.message("second", 1, "private", id); await until(() => !h.manager.snapshot(key).turn);
    const prompts = promptCalls(h).filter(p => p.sessionId === h.manager.snapshot(key).state.activeSessionId);
    assert.equal(prompts.length, 2);
    const first = promptText(prompts[0]!.prompt);
    assert.equal(first.split("[Telegram Bridge Session Instructions]").length, 2);
    assert.equal(first.split("TOPIC CUSTOM RULES").length, 2);
    assert.ok(first.includes("[[send-file:")); assert.equal(promptText(prompts[1]!.prompt), "second");
  }
});

test("approval and question cards reject cross-topic callbacks and edit only plain chat IDs", async t => {
  const h = mockTelegram(t, {}, "human-response-hold", { hasTopicsEnabled: true });
  await Promise.all([10, 20].map(id => h.message("permission", 1, "private", id)));
  await until(() => h.events.filter(e => e.kind === "approval").length === 2 && sends(h).filter(c => c.payload.reply_markup).length === 2);
  const approvals = h.events.filter(e => e.kind === "approval");
  for (const e of approvals) {
    const id = parseChatKey(e.chatKey).threadId!; await until(() => e.approval.messageId !== undefined);
    const other = id === 10 ? 20 : 10;
    await h.callback("p:" + e.approval.token + ":0", e.approval.messageId!, 1, undefined, other);
    assert.equal(h.calls.at(-1)?.payload.text, text("zh", "approvalExpired")); assert.equal(e.approval.status, undefined);
    await h.callback("p:" + e.approval.token + ":0", e.approval.messageId!, 1, undefined, id);
    assert.deepEqual(e.approval.status, { code: "selected", value: "Allow" });
  }
  for (const key of ["1:10", "1:20"]) await elicit(h, { kind: "single", message: "Question-" + key }, key);
  await until(() => h.events.filter(e => e.kind === "question").length === 2);
  for (const e of h.events.filter(e => e.kind === "question")) {
    await until(() => e.question.messageId !== undefined);
    const id = parseChatKey(e.chatKey).threadId!, other = id === 10 ? 20 : 10;
    await h.callback("q:" + e.question.token + ":0", e.question.messageId!, 1, undefined, other);
    assert.equal(h.calls.at(-1)?.payload.text, text("zh", "questionExpired")); assert.equal(e.question.status, undefined);
    await h.callback("q:" + e.question.token + ":0", e.question.messageId!, 1, undefined, id);
    assert.deepEqual(e.question.status, { code: "selected", value: "a" });
  }
  await Promise.all(["1:10", "1:20"].map(k => finish(h, k))); await h.ui.dispose();
  for (const call of h.calls.filter(c => c.method === "editMessageText")) assertRoute(call);
  for (const call of sends(h)) assert.ok([10, 20].includes(Number(call.payload.message_thread_id)));
  assert.equal(h.sent.filter(f => !f.method && f.result).length, 4);
});
test("photo, audio and document output, including async output, carry their own thread IDs", async t => {
  const h = mockTelegram(t, {}, "phase2", { hasTopicsEnabled: true, asyncOutput: { textSettleMs: 20 } });
  for (const name of ["image.png", "audio.mp3", "doc.txt"]) writeFileSync(resolve(h.cwd, name), "bytes");
  const output = "files\n[[send-file: image.png]]\n[[send-file: audio.mp3]]\n[[send-file: doc.txt]]";
  for (const id of [undefined, 10, 20]) {
    const key = encodeChatKey(1, id);
    await h.message("silent-hold", 1, "private", id); await emitUpdate(h, chunk(output), key); await finish(h, key);
  }
  await until(() => mediaCalls(h).length === 9);
  for (const key of keys) await emitUpdate(h, chunk(output), key);
  await until(() => mediaCalls(h).length === 18);
  for (const id of [undefined, 10, 20]) {
    const files = mediaCalls(h).filter(c => c.payload.message_thread_id === id);
    assert.deepEqual(files.map(c => c.method), ["sendPhoto", "sendAudio", "sendDocument", "sendPhoto", "sendAudio", "sendDocument"]);
    files.forEach(c => assertRoute(c, id));
  }
});

for (const locale of ["en", "zh"] as const) for (const enabled of [false, true]) for (const threadId of [undefined, 10])
  test(`/status and /topic usage: ${locale}, enabled=${enabled}, thread=${threadId}`, async t => {
    const h = mockTelegram(t, {}, "normal", { hasTopicsEnabled: enabled, languageCode: locale });
    const status = text(locale, "topicMode", { mode: text(locale, enabled ? "topicsEnabled" : "topicsDisabled"),
      thread: threadId === undefined ? text(locale, "mainChat") : text(locale, "topicThread", { id: threadId }) });
    await h.message("/status", 1, "private", threadId);
    assert.ok(String(sends(h).at(-1)?.payload.text).endsWith(status)); assertRoute(sends(h).at(-1)!, threadId);
    await h.message("/topic", 1, "private", threadId);
    assert.equal(sends(h).at(-1)?.payload.text, text(locale, "topicUsage") + "\n\n" + status);
    assert.equal(h.calls.some(c => c.method === "getMe"), false); assert.equal(h.launches(), 0);
    assert.ok(commands(locale).some(c => c.command === "topic")); assert.ok(help(locale).includes("/topic"));
  });
test("/topic refreshes disabled bot info once and guides BotFather setup on failure", async t => {
  const log = logs(t);
  for (const fail of [false, true]) {
    const h = mockTelegram(t, {}, "normal", { api: method => { if (method === "getMe" && fail) throw new Error("private details"); } });
    await h.message("/topic new test");
    assert.equal(h.calls.filter(c => c.method === "getMe").length, 1);
    assert.equal(sends(h).at(-1)?.payload.text, text("zh", "topicEnable"));
    assert.equal(h.calls.some(c => c.method === "createForumTopic"), false);
    await h.message("/topic rename test", 1, "private", 10);
    assert.equal(sends(h).at(-1)?.payload.text, text("zh", "topicEnable"));
  }
  assert.ok(log.every(line => !line.includes("private details")));
});
test("/topic hot getMe refresh creates and welcomes without creating a new runtime or ACP session", async t => {
  let currentInfo: unknown;
  const h = mockTelegram(t, {}, "normal", { api: method => method === "getMe" ? currentInfo : undefined });
  currentInfo = { ...h.ui.bot.botInfo, has_topics_enabled: true };
  await h.message("/topic new Hot topic", 1, "private", 10);
  assert.equal(h.calls.filter(c => c.method === "getMe").length, 1); assert.equal(h.ui.bot.botInfo.has_topics_enabled, true);
  const create = h.calls.find(c => c.method === "createForumTopic")!; assertRoute(create); assert.equal(create.payload.name, "Hot topic");
  assertRoute(sends(h)[0]!, 1000); assert.equal(sends(h)[0]!.payload.text, text("zh", "topicReady"));
  assertRoute(sends(h)[1]!, 10); assert.equal(sends(h)[1]!.payload.text, text("zh", "topicCreated", { name: "Hot topic", id: 1000 }));
  assert.equal(h.store.get("1:1000"), undefined); assert.equal(h.manager["runtimes"].has("1:1000"), false);
  assert.equal(h.launches(), 0);
  await h.message("/topic Another topic"); assert.equal(h.calls.filter(c => c.method === "getMe").length, 1);
});
test("rename also hot-refreshes getMe; enabling user-created topics is not required", async t => {
  let info: unknown;
  const h = mockTelegram(t, {}, "normal", { api: method => method === "getMe" ? info : undefined });
  info = { ...h.ui.bot.botInfo, has_topics_enabled: true, allows_users_to_create_topics: false };
  await h.message("/topic rename Updated", 1, "private", 20);
  assert.equal(h.calls.filter(c => c.method === "getMe").length, 1);
  assertRoute(h.calls.find(c => c.method === "editForumTopic")!, 20);
  assert.equal(sends(h).at(-1)?.payload.text, text("zh", "topicRenamed", { name: "Updated" }));
});
test("/topic retries Telegram rate limits in place and does not retry other 400 errors", async t => {
  logs(t); const attempts = new Map<string, number>();
  const h = mockTelegram(t, {}, "normal", { hasTopicsEnabled: true, api: method => {
    if (!["createForumTopic", "editForumTopic"].includes(method)) return;
    const attempt = (attempts.get(method) ?? 0) + 1; attempts.set(method, attempt);
    if (attempt === 1) throw { error_code: 429, parameters: { retry_after: 0 } };
    if (attempt === 3) throw { error_code: 400, description: "PRIVATE" };
  } });
  await h.message("/topic name", 1, "private", 10); await h.message("/topic rename name", 1, "private", 10);
  assert.equal(attempts.get("createForumTopic"), 2); assert.equal(attempts.get("editForumTopic"), 2);
  await h.message("/topic name", 1, "private", 10); await h.message("/topic rename name", 1, "private", 10);
  assert.equal(attempts.get("createForumTopic"), 3); assert.equal(attempts.get("editForumTopic"), 3);
  assert.equal(sends(h).at(-1)?.payload.text, text("zh", "topicFailed"));
});
test("/topic create aliases, Unicode sanitation, rename scope and empty/invalid names", async t => {
  const h = mockTelegram(t, {}, "normal", { hasTopicsEnabled: true, allowsUsersToCreateTopics: false });
  for (const command of ["/topic name", "/topic new name", "/topic NeW name", "/topic name\u0000two", "/topic " + "🙂".repeat(128)]) await h.message(command);
  assert.deepEqual(h.calls.filter(c => c.method === "createForumTopic").map(c => c.payload.name), ["name", "name", "name", "name two", "🙂".repeat(128)]);
  await h.message("/topic ReNaMe changed", 1, "private", 10);
  const edit = h.calls.find(c => c.method === "editForumTopic")!; assertRoute(edit, 10); assert.equal(edit.payload.name, "changed");
  assert.equal(sends(h).at(-1)?.payload.text, text("zh", "topicRenamed", { name: "changed" }));
  await h.message("/topic rename changed"); assert.equal(sends(h).at(-1)?.payload.text, text("zh", "topicRenameInside"));
  const before = h.calls.filter(c => /ForumTopic$/.test(c.method)).length;
  for (const command of ["/topic rename", "/topic NEW", "/topic new   ", "/topic RENAME   "]) {
    await h.message(command, 1, "private", 10); assert.ok(String(sends(h).at(-1)?.payload.text).startsWith(text("zh", "topicUsage")));
  }
  for (const name of ["\u0000\u200b", "a".repeat(129), "🙂".repeat(129)]) for (const command of ["/topic ", "/topic new ", "/topic rename "]) {
    await h.message(command + name, 1, "private", 10); assert.equal(sends(h).at(-1)?.payload.text, text("zh", "topicNameInvalid"));
  }
  assert.equal(h.calls.filter(c => /ForumTopic$/.test(c.method)).length, before);
  assert.equal(await h.manager.nativeCommand("1:10", "/TOPIC forbidden"), false); assert.equal(h.launches(), 0);
  await h.ui.registerCommands();
  for (const call of h.calls.filter(c => c.method === "setMyCommands")) assert.ok((call.payload.commands as Array<{ command: string }>).some(c => c.command === "topic"));
});
test("topic API failures are friendly; failed welcome still confirms successful creation", async t => {
  logs(t);
  for (const method of ["createForumTopic", "editForumTopic", "sendMessage"]) {
    const h = mockTelegram(t, {}, "normal", { hasTopicsEnabled: true, api: (name, payload) => {
      if (name === method && (method !== "sendMessage" || payload.message_thread_id === 1000)) throw { error_code: 400, description: "SECRET" };
    } });
    await h.message(method === "editForumTopic" ? "/topic rename name" : "/topic name", 1, "private", 10);
    assert.equal(sends(h).at(-1)?.payload.text, text("zh", method === "sendMessage" ? "topicCreated" : "topicFailed", { name: "name", id: 1000 }));
    assert.ok(!JSON.stringify(h.calls).includes("SECRET"));
  }
});

for (const method of ["sendMessage", "editForumTopic"]) test("deleted topic stops command errors without fallback: " + method, async t => {
  const logged = logs(t);
  const h = mockTelegram(t, {}, "normal", { hasTopicsEnabled: true, api: name => { if (name === method) throw deleted; } });
  await h.message(method === "sendMessage" ? "/status" : "/topic rename name", 1, "private", 10);
  assert.equal(h.calls.filter(c => c.method === method).length, 1);
  if (method === "editForumTopic") assert.equal(sends(h).length, 0);
  else assertRoute(sends(h)[0]!, 10);
  assert.deepEqual(logged.map(s => JSON.parse(s).event), ["topic_not_found"]);
});
test("inboundOrdered and async deliver suppress generic error replies for deleted topics", async t => {
  const logged = logs(t);
  const h = mockTelegram(t, {}, "normal", { hasTopicsEnabled: true, asyncOutput: { textSettleMs: 20 },
    api: method => { if (method === "sendMessage") throw deleted; } });
  const mocked = t.mock.method(h.manager, "prompt", async () => { throw deleted; });
  await h.message("hello", 1, "private", 10); assert.equal(sends(h).length, 0);
  mocked.mock.restore(); await h.manager.ensureSession("1:10");
  await emitUpdate(h, chunk("background " + "x".repeat(9000)), "1:10");
  await until(() => sends(h).length === 1); await sleep(50);
  assert.equal(sends(h).length, 1); assertRoute(sends(h)[0]!, 10);
  assert.equal(logged.filter(s => JSON.parse(s).event === "topic_not_found").length, 2);
});
test("a deleted-topic attachment error notice stops the remaining inbound batch", async t => {
  const logged = logs(t);
  const h = mockTelegram(t, {}, "normal", { hasTopicsEnabled: true, albumDebounceMs: 20, api: method => {
    if (method === "sendMessage") throw deleted;
  } });
  for (const id of ["missing", "second"]) await h.media({ media_group_id: "album",
    document: { file_id: id, file_unique_id: id, file_name: id + ".txt" } }, 1, "private", 10);
  await until(() => logged.some(s => JSON.parse(s).event === "topic_not_found"));
  assert.equal(h.calls.filter(c => c.method === "getFile").length, 1);
  assert.equal(sends(h).length, 1); assertRoute(sends(h)[0]!, 10); assert.equal(promptCalls(h).length, 0);
});
for (const kind of ["photo", "audio"] as const) test("ordinary media 400 document fallback retains the topic: " + kind, async () => {
  const api = new Api(TEST_TOKEN), calls: TelegramCall[] = [];
  api.config.use(async (_prev, method, payload) => {
    calls.push({ method, payload: payload as unknown as Record<string, unknown> });
    if (method !== "sendDocument") throw { error_code: 400, description: "invalid media" };
    return { ok: true, result: true } as Awaited<ReturnType<typeof _prev>>;
  });
  await sendOutboundFile(api, "1:20", { kind, data: Buffer.from("bytes"), filename: "file", caption: "caption" });
  assert.deepEqual(calls.map(c => c.method), [kind === "photo" ? "sendPhoto" : "sendAudio", "sendDocument"]);
  for (const call of calls) { assertRoute(call, 20); assert.equal(call.payload.caption, "caption"); }
});
for (const kind of ["photo", "audio", "document"] as const) test("deleted topic media never falls back to document: " + kind, async () => {
  const api = new Api(TEST_TOKEN), calls: TelegramCall[] = [];
  api.config.use(async (_prev, method, payload) => { calls.push({ method, payload: payload as unknown as Record<string, unknown> }); throw deleted; });
  await assert.rejects(sendOutboundFile(api, "1:10", { kind, data: Buffer.from("bytes"), filename: "file" }), isThreadNotFoundError);
  assert.equal(calls.length, 1); assertRoute(calls[0]!, 10);
});
for (const extension of ["png", "mp3", "txt"]) test("deleted topic file loop stops all remaining files and error notices: " + extension, async t => {
  const logged = logs(t);
  const h = mockTelegram(t, {}, "normal", { hasTopicsEnabled: true, asyncOutput: { textSettleMs: 20 }, api: method => {
    if (["sendPhoto", "sendAudio", "sendDocument"].includes(method)) throw deleted;
  } });
  writeFileSync(resolve(h.cwd, "first." + extension), "bytes"); writeFileSync(resolve(h.cwd, "second.txt"), "bytes");
  await h.manager.ensureSession("1:10");
  await emitUpdate(h, chunk(`files\n[[send-file: first.${extension}]]\n[[send-file: second.txt]]`), "1:10");
  await until(() => mediaCalls(h).length === 1); await sleep(50);
  assert.equal(mediaCalls(h).length, 1); assert.equal(sends(h).length, 1);
  for (const call of h.calls.filter(c => "chat_id" in c.payload)) assertRoute(call, 10);
  assert.equal(logged.filter(s => JSON.parse(s).event === "topic_not_found").length, 1);
});
for (const phase of ["initial", "refresh", "finish", "chunk", "typing"] as const)
  test("progress renderer terminates timers, remaining chunks and files on deleted topic: " + phase, async t => {
    const logged = logs(t), turn = new TurnTracker(() => {}, () => {}).register("s", 1);
    let sent = 0, edited = 0, typed = 0, files = 0, failing = phase === "initial";
    const renderer = new ProgressRenderer({
      send: async () => { sent++; if (failing && (phase === "initial" || phase === "chunk")) throw deleted; return sent; },
      edit: async () => { edited++; if (failing && (phase === "refresh" || phase === "finish")) throw deleted; },
      typing: async () => { typed++; if (failing && phase === "typing") throw deleted; },
      sendFiles: async () => { files++; },
    }, turn, 10, "en", 10);
    t.after(() => renderer.dispose()); await renderer["work"];
    failing = true;
    turn.currentSegmentText = (phase === "chunk" ? "x".repeat(9000) : "result") + "\n[[send-file: file.txt]]";
    if (phase === "refresh") { renderer.flush(); await renderer["work"]; }
    if (phase === "typing") await until(() => renderer["terminated"]);
    await renderer.finish(turn, "completed");
    const counts = [sent, edited, typed];
    renderer.flush(); await renderer.finish(turn, "completed"); await sleep(40);
    assert.deepEqual([sent, edited, typed], counts); assert.equal(files, 0);
    assert.equal(renderer["terminated"], true); assert.equal(renderer["ended"], true);
    assert.equal(logged.filter(s => JSON.parse(s).event === "topic_not_found").length, 1);
    if (phase === "chunk") assert.equal(sent, 2);
  });
test("finish queued behind a failed initial render cannot resurrect a deleted topic", async t => {
  const logged = logs(t), turn = new TurnTracker(() => {}, () => {}).register("s", 1);
  let fail!: (error: unknown) => void;
  const initial = new Promise<number>((_resolve, reject) => { fail = reject; });
  let sends = 0;
  const renderer = new ProgressRenderer({ send: () => { sends++; return initial; },
    edit: async () => assert.fail("no edit"), typing: async () => assert.fail("no typing"),
    sendFiles: async () => assert.fail("no files") }, turn, 10, "en", 10);
  t.after(() => renderer.dispose());
  turn.currentSegmentText = "x".repeat(9000) + "\n[[send-file: file.txt]]";
  const finishing = renderer.finish(turn, "completed"); fail(deleted); await finishing;
  await sleep(30); assert.equal(sends, 1); assert.equal(renderer["terminated"], true);
  assert.equal(logged.filter(s => JSON.parse(s).event === "topic_not_found").length, 1);
});
test("a deleted new-topic welcome is logged but never falls back to the main chat", async t => {
  const logged = logs(t);
  const h = mockTelegram(t, {}, "normal", { hasTopicsEnabled: true, api: (method, payload) => {
    if (method === "sendMessage" && payload.message_thread_id === 1000) throw deleted;
  } });
  await h.message("/topic name", 1, "private", 10);
  assert.equal(sends(h).length, 2); assertRoute(sends(h)[0]!, 1000); assertRoute(sends(h)[1]!, 10);
  assert.equal(sends(h)[1]!.payload.text, text("zh", "topicCreated", { name: "name", id: 1000 }));
  assert.equal(logged.filter(s => JSON.parse(s).event === "topic_not_found").length, 1);
});
test("StateStore.delete is atomic, preserves other keys and permissions, and missing keys never write", t => {
  const h = setup(t);
  for (const key of ["1:10", "toString"]) assert.equal(h.store.delete(key), false);
  assert.equal(existsSync(h.stateFile), false); assert.equal(existsSync(dirname(h.stateFile)), false);
  const state = { defaultCwd: h.cwd, updatedAt: "unchanged", activeSessionId: "history-1" };
  h.store.set("1:10", state); h.store.set("1:20", { ...state, activeSessionId: "history-2" });
  const old = readFileSync(h.stateFile, "utf8"), metadata = statSync(h.stateFile);
  assert.equal(h.store.delete("missing"), false);
  assert.equal(readFileSync(h.stateFile, "utf8"), old);
  assert.equal(statSync(h.stateFile).ino, metadata.ino); assert.equal(statSync(h.stateFile).mtimeMs, metadata.mtimeMs);
  const fd = openSync(h.stateFile, "r");
  try {
    assert.equal(h.store.delete("1:10"), true);
    assert.equal(readFileSync(fd, "utf8"), old); // Open readers retain the old complete file across atomic rename.
  } finally { closeSync(fd); }
  assert.notEqual(statSync(h.stateFile).ino, metadata.ino);
  assert.equal(statSync(h.stateFile).mode & 0o777, 0o600);
  assert.equal(statSync(dirname(h.stateFile)).mode & 0o777, 0o700);
  assert.deepEqual(new StateStore(h.stateFile).entries(), [["1:20", { ...state, activeSessionId: "history-2" }]]);
  assert.deepEqual(readdirSync(dirname(h.stateFile)), ["state.json"]);
  assert.equal(h.store.delete("1:20"), true);
  assert.deepEqual(JSON.parse(readFileSync(h.stateFile, "utf8")), { version: 1, chats: {} });
});
test("StateStore.delete preserves memory/disk on failed exclusive temporary-file creation", t => {
  const h = setup(t), state = { defaultCwd: h.cwd, updatedAt: "old" };
  h.store.set("1:10", state); const before = readFileSync(h.stateFile, "utf8");
  const stale = h.stateFile + ".tmp." + process.pid;
  writeFileSync(stale, "do not overwrite", { mode: 0o600 });
  assert.throws(() => h.store.delete("1:10"), { code: "EEXIST" });
  assert.deepEqual(h.store.get("1:10"), state); assert.equal(readFileSync(h.stateFile, "utf8"), before);
  assert.equal(readFileSync(stale, "utf8"), "do not overwrite");
  unlinkSync(stale); assert.equal(h.store.delete("1:10"), true);
});
test("deleteChat never creates an absent runtime and deletes unloaded persisted ownership without opening ACP", async t => {
  const h = setup(t), reset = t.mock.method(h.manager["asyncOutput"], "resetSession");
  await h.manager.deleteChat("1:10");
  assert.equal(existsSync(h.stateFile), false); assert.equal(h.manager["runtimes"].size, 0);
  h.store.set("1:10", { defaultCwd: h.cwd, activeSessionId: "history-1", updatedAt: "old" });
  await h.manager.deleteChat("1:10");
  assert.equal(h.store.get("1:10"), undefined); assert.equal(h.manager["runtimes"].size, 0);
  h.store.set("1:20", { defaultCwd: h.cwd, activeSessionId: "history-2", updatedAt: "old" });
  h.manager.snapshot("1:20"); await h.manager.deleteChat("1:20");
  assert.equal(h.manager["runtimes"].size, 0); assert.equal(h.store.get("1:20"), undefined);
  assert.equal(reset.mock.callCount(), 3); assert.equal(h.launches(), 0); assert.deepEqual(h.sent, []);
});
test("deleteChat rejects a running task unless forced and tolerates an already-closed ACP session", async t => {
  const h = setup(t); await h.manager.prompt("1:10", "silent-hold");
  const before = readFileSync(h.stateFile, "utf8"), turn = h.manager.snapshot("1:10").turn;
  await assert.rejects(h.manager.deleteChat("1:10"), e => e instanceof UiError && e.code === UiErrorCode.TaskRunning);
  assert.equal(h.manager.snapshot("1:10").turn, turn); assert.equal(turn?.canceling, false);
  assert.equal(readFileSync(h.stateFile, "utf8"), before);
  const close = t.mock.method(h.client, "closeSession", async () => { throw new Error("already closed"); });
  await h.manager.deleteChat("1:10", true);
  assert.equal(close.mock.callCount(), 1); assert.equal(h.store.get("1:10"), undefined);
  assert.equal(h.manager["runtimes"].has("1:10"), false);
  assert.ok(h.sent.some(f => f.method === "session/cancel"));
});
test("deleteChat logs state_invalid on disk failure without exposing errors or recreating a runtime", async t => {
  const logged = logs(t), h = setup(t); await h.manager.ensureSession("1:10");
  const before = readFileSync(h.stateFile, "utf8");
  t.mock.method(h.store, "delete", () => { throw new Error("PRIVATE PATH"); });
  await h.manager.deleteChat("1:10");
  assert.equal(h.manager["runtimes"].has("1:10"), false); assert.equal(readFileSync(h.stateFile, "utf8"), before);
  assert.deepEqual(logged.map(line => JSON.parse(line).event), ["state_invalid"]);
  assert.ok(logged.every(line => !line.includes("PRIVATE")));
});
for (const locale of ["en", "zh"] as const) test("topic delete rejects main chat and invalid arguments without deleting or creating: " + locale, async t => {
  const h = mockTelegram(t, {}, "normal", { hasTopicsEnabled: true, languageCode: locale });
  await h.message("/topic delete"); assert.equal(sends(h).at(-1)?.payload.text, text(locale, "topicDeleteInside"));
  await h.message("/topic delete force"); assert.equal(sends(h).at(-1)?.payload.text, text(locale, "topicDeleteInside"));
  for (const suffix of ["extra", "force extra", "force force", "new", "rename", "force\nextra"]) {
    await h.message("/topic delete " + suffix, 1, "private", 10);
    assert.ok(String(sends(h).at(-1)?.payload.text).startsWith(text(locale, "topicUsage") + "\n\n"));
  }
  assert.equal(h.calls.some(c => /ForumTopic$/.test(c.method)), false);
  assert.equal(h.launches(), 0); assert.equal(existsSync(h.stateFile), false);
});
for (const refresh of ["disabled", "failed", "enabled"] as const) test("topic delete checks Threaded Mode with one getMe hot refresh: " + refresh, async t => {
  let info: unknown;
  const h = mockTelegram(t, {}, "normal", { api: method => {
    if (method !== "getMe") return;
    if (refresh === "failed") throw new Error("offline");
    return info;
  } });
  info = { ...h.ui.bot.botInfo, has_topics_enabled: refresh === "enabled" };
  await h.message("/topic delete", 1, "private", 10);
  assert.equal(h.calls.filter(c => c.method === "getMe").length, 1);
  assert.equal(h.calls.filter(c => c.method === "deleteForumTopic").length, refresh === "enabled" ? 1 : 0);
  if (refresh === "enabled") assert.equal(sends(h).length, 0);
  else assert.equal(sends(h).at(-1)?.payload.text, text("zh", "topicEnable"));
  assert.equal(existsSync(h.stateFile), false);
});
for (const command of ["/topic delete", "/topic DeLeTe   FoRcE  ", "/topic@fixture_bot delete"]) test("empty topic deletion never writes state or starts ACP: " + command, async t => {
  const h = mockTelegram(t, {}, "normal", { hasTopicsEnabled: true }), set = t.mock.method(h.store, "set");
  await h.message(command, 1, "private", 10);
  assert.deepEqual(h.calls.map(c => c.method), ["deleteForumTopic"]); assertRoute(h.calls[0]!, 10);
  assert.equal(set.mock.callCount(), 0); assert.equal(existsSync(h.stateFile), false);
  assert.equal(h.manager["runtimes"].size, 0); assert.equal(h.launches(), 0);
});
test("idle topic deletion closes ACP, discards background output, removes state and releases the session for resume", async t => {
  const h = mockTelegram(t, {}, "normal", { hasTopicsEnabled: true, asyncOutput: { textSettleMs: 60_000 } });
  await h.message("/resume history-1", 1, "private", 10);
  await h.message("/cwd " + h.other, 1, "private", 20);
  const other = h.store.get("1:20");
  await emitUpdate(h, chunk("DO NOT FLUSH"), "1:10");
  h.calls.length = 0; const before = h.sent.length;
  await h.message("/topic delete", 1, "private", 10);
  assert.deepEqual(h.calls.map(c => c.method), ["deleteForumTopic"]); assertRoute(h.calls[0]!, 10);
  assert.ok(h.sent.slice(before).some(f => f.method === "session/close" && (f.params as { sessionId: string }).sessionId === "history-1"));
  assert.equal(h.manager["runtimes"].has("1:10"), false); assert.equal(h.store.get("1:10"), undefined);
  assert.equal(new StateStore(h.stateFile).get("1:10"), undefined); assert.deepEqual(h.store.get("1:20"), other);
  h.manager["asyncOutput"].flush("1:10"); assert.equal(h.calls.length, 1);
  await h.message("/resume history-1"); assert.equal(h.manager.snapshot("1").state.activeSessionId, "history-1");
  assert.equal(h.manager.snapshot("1").loaded, true);
});
for (const locale of ["en", "zh"] as const) test("topic delete refuses a running task without canceling or touching state: " + locale, async t => {
  const h = mockTelegram(t, {}, "normal", { hasTopicsEnabled: true, languageCode: locale });
  await h.message("silent-hold", 1, "private", 10); await until(() => sends(h).length === 1);
  const before = readFileSync(h.stateFile, "utf8"), turn = h.manager.snapshot("1:10").turn, sent = h.sent.length;
  h.calls.length = 0; await h.message("/topic delete", 1, "private", 10);
  assert.equal(h.calls.some(c => c.method === "deleteForumTopic"), false);
  assert.equal(sends(h).at(-1)?.payload.text, text(locale, "topicDeleteRunning")); assertRoute(sends(h).at(-1)!, 10);
  assert.equal(h.manager.snapshot("1:10").turn, turn); assert.equal(turn?.canceling, false);
  assert.equal(readFileSync(h.stateFile, "utf8"), before);
  assert.equal(h.sent.slice(sent).some(f => ["session/cancel", "session/close"].includes(f.method ?? "")), false);
});
test("force delete confirms Telegram first, then silently cancels, invalidates cards and closes only that topic", async t => {
  const order: string[] = [];
  const h = mockTelegram(t, {}, "human-response-hold", { hasTopicsEnabled: true, api: method => {
    if (method === "deleteForumTopic") order.push("telegram");
  } });
  const close = h.client.closeSession.bind(h.client), cancel = h.client.cancel.bind(h.client);
  t.mock.method(h.client, "closeSession", async (id: string) => { order.push("close"); await close(id); });
  t.mock.method(h.client, "cancel", async (id: string) => { order.push("cancel"); await cancel(id); });
  await h.message("permission", 1, "private", 10);
  await until(() => h.events.some(e => e.kind === "approval" && e.approval.messageId));
  await elicit(h, {}, "1:10"); await until(() => h.events.some(e => e.kind === "question" && e.question.messageId));
  await h.message("silent-hold", 1, "private", 20); await until(() => sends(h).some(c => c.payload.message_thread_id === 20));
  const other = h.manager.snapshot("1:20").turn;
  h.calls.length = 0; await h.message("/topic delete force", 1, "private", 10);
  assert.deepEqual(order, ["telegram", "cancel", "close"]);
  assert.deepEqual(h.calls.map(c => c.method), ["deleteForumTopic"]);
  assert.equal(h.manager["runtimes"].has("1:10"), false); assert.equal(h.store.get("1:10"), undefined);
  assert.equal(h.manager["approvals"].size, 0); assert.equal(h.manager["questions"].size, 0);
  assert.equal(h.manager.snapshot("1:20").turn, other); assert.equal(other?.canceling, false);
});
for (const locale of ["en", "zh"] as const) test("ordinary Telegram deletion failure preserves running task, ACP, menus, and exact state bytes: " + locale, async t => {
  logs(t);
  const h = mockTelegram(t, {}, "normal", { hasTopicsEnabled: true, languageCode: "zh", api: method => {
    if (method === "deleteForumTopic") throw { error_code: 400, description: "last topic PRIVATE" };
  } });
  await h.message("/model", 1, "private", 10); const menuId = h.lastId();
  await h.message("silent-hold", 1, "private", 10); await until(() => sends(h).length === 2);
  const before = readFileSync(h.stateFile, "utf8"), state = h.store.get("1:10"), turn = h.manager.snapshot("1:10").turn;
  const sent = h.sent.length; h.setLanguage(locale); h.calls.length = 0;
  await h.message("/topic delete force", 1, "private", 10);
  assert.deepEqual(h.calls.map(c => c.method), ["deleteForumTopic", "sendMessage"]);
  assert.equal(sends(h)[0]!.payload.text, text(locale, "topicDeleteFailed")); assertRoute(sends(h)[0]!, 10);
  assert.equal(readFileSync(h.stateFile, "utf8"), before); assert.deepEqual(h.store.get("1:10"), state);
  assert.equal(h.manager.snapshot("1:10").turn, turn); assert.equal(turn?.canceling, false);
  assert.equal(h.manager.snapshot("1:10").loaded, true);
  assert.equal(h.sent.slice(sent).some(f => ["session/cancel", "session/close"].includes(f.method ?? "")), false);
  await h.callback("m:1", menuId, 1, undefined, 10);
  assert.equal(h.manager.snapshot("1:10").state.preferredModel, "carbon");
});
test("missing Telegram topic still closes ACP and removes local leftovers without replies", async t => {
  const logged = logs(t);
  const h = mockTelegram(t, {}, "normal", { hasTopicsEnabled: true, api: method => { if (method === "deleteForumTopic") throw deleted; } });
  await h.message("/new", 1, "private", 10); h.calls.length = 0;
  await h.message("/topic delete", 1, "private", 10);
  assert.deepEqual(h.calls.map(c => c.method), ["deleteForumTopic"]);
  assert.equal(h.manager["runtimes"].has("1:10"), false); assert.equal(h.store.get("1:10"), undefined);
  assert.ok(h.sent.some(f => f.method === "session/close"));
  assert.deepEqual(logged.map(line => JSON.parse(line).event), ["topic_not_found"]);
});
test("deleteForumTopic 429 retries the same topic and only then cleans local state", async t => {
  let attempts = 0;
  const h = mockTelegram(t, {}, "normal", { hasTopicsEnabled: true, api: method => {
    if (method === "deleteForumTopic" && ++attempts === 1) throw { error_code: 429, parameters: { retry_after: 0 } };
  } });
  await h.message("/new", 1, "private", 10); h.calls.length = 0;
  await h.message("/topic delete", 1, "private", 10);
  assert.equal(attempts, 2); assert.deepEqual(h.calls.map(c => c.method), ["deleteForumTopic", "deleteForumTopic"]);
  for (const call of h.calls) assertRoute(call, 10);
  assert.equal(h.store.get("1:10"), undefined); assert.equal(h.manager["runtimes"].has("1:10"), false);
});
test("delete drops pending batches, menus and delayed callbacks without resurrecting topic state", async t => {
  const h = mockTelegram(t, {}, "normal", { hasTopicsEnabled: true, messageBatchMs: 200 });
  await h.message("/model", 1, "private", 10); const modelId = h.lastId();
  await h.message("/sessions", 1, "private", 10); const sessionsId = h.lastId();
  await h.message("queued but never submitted", 1, "private", 10); h.calls.length = 0;
  await h.message("/topic delete", 1, "private", 10);
  await h.callback("m:1", modelId, 1, undefined, 10); await h.callback("r:0", sessionsId, 1, undefined, 10);
  await h.message("late update", 1, "private", 10); await sleep(250);
  assert.equal(promptCalls(h).length, 0); assert.deepEqual(h.calls.map(c => c.method), ["deleteForumTopic"]);
  assert.equal(h.store.get("1:10"), undefined); assert.equal(h.manager["runtimes"].has("1:10"), false);
});
test("an in-flight download completing after deletion cannot recreate the deleted session", async t => {
  let release!: () => void, downloading = false;
  const gate = new Promise<void>(resolve => { release = resolve; }); t.after(() => release());
  const h = mockTelegram(t, { fetch: async () => { downloading = true; await gate; return new Response("bytes"); } }, "normal", { hasTopicsEnabled: true });
  h.files.set("doc", { file_path: "doc" });
  const inbound = h.media({ document: { file_id: "doc", file_unique_id: "doc", file_name: "input.txt" } }, 1, "private", 10);
  await until(() => downloading); h.calls.length = 0;
  await h.message("/topic delete force", 1, "private", 10); release(); await inbound;
  assert.deepEqual(h.calls.map(c => c.method), ["deleteForumTopic"]); assert.equal(promptCalls(h).length, 0);
  assert.equal(h.store.get("1:10"), undefined); assert.equal(h.manager["runtimes"].has("1:10"), false);
});

test("confirmed deletion discards queued async output and remaining chunks without recreating runtime", async t => {
  const logged = logs(t);
  let release!: () => void, sending = false;
  const gate = new Promise<void>(resolve => { release = resolve; }); t.after(() => release());
  const h = mockTelegram(t, {}, "normal", { hasTopicsEnabled: true, asyncOutput: { textSettleMs: 60_000 }, api: async (method, payload) => {
    if (method === "sendMessage" && String(payload.text).startsWith("BLOCKED")) { sending = true; await gate; }
  } });
  await h.message("/new", 1, "private", 10);
  await emitUpdate(h, chunk("BLOCKED " + "x".repeat(9000)), "1:10"); h.manager["asyncOutput"].flush("1:10");
  await until(() => sending);
  await emitUpdate(h, chunk("QUEUED SECOND OUTPUT"), "1:10"); h.manager["asyncOutput"].flush("1:10");
  h.calls.length = 0; await h.message("/topic delete", 1, "private", 10);
  release(); await h.ui.dispose();
  assert.deepEqual(h.calls.map(c => c.method), ["deleteForumTopic"]);
  assert.equal(h.store.get("1:10"), undefined); assert.equal(h.manager["runtimes"].has("1:10"), false);
  assert.deepEqual(logged, []);
});
for (const code of [400, 429]) test("deletion suppresses in-flight file fallback/retry after Telegram responds: " + code, async t => {
  const logged = logs(t);
  let release!: () => void, sending = false;
  const gate = new Promise<void>(resolve => { release = resolve; }); t.after(() => release());
  const h = mockTelegram(t, {}, "normal", { hasTopicsEnabled: true, api: async method => {
    if (method === "sendPhoto") {
      sending = true; await gate;
      throw { error_code: code, description: "invalid media", parameters: { retry_after: 0 } };
    }
  } });
  writeFileSync(resolve(h.cwd, "photo.png"), "bytes");
  const upload = h.message("/send photo.png", 1, "private", 10); await until(() => sending);
  h.calls.length = 0; await h.message("/topic delete", 1, "private", 10); release(); await upload;
  assert.deepEqual(h.calls.map(c => c.method), ["deleteForumTopic"]);
  assert.equal(h.store.get("1:10"), undefined); assert.equal(h.manager["runtimes"].has("1:10"), false);
  assert.deepEqual(logged, []);
});
test("force deletion stops an in-flight initial renderer without a final edit or recreated state", async t => {
  const logged = logs(t);
  let release!: () => void, sending = false;
  const gate = new Promise<void>(resolve => { release = resolve; }); t.after(() => release());
  const h = mockTelegram(t, {}, "normal", { hasTopicsEnabled: true, api: async (method, payload) => {
    if (method === "sendMessage" && payload.text === text("zh", "processing")) { sending = true; await gate; }
  } });
  await h.message("silent-hold", 1, "private", 10); await until(() => sending);
  h.calls.length = 0; await h.message("/topic delete force", 1, "private", 10);
  release(); await h.ui.dispose();
  assert.deepEqual(h.calls.map(c => c.method), ["deleteForumTopic"]);
  assert.equal(h.store.get("1:10"), undefined); assert.equal(h.manager["runtimes"].has("1:10"), false);
  assert.deepEqual(logged, []);
});

test("safeLogs permits topic_not_found but strips arbitrary private fields", () => {
  const result = safeLogs(JSON.stringify({ time: "2026-01-01T00:00:00.000Z", event: "topic_not_found", count: 1,
    chatId: "1:10", token: "SECRET", description: "PRIVATE" }), 10);
  assert.ok(result.includes("topic_not_found")); assert.doesNotMatch(result, /chatId|SECRET|PRIVATE|token|description/);
});
