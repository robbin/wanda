import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { dirname, resolve } from "node:path";
import { createHash } from "node:crypto";
import { temp } from "./helpers.js";
import { validateProfileName, resolveProfileLayout, discoverProfiles, checkCrossProfileConflicts,
  readProfileEnv, requireProfile, guardProfileDirectory } from "../src/profiles.js";

const token = "987654:PROFILE_TEST_TOKEN_NOT_FOR_OUTPUT", ids = "876543219,765432198", apiKey = "PROFILE_TEST_API_KEY_SECRET";
function fixture(root: string) {
  const home = resolve(root, "home"), wandaHome = resolve(home, ".wanda");
  fs.mkdirSync(wandaHome, { recursive: true });
  const profile = (name: string, extra = "") => {
    const layout = resolveProfileLayout(wandaHome, name, "linux", home);
    fs.mkdirSync(layout.workspace, { recursive: true });
    fs.mkdirSync(dirname(layout.stateFile), { recursive: true });
    fs.writeFileSync(layout.envFile, `TELEGRAM_BOT_TOKEN=${name}-${token}\nTELEGRAM_ALLOWED_USER_IDS=${ids}\nOTHER_API_KEY=${apiKey}\nDEFAULT_CWD=${layout.workspace}\nSTATE_FILE=${layout.stateFile}\n${extra}`, { mode: 0o600 });
    return layout;
  };
  return { home, wandaHome, profile, deps: { home, platform: "linux", repoRoot: resolve(wandaHome, "app") } };
}

test("profile names strictly validate lowercase ASCII and all reserved names", () => {
  for (const name of ["a", "0", "writing", "a-b_c", "a".repeat(32)]) assert.equal(validateProfileName(name), name);
  for (const name of ["", "a".repeat(33), "A", "WRITING", "a.b", "-a", "_a", "../x", "a/b", "a\\b", "a\n", "写作", "a b",
    "default", "all", "app", "bin", "state", "workspace", "profiles", "bots", "shared"]) {
    assert.throws(() => validateProfileName(name), /Invalid or reserved/);
  }
});
for (const platform of ["darwin", "linux"]) test(platform + ": profile layouts preserve default and isolate named services", () => {
  const home = "/home/example", root = home + "/.wanda";
  const base = resolveProfileLayout(root, "default", platform, home), named = resolveProfileLayout(root, "writing", platform, home);
  assert.equal(base.profileDir, root); assert.equal(base.envFile, root + "/.env");
  assert.equal(base.workspace, root + "/workspace"); assert.equal(base.stateFile, root + "/state/state.json");
  assert.equal(base.label, platform === "darwin" ? "com.wanda.service" : "wanda");
  assert.equal(base.unit, "wanda.service"); assert.equal(base.description, "Wanda");
  assert.equal(base.logFile, home + "/Library/Logs/com.wanda.service.log");
  assert.equal(named.profileDir, root + "/bots/writing");
  assert.equal(named.envFile, named.profileDir + "/.env"); assert.equal(named.workspace, named.profileDir + "/workspace");
  assert.equal(named.stateFile, named.profileDir + "/state/state.json");
  assert.equal(named.label, platform === "darwin" ? "com.wanda.service.writing" : "wanda-writing");
  assert.equal(named.unit, "wanda-writing.service"); assert.equal(named.description, "Wanda (writing)");
  assert.equal(named.logFile, home + "/Library/Logs/com.wanda.service.writing.log");
  assert.equal(named.serviceFile, platform === "darwin" ? home + "/Library/LaunchAgents/com.wanda.service.writing.plist" : home + "/.config/systemd/user/wanda-writing.service");
});
test("discovery is sorted, includes default only on initialization markers and ignores unsafe entries without reading them", t => {
  const h = fixture(temp(t));
  assert.deepEqual(discoverProfiles(h.wandaHome, h.deps), { profiles: [], warnings: [] });
  const b = h.profile("wealth"), a = h.profile("writing");
  fs.mkdirSync(resolve(h.wandaHome, "bots/INVALID")); fs.mkdirSync(resolve(h.wandaHome, "bots/default"));
  fs.writeFileSync(resolve(h.wandaHome, "bots/file"), token);
  fs.symlinkSync(a.profileDir, resolve(h.wandaHome, "bots/link"));
  fs.symlinkSync(resolve(h.wandaHome, "missing"), resolve(h.wandaHome, "bots/dangling"));
  let found = discoverProfiles(h.wandaHome, h.deps);
  assert.deepEqual(found.profiles.map(p => p.name), ["wealth", "writing"]);
  assert.equal(found.warnings.length, 5); assert.match(found.warnings.join("\n"), /symlink/);
  // Legacy profiles/ directory produces an explicit non-destructive migration warning.
  fs.mkdirSync(resolve(h.wandaHome, "profiles"));
  found = discoverProfiles(h.wandaHome, h.deps);
  assert.equal(found.warnings.length, 6); assert.match(found.warnings.join("\n"), /Legacy profiles\//);
  fs.rmdirSync(resolve(h.wandaHome, "profiles"));
  const base = resolveProfileLayout(h.wandaHome, "default", "linux", h.home);
  for (const marker of [base.envFile, base.workspace, base.serviceFile]) {
    fs.mkdirSync(dirname(marker), { recursive: true });
    if (marker === base.workspace) fs.mkdirSync(marker); else fs.writeFileSync(marker, "");
    found = discoverProfiles(h.wandaHome, h.deps);
    assert.deepEqual(found.profiles.map(p => p.name), ["default", b.name, a.name]);
    fs.rmSync(marker, { recursive: true });
  }
});
test("bots root symlink and symlinked home/ancestors are never followed", t => {
  const h = fixture(temp(t)), outside = resolve(h.home, "outside");
  fs.mkdirSync(resolve(outside, "writing"), { recursive: true });
  fs.symlinkSync(outside, resolve(h.wandaHome, "bots"));
  assert.equal(discoverProfiles(h.wandaHome, h.deps).profiles.length, 0);
  assert.equal(discoverProfiles(h.wandaHome, h.deps).warnings.length, 1);
  assert.throws(() => requireProfile(resolveProfileLayout(h.wandaHome, "writing", "linux", h.home)), /symlink/);
  const alias = resolve(h.home, "alias"); fs.symlinkSync(h.wandaHome, alias);
  assert.equal(discoverProfiles(alias, h.deps).warnings.length, 1);
});
test("profile env reads use O_NOFOLLOW, reject hardlinks, symlinks and parent replacements", t => {
  const h = fixture(temp(t)), p = h.profile("writing");
  let opened = false;
  readProfileEnv(p, { fs: { ...fs, openSync: ((path: fs.PathLike, flags: number) => {
    assert.ok(flags & fs.constants.O_NOFOLLOW); opened = true; return fs.openSync(path, flags);
  }) as typeof fs.openSync } });
  assert.ok(opened);
  fs.linkSync(p.envFile, p.envFile + ".alias"); assert.throws(() => readProfileEnv(p), /Unsafe/); fs.unlinkSync(p.envFile + ".alias");
  const verify = guardProfileDirectory(p.profileDir);
  fs.renameSync(p.profileDir, p.profileDir + ".moved"); fs.symlinkSync(p.profileDir + ".moved", p.profileDir);
  assert.throws(verify, /changed/); assert.throws(() => readProfileEnv(p), /symlink/);
});
test("cross-profile token digest conflicts redact all credentials and do not expose the digest", t => {
  const h = fixture(temp(t));
  const a = h.profile("alpha", `TELEGRAM_BOT_TOKEN='${token}'\n`), b = h.profile("beta", `TELEGRAM_BOT_TOKEN="${token}"\n`);
  const secrets = new Set<string>(), result = checkCrossProfileConflicts([a, b], { ...h.deps, secrets });
  assert.equal(result.exitCode, 1); assert.match(result.output, /Duplicate TELEGRAM_BOT_TOKEN: alpha, beta/);
  for (const value of [token, ids, ...ids.split(","), apiKey]) { assert.ok(secrets.has(value)); assert.ok(!result.output.includes(value)); }
  assert.ok(!result.output.includes(createHash("sha256").update(token).digest("hex")));
});
for (const key of ["STATE_FILE", "DEFAULT_CWD"]) for (const relation of ["equal", "nested", "symlink", "relative", "missing nested"]) {
  test(`cross-profile ${key} overlap: ${relation}`, t => {
    const h = fixture(temp(t)), a = h.profile("alpha"), b = h.profile("beta");
    const base = key === "STATE_FILE" ? dirname(a.stateFile) : a.workspace;
    let target = base;
    if (relation === "nested") { target = resolve(base, "nested"); fs.mkdirSync(target); }
    if (relation === "missing nested") target = resolve(base, "not/yet/created");
    if (relation === "symlink") { target = resolve(h.home, "alias"); fs.symlinkSync(base, target); }
    if (relation === "relative") target = "../bots/alpha/" + (key === "STATE_FILE" ? "state" : "workspace");
    fs.appendFileSync(b.envFile, `${key}=${target}${key === "STATE_FILE" ? "/other.json" : ""}\n`);
    const result = checkCrossProfileConflicts([a, b], h.deps);
    assert.equal(result.exitCode, 1); assert.match(result.output, new RegExp("Overlapping " + key));
  });
}
test("shared knowledge root is legal; adjacent prefixes and empty tokens do not conflict; label collisions do", t => {
  const h = fixture(temp(t)), a = h.profile("a", "KNOWLEDGE_ROOT=~/knowledge\nTELEGRAM_BOT_TOKEN=\n"), b = h.profile("ab", "KNOWLEDGE_ROOT=~/knowledge\nTELEGRAM_BOT_TOKEN=\n");
  assert.equal(checkCrossProfileConflicts([a, b], h.deps).exitCode, 0);
  const result = checkCrossProfileConflicts([a, { ...b, label: a.label }], h.deps);
  assert.equal(result.exitCode, 1); assert.match(result.output, /Duplicate service label/);
});
test("unreadable or symlink dotenv and dangling configuration links fail closed without following/reflecting secrets", t => {
  const h = fixture(temp(t)), a = h.profile("a"), b = h.profile("b");
  fs.unlinkSync(b.envFile); fs.symlinkSync(a.envFile, b.envFile);
  let result = checkCrossProfileConflicts([a, b], h.deps);
  assert.equal(result.exitCode, 1); assert.match(result.output, /Cannot safely inspect/); assert.ok(!result.output.includes(token));
  fs.unlinkSync(b.envFile); fs.symlinkSync(resolve(h.home, "absent"), resolve(h.home, "dangling"));
  h.profile("b", "DEFAULT_CWD=~/dangling/subdir\n");
  result = checkCrossProfileConflicts([a, b], h.deps); assert.equal(result.exitCode, 1);
});
test("sensitive values matching valid profile names are scrubbed from conflict output", t => {
  const h = fixture(temp(t)), a = h.profile("alpha", "EXTRA_API_KEY=alpha\n"), b = h.profile("beta", "EXTRA_API_KEY=beta\n");
  const result = checkCrossProfileConflicts([a, { ...b, label: a.label }], h.deps);
  assert.equal(result.exitCode, 1); assert.ok(!result.output.includes("alpha")); assert.ok(!result.output.includes("beta"));
});
