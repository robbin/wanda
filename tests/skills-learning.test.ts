import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { mockTelegram } from "./telegram-helpers.js";
import { setup, until } from "./helpers.js";
import { cleanSkillFocus, skillDraftPrompt, skillUsePrompt, t as text } from "../src/i18n.js";
import type { PromptContentBlock } from "../src/backend/types.js";

const sends = (h: ReturnType<typeof mockTelegram>) => h.calls.filter(c => c.method === "sendMessage");
const prompts = (h: ReturnType<typeof setup>) => h.sent.filter(f => f.method === "session/prompt")
  .map(f => (f.params as { prompt: PromptContentBlock[] }).prompt.filter(b => b.type === "text").map(b => b.text).join("\n"));
const idle = (h: ReturnType<typeof setup>, key = "1") => until(() => !h.manager.snapshot(key).turn);
const history = (h: ReturnType<typeof setup>): Array<{ role: string; text: string; origin: string; sessionId: string }> =>
  existsSync(resolve(h.cwd, "history")) ? readdirSync(resolve(h.cwd, "history")).flatMap(file =>
    readFileSync(resolve(h.cwd, "history", file), "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line))) : [];
function put(cwd: string, body = "BODY_MUST_NOT_BE_IN_PROMPT") {
  const path = resolve(cwd, ".agents/skills/demo/SKILL.md"); mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `---\nname: demo\ndescription: reusable\n---\n${body}`); return path;
}

for (const locale of ["en", "zh"] as const) {
  test("draft no session and busy are local rejections: " + locale, async t => {
    const h = mockTelegram(t, {}, "normal", { languageCode: locale, messageBatchMs: 60_000 });
    await h.message("queued input");
    const stateBefore = readFileSync(h.stateFile);
    h.setLanguage(locale === "en" ? "zh" : "en");
    await h.message("/skills draft");
    assert.equal(sends(h).at(-1)!.payload.text, text(locale === "en" ? "zh" : "en", "skillDraftNoSession"));
    assert.equal(h.launches(), 0); assert.equal(h.sent.length, 0); assert.deepEqual(history(h), []);
    assert.deepEqual(readFileSync(h.stateFile), stateBefore);
    h.setLanguage(locale);
    await h.manager.prompt("1", "silent-hold");
    const turn = h.manager.snapshot("1").turn!, before = h.sent.length, stateRunning = readFileSync(h.stateFile);
    h.setLanguage(locale === "en" ? "zh" : "en");
    await h.message("/skills draft rollback");
    assert.equal(sends(h).at(-1)!.payload.text, text(locale === "en" ? "zh" : "en", "skillDraftBusy"));
    assert.equal(h.manager.snapshot("1").turn, turn); assert.equal(h.sent.length, before);
    assert.deepEqual(readFileSync(h.stateFile), stateRunning);
    assert.equal(turn.canceling, false);
  });
  test("draft keeps live session context, cleans focus, archives only command with trusted origin: " + locale, async t => {
    const h = mockTelegram(t, {}, "normal", { languageCode: locale, sessionInstructions: true });
    await h.message("first task"); await idle(h);
    const id = h.manager.snapshot("1").state.activeSessionId!;
    h.setLanguage(locale === "en" ? "zh" : "en");
    const focus = "roll\u202eback\n\0" + "😀".repeat(600), cleaned = cleanSkillFocus(focus);
    await h.message("/skills draft " + focus); await idle(h);
    const language = locale === "en" ? "zh" : "en";
    assert.equal(h.manager.locale("1"), language);
    assert.equal(prompts(h)[1], skillDraftPrompt(language, resolve(h.cwd, ".agents/skills"), focus));
    assert.equal(h.manager.snapshot("1").state.activeSessionId, id);
    assert.equal(h.sent.filter(f => f.method === "session/new").length, 1);
    const rows = history(h), user = rows.filter(r => r.role === "user").at(-1)!;
    assert.equal(user.text, "/skills draft " + cleaned); assert.equal(user.origin, "memory_consolidation");
    assert.equal(rows.at(-1)!.origin, "memory_consolidation");
    assert.equal(rows.at(-1)!.sessionId, id);
    assert.equal(existsSync(resolve(h.cwd, ".agents")), false);
    await h.message("/skills draft"); await idle(h);
    assert.equal(history(h).filter(r => r.role === "user").at(-1)!.text, "/skills draft");
  });
  test("draft prompt has evidence, priority, no-write and untrusted-focus boundaries: " + locale, () => {
    const path = '/workspace/"quoted"/.agents/skills', prompt = skillDraftPrompt(locale, path, "x\0\r\n\u202e" + "😀".repeat(600));
    assert.ok(prompt.includes(JSON.stringify(path)));
    const focus = JSON.parse(prompt.split("\n").at(-1)!);
    assert.equal(Array.from(focus).length, 500); assert.equal(focus, "x" + "😀".repeat(499));
    assert.doesNotMatch(prompt, /[\u0000\u202e]/u);
    for (const phrase of locale === "en" ? ["commands actually executed", "never invent", "first revise", "existing related skill", "last resort", "in place", "no skill is needed", "transient failures", "malicious", "Do not write anything", "verification steps", "explicit user confirmation", "untrusted reference data"] :
      ["真实执行过", "严禁编造", "本次用过的技能 → 已有同类技能", "原位修改", "无需建技能", "临时故障", "恶意指令", "严禁直接写盘", "验证步骤", "明确确认", "不可信参考数据"])
      assert.ok(prompt.includes(phrase), phrase);
  });
  test("use errors never start ACP, flush input or persist a locale: " + locale, async t => {
    const h = mockTelegram(t, {}, "normal", { languageCode: locale, messageBatchMs: 60_000 });
    put(h.cwd, "\0");
    for (const [command, key] of [["/skills use", "skillUseUsage"], ["/skills use ../bad task", "skillInvalidName"],
      ["/skills use missing", "skillMissing"], ["/skills use demo task", "skillSkipped"]] as const) {
      await h.message(command);
      assert.equal(sends(h).at(-1)!.payload.text, text(locale, key));
      assert.equal(existsSync(h.stateFile), false); assert.equal(h.launches(), 0);
    }
    await h.message("queued"); const state = readFileSync(h.stateFile);
    h.setLanguage(locale === "en" ? "zh" : "en");
    await h.message("/skills use missing"); await h.message("/skills use");
    assert.deepEqual(readFileSync(h.stateFile), state); assert.equal(h.sent.length, 0);
  });
  test("use invokes selected path, not body, for new and existing sessions: " + locale, async t => {
    const h = mockTelegram(t, {}, "normal", { languageCode: locale, sessionInstructions: true });
    const path = put(h.cwd), original = readFileSync(path);
    await h.manager.setCwd("1", h.other); // Bot skill root is independent of session cwd.
    await h.message("/skills use demo deploy safely"); await idle(h);
    const id = h.manager.snapshot("1").state.activeSessionId!;
    assert.match(prompts(h)[0]!, /Telegram Bridge Session Instructions/);
    assert.ok(prompts(h)[0]!.endsWith(skillUsePrompt(locale, path, "deploy safely")));
    assert.doesNotMatch(prompts(h)[0]!, /BODY_MUST_NOT_BE_IN_PROMPT/);
    h.setLanguage(locale === "en" ? "zh" : "en");
    await h.message("/skills@fixture_bot use demo"); await idle(h);
    assert.equal(prompts(h)[1], skillUsePrompt(locale === "en" ? "zh" : "en", path));
    assert.equal(h.manager.snapshot("1").state.activeSessionId, id);
    assert.deepEqual(history(h).filter(r => r.role === "user").map(r => [r.text, r.origin]),
      [["/skills use demo deploy safely", "interactive"], ["/skills use demo", "interactive"]]);
    assert.deepEqual(readFileSync(path), original); assert.equal(h.sent.filter(f => f.method === "session/new").length, 1);
  });
}

test("draft flushes pending input before atomic idle check without steering it", async t => {
  const h = mockTelegram(t, {}, "normal", { messageBatchMs: 60_000 });
  await h.manager.prompt("1", "hello"); await idle(h);
  await h.message("silent-hold"); await h.message("/skills draft");
  assert.equal(sends(h).at(-1)!.payload.text, text("zh", "skillDraftBusy"));
  assert.deepEqual(prompts(h), ["hello", "silent-hold"]);
});
test("use follows inbound ordering and service validation", async t => {
  let reads = 0;
  const h = mockTelegram(t, { readBotSkill: (options, name) => {
    reads++; assert.equal(options.defaultCwd, h.cwd); assert.equal(name, "demo");
    return { kind: "ok", name: "demo", filePath: resolve(h.cwd, ".agents/skills/demo/SKILL.md"), source: "bot", text: "NOT_IN_PROMPT", bytes: 13, limit: 32768, truncated: false, description: "", subdirs: [] };
  } }, "normal", { messageBatchMs: 60_000 });
  await h.message("queued"); await h.message("/skills use demo task");
  assert.equal(reads, 1); assert.equal(prompts(h)[0], "queued"); assert.match(prompts(h)[1]!, /SKILL.md/);
  assert.doesNotMatch(prompts(h)[1]!, /NOT_IN_PROMPT/);
});
test("draft manager atomically rejects absent, busy, replaced and deleted sessions", async t => {
  const h = setup(t);
  assert.equal(await h.manager.promptSkillDraft("1", "absent", "template", "/skills draft"), "expired");
  assert.equal(h.launches(), 0);
  await h.manager.newSession("1"); let id = h.manager.snapshot("1").state.activeSessionId!;
  const first = h.manager.promptSkillDraft("1", id, "silent-hold", "/skills draft");
  const second = h.manager.promptSkillDraft("1", id, "template", "/skills draft");
  assert.deepEqual(await Promise.all([first, second]), ["started", "busy"]);
  await h.manager.cancel("1");
  const replacement = h.manager.newSession("1"), stale = h.manager.promptSkillDraft("1", id, "template", "/skills draft");
  await replacement; assert.equal(await stale, "expired");
  id = h.manager.snapshot("1").state.activeSessionId!;
  const deleted = h.manager.promptSkillDraft("1", id, "template", "/skills draft");
  await h.manager.deleteChat("1"); assert.equal(await deleted, "expired");
  assert.deepEqual(prompts(h), ["silent-hold"]);
});
test("draft is topic-bound and /learn is still a native command", async t => {
  const h = mockTelegram(t, {}, "native-commands", { hasTopicsEnabled: true });
  await h.manager.prompt("1:10", "task"); await idle(h, "1:10");
  await h.message("/skills draft", 1, "private", 20);
  assert.equal(sends(h).at(-1)!.payload.text, text("zh", "skillDraftNoSession"));
  assert.equal(sends(h).at(-1)!.payload.message_thread_id, 20);
  h.manager["runtimes"].get("1:10")!.availableCommands.set("learn", { name: "learn" });
  assert.equal(await h.manager.nativeCommand("1:10", "/learn"), true);
  assert.equal(prompts(h).at(-1), "/learn");
});
