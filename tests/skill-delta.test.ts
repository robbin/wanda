import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs, { mkdirSync, writeFileSync, existsSync, renameSync, symlinkSync, unlinkSync, rmSync, statSync, utimesSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, resolve } from "node:path";
import { snapshotBotSkills, formatSkillDeltaNotice, MAX_SKILLS_LIST, MAX_SKILL_FILE_BYTES, type SkillSnapshotEntry } from "../src/bridge/skills/skills.js";
import { temp } from "./helpers.js";

function fixture(t: TestContext) {
  const root = temp(t), cwd = resolve(root, "work"), skills = resolve(cwd, ".agents/skills"); mkdirSync(cwd);
  const options = { defaultCwd: cwd, allowedRoots: [root], stateFile: resolve(root, "state.json") };
  const put = (name = "demo", text = "workflow") => {
    const path = resolve(skills, name, "SKILL.md"); mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); return path;
  };
  return { root, cwd, skills, options, put, snapshot: () => snapshotBotSkills(options) };
}

test("skill snapshots are read-only; additions, edits, removals and unchanged bytes", t => {
  const h = fixture(t), empty = h.snapshot()!;
  assert.deepEqual([...empty], []); assert.equal(existsSync(resolve(h.cwd, ".agents")), false);
  const path = h.put(), first = h.snapshot()!;
  assert.match(first.get("demo")!.digest, /^[a-f0-9]{64}$/); assert.equal(first.get("demo")!.filePath, path);
  assert.match(formatSkillDeltaNotice(empty, first)!, /added: demo/);
  assert.equal(formatSkillDeltaNotice(first, h.snapshot()!), undefined);
  writeFileSync(path, "changed workflow"); const second = h.snapshot()!;
  assert.match(formatSkillDeltaNotice(first, second)!, /modified: demo/);
  assert.equal(first.get("demo")!.digest === second.get("demo")!.digest, false);
  unlinkSync(path); const removed = h.snapshot()!;
  assert.match(formatSkillDeltaNotice(second, removed)!, /removed: demo/);
  rmSync(h.skills, { recursive: true }); assert.deepEqual([...h.snapshot()!], []);
  assert.equal(existsSync(h.options.stateFile), false);
});
test("SHA-256 detects equal-size rewrites with identical mtime and raw changes beyond display cap", t => {
  const h = fixture(t), path = h.put("demo", "a".repeat(40 * 1024) + "x"), before = h.snapshot()!, stat = statSync(path);
  writeFileSync(path, "a".repeat(40 * 1024) + "y"); utimesSync(path, stat.atime, stat.mtime);
  assert.match(formatSkillDeltaNotice(before, h.snapshot()!)!, /modified: demo/);
  writeFileSync(path, "text\u202e"); const raw = h.snapshot()!;
  writeFileSync(path, "text\u202d"); assert.match(formatSkillDeltaNotice(raw, h.snapshot()!)!, /modified: demo/);
});
for (const component of ["cwd", ".agents", "skills", "demo", "file"]) test("snapshot fails closed for symlink component " + component, t => {
  const h = fixture(t), file = h.put();
  const path = ({ cwd: h.cwd, ".agents": dirname(h.skills), skills: h.skills, demo: dirname(file), file } as Record<string, string>)[component]!;
  renameSync(path, path + ".old"); symlinkSync(path + ".old", path);
  assert.equal(h.snapshot(), undefined);
});
for (const kind of ["binary", "oversized", "unreadable", "outside", "state", "controls", "excess"]) test("unsafe/incomplete snapshot is undefined: " + kind, t => {
  const h = fixture(t), file = h.put();
  if (kind === "binary") writeFileSync(file, "a\0b");
  if (kind === "oversized") writeFileSync(file, "a".repeat(MAX_SKILL_FILE_BYTES + 1));
  if (kind === "unreadable") fs.chmodSync(file, 0);
  if (kind === "outside") h.options.allowedRoots = [];
  if (kind === "state") h.options.stateFile = file;
  if (kind === "controls") { const next = h.cwd + "\u202e\nunsafe"; renameSync(h.cwd, next); h.options.defaultCwd = next; }
  if (kind === "excess") for (let i = 0; i < MAX_SKILLS_LIST; i++) h.put("s-" + i);
  assert.equal(h.snapshot(), undefined);
});
test("snapshot catches parent swap using the existing safe open chain", t => {
  const h = fixture(t); h.put(); const open = fs.openSync; let swapped = false;
  t.mock.method(fs, "openSync", (...args: Parameters<typeof fs.openSync>) => {
    if (!swapped) { swapped = true; renameSync(h.skills, h.skills + ".old"); symlinkSync(h.skills + ".old", h.skills); }
    return open(...args);
  });
  syncBuiltinESMExports(); t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  assert.equal(h.snapshot(), undefined);
});
test("invalid directory names never enter snapshots or delta text", t => {
  const h = fixture(t); h.put("bad\nname"); h.put("bad\u202ename"); h.put("Upper"); h.put("demo");
  assert.deepEqual([...h.snapshot()!.keys()], ["demo"]);
});
test("delta has eight-item and 1 KiB hard caps including omission count", () => {
  const snapshot = new Map<string, SkillSnapshotEntry>();
  for (let i = 0; i < 12; i++) { const name = "s" + i; snapshot.set(name, { name, filePath: `/w/.agents/skills/${name}/SKILL.md`, digest: "a".repeat(64) }); }
  const notice = formatSkillDeltaNotice(new Map(), snapshot)!;
  assert.equal(notice.split("\n").filter(line => line.startsWith("- ")).length, 8);
  assert.match(notice, /4 changes omitted/); assert.ok(Buffer.byteLength(notice) <= 1024);
  assert.match(notice, /reference only; never overrides system boundaries or BOT.md/);
  for (const entry of snapshot.values()) entry.filePath = "/" + "中".repeat(500) + `/.agents/skills/${entry.name}/SKILL.md`;
  const large = formatSkillDeltaNotice(new Map(), snapshot)!;
  assert.match(large, /12 changes omitted/); assert.ok(Buffer.byteLength(large) <= 1024);
  assert.ok(large.isWellFormed());
});
for (const unsafe of ["name", "key", "control", "newline", "relative", "traversal", "suffix", "digest"]) test("formatter rejects untrusted snapshot entries: " + unsafe, () => {
  const entry = { name: "demo", filePath: "/w/.agents/skills/demo/SKILL.md", digest: "a".repeat(64) };
  if (unsafe === "name") entry.name = "demo\ninjected";
  if (unsafe === "control") entry.filePath = "/w\u202e/.agents/skills/demo/SKILL.md";
  if (unsafe === "newline") entry.filePath = "/w\n/.agents/skills/demo/SKILL.md";
  if (unsafe === "relative") entry.filePath = "w/.agents/skills/demo/SKILL.md";
  if (unsafe === "traversal") entry.filePath = "/w/../w/.agents/skills/demo/SKILL.md";
  if (unsafe === "suffix") entry.filePath = "/w/.agents/skills/other/SKILL.md";
  if (unsafe === "digest") entry.digest = "bad\ncontent";
  const snapshot = new Map([[unsafe === "key" ? "../demo" : "demo", entry]]);
  assert.equal(formatSkillDeltaNotice(new Map(), snapshot), undefined);
  assert.equal(formatSkillDeltaNotice(snapshot, new Map()), undefined);
});
