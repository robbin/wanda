import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { AsyncOutputBuffer, type AsyncOutputOptions } from "../src/bridge/session/async-output.js";
import { registerSecret } from "../src/core/secrets.js";
import { scanHistory } from "../src/bridge/memory/history.js";
import type { SessionUpdate } from "../src/backend/types.js";
import { splitText, toSafeHtml, renderTables } from "../src/telegram/formatter.js";
import { t as text } from "../src/i18n.js";
import { setup, sleep, until } from "./helpers.js";
import { emitUpdate, mockTelegram, sends } from "./telegram-helpers.js";

const message = (text: string, messageId?: string): SessionUpdate => ({
  sessionUpdate: "agent_message_chunk", content: { type: "text", text }, ...(messageId ? { messageId } : {}),
});
const thought = (text: string, messageId?: string): SessionUpdate => ({ ...message(text, messageId), sessionUpdate: "agent_thought_chunk" });
const tool = (toolCallId: string, status?: string): SessionUpdate => ({ sessionUpdate: "tool_call_update", toolCallId, status });
const usage: SessionUpdate = { sessionUpdate: "usage_update" };
const fast: AsyncOutputOptions = { textSettleMs: 60, usageSettleMs: 25, thoughtSettleMs: 100, typingIntervalMs: 50 };
function buffer(t: TestContext, options: AsyncOutputOptions = {}) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  const outputs: Array<{ chat: string; session: string; text: string }> = [], typing: string[] = [];
  const b = new AsyncOutputBuffer({ onOutput: (chat, session, text) => outputs.push({ chat, session, text }),
    onTyping: chat => typing.push(chat) }, options);
  t.after(() => b.dispose());
  return { b, outputs, typing, observe: (u: SessionUpdate, session = "s", chat = "1") => b.observe(chat, session, u),
    tick: (ms: number) => t.mock.timers.tick(ms) };
}

test("default delays, debounce and usage-separated segments", t => {
  const h = buffer(t);
  h.observe(message("first"));
  h.tick(2499); assert.equal(h.outputs.length, 0);
  h.observe(message(" part")); h.tick(1); assert.equal(h.outputs.length, 0);
  h.observe(usage); h.tick(1199); assert.equal(h.outputs.length, 0);
  h.observe(message("second")); h.observe(usage); h.tick(1200);
  assert.deepEqual(h.outputs, [{ chat: "1", session: "s", text: "first part\n\nsecond" }]);
  assert.equal(h.b["pending"].size, 0);
  assert.equal(h.typing.length, 1);
});
test("thoughts extend settlement; typing is per-chat throttled even without text buffers", t => {
  const h = buffer(t);
  h.observe(thought("thinking")); assert.equal(h.b["pending"].size, 0);
  h.tick(4000); assert.equal(h.outputs.length, 0);
  h.observe(message("before")); h.tick(2400); h.observe(thought("more"));
  h.tick(3999); assert.equal(h.outputs.length, 0); h.tick(1);
  assert.equal(h.outputs[0]?.text, "before");
  assert.deepEqual(h.typing, ["1", "1"]);
  h.observe(thought("next")); h.observe(thought("other"), "s2", "2");
  assert.deepEqual(h.typing, ["1", "1", "1", "2"]);
});
test("all active tools must finish; omitted status retains state; terminal echoes cannot reopen tools", t => {
  const h = buffer(t, fast);
  h.observe(message("before")); h.observe({ ...tool("a", "in_progress"), sessionUpdate: "tool_call" });
  h.observe(tool("b")); h.observe(usage); h.tick(1000);
  assert.equal(h.outputs.length, 0);
  h.observe(tool("a", "completed")); h.observe(tool("a", "in_progress")); h.observe(tool("b"));
  h.tick(1000); assert.equal(h.outputs.length, 0);
  h.observe(tool("b", "failed")); h.observe(message("after")); h.observe(usage); h.tick(25);
  assert.equal(h.outputs[0]?.text, "before\n\nafter");
  for (const status of ["completed", "failed", "cancelled", "canceled"]) {
    h.observe(tool(status, status)); h.observe(tool(status, "pending"));
  }
  h.tick(1000); assert.equal(h.outputs.length, 1); assert.equal(h.b["pending"].size, 0);
});
test("ignored updates, non-text content, whitespace and tool/thought-only activity never emit empty output", t => {
  const h = buffer(t, fast);
  for (const sessionUpdate of ["user_message_chunk", "user_thought_chunk", "available_commands_update", "config_option_update", "unknown"])
    h.observe({ ...message("must ignore"), sessionUpdate });
  h.observe(usage); h.observe(message(""));
  h.observe({ sessionUpdate: "agent_message_chunk", content: { type: "image", text: "not text" } });
  h.observe({ sessionUpdate: "agent_message_chunk", content: null });
  h.observe({ sessionUpdate: "agent_message_chunk", content: [{ type: "text", text: "array" }] });
  h.observe({ sessionUpdate: "tool_call" });
  assert.equal(h.b["pending"].size, 0); assert.equal(h.typing.length, 0);
  h.observe(thought("thinking")); h.observe(tool("a", "running")); h.observe(tool("a", "cancelled"));
  h.observe(message(" \n\t")); h.observe(usage); h.tick(1000); h.b.flush("1");
  assert.deepEqual(h.outputs, []);
});
test("ordinary-turn message/thought IDs and terminal tools are bounded FIFO and session scoped", t => {
  const h = buffer(t, fast);
  for (let i = 0; i < 257; i++) h.b.recordTurnUpdate("1", "s", i % 2 ? thought("old", "m" + i) : message("old", "m" + i));
  // Re-seeing an existing ID does not move its FIFO position.
  h.b.recordTurnUpdate("1", "s", message("old", "m1")); h.b.recordTurnUpdate("1", "s", message("old", "m257"));
  for (let i = 0; i < 513; i++) h.b.recordTurnUpdate("1", "s", tool("t" + i, "completed"));
  const memory = h.b["sessions"].get("1")!;
  assert.equal(memory.seenMessageIds.size, 256); assert.equal(memory.retiredToolIds.size, 512);
  assert.equal(memory.seenMessageIds.has("m1"), false); assert.equal(memory.retiredToolIds.has("t0"), false);
  h.observe(message("echo", "m256")); h.observe(thought("echo", "m255")); h.observe(tool("t512", "running"));
  h.tick(1000); assert.equal(h.outputs.length, 0); assert.equal(h.typing.length, 0);
  h.observe(message("new", "m256"), "different"); h.tick(60); assert.equal(h.outputs[0]?.text, "new");
  h.b.resetSession("1"); assert.equal(h.b["sessions"].size, 0);
  h.observe(message("reused", "m256"), "s"); h.tick(60); assert.equal(h.outputs[1]?.text, "reused");
});
test("async chunks sharing a messageId are not mistaken for ordinary-turn echoes", t => {
  const h = buffer(t, fast);
  h.observe(message("one", "async")); h.observe(message("two", "async")); h.tick(60);
  assert.equal(h.outputs[0]?.text, "onetwo");
});
test("session change flushes old text; reset/dispose drop timers and reject further input", t => {
  const h = buffer(t, fast);
  h.observe(message("old")); h.observe(message("new"), "s2");
  assert.deepEqual(h.outputs, [{ chat: "1", session: "s", text: "old" }]);
  h.b.resetSession("1"); h.tick(1000); assert.equal(h.outputs.length, 1);
  h.observe(message("discard")); h.b.dispose(); h.tick(1000);
  h.observe(message("stopped")); h.b.recordTurnUpdate("1", "s", message("x", "id")); h.b.flush("1");
  assert.equal(h.outputs.length, 1); assert.equal(h.b["pending"].size, 0); assert.equal(h.b["sessions"].size, 0);
});
test("async reactions are inert while file and proposal directives still reach delivery", async t => {
  const h = setup(t, { asyncOutput: { textSettleMs: 60_000 }, historyArchiveEnabled: true });
  await h.manager.ensureSession("1");
  const delivery = "[[send-file:report.txt]]\n[[skill-proposal:12345678]]\nResult";
  for (const value of ["[[react:👍]]", "[[react:invalid]]\n" + delivery]) {
    await emitUpdate(h, message(value));
    h.manager["asyncOutput"].flush("1");
  }
  assert.deepEqual(asyncEvents(h).map(e => e.text), [delivery]);
  assert.deepEqual(scanHistory(h.manager.memoryOptions()).rows.map(row => row.text), ["Result"]);
});

test("settled async output and history preserve ordinary suffixes but redact complete keys", async t => {
  const h = setup(t, { asyncOutput: { textSettleMs: 60_000 }, historyArchiveEnabled: true });
  await h.manager.ensureSession("1");
  const ordinary = ["Plan A", "option a", "done -", "unit s", "unit g"];
  for (const value of [...ordinary, "result: sk-" + "x".repeat(24)]) {
    await emitUpdate(h, message(value));
    h.manager["asyncOutput"].flush("1");
  }
  const expected = [...ordinary, "result: [credential hidden]"];
  assert.deepEqual(asyncEvents(h).map(e => e.text), expected);
  assert.deepEqual(scanHistory(h.manager.memoryOptions()).rows.reverse().map(row => row.text), expected);
});

test("timer settlements keep ordinary suffixes, but never expose a continuation across tools", t => {
  const h = buffer(t, { textSettleMs: 2, usageSettleMs: 2 });
  const send = (value: string) => { h.observe(message(value)); h.tick(3); };
  for (const value of ["Plan A", "option a", "done -"]) {
    send(value); assert.equal(h.outputs.at(-1)?.text, value);
    h.observe(message(value)); h.b.flush("1"); assert.equal(h.outputs.at(-1)?.text, value);
  }
  const secret = "custom-fixture:0123456789";
  registerSecret(secret);
  for (const token of ["sk-", "AIza", "github_pat_", "Authorization: Bearer "].map(p => p + "x".repeat(32)).concat(secret)) {
    for (let i = 1; i < token.length; i++) {
      h.b.resetSession("1"); h.outputs.length = 0;
      send("result: " + token.slice(0, i));
      h.observe(tool("between", "running")); h.observe(tool("between", "completed"));
      send(token.slice(i) + " done");
      const visible = h.outputs.map(o => o.text).join("").replaceAll("[credential hidden]", "");
      assert.equal(visible, "result: " + (i === 1 && token !== secret ? token[0] : "") + " done", token.slice(0, 3) + ":" + i);
    }
  }
  h.outputs.length = 0;
  send("Plan A"); send("Iza" + "q".repeat(32) + " end");
  assert.equal(h.outputs[0]?.text, "Plan A");
  assert.doesNotMatch(h.outputs[1]?.text ?? "", /Iza|qqq/);
});

for (const maxBufferChars of [1024, 16]) test("async Bearer repeats survive timer and batch settlement: " + maxBufferChars, t => {
  const h = buffer(t, { ...fast, maxBufferChars });
  const token = "async.value_0123456789", repeat = "Repeated: " + token;
  const send = (value: string) => { h.observe(message(value)); h.tick(60); };
  send("Authorization: Bearer " + token + (maxBufferChars === 16 ? "\nConnected" : ""));
  send(repeat);
  send("Other output");
  send(repeat + ".");
  assert.equal(h.outputs.at(-1)?.text, "Repeated: [credential hidden].");
  send(repeat + " done");
  assert.equal(h.outputs.length, 5);
  for (const output of h.outputs) assert.ok(!output.text.includes(token));
  assert.equal(h.outputs.at(-1)?.text, "Repeated: [credential hidden] done");
  h.b.resetSession("1");
  send(repeat);
  assert.equal(h.outputs.at(-1)?.text, repeat);
});

test("async Bearer memory is bounded, protects split repeats and expires on session change", t => {
  const h = buffer(t, fast);
  const token = "async-latest-0123456789";
  for (let i = 0; i < 65; i++) {
    h.observe(message("Authorization: Bearer async-past-0123456789-" + i + "\n")); h.tick(60);
  }
  h.observe(message("Authorization: Bearer " + token + "\n")); h.tick(60);
  assert.equal(h.b["sessions"].get("1")!.bearers?.size, 64);
  h.observe(message("Repeated: " + token.slice(0, 12))); h.tick(60);
  h.observe(message(token.slice(12) + " done")); h.tick(60);
  assert.doesNotMatch(h.outputs.map(o => o.text).join(""), /async-|0123456789/);
  h.observe(message("prefix" + token.slice(0, 12))); h.tick(60);
  assert.equal(h.outputs.at(-1)?.text, "prefix[credential hidden]");
  h.observe(message(token.slice(12) + ".")); h.tick(60);
  assert.equal(h.outputs.at(-1)?.text, "[credential hidden].");
  h.observe(message(token), "new"); h.tick(60);
  assert.equal(h.outputs.at(-1)?.text, token);
});

test("timer-by-timer credentials retain whitespace and stay bounded across usage and size boundaries", t => {
  const h = buffer(t, { textSettleMs: 1, usageSettleMs: 1, maxBufferChars: 16 });
  const send = (value: string) => { h.observe(message(value)); h.tick(2); };
  for (const c of "-----BEGIN PRIVATE KEY-----\nprivate-data\n-----END PRIVATE KEY-----") send(c);
  send(" after");
  assert.doesNotMatch(h.outputs.map(o => o.text).join(""), /private-data|P|BEGIN/);
  assert.equal(h.outputs.at(-1)?.text, " after");
  h.observe(message("github_pat_abc")); h.observe(usage);
  send("x".repeat(32) + " end");
  assert.doesNotMatch(h.outputs.at(-1)!.text, /xxx|abc/);
  send("sk-" + "z".repeat(9000));
  assert.ok(h.b["sessions"].get("1")!.carryTail.length <= 8192);
  send("zzz end");
  assert.doesNotMatch(h.outputs.at(-1)!.text, /zzz/);
});

test("async PEM survives idle timers, tool-only batches, split closing lines and long bodies until reset", t => {
  const h = buffer(t, { textSettleMs: 1, maxBufferChars: 16 });
  const send = (value: string) => { h.observe(message(value)); h.tick(2); };
  send("before -----BEG"); send("IN RSA PRIVATE KEY-----\nfirst-private");
  h.observe(tool("a", "running")); h.observe(tool("a", "completed"));
  send("private-line".repeat(2000)); send("last-private\n-----EN"); send("D RSA PRIVATE KEY-----\nafter");
  const visible = h.outputs.map(o => o.text).join("");
  assert.match(visible, /^before \[credential hidden\]/);
  assert.doesNotMatch(visible, /PRIVATE|private|-----/); assert.match(visible, /after$/);
  send("-----BEGIN PRIVATE KEY-----"); h.b.resetSession("1"); send("new session");
  assert.equal(h.outputs.at(-1)?.text, "new session");
});

test("async history never archives a continuation flushed after the settlement delay", async t => {
  const h = setup(t, { asyncOutput: { textSettleMs: 2 }, historyArchiveEnabled: true });
  await h.manager.ensureSession("1");
  const bearer = "offline-bearer-value-0123456789";
  for (const value of ["Authorization: Bearer " + bearer, "Repeated: " + bearer,
    "token: sk-fixture", "SENSITIVE".repeat(4) + " done", "-----BEGIN PRIVATE KEY-----", "PEM-body",
    "-----END PRIVATE KEY----- finished"]) {
    await emitUpdate(h, message(value));
    await until(() => !h.manager["asyncOutput"].hasPending("1"));
  }
  for (const output of [asyncEvents(h).map(e => e.text), scanHistory(h.manager.memoryOptions()).rows.reverse().map(r => r.text)]) {
    assert.doesNotMatch(output.join(""), /offline-bearer|sk-fixture|SENSITIVE|PEM-body|PRIVATE KEY/);
    assert.match(output.join(""), /finished/);
  }
});

test("an empty prompt flush releases an overflow guard without exposing late async continuations", async t => {
  const h = setup(t, { asyncOutput: { textSettleMs: 2 } });
  await h.manager.ensureSession("1");
  const send = async (value: string) => {
    await emitUpdate(h, message(value));
    await until(() => !h.manager["asyncOutput"].hasPending("1"));
  };
  const token = "a".repeat(16);
  await send("Authorization: Bearer " + token + "\n" + "a".repeat(10000));
  await emitUpdate(h, tool("between", "running"));
  await emitUpdate(h, tool("between", "completed"));
  await send("PRIVATE continuation");
  assert.deepEqual(asyncEvents(h).map(e => e.text), ["[credential hidden]", "[credential hidden]"]);
  await h.manager.prompt("1", "silent-hold");
  await finish(h);
  await send("fresh reply: " + token + " done");
  assert.equal(asyncEvents(h).at(-1)?.text, "fresh reply: [credential hidden] done");
});

test("truncated async output withholds a key cut below the full detection threshold", t => {
  const h = buffer(t, { ...fast, maxBufferChars: 8 });
  const prefix = "x".repeat(8192) + " ";
  h.observe(message(prefix + "sk-" + "y".repeat(24)));
  h.tick(100);
  assert.equal(h.outputs[0]?.text, prefix + "[credential hidden]\n\n[output truncated]");
});

test("a forced batch boundary never exposes either half of a credential", t => {
  const h = buffer(t, { ...fast, maxBufferChars: 8 });
  const key = "github_pat_" + "fixture".repeat(5);
  for (let cut = 1; cut <= key.length; cut++) {
    h.observe(message("a result: " + key.slice(0, cut)));
    h.observe(message(key.slice(cut) + " done"));
    h.tick(100);
    assert.equal(h.outputs.at(-1)?.text, "a result: [credential hidden] done");
    assert.equal(h.outputs.length, cut);
  }
});

test("overlong credential lookahead remains bounded and truncates safely", t => {
  const h = buffer(t, { ...fast, maxBufferChars: 8 });
  h.observe(message("result: sk-"));
  h.observe(message("X".repeat(64 * 1024)));
  assert.ok(h.b["pending"].get("1")!.chars <= 8 + 8192);
  h.tick(100);
  assert.equal(h.outputs[0]?.text, "result: [credential hidden]\n\n[output truncated]");
});

test("maxBufferChars counts all segments and forces bounded batches, even with running tools", t => {
  const h = buffer(t, { ...fast, maxBufferChars: 10 });
  h.observe(tool("running", "running")); h.observe(message("123456")); h.observe(usage);
  h.observe(message("78901")); assert.equal(h.outputs[0]?.text, "123456\n\n78901");
  assert.equal(h.b["pending"].size, 0);
  h.observe(message("next batch")); h.observe(message("!"));
  assert.equal(h.outputs[1]?.text, "next batch!"); h.tick(1000); assert.equal(h.outputs.length, 2);
});
test("real settlement timers are unref'd", () => {
  const b = new AsyncOutputBuffer({ onOutput: () => assert.fail("must not flush") });
  try {
    b.observe("1", "s", message("pending"));
    assert.equal(b["pending"].get("1")!.timer!.hasRef(), false);
  } finally { b.dispose(); }
});
test("flush clears state before reentrant output callbacks", () => {
  const outputs: string[] = [];
  const b = new AsyncOutputBuffer({ onOutput: (chat, session, value) => {
    outputs.push(value);
    if (value === "first") { b.observe(chat, session, message("second")); b.flush(chat); }
  } });
  b.observe("1", "s", message("first")); b.flush("1"); b.dispose();
  assert.deepEqual(outputs, ["first", "second"]);
});

const asyncEvents = (h: ReturnType<typeof setup>) => h.events.filter(e => e.kind === "async-output");
async function finish(h: ReturnType<typeof setup>) {
  await h.client["request"]("test/finish", { sessionId: h.manager.snapshot("1").state.activeSessionId }).promise;
  await until(() => !h.manager.snapshot("1").turn);
}
async function idle(h: ReturnType<typeof mockTelegram>) {
  await h.startHeldTurn(); await finish(h);
  await until(() => h.calls.some(c => c.method === "editMessageText"));
  h.calls.length = 0;
}

test("post-turn output settles into Telegram with 4096 splitting and safe HTML, without a new prompt", async t => {
  const h = mockTelegram(t, {}, "normal", { asyncOutput: fast }); await idle(h);
  const value = "<unsafe> & `code`\n\n" + "a".repeat(9000);
  await emitUpdate(h, message(value));
  await until(() => sends(h).length === splitText(value).length);
  assert.deepEqual(sends(h).map(c => c.payload.text), splitText(value).map(toSafeHtml));
  assert.ok(sends(h).every(c => c.payload.parse_mode === "HTML"));
  assert.ok(splitText(value).every(c => c.length <= 4096));
  assert.equal(h.sent.filter(f => f.method === "session/prompt").length, 1);
  assert.equal(h.manager.snapshot("1").turn, undefined);
});
test("async output prepares all adaptive table layouts before splitting and preserves Markdown", async t => {
  const h = mockTelegram(t, {}, "normal", { asyncOutput: fast }); await idle(h);
  const values = [
    "# Result\n\nKey|Value\n---|---\nModel|agy",
    "Name|CPU|RAM\n---|---|---\n本机|8|16G",
    "Name|Description|URL\n---|---|---\nAlpha|" + "long explanation ".repeat(4) + "|[docs](https://example.com)",
    "Name|Description|URL\n---|---|---\n" + Array.from({ length: 150 }, (_, i) => "Item" + i + "|" + "中文🙂".repeat(20) + "|[docs](https://example.com)").join("\n"),
  ];
  for (const value of values) {
    h.calls.length = 0;
    const chunks = splitText(renderTables(value));
    await emitUpdate(h, message(value));
    await until(() => sends(h).length === chunks.length);
    assert.deepEqual(sends(h).map(c => c.payload.text), chunks.map(toSafeHtml));
    assert.ok(sends(h).every(c => c.payload.parse_mode === "HTML"));
    assert.ok(chunks.every(c => c.length <= 4096 && c.isWellFormed()));
  }
  assert.equal(sends(h).map(c => c.payload.text).join("").match(/<b>Item\d+<\/b>/g)?.length, 150);
});
test("async parse failure falls back to the prepared table, not the original pipes", async t => {
  const h = mockTelegram(t, {}, "normal", { asyncOutput: fast }); await idle(h);
  h.ui.bot.api.config.use(async (prev, method, payload, signal) => {
    if (method === "sendMessage" && (payload as { parse_mode?: string }).parse_mode === "HTML")
      return { ok: false, error_code: 400, description: "can't parse entities" };
    return prev(method, payload, signal);
  });
  await emitUpdate(h, message("Key|Value\n---|---\nA|**B**"));
  await until(() => sends(h).length === 1);
  assert.equal(sends(h)[0]!.payload.text, "• A：**B**");
  assert.equal(sends(h)[0]!.payload.parse_mode, undefined);
});
test("multi-step wakeup waits for tools, throttles typing and sends one complete segmented result", async t => {
  const h = mockTelegram(t, {}, "normal", { asyncOutput: { ...fast, typingIntervalMs: 1000 }, stallRecoveryEnabled: true, stallTimeoutMs: 1000 });
  await idle(h);
  await emitUpdate(h, thought("thinking")); await emitUpdate(h, message("stage one"));
  await emitUpdate(h, { ...tool("background", "running"), sessionUpdate: "tool_call" });
  await emitUpdate(h, usage); await sleep(120);
  assert.equal(sends(h).length, 0);
  assert.equal(h.calls.filter(c => c.method === "sendChatAction" && c.payload.action === "typing").length, 1);
  await emitUpdate(h, tool("background", "completed")); await emitUpdate(h, message("stage two")); await emitUpdate(h, usage);
  await until(() => sends(h).length === 1);
  assert.equal(sends(h)[0]?.payload.text, "stage one\n\nstage two");
  assert.equal(h.manager["watch"]["entries"].size, 0);
  assert.equal(h.client.sessions.turns.size, 0);
  assert.equal(h.events.some(e => e.kind === "notice"), false);
});
for (const locale of ["en", "zh"] as const) test("async files use safe validation, strip directives and localize file-only summary: " + locale, async t => {
  const h = mockTelegram(t, {}, "normal", { asyncOutput: fast, locale });
  await h.manager.ensureSession("1"); h.manager.setLocale("1", locale);
  for (const name of ["image.png", "report.pdf", "voice.mp3", "private.key"]) writeFileSync(resolve(h.cwd, name), "offline fixture bytes");
  const logs: string[] = []; t.mock.method(console, "log", (value: unknown) => logs.push(String(value)));
  await emitUpdate(h, message("[[send-file: image.png]]\n[[send-file: private.key]]\n[[send-file: report.pdf]]\n[[send-file: voice.mp3]]"));
  await until(() => h.calls.some(c => c.method === "sendAudio"));
  assert.equal(sends(h)[0]?.payload.text, text(locale, "outboundCompleted", { count: 4 }));
  assert.deepEqual(h.calls.filter(c => /sendPhoto|sendDocument|sendAudio/.test(c.method)).map(c => c.method), ["sendPhoto", "sendDocument", "sendAudio"]);
  assert.ok(sends(h).some(c => String(c.payload.text).includes(text(locale, "outboundBlocked"))));
  assert.ok(sends(h).every(c => !String(c.payload.text).includes("send-file")));
  assert.ok(logs.length > 0); assert.ok(logs.every(line => Object.keys(JSON.parse(line)).sort().join() === "event,time"));
  assert.ok(logs.every(line => !line.includes(h.cwd) && !line.includes("private.key") && !line.includes("fixture bytes")));
  h.calls.length = 0;
  await emitUpdate(h, message("Result <safe>\n[[send-file: report.pdf]]"));
  await until(() => h.calls.some(c => c.method === "sendDocument"));
  assert.equal(sends(h)[0]?.payload.text, "Result &lt;safe&gt;\n");
});
test("late ordinary-turn message/thought/tool echoes, user input and metadata do not push or block new output", async t => {
  const h = mockTelegram(t, {}, "normal", { asyncOutput: fast });
  await h.startHeldTurn();
  await emitUpdate(h, message("original", "old-message")); await emitUpdate(h, thought("old", "old-thought"));
  await emitUpdate(h, tool("old-tool", "completed")); await finish(h);
  await until(() => h.calls.some(c => c.method === "editMessageText")); h.calls.length = 0;
  await emitUpdate(h, message("echo", "old-message")); await emitUpdate(h, thought("echo", "old-thought"));
  await emitUpdate(h, tool("old-tool", "running"));
  for (const sessionUpdate of ["user_message_chunk", "user_thought_chunk", "available_commands_update", "config_option_update", "usage_update"])
    await emitUpdate(h, { ...message("not output"), sessionUpdate });
  await emitUpdate(h, thought("thinking only")); await sleep(120);
  assert.equal(sends(h).length, 0); assert.equal(asyncEvents(h).length, 0);
  await emitUpdate(h, message("fresh")); await until(() => sends(h).length === 1);
  assert.equal(sends(h)[0]?.payload.text, "fresh");
});
test("new/resume history and preference replay are never async output; loaded becomes true afterwards", async t => {
  const h = mockTelegram(t, {}, "async-history", { asyncOutput: fast });
  await h.manager.ensureSession("1");
  await h.manager.setConfig("1", "model", "carbon"); // This explicit live operation is not history replay.
  h.manager["asyncOutput"].resetSession("1"); h.calls.length = 0;
  await h.manager.resumeSession("1", { sessionId: "historical", cwd: h.cwd });
  await sleep(150);
  assert.equal(h.manager.snapshot("1").loaded, true);
  assert.equal(asyncEvents(h).length, 0); assert.equal(sends(h).length, 0);
  await emitUpdate(h, message("live")); await until(() => sends(h).length === 1);
  assert.equal(sends(h)[0]?.payload.text, "live");
});
for (const action of ["prompt", "new", "resume", "disconnect"] as const) test("pending async text flushes before lifecycle boundary: " + action, async t => {
  const h = mockTelegram(t, {}, "normal", { asyncOutput: { textSettleMs: 60_000 } });
  await h.manager.ensureSession("1");
  const oldSession = h.manager.snapshot("1").state.activeSessionId!;
  await emitUpdate(h, message("pending " + action));
  assert.equal(asyncEvents(h).length, 0);
  if (action === "prompt") await h.manager.prompt("1", "silent-hold");
  if (action === "new") await h.manager.newSession("1", h.other);
  if (action === "resume") await h.manager.resumeSession("1", { sessionId: "history", cwd: h.other });
  if (action === "disconnect") await h.client.forceReset("test");
  await until(() => sends(h).some(c => c.payload.text === "pending " + action));
  assert.equal(asyncEvents(h).length, 1); assert.equal(h.manager["asyncOutput"]["pending"].size, 0);
  if (action === "prompt") {
    const kinds = h.events.map(e => e.kind);
    assert.ok(kinds.indexOf("async-output") < kinds.indexOf("turn-start"));
    assert.equal(sends(h)[0]?.payload.text, "pending prompt");
    assert.equal(h.manager.snapshot("1").turn?.currentSegmentText, "");
  } else {
    assert.equal(h.manager["asyncOutput"]["sessions"].size, 0);
    if (action !== "disconnect") {
      await h.client["request"]("test/update", { sessionId: oldSession, update: message("closed session echo") }).promise;
      assert.equal(asyncEvents(h).length, 1);
    }
  }
});
test("dispose drops unsettled output and ignores all later notifications", async t => {
  const h = mockTelegram(t, {}, "normal", { asyncOutput: fast }); await h.manager.ensureSession("1");
  await emitUpdate(h, message("discard on shutdown"));
  await h.manager.dispose(); const count = h.calls.length; await sleep(150);
  assert.equal(h.calls.length, count); assert.equal(sends(h).length, 0);
  assert.equal(h.manager["asyncOutput"]["pending"].size, 0);
  assert.equal(h.manager["asyncOutput"]["sessions"].size, 0);
});
test("max buffer flushes are serialized, controls stay responsive and original cwd survives switching", async t => {
  const h = mockTelegram(t, {}, "normal", { asyncOutput: { textSettleMs: 60_000, maxBufferChars: 8 } });
  await h.manager.ensureSession("1"); writeFileSync(resolve(h.cwd, "report.pdf"), "original workspace");
  const prepared: string[] = [], prepare = h.manager.prepareOutboundFile.bind(h.manager);
  t.mock.method(h.manager, "prepareOutboundFile", (...args: Parameters<typeof prepare>) => {
    const file = prepare(...args); prepared.push(file.data.toString()); return file;
  });
  let entered = false, release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; }); t.after(() => release());
  h.ui.bot.api.config.use(async (prev, method, payload, signal) => {
    if (method === "sendMessage" && !entered) { entered = true; await gate; }
    return prev(method, payload, signal);
  });
  await emitUpdate(h, message("first batch\n[[send-file: report.pdf]]")); await until(() => entered);
  await emitUpdate(h, message("second batch"));
  await h.manager.newSession("1", h.other); // Does not await Telegram.
  await h.manager.prompt("1", "silent-hold");
  assert.equal(sends(h).length, 0); assert.ok(h.manager.snapshot("1").turn);
  release();
  await until(() => sends(h).some(c => c.payload.text === "second batch"));
  await h.ui.dispose();
  assert.deepEqual(sends(h).slice(0, 2).map(c => c.payload.text), ["first batch\n", "second batch"]);
  assert.deepEqual(prepared, ["original workspace"]);
  assert.equal(h.calls.filter(c => c.method === "sendDocument").length, 1);
});
test("another chat can push while resume is opening; replay and closing-session updates stay quarantined", async t => {
  const h = setup(t, { mode: "async-history", asyncOutput: fast });
  await h.manager.ensureSession("1");
  let entered = false, release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; }); t.after(() => release());
  const resume = h.client.resumeSession.bind(h.client);
  t.mock.method(h.client, "resumeSession", async (...args: Parameters<typeof resume>) => {
    const result = await resume(...args); entered = true; await gate; return result;
  });
  const opening = h.manager.resumeSession("2", { sessionId: "other-history", cwd: h.cwd });
  await until(() => entered);
  assert.equal(h.manager["events"]["openingSessions"], 1); assert.equal(h.manager.snapshot("2").loaded, false);
  await emitUpdate(h, message("chat one live"));
  await until(() => asyncEvents(h).length === 1);
  assert.equal(asyncEvents(h)[0]?.chatKey, "1");
  release(); await opening;
  assert.equal(h.manager.snapshot("2").contextUsage?.used, 20);
  const close = h.client.closeSession.bind(h.client);
  t.mock.method(h.client, "closeSession", async (id: string) => {
    await h.client["request"]("test/update", { sessionId: id, update: message("late close echo") }).promise;
    await close(id);
  });
  await h.manager.newSession("1"); await sleep(120);
  assert.deepEqual(asyncEvents(h).map(e => e.text), ["chat one live"]);
});
test("slow async Telegram delivery does not block /send, /new, /resume or a new user prompt", { timeout: 8000 }, async t => {
  const h = mockTelegram(t, {}, "normal", { asyncOutput: { maxBufferChars: 1 } });
  await h.manager.ensureSession("1"); writeFileSync(resolve(h.cwd, "manual.pdf"), "manual file");
  let entered = false, release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; }); t.after(() => release());
  h.ui.bot.api.config.use(async (prev, method, payload, signal) => {
    if (method === "sendMessage" && !entered) { entered = true; await gate; }
    return prev(method, payload, signal);
  });
  try {
    await emitUpdate(h, message("slow output")); await until(() => entered);
    await h.message("/send manual.pdf");
    assert.ok(h.calls.some(c => c.method === "sendDocument"));
    await h.message("/new"); await h.message("/resume history-1"); await h.startHeldTurn();
    assert.equal(h.manager.snapshot("1").turn?.sessionId, "history-1");
    assert.ok(!sends(h).some(c => c.payload.text === "slow output"));
  } finally { release(); }
  await until(() => sends(h).some(c => c.payload.text === "slow output"));
});
test("async activity does not suspend or rearm an existing Recovery backoff", async t => {
  const h = setup(t, { asyncOutput: fast, stallRecoveryEnabled: true, stallTimeoutMs: 1000, stallBackoffBaseMs: 60_000 });
  await h.manager.prompt("1", "silent-hold");
  const watch = h.manager["watch"]; let now = Date.now(); watch["now"] = () => now;
  const chain = h.client.sessions.turns.values().next().value!.recovery!;
  chain.tick(now + 1100); await until(() => !!chain["wake"]);
  const timer = chain["wake"];
  await emitUpdate(h, tool("async-work", "running")); await emitUpdate(h, message("async result"));
  await emitUpdate(h, tool("async-work", "completed")); await emitUpdate(h, usage);
  assert.equal(chain["wake"], timer);
  assert.equal(watch["entries"].size, 1); // still the same logical prompt
  assert.equal(h.sent.filter(f => f.method === "session/prompt").length, 1);
});
test("async HTML parse fallback, typing failure and failed delivery do not poison the next output", async t => {
  const h = mockTelegram(t, {}, "normal", { asyncOutput: { maxBufferChars: 1 } }); await h.manager.ensureSession("1");
  let rejected = false;
  h.ui.bot.api.config.use(async (prev, method, payload, signal) => {
    if (method === "sendChatAction") throw new Error("offline failure");
    const p = payload as { text?: string; parse_mode?: string };
    if (method === "sendMessage" && p.text === "bad") return { ok: false, error_code: 403, description: "offline forbidden" };
    if (method === "sendMessage" && p.parse_mode === "HTML" && !rejected) {
      rejected = true; return { ok: false, error_code: 400, description: "can't parse entities" };
    }
    return prev(method, payload, signal);
  });
  await emitUpdate(h, thought("typing fails silently"));
  await emitUpdate(h, message("<fallback>")); await emitUpdate(h, message("bad")); await emitUpdate(h, message("good"));
  await until(() => sends(h).length === 2);
  assert.deepEqual(sends(h).map(c => [c.payload.text, c.payload.parse_mode]), [["<fallback>", undefined], ["good", "HTML"]]);
});
