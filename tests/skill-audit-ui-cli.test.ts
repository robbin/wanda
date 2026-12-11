import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { runCli } from "../src/cli.js";
import { parseSkillsArgs } from "../src/bridge/skills/cli.js";
import { SkillProposalService } from "../src/bridge/skills/proposals.js";
import { BUILTIN_SKILL_MANAGER_MD } from "../src/bridge/skills/skills.js";
import { recordSkillUsage } from "../src/bridge/skills/usage.js";
import { skillDraftPrompt } from "../src/i18n.js";
import { mockTelegram } from "./telegram-helpers.js";
import { temp } from "./helpers.js";

function put(cwd: string, name: string, content = `---\nname: ${name}\ndescription: verified workflow\n---\nCheck outputs.`) {
  const path = resolve(cwd, ".agents/skills", name, "SKILL.md"); mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, content); return path;
}
function tree(root: string): unknown[] {
  const out: unknown[] = [];
  const walk = (p: string) => { for (const name of readdirSync(p).sort()) { const file = resolve(p, name), s = statSync(file); if (s.isDirectory()) walk(file); else out.push([relative(root, file), s.mode, s.mtimeMs, readFileSync(file).toString("base64")]); } };
  walk(root); return out;
}
for (const locale of ["zh", "en"] as const) test("audit and list are read-only without ACP, state/locale writes or queued flush: " + locale, async t => {
  const h = mockTelegram(t, {}, "normal", { languageCode: locale, messageBatchMs: 60_000 });
  put(h.cwd, "demo");
  await h.message("pending input"); const before = tree(h.root), sent = h.sent.length;
  h.setLanguage(locale === "zh" ? "en" : "zh");
  await h.message("/skills audit"); await h.message("/skills");
  assert.deepEqual(tree(h.root), before); assert.equal(h.sent.length, sent); assert.equal(h.launches(), 0);
  const text = h.calls.filter(c => c.method === "sendMessage").map(c => c.payload.text).join("\n");
  assert.match(text, locale === "zh" ? /Skill audit|Unused/ : /技能巡检|未使用/);
  await h.message("/skills audit extra"); assert.equal(h.sent.length, sent);
});

for (const locale of ["zh", "en"] as const) test("usage list annotates observed skills and silently degrades: " + locale, async t => {
  const h = mockTelegram(t, {}, "normal", { languageCode: locale }); put(h.cwd, "demo"); put(h.cwd, "unused");
  recordSkillUsage(h.manager.memoryOptions(), { skills: ["demo"], channel: "telegram", hadFailure: true, at: new Date("2026-01-02T00:00:00.000Z") });
  await h.message("/skills"); const list = h.calls.filter(c => c.method === "sendMessage").map(c => String(c.payload.text)).join("\n");
  assert.match(list, /2026-01-02/); assert.match(list, locale === "en" ? /Used 1 time\(s\).*failed turns 1/ : /已用 1 次.*失败回合 1/);
  writeFileSync(resolve(dirname(h.stateFile), "skill-usage.json"), "broken"); const start = h.calls.length;
  await h.message("/skills"); const degraded = h.calls.slice(start).filter(c => c.method === "sendMessage").map(c => String(c.payload.text)).join("\n");
  assert.doesNotMatch(degraded, /2026-01-02|Used 1|已用 1|skill_usage_state_invalid/);
  assert.equal(readFileSync(resolve(dirname(h.stateFile), "skill-usage.json"), "utf8"), "broken"); assert.equal(h.launches(), 0);
});

test("audit segments long untrusted findings safely and does not invalidate guarded recovery", async t => {
  const h = mockTelegram(t, { auditBotSkills: () => ({ generatedAt: new Date().toISOString(), degraded: false, degradedSources: [], skills: [],
    findings: Array.from({ length: 150 }, (_, i) => ({ code: "broken_reference" as const, severity: "warning" as const, skill: "skill-" + i, path: "references/<unsafe>.md" })) }) }, "stall-recovery", { stallRecoveryEnabled: true, stallTimeoutMs: 60_000, languageCode: "en" });
  await h.manager.prompt("1", "silent-hold");
  const turn = h.manager.snapshot("1").turn, before = readFileSync(h.stateFile), sent = h.sent.length;
  const invalidate = t.mock.method(h.manager["recovery"], "invalidate"); const start = h.calls.length;
  await h.message("/skills audit");
  assert.equal(invalidate.mock.callCount(), 0); assert.equal(h.sent.length, sent); assert.equal(h.manager.snapshot("1").turn, turn);
  assert.deepEqual(readFileSync(h.stateFile), before);
  const chunks = h.calls.slice(start).filter(c => c.method === "sendMessage");
  assert.ok(chunks.length > 1); assert.ok(chunks.every(c => String(c.payload.text).length <= 4096 && !c.payload.parse_mode));
});

for (const flag of ["--stale-days", "--unused-days"]) for (const value of ["-1", "3651", "1.5", "1e2", "01", "+1", "", " 1", "NaN", "Infinity"])
  test("audit strict integer " + flag + "=" + JSON.stringify(value), () => assert.throws(() => parseSkillsArgs(["audit", flag, value])));
for (const args of [["proposals", "--quiet-if-clean"], ["history", "--stale-days", "2"], ["audit", "--all"], ["audit", "extra"], ["audit", "--quiet-if-clean", "--quiet-if-clean"], ["audit", "--unused-days", "1", "--unused-days", "2"], ["audit", "--stale-days"], ["audit", "--stale-days", "2", "--stale-days", "3"]])
  test("audit rejects unsupported/repeated flags " + args.join(" "), () => assert.throws(() => parseSkillsArgs(args)));

test("CLI audit complete JSON, bilingual text, clean sentinel, read-only and independent flags", async t => {
  const root = temp(t), cwd = resolve(root, "work"), state = resolve(root, "state/state.json"); mkdirSync(cwd);
  put(cwd, "skill-manager", BUILTIN_SKILL_MANAGER_MD);
  const envFile = resolve(root, "offline.env"); writeFileSync(envFile, `DEFAULT_CWD=${cwd}\nSTATE_FILE=${state}\nALLOWED_CWD_ROOTS=${root}\nBOT_LOCALE=zh\n`);
  const output: string[] = [], errors: string[] = [], before = tree(root);
  const run = (args: string[]) => runCli(["skills", ...args, "--env-file", envFile], { appRoot: root, cwd: root, home: root, env: {}, stdout: s => output.push(s), stderr: s => errors.push(s) });
  assert.equal(await run(["audit", "--quiet-if-clean"]), 0); assert.equal(output.at(-1), "[[NO_NOTIFY]]");
  assert.equal(await run(["audit", "--stale-days", "0", "--unused-days", "3650", "--json", "--quiet-if-clean"]), 0);
  const report = JSON.parse(output.at(-1)!); assert.equal(report.degraded, false); assert.ok(Array.isArray(report.skills)); assert.ok(report.generatedAt); assert.ok(Array.isArray(report.findings));
  assert.equal(await run(["audit"]), 0); assert.match(output.at(-1)!, /技能/);
  assert.deepEqual(tree(root), before); assert.deepEqual(errors, []); assert.equal(existsSync(state), false);
});

test("CLI multi-file propose -> show -> approve -> history -> rollback", async t => {
  const root = temp(t), cwd = resolve(root, "work"), state = resolve(root, "state/state.json"); mkdirSync(cwd);
  const output: string[] = [], env = { DEFAULT_CWD: cwd, STATE_FILE: state, ALLOWED_CWD_ROOTS: root };
  const run = async (args: string[]) => { const code = await runCli(["skills", ...args, "--json"], { appRoot: root, home: root, cwd: root, env, stdout: s => output.push(s), stderr: s => assert.fail(s) }); assert.equal(code, 0); return JSON.parse(output.at(-1)!); };
  const proposal = (await run(["propose", JSON.stringify({ name: "demo", action: "create", rationale: "Verified workflow", content: "---\nname: demo\ndescription: Demo\n---\nRun scripts/check.sh; read references/check.md.", files: [
    { path: "scripts/check.sh", action: "create", content: "#!/bin/sh\nprintf 'ok\\n'\n", executable: true },
    { path: "references/check.md", action: "create", content: "Check expected output." },
  ] })])).proposal;
  assert.equal((await run(["show", proposal.proposalId])).proposal.files.length, 2);
  await run(["approve", proposal.proposalId, proposal.digest]);
  assert.equal(statSync(resolve(cwd, ".agents/skills/demo/scripts/check.sh")).mode & 0o777, 0o700);
  const entry = (await run(["history", "demo"])).entries[0]; assert.equal(entry.files.length, 2);
  await run(["rollback", entry.entryId, entry.digest]); assert.equal(existsSync(resolve(cwd, ".agents/skills/demo")), false);
});
for (const locale of ["en", "zh"] as const) test("Telegram multi-file proposal/details/approval/history/rollback stays local: " + locale, async t => {
  const h = mockTelegram(t, {}, "normal", { languageCode: locale });
  const service = new SkillProposalService(h.manager.memoryOptions());
  const result = service.propose({ name: "demo", action: "create", rationale: "Verified checks", content: "---\nname: demo\ndescription: Demo\n---\nRun scripts/check.sh.", files: [
    { path: "scripts/check.sh", action: "create", content: "#!/bin/sh\nprintf 'ok\\n'\n", executable: true },
    { path: "references/check.md", action: "create", content: "Check expected output." },
  ] });
  assert.equal(result.kind, "ok");
  const buttons = () => ((h.calls.filter(c => c.method === "sendMessage").at(-1)?.payload.reply_markup as { inline_keyboard: Array<Array<{ callback_data: string }>> })?.inline_keyboard ?? []).flat().map(b => b.callback_data);
  await h.message("/skills proposals"); await h.callback(buttons()[0]!, h.lastId());
  const details = h.calls.filter(c => c.method === "sendMessage").map(c => String(c.payload.text)).join("\n");
  assert.match(details, /scripts\/check.sh/); assert.match(details, /references\/check.md/); assert.match(details, /0700/);
  await h.callback(buttons()[0]!, h.lastId());
  assert.equal(statSync(resolve(h.cwd, ".agents/skills/demo/scripts/check.sh")).mode & 0o777, 0o700);
  await h.message("/skills history demo"); await h.callback(buttons()[0]!, h.lastId());
  assert.match(buttons()[0]!, /^sh:r:/); await h.callback(buttons()[0]!, h.lastId());
  assert.equal(existsSync(resolve(h.cwd, ".agents/skills/demo")), false);
  assert.equal(h.launches(), 0); assert.equal(existsSync(h.stateFile), false);
});

for (const locale of ["en", "zh"] as const) test("draft documents supporting-file limits/modes: " + locale, () => {
  const prompt = skillDraftPrompt(locale, "/workspace/.agents/skills");
  for (const phrase of ["files", "scripts/", "references/", "8", "32 KiB", "0600", "executable true", "0700"]) assert.ok(prompt.includes(phrase), phrase);
});
