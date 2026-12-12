// Preload in an isolated node process only. Keep the actual entry point, lifecycle,
// session manager, Claude transport and Telegram handlers; replace polling and HTTP.
import { Api, Bot } from "grammy";
import { appendFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import assert from "node:assert/strict";

const root = process.env.HOME;
const chat = { id: 9988776655, type: "private" };
const mark = stage => appendFileSync(resolve(root, "stages"), stage + "\n");
Api.prototype.setMyCommands = Api.prototype.deleteMyCommands = async () => true;
Bot.prototype.start = async function () {
  this.botInfo = { id: 42, is_bot: true, first_name: "fixture", username: "fixture_bot" };
  const messages = [], answers = [];
  this.api.config.use(async (_, method, payload) => {
    let result = true;
    if (method === "editMessageText") messages.push({ ...payload });
    if (method === "sendMessage") {
      result = { ...payload, message_id: 100 + messages.length, chat, date: 0 };
      messages.push(result);
    }
    if (method === "answerCallbackQuery") answers.push(payload);
    return { ok: true, result };
  });
  const from = { id: chat.id, is_bot: false, first_name: "Test", language_code: "en" };
  let seq = 0;
  const send = async (text, match) => {
    const before = messages.length;
    await this.handleUpdate({ update_id: ++seq, message: { message_id: seq, chat, from, date: 0, text } });
    for (let n = 0; n < 1000; n++) {
      const reply = messages.slice(before).find(match);
      if (reply) return reply;
      await sleep(10);
    }
    for (const reply of messages.slice(before)) mark("reply:" + (reply.text.match(/done|failed|error|permission|busy|queue|session|proposal|invalid/gi) ?? []).join(","));
    throw new Error("fixture reply timed out");
  };
  const done = m => m.text.includes("done");
  const approve = m => m.reply_markup?.inline_keyboard.flat().find(b => b.callback_data?.startsWith("sp:a:"));
  mark("started");
  await send("baseline", done); mark("baseline");
  const card = await send("inside", approve); mark("card");
  const data = approve(card).callback_data;
  assert.match(data, /^sp:a:[a-f0-9]{16}$/);
  const press = () => this.handleUpdate({ update_id: ++seq, callback_query: { id: String(seq), chat_instance: "fixture", from, data, message: card } });
  const before = messages.length;
  await press();
  assert.match(messages.at(-1).text, /^Skill proposal approved/);
  await press();
  assert.equal(messages.length, before + 1);
  assert.ok(answers.length >= 2); mark("approved-once");
  await send("next", done); await send("again", done); mark("delta");
  await send("outside", approve); mark("external");
  const missing = await send("foreign:" + process.env.FOREIGN_ID, m => m.text.startsWith("Skill proposal not found for this bot."));
  assert.equal(missing.reply_markup, undefined);
  writeFileSync(resolve(root, "completed"), "ok");
};
