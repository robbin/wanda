import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, lstatSync, readFileSync, readdirSync, renameSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { auditBotSkills, formatSkillAuditReport } from "../src/bridge/skills/audit.js";
import { recordSkillUsage } from "../src/bridge/skills/usage.js";
import { BUILTIN_SKILL_MANAGER_MD, checkBuiltinSkillManager, MAX_SKILL_FILE_BYTES } from "../src/bridge/skills/skills.js";
import { fixture, body, epoch, ok, sha } from "./skill-lifecycle-helpers.js";
import { cleanMemoryText } from "../src/bridge/memory/memory.js";
const now = new Date("2026-08-01T00:00:00.000Z");
const ago = (days: number) => new Date(now.getTime() - days * 86400000);

test("audit is read-only, clean reports can be silent, and skill-manager never generates age noise", t => {
  const f = fixture(t); assert.equal(formatSkillAuditReport(auditBotSkills(f.options, { now }), "en", { quietIfClean: true }), "[[NO_NOTIFY]]");
  assert.deepEqual(readdirSync(f.state), []); assert.equal(existsSync(resolve(f.cwd, ".agents")), false);
  f.put("SKILL.md", BUILTIN_SKILL_MANAGER_MD, "skill-manager");
  utimesSync(f.path("SKILL.md", "skill-manager"), ago(200), ago(200));
  const p = f.put(), stat = lstatSync(p);
  utimesSync(p, now, now); utimesSync(dirname(p), now, now);
  const report = auditBotSkills(f.options, { now });
  assert.deepEqual(report.findings, []); assert.equal(report.degraded, false);
  assert.equal(formatSkillAuditReport(report, "zh", { quietIfClean: true }), "[[NO_NOTIFY]]");
  assert.equal(report.skills.length, 2); assert.equal(lstatSync(p).ino, stat.ino);
  assert.deepEqual(readdirSync(f.state), []);
  for (const locale of ["en", "zh", "zh-TW"] as const) {
    const text = formatSkillAuditReport(report, locale); assert.match(text, /demo/);
    assert.match(text, locale === "en" ? /Activity/ : locale === "zh-TW" ? /活躍度/ : /活跃度/);
  }
});
test("builtin v4 and v7 are recognized as outdated, v8 current, links unsafe", t => {
  const f = fixture(t), v4 = readFileSync(new URL("./fixtures/skill-manager-v4.md", import.meta.url), "utf8");
  assert.equal(sha(cleanMemoryText(v4)), "bb8886e3bdcbf87b653d1129c83b01d1de0b1695ab1300907e93b67acb8cd9e7");
  const path = f.put("SKILL.md", "\uFEFF" + v4.replace(/\n/g, "\r\n"), "skill-manager");
  assert.equal(checkBuiltinSkillManager(f.options).kind, "outdated");
  assert.ok(auditBotSkills(f.options, { now }).findings.some(f => f.code === "builtin_outdated"));
  const v7 = BUILTIN_SKILL_MANAGER_MD.replace("# Skill Manager v8", "# Skill Manager v7")
    .replace("<KNOWLEDGE_ROOT>/.agents/skills/", "~/Workspace/.agents/skills/");
  assert.equal(sha(cleanMemoryText(v7)), "1a8151454a87d99a2f99802d5628c60a11c2817de8233c11b35afba51a6894ce");
  writeFileSync(path, v7);
  assert.equal(checkBuiltinSkillManager(f.options).kind, "outdated");
  writeFileSync(path, BUILTIN_SKILL_MANAGER_MD); assert.equal(checkBuiltinSkillManager(f.options).kind, "current");
  renameSync(path, resolve(f.root, "outside")); symlinkSync(resolve(f.root, "outside"), path);
  const report = auditBotSkills(f.options, { now }); assert.ok(report.findings.some(f => f.code === "builtin_unsafe"));
  assert.equal(report.findings.some(f => ["never_used", "stale"].includes(f.code) && f.skill === "skill-manager"), false);
});
test("structural linter covers frontmatter, mismatch, unreadable, oversized and empty body", t => {
  const f = fixture(t);
  f.put("SKILL.md", "No frontmatter but a sufficiently detailed procedure.", "invalid");
  f.put("SKILL.md", body("different"), "mismatch");
  f.put("SKILL.md", "x".repeat(MAX_SKILL_FILE_BYTES + 1), "unreadable");
  f.put("SKILL.md", body("large", "x".repeat(17 * 1024)), "large");
  f.put("SKILL.md", body("empty", " #\n"), "empty");
  const report = auditBotSkills(f.options, { now, unusedGraceDays: 99999 });
  for (const code of ["invalid_frontmatter", "name_mismatch", "unreadable_skill", "oversized_skill", "empty_body"]) assert.ok(report.findings.some(f => f.code === code), code);
  assert.equal(report.degraded, true);
});
test("reference linter checks Markdown/commands and all source bytes, skips URL components and placeholders", t => {
  const f = fixture(t);
  f.put("SKILL.md", body("demo", `# Verified process\nRead [guide](references/good.md), run \`scripts/absent.sh\`, then verify.\n\`\`\`sh\ncat references/<file>\ncat scripts/*.sh\ncat scripts/...\ncat scripts/example...py\n\`\`\`\nhttps://example.test/scripts/remote.sh\n` + "Detailed guidance.\n".repeat(2300) + "Read [final](references/end.md#checks)\n"));
  f.put("references/good.md", "A verified local reference.");
  const report = auditBotSkills(f.options, { now, unusedGraceDays: 99999 });
  assert.deepEqual(report.findings.filter(f => f.code === "broken_reference").map(f => f.path).sort(), ["references/end.md", "scripts/absent.sh"]);
  assert.equal(report.degraded, false, "bounded full source read should not degrade at the display cap");
});
test("never-used and stale default thresholds, exact boundary, override and ledger creation baseline", t => {
  const f = fixture(t);
  for (const [name, age] of [["old", 31], ["boundary", 30], ["recent", 29], ["stale", 90], ["active", 90]] as const) {
    const path = f.put("SKILL.md", body(name), name); utimesSync(path, ago(age), ago(age)); utimesSync(dirname(path), ago(age), ago(age));
  }
  recordSkillUsage(f.options, { skills: ["stale"], channel: "telegram", hadFailure: false, at: ago(46) });
  recordSkillUsage(f.options, { skills: ["active"], channel: "acp", hadFailure: false, at: ago(45) });
  const report = auditBotSkills(f.options, { now });
  assert.deepEqual(report.findings.filter(f => f.code === "never_used").map(f => f.skill), ["old"]);
  assert.deepEqual(report.findings.filter(f => f.code === "stale").map(f => f.skill), ["stale"]);
  const stricter = auditBotSkills(f.options, { now, staleDays: 44, unusedGraceDays: 28 });
  assert.equal(stricter.findings.filter(f => f.code === "never_used").length, 3);
  assert.equal(stricter.findings.filter(f => f.code === "stale").length, 2);
  f.approve({ name: "ledger-old", action: "create", rationale: "verified", content: body("ledger-old") });
  const p = f.path("SKILL.md", "ledger-old"); utimesSync(p, now, now); utimesSync(dirname(p), now, now);
  const ledgerAge = auditBotSkills(f.options, { now });
  assert.ok(ledgerAge.findings.some(f => f.skill === "ledger-old" && f.code === "never_used"));
  assert.equal(ledgerAge.skills.find(s => s.name === "ledger-old")!.createdAt, epoch.toISOString());
});
test("high friction requires at least three uses and >=40% failure, or two rollback records", t => {
  const f = fixture(t);
  for (const name of ["friction", "small", "healthy"]) f.put("SKILL.md", body(name), name);
  for (let i = 0; i < 5; i++) {
    recordSkillUsage(f.options, { skills: ["friction", "healthy"], channel: "telegram", hadFailure: i === 0, at: now });
    if (i === 1) recordSkillUsage(f.options, { skills: ["friction"], channel: "acp", hadFailure: true, at: now });
  }
  // friction has 2/6: below threshold, add a third failure -> 3/7.
  recordSkillUsage(f.options, { skills: ["friction"], channel: "acp", hadFailure: true, at: now });
  for (let i = 0; i < 2; i++) recordSkillUsage(f.options, { skills: ["small"], channel: "telegram", hadFailure: true, at: now });
  f.approve({ name: "rollback-prone", action: "create", rationale: "verified", content: body("rollback-prone") });
  const e = ok(f.service.history("rollback-prone")).entries![0]!; f.advance();
  const rb = ok(f.service.rollback(e.entryId)).entry!; f.advance(); ok(f.service.rollback(rb.entryId));
  const report = auditBotSkills(f.options, { now, unusedGraceDays: 99999 });
  assert.deepEqual(report.findings.filter(f => f.code === "high_friction").map(f => f.skill), ["friction", "rollback-prone"]);
});
for (const language of ["en", "zh"] as const) test("local Jaccard overlap: " + language, t => {
  const f = fixture(t), description = language === "en" ? "Database backup restore validation checklist" : "数据库备份恢复验证检查清单";
  for (const name of ["alpha", "beta"]) f.put("SKILL.md", body(name, "# " + description + "\nFollow the verified reusable steps.\n", description), name);
  f.put("SKILL.md", body("unrelated", "# Rendering\nRender output and inspect pixels.\n", "Image color rendering animation"), "unrelated");
  f.put("SKILL.md", body("skill-manager", "# " + description + "\nCheck output.\n", description), "skill-manager");
  const report = auditBotSkills(f.options, { now, unusedGraceDays: 99999 });
  const pairs = report.findings.filter(f => f.code === "potential_overlap"); assert.equal(pairs.length, 1);
  assert.equal(pairs[0]!.skill, "alpha"); assert.equal(pairs[0]!.relatedSkill, "beta"); assert.ok(pairs[0]!.similarity! >= 0.45);
});
for (const source of ["usage", "ledger", "skills"]) test("audit degrades read-only with clear bilingual output, never silently notifies clean: " + source, t => {
  const f = fixture(t); f.put(); t.mock.method(console, "log", () => {});
  if (source === "usage") writeFileSync(resolve(f.state, "skill-usage.json"), "{bad");
  if (source === "ledger") writeFileSync(resolve(f.state, "skill-ledger.json"), "{bad");
  if (source === "skills") { renameSync(f.path(), resolve(f.root, "original")); symlinkSync(resolve(f.root, "original"), f.path()); }
  const before = readdirSync(f.state).map(p => [p, readFileSync(resolve(f.state, p), "utf8")]);
  const report = auditBotSkills(f.options, { now }); assert.equal(report.degraded, true);
  assert.ok(report.degradedSources.includes(source as "usage" | "ledger" | "skills"));
  for (const locale of ["en", "zh", "zh-TW"] as const) {
    const out = formatSkillAuditReport(report, locale, { quietIfClean: true }); assert.notEqual(out, "[[NO_NOTIFY]]");
    assert.match(out, locale === "en" ? /incomplete.*No state/ : locale === "zh-TW" ? /報告不完整.*未變更/ : /不完整.*未修改/);
  }
  assert.deepEqual(readdirSync(f.state).map(p => [p, readFileSync(resolve(f.state, p), "utf8")]), before);
});
test("an in-progress skill transaction prevents a falsely clean quiet audit", t => {
  const f = fixture(t); f.put(); writeFileSync(resolve(f.state, "skills.lock"), "pending inspection");
  const report = auditBotSkills(f.options, { now, unusedGraceDays: 99999 });
  assert.equal(report.degraded, true); assert.notEqual(formatSkillAuditReport(report, "en", { quietIfClean: true }), "[[NO_NOTIFY]]");
  assert.equal(readFileSync(resolve(f.state, "skills.lock"), "utf8"), "pending inspection");
});

test("clean usage/ledger audit preserves bytes, modes, inode and timestamps", t => {
  const f = fixture(t); f.approve({ name: "demo", action: "create", rationale: "verified", content: body() });
  recordSkillUsage(f.options, { skills: ["demo"], channel: "telegram", hadFailure: false, at: now });
  const paths = [...readdirSync(f.state).map(n => resolve(f.state, n)), f.path()];
  const before = paths.map(p => ({ bytes: readFileSync(p), stat: lstatSync(p) }));
  const report = auditBotSkills(f.options, { now }); assert.deepEqual(report.findings, []);
  paths.forEach((p, i) => {
    assert.deepEqual(readFileSync(p), before[i]!.bytes); const stat = lstatSync(p), old = before[i]!.stat;
    for (const k of ["ino", "mode", "size", "mtimeMs", "ctimeMs"] as const) assert.equal(stat[k], old[k]);
  });
});
