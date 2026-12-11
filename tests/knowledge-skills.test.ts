import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { loadBrainConfig, loadConfig } from "../src/config.js";
import { AcpProxy } from "../src/backend/agy/proxy.js";
import { buildSessionInstructions } from "../src/bridge/session/instructions.js";
import { auditBotSkills } from "../src/bridge/skills/audit.js";
import { buildCrossCwdSkillIndex, listBotSkills, readBotSkill, snapshotBotSkills, type SkillOptions } from "../src/bridge/skills/skills.js";
import { runCli } from "../src/cli.js";
import type { PromptContentBlock } from "../src/backend/types.js";
import { temp, until } from "./helpers.js";
import { mockTelegram } from "./telegram-helpers.js";

function fixture(t: TestContext) {
  const root = temp(t), defaultCwd = resolve(root, "brain"), knowledgeRoot = resolve(root, "knowledge");
  mkdirSync(defaultCwd); mkdirSync(knowledgeRoot);
  const stateFile = resolve(root, "state/state.json");
  const options: SkillOptions = { defaultCwd, knowledgeRoot, stateFile, allowedRoots: [root] };
  const env = { DEFAULT_CWD: defaultCwd, KNOWLEDGE_ROOT: knowledgeRoot, STATE_FILE: stateFile, ALLOWED_CWD_ROOTS: root,
    TELEGRAM_BOT_TOKEN: "42:offline-test-only", TELEGRAM_ALLOWED_USER_IDS: "123", AUTO_SEED_SKILL_MANAGER: "false", WANDA_MCP_ENABLED: "false" };
  return { root, defaultCwd, knowledgeRoot, options, env };
}
function skill(root: string, name: string, body = "Read inputs and verify the final output.") {
  const path = resolve(root, ".agents/skills", name, "SKILL.md");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `---\nname: ${name}\ndescription: Workflow for ${name}\n---\n${body}\n`);
  return path;
}

for (const loader of [loadConfig, loadBrainConfig]) test(`${loader.name}: strict knowledge subset parsing, deduplication and no startup disk-name validation`, t => {
  const h = fixture(t), base = loader(h.env, h.root);
  assert.equal(Object.hasOwn(base, "knowledgeSkills"), false);
  for (const value of [undefined, "", " \t "])
    assert.deepEqual(loader({ ...h.env, KNOWLEDGE_SKILLS: value }, h.root), base);
  assert.deepEqual(loader({ ...h.env, KNOWLEDGE_SKILLS: " NONE " }, h.root).knowledgeSkills, []);
  assert.deepEqual(loader({ ...h.env, KNOWLEDGE_SKILLS: "query, create-article,query,not-on-disk" }, h.root).knowledgeSkills,
    ["query", "create-article", "not-on-disk"]);
  assert.deepEqual(loader({ ...h.env, KNOWLEDGE_SKILLS: "none,3d-render,a" }, h.root).knowledgeSkills, ["none", "3d-render", "a"]);
  const fifty = Array.from({ length: 50 }, (_, i) => `skill-${i}`).join(",");
  assert.equal(loader({ ...h.env, KNOWLEDGE_SKILLS: fifty }, h.root).knowledgeSkills?.length, 50);
  for (const value of [",", "query,", ",query", "query,,other", "query, ,other", "NONE,query", "NONE,NONE", "Query", "../secret", "a_b", "-bad", "bad-", "a".repeat(65), fifty + ",extra", "query\nother"]) {
    const fresh = resolve(h.root, "not-created");
    assert.throws(() => loader({ ...h.env, DEFAULT_CWD: fresh, KNOWLEDGE_SKILLS: value }, h.root), /Invalid KNOWLEDGE_SKILLS \(values omitted\)/);
    assert.equal(existsSync(fresh), false);
  }
  for (const root of [undefined, "", "   "]) for (const subset of ["NONE", "query"]) {
    assert.throws(() => loader({ ...h.env, KNOWLEDGE_ROOT: root, KNOWLEDGE_SKILLS: subset }, h.root), /requires KNOWLEDGE_ROOT/);
  }
});

for (const loader of [loadConfig, loadBrainConfig]) test(`${loader.name}: same-directory knowledge bindings remain private, even with NONE or a nonmatching whitelist`, t => {
  const h = fixture(t), path = skill(h.defaultCwd, "private"), alias = resolve(h.root, "alias");
  symlinkSync(h.defaultCwd, alias);
  for (const root of [h.defaultCwd, alias]) for (const subset of ["NONE", "unrelated"]) {
    const config = loader({ ...h.env, KNOWLEDGE_ROOT: root, KNOWLEDGE_SKILLS: subset }, h.root);
    assert.equal(config.knowledgeRoot, undefined);
    const options = { ...config, allowedRoots: config.allowedCwdRoots };
    assert.deepEqual(listBotSkills(options).skills.map(s => [s.name, s.source]), [["private", "bot"]]);
    const read = readBotSkill(options, "private"); assert.equal(read.kind, "ok");
    if (read.kind === "ok") assert.equal(read.filePath, path);
    assert.ok(buildCrossCwdSkillIndex(options, h.knowledgeRoot).includes(path));
    assert.deepEqual(auditBotSkills(options).skills.map(s => s.name), ["private"]);
  }
});

test("subset discovery filters before caps, preserves private priority and private snapshots", t => {
  const h = fixture(t), privatePath = skill(h.defaultCwd, "private"), sharedPath = skill(h.defaultCwd, "same");
  skill(h.knowledgeRoot, "same", "KNOWLEDGE_SHADOW");
  for (let i = 0; i < 60; i++) skill(h.knowledgeRoot, `a-${i}`);
  const chosenPath = skill(h.knowledgeRoot, "z-chosen"), hiddenPath = skill(h.knowledgeRoot, "hidden");
  const options = { ...h.options, knowledgeSkills: ["z-chosen", "same", "missing"] };
  const listing = listBotSkills(options);
  assert.equal(listing.truncatedList, false);
  assert.deepEqual(listing.skills.map(s => [s.name, s.source]), [["private", "bot"], ["same", "bot"], ["z-chosen", "knowledge"]]);
  assert.equal(readBotSkill(options, "hidden").kind, "missing");
  assert.equal(readBotSkill(options, "missing").kind, "missing");
  for (const [name, path] of [["private", privatePath], ["same", sharedPath], ["z-chosen", chosenPath]]) {
    const read = readBotSkill(options, name!); assert.equal(read.kind, "ok");
    if (read.kind === "ok") assert.equal(read.filePath, path);
  }
  const index = buildCrossCwdSkillIndex(options, h.root);
  for (const path of [privatePath, sharedPath, chosenPath]) assert.ok(index.includes(path));
  assert.ok(!index.includes(hiddenPath)); assert.doesNotMatch(index, /omitted|a-\d/);
  assert.deepEqual(snapshotBotSkills(options), snapshotBotSkills(h.options));
  const none = { ...options, knowledgeSkills: [] };
  assert.deepEqual(listBotSkills(none).skills.map(s => s.name), ["private", "same"]);
  assert.equal(readBotSkill(none, "z-chosen").kind, "missing");
  assert.doesNotMatch(buildCrossCwdSkillIndex(none, h.root), /\[knowledge\]/);
  // Explicit same-root callers (without loadConfig) must also keep private skills.
  assert.equal(readBotSkill({ ...none, knowledgeRoot: h.defaultCwd }, "private").kind, "ok");
  assert.equal(listBotSkills({ ...none, knowledgeRoot: h.defaultCwd }).skills.length, 2);
});

test("hidden unsafe skills do not degrade filtered audits; selected unsafe skills still do", t => {
  const h = fixture(t); skill(h.defaultCwd, "private");
  const selected = skill(h.knowledgeRoot, "selected"), unsafe = resolve(h.knowledgeRoot, ".agents/skills/unsafe");
  symlinkSync(dirname(selected), unsafe);
  for (let i = 0; i < 55; i++) skill(h.knowledgeRoot, `hidden-${i}`);
  const options = { ...h.options, knowledgeSkills: ["selected"] }, now = new Date("2099-01-01T00:00:00Z");
  const report = auditBotSkills(options, { now });
  assert.equal(report.degraded, false);
  assert.deepEqual(report.skills.map(s => s.name), ["private", "selected"]);
  assert.ok(report.findings.every(f => ["private", "selected"].includes(f.skill) && (!f.relatedSkill || ["private", "selected"].includes(f.relatedSkill))));
  assert.equal(auditBotSkills({ ...options, knowledgeSkills: ["unsafe"] }).degraded, true);
  assert.equal(readBotSkill({ ...options, knowledgeSkills: ["unsafe"] }, "unsafe").kind, "skipped");
  assert.equal(readBotSkill(options, "unsafe").kind, "missing");
  const brokenRoot = resolve(h.root, "broken-knowledge"); symlinkSync(h.knowledgeRoot, brokenRoot);
  const none = auditBotSkills({ ...options, knowledgeRoot: brokenRoot, knowledgeSkills: [] });
  assert.equal(none.degraded, false); assert.deepEqual(none.skills.map(s => s.name), ["private"]);
  assert.equal(readFileSync(selected, "utf8").includes("Read inputs"), true);
});

test("unconfigured prompt bytes remain unchanged; both prompt channels filter the same cross-cwd index", t => {
  const h = fixture(t), chosen = skill(h.knowledgeRoot, "chosen"), hidden = skill(h.knowledgeRoot, "hidden");
  for (const channel of ["telegram", "acp"] as const) {
    const options = { ...h.options, sessionCwd: h.defaultCwd, channel };
    assert.equal(buildSessionInstructions(options).text, buildSessionInstructions({ ...options, knowledgeSkills: undefined }).text);
    const filtered = buildSessionInstructions({ ...options, knowledgeSkills: ["chosen"] }).text;
    assert.ok(filtered.includes(chosen)); assert.ok(!filtered.includes(hidden));
    const none = buildSessionInstructions({ ...options, knowledgeSkills: [] }).text;
    assert.ok(!none.includes(chosen)); assert.ok(!none.includes(hidden));
    assert.ok(none.includes("Knowledge: " + h.knowledgeRoot)); assert.match(none, /Prefer knowledge_search/);
  }
});

for (const subset of ["NONE", "selected"]) test(`ACP proxy passes ${subset} to first-turn instructions`, t => {
  const h = fixture(t), privatePath = skill(h.defaultCwd, "private"), selected = skill(h.knowledgeRoot, "selected"), hidden = skill(h.knowledgeRoot, "hidden");
  const proxy = new AcpProxy(loadBrainConfig({ ...h.env, KNOWLEDGE_SKILLS: subset }, h.root));
  const wire = (frame: object) => JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n";
  proxy.upstream(wire({ id: 1, method: "session/new", params: { cwd: h.root } }));
  proxy.downstream(wire({ id: 1, result: { sessionId: "s1" } }));
  const prompt = JSON.parse(proxy.upstream(wire({ id: 2, method: "session/prompt", params: { sessionId: "s1", prompt: "hello" } }))).params.prompt as string;
  assert.ok(prompt.includes(privatePath)); assert.equal(prompt.includes(selected), subset !== "NONE"); assert.ok(!prompt.includes(hidden));
});

for (const subset of ["NONE", "selected"]) test(`CLI audit consumes ${subset} without exposing filtered findings`, async t => {
  const h = fixture(t); skill(h.defaultCwd, "private"); skill(h.knowledgeRoot, "selected"); skill(h.knowledgeRoot, "hidden", "");
  const output: string[] = [];
  assert.equal(await runCli(["skills", "audit", "--json"], { appRoot: h.root, home: h.root, cwd: h.root,
    env: { ...h.env, KNOWLEDGE_SKILLS: subset }, stdout: line => output.push(line), stderr: line => assert.fail(line) }), 0);
  const report = JSON.parse(output.at(-1)!);
  assert.deepEqual(report.skills.map((s: { name: string }) => s.name), subset === "NONE" ? ["private"] : ["private", "selected"]);
  assert.ok(!JSON.stringify(report).includes("hidden")); assert.equal(report.degraded, false);
});

for (const languageCode of ["zh", "en"]) for (const knowledgeSkills of [[], ["selected"]]) test(`Telegram ${languageCode} subset ${knowledgeSkills.join() || "NONE"}: menus, reads, invocation, audit, status and session instructions`, async t => {
  const h = mockTelegram(t, {}, "normal", { knowledgeWorkspace: true, knowledgeSkills, languageCode, sessionInstructions: true });
  const privatePath = skill(h.cwd, "private"), selectedPath = skill(h.config.knowledgeRoot!, "selected"), hiddenPath = skill(h.config.knowledgeRoot!, "hidden");
  const lastText = () => String(h.calls.filter(c => c.method === "sendMessage").at(-1)?.payload.text);
  assert.deepEqual(h.manager.memoryOptions().knowledgeSkills, knowledgeSkills);
  h.manager.memoryOptions().knowledgeSkills!.push("mutation");
  assert.deepEqual(h.manager.memoryOptions().knowledgeSkills, knowledgeSkills, "options must not mutate live config");
  await h.ui.registerCommands();
  const menus = h.calls.filter(c => c.method === "setMyCommands"); assert.ok(menus.length > 0);
  for (const menu of menus) {
    const commands = (menu.payload.commands as Array<{ command: string }>).map(c => c.command);
    assert.ok(commands.includes("private")); assert.equal(commands.includes("selected"), knowledgeSkills.length > 0); assert.ok(!commands.includes("hidden"));
  }
  await h.message("/status"); assert.match(lastText(), knowledgeSkills.length ? /KNOWLEDGE_SKILLS: 1/ : /KNOWLEDGE_SKILLS: NONE/);
  await h.message("/skills"); assert.match(lastText(), /private/); assert.doesNotMatch(lastText(), /hidden/);
  await h.message("/skills audit"); assert.match(lastText(), /private/); assert.doesNotMatch(lastText(), /hidden/);
  await h.message("/skills hidden"); assert.ok(!lastText().includes(hiddenPath));
  await h.message("/skills use hidden"); await h.message("/hidden");
  if (!knowledgeSkills.length) { await h.message("/skills use selected"); await h.message("/selected"); }
  assert.equal(h.sent.filter(f => f.method === "session/prompt").length, 0, "hidden skills must not submit prompts (native-command discovery may initialize ACP)");
  await h.message("/private verify"); await until(() => !h.manager.snapshot("1").turn);
  const first = h.sent.find(f => f.method === "session/prompt")!;
  const prompt = (first.params as { prompt: PromptContentBlock[] }).prompt.filter(b => b.type === "text").map(b => b.text).join("\n");
  assert.ok(prompt.includes(privatePath)); assert.ok(!prompt.includes(hiddenPath)); assert.equal(prompt.includes(selectedPath), knowledgeSkills.length > 0);
  if (knowledgeSkills.length) {
    await h.message("/skills selected"); assert.match(lastText(), /Workflow for selected/);
    await h.message("/skills use selected check"); await until(() => !h.manager.snapshot("1").turn);
    await h.message("/selected verify"); await until(() => !h.manager.snapshot("1").turn);
    assert.equal(h.sent.filter(f => f.method === "session/prompt").length, 3);
  }
});
