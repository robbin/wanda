import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { dirname, resolve } from "node:path";
import { temp } from "./fixture-helpers.js";
import {
  collectSkillDependencies, MAX_SKILL_DEPS, parseSkillDependencies, parseSkillFrontmatter, type SkillOptions,
} from "../src/bridge/skills/skills.js";
import { createDependencies, findExecutableCommand } from "../src/commands/service/environment.js";
import { runService } from "../src/commands/service/execute.js";

function writeSkill(root: string, name: string, frontmatterExtra = ""): void {
  const dir = resolve(root, ".agents/skills", name);
  fs.mkdirSync(dir, { recursive: true });
  const extra = frontmatterExtra ? frontmatterExtra.trimEnd() + "\n" : "";
  fs.writeFileSync(resolve(dir, "SKILL.md"), `---\nname: ${name}\ndescription: Skill ${name}\n${extra}---\n# ${name}\n`, { mode: 0o600 });
}

function doctorFixture(t: TestContext, platform: "darwin" | "linux" = "darwin") {
  const root = temp(t), home = resolve(root, "home"), repo = resolve(root, "repo");
  const binDir = resolve(root, "bin"), stdDir = resolve(root, "std-bin");
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(stdDir, { recursive: true });
  const node = resolve(binDir, "node");
  fs.writeFileSync(node, "fake node", { mode: 0o755 });
  fs.mkdirSync(resolve(repo, "dist"), { recursive: true });
  fs.writeFileSync(resolve(repo, "dist/index.js"), "// fixture");
  const workspace = resolve(home, ".wanda/workspace"), state = resolve(home, ".wanda/state");
  const knowledge = resolve(home, "knowledge");
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(resolve(state, "state.json"), "{}", { mode: 0o600 });
  const envFile = resolve(repo, ".env");
  fs.writeFileSync(envFile, `TELEGRAM_BOT_TOKEN=123456:TEST_TOKEN\nTELEGRAM_ALLOWED_USER_IDS=987654321012\n`, { mode: 0o600 });
  const label = platform === "darwin" ? "com.wanda.service" : "wanda";
  const target = resolve(home, platform === "darwin" ? `Library/LaunchAgents/${label}.plist` : `.config/systemd/user/${label}.service`);
  fs.mkdirSync(dirname(target), { recursive: true });
  fs.writeFileSync(target, "fixture unit");
  const executed: string[] = [];
  const makeDeps = (overrides: Partial<Parameters<typeof createDependencies>[0]> = {}) => createDependencies({
    platform, home, repoRoot: repo, cwd: repo, execPath: node, uid: 501,
    env: { HOME: home, PATH: binDir },
    commandPaths: [binDir],
    rgStandardPaths: [resolve(stdDir, "rg")],
    run: (binary) => {
      executed.push(binary);
      if (binary === node) return { code: 0, stdout: "v24.18.0\n" };
      if (binary === "agy") return { code: 0, stdout: "agy 1.5.15\n" };
      if (binary === "launchctl") return { code: 0, stdout: '"PID" = 42;\n"LastExitStatus" = 0;\n' };
      if (binary === "systemctl") return { code: 0, stdout: "Active: active (running)\n" };
      throw new Error(`Unexpected command execution: ${binary}`);
    },
    ...overrides,
  });
  return { root, home, repo, binDir, stdDir, node, workspace, state, knowledge, envFile, executed, makeDeps };
}

test("parseSkillDependencies supports inline arrays, scalars, multiline lists, zero-indent lists, trailing commas, nested bins, comments and rejects unsafe names", () => {
  assert.deepEqual(parseSkillDependencies("---\nname: demo\ndescription: d\n---\n"), { bins: [], invalidBins: [], truncated: false });
  assert.deepEqual(parseSkillDependencies("---\nname: demo\ndescription: d\nrequires: [rg, \"uv\", 'ffmpeg'] # tools\n---\n"), {
    bins: ["rg", "uv", "ffmpeg"], invalidBins: [], truncated: false,
  });
  assert.deepEqual(parseSkillDependencies("---\nname: demo\ndescription: d\nrequires: [rg, uv,]\n---\n"), {
    bins: ["rg", "uv"], invalidBins: [], truncated: false,
  });
  assert.deepEqual(parseSkillDependencies("---\nname: demo\ndescription: d\nrequires: rg, jq\n---\n"), {
    bins: ["rg", "jq"], invalidBins: [], truncated: false,
  });
  assert.deepEqual(parseSkillDependencies("---\nname: demo\ndescription: d\nrequires:\n  - rg # search\n  - ffmpeg\n  - rg\n---\n"), {
    bins: ["rg", "ffmpeg"], invalidBins: [], truncated: false,
  });
  // Valid zero-indent YAML sequence under `requires:` stops cleanly at next top-level key.
  assert.deepEqual(parseSkillDependencies("---\nname: demo\ndescription: d\nrequires:\n- rg\n- uv\nother: [ignored]\n---\n"), {
    bins: ["rg", "uv"], invalidBins: [], truncated: false,
  });
  assert.deepEqual(parseSkillDependencies("---\nname: demo\ndescription: d\nrequires:\n  env:\n    - OPENAI_API_KEY\n  bins:\n    - rg\n    - g++\n  os: [darwin]\n---\n"), {
    bins: ["rg", "g++"], invalidBins: [], truncated: false,
  });
  assert.deepEqual(parseSkillDependencies("---\nname: demo\ndescription: d\nrequires:\n  bins: [rg, uv]\n---\n"), {
    bins: ["rg", "uv"], invalidBins: [], truncated: false,
  });
  // Inline mapping parser respects quoted commas and does not get fooled by fake `, bins:` inside a string.
  assert.deepEqual(parseSkillDependencies('---\nname: demo\ndescription: d\nrequires: { note: "x, bins: [fake]", bins: [rg, "gh"] }\n---\n'), {
    bins: ["rg", "gh"], invalidBins: [], truncated: false,
  });
  assert.deepEqual(parseSkillDependencies('---\nname: demo\ndescription: d\nrequires: { note: "x, bins: [fake]" }\n---\n'), {
    bins: [], invalidBins: [], truncated: false,
  });
  // Existing parseSkillFrontmatter contract stays intact with requires present.
  const withDeps = "---\nname: demo\ndescription: valid desc\nrequires: [rg, uv]\n---\nbody";
  assert.deepEqual(parseSkillFrontmatter(withDeps), { name: "demo", description: "valid desc", valid: true });

  // Unsafe paths and shell metacharacters are rejected into invalidBins and never accepted as executable names.
  const unsafe = parseSkillDependencies("---\nname: bad\ndescription: d\nrequires:\n  - /usr/bin/rg\n  - ../evil\n  - \"rg; rm -rf /\"\n  - uv\n---\n");
  assert.deepEqual(unsafe.bins, ["uv"]);
  assert.deepEqual(unsafe.invalidBins, ["/usr/bin/rg", "../evil", "rg; rm -rf /"]);
  assert.equal(unsafe.truncated, false);

  // Cap enforced at MAX_SKILL_DEPS with explicit truncated flag.
  const many = Array.from({ length: MAX_SKILL_DEPS + 5 }, (_, i) => `tool-${i}`).join(", ");
  const capped = parseSkillDependencies(`---\nname: cap\ndescription: d\nrequires: [${many}]\n---\n`);
  assert.equal(capped.bins.length, MAX_SKILL_DEPS);
  assert.equal(capped.truncated, true);
});

test("collectSkillDependencies merges Bot and knowledge skills while honoring KNOWLEDGE_SKILLS allowlist and Bot shadowing", t => {
  const root = temp(t), defaultCwd = resolve(root, "workspace"), knowledgeRoot = resolve(root, "knowledge"), stateFile = resolve(root, "state/state.json");
  writeSkill(defaultCwd, "shared-name", "requires: [uv]");
  writeSkill(defaultCwd, "bot-only", "requires: [rg, ffmpeg]");
  writeSkill(knowledgeRoot, "shared-name", "requires: [shadowed-bin]");
  writeSkill(knowledgeRoot, "vault-allowed", "requires:\n  bins:\n    - rg\n    - jq");
  writeSkill(knowledgeRoot, "vault-excluded", "requires: [excluded-bin]");
  writeSkill(knowledgeRoot, "vault-bad", "requires: [/abs/path]");

  const options: SkillOptions = {
    defaultCwd, knowledgeRoot, knowledgeSkills: ["shared-name", "vault-allowed", "vault-bad"],
    allowedRoots: [root], stateFile,
  };
  const inv = collectSkillDependencies(options);
  assert.equal(inv.skillCount, 3);
  assert.equal(inv.truncatedList, false);
  assert.deepEqual(inv.invalidSkills, ["vault-bad"]);
  assert.deepEqual(inv.bins, [
    { bin: "ffmpeg", skills: ["bot-only"] },
    { bin: "jq", skills: ["vault-allowed"] },
    { bin: "rg", skills: ["bot-only", "vault-allowed"] },
    { bin: "uv", skills: ["shared-name"] },
  ]);
});

test("findExecutableCommand performs static executable checks, follows symlinks and rejects non-executable/unsafe names", t => {
  const root = temp(t), dir = resolve(root, "bin"), realTarget = resolve(root, "cellar/rg");
  fs.mkdirSync(dir, { recursive: true }); fs.mkdirSync(dirname(realTarget), { recursive: true });
  fs.writeFileSync(realTarget, "bin", { mode: 0o755 });
  fs.symlinkSync(realTarget, resolve(dir, "rg"));
  fs.writeFileSync(resolve(dir, "not-exec"), "plain", { mode: 0o644 });
  fs.mkdirSync(resolve(dir, "subdir"), { mode: 0o755 });

  assert.equal(findExecutableCommand("rg", [dir]), resolve(dir, "rg"));
  assert.equal(findExecutableCommand("not-exec", [dir]), undefined);
  assert.equal(findExecutableCommand("subdir", [dir]), undefined);
  assert.equal(findExecutableCommand("../rg", [dir]), undefined);
  assert.equal(findExecutableCommand("rg", ["relative/dir"]), undefined);

  // Other-only execute bit (0641) is not executable by the non-root file owner via accessSync(X_OK).
  if (typeof process.getuid === "function" && process.getuid() !== 0) {
    fs.writeFileSync(resolve(dir, "other-exec-only"), "plain", { mode: 0o641 });
    assert.equal(findExecutableCommand("other-exec-only", [dir]), undefined);
  }
});

for (const platform of ["darwin", "linux"] as const) {
  test(`${platform}: doctor checks rg in standard paths, PATH-only fallback with/without KNOWLEDGE_ROOT, and missing rg`, async t => {
    const h = doctorFixture(t, platform);

    // 1. Missing rg warns with platform install hint and keeps exitCode 0 (read-only).
    const missingRes = await runService(["doctor", "--quiet-if-clean", "--env-file", h.envFile], h.makeDeps());
    assert.equal(missingRes.exitCode, 0, missingRes.output);
    assert.equal(missingRes.hasWarnings, true);
    assert.match(missingRes.output, /\[WARN\] ripgrep \(rg\) not found/);
    assert.match(missingRes.output, platform === "darwin" ? /brew install ripgrep/ : /apt install ripgrep/);
    assert.equal(h.executed.includes("rg"), false);

    // 2. rg only in PATH: OK when KNOWLEDGE_ROOT is unbound, WARN when bound.
    fs.writeFileSync(resolve(h.binDir, "rg"), "path rg", { mode: 0o755 });
    const pathUnbound = await runService(["doctor", "--quiet-if-clean", "--env-file", h.envFile], h.makeDeps());
    assert.deepEqual(pathUnbound, { exitCode: 0, output: "[[NO_NOTIFY]]" });

    fs.mkdirSync(h.knowledge, { recursive: true });
    fs.appendFileSync(h.envFile, `KNOWLEDGE_ROOT=${h.knowledge}\n`);
    const pathBound = await runService(["doctor", "--env-file", h.envFile], h.makeDeps());
    assert.equal(pathBound.exitCode, 0);
    assert.match(pathBound.output, /\[WARN\] ripgrep \(rg\) available in service PATH, but not in \/opt\/homebrew\/bin/);
    assert.match(pathBound.output, /RG_BINARY=\/path\/to\/rg/);

    // 3. rg in standard path: OK even when KNOWLEDGE_ROOT is bound.
    fs.writeFileSync(resolve(h.stdDir, "rg"), "std rg", { mode: 0o755 });
    const stdBound = await runService(["doctor", "--quiet-if-clean", "--env-file", h.envFile], h.makeDeps());
    assert.deepEqual(stdBound, { exitCode: 0, output: "[[NO_NOTIFY]]" });

    // An explicit binary takes precedence even with a working standard-path rg.
    const custom = resolve(h.home, "custom-rg");
    fs.writeFileSync(custom, "custom rg", { mode: 0o700 });
    fs.appendFileSync(h.envFile, "RG_BINARY=~/custom-rg\n");
    const doctor = () => runService(["doctor", "--env-file", h.envFile], h.makeDeps());
    assert.match((await doctor()).output, /\[OK\] ripgrep .*RG_BINARY/);
    fs.chmodSync(custom, 0o600);
    assert.match((await doctor()).output, /\[WARN\] ripgrep .*RG_BINARY/);
    assert.equal(h.executed.includes(custom), false);
    fs.appendFileSync(h.envFile, "MESSAGE_BATCH_MS=invalid\n");
    assert.match((await doctor()).output, /\[WARN\] ripgrep .*RG_BINARY/);
  });
}

test("doctor audits Bot and knowledge skill CLI dependencies statically without executing them", async t => {
  const h = doctorFixture(t, "darwin");
  fs.writeFileSync(resolve(h.stdDir, "rg"), "std rg", { mode: 0o755 });
  fs.writeFileSync(resolve(h.binDir, "uv"), "fake uv", { mode: 0o755 });
  fs.mkdirSync(h.knowledge, { recursive: true });
  fs.appendFileSync(h.envFile, `KNOWLEDGE_ROOT=${h.knowledge}\n`);

  writeSkill(h.workspace, "slides", "requires: [uv, ffmpeg]");
  writeSkill(h.knowledge, "vault-search", "requires:\n  bins: [rg, jq]");
  writeSkill(h.knowledge, "broken-meta", "requires: [../bad]");

  const beforeCalls = h.executed.length;
  const warnRes = await runService(["doctor", "--env-file", h.envFile], h.makeDeps());
  assert.equal(warnRes.exitCode, 0);
  assert.match(warnRes.output, /\[OK\] ripgrep \(rg\) executable available/);
  assert.match(warnRes.output, /\[WARN\] Skill frontmatter has invalid CLI dependency name\(s\) in: broken-meta \(ignored\)/);
  assert.match(warnRes.output, /\[WARN\] Missing skill CLI dependency: ffmpeg \(required by: slides\) \(install: brew install ffmpeg\)/);
  assert.match(warnRes.output, /\[WARN\] Missing skill CLI dependency: jq \(required by: vault-search\) \(install: brew install jq\)/);
  assert.doesNotMatch(warnRes.output, /Missing skill CLI dependency: uv/);
  assert.doesNotMatch(warnRes.output, /Missing skill CLI dependency: rg/);
  // Never execute declared skill binaries during doctor.
  const invoked = h.executed.slice(beforeCalls);
  for (const bin of ["rg", "uv", "ffmpeg", "jq", "../bad"]) assert.equal(invoked.includes(bin), false);

  // Install missing deps and fix invalid frontmatter -> all OK.
  fs.writeFileSync(resolve(h.binDir, "ffmpeg"), "fake ffmpeg", { mode: 0o755 });
  fs.writeFileSync(resolve(h.binDir, "jq"), "fake jq", { mode: 0o755 });
  writeSkill(h.knowledge, "broken-meta", "requires: [rg]");
  const okRes = await runService(["doctor", "--env-file", h.envFile], h.makeDeps());
  assert.equal(okRes.exitCode, 0);
  assert.doesNotMatch(okRes.output, /\[WARN\]|\[FAIL\]/);
  assert.match(okRes.output, /\[OK\] Skill CLI dependencies \(4 checked across 3 skills\)/);

  // Exceeding MAX_SKILL_DEPS surfaces an explicit truncation warning.
  const manyBins = Array.from({ length: MAX_SKILL_DEPS + 2 }, (_, i) => `tool-${i}`);
  for (const bin of manyBins) fs.writeFileSync(resolve(h.binDir, bin), "fake", { mode: 0o755 });
  writeSkill(h.workspace, "too-many", `requires: [${manyBins.join(", ")}]`);
  const capRes = await runService(["doctor", "--env-file", h.envFile], h.makeDeps());
  assert.equal(capRes.exitCode, 0);
  assert.match(capRes.output, /\[WARN\] Skill CLI dependency list exceeded cap \(16\) in: too-many/);
});

test("doctor respects virtual deps.fs overriding readdirSync and does not treat ~/.cargo/bin outside PATH as available", async t => {
  const h = doctorFixture(t, "linux");
  fs.writeFileSync(resolve(h.stdDir, "rg"), "std rg", { mode: 0o755 });
  writeSkill(h.workspace, "cargo-skill", "requires: [cargo-only-tool]");
  const cargoBin = resolve(h.home, ".cargo/bin");
  fs.mkdirSync(cargoBin, { recursive: true });
  fs.writeFileSync(resolve(cargoBin, "cargo-only-tool"), "bin", { mode: 0o755 });

  // Without commandPaths override and without ~/.cargo/bin in PATH, cargo-only-tool must be reported missing.
  const defaultDeps = h.makeDeps({ commandPaths: undefined, env: { HOME: h.home, PATH: h.binDir } });
  const missingCargo = await runService(["doctor", "--env-file", h.envFile], defaultDeps);
  assert.equal(missingCargo.exitCode, 0);
  assert.match(missingCargo.output, /\[WARN\] Missing skill CLI dependency: cargo-only-tool \(required by: cargo-skill\)/);

  // Overriding only readdirSync must prevent falling through to native collectSkillDependencies.
  const virtualFs = { ...fs, readdirSync: ((...args: Parameters<typeof fs.readdirSync>) => fs.readdirSync(...args)) as typeof fs.readdirSync };
  const virtualRes = await runService(["doctor", "--dry-run", "--env-file", h.envFile], h.makeDeps({ fs: virtualFs }));
  assert.equal(virtualRes.exitCode, 0);
  assert.doesNotMatch(virtualRes.output, /cargo-only-tool/);
});

test("doctor aligns command search PATH with install: includes persistent --node dir and rejects transient-only PATH hits", async t => {
  const h = doctorFixture(t, "linux");
  // Simulate a persistent --node directory outside caller PATH and a transient PATH-only directory.
  const fakeNodeDir = "/opt/wanda-test-persistent-node/bin";
  const fakeNode = `${fakeNodeDir}/node`;
  const fakeSibling = `${fakeNodeDir}/node-sibling-cli`;
  const fakeStdRg = "/opt/wanda-test-std/bin/rg";
  const fakeTransientDir = "/tmp/wanda-test-transient-bin";
  const fakeTransientTool = `${fakeTransientDir}/transient-only-cli`;
  const fakeStat = (p: fs.PathLike) => {
    const s = String(p);
    if (s === fakeNode || s === fakeSibling || s === fakeStdRg || s === fakeTransientTool) {
      return { isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false, mode: 0o100755 } as fs.Stats;
    }
    return fs.statSync(p);
  };
  const fakeAccess = (p: fs.PathLike, mode?: number) => {
    const s = String(p);
    if (s === fakeNode || s === fakeSibling || s === fakeStdRg || s === fakeTransientTool) return;
    return fs.accessSync(p, mode);
  };
  const fakeRealpath = ((p: fs.PathLike) => {
    const s = String(p);
    if (s === fakeNode || s === fakeNodeDir || s === fakeTransientDir) return s;
    return fs.realpathSync(p);
  }) as typeof fs.realpathSync;

  writeSkill(h.workspace, "node-tool-skill", "requires: [node-sibling-cli]");
  writeSkill(h.workspace, "tmp-tool-skill", "requires: [transient-only-cli]");

  const res = await runService(["doctor", "--node", fakeNode, "--env-file", h.envFile], h.makeDeps({
    commandPaths: undefined,
    rgStandardPaths: [fakeStdRg],
    env: { HOME: h.home, PATH: `/usr/bin:/bin:${fakeTransientDir}` },
    fs: { ...fs, statSync: fakeStat as typeof fs.statSync, accessSync: fakeAccess as typeof fs.accessSync, realpathSync: fakeRealpath },
    collectSkillDependencies: (opts) => collectSkillDependencies(opts),
    run: (binary) => {
      if (binary === fakeNode) return { code: 0, stdout: "v24.18.0\n" };
      if (binary === "agy") return { code: 0, stdout: "agy 1.5.15\n" };
      if (binary === "systemctl") return { code: 0, stdout: "Active: active (running)\n" };
      throw new Error(`Unexpected command: ${binary}`);
    },
  }));
  assert.equal(res.exitCode, 0);
  // Persistent --node sibling directory is included in service PATH -> no missing warning for node-sibling-cli.
  assert.doesNotMatch(res.output, /node-sibling-cli/);
  // Transient PATH-only binary is warned explicitly instead of falsely passing.
  assert.match(res.output, /\[WARN\] Skill CLI dependency available only in transient PATH \(background service will not see it\): transient-only-cli \(required by: tmp-tool-skill\)/);
});
