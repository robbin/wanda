import test from "node:test";
import assert from "node:assert/strict";
import type { SteerResult } from "../src/backend/types.js";
import { scanHistory } from "../src/bridge/memory/history.js";
import { TurnTracker } from "../src/bridge/session/turn-tracker.js";
import { t as text } from "../src/i18n.js";
import { formatFinalReply, formatPreview } from "../src/telegram/progress-format.js";
import { ProgressRenderer } from "../src/telegram/progress-renderer.js";
import { resolveTelegramReaction, TELEGRAM_REACTION_EMOJIS } from "../src/telegram/reactions.js";
import { deferred, until } from "./fixture-helpers.js";
import { emitUpdate, mockTelegram, sends } from "./telegram-helpers.js";

const directive = "[[react:❤️]]";
function makeTurn(body = directive) {
  const turn = new TurnTracker(() => {}, () => {}).register("s", 1);
  turn.currentSegmentText = body;
  return turn;
}

test("Telegram native spellings round-trip and selectors and skin tones are removed only after validation", () => {
  assert.equal(new Set(TELEGRAM_REACTION_EMOJIS).size, 68);
  for (const emoji of TELEGRAM_REACTION_EMOJIS) assert.equal(resolveTelegramReaction(emoji), emoji);
  for (const [emoji, expected] of [
    ["❤️", "❤"], ["❤️‍🔥", "❤‍🔥"], ["🕊️", "🕊"], ["✍️", "✍"], ["☃️", "☃"], ["🤷‍♂️", "🤷‍♂"], ["🤷‍♀️", "🤷‍♀"],
    ["🍾", "🍾"], ["🎄", "🎄"], ["🤩", "🤩"], ["😎", "😎"], ["🫡", "🫡"],
    ["👍🏻", "👍"], ["👏🏽", "👏"], ["🙏🏼", "🙏"], ["👌🏾", "👌"], ["🤷🏽‍♀️", "🤷‍♀"], ["👨🏽‍💻", "👨‍💻"],
  ] as const) assert.equal(resolveTelegramReaction(emoji), expected, emoji);
  // The saluting face is not a Unicode emoji modifier base.
  for (const emoji of ["🫡🏻", "👍\uFE0F", "❤️\uFE0F", "❤\uFE0E", "\uFE0F❤", "👍🏻🏻", "👍👍", "", "a", "🥑", "🖕", "🖕🏽", "🤬", "🤮", "💩", "🤡"])
    assert.equal(resolveTelegramReaction(emoji), undefined, emoji);
});

test("semantic fallbacks cover celebrations, affection, daily life, humor, work and empathy", () => {
  for (const [target, sources] of [
    ["🎉", "🧧 🎆 🎇 🎊 🎂 🍰 🥳 🎈 🎁 🏮 🧨"], ["🍾", "🥂 🍻"],
    ["❤", "🫶 🫶🏾 💕 💖 💗 💓 💞 💝 ♥️ 🤍 🧡 💛 💚 💙 💜"], ["🥰", "🌸 🌺 🌷 🌹 🌻 💐 🌼"],
    ["🤗", "☕ 🍵 🫖 🧋 🫂 🥹 ☺️ 😊 😌 🌙 ☀️ 🌈 🍀 🌱"], ["🤩", "✨ 🌟 ⭐"],
    ["🤣", "😂 😄 😃 😀 😆"], ["😁", "😅 😉 😜 😋"], ["🙈", "🤭 🫣"],
    ["🔥", "💪 💪🏽 🚀 🎯"], ["👏", "🙌 ✅"], ["🏆", "🥇 🏅 👑"],
    ["🤔", "🧐 💡 📌"], ["✍", "📝 📚"], ["👨‍💻", "💻 👩‍💻 👩🏽‍💻"], ["😢", "😔 😞 😟 😮‍💨 🌧️"], ["😴", "😪"],
  ] as const) {
    assert.ok(TELEGRAM_REACTION_EMOJIS.includes(target));
    for (const emoji of sources.split(" ")) assert.equal(resolveTelegramReaction(emoji), target, emoji);
  }
});

test("streaming hides partial and complete reaction lines, but keeps inline and fenced examples", () => {
  for (const tail of ["[[", "[[r", "[[rea", "[[REACT:", "[[reac[credential hidden]", "[[react: 👍[credential hidden]",
    "[[react:👍]", "[[react:bad]]", directive]) {
    assert.equal(formatPreview(makeTurn("Answer\n  " + tail)), "Answer\n", tail);
  }
  for (const example of ["text " + directive, "~~~~\n~~~\n[[react:👍", "```md\n" + directive + "\n```", "````\n```\n[[react:"]) {
    assert.equal(formatPreview(makeTurn(example)), example);
  }
});

test("final formatting separates a native reaction from the body, suppresses pure footers and hides invalid values", () => {
  const only = formatFinalReply(makeTurn(), "completed", "en", "footer");
  assert.equal(only.reaction, "❤️"); assert.equal(only.reactionOnly, true);
  assert.equal(only.outbound?.text, ""); assert.equal(only.single?.plain, "❤️");
  const mixed = formatFinalReply(makeTurn(directive + "\nHello"), "completed", "en", "footer");
  assert.equal(mixed.reaction, "❤️"); assert.equal(mixed.reactionOnly, false);
  assert.equal(mixed.single?.plain, "Hello\n\nfooter");
  for (const reply of [formatFinalReply(makeTurn("[[react:private]]"), "completed", "en"),
    formatFinalReply(makeTurn(), "completed", "en", undefined, "review"),
    formatFinalReply({ ...makeTurn(), brainWriteReceiptsOverflow: true }, "completed", "en")]) {
    assert.equal(reply.reaction, undefined); assert.equal(reply.reactionOnly, false);
    assert.equal(reply.single?.plain, text("en", "completed"));
  }
  for (const outcome of ["failed", "cancelled"] as const) {
    const reply = formatFinalReply(makeTurn(directive + "\n[[send-file:inert]]"), outcome, "en");
    assert.equal(reply.reaction, undefined); assert.equal(reply.outbound, undefined);
    assert.equal(reply.single?.plain, text("en", outcome) + "\n\n[[send-file:inert]]");
  }
});

test("renderer waits for the last chunk before a best-effort reaction and finishes only once", async () => {
  const turn = makeTurn(directive + "\n" + "a".repeat(5000));
  const calls: string[] = [];
  const renderer = new ProgressRenderer({
    send: async body => calls.push(body), edit: async () => assert.fail(), delete: async () => true,
    react: async emoji => { calls.push(emoji); throw new Error("unsupported"); },
  }, turn);
  await renderer.finish(turn, "completed"); await renderer.finish(turn, "completed");
  assert.equal(calls.length, 4);
  assert.equal(calls[0], text("en", "processing"));
  assert.equal(calls.slice(1, -1).join(""), "a".repeat(5000));
  assert.equal(calls.at(-1), "❤️");
});

test("renderer never sends a reaction or fallback after cancellation or shutdown", async () => {
  for (const shutdown of [false, true]) {
    const turn = makeTurn(), stop = new AbortController(), calls: string[] = [];
    const renderer = new ProgressRenderer({
      send: async body => calls.push(body), edit: async (_, body) => { calls.push(body); },
      react: async emoji => { calls.push(emoji); return true; },
    }, turn, 1500, "en", 0, Date.now, stop.signal);
    if (shutdown) stop.abort();
    await renderer.finish(turn, shutdown ? "completed" : "cancelled");
    assert.deepEqual(calls, [text("en", "processing"), ...(shutdown ? [] : [text("en", "cancelled")])]);
  }
});

type Harness = ReturnType<typeof mockTelegram>;
const calls = (h: Harness, method: string) => h.calls.filter(c => c.method === method);
const reactions = (h: Harness) => calls(h, "setMessageReaction");
const edits = (h: Harness) => calls(h, "editMessageText");
async function finish(h: Harness, body = directive, key = "1") {
  await emitUpdate(h, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: body } }, key);
  await h.client["request"]("test/finish", { sessionId: h.manager.snapshot(key).state.activeSessionId }).promise;
  await until(() => !h.manager.snapshot(key).turn);
}

test("a native reaction targets the incoming topic message, then removes only its processing ack", async t => {
  const h = mockTelegram(t);
  await h.media({ message_id: 57, text: "silent-hold" }, 1, "private", 9);
  await until(() => h.manager.snapshot("1:9").turn);
  await finish(h, directive, "1:9");
  await until(() => calls(h, "deleteMessage").length > 0 && !h.ui.outputQueueStats().pending);
  assert.deepEqual(reactions(h).map(c => c.payload), [{ chat_id: "1", message_id: 57, reaction: [{ type: "emoji", emoji: "❤" }] }]);
  assert.deepEqual(calls(h, "deleteMessage").map(c => c.payload.message_id), [sends(h)[0]!.resultId]);
  assert.ok(h.calls.indexOf(reactions(h)[0]!) < h.calls.indexOf(calls(h, "deleteMessage")[0]!));
  assert.equal(edits(h).length, 0); assert.equal(sends(h).length, 1);
});

for (const [emoji, body] of [["🥑", ""], ["🥑", "Hello"], ["🖕", "Hello"], ["💩", "Hello"]] as const)
  test(`no native request for ${emoji}: ${body ? "deliver only the body" : "fall back to the original emoji"}`, async t => {
    const h = mockTelegram(t);
    h.manager.setFooterEnabled("1", false);
    await h.startHeldTurn();
    await finish(h, `[[react:${emoji}]]\n${body}`);
    await until(() => edits(h).length && !h.ui.outputQueueStats().pending);
    assert.equal(reactions(h).length, 0);
    assert.equal(calls(h, "deleteMessage").length, 0);
    assert.equal(sends(h).length, 1);
    assert.deepEqual(edits(h).map(c => c.payload.text), [body || emoji]);
  });

test("a rejected semantic fallback preserves the original pure emoji in text and history", async t => {
  const h = mockTelegram(t, {}, "normal", { api: method => {
    if (method === "setMessageReaction") throw new Error("unsupported");
  } });
  await h.startHeldTurn(); await finish(h, "[[react:🧧]]");
  await until(() => edits(h).length && !h.ui.outputQueueStats().pending);
  assert.deepEqual(reactions(h).map(c => c.payload.reaction), [[{ type: "emoji", emoji: "🎉" }]]);
  assert.deepEqual(edits(h).map(c => c.payload.text), ["🧧"]);
  const row = scanHistory(h.manager.memoryOptions()).rows.find(r => r.role === "assistant")!;
  assert.equal(row.text, "🧧"); assert.equal(row.reaction, "🧧"); assert.equal(row.reactionOnly, true);
});

for (const scenario of ["completed read", "unsettled read", "write"] as const)
  test(`mixed Telegram replies and history agree after a ${scenario}`, async t => {
    const h = mockTelegram(t);
    h.manager.setFooterEnabled("1", false);
    await h.startHeldTurn();
    await emitUpdate(h, { sessionUpdate: "tool_call", toolCallId: "first", status: "completed", name: scenario === "write" ? "write_file" : "view_file" });
    if (scenario === "unsettled read")
      await emitUpdate(h, { sessionUpdate: "tool_call", toolCallId: "pending", status: "in_progress", name: "view_file" });
    await finish(h, "[[react:☕]]\nGood morning!");
    await until(() => edits(h).some(c => c.payload.text === "Good morning!") && !h.ui.outputQueueStats().pending);
    const eligible = scenario === "completed read";
    assert.deepEqual(reactions(h).map(c => c.payload.reaction), eligible ? [[{ type: "emoji", emoji: "🤗" }]] : []);
    if (eligible) assert.ok(h.calls.indexOf(edits(h).at(-1)!) < h.calls.indexOf(reactions(h)[0]!));
    const row = scanHistory(h.manager.memoryOptions()).rows.find(r => r.role === "assistant")!;
    assert.equal(row.text, "Good morning!");
    assert.equal(row.reaction, eligible ? "☕" : undefined);
    assert.equal(row.reactionTarget, eligible ? h.events.find(e => e.kind === "turn-end")!.userArchiveId : undefined);
  });

test("default-ignorable marks after a read deliver only completion status, not a native reaction", async t => {
  const h = mockTelegram(t);
  h.manager.setFooterEnabled("1", false);
  for (const suffix of ["\u034F", "\uFE0F"]) {
    const before = edits(h).length;
    await h.startHeldTurn();
    await emitUpdate(h, { sessionUpdate: "tool_call", toolCallId: "read", name: "view_file", status: "completed" });
    await finish(h, "[[react:👍]]\n" + suffix);
    await until(() => edits(h).length > before && !h.ui.outputQueueStats().pending);
    assert.equal(reactions(h).length, 0);
    assert.equal(edits(h).at(-1)?.payload.text, text("zh", "completed"));
  }
});

test("a pending steer blocks reactions on the original message before acknowledgement", async t => {
  const h = mockTelegram(t);
  const ack = deferred<SteerResult>(), steer = t.mock.fn(() => ack.promise);
  Object.assign(h.client, { steer });
  h.manager.setFooterEnabled("1", false);
  await h.startHeldTurn();
  await h.message("second input");
  await until(() => steer.mock.callCount() === 1);
  const submission = h.manager["controls"].queues.get("1");
  assert.ok(submission);
  try {
    await finish(h);
    const end = h.events.find(e => e.kind === "turn-end")!;
    assert.equal(end.outcome, "completed");
    assert.equal(end.turn.steerCount, 0); assert.equal(end.turn.steerAttempted, true);
    await until(() => h.calls.some(c => c.payload.text === text("zh", "completed")));
    assert.equal(reactions(h).length, 0);
    assert.deepEqual(scanHistory(h.manager.memoryOptions()).rows.filter(row => row.role === "assistant"), []);
  } finally { ack.resolve({ status: "delivered", disposition: "queued" }); }
  await submission;
  assert.ok(scanHistory(h.manager.memoryOptions()).rows.some(row => row.text === "second input"));
  assert.equal(reactions(h).length, 0);
});

test("a new turn owns its target even when the previous renderer is still delivering", async t => {
  const gate = deferred();
  const h = mockTelegram(t, {}, "normal", { api: method => method === "editMessageText" ? gate.promise : undefined });
  await h.startHeldTurn(); await finish(h, "first");
  await until(() => edits(h).length);
  await h.media({ message_id: 91, text: "silent-hold" });
  await until(() => h.manager.snapshot("1").turn);
  gate.resolve();
  await finish(h);
  await until(() => reactions(h).length);
  assert.deepEqual(reactions(h).map(c => c.payload.message_id), [91]);
});

test("shutdown cancels an in-flight native reaction without deleting or editing the placeholder", async t => {
  let signal: AbortSignal | undefined;
  const h = mockTelegram(t, {}, "normal", { api: (method, _, input) => {
    if (method === "setMessageReaction") { signal = input; return new Promise(() => {}); }
  } });
  await h.startHeldTurn(); await finish(h); await until(() => !!signal);
  h.ui.abortPendingOperations();
  await until(() => !h.ui.outputQueueStats().pending);
  assert.ok(signal?.aborted);
  assert.equal(calls(h, "deleteMessage").length, 0); assert.equal(edits(h).length, 0);
});

for (const fail of ["setMessageReaction", "deleteMessage"]) test(`${fail} failure edits the placeholder to one emoji without retry`, async t => {
  const h = mockTelegram(t, {}, "normal", { api: method => {
    if (method === fail) throw { error_code: 429, parameters: { retry_after: 30 } };
  } });
  h.manager.setFooterEnabled("1", true);
  await h.startHeldTurn(); await finish(h);
  await until(() => edits(h).length > 0);
  assert.equal(reactions(h).length, 1);
  assert.equal(calls(h, "deleteMessage").length, Number(fail === "deleteMessage"));
  assert.deepEqual(edits(h).map(c => [c.payload.message_id, c.payload.text]), [[sends(h)[0]!.resultId, "❤️"]]);
  assert.equal(sends(h).length, 1);
});

test("a non-cooperative reaction request times out after two seconds and releases the output queue", async t => {
  let signal: AbortSignal | undefined;
  const h = mockTelegram(t, {}, "normal", { api: (method, _, input) => {
    if (method === "setMessageReaction") { signal = input; return new Promise(() => {}); }
  } });
  await h.startHeldTurn();
  const timeout = t.mock.method(AbortSignal, "timeout");
  await finish(h);
  await until(() => edits(h).length && !h.ui.outputQueueStats().pending);
  assert.ok(timeout.mock.calls.some(c => c.arguments[0] === 2000));
  assert.ok(signal?.aborted); assert.equal(reactions(h).length, 1);
  assert.equal(edits(h)[0]!.payload.text, "❤️");
});

test("mixed replies finish delivering text before reacting; a failed reaction never replaces the text", async t => {
  const gate = deferred();
  const h = mockTelegram(t, {}, "normal", { api: method => {
    if (method === "editMessageText") return gate.promise;
    if (method === "setMessageReaction") throw new Error("not allowed");
  } });
  await h.startHeldTurn(); await finish(h, directive + "\nHello");
  await until(() => edits(h).length);
  assert.equal(reactions(h).length, 0);
  gate.resolve(); await until(() => reactions(h).length && !h.ui.outputQueueStats().pending);
  assert.equal(edits(h).length, 1);
  assert.match(String(edits(h)[0]!.payload.text), /^Hello\n\n<i>[^<]+<\/i>$/);
  assert.equal(sends(h).length, 1); assert.equal(calls(h, "deleteMessage").length, 0);
});

for (const input of ["batch", "album", "missing", "no inbound"] as const) test(`${input}: no ambiguous native target`, async t => {
  const h = mockTelegram(t, {}, "normal", { messageBatchMs: 35, albumDebounceMs: 35 });
  if (input === "batch") {
    const submit = h.manager.submitBatch.bind(h.manager);
    t.mock.method(h.manager, "submitBatch", (key: string, batch: Parameters<typeof submit>[1]) => submit(key, { ...batch, text: "silent-hold" }));
    await h.message("one"); await h.message("two");
  } else if (input === "album") await h.media({ text: "silent-hold", media_group_id: "album" });
  else if (input === "missing") await h.media({ text: "silent-hold", message_id: undefined });
  else await h.manager.prompt("1", "silent-hold");
  await until(() => h.manager.snapshot("1").turn); await finish(h);
  await until(() => h.calls.some(c => c.payload.text === "❤️"));
  assert.equal(reactions(h).length, 0);
});

for (const action of ["delete topic", "shutdown"]) test(`${action} while text is in flight suppresses the trailing reaction`, async t => {
  const gate = deferred();
  let signal: AbortSignal | undefined;
  const h = mockTelegram(t, {}, "normal", { api: (method, _, input) => {
    if (method === "editMessageText") { signal = input; return gate.promise; }
  } });
  await h.startHeldTurn("silent-hold", 7); await finish(h, directive + "\nDone", "1:7");
  await until(() => !!signal);
  if (action === "shutdown") h.ui.abortPendingOperations();
  else h.manager["emit"]({ kind: "chat-deleted", chatKey: "1:7" });
  gate.resolve(); await until(() => !h.ui.outputQueueStats().pending);
  assert.ok(signal?.aborted); assert.equal(reactions(h).length, 0);
});

test("only a short standard sticker emoji becomes ordinary input; no pack, download, command or question routing", async t => {
  const h = mockTelegram(t);
  const native = t.mock.method(h.manager, "nativeCommand"), answer = t.mock.method(h.manager, "answerQuestionText");
  const submit = t.mock.method(h.manager, "submitBatch", async (..._args: Parameters<typeof h.manager.submitBatch>) => {});
  const accepted = ["❤", "🫡", "👩‍💻", "❤‍🔥", "🤷🏽‍♀", "👩🏽‍💻"];
  for (const emoji of [undefined, "/cancel", "a", "👍👍", "🔥".repeat(20), "👍\uFE0F", ...accepted]) {
    await h.media({ sticker: { emoji, set_name: "private pack", file_id: "unused" } });
  }
  await until(() => submit.mock.callCount() === accepted.length);
  assert.deepEqual(submit.mock.calls.map(c => c.arguments[1].text), accepted);
  assert.equal(calls(h, "getFile").length, 0); assert.equal(native.mock.callCount(), 0); assert.equal(answer.mock.callCount(), 0);
});
