import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { SkillProposalService, type SkillProposalResult } from "../src/bridge/skills/proposals.js";
import { formatSkillLedgerDetails } from "../src/bridge/skills/proposal-format.js";
import { t as text } from "../src/i18n.js";
import { temp } from "./helpers.js";
import { mockTelegram } from "./telegram-helpers.js";

const ok = (r: SkillProposalResult) => { assert.equal(r.kind, "ok", JSON.stringify(r)); return r as Extract<SkillProposalResult, { kind: "ok" }>; };
const body = (name: string, version: string) => `---\nname: ${name}\ndescription: Verified workflow\n---\n# Workflow\n${version}\n`;
function fixture(t: TestContext) {
  const root = temp(t), brain = resolve(root, "brain"), stateFile = resolve(root, "state", "state.json");
  mkdirSync(brain);
  const service = new SkillProposalService({ defaultCwd: brain, stateFile, allowedRoots: [root] });
  const apply = (name = "demo", version = "Original steps", action: "create" | "update" = "create") => {
    const p = ok(service.propose({ name, action, rationale: "Keep verified steps", content: body(name, version) })).proposal!;
    ok(service.approve(p.proposalId, p.digest));
    return ok(service.history(name)).entries![0]!;
  };
  return { service, apply, stateFile, ledger: resolve(dirname(stateFile), "skill-ledger.json"), path: (name = "demo") => resolve(brain, ".agents/skills", name, "SKILL.md") };
}
type Harness = ReturnType<typeof mockTelegram>;
const sends = (h: Harness) => h.calls.filter(c => c.method === "sendMessage");
const last = (h: Harness) => String(sends(h).at(-1)?.payload.text);
const buttons = (h: Harness) => ((sends(h).at(-1)?.payload.reply_markup as { inline_keyboard: { text: string; callback_data: string }[][] } | undefined)?.inline_keyboard ?? []).flat();
const ack = (h: Harness) => h.calls.filter(c => c.method === "answerCallbackQuery").at(-1)?.payload.text;
async function detail(h: Harness, topic?: number) {
  await h.message("/skills history demo", 1, "private", topic);
  await h.callback(buttons(h)[0]!.callback_data, h.lastId(), 1, undefined, topic);
  return { data: buttons(h)[0]!.callback_data, messageId: h.lastId() };
}

for (const locale of ["en", "zh"] as const) test("skill ledger local bilingual history/details/manual rollback preserves queued input: " + locale, async t => {
  const f = fixture(t); f.apply(); const entry = f.apply("demo", "Improved steps", "update"); f.apply("other");
  const h = mockTelegram(t, { skillProposals: f.service }, "normal", { locale, languageCode: locale, messageBatchMs: 60000 });
  const ledger = readFileSync(f.ledger);
  await h.message("/skills history"); assert.equal(buttons(h).length, 3); assert.ok(last(h).includes(text(locale, "skillHistoryTitle")));
  assert.ok(buttons(h)[0]!.text.includes("other"));
  await h.message("/skills history demo"); assert.equal(buttons(h).length, 2); assert.ok(!last(h).includes("other"));
  assert.ok(buttons(h)[0]!.text.includes("demo"));
  await h.callback(buttons(h)[0]!.callback_data, h.lastId());
  assert.equal(last(h), formatSkillLedgerDetails(ok(f.service.showHistory(entry.entryId)).entry!, locale, { telegramHint: true, actionable: true, compact: true }));
  assert.ok(!last(h).includes(entry.digest));
  assert.ok(!last(h).includes("/skills rollback"));
  assert.equal(buttons(h)[0]!.text, text(locale, "skillRollbackButton"));
  assert.equal(h.launches(), 0); assert.equal(existsSync(h.stateFile), false); assert.deepEqual(readFileSync(f.ledger), ledger);
  await h.message("queued input"); const state = readFileSync(h.stateFile);
  await h.message("/skills history absent"); assert.equal(last(h), text(locale, "skillHistoryEmpty"));
  for (const command of ["/skills history a b", "/skills rollback", "/skills rollback a b c"]) {
    await h.message(command); assert.equal(last(h), text(locale, "skillProposalsUsage"));
  }
  for (const digest of ["", entry.digest.slice(0, 8), entry.digest.slice(0, 63), "x".repeat(64), entry.digest + "0"]) {
    await h.message(`/skills rollback ${entry.entryId} ${digest}`); assert.equal(last(h), text(locale, "skillLedgerFingerprint"));
  }
  await h.message(`/skills rollback ${entry.entryId.slice(0, 8)} ${entry.digest}`); assert.equal(last(h), text(locale, "skillLedgerMissing"));
  await h.message(`/skills rollback ${entry.entryId} ${entry.digest.toUpperCase()}`);
  assert.equal(last(h), text(locale, "skillRollbackDone")); assert.equal(readFileSync(f.path(), "utf8"), body("demo", "Original steps"));
  assert.equal(h.launches(), 0); assert.equal(h.sent.length, 0); assert.deepEqual(readFileSync(h.stateFile), state);
});

for (const locale of ["en", "zh"] as const) test("skill ledger callback bindings and atomic rollback replay protection: " + locale, async t => {
  const f = fixture(t); const entry = f.apply();
  const h = mockTelegram(t, { skillProposals: f.service }, "normal", { locale, allowedIds: [1, 2], hasTopicsEnabled: true, messageBatchMs: 60000 });
  const rollback = t.mock.method(f.service, "rollback", f.service.rollback.bind(f.service));
  const show = t.mock.method(f.service, "showHistory", f.service.showHistory.bind(f.service));
  await h.message("/skills history", 1, "private", 10); const view = buttons(h)[0]!.callback_data, listId = h.lastId();
  assert.match(view, /^sh:s:[a-f0-9]{16}$/);
  for (const [user, topic, id] of [[2, 10, listId], [1, 20, listId], [1, 10, listId + 1]]) {
    await h.callback(view, id!, user, undefined, topic); assert.equal(ack(h), text(locale, "skillLedgerExpired"));
  }
  assert.equal(show.mock.callCount(), 0);
  await Promise.all([h.callback(view, listId, 1, "first", 10), h.callback(view, listId, 1, "replay", 10)]);
  assert.equal(show.mock.callCount(), 1);
  const data = buttons(h)[0]!.callback_data, messageId = h.lastId();
  assert.match(data, /^sh:r:[a-f0-9]{16}$/); assert.ok(Buffer.byteLength(data) < 64); assert.ok(!data.includes(entry.digest));
  for (const [user, topic, id] of [[2, 10, messageId], [1, 20, messageId], [1, 10, messageId + 1], [999, 10, messageId]]) await h.callback(data, id!, user, undefined, topic);
  for (const invalid of ["sh:r:0000000000000000", data + "0", "sh:x:invalid"]) await h.callback(invalid, messageId, 1, undefined, 10);
  assert.equal(rollback.mock.callCount(), 0);
  // Different callback language must not persist locale or flush queued ordinary input.
  await h.message("pending", 1, "private", 10); const state = readFileSync(h.stateFile); h.setLanguage(locale === "en" ? "zh" : "en");
  await Promise.all([h.callback(data, messageId, 1, "first-r", 10), h.callback(data, messageId, 1, "replay-r", 10)]);
  assert.equal(rollback.mock.callCount(), 1); assert.deepEqual(rollback.mock.calls[0]!.arguments, [entry.entryId, entry.digest]);
  assert.equal(existsSync(f.path()), false); assert.equal(ok(f.service.history()).entries![0]!.kind, "rollback");
  const edit = h.calls.find(c => c.method === "editMessageText")!;
  assert.equal(edit.payload.message_id, messageId); assert.ok(String(edit.payload.text).endsWith(text(locale, "skillRollbackDone")));
  assert.deepEqual(edit.payload.reply_markup, { inline_keyboard: [] });
  assert.equal(last(h), text(locale, "skillRollbackDone"));
  assert.equal(h.launches(), 0); assert.equal(h.sent.length, 0); assert.deepEqual(readFileSync(h.stateFile), state);
});

test("skill ledger stale disk rollback fails closed and consumes the token", async t => {
  const f = fixture(t); f.apply(); const h = mockTelegram(t, { skillProposals: f.service }, "normal", { locale: "en" });
  const c = await detail(h); writeFileSync(f.path(), "human edit"); const ledger = readFileSync(f.ledger);
  await h.callback(c.data, c.messageId); assert.equal(ack(h), text("en", "skillLedgerConflict"));
  assert.ok(String(h.calls.find(c => c.method === "editMessageText")!.payload.text).includes(text("en", "skillLedgerConflict")));
  await h.callback(c.data, c.messageId); assert.equal(ack(h), text("en", "skillLedgerExpired"));
  assert.equal(readFileSync(f.path(), "utf8"), "human edit"); assert.deepEqual(readFileSync(f.ledger), ledger);
  await h.message("/skills history"); await h.callback(buttons(h)[0]!.callback_data, h.lastId()); assert.equal(buttons(h).length, 0);
});

test("skill ledger limits history to ten and validates expiry, caps and deleted topics", async t => {
  const f = fixture(t); f.apply(); for (let i = 0; i < 10; i++) f.apply("demo", "Revision " + i, "update");
  const h = mockTelegram(t, { skillProposals: f.service }, "normal", { locale: "en", hasTopicsEnabled: true });
  await h.message("/skills history"); assert.equal(buttons(h).length, 10); assert.ok(last(h).includes(text("en", "skillHistoryTruncated")));
  const cards = [];
  for (let i = 0; i < 129; i++) cards.push(await detail(h, 10));
  await h.callback(cards[0]!.data, cards[0]!.messageId, 1, undefined, 10); assert.equal(ack(h), text("en", "skillLedgerExpired"));
  await h.message("/skills history", 1, "private", 10); const view = buttons(h)[0]!.callback_data, id = h.lastId();
  const now = Date.now(), clock = t.mock.method(Date, "now", () => now + 600001);
  const latest = cards.at(-1)!; await h.callback(latest.data, latest.messageId, 1, undefined, 10); assert.equal(ack(h), text("en", "skillLedgerExpired"));
  await h.callback(view, id, 1, undefined, 10); assert.equal(ack(h), text("en", "skillLedgerExpired")); clock.mock.restore();
  const c = await detail(h, 10); await h.message("/topic delete", 1, "private", 10); const n = h.calls.length;
  await h.callback(c.data, c.messageId, 1, undefined, 10); assert.equal(h.calls.length, n); assert.equal(ok(f.service.history()).entries!.length, 11);
});

test("skill ledger show bindings capped at 256 and deletion during send never binds rollback", async t => {
  const f = fixture(t); f.apply(); let hook: (() => Promise<void>) | undefined;
  const h = mockTelegram(t, { skillProposals: f.service }, "normal", { locale: "en", api: async method => {
    if (method === "sendMessage" && hook) { const run = hook; hook = undefined; await run(); }
  } });
  await h.message("/skills history"); const data = buttons(h)[0]!.callback_data, id = h.lastId();
  for (let i = 0; i < 256; i++) await h.message("/skills history");
  await h.callback(data, id); assert.equal(ack(h), text("en", "skillLedgerExpired"));
  await h.message("/skills history", 1, "private", 10); const view = buttons(h)[0]!.callback_data, listId = h.lastId();
  hook = () => h.manager.deleteChat("1:10"); await h.callback(view, listId, 1, undefined, 10);
  const c = { data: buttons(h)[0]!.callback_data, messageId: h.lastId() };
  await h.callback(c.data, c.messageId, 1, undefined, 10); assert.equal(ack(h), text("en", "skillLedgerExpired")); assert.equal(existsSync(f.path()), true);
});

for (const mode of ["locked", "invalid"] as const) test("skill ledger read-only degradation never enables rollback: " + mode, async t => {
  const f = fixture(t); const entry = f.apply(); const h = mockTelegram(t, { skillProposals: f.service }, "normal", { locale: "en" });
  await h.message("/skills history"); const data = buttons(h)[0]!.callback_data, id = h.lastId();
  const path = mode === "locked" ? resolve(dirname(f.stateFile), "skills.lock") : f.ledger; writeFileSync(path, "invalid");
  await h.callback(data, id);
  if (mode === "locked") { assert.equal(buttons(h).length, 0); assert.ok(last(h).includes(text("en", "skillLedgerReadOnly"))); }
  else assert.equal(ack(h), text("en", "skillLedgerReadOnly"));
  await h.message("/skills history"); assert.ok(last(h).includes(text("en", "skillLedgerReadOnly")));
  await h.message(`/skills rollback ${entry.entryId} ${entry.digest}`);
  assert.equal(last(h), text("en", mode === "locked" ? "skillProposalBusy" : "skillLedgerReadOnly"));
  assert.equal(readFileSync(path, "utf8"), "invalid"); assert.equal(existsSync(f.path()), true);
});
