import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { loadBrainConfig, loadConfig } from "../src/config.js";
import { commands, messages, UiError, UiErrorCode, t as text } from "../src/i18n.js";
import { buildSessionInstructions } from "../src/bridge/session/instructions.js";
import { buildCrossCwdSkillIndex, listBotSkills, readBotSkill, seedSkillManager,
  MAX_KNOWLEDGE_SKILL_INDEX_BYTES, MAX_SKILL_INDEX_SKILLS, MAX_SKILLS_LIST } from "../src/bridge/skills/skills.js";
import { extractSkillNamesFromToolUpdate, readSkillUsage } from "../src/bridge/skills/usage.js";
import { auditBotSkills } from "../src/bridge/skills/audit.js";
import { SkillProposalService } from "../src/bridge/skills/store.js";
import { CronScheduler } from "../src/bridge/cron/scheduler.js";
import type { IsolatedTaskOptions } from "../src/bridge/session/manager.js";
import type { PromptContentBlock } from "../src/backend/types.js";
import { StateStore } from "../src/bridge/state-store.js";
import { AcpProxy } from "../src/acp-proxy/proxy.js";
import { createDependencies } from "../src/commands/service/environment.js";
import { runService } from "../src/commands/service/execute.js";
import { runCli } from "../src/cli.js";
import { setup, until } from "./helpers.js";
import { knowledgeFixture } from "./fixture-helpers.js";
import { emitUpdate, mockTelegram, sends } from "./telegram-helpers.js";

function fixture(t: TestContext) {
  const h = knowledgeFixture(t), project = resolve(h.root, "project");
  mkdirSync(project);
  return { ...h, project };
}
const content = (name: string, body = "# Verified workflow\n\nRead the inputs and verify the final result.", description = "Reusable research notes workflow") =>
  `---\nname: ${name}\ndescription: ${description}\n---\n${body}\n`;
function skill(root: string, name: string, body?: string, description?: string) {
  const path = resolve(root, ".agents/skills", name, "SKILL.md");
  mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, content(name, body, description)); return path;
}
function tree(root: string): string {
  if (!existsSync(root)) return "missing";
  const visit = (path: string): unknown => {
    const s = lstatSync(path);
    return [path, s.mode, s.isFile() ? readFileSync(path).toString("hex") : s.isDirectory() ? readdirSync(path).sort().map(n => visit(resolve(path, n))) : "link"];
  };
  return JSON.stringify(visit(root));
}
const lastText = (h: ReturnType<typeof mockTelegram>) => String(sends(h).at(-1)?.payload.text);
const prompts = (h: ReturnType<typeof setup>) => h.sent.filter(f => f.method === "session/prompt").map(f =>
  ((f.params as { prompt: PromptContentBlock[] }).prompt).filter(b => b.type === "text").map(b => b.text).join("\n"));
const idle = async (h: ReturnType<typeof setup>, key = "1") => until(() => !h.manager.snapshot(key).turn);

for (const loader of [loadConfig, loadBrainConfig]) test(`${loader.name}: optional binding validates without creating knowledge directories`, t => {
  const h = fixture(t), unbound = { ...h.env, KNOWLEDGE_ROOT: undefined };
  const old = loader(unbound, h.root);
  assert.equal(old.knowledgeRoot, undefined); assert.equal(old.defaultCwd, h.defaultCwd);
  assert.deepEqual(loader({ ...unbound, KNOWLEDGE_ROOT: "  " }, h.root), old);
  assert.deepEqual(loader({ ...unbound, KNOWLEDGE_ROOT: h.defaultCwd + "/." }, h.root), old);
  const alias = resolve(h.root, "alias"); symlinkSync(h.defaultCwd, alias);
  assert.deepEqual(loader({ ...unbound, KNOWLEDGE_ROOT: alias }, h.root), old);
  const bound = loader({ ...h.env, KNOWLEDGE_ROOT: "  ~/knowledge/../knowledge  " }, h.root);
  assert.equal(bound.knowledgeRoot, h.knowledgeRoot); assert.equal(bound.defaultCwd, h.defaultCwd);
  const missing = resolve(h.root, "typo"), freshBrain = resolve(h.root, "fresh-brain");
  assert.throws(() => loader({ ...h.env, DEFAULT_CWD: freshBrain, KNOWLEDGE_ROOT: missing }, h.root),
    (e: unknown) => e instanceof UiError && e.code === UiErrorCode.CwdNotDirectory);
  assert.equal(existsSync(missing), false); assert.equal(existsSync(freshBrain), false);
  assert.equal(loader({ ...h.env, KNOWLEDGE_ROOT: missing }, h.root, { readOnly: true }).knowledgeRoot, missing);
  assert.equal(existsSync(missing), false);
  const file = resolve(h.root, "file"); writeFileSync(file, "not a directory");
  for (const readOnly of [false, true]) {
    for (const [path, code] of [[file, UiErrorCode.CwdNotDirectory], [h.root, UiErrorCode.CwdContainsState],
      [resolve(h.root, "state/cache/child"), UiErrorCode.CwdNotAllowed],
      [resolve(h.root, ".ssh"), UiErrorCode.CwdNotAllowed], [resolve(h.root, ".env"), UiErrorCode.CwdNotAllowed],
      [resolve(h.root, ".wanda/state"), UiErrorCode.CwdNotAllowed], [dirname(h.root), UiErrorCode.CwdNotAllowed]] as const) {
      assert.throws(() => loader({ ...h.env, KNOWLEDGE_ROOT: path }, h.root, { readOnly }),
        (e: unknown) => e instanceof UiError && e.code === code, path);
    }
  }
  // Canonical state aliases must not bypass isolation, including a still-missing target.
  const stateLink = resolve(h.root, "state-alias"); symlinkSync(resolve(h.knowledgeRoot, "state.json"), stateLink);
  writeFileSync(resolve(h.knowledgeRoot, "state.json"), "state");
  assert.throws(() => loader({ ...h.env, STATE_FILE: stateLink }, h.root),
    (e: unknown) => e instanceof UiError && e.code === UiErrorCode.CwdContainsState);
  const sensitive = resolve(h.root, ".ssh"); mkdirSync(sensitive);
  const safeAlias = resolve(h.root, "safe-alias"); symlinkSync(sensitive, safeAlias);
  assert.throws(() => loader({ ...h.env, KNOWLEDGE_ROOT: safeAlias }, h.root));
  const sensitiveAlias = resolve(h.root, ".aws"); symlinkSync(h.knowledgeRoot, sensitiveAlias);
  assert.throws(() => loader({ ...h.env, KNOWLEDGE_ROOT: sensitiveAlias }, h.root));
});

test("unbound defaults, prompt bytes, skill listing and state version retain their legacy contract", async t => {
  const h = mockTelegram(t, {}, "normal", { languageCode: "en" });
  assert.equal(h.manager.snapshot("1").state.defaultCwd, h.cwd);
  const defaultConfig = loadBrainConfig({}, h.root, { readOnly: true });
  assert.equal(defaultConfig.defaultCwd, resolve(h.root, ".wanda/workspace"));
  for (const [channel, cronTools, bytes, hash] of [
    ["telegram", "full", 5321, "c6d7fd8c3df55d6624f539ebc84c9495ec5c0e57133e4748e23d849605ac9c2c"],
    ["telegram", "readonly", 4604, "9c01979a56605544c0890fa08bca48a1792e7f391e62cf1ee1443e84674e184a"],
    ["telegram", "none", 4583, "7f01666e21222ae9ff575c2b5e4c7d48b511e959bec4b8126e48e60ff60aed6a"],
    ["acp", undefined, 3748, "f2e320edef0082ee9b188a8452b718beb3e303f43e02f6e2613e6deb5d051b0f"],
  ] as const) {
    const prompt = buildSessionInstructions({ defaultCwd: "/wanda/workspace", stateFile: "/wanda/state/state.json", allowedRoots: ["/wanda"], channel, cronTools }).text;
    assert.equal(Buffer.byteLength(prompt), bytes); assert.equal(createHash("sha256").update(prompt).digest("hex"), hash);
  }
  skill(h.cwd, "private"); skill(h.other, "external");
  assert.deepEqual(listBotSkills(h.manager.memoryOptions()).skills.map(s => s.name), ["private"]);
  await h.message("/skills"); assert.doesNotMatch(lastText(h), /\[bot\]|\[knowledge\]/);
  await h.message("/cwd"); assert.equal(lastText(h), text("en", "cwdView", { cwd: text("en", "notCreated"), defaultCwd: h.cwd }));
  await h.message("/status"); assert.doesNotMatch(lastText(h), /Knowledge library/);
  await h.message("/cwd " + h.other); await h.message("/cwd reset");
  assert.equal(h.manager.snapshot("1").state.defaultCwd, h.cwd);
  const saved = JSON.parse(readFileSync(h.stateFile, "utf8"));
  assert.equal(saved.version, 1); assert.doesNotMatch(JSON.stringify(saved), /knowledgeRoot/);
});

for (const locale of ["en", "zh"] as const) test(`Telegram binding, topic defaults, reset and actual knowledge skill invocation: ${locale}`, async t => {
  const h = mockTelegram(t, {}, "normal", { knowledgeWorkspace: true, hasTopicsEnabled: true, languageCode: locale, sessionInstructions: true });
  const knowledge = h.config.knowledgeRoot!, options = h.manager.memoryOptions();
  const botPath = skill(h.cwd, "private"), knowledgePath = skill(knowledge, "research", "KNOWLEDGE_WORKFLOW_BODY");
  skill(knowledge, "_shared"); skill(knowledge, "private", "SHADOW_BODY");
  writeFileSync(resolve(h.cwd, "BOT.md"), "BOT_IDENTITY"); writeFileSync(resolve(h.cwd, "MEMORY.md"), "BOT_FACT");
  writeFileSync(resolve(knowledge, "BOT.md"), "DO_NOT_LOAD_KNOWLEDGE_BOT");
  const before = tree(knowledge);
  assert.equal(h.manager.snapshot("1").state.defaultCwd, h.cwd);
  await h.message("/cwd"); assert.ok(lastText(h).includes(text(locale, "knowledgeRoot", { path: knowledge })));
  await h.message("/status"); assert.ok(lastText(h).includes(text(locale, "knowledgeRoot", { path: knowledge })));
  await h.message("/skills"); assert.match(lastText(h), /private \[bot\]/); assert.match(lastText(h), /research \[knowledge\]/);
  assert.doesNotMatch(lastText(h), /_shared/);
  await h.message("/skills research"); assert.ok(sends(h).some(c => String(c.payload.text).includes("KNOWLEDGE_WORKFLOW_BODY")));
  await h.message("/skills audit"); assert.ok(lastText(h).includes("research")); assert.equal(h.launches(), 0);
  await h.message("/skills use research verify"); await idle(h);
  const first = prompts(h)[0]!;
  assert.ok(first.includes(knowledgePath)); assert.ok(first.includes("Knowledge: " + knowledge));
  assert.ok(first.includes("BOT_IDENTITY")); assert.ok(first.includes("BOT_FACT"));
  assert.match(first, /research \[knowledge\]:/);
  assert.doesNotMatch(first, /SHADOW_BODY|KNOWLEDGE_WORKFLOW_BODY|DO_NOT_LOAD_KNOWLEDGE_BOT|private \[bot\]:/);
  assert.equal(h.manager.snapshot("1").state.activeSessionCwd, h.cwd);
  assert.equal(readSkillUsage(options).store.skills.research?.explicitUses, 1);
  await h.message("/cwd " + knowledge); await h.message("/new");
  assert.equal(h.manager.snapshot("1").state.activeSessionCwd, knowledge);
  await h.message("hello"); await idle(h);
  assert.ok(prompts(h).at(-1)!.includes(botPath));
  assert.match(prompts(h).at(-1)!, /private \[bot\]:/);
  assert.doesNotMatch(prompts(h).at(-1)!, /research \[knowledge\]:/);
  await h.message("/cwd " + h.other); await h.message("/new");
  assert.equal(h.manager.snapshot("1").state.activeSessionCwd, h.other);
  await h.message("hello again"); await idle(h);
  assert.match(prompts(h).at(-1)!, /research \[knowledge\]:/);
  await h.message("/topic new Knowledge");
  assert.equal(h.manager.snapshot("1:1000").state.defaultCwd, h.cwd);
  await h.message("/cwd " + h.other, 1, "private", 1000);
  await h.message("/cwd reset", 1, "private", 1000);
  assert.equal(h.manager.snapshot("1:1000").state.defaultCwd, h.cwd);
  assert.equal(h.manager.snapshot("1").state.defaultCwd, h.other);
  await h.message("/cwd reset");
  assert.equal(h.manager.snapshot("1").state.defaultCwd, h.cwd);
  assert.equal(h.manager.snapshot("1").state.activeSessionCwd, h.other, "reset only changes the next session default");
  await h.message("/new"); assert.equal(h.manager.snapshot("1").state.activeSessionCwd, h.cwd);
  assert.equal(tree(knowledge), before, "Bot assets and audit never write the knowledge tree");
  assert.ok(existsSync(resolve(h.cwd, "history")));
  const persisted = new StateStore(h.stateFile);
  assert.equal(persisted.get("1")?.defaultCwd, h.cwd);
  assert.equal(JSON.parse(readFileSync(h.stateFile, "utf8")).version, 1);
});

test("existing saved chat cwd is not migrated when a knowledge binding is added", async t => {
  const h = setup(t, { knowledgeWorkspace: true });
  h.store.set("old", { defaultCwd: h.other, updatedAt: new Date().toISOString() });
  assert.equal(h.manager.snapshot("old").state.defaultCwd, h.other);
  await h.manager.newSession("old"); assert.equal(h.manager.snapshot("old").state.activeSessionCwd, h.other);
  await h.manager.newSession("fresh", h.other); assert.equal(h.manager.snapshot("fresh").state.activeSessionCwd, h.other);
});

test("Cron reads schedules only from the Bot brain and executes implicit/explicit cwd correctly", async t => {
  const h = fixture(t), config = loadConfig(h.env, h.root), starts: IsolatedTaskOptions[] = [];
  writeFileSync(resolve(h.defaultCwd, "schedules.json"), JSON.stringify({ version: 1, jobs: [
    { id: "implicit", cron: "* * * * *", prompt: "implicit" }, { id: "explicit", cron: "* * * * *", prompt: "explicit", cwd: h.project },
  ] }));
  writeFileSync(resolve(h.knowledgeRoot, "schedules.json"), "invalid and must never be read");
  const before = tree(h.knowledgeRoot), manager = { runIsolatedTask: async (o: IsolatedTaskOptions) => {
    starts.push(o); return { status: "ok" as const, text: "done", cwd: o.cwd, durationMs: 1 };
  } };
  const scheduler = new CronScheduler(config, manager, async () => "ok", { now: () => new Date("2026-01-01T00:00:00Z") });
  t.after(() => scheduler.stop());
  const jobs = scheduler.listJobs().jobs;
  assert.deepEqual(jobs.map(j => j.cwd), [h.defaultCwd, h.project]);
  for (const job of jobs) assert.ok(scheduler.setEnabled(job.id, true));
  scheduler.tick(); await until(() => starts.length === 2 && scheduler.listJobs().jobs.every(j => !j.running));
  assert.deepEqual(starts.map(j => j.cwd), [h.defaultCwd, h.project]);
  assert.equal(jobs[0]!.cwd, h.defaultCwd);
  assert.equal(tree(h.knowledgeRoot), before);
});

test("dual skill roots share limits, reject unsafe sources, skip helpers and prefer Bot names", t => {
  const h = fixture(t), bot = skill(h.defaultCwd, "same", "BOT_BODY"), knowledge = skill(h.knowledgeRoot, "same", "KNOWLEDGE_BODY");
  const research = skill(h.knowledgeRoot, "research"); skill(h.knowledgeRoot, "_shared");
  const link = resolve(h.knowledgeRoot, ".agents/skills/linked"); symlinkSync(dirname(research), link);
  const hard = resolve(h.knowledgeRoot, ".agents/skills/hard/SKILL.md"); mkdirSync(dirname(hard)); linkSync(research, hard);
  const listing = listBotSkills(h.options);
  assert.deepEqual(listing.skills.map(s => [s.name, s.source]), [["same", "bot"], ["hard", "knowledge"], ["research", "knowledge"]]);
  assert.equal(readBotSkill(h.options, "linked").kind, "skipped"); assert.equal(readBotSkill(h.options, "hard").kind, "skipped");
  const selected = readBotSkill(h.options, "same"); assert.equal(selected.kind, "ok");
  if (selected.kind === "ok") { assert.equal(selected.filePath, bot); assert.equal(selected.source, "bot"); assert.match(selected.text, /BOT_BODY/); }
  assert.match(readFileSync(knowledge, "utf8"), /KNOWLEDGE_BODY/);
  assert.equal(readBotSkill({ ...h.options, allowedRoots: [h.defaultCwd] }, "research").kind, "skipped");
  assert.equal(readBotSkill({ ...h.options, stateFile: resolve(h.knowledgeRoot, "state.json") }, "research").kind, "skipped");
  const sensitive = resolve(h.root, ".ssh"); skill(sensitive, "secret");
  assert.equal(readBotSkill({ ...h.options, knowledgeRoot: sensitive }, "secret").kind, "skipped");
  const alias = resolve(h.root, "alias"); symlinkSync(h.knowledgeRoot, alias);
  assert.equal(readBotSkill({ ...h.options, knowledgeRoot: alias }, "same").kind, "ok", "Bot priority is independent of unsafe knowledge root");
  assert.equal(readBotSkill({ ...h.options, knowledgeRoot: alias }, "research").kind, "skipped");
  assert.equal(readBotSkill(h.options, "_shared").kind, "invalid-name");
  for (let i = 0; i < 55; i++) skill(h.knowledgeRoot, `k-${String(i).padStart(2, "0")}`);
  const capped = listBotSkills(h.options); assert.equal(capped.skills.length, MAX_SKILLS_LIST); assert.equal(capped.truncatedList, true);
  assert.equal(capped.skills[0]?.source, "bot");
});

test("cross-cwd indexes cover only non-native roots with shared count/byte budgets", t => {
  const h = fixture(t), bot = skill(h.defaultCwd, "private"), knowledge = skill(h.knowledgeRoot, "research");
  skill(h.knowledgeRoot, "private");
  for (const channel of ["telegram", "acp"] as const) {
    const native = buildSessionInstructions({ ...h.options, sessionCwd: h.knowledgeRoot, channel }).text;
    assert.ok(native.includes(bot)); assert.ok(!native.includes(knowledge)); assert.match(native, /Knowledge:/);
    assert.match(native, /Prefer knowledge_search to locate notes, then read files\./);
    assert.ok(native.includes(h.defaultCwd)); assert.match(native, /BOT.md, MEMORY.md, history\/, schedules.json remain/);
    const other = buildSessionInstructions({ ...h.options, sessionCwd: h.project, channel }).text;
    assert.ok(other.includes(bot)); assert.ok(other.includes(knowledge)); assert.match(other, /research \[knowledge\]/);
    const atBrain = buildCrossCwdSkillIndex(h.options, h.defaultCwd);
    assert.ok(atBrain.includes(knowledge)); assert.ok(!atBrain.includes(bot));
  }
  assert.equal(buildCrossCwdSkillIndex({ ...h.options, knowledgeRoot: undefined }, h.defaultCwd), "");
  for (let i = 0; i < 35; i++) skill(i < 10 ? h.defaultCwd : h.knowledgeRoot, `skill-${i}`, undefined, "Short description");
  const index = buildCrossCwdSkillIndex(h.options, h.project);
  assert.ok(Buffer.byteLength(index) <= MAX_KNOWLEDGE_SKILL_INDEX_BYTES);
  assert.ok(index.split("\n").filter(l => l.startsWith("- ")).length <= MAX_SKILL_INDEX_SKILLS);
  assert.match(index, /skills omitted/); assert.match(index, /\[bot\]/); assert.match(index, /\[knowledge\]/);
});

test("ACP proxy preserves host cwd, binds once, indexes both roots, and records knowledge telemetry", t => {
  const h = fixture(t), config = loadBrainConfig(h.env, h.root), proxy = new AcpProxy(config);
  const bot = skill(h.defaultCwd, "private"), knowledge = skill(h.knowledgeRoot, "research");
  const before = tree(h.knowledgeRoot);
  const wire = (frame: object) => JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n";
  const up = (frame: object) => JSON.parse(proxy.upstream(wire(frame)));
  const down = (frame: object) => proxy.downstream(wire(frame));
  for (const [i, cwd] of [h.knowledgeRoot, h.project, h.defaultCwd].entries()) {
    const id = `s${i}`;
    assert.equal(up({ id, method: "session/new", params: { cwd } }).params.cwd, cwd);
    down({ id, result: { sessionId: id } });
    const promptId = `p${i}`, prompt = up({ id: promptId, method: "session/prompt", params: { sessionId: id, prompt: "hello" } }).params.prompt;
    assert.ok(prompt.includes("Knowledge: " + h.knowledgeRoot)); assert.equal(prompt.includes(knowledge), cwd !== h.knowledgeRoot);
    assert.equal(prompt.includes(bot), cwd !== h.defaultCwd);
    down({ method: "session/update", params: { sessionId: id, update: { sessionUpdate: "tool_call", toolCallId: "read", title: "Read", rawInput: { path: knowledge }, status: "completed" } } });
    down({ id: promptId, result: { stopReason: "end_turn" } });
    assert.equal(up({ id: `second-${i}`, method: "session/prompt", params: { sessionId: id, prompt: "second" } }).params.prompt, "second");
    down({ id: `second-${i}`, result: { stopReason: "end_turn" } });
  }
  const usage = readSkillUsage(h.options); assert.equal(usage.store.skills.research?.uses, 3); assert.equal(usage.store.skills.research?.channels.acp, 3);
  assert.ok(existsSync(resolve(h.defaultCwd, "history"))); assert.equal(tree(h.knowledgeRoot), before);
});

test("Telegram tool telemetry recognizes both actual roots and supporting files once per turn", async t => {
  const h = mockTelegram(t, {}, "normal", { knowledgeWorkspace: true }), knowledge = h.config.knowledgeRoot!;
  const bot = skill(h.cwd, "private"), path = skill(knowledge, "research");
  assert.deepEqual(extractSkillNamesFromToolUpdate(h.cwd, { rawInput: { command: `read '${bot}' '${path}'` } }, [h.root], knowledge), ["private", "research"]);
  assert.deepEqual(extractSkillNamesFromToolUpdate(h.cwd, { rawInput: { cwd: knowledge, path: ".agents/skills/research/references/a.md" } }, [h.root], knowledge), ["research"]);
  assert.deepEqual(extractSkillNamesFromToolUpdate(h.cwd, { rawInput: { path } }, [h.cwd], knowledge), []);
  assert.deepEqual(extractSkillNamesFromToolUpdate(h.cwd, { rawInput: { path: `${knowledge}/.agents/skills/../research/SKILL.md` } }, [h.root], knowledge), []);
  await h.manager.prompt("1", "silent-hold");
  for (const [i, file] of [bot, path, path].entries()) await emitUpdate(h, { sessionUpdate: "tool_call", toolCallId: String(i), title: "read", rawInput: { path: file }, status: "completed" });
  await h.client["request"]("test/finish", { sessionId: h.manager.snapshot("1").state.activeSessionId }).promise;
  await idle(h);
  const usage = readSkillUsage(h.manager.memoryOptions());
  for (const name of ["private", "research"]) { assert.equal(usage.store.skills[name]?.uses, 1); assert.equal(usage.store.skills[name]?.channels.telegram, 1); }
});

test("read-only audit and CLI resolve references under each root, detect cross-root overlap, and ignore knowledge builtin version", async t => {
  const h = fixture(t);
  const body = "# Research report analysis workflow\n\nRead references/good.md then scripts/missing.sh and verify results.";
  skill(h.defaultCwd, "bot-research", body); const k = skill(h.knowledgeRoot, "knowledge-research", body);
  mkdirSync(resolve(dirname(k), "references")); writeFileSync(resolve(dirname(k), "references/good.md"), "verified reference");
  skill(h.knowledgeRoot, "skill-manager", "External custom manager");
  const invalid = skill(h.knowledgeRoot, "bad"); writeFileSync(invalid, "# Missing metadata\n\nA long enough skill body.");
  const before = tree(h.root), report = auditBotSkills(h.options, { now: new Date("2099-01-01T00:00:00Z") });
  assert.deepEqual(report.skills.map(s => s.name), ["bot-research", "bad", "knowledge-research", "skill-manager"]);
  assert.ok(report.findings.some(f => f.code === "invalid_frontmatter" && f.skill === "bad"));
  assert.ok(report.findings.some(f => f.code === "never_used" && f.skill === "knowledge-research"));
  assert.ok(report.findings.some(f => f.code === "potential_overlap" && f.relatedSkill === "knowledge-research"));
  assert.ok(report.findings.some(f => f.code === "broken_reference" && f.skill === "bot-research" && f.path === "references/good.md"));
  assert.ok(!report.findings.some(f => f.code === "broken_reference" && f.skill === "knowledge-research" && f.path === "references/good.md"));
  assert.ok(report.findings.some(f => f.code === "broken_reference" && f.skill === "knowledge-research" && f.path === "scripts/missing.sh"));
  assert.ok(!report.findings.some(f => f.code.startsWith("builtin_")));
  const output: string[] = [];
  assert.equal(await runCli(["skills", "audit", "--json"], { appRoot: h.root, home: h.root, cwd: h.root, env: h.env,
    stdout: line => output.push(line), stderr: line => assert.fail(line) }), 0);
  assert.ok(JSON.parse(output.at(-1)!).skills.some((s: { name: string }) => s.name === "knowledge-research"));
  assert.equal(tree(h.root), before);
});

test("seed, propose, approve and rollback never target knowledge skills; short IDs remain scoped", t => {
  const h = fixture(t); skill(h.knowledgeRoot, "research", "ORIGINAL_KNOWLEDGE");
  const before = tree(h.knowledgeRoot);
  assert.equal(seedSkillManager(h.options).kind, "seeded");
  assert.ok(existsSync(resolve(h.defaultCwd, ".agents/skills/skill-manager/SKILL.md")));
  const service = new SkillProposalService(h.options);
  for (const action of ["update", "delete"] as const) {
    const result = service.propose({ name: "research", action, rationale: "test private isolation", ...(action === "update" ? { content: content("research") } : {}) });
    assert.equal(result.kind, "error", "knowledge-only skills are not proposal targets");
  }
  const proposal = service.propose({ name: "research", action: "create", rationale: "private workflow", content: content("research", "BOT_PRIVATE_COPY") });
  assert.equal(proposal.kind, "ok"); if (proposal.kind !== "ok" || !proposal.proposal) return assert.fail("missing proposal");
  const p = proposal.proposal;
  assert.match(p.proposalId, /^[a-f0-9]{8}$/); assert.equal(p.before.files["SKILL.md"], null);
  assert.equal(tree(h.knowledgeRoot), before);
  assert.equal(service.approve(p.proposalId).kind, "ok");
  const botPath = resolve(h.defaultCwd, ".agents/skills/research/SKILL.md"); assert.match(readFileSync(botPath, "utf8"), /BOT_PRIVATE_COPY/);
  const history = service.history(); assert.equal(history.kind, "ok");
  if (history.kind !== "ok" || !history.entries?.[0]) return assert.fail("missing ledger entry");
  const entry = history.entries[0]; assert.equal(service.rollback(entry.entryId).kind, "ok");
  assert.equal(existsSync(botPath), false); assert.equal(tree(h.knowledgeRoot), before);
  assert.equal(JSON.parse(readFileSync(resolve(h.root, "state/skill-proposals.json"), "utf8")).version, 2);
  assert.equal(JSON.parse(readFileSync(resolve(h.root, "state/skill-history.json"), "utf8")).version, 1);
});

test("doctor checks configured knowledge existence/type/isolation, stays silent when absent, and never mkdirs", async t => {
  const h = fixture(t), envFile = resolve(h.root, ".env"), node = resolve(h.root, "bin/node");
  mkdirSync(dirname(node)); writeFileSync(node, "offline node"); mkdirSync(resolve(h.root, "dist")); writeFileSync(resolve(h.root, "dist/index.js"), "fixture");
  const deps = createDependencies({ platform: "darwin", home: h.root, repoRoot: h.root, cwd: h.root, execPath: node, uid: 501, env: {},
    run: () => ({ code: 0, stdout: "v24.18.0" }) });
  const run = async (knowledgeRoot?: string) => {
    const env = { ...h.env, KNOWLEDGE_ROOT: knowledgeRoot };
    writeFileSync(envFile, Object.entries(env).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}=${v}`).join("\n"), { mode: 0o600 });
    const before = tree(h.root), result = await runService(["doctor", "--dry-run", "--env-file", envFile], deps);
    assert.equal(tree(h.root), before); return result;
  };
  assert.doesNotMatch((await run()).output, /KNOWLEDGE_ROOT/);
  for (const path of [h.knowledgeRoot, "knowledge", h.defaultCwd]) {
    const r = await run(path); assert.match(r.output, /\[OK\] KNOWLEDGE_ROOT/); assert.equal(r.exitCode, 0);
  }
  const file = resolve(h.root, "not-directory"); writeFileSync(file, "file");
  for (const path of [resolve(h.root, "missing"), file, h.root, dirname(h.root), resolve(h.root, ".ssh"), resolve(h.root, "state/cache")]) {
    const r = await run(path); assert.match(r.output, /\[FAIL\] KNOWLEDGE_ROOT/); assert.equal(r.exitCode, 1);
  }
  assert.equal(existsSync(resolve(h.root, "missing")), false);
});

test("numeric skill commands match the menu, aliases, mentions and explicit usage", async t => {
  const h = mockTelegram(t, {}, "normal", { knowledgeWorkspace: true, languageCode: "zh" });
  const path = skill(h.config.knowledgeRoot!, "3d-render", "RENDER_BODY", "Render a 3D scene");
  await h.ui.registerCommands();
  const menu = h.calls.find(c => c.method === "setMyCommands")!.payload.commands as Array<{ command: string }>;
  assert.ok(menu.some(c => c.command === "3d_render"));
  const before = h.calls.length;
  await h.message("/3d_render@other_bot cube");
  assert.equal(h.calls.length, before); assert.equal(prompts(h).length, 0);
  await h.message("/9_missing");
  assert.equal(lastText(h), text("zh", "unknownCommand")); assert.equal(prompts(h).length, 0);
  for (const command of ["/3d_render cube", "/3d-render cube", "/3D_RENDER@fixture_bot\ncube"]) {
    await h.message(command); await idle(h);
    assert.ok(prompts(h).at(-1)?.includes(path)); assert.ok(prompts(h).at(-1)?.includes("cube"));
  }
  assert.equal(readSkillUsage(h.manager.memoryOptions()).store.skills["3d-render"]?.explicitUses, 3);
});

test("skills work as direct Telegram slash commands, carry reply context, and register in menu without colliding", async t => {
  const h = mockTelegram(t, {}, "normal", { knowledgeWorkspace: true, languageCode: "zh", sessionInstructions: true });
  const knowledge = h.config.knowledgeRoot!, options = h.manager.memoryOptions();
  skill(h.cwd, "skill-manager", "meta", "Meta skill manager");
  const queryPath = skill(knowledge, "query", "QUERY_BODY", "Query personal vault");
  const articlePath = skill(knowledge, "create-article", "ARTICLE_BODY", "Write long-form article");
  skill(knowledge, "status", "COLLIDE_BUILTIN", "Collides with built-in /status");
  skill(knowledge, "a".repeat(33), "TOO_LONG", "Too long for Telegram menu");

  await h.ui.registerCommands();
  const zhMenu = (h.calls.find(c => c.method === "setMyCommands" && c.payload.language_code === "zh")?.payload.commands ?? []) as Array<{ command: string; description: string }>;
  assert.ok(zhMenu.some(c => c.command === "query" && c.description.startsWith("[知识库] ")));
  assert.ok(zhMenu.some(c => c.command === "create_article" && c.description.startsWith("[知识库] ")));
  assert.equal(zhMenu.some(c => c.command === "skill_manager"), false);
  assert.equal(zhMenu.filter(c => c.command === "status").length, 1);
  assert.equal(zhMenu.some(c => c.command.length > 32), false);

  await h.message("/query 查一下我的原则"); await idle(h);
  assert.ok(prompts(h).at(-1)!.includes(queryPath));
  assert.ok(prompts(h).at(-1)!.includes("查一下我的原则"));
  assert.equal(readSkillUsage(options).store.skills.query?.explicitUses, 1);

  await h.message("/create_article 写一篇关于 Wanda 的文章"); await idle(h);
  assert.ok(prompts(h).at(-1)!.includes(articlePath));
  assert.ok(prompts(h).at(-1)!.includes("写一篇关于 Wanda 的文章"));
  assert.equal(readSkillUsage(options).store.skills["create-article"]?.explicitUses, 1);

  await h.media({
    text: "/query",
    entities: [{ type: "bot_command", offset: 0, length: 6 }],
    reply_to_message: { message_id: 50, date: 1, chat: { id: 1, type: "private" }, from: { id: 1, is_bot: false, first_name: "U" }, text: "被引用的原始文章片段" },
  });
  await idle(h);
  assert.ok(prompts(h).at(-1)!.includes(queryPath));
  assert.ok(prompts(h).at(-1)!.includes("被引用的原始文章片段"));

  await h.message("/does_not_exist");
  assert.equal(lastText(h), text("zh", "unknownCommand"));
});

test("Telegram skill menu caps at 100 unique commands after filtering and normalization", async t => {
  const name32 = "a".repeat(32);
  const skills = [name32, name32 + "b", "invalid.name", "Upper", "skill-manager", "status", "hidden", "first-name", "first_name", "fallback",
    ...Array.from({ length: 100 }, (_, i) => "tool-" + i)].map(name => ({
    name, description: name === "fallback" ? "" : name, skipped: name === "hidden", source: "bot" as const,
    filePath: "", bytes: 0, subdirs: [], invalidFrontmatter: false, nameMismatch: false,
  }));
  const h = mockTelegram(t, { listBotSkills: () => ({ skills, truncatedList: false }) }, "normal", { locale: "en" });
  await h.ui.registerCommands();
  const menu = h.calls.find(c => c.method === "setMyCommands")!.payload.commands as { command: string; description: string }[];
  const names = menu.map(c => c.command);
  assert.equal(menu.length, 100); assert.equal(new Set(names).size, 100);
  assert.deepEqual(names.slice(0, commands("en").length), commands("en").map(c => c.command));
  assert.deepEqual(names.slice(commands("en").length), [name32, "first_name", "fallback",
    ...Array.from({ length: 97 - commands("en").length }, (_, i) => "tool_" + i)]);
  for (const [name, body] of [["first_name", "first-name"], ["fallback", "fallback"]] as const)
    assert.equal(menu.find(c => c.command === name)?.description, text("en", "skillLabel") + body);
});

test("Telegram description limit includes the localized prefix and preserves whole Unicode code points", async t => {
  // skillDescription already caps the body at 160; stretch the label to exercise the outer limit.
  const original = messages.en.knowledgeLabel;
  t.after(() => { messages.en.knowledgeLabel = original; });
  messages.en.knowledgeLabel = "k".repeat(91);
  const skills = [158, 159, 160].map(n => ({ name: "tool" + n, description: "🧠".repeat(n),
    source: "knowledge" as const, skipped: false, filePath: "", bytes: 0, subdirs: [], invalidFrontmatter: false, nameMismatch: false }));
  const h = mockTelegram(t, { listBotSkills: () => ({ skills, truncatedList: false }) }, "normal", { locale: "en" });
  await h.ui.registerCommands();
  const menu = h.calls.find(c => c.method === "setMyCommands")!.payload.commands as { description: string }[];
  assert.deepEqual(menu.slice(-3).map(c => c.description), [158, 159, 159].map(n => messages.en.knowledgeLabel + "🧠".repeat(n)));
});

for (const [arg, instructions, skipFlush] of [
  ["--no-flush", undefined, true], ["--no-flush\n  keep this", "keep this", true],
  ["--no-flush-extra", "--no-flush-extra", false], ["before --no-flush", "before --no-flush", false],
  ["--no-flush=true", "--no-flush=true", false],
] as const) test("/compact flag boundary: " + JSON.stringify(arg), async t => {
  const h = mockTelegram(t);
  const compact = t.mock.method(h.manager, "compact", async () => undefined);
  await h.message("/compact " + arg);
  assert.deepEqual(compact.mock.calls.map(c => c.arguments), [["1", instructions, { skipFlush }]]);
  assert.equal(h.launches(), 0);
});

for (const knowledgeSkills of [undefined, [], ["alpha", "beta"]])
  test("/status KNOWLEDGE_SKILLS " + JSON.stringify(knowledgeSkills), async t => {
    const h = mockTelegram(t, {}, "normal", { knowledgeWorkspace: true, knowledgeSkills, locale: "en" });
    await h.message("/status");
    assert.deepEqual(lastText(h).split("\n").filter(line => line.startsWith("KNOWLEDGE_SKILLS:")),
      knowledgeSkills === undefined ? [] : ["KNOWLEDGE_SKILLS: " + (knowledgeSkills.length ? "2 selected" : "NONE")]);
    assert.equal(h.launches(), 0);
  });
