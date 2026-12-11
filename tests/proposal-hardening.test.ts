import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { redactHistory } from "../src/bridge/memory/history.js";
import { canonicalReview, proposalDigest, ReviewService, reviewWarnings } from "../src/bridge/review/review.js";
import { formatProposalDetails, formatProposalSummary } from "../src/bridge/review/format.js";
import { scanSkillScriptWarnings } from "../src/bridge/skills/supporting-files.js";
import { scanSkillRegressionWarnings, SkillProposalService, skillProposalDigest } from "../src/bridge/skills/proposals.js";
import { formatSkillProposalDetails, formatSkillProposalSummary } from "../src/bridge/skills/proposal-format.js";
import { fixture, body, ok as skillOk, sha, epoch } from "./skill-lifecycle-helpers.js";
import { reviewFixture, ok } from "./review-helpers.js";

for (const [marked, value] of [
  ["api_key=sk_live_abcdefgh99", "sk_live_abcdefgh99"],
  ['password="SuperSecret99!"', "SuperSecret99!"],
  ["Bearer BearerSecret99", "BearerSecret99"],
  ["https://example.org/?token=QuerySecret99&x=1", "QuerySecret99"],
  ["--api-key 'CliSecret99.*'", "CliSecret99.*"],
  ["ghp_abcdefghijklmnop", "ghp_abcdefghijklmnop"],
  ["https://user:UrlSecret99@example.org/page", "UrlSecret99"],
] as const) test("history learns hidden values and redacts bare repeats: " + marked.split(/[=: ]/)[0], () => {
  const result = redactHistory(`${marked}\nRepeated: ${value}\nhttps://example.org/page normal prose`);
  assert.ok(!result.includes(value));
  assert.ok(result.includes("Repeated: [credential hidden]"));
  assert.ok(result.endsWith("https://example.org/page normal prose"));
  assert.equal(redactHistory(result), result);
});
test("history preserves placeholders, short/common prose, ordering and regex literals", () => {
  for (const value of ["true", "false", "null", "password", "localhost", "tiny", "undefined"]) {
    assert.equal(redactHistory(`password=${value}\nBare ${value}`), `[sensitive field hidden]`.replace(/^/, "password=") + `\nBare ${value}`);
  }
  const placeholders = "api_key=[sensitive field hidden]\n--secret [sensitive argument hidden]\n[credential hidden]";
  assert.equal(redactHistory(placeholders), placeholders);
  assert.equal(redactHistory("password='LongSecret99' token='LongSecret99.extra'\nLongSecret99.extra LongSecret99"),
    "password=[sensitive field hidden] token=[sensitive field hidden]\n[credential hidden] [credential hidden]");
  assert.equal(redactHistory("See https://example.org/docs?q=normal and localhost."), "See https://example.org/docs?q=normal and localhost.");
});

test("skill regression compares bodies with strict thresholds and Unicode counts", () => {
  assert.deepEqual(scanSkillRegressionWarnings(body("demo", "a".repeat(120)), body("demo", "a".repeat(89))), ["content_shrink"]);
  assert.deepEqual(scanSkillRegressionWarnings(body("demo", "a".repeat(120)), body("demo", "a".repeat(90))), []);
  assert.deepEqual(scanSkillRegressionWarnings(body("demo", "a".repeat(100) + "中".repeat(20)), body("demo", "a".repeat(120) + "中".repeat(14))), ["non_ascii_shrink"]);
  assert.deepEqual(scanSkillRegressionWarnings(body("demo", "中".repeat(120)), body("demo", "中".repeat(80))), ["content_shrink", "non_ascii_shrink"]);
  assert.deepEqual(scanSkillRegressionWarnings(body("demo", "中".repeat(119)), body("demo", "small")), []);
  assert.deepEqual(scanSkillRegressionWarnings(body("demo", "中".repeat(120)), body("demo", "中".repeat(100))), []);
});
test("skill regression warnings survive reload, show bilingually, and remain non-blocking", t => {
  const f = fixture(t); f.put("SKILL.md", body("demo", "操作说明".repeat(40)));
  const p = skillOk(f.service.propose({ name: "demo", action: "update", rationale: "Reviewed simplification", content: body() })).proposal!;
  assert.deepEqual(p.regressionWarnings, ["content_shrink", "non_ascii_shrink"]);
  const service = new SkillProposalService(f.options, { now: () => epoch });
  assert.equal(skillOk(service.show(p.proposalId)).proposal!.digest, p.digest);
  for (const locale of ["zh", "en"] as const) for (const text of [formatSkillProposalSummary(p, 0, locale), formatSkillProposalDetails(p, locale)]) {
    assert.match(text, /25%/); assert.match(text, /非阻断|non-blocking/); assert.match(text, /ASCII/);
  }
  skillOk(service.approve(p.proposalId, p.digest));
});
test("script warnings flag sensitive paths and common core writes, not ordinary reads", () => {
  for (const path of [".env", "~/.ssh/config", "~/.aws/credentials", "~/.gnupg", "id_rsa", "id_ed25519", "/etc/shadow", "~/.wanda/.env"]) {
    assert.ok(scanSkillScriptWarnings(`cat ${path}`).includes("sensitive_path"), path);
  }
  for (const script of ['echo x > BOT.md', 'echo x >> MEMORY.md', "sed -i 's/a/b/' AGENTS.md", 'cp template CLAUDE.md', 'fs.writeFileSync("schedules.json", data)', 'open(".env", "w")', 'Path("BOT.md").write_text(text)']) {
    assert.ok(scanSkillScriptWarnings(script).includes("core_config_write"), script);
  }
  assert.deepEqual(scanSkillScriptWarnings("cat README.md\ncat BOT.md\necho ordinary"), []);
});
test("legacy skill proposals keep pre-extension IDs/digests and approve with old script warnings", t => {
  const f = fixture(t);
  const p = skillOk(f.service.propose({ name: "demo", action: "create", rationale: "Legacy", content: body(), files: [
    { path: "scripts/check.sh", action: "create", content: "cat ~/.ssh/config\necho note > BOT.md\n" },
  ] })).proposal!;
  const path = resolve(f.state, "skill-proposals.json"), store = JSON.parse(readFileSync(path, "utf8"));
  const legacy = store.proposals[0]; legacy.files[0].warnings = ["network_access"];
  const { name, action, baseSkillHash, content, rationale, files } = legacy;
  legacy.proposalId = sha(canonicalReview({ name, action, baseSkillHash, content, rationale, files }));
  const { status: _status, digest: _digest, ...material } = legacy;
  legacy.digest = sha(canonicalReview(material));
  assert.equal(skillProposalDigest(legacy), legacy.digest);
  writeFileSync(path, JSON.stringify(store));
  const service = new SkillProposalService(f.options, { now: () => epoch });
  const loaded = skillOk(service.show(legacy.proposalId)).proposal!;
  assert.equal(loaded.digest, legacy.digest); assert.notEqual(p.digest, loaded.digest);
  assert.match(formatSkillProposalDetails(loaded, "en"), /Sensitive credential path/);
  skillOk(service.approve(loaded.proposalId, loaded.digest));
});

test("review reference check covers URLs, paths, dates, versions, numbers, batch, and evidence", () => {
  const text = "https://example.org/new /opt/app ~/brain ./docs src/foo.ts v1.2.3 2026-12-08 42 10MB";
  assert.deepEqual(reviewWarnings({ op: "add", text }, "", [text]), {});
  assert.deepEqual(reviewWarnings({ op: "patch", oldText: "old", text }, "old\n" + text, []), {});
  assert.deepEqual(reviewWarnings({ op: "add", text: "1. Read notes\n2. Then rest" }, "", []), {});
  for (const token of text.split(" ")) assert.deepEqual(reviewWarnings({ op: "add", text: token }, "", []).ungroundedTokens, [token]);
  assert.deepEqual(reviewWarnings({ op: "batch", operations: [{ op: "remove", oldText: "42" }, { op: "add", text: "v9.8.7 v9.8.7" }] }, "42", []).ungroundedTokens, ["v9.8.7"]);
  assert.equal(reviewWarnings({ op: "add", text }, "", []).ungroundedTokens!.length, 6);
  assert.deepEqual(reviewWarnings({ op: "add", text: "42" }, "", ["142"] ).ungroundedTokens, ["42"]);
  const warning = (reviewWarnings({ op: "add", text: "https://example.org/?token=SuperSecret99!\u202e" }, "", []).ungroundedTokens ?? []).join("");
  assert.doesNotMatch(warning, /SuperSecret99|\u202e/);
});
test("review net deletion is byte-based, >20%, only for >=200 bytes, and includes batch additions", () => {
  const memory = "中".repeat(100), oldText = "中".repeat(21);
  assert.equal(reviewWarnings({ op: "patch", oldText: memory, text: "中".repeat(79) }, memory, []).largeDeletion, 21);
  assert.deepEqual(reviewWarnings({ op: "patch", oldText: memory, text: "中".repeat(80) }, memory, []), {});
  assert.deepEqual(reviewWarnings({ op: "remove", oldText: "a".repeat(199) }, "a".repeat(199), []), {});
  assert.deepEqual(reviewWarnings({ op: "batch", operations: [{ op: "remove", oldText }, { op: "add", text: oldText }] }, oldText + "a".repeat(200), []), {});
});
test("review stores warnings, uses prior background and memory, and supports old pending digests", async t => {
  const f = reviewFixture(t); f.archive([f.row("background", { text: "Known v1.2.3" })]);
  ok(await f.service(async () => ({ proposals: [] })).run());
  const memory = "Original durable note. ".repeat(20);
  writeFileSync(resolve(f.brain, "MEMORY.md"), memory);
  f.archive([f.row("new", { text: "Keep https://example.org/known" })], "2026-01", true);
  const review = f.service(async input => ({ proposals: [{ ...f.candidate(input.events.map(e => e.anchor)),
    operation: { op: "patch", oldText: memory, text: "v1.2.3 https://example.org/known src/new.ts" } }] }));
  const p = ok(await review.run()).proposals![0]!;
  assert.deepEqual(p.ungroundedTokens, ["src/new.ts"]); assert.ok(p.largeDeletion! > 20);
  for (const locale of ["zh", "en"] as const) for (const text of [formatProposalSummary(p, 0, locale), formatProposalDetails(p, locale)]) {
    assert.match(text, /src\/new.ts/); assert.match(text, /非阻断|non-blocking/); assert.match(text, /%/);
  }
  assert.equal(ok(new ReviewService(f.options).show(p.proposalId)).proposal!.digest, p.digest);
  const path = resolve(f.state, "review-proposals.json"), store = JSON.parse(readFileSync(path, "utf8"));
  const legacy = store.proposals[0]; delete legacy.ungroundedTokens; delete legacy.largeDeletion;
  const { status: _status, digest: _digest, ...material } = legacy;
  legacy.digest = sha(canonicalReview(material));
  assert.equal(proposalDigest(legacy), legacy.digest);
  writeFileSync(path, JSON.stringify(store));
  const service = new ReviewService(f.options);
  assert.equal(ok(service.show(legacy.proposalId)).proposal!.digest, legacy.digest);
  ok(service.approve(legacy.proposalId, legacy.digest));
});
