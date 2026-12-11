import test from "node:test";
import assert from "node:assert/strict";
import { setup, until } from "./helpers.js";
import { mockTelegram, elicit } from "./telegram-helpers.js";
import { parseQuestionForm } from "../src/bridge/session/questions.js";
import { Watch } from "../src/bridge/session/watch.js";

const latestQuestion = (h: ReturnType<typeof setup>) => h.events.findLast(e => e.kind === "question")?.question;
const responses = (h: ReturnType<typeof setup>, id: number | string) => h.sent.filter(f => f.id === id && f.result);
const prompts = (h: ReturnType<typeof setup>) => h.sent.filter(f => f.method === "session/prompt");
for (const kind of ["single", "single-oneof"]) test("single-choice form " + kind + " accepts once with chat-bound short buttons", async t => {
  const h = mockTelegram(t);
  await h.message("question:" + kind);
  await until(() => latestQuestion(h)?.messageId);
  const q = latestQuestion(h)!;
  assert.match(q.token, /^[a-f0-9]{8}$/);
  assert.equal(h.manager.snapshot("1").turn?.pendingQuestions.size, 1);
  assert.equal(h.manager["watch"]["entries"].get(q.sessionId)?.busy, true);
  assert.equal(await h.manager.answerQuestion("2", q.token, "0"), "expired");
  await Promise.all([h.callback("q:" + q.token + ":1", q.messageId!), h.callback("q:" + q.token + ":1", q.messageId!)]);
  assert.deepEqual(responses(h, q.request.rpcId).map(f => f.result), [{ action: "accept", content: { choice: "b" } }]);
  assert.ok(h.calls.some(c => c.method === "answerCallbackQuery" && c.payload.text === "该提问已处理或已失效"));
  assert.equal(h.manager.snapshot("1").turn?.pendingQuestions.size ?? 0, 0);
  await until(() => h.calls.some(c => c.method === "editMessageText" && String(c.payload.text).includes("已选择")));
  const view = h.calls.find(c => c.method === "sendMessage" && String(c.payload.text).includes("Fixture question"))!;
  const keyboard = view.payload.reply_markup as { inline_keyboard: Array<Array<{ callback_data: string }>> };
  assert.ok(keyboard.inline_keyboard.flat().every(b => Buffer.byteLength(b.callback_data) <= 64));
});
for (const kind of ["other", "text"]) test("ordinary text fills " + kind + " instead of steering", async t => {
  const h = mockTelegram(t);
  await h.message("question:" + kind); await until(() => latestQuestion(h)?.messageId);
  const q = latestQuestion(h)!;
  if (kind === "text") {
    assert.equal(await h.manager.answerQuestionText("1", ""), true);
    assert.equal(responses(h, q.request.rpcId).length, 0);
  }
  await h.message("my answer");
  assert.deepEqual(responses(h, q.request.rpcId).map(f => f.result), [{ action: "accept", content: { [kind === "other" ? "choice_other" : "answer"]: "my answer" } }]);
  assert.equal(prompts(h).length, 1);
  await until(() => !h.manager.snapshot("1").turn);
});
for (const kind of ["multi", "multi-oneof"]) test("multi-select " + kind + " toggles, enforces limits, deduplicates callbacks and submits", async t => {
  const h = mockTelegram(t);
  await h.message("question:" + kind); await until(() => latestQuestion(h)?.messageId);
  const q = latestQuestion(h)!;
  await h.callback("q:" + q.token + ":submit", q.messageId!);
  assert.equal(responses(h, q.request.rpcId).length, 0); // minItems: 1
  await h.callback("q:" + q.token + ":t:0", q.messageId!, 1, "same-callback");
  await h.callback("q:" + q.token + ":t:0", q.messageId!, 1, "same-callback");
  assert.deepEqual([...q.selected], [0]);
  await h.callback("q:" + q.token + ":t:1", q.messageId!);
  await h.callback("q:" + q.token + ":t:2", q.messageId!);
  await h.callback("q:" + q.token + ":submit", q.messageId!);
  assert.equal(responses(h, q.request.rpcId).length, 0); // maxItems: 2
  await h.callback("q:" + q.token + ":t:0", q.messageId!);
  await until(() => h.calls.some(c => c.method === "editMessageText" && JSON.stringify(c.payload.reply_markup).includes("✅")));
  await Promise.all([h.callback("q:" + q.token + ":submit", q.messageId!), h.callback("q:" + q.token + ":submit", q.messageId!)]);
  assert.deepEqual(responses(h, q.request.rpcId).map(f => f.result), [{ action: "accept", content: { choices: ["b", "c"] } }]);
});
test("cancel button consumes a pending form once and returns action cancel", async t => {
  const h = mockTelegram(t);
  await h.message("question:text"); await until(() => latestQuestion(h)?.messageId);
  const q = latestQuestion(h)!;
  await h.callback("q:" + q.token + ":cancel", q.messageId!);
  await h.callback("q:" + q.token + ":cancel", q.messageId!);
  assert.deepEqual(responses(h, q.request.rpcId).map(f => f.result), [{ action: "cancel" }]);
  assert.deepEqual(q.status, { code: "questionCancelled" });
});
test("/cancel and /new force invalidate form tokens, clear busy and reply cancel while connected", async t => {
  const h = mockTelegram(t);
  for (const command of ["/cancel", "/new force"]) {
    await h.message("question:text"); await until(() => latestQuestion(h)?.messageId && !latestQuestion(h)?.status);
    const q = latestQuestion(h)!;
    await h.message(command);
    assert.deepEqual(responses(h, q.request.rpcId).map(f => f.result), [{ action: "cancel" }]);
    assert.equal(await h.manager.answerQuestion("1", q.token, "cancel"), "expired");
    assert.equal(h.manager.snapshot("1").turn, undefined);
    assert.equal(h.manager["watch"]["entries"].size, 0);
  }
});
test("disconnect invalidates questions without responding on a replacement connection", async t => {
  const h = mockTelegram(t);
  await h.message("question:single"); await until(() => latestQuestion(h)?.messageId);
  const q = latestQuestion(h)!;
  await h.client.forceReset("test_disconnect");
  assert.deepEqual(q.status, { code: "reset" });
  assert.equal(h.manager["watch"]["entries"].size, 0);
  assert.equal(await h.manager.answerQuestion("1", q.token, "0"), "expired");
  await h.manager.ensureSession("1");
  assert.equal(responses(h, q.request.rpcId).length, 0);
  await until(() => h.calls.some(c => c.method === "editMessageText" && String(c.payload.text).includes("连接已重置")));
});
test("turn completion cancels an unanswered form and removes its buttons", async t => {
  const h = mockTelegram(t);
  await h.message("hold");
  const rpcId = await elicit(h, { kind: "text" });
  await until(() => latestQuestion(h)?.messageId);
  const q = latestQuestion(h)!;
  await h.transports[0]!.send({ jsonrpc: "2.0", id: "finish-test", method: "test/finish", params: { sessionId: q.sessionId } });
  await until(() => responses(h, rpcId).length);
  assert.deepEqual(responses(h, rpcId)[0]!.result, { action: "cancel" });
  assert.equal(h.manager.snapshot("1").turn, undefined);
  assert.deepEqual(q.status, { code: "ended" });
});
test("unsupported URL/numeric/wrong-session schemas decline immediately and never mark watch busy", async t => {
  const h = setup(t);
  await h.manager.prompt("1", "hold"); await until(() => h.manager.snapshot("1").turn?.currentSegmentText);
  for (const parameters of [
    { mode: "url" }, { kind: "numeric" }, { sessionId: "foreign" },
    { schema: { type: "object", properties: { items: { type: "array", items: { type: "number" } } } } },
    { schema: { type: "object", properties: { a: { type: "string" }, b: { type: "boolean" } } } },
    { schema: { type: "object", properties: { value: { type: "string", pattern: "[0-9]+" } } } },
  ]) {
    const id = await elicit(h, parameters); await until(() => responses(h, id).length);
    assert.deepEqual(responses(h, id)[0]!.result, { action: "decline" });
    assert.equal(h.manager.snapshot("1").turn?.pendingQuestions.size, 0);
    assert.equal(h.manager["watch"]["entries"].get(h.manager.snapshot("1").state.activeSessionId!)?.busy, false);
  }
  assert.equal(h.events.filter(e => e.kind === "question").length, 0);
  await h.manager.cancel("1");
  const noTurn = await elicit(h); await until(() => responses(h, noTurn).length);
  assert.deepEqual(responses(h, noTurn)[0]!.result, { action: "decline" });
  assert.equal(h.manager["watch"]["entries"].size, 0);
});
test("pending questions suppress quiet notices and released forms restore observation", { timeout: 8000 }, async t => {
  let now = 10000;
  t.mock.method(Date, "now", () => now); t.mock.method(Watch.prototype, "start", () => {});
  const h = setup(t, { quietNoticeMs: 1000 });
  await h.manager.prompt("1", "hold"); await until(() => h.manager.snapshot("1").turn?.currentSegmentText);
  await elicit(h, { kind: "text" });
  const q = latestQuestion(h)!;
  now += 1000; h.manager["watch"].tick();
  assert.equal(h.events.filter(e => e.kind === "notice").length, 0);
  await h.manager.answerQuestionText("1", "answer");
  h.manager["watch"].tick();
  assert.equal(h.events.filter(e => e.kind === "notice").length, 0);
  now += 1000; h.manager["watch"].tick();
  assert.equal(h.events.filter(e => e.kind === "notice").length, 1);
  assert.equal(h.manager.snapshot("1").turn?.pendingQuestions.size, 0);
  assert.equal(responses(h, q.request.rpcId).length, 1);
});
test("question send/cancel race removes the keyboard even when Telegram is slow", async t => {
  const h = mockTelegram(t);
  let unblock!: () => void, waiting = false;
  const gate = new Promise<void>(resolve => { unblock = resolve; });
  h.ui.bot.api.config.use(async (prev, method, payload, signal) => {
    if (method === "sendMessage" && String((payload as { text?: string }).text).includes("Fixture question")) {
      waiting = true; await gate;
    }
    return prev(method, payload, signal);
  });
  try { await h.message("question:text"); await until(() => waiting); await h.message("/cancel"); }
  finally { unblock(); }
  await until(() => h.calls.some(c => c.method === "editMessageText" && String(c.payload.text).includes("提问已失效")));
  const edit = h.calls.find(c => c.method === "editMessageText" && String(c.payload.text).includes("提问已失效"))!;
  assert.deepEqual(edit.payload.reply_markup, { inline_keyboard: [] });
});
test("empty question messages and choice labels still produce valid Telegram cards", async t => {
  const h = mockTelegram(t);
  await h.message("hold");
  const rpcId = await elicit(h, { message: "", schema: { type: "object", properties: { choice: { type: "string", enum: [""] } } } });
  await until(() => latestQuestion(h)?.messageId);
  const q = latestQuestion(h)!;
  const card = h.calls.find(c => c.method === "sendMessage" && String(c.payload.text).includes("Agent 提问"))!;
  assert.ok(card); assert.ok(JSON.stringify(card.payload.reply_markup).includes("空值"));
  await h.callback("q:" + q.token + ":0", q.messageId!);
  assert.deepEqual(responses(h, rpcId)[0]!.result, { action: "accept", content: { choice: "" } });
});
test("form schema validation rejects ambiguous or unsafe fields and preserves choice labels", () => {
  const form = parseQuestionForm({ type: "object", properties: { color: { type: "string", oneOf: [{ const: "red", title: "红色" }] } } });
  assert.deepEqual(form, { kind: "single", field: "color", options: [{ value: "red", label: "红色" }], other: undefined });
  for (const schema of [null, {}, { type: "object", properties: {} },
    JSON.parse('{"type":"object","properties":{"__proto__":{"type":"string"}}}'),
    { type: "object", properties: { a: { type: "string", enum: ["a", "a"] } } },
    { type: "object", properties: { a: { type: "string" }, b: { type: "string" } } },
    { type: "object", properties: { a: { type: "array", items: { enum: ["a"] }, minItems: 2 } } },
  ]) assert.equal(parseQuestionForm(schema), undefined);
});
