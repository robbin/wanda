import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import type { InlineKeyboardMarkup, Update } from "grammy/types";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { mockTelegram, emitUpdate } from "./telegram-helpers.js";
import { temp, until } from "./helpers.js";
import { Watch } from "../src/bridge/session/watch.js";
import { SkillProposalService, extractSkillProposalDirectives, MAX_SKILL_PROPOSALS_PER_TURN, type SkillProposalResult, type SkillProposal } from "../src/bridge/skills/proposals.js";
import { formatSkillProposalDetails } from "../src/bridge/skills/proposal-format.js";
import { ProgressRenderer } from "../src/telegram/progress-renderer.js";
import { TurnTracker } from "../src/bridge/session/turn-tracker.js";
import { t as text } from "../src/i18n.js";

const ok = (r: SkillProposalResult) => { assert.equal(r.kind, "ok", JSON.stringify(r)); return r as Extract<SkillProposalResult, { kind: "ok" }>; };
const body = (name = "demo", content = "# Workflow\n\nVerify the result.") => `---\nname: ${name}\ndescription: Reusable verification workflow\n---\n${content}\n`;
function fixture(t: TestContext) {
  const root = temp(t), brain = resolve(root, "brain"), stateFile = resolve(root, "state", "state.json");
  mkdirSync(brain); const service = new SkillProposalService({ defaultCwd: brain, stateFile, allowedRoots: [root] });
  const propose = (name = "demo", content = body(name)) => ok(service.propose({ name, action: "create", rationale: "Keep a verified workflow", content })).proposal!;
  return { root, brain, stateFile, service, propose, path: (name = "demo") => resolve(brain, ".agents", "skills", name, "SKILL.md") };
}
const sends = (h: ReturnType<typeof mockTelegram>) => h.calls.filter(c => c.method === "sendMessage");
const last = (h: ReturnType<typeof mockTelegram>) => String(sends(h).at(-1)?.payload.text);
const buttons = (h: ReturnType<typeof mockTelegram>) => ((sends(h).at(-1)?.payload.reply_markup as { inline_keyboard: { text: string; callback_data: string }[][] } | undefined)?.inline_keyboard ?? []).flat();
const card = (h: ReturnType<typeof mockTelegram>) => ({ approve: buttons(h)[0]!.callback_data, reject: buttons(h)[1]!.callback_data, messageId: h.lastId() });
const directive = (id: string) => `[[skill-proposal: ${id}]]`;
let keyboardUpdateId = 100000;
const callbackWithKeyboard = (h: ReturnType<typeof mockTelegram>, data: string, messageId: number, reply_markup: InlineKeyboardMarkup) => h.ui.bot.handleUpdate({
  update_id: keyboardUpdateId++, callback_query: { id: String(keyboardUpdateId), chat_instance: "test", data,
    from: { id: 1, is_bot: false, first_name: "test", language_code: "en" },
    message: { message_id: messageId, date: 1, chat: { id: 1, type: "private" }, text: "proposals", reply_markup },
  },
} as Update);

for (const locale of ["en", "zh"] as const) test("skill proposal local reads, strict command forms and full digest manual approval: " + locale, async t => {
  const f = fixture(t), p = f.propose(), h = mockTelegram(t, { skillProposals: f.service }, "normal", { locale, languageCode: locale, messageBatchMs: 60000 });
  const store = readFileSync(resolve(dirname(f.stateFile), "skill-proposals.json"));
  await h.message("/skills proposals");
  assert.ok(buttons(h)[0]!.text.includes(p.name));
  await h.message("/skills show #1");
  assert.ok(last(h).includes(p.proposalId.slice(0, 8))); assert.ok(!last(h).includes(p.digest)); assert.ok(last(h).includes(p.content!));
  assert.equal(buttons(h)[0]!.text, text(locale, "skillProposalApproveButton"));
  assert.equal(h.launches(), 0); assert.equal(existsSync(h.stateFile), false); assert.equal(existsSync(f.path()), false);
  assert.deepEqual(readFileSync(resolve(dirname(f.stateFile), "skill-proposals.json")), store);
  await h.message("queued input"); const state = readFileSync(h.stateFile);
  for (const command of ["/skills proposals x", "/skills show", "/skills show #1 extra", "/skills reject", "/skills reject " + p.proposalId + " extra", "/skills approve " + p.proposalId + " x extra"]) {
    await h.message(command); assert.equal(last(h), text(locale, "skillProposalsUsage"));
  }
  for (const digest of ["", p.digest.slice(0, 8), p.digest.slice(0, 63), "x".repeat(64), p.digest + "0"]) {
    await h.message("/skills approve " + p.proposalId + (digest ? " " + digest : "")); assert.equal(last(h), text(locale, "skillProposalFingerprint"));
  }
  await h.message("/skills approve " + p.proposalId + " " + p.digest.toUpperCase());
  assert.equal(last(h), text(locale, "skillProposalApproved")); assert.equal(readFileSync(f.path(), "utf8"), p.content);
  assert.equal(h.launches(), 0); assert.equal(h.sent.length, 0); assert.deepEqual(readFileSync(h.stateFile), state);
  assert.equal(await h.manager.nativeCommand("1", "/SKILLS proposals"), false);
});

for (const locale of ["en", "zh"] as const) for (const decision of ["approve", "reject"] as const) test(`skill callback chat/topic/message isolation, tampering and simultaneous replay: ${locale} ${decision}`, async t => {
  const f = fixture(t), p = f.propose(), h = mockTelegram(t, { skillProposals: f.service }, "normal", { locale, hasTopicsEnabled: true, allowedIds: [1, 2] });
  const spy = t.mock.method(f.service, decision, f.service[decision].bind(f.service));
  await h.message("/skills show " + p.proposalId, 1, "private", 10); const c = card(h);
  assert.match(c.approve, /^sp:a:[a-f0-9]{16}$/); assert.ok(Buffer.byteLength(c.approve) < 64); assert.ok(!c.approve.includes(p.digest));
  for (const [user, topic, message] of [[2, 10, c.messageId], [1, 20, c.messageId], [1, 10, c.messageId + 1], [999, 10, c.messageId]])
    await h.callback(c[decision], message!, user, undefined, topic);
  for (const invalid of ["sp:a:0000000000000000", c.approve + "0", "sp:x:" + c.approve.slice(5), "sp:a:" + p.digest]) await h.callback(invalid, c.messageId, 1, undefined, 10);
  assert.equal(spy.mock.callCount(), 0); assert.equal(existsSync(h.stateFile), false);
  await Promise.all([h.callback(c[decision], c.messageId, 1, "first", 10), h.callback(c[decision], c.messageId, 1, "duplicate", 10)]);
  await h.callback(c[decision === "approve" ? "reject" : "approve"], c.messageId, 1, undefined, 10);
  assert.equal(spy.mock.callCount(), 1); assert.deepEqual(spy.mock.calls[0]!.arguments, [p.proposalId, p.digest]);
  assert.equal(ok(f.service.show(p.proposalId)).proposal!.status, decision === "approve" ? "approved" : "rejected");
  assert.equal(existsSync(f.path()), decision === "approve"); assert.equal(h.launches(), 0); assert.equal(existsSync(h.stateFile), false);
});

test("skill list show tokens, topic-scoped #index, no mutation during guarded recovery", async t => {
  t.mock.method(Watch.prototype, "start", () => {});
  const f = fixture(t), p = f.propose(), h = mockTelegram(t, { skillProposals: f.service }, "normal", { locale: "en", hasTopicsEnabled: true, stallRecoveryEnabled: true, stallTimeoutMs: 60000 });
  await h.message("silent-hold", 1, "private", 10);
  const turn = h.manager.snapshot("1:10").turn!, watch = h.manager["watch"], entry = watch["entries"].get(turn.sessionId)!, activity = entry.activity;
  const state = readFileSync(h.stateFile), sent = h.sent.length;
  await h.message("/skills proposals", 1, "private", 10); const show = buttons(h)[0]!.callback_data, id = h.lastId();
  assert.match(show, /^sp:s:[a-f0-9]{16}$/);
  for (const [topic, message] of [[20, id], [10, id + 1]]) { const n = sends(h).length; await h.callback(show, message!, 1, undefined, topic); assert.equal(sends(h).length, n); }
  await h.message("/skills show #1", 1, "private", 20); assert.equal(last(h), text("en", "skillProposalMissing"));
  await Promise.all([h.callback(show, id, 1, "first", 10), h.callback(show, id, 1, "replay", 10)]); assert.ok(last(h).includes(p.proposalId.slice(0, 8)));
  const afterShow = sends(h).length; await h.callback(show, id, 1, undefined, 10); assert.equal(sends(h).length, afterShow);
  await h.message("/skills show 1", 1, "private", 10); assert.ok(last(h).includes(p.proposalId.slice(0, 8)));
  assert.equal(entry.activity, activity); assert.equal(entry.recoverySuspended, false); assert.equal(h.manager.snapshot("1:10").turn, turn);
  assert.equal(h.sent.length, sent); assert.deepEqual(readFileSync(h.stateFile), state);
  await h.message("/skills reject " + p.proposalId, 1, "private", 10); assert.equal(last(h), text("en", "skillProposalRejected"));
  await h.message("/skills show " + p.proposalId, 1, "private", 10); assert.equal(buttons(h).length, 0); assert.ok(!last(h).includes("/skills approve"));
  await h.message("/skills proposals", 1, "private", 10); await h.message("/skills show #1", 1, "private", 10); assert.equal(last(h), text("en", "skillProposalMissing"));
});

test("skill callbacks expire, are bounded, and topic deletion invalidates cards", async t => {
  const f = fixture(t), p = f.propose(), h = mockTelegram(t, { skillProposals: f.service }, "normal", { locale: "en", hasTopicsEnabled: true });
  const cards = [];
  for (let i = 0; i < 129; i++) { await h.message("/skills show " + p.proposalId, 1, "private", 10); cards.push(card(h)); }
  await h.callback(cards[0]!.approve, cards[0]!.messageId, 1, undefined, 10); assert.equal(ok(f.service.show(p.proposalId)).proposal!.status, "pending");
  await h.message("/skills proposals", 1, "private", 10); const show = buttons(h)[0]!.callback_data, listId = h.lastId();
  const now = Date.now(), clock = t.mock.method(Date, "now", () => now + 600001), c = cards.at(-1)!;
  await h.callback(c.approve, c.messageId, 1, undefined, 10); const n = sends(h).length;
  await h.callback(show, listId, 1, undefined, 10); assert.equal(sends(h).length, n);
  await h.message("/skills show #1", 1, "private", 10); assert.equal(last(h), text("en", "skillProposalMissing")); clock.mock.restore();
  await h.message("/skills show " + p.proposalId, 1, "private", 10); const latest = card(h);
  await h.message("/topic delete", 1, "private", 10); const count = sends(h).length;
  await h.callback(latest.approve, latest.messageId, 1, undefined, 10); assert.equal(sends(h).length, count);
  assert.equal(ok(f.service.show(p.proposalId)).proposal!.status, "pending"); assert.equal(existsSync(f.path()), false);
});

test("skill base drift and protected store tampering refuse old card writes", async t => {
  const f = fixture(t), p = f.propose(), h = mockTelegram(t, { skillProposals: f.service }, "normal", { locale: "en" });
  await h.message("/skills show " + p.proposalId); const c = card(h);
  mkdirSync(dirname(f.path()), { recursive: true }); writeFileSync(f.path(), "human edit");
  await h.callback(c.approve, c.messageId); assert.equal(last(h), text("en", "skillProposalConflict")); assert.equal(readFileSync(f.path(), "utf8"), "human edit");
  await h.message("/skills show " + p.proposalId); const other = card(h);
  const store = resolve(dirname(f.stateFile), "skill-proposals.json"), state = JSON.parse(readFileSync(store, "utf8"));
  state.proposals[0].content += "tampered"; writeFileSync(store, JSON.stringify(state));
  await h.callback(other.approve, other.messageId); assert.equal(last(h), text("en", "skillProposalReadOnly"));
  assert.equal(readFileSync(f.path(), "utf8"), "human edit");
});

for (const mode of ["readOnly", "unsafe", "expired", "approved", "rejected"] as const) test("skill detail fail-closed actionable hints: " + mode, async t => {
  const f = fixture(t), p = f.propose();
  const proposal: SkillProposal = { ...p, ...(mode === "unsafe" ? { rationale: "spoof\u202e\x1b[2J" } : mode === "expired" ? { expiresAt: new Date(0).toISOString() } : mode === "approved" || mode === "rejected" ? { status: mode } : {}) };
  const h = mockTelegram(t, { skillProposals: { list: () => ({ kind: "ok", proposals: [proposal], readOnly: mode === "readOnly" }), show: () => ({ kind: "ok", proposal, readOnly: mode === "readOnly" }), approve: () => assert.fail("no approval"), reject: () => assert.fail("no rejection") } }, "normal", { locale: "en" });
  await h.message("/skills show " + p.proposalId);
  assert.equal(buttons(h).length, 0); assert.ok(!last(h).includes("/skills approve"));
  assert.doesNotMatch(last(h), /[\u202e\x1b]/);
  if (mode === "readOnly") assert.ok(last(h).includes(text("en", "skillProposalReadOnly")));
});

test("skill cards preserve entire plain text, fences, emoji and disable tokens on failed final send", async t => {
  const f = fixture(t), p = f.propose("demo", body("demo", "```md\n" + "line-😀-".repeat(2000) + "\nEND_VERBATIM\n```"));
  let fail = false, failedToken = "";
  const h = mockTelegram(t, { skillProposals: f.service }, "normal", { locale: "en", api: (method, payload) => {
    if (method === "sendMessage" && fail && payload.reply_markup) { failedToken = (payload.reply_markup as { inline_keyboard: { callback_data: string }[][] }).inline_keyboard[0]![0]!.callback_data; throw new Error("offline failure"); }
  } });
  await h.message("/skills show " + p.proposalId); const output = sends(h);
  assert.ok(output.length > 2); assert.equal(output.map(c => String(c.payload.text)).join(""), formatSkillProposalDetails(p, "en", { compact: true }));
  assert.ok(!output.map(c => String(c.payload.text)).join("").includes(p.digest));
  assert.ok(output.every(c => c.payload.parse_mode === undefined && String(c.payload.text).length <= 4096 && String(c.payload.text).isWellFormed()));
  assert.ok(output.slice(0, -1).every(c => !c.payload.reply_markup)); assert.ok(output.at(-1)!.payload.reply_markup);
  fail = true; await h.message("/skills show " + p.proposalId); fail = false;
  assert.match(failedToken, /^sp:a:[a-f0-9]{16}$/); await h.callback(failedToken, h.lastId()); assert.equal(existsSync(f.path()), false);
});

test("skill deletion during list/detail send or show acknowledgement never registers live tokens", async t => {
  const f = fixture(t), p = f.propose(); let sendHook: (() => Promise<void>) | undefined, ackHook: (() => Promise<void>) | undefined;
  const h = mockTelegram(t, { skillProposals: f.service }, "normal", { locale: "en", api: async method => {
    if (method === "sendMessage" && sendHook) { const hook = sendHook; sendHook = undefined; await hook(); }
    if (method === "answerCallbackQuery" && ackHook) { const hook = ackHook; ackHook = undefined; await hook(); }
  } });
  sendHook = () => h.manager.deleteChat("1:10"); await h.message("/skills proposals", 1, "private", 10);
  const show = buttons(h)[0]!.callback_data, listId = h.lastId(), n = sends(h).length;
  await h.callback(show, listId, 1, undefined, 10); assert.equal(sends(h).length, n);
  await h.message("/skills show #1", 1, "private", 10); assert.equal(last(h), text("en", "skillProposalMissing"));
  sendHook = () => h.manager.deleteChat("1:20"); await h.message("/skills show " + p.proposalId, 1, "private", 20); const c = card(h);
  await h.callback(c.approve, c.messageId, 1, undefined, 20); assert.equal(existsSync(f.path()), false);
  await h.message("/skills proposals", 1, "private", 30); const show30 = buttons(h)[0]!.callback_data, id30 = h.lastId(), before = sends(h).length;
  ackHook = () => h.manager.deleteChat("1:30"); await h.callback(show30, id30, 1, undefined, 30); assert.equal(sends(h).length, before);
});

test("proposal directives strip only valid unfenced lines, deduplicate and bound cards", () => {
  const ids = Array.from({ length: MAX_SKILL_PROPOSALS_PER_TURN + 2 }, (_, i) => i.toString(16).padStart(64, "0"));
  const quoted = "```md\n" + directive(ids[0]!) + "\n```\n~~~~\n" + directive(ids[1]!) + "\n~~~\n~~~~";
  const input = "Before\n" + quoted + "\n" + ids.map(directive).join("\n") + "\n" + directive(ids[0]!) + "\nAfter";
  const result = extractSkillProposalDirectives(input);
  assert.deepEqual(result.proposalIds, ids.slice(0, MAX_SKILL_PROPOSALS_PER_TURN)); assert.equal(result.truncated, 2);
  assert.ok(result.text.includes(quoted)); assert.ok(result.text.startsWith("Before")); assert.ok(result.text.endsWith("After"));
  for (const raw of ["[[skill-proposal: ../secret]]", "[[skill-proposal: " + "a".repeat(63) + "]]", "inline " + directive(ids[0]!)]) assert.equal(extractSkillProposalDirectives(raw).text, raw);
});

for (const outcome of ["completed", "cancelled", "failed"] as const) test("renderer hides skill directives and delivers only successful final cards once: " + outcome, async () => {
  const id = "a".repeat(64), tracker = new TurnTracker(() => {}, () => {}), turn = tracker.register("s", 1);
  turn.currentSegmentText = "Ready\n" + directive(id); const rendered: string[] = [], calls: string[][] = [];
  const renderer = new ProgressRenderer({ send: async value => { rendered.push(value); return 1; }, edit: async (_, value) => { rendered.push(value); }, sendSkillProposals: async (ids, signal) => { assert.equal(signal?.aborted, false); calls.push(ids); } }, turn, 60000);
  renderer.flush(); await renderer["work"];
  await renderer.finish(turn, outcome); await renderer.finish(turn, outcome);
  assert.ok(rendered.every(value => !value.includes("skill-proposal"))); assert.deepEqual(calls, outcome === "completed" ? [[id]] : []); await renderer.dispose();
});

test("ordinary and asynchronous settlement auto-send exact protected proposal cards and strip archive directives", async t => {
  const h = mockTelegram(t, {}, "normal", { locale: "en", asyncOutput: { textSettleMs: 10, usageSettleMs: 10 } });
  const service = new SkillProposalService(h.manager.memoryOptions());
  const p = ok(service.propose({ name: "demo", action: "create", rationale: "Keep verified steps", content: body() })).proposal!;
  await h.message("silent-hold");
  await emitUpdate(h, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Ready\n" + directive(p.proposalId) } });
  await h.client["request"]("test/finish", { sessionId: h.manager.snapshot("1").state.activeSessionId }).promise;
  await until(() => sends(h).some(c => String(c.payload.text).includes(p.proposalId.slice(0, 8))));
  const c = card(h); assert.match(c.approve, /^sp:a:/); assert.equal(existsSync(resolve(h.cwd, ".agents/skills/demo/SKILL.md")), false);
  const count = sends(h).filter(c => String(c.payload.text).includes(p.proposalId.slice(0, 8))).length;
  await emitUpdate(h, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Async ready\n" + directive(p.proposalId) } });
  await until(() => sends(h).filter(c => String(c.payload.text).includes(p.proposalId.slice(0, 8))).length > count);
  assert.ok(h.calls.filter(c => c.method === "sendMessage" || c.method === "editMessageText").every(c => !String(c.payload.text).includes("[[skill-proposal:")));
  const history = readdirSync(resolve(h.cwd, "history")).filter(n => n.endsWith(".jsonl")).map(n => readFileSync(resolve(h.cwd, "history", n), "utf8")).join("");
  assert.ok(history.includes("Async ready")); assert.ok(history.includes("Ready")); assert.ok(!history.includes("skill-proposal"));
  await h.callback(card(h).approve, h.lastId()); assert.equal(readFileSync(resolve(h.cwd, ".agents/skills/demo/SKILL.md"), "utf8"), p.content);
});

test("show tokens bind full digest and consume before any await, refusing changed material", async t => {
  const f = fixture(t), p = f.propose(); let current = p;
  const show = t.mock.fn((): SkillProposalResult => ({ kind: "ok", proposal: current }));
  const h = mockTelegram(t, { skillProposals: { list: () => ({ kind: "ok", proposals: [p] }), show, approve: () => assert.fail("must not approve"), reject: () => assert.fail("must not reject") } }, "normal", { locale: "en" });
  await h.message("/skills proposals"); const data = buttons(h)[0]!.callback_data, id = h.lastId(), n = sends(h).length;
  current = { ...p, content: body("demo", "Changed material"), digest: "b".repeat(64) };
  await Promise.all([h.callback(data, id, 1, "one"), h.callback(data, id, 1, "two")]);
  assert.equal(show.mock.callCount(), 1); assert.equal(sends(h).length, n);
  assert.ok(h.calls.some(c => c.method === "answerCallbackQuery" && c.payload.text === text("en", "skillProposalFingerprint")));
  current = p; await h.callback(data, id); assert.equal(show.mock.callCount(), 1);
});

for (const outcome of ["ok", "digest", "state-error", "edit-failure"] as const) test("consumed show buttons are removed while live siblings survive: " + outcome, async t => {
  const f = fixture(t), p = f.propose(), second = f.propose("second");
  const show = t.mock.fn((id: string): SkillProposalResult => id === second.proposalId ? { kind: "ok", proposal: second } :
    outcome === "state-error" ? { kind: "error", error: "state_invalid", message: "private state error", readOnly: true } :
    { kind: "ok", proposal: outcome === "digest" ? { ...p, digest: "b".repeat(64) } : p });
  const h = mockTelegram(t, { skillProposals: { list: () => ({ kind: "ok", proposals: [p, second] }), show,
    approve: () => assert.fail("no writes"), reject: () => assert.fail("no writes") } }, "normal", { locale: "en", api: method => {
    if (method === "editMessageReplyMarkup" && outcome === "edit-failure") throw new Error("offline cleanup failure");
  } });
  await h.message("/skills proposals"); const id = h.lastId(), keyboard = sends(h).at(-1)!.payload.reply_markup as InlineKeyboardMarkup;
  const [firstButton, secondButton] = buttons(h);
  for (const [user, thread, message] of [[2, undefined, id], [1, 10, id], [1, undefined, id + 1]])
    await h.callback(firstButton!.callback_data, message!, user, undefined, thread);
  assert.equal(h.calls.filter(c => c.method === "editMessageReplyMarkup").length, 0);
  await callbackWithKeyboard(h, firstButton!.callback_data, id, keyboard);
  const edits = () => h.calls.filter(c => c.method === "editMessageReplyMarkup");
  assert.equal(edits().length, 1); assert.equal(edits()[0]!.payload.chat_id, "1"); assert.equal(edits()[0]!.payload.message_id, id);
  assert.deepEqual(edits()[0]!.payload.reply_markup, { inline_keyboard: [[secondButton]] });
  assert.equal(show.mock.callCount(), 1);
  if (outcome === "ok" || outcome === "edit-failure") assert.ok(last(h).includes(p.proposalId.slice(0, 8)));
  else if (outcome === "state-error") assert.equal(last(h), text("en", "skillProposalReadOnly"));
  else assert.ok(h.calls.some(c => c.method === "answerCallbackQuery" && c.payload.text === text("en", "skillProposalFingerprint")));
  await callbackWithKeyboard(h, firstButton!.callback_data, id, keyboard); assert.equal(show.mock.callCount(), 1); assert.equal(edits().length, 1);
  // Telegram may deliver an older keyboard; consumed siblings must not reappear.
  await callbackWithKeyboard(h, secondButton!.callback_data, id, keyboard);
  assert.deepEqual(edits().at(-1)!.payload.reply_markup, { inline_keyboard: [] }); assert.equal(show.mock.callCount(), 2);
  assert.ok(last(h).includes(second.proposalId.slice(0, 8))); assert.equal(existsSync(h.stateFile), false); assert.equal(h.launches(), 0);
});

test("concurrent show clicks serialize button cleanup and never restore consumed siblings", async t => {
  const f = fixture(t), p = f.propose(), second = f.propose("second"); let release!: () => void, blocked = false;
  const h = mockTelegram(t, { skillProposals: f.service }, "normal", { locale: "en", api: method => {
    if (method === "editMessageReplyMarkup" && !blocked) { blocked = true; return new Promise<void>(r => { release = r; }); }
  } });
  await h.message("/skills proposals"); const id = h.lastId(), keyboard = sends(h).at(-1)!.payload.reply_markup as InlineKeyboardMarkup;
  const [firstButton, secondButton] = buttons(h);
  const first = callbackWithKeyboard(h, firstButton!.callback_data, id, keyboard); await until(() => blocked);
  const other = callbackWithKeyboard(h, secondButton!.callback_data, id, keyboard);
  await until(() => h.ui.outputQueueStats().pending === 2);
  assert.equal(h.calls.filter(c => c.method === "editMessageReplyMarkup").length, 1);
  release(); await Promise.all([first, other]);
  const edits = h.calls.filter(c => c.method === "editMessageReplyMarkup");
  assert.equal(edits.length, 2); assert.deepEqual(edits.at(-1)!.payload.reply_markup, { inline_keyboard: [] });
  assert.equal(sends(h).filter(c => String(c.payload.text).includes(p.proposalId.slice(0, 8)) || String(c.payload.text).includes(second.proposalId.slice(0, 8))).length, 2);
});

test("skill list and show caches are bounded, list omission is explicit", async t => {
  const f = fixture(t), p = f.propose();
  const many = Array.from({ length: 23 }, (_, i) => ({ ...p, proposalId: i.toString(16).padStart(64, "0"), name: "demo-" + i }));
  const h = mockTelegram(t, { skillProposals: { list: () => ({ kind: "ok", proposals: many }), show: id => {
    const proposal = many.find(p => p.proposalId === id); return proposal ? { kind: "ok", proposal } : { kind: "error", error: "missing", message: "missing" };
  }, approve: () => assert.fail("no approve"), reject: () => assert.fail("no reject") } }, "normal", { locale: "en" });
  await h.message("/skills proposals", 1, "private", 1); const first = buttons(h)[0]!.callback_data, firstId = h.lastId();
  assert.equal(buttons(h).length, 20); assert.ok(last(h).includes(text("en", "skillProposalsListTruncated", { count: 3 }))); assert.ok(last(h).includes("wanda skills proposals --json"));
  for (let i = 2; i <= 129; i++) await h.message("/skills proposals", 1, "private", i);
  const count = sends(h).length; await h.callback(first, firstId, 1, undefined, 1); assert.equal(sends(h).length, count);
  await h.message("/skills show #1", 1, "private", 1); assert.equal(last(h), text("en", "skillProposalMissing"));
  await h.message("/skills show #1", 1, "private", 129);
  assert.ok(last(h).includes(many[0]!.proposalId.slice(0, 8)));
  assert.ok(last(h).includes(many[0]!.name));
  assert.ok(!last(h).includes(many[0]!.digest));
  assert.ok(!last(h).includes("/skills approve"));
});

for (const locale of ["en", "zh"] as const) for (const action of ["update", "delete"] as const) test(`skill ${action} card contains complete change material and one-tap writes: ${locale}`, async t => {
  const f = fixture(t), original = body("demo", Array.from({ length: 350 }, (_, i) => "old step " + i).join("\n"));
  mkdirSync(dirname(f.path()), { recursive: true }); writeFileSync(f.path(), original);
  const content = body("demo", Array.from({ length: 350 }, (_, i) => "new step " + i).join("\n"));
  const p = ok(f.service.propose({ name: "demo", action, rationale: "Use verified updated steps", ...(action === "update" ? { content } : {}) })).proposal!;
  const h = mockTelegram(t, { skillProposals: f.service }, "normal", { locale });
  await h.message("/skills show " + p.proposalId);
  const rendered = sends(h).map(c => String(c.payload.text)).join("");
  assert.equal(rendered, formatSkillProposalDetails(p, locale, { compact: true })); assert.ok(rendered.includes("old step 349"));
  assert.ok(!rendered.includes(p.digest));
  assert.ok(!rendered.includes("/skills approve"));
  if (action === "update") assert.ok(rendered.includes("new step 349")); else assert.ok(rendered.includes(original));
  await h.callback(card(h).approve, h.lastId()); assert.equal(last(h), text(locale, "skillProposalApproved"));
  if (action === "update") assert.equal(readFileSync(f.path(), "utf8"), content); else assert.equal(existsSync(f.path()), false);
});

test("real skills lock makes list/detail read-only and logs only closed-schema state event", async t => {
  const f = fixture(t), p = f.propose(), logs: string[] = [];
  t.mock.method(console, "log", (value: unknown) => { logs.push(String(value)); });
  writeFileSync(resolve(dirname(f.stateFile), "skills.lock"), "private operator lock");
  const before = readFileSync(resolve(dirname(f.stateFile), "skill-proposals.json"));
  const h = mockTelegram(t, { skillProposals: new SkillProposalService(f.service.options) }, "normal", { locale: "en" });
  await h.message("/skills proposals"); assert.ok(last(h).includes(text("en", "skillProposalReadOnly")));
  await h.callback(buttons(h)[0]!.callback_data, h.lastId()); assert.equal(buttons(h).length, 0); assert.ok(!last(h).includes("/skills approve"));
  assert.deepEqual(readFileSync(resolve(dirname(f.stateFile), "skill-proposals.json")), before);
  assert.equal(existsSync(f.path()), false); assert.equal(existsSync(h.stateFile), false);
  assert.ok(logs.some(line => JSON.parse(line).event === "skill_proposal_state_invalid")); assert.ok(logs.every(line => !line.includes("private operator lock") && !line.includes(p.content!)));
});

test("streaming hides unfinished trailing directives without swallowing fenced examples or delivering cards", async () => {
  const turn = new TurnTracker(() => {}, () => {}).register("s", 1), rendered: string[] = [];
  const renderer = new ProgressRenderer({ send: async value => { rendered.push(value); return 1; }, edit: async (_, value) => { rendered.push(value); }, sendSkillProposals: async () => assert.fail("partial must not become card") }, turn, 60000);
  for (const partial of ["[[", "[[skill-pro", "[[skill-proposal:", "[[skill-proposal: " + "a".repeat(63), "[[skill-proposal: " + "a".repeat(64) + "]"]) {
    turn.currentSegmentText = "Ready\n" + partial; renderer.flush(); await renderer["work"]; assert.ok(!rendered.at(-1)!.includes("[["));
  }
  turn.currentSegmentText = "~~~~md\n" + "[[skill-proposal: abc"; renderer.flush(); await renderer["work"];
  assert.ok(rendered.at(-1)!.includes("[[skill-proposal: abc"));
  await renderer.dispose();
});

test("pure directive final and async output never sends empty text; dedup and automatic card cap are explicit", async t => {
  const f = fixture(t), proposals = Array.from({ length: 7 }, (_, i) => f.propose("demo-" + i));
  const h = mockTelegram(t, { skillProposals: f.service }, "normal", { locale: "en" });
  const turn = new TurnTracker(() => {}, () => {}).register("s", 1);
  turn.currentSegmentText = directive(proposals[0]!.proposalId);
  h.manager["emit"]({ kind: "turn-start", chatKey: "1:10", turn }); h.manager["emit"]({ kind: "turn-end", chatKey: "1:10", turn, outcome: "completed" });
  await until(() => sends(h).some(c => String(c.payload.text).includes(proposals[0]!.proposalId.slice(0, 8))));
  const before = sends(h).length;
  h.manager["emit"]({ kind: "async-output", chatKey: "1:20", text: proposals.map(p => directive(p.proposalId)).join("\n") + "\n" + directive(proposals[0]!.proposalId) });
  await until(() => sends(h).some(c => c.payload.text === text("en", "skillProposalsTruncated", { count: 2 })));
  assert.equal(sends(h).length - before, 6); assert.ok(h.calls.filter(c => c.method === "sendMessage" || c.method === "editMessageText").every(c => String(c.payload.text).trim().length > 0));
  assert.ok(sends(h).slice(before).every(c => c.payload.message_thread_id === 20));
  assert.equal(existsSync(f.path("demo-0")), false);
  ok(f.service.reject(proposals[0]!.proposalId)); const count = sends(h).length;
  h.manager["emit"]({ kind: "async-output", chatKey: "1:20", text: directive(proposals[0]!.proposalId) });
  await until(() => h.ui.outputQueueStats().deliveries === 0); assert.equal(sends(h).length, count);
});

test("automatic unknown or fenced directives cannot supply fabricated proposal material", async t => {
  const f = fixture(t), h = mockTelegram(t, { skillProposals: f.service }, "normal", { locale: "en" });
  const p = f.propose();
  h.manager["emit"]({ kind: "async-output", chatKey: "1", text: directive("f".repeat(64)) });
  await until(() => last(h) === text("en", "skillProposalMissing")); assert.equal(buttons(h).length, 0);
  const count = sends(h).length;
  h.manager["emit"]({ kind: "async-output", chatKey: "1", text: "```text\n" + directive(p.proposalId) + "\n```" });
  await until(() => h.ui.outputQueueStats().deliveries === 0);
  assert.equal(sends(h).length, count + 1); assert.equal(buttons(h).length, 0); assert.equal(existsSync(f.path()), false);
});

for (const stage of ["queued", "body", "card"] as const) test("async proposal delivery is invalidated by chat deletion during " + stage, async t => {
  const f = fixture(t), p = f.propose(); let release!: () => void, blocked = false;
  const h = mockTelegram(t, { skillProposals: f.service }, "normal", { locale: "en", api: (method, payload) => {
    if (method === "sendMessage" && !blocked && (stage === "card" ? !!payload.reply_markup : String(payload.text).trim() === "gate")) {
      blocked = true; return new Promise<void>(r => { release = r; });
    }
  } });
  if (stage === "queued") { h.manager["emit"]({ kind: "async-output", chatKey: "1:10", text: "gate" }); await until(() => blocked); }
  h.manager["emit"]({ kind: "async-output", chatKey: "1:10", text: (stage === "body" ? "gate\n" : "") + directive(p.proposalId) });
  await until(() => blocked); await h.manager.deleteChat("1:10"); release();
  await until(() => h.ui.outputQueueStats().deliveries === 0);
  assert.equal(h.manager["runtimes"].has("1:10"), false); assert.equal(h.store.get("1:10"), undefined);
  if (stage === "card") { const c = card(h); await h.callback(c.approve, c.messageId, 1, undefined, 10); }
  else assert.equal(sends(h).length, 1);
  assert.equal(existsSync(f.path()), false);
});

for (const channel of ["async", "final"] as const) test("abort cancels non-cooperative automatic proposal card send: " + channel, async t => {
  const f = fixture(t), p = f.propose(); let signal: AbortSignal | undefined;
  const h = mockTelegram(t, { skillProposals: f.service }, "normal", { locale: "en", api: (method, payload, input) => {
    if (method === "sendMessage" && payload.reply_markup) { signal = input; return new Promise(() => {}); }
  } });
  if (channel === "async") h.manager["emit"]({ kind: "async-output", chatKey: "1", text: directive(p.proposalId) });
  else {
    const turn = new TurnTracker(() => {}, () => {}).register("s", 1); turn.currentSegmentText = directive(p.proposalId);
    h.manager["emit"]({ kind: "turn-start", chatKey: "1", turn }); h.manager["emit"]({ kind: "turn-end", chatKey: "1", turn, outcome: "completed" });
  }
  await until(() => signal); h.ui.abortPendingOperations(); assert.equal(signal!.aborted, true);
  await h.ui.dispose(50); assert.equal(h.ui.outputQueueStats().pending, 0); assert.equal(existsSync(f.path()), false);
});

