import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { mockTelegram } from "./telegram-helpers.js";
import { until } from "./helpers.js";
import { t as text } from "../src/i18n.js";
import { Watch } from "../src/bridge/session/watch.js";
import { MAX_SKILL_BYTES } from "../src/bridge/skills/skills.js";

const sends = (h: ReturnType<typeof mockTelegram>) => h.calls.filter(c => c.method === "sendMessage");
function put(cwd: string, name = "demo", body = "# Workflow\n\nVerify the result.") {
  const path = resolve(cwd, ".agents", "skills", name, "SKILL.md"); mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `---\nname: ${name}\ndescription: A reusable workflow\n---\n${body}`); return path;
}
for (const locale of ["en", "zh"] as const) test("skills bilingual commands are local, read-only and topic scoped: " + locale, async t => {
  const h = mockTelegram(t, {}, "normal", { languageCode: locale, hasTopicsEnabled: true });
  await h.message("/skills", 1, "private", 10);
  assert.ok(String(sends(h).at(-1)!.payload.text).includes(text(locale, "skillsEmpty")));
  for (const [name, key] of [["../bad", "skillInvalidName"], ["missing", "skillMissing"]] as const) {
    await h.message("/skills " + name, 1, "private", 10); assert.equal(sends(h).at(-1)!.payload.text, text(locale, key));
  }
  const path = put(h.cwd); mkdirSync(resolve(dirname(path), "scripts"));
  const original = readFileSync(path);
  await h.message("/skills", 1, "private", 10);
  const list = String(sends(h).at(-1)!.payload.text);
  for (const value of [text(locale, "skillsTitle"), text(locale, "skillsHint"), "demo", "scripts", "A reusable workflow", String(original.length)]) assert.ok(list.includes(value), value);
  await h.message("/skills@fixture_bot demo", 1, "private", 10);
  assert.ok(sends(h).some(c => String(c.payload.text).includes("Verify the result.") && c.payload.parse_mode === "HTML"));
  writeFileSync(path, Buffer.from([0])); await h.message("/skills demo", 1, "private", 10);
  assert.equal(sends(h).at(-1)!.payload.text, text(locale, "skillSkipped"));
  assert.ok(sends(h).every(c => c.payload.message_thread_id === 10));
  assert.equal(h.launches(), 0); assert.equal(h.sent.length, 0); assert.equal(existsSync(h.stateFile), false);
  if (locale === "en") assert.doesNotMatch(JSON.stringify(sends(h)), /\p{Script=Han}/u);
});
for (const locale of ["en", "zh"] as const) test("skills injected list/read services cover all markers and empty formatting fallback: " + locale, async t => {
  let options: unknown, name = "";
  const h = mockTelegram(t, {
    listBotSkills: o => { options = o; return { skills: [{ source: "bot", name: "demo", filePath: "unused", bytes: 12, description: "", subdirs: [],
      skipped: true, invalidFrontmatter: true, nameMismatch: true }], truncatedList: true }; },
    readBotSkill: (o, n) => { options = o; name = n; return { kind: "ok", name: n, filePath: "unused", source: "bot", bytes: 0, limit: MAX_SKILL_BYTES, truncated: false, text: "", description: "", subdirs: [] }; },
  }, "normal", { languageCode: locale, api: (method, payload) => {
    if (method === "sendMessage" && payload.parse_mode === "HTML") throw { error_code: 400, description: "Bad Request: can't parse entities" };
  } });
  await h.message("/skills");
  for (const key of ["skillsNoDescription", "skillsInvalidFrontmatter", "skillsNameMismatch", "skillsSkipped", "skillsListTruncated", "skillsHint"] as const)
    assert.ok(String(sends(h).at(-1)!.payload.text).includes(text(locale, key)));
  await h.message("/skills demo"); assert.equal(name, "demo"); assert.deepEqual(options, h.manager.memoryOptions());
  assert.equal(sends(h).at(-1)!.payload.text, text(locale, "skillEmpty")); assert.equal(sends(h).at(-1)!.payload.parse_mode, undefined);
  assert.equal(h.launches(), 0); assert.equal(existsSync(h.stateFile), false);
});
test("skills share global cwd, render tables and split truncated body without writing files/state", async t => {
  const h = mockTelegram(t, {}, "normal");
  const path = put(h.cwd, "demo", "# Workflow\n\n| Step | Result |\n| --- | --- |\n| Read | Check |\n\n" + "Repeated verification.\n".repeat(2000));
  put(h.other, "demo", "WRONG_CWD_BODY"); await h.manager.setCwd("1", h.other);
  const before = readFileSync(h.stateFile), content = readFileSync(path);
  await h.message("/skills demo");
  const output = sends(h); assert.ok(output.length > 4); assert.ok(String(output[0]!.payload.text).includes(text("zh", "skillTruncated")));
  assert.ok(output.slice(1).some(c => c.payload.parse_mode === "HTML")); assert.ok(output.every(c => String(c.payload.text).length <= 4096));
  assert.doesNotMatch(JSON.stringify(output), /WRONG_CWD_BODY/);
  assert.deepEqual(readFileSync(h.stateFile), before); assert.deepEqual(readFileSync(path), content); assert.equal(h.launches(), 0);
});
for (const locale of ["en", "zh"] as const) test("skills during a running turn preserve guarded recovery, state and deadline: " + locale, async t => {
  t.mock.method(Watch.prototype, "start", () => {});
  const h = mockTelegram(t, {}, "normal", { languageCode: locale, stallRecoveryEnabled: true, stallTimeoutMs: 1000, stallBackoffBaseMs: 0 });
  put(h.cwd); const watch = h.manager["watch"]; let now = Date.now(); watch["now"] = () => now;
  await h.message("silent-hold");
  const turn = h.manager.snapshot("1").turn!, entry = watch["entries"].get(turn.sessionId)!, activity = entry.activity;
  const state = readFileSync(h.stateFile), sent = h.sent.length;
  now += 900;
  for (const command of ["/skills", "/skills demo", "/skills missing", "/skills ../bad", "/skills draft", "/skills use", "/skills use missing", "/skills use ../bad"]) {
    await h.message(command); assert.equal(entry.activity, activity); assert.equal(entry.recoverySuspended, false);
    assert.equal(h.manager.snapshot("1").turn, turn); assert.deepEqual(readFileSync(h.stateFile), state);
  }
  assert.equal(h.sent.length, sent); assert.equal(h.launches(), 1);
  now += 100; watch.tick(); assert.equal(turn.canceling, true);
  await until(() => h.events.filter(e => e.kind === "turn-end").length === 2);
});
test("skills never flush queued input and are reserved against native passthrough", async t => {
  const h = mockTelegram(t, {}, "normal", { messageBatchMs: 60_000 }); put(h.cwd);
  await h.message("pending input"); await h.message("/skills"); await h.message("/skills demo"); await h.message("/skills use");
  assert.equal(h.launches(), 0); assert.equal(h.sent.length, 0);
  assert.equal(await h.manager.nativeCommand("1", "/skills"), false);
  assert.equal(await h.manager.nativeCommand("1", "/SKILLS demo"), false); assert.equal(h.launches(), 0);
});
