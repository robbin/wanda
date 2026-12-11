import test from "node:test";
import assert from "node:assert/strict";
import fs, { chmodSync, existsSync, linkSync, lstatSync, readFileSync, readdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { extractSkillNamesFromToolUpdate, readSkillUsage, recordSkillUsage, MAX_SKILL_USAGE_BYTES, MAX_SKILL_USAGE_ENTRIES } from "../src/bridge/skills/usage.js";
import { protectedStatePaths, isProtectedStatePath } from "../src/bridge/file-safety.js";
import { safeLogs } from "../src/ops/service.js";
import { fixture, epoch, body } from "./skill-lifecycle-helpers.js";
const input = { skills: ["demo"], channel: "telegram" as const, hadFailure: false, at: epoch };

test("usage empty read/noop creates nothing; writes private state and protects aliases", t => {
  const f = fixture(t); assert.equal(readSkillUsage(f.options).kind, "ok");
  assert.deepEqual(recordSkillUsage(f.options, { ...input, skills: [] }), { kind: "noop" });
  assert.deepEqual(readdirSync(f.state), []);
  chmodSync(f.state, 0o755);
  assert.deepEqual(recordSkillUsage(f.options, input), { kind: "ok" });
  const path = resolve(f.state, "skill-usage.json");
  assert.equal(lstatSync(path).mode & 0o777, 0o600); assert.equal(lstatSync(f.state).mode & 0o777, 0o700);
  assert.equal(existsSync(resolve(f.state, "skill-usage.lock")), false);
  for (const name of ["skill-usage.json", "skill-usage.lock"]) for (const suffix of ["", ".tmp-123", "-journal"]) {
    assert.equal(isProtectedStatePath(resolve(f.state, name + suffix), protectedStatePaths(f.options.stateFile)), true);
  }
  assert.deepEqual(JSON.parse(safeLogs('{"event":"skill_usage_state_invalid","secret":"never"}', 1)), { event: "skill_usage_state_invalid" });
});
test("per-turn dedup, explicit count, dual channels, failures and out-of-order observations", t => {
  const f = fixture(t);
  assert.equal(recordSkillUsage(f.options, { ...input, skills: ["demo", "demo", "other", "../bad"], explicitSkills: ["demo", "demo"], hadFailure: true }).kind, "ok");
  assert.equal(recordSkillUsage(f.options, { ...input, channel: "acp", at: new Date("2026-06-02T01:00:00.000Z") }).kind, "ok");
  assert.equal(recordSkillUsage(f.options, { ...input, at: new Date("2026-05-30T23:00:00.000Z") }).kind, "ok");
  const store = readSkillUsage(f.options).store;
  assert.deepEqual(store.skills.demo, { uses: 3, explicitUses: 1, turnFailures: 1,
    firstUsedAt: "2026-05-30T23:00:00.000Z", lastUsedAt: "2026-06-02T01:00:00.000Z", channels: { telegram: 2, acp: 1 },
    recentDays: ["2026-05-30", "2026-06-01", "2026-06-02"] });
  assert.equal(store.skills.other!.uses, 1); assert.equal(store.updatedAt, "2026-06-02T01:00:00.000Z");
});
test("recentDays is sorted, unique and rolling 30 observed UTC days", t => {
  const f = fixture(t);
  for (let i = 0; i < 35; i++) assert.equal(recordSkillUsage(f.options, { ...input, at: new Date(epoch.getTime() + i * 86400000) }).kind, "ok");
  recordSkillUsage(f.options, { ...input, at: new Date(epoch.getTime() + 34 * 86400000 + 1000) });
  const r = readSkillUsage(f.options).store.skills.demo!;
  assert.equal(r.uses, 36); assert.equal(r.recentDays.length, 30); assert.equal(r.recentDays[0], "2026-06-06");
  assert.equal(r.recentDays.at(-1), "2026-07-05");
});
test("200-entry eviction prefers absent skills then least recently used; fresh observations survive", t => {
  const f = fixture(t);
  const names = Array.from({ length: 200 }, (_, i) => `s-${String(i).padStart(3, "0")}`);
  for (const name of names.slice(0, 199)) f.put("SKILL.md", body(name), name);
  assert.equal(MAX_SKILL_USAGE_ENTRIES, 200);
  recordSkillUsage(f.options, { ...input, skills: names });
  recordSkillUsage(f.options, { ...input, skills: ["new"], at: new Date(epoch.getTime() + 1000) });
  let store = readSkillUsage(f.options).store;
  assert.equal(Object.keys(store.skills).length, 200); assert.equal(store.skills["s-199"], undefined); assert.ok(store.skills["s-000"]);
  f.put("SKILL.md", body("new"), "new");
  recordSkillUsage(f.options, { ...input, skills: ["latest"], at: new Date(epoch.getTime() + 2000) });
  store = readSkillUsage(f.options).store; assert.equal(store.skills["s-000"], undefined); assert.ok(store.skills.latest);
});
for (const kind of ["json", "utf8", "nul", "oversize", "symlink", "hardlink", "unreadable", "schema", "count", "days", "timestamp", "name", "totals"]) test("corrupt usage is read-only degraded, not overwritten and never throws: " + kind, t => {
  const f = fixture(t); recordSkillUsage(f.options, input);
  const path = resolve(f.state, "skill-usage.json");
  if (kind === "json") writeFileSync(path, "{broken");
  if (kind === "utf8") writeFileSync(path, Buffer.from([0xff]));
  if (kind === "nul") writeFileSync(path, "{}\0");
  if (kind === "oversize") writeFileSync(path, " ".repeat(MAX_SKILL_USAGE_BYTES + 1));
  if (kind === "symlink") { renameSync(path, path + ".old"); symlinkSync(path + ".old", path); }
  if (kind === "hardlink") linkSync(path, path + ".alias");
  if (kind === "unreadable") chmodSync(path, 0);
  if (["schema", "count", "days", "timestamp", "name", "totals"].includes(kind)) {
    const store = JSON.parse(readFileSync(path, "utf8"));
    if (kind === "schema") store.extra = true;
    if (kind === "count") for (let i = 0; i < 200; i++) store.skills[`extra-${i}`] = { ...store.skills.demo };
    if (kind === "days") store.skills.demo.recentDays = ["2026-06-01", "2026-06-01"];
    if (kind === "timestamp") store.updatedAt = "not ISO";
    if (kind === "name") store.skills["../bad"] = store.skills.demo;
    if (kind === "totals") store.skills.demo.turnFailures = 2;
    writeFileSync(path, JSON.stringify(store));
  }
  const bytes = kind === "unreadable" ? undefined : readFileSync(path), stat = lstatSync(path), logs: string[] = [];
  t.mock.method(console, "log", (s: string) => logs.push(s));
  assert.equal(readSkillUsage(f.options).kind, "degraded");
  assert.deepEqual(recordSkillUsage(f.options, input), { kind: "degraded" });
  assert.equal(lstatSync(path).ino, stat.ino);
  if (bytes) assert.deepEqual(readFileSync(path), bytes);
  assert.ok(logs.every(s => JSON.parse(s).event === "skill_usage_state_invalid"));
  assert.ok(logs.every(s => !s.includes(f.root))); assert.equal(existsSync(resolve(f.state, "skill-usage.lock")), false);
});
test("usage refuses state-directory symlink, workspace overlap and state-file aliases", t => {
  const f = fixture(t); t.mock.method(console, "log", () => {});
  for (const stateFile of [resolve(f.cwd, "state.json"), resolve(f.state, "skill-usage.json"), resolve(f.state, "skill-usage.lock")]) {
    const options = { ...f.options, stateFile };
    assert.equal(readSkillUsage(options).kind, "degraded"); assert.equal(recordSkillUsage(options, input).kind, "degraded");
  }
  renameSync(f.state, f.state + "-real"); symlinkSync(f.state + "-real", f.state);
  assert.equal(recordSkillUsage(f.options, input).kind, "degraded"); assert.deepEqual(readdirSync(f.state), []);
});
test("unsafe usage locks degrade reads and are never removed", t => {
  const f = fixture(t), path = resolve(f.state, "skill-usage.lock");
  t.mock.method(console, "log", () => {});
  writeFileSync(path + ".owner", "other owner"); symlinkSync(path + ".owner", path);
  assert.equal(readSkillUsage(f.options).kind, "degraded");
  assert.equal(lstatSync(path).isSymbolicLink(), true);
});

test("usage lock is never taken over and read reports readOnly", t => {
  const f = fixture(t), path = resolve(f.state, "skill-usage.lock"); writeFileSync(path, "operator inspection required");
  t.mock.method(console, "log", () => {});
  assert.equal(readSkillUsage(f.options).readOnly, true); assert.equal(recordSkillUsage(f.options, input).kind, "degraded");
  assert.equal(readFileSync(path, "utf8"), "operator inspection required"); assert.equal(existsSync(resolve(f.state, "skill-usage.json")), false);
});
test("concurrent processes serialize usage updates without lost increments", async t => {
  const f = fixture(t), module = new URL("../src/bridge/skills/usage.ts", import.meta.url).href;
  const script = `import {recordSkillUsage} from ${JSON.stringify(module)}; for(let i=0;i<8;i++){const r=recordSkillUsage(${JSON.stringify(f.options)}, {skills:['demo','demo'],channel:'acp',hadFailure:true}); if(r.kind!=='ok')process.exit(2);}`;
  const codes = await Promise.all(Array.from({ length: 4 }, () => new Promise<number | null>((res, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { cwd: resolve("."), stdio: "ignore", env: { ...process.env, HOME: f.root } });
    child.once("error", reject); child.once("close", res);
  })));
  assert.deepEqual(codes, [0, 0, 0, 0]); const r = readSkillUsage(f.options).store.skills.demo!;
  assert.equal(r.uses, 32); assert.equal(r.channels.acp, 32); assert.equal(r.turnFailures, 32);
});
for (const race of ["source-in-place", "temp-in-place", "temp-hardlink", "parent-swap"]) test("usage fsync races fail closed: " + race, t => {
  const f = fixture(t); recordSkillUsage(f.options, input);
  const path = resolve(f.state, "skill-usage.json"), before = readFileSync(path), original = fs.fsyncSync; let fired = false;
  t.mock.method(console, "log", () => {});
  t.mock.method(fs, "fsyncSync", (fd: number) => {
    original(fd); if (fired) return;
    const staged = readdirSync(f.state).find(n => n.startsWith("skill-usage.json.tmp-")); if (!staged) return;
    fired = true;
    if (race === "source-in-place") writeFileSync(path, "{damaged");
    if (race === "temp-in-place") writeFileSync(resolve(f.state, staged), "{}");
    if (race === "temp-hardlink") linkSync(resolve(f.state, staged), resolve(f.root, "alias"));
    if (race === "parent-swap") { renameSync(f.state, f.state + "-old"); symlinkSync(f.state + "-old", f.state); }
  });
  syncBuiltinESMExports();
  try {
    assert.equal(recordSkillUsage(f.options, input).kind, "degraded"); assert.equal(fired, true);
    assert.deepEqual(readFileSync(path), race === "source-in-place" ? Buffer.from("{damaged") : before);
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
});

const cwd = "/work/brain", root = cwd + "/.agents/skills";
for (const [label, update, expected] of [
  ["locations", { locations: [{ path: `${root}/alpha/SKILL.md` }, { path: `${root}/beta/scripts/check.sh` }, { path: `${root}/alpha/references/doc.md` }] }, ["alpha", "beta"]],
  ["Path", { rawInput: { Path: ".agents/skills/demo/SKILL.md" } }, ["demo"]],
  ["file_path", { rawInput: { file_path: `${root}/demo/references/a/b.md` } }, ["demo"]],
  ["target_file", { rawInput: { target_file: `${root}/demo/scripts/a.sh` } }, ["demo"]],
  ["command", { rawInput: { CommandLine: `cat '${root}/demo/SKILL.md'` } }, ["demo"]],
  ["args", { rawInput: { command: "cat", args: [".agents/skills/demo/SKILL.md", `${root}/other/scripts/a.sh`], cwd } }, ["demo", "other"]],
  ["title", { title: `Read \`${root}/demo/SKILL.md\`` }, ["demo"]],
  ["cwd", { rawInput: { cwd: `${root}/demo`, path: "references/doc.md" } }, ["demo"]],
  ["outside", { locations: [{ path: "/other/.agents/skills/demo/SKILL.md" }], title: "demo" }, []],
  ["wrong-root", { title: `${cwd}-other/.agents/skills/demo/SKILL.md` }, []],
  ["traversal", { rawInput: { path: `${root}/demo/../other/SKILL.md` } }, []],
  ["hidden", { rawInput: { path: `${root}/demo/scripts/.hidden` } }, []],
  ["invalid-name", { title: `${root}/Bad_Name/SKILL.md` }, []],
  ["unknown-file", { title: `${root}/demo/other.txt` }, []],
  ["url", { title: `https://example.test${root}/demo/SKILL.md` }, []],
  ["controls", { rawInput: { path: `${root}/demo/scripts/a\u202e.sh` } }, []],
  ["wrong-case", { rawInput: { path: `${root}/demo/skill.md` } }, []],
  ["malformed", { locations: [null, 4], rawInput: { args: [null, 4, {}] } }, []],
] as const) test("pure tool usage extraction: " + label, () => {
  assert.deepEqual(extractSkillNamesFromToolUpdate(cwd, update as unknown as Record<string, unknown>), expected);
});
test("usage extraction supports tilde, normalized cwd, quoted spaces, and allowed-root constraints without IO", () => {
  assert.deepEqual(extractSkillNamesFromToolUpdate("~/brain", { title: "Read ~/brain/.agents/skills/demo/SKILL.md" }), ["demo"]);
  assert.deepEqual(extractSkillNamesFromToolUpdate(resolve(homedir(), "brain"), { rawInput: { path: "~/brain/.agents/skills/demo/SKILL.md" } }), ["demo"]);
  assert.deepEqual(extractSkillNamesFromToolUpdate("/work/./brain", { title: `${root}/demo/SKILL.md` }), ["demo"]);
  assert.deepEqual(extractSkillNamesFromToolUpdate("/work/my brain", { rawInput: { command: 'cat "/work/my brain/.agents/skills/demo/SKILL.md"' } }), ["demo"]);
  assert.deepEqual(extractSkillNamesFromToolUpdate(cwd, { title: `${root}/demo/SKILL.md` }, ["/elsewhere"]), []);
  assert.deepEqual(extractSkillNamesFromToolUpdate(cwd, { rawInput: { path: ".agents/skills/demo/SKILL.md", cwd: "/elsewhere" } }), []);
});
