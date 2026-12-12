import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { loadBrainConfig } from "../src/config.js";
import { mergeLaunchEnv, readEnvFileSafe } from "../src/env-file.js";
import { resolveProfileLayout } from "../src/profiles.js";
import { decodeRuntimeRouting, encodeRuntimeRouting, loadRuntimeLaunch, resolveRuntimeBotRouting,
  runtimeTargetFingerprint, type LaunchContext } from "../src/runtime-routing.js";
import { temp } from "./helpers.js";

function fixture(t: TestContext, name = "stark", custom = false) {
  const home = temp(t), root = resolve(home, custom ? "install" : ".wanda"), baseDir = resolve(home, "boot");
  const p = resolveProfileLayout(root, name);
  mkdirSync(p.workspace, { recursive: true }); mkdirSync(baseDir);
  const body = `DEFAULT_CWD=${p.workspace}\nSTATE_FILE=${p.stateFile}\nTELEGRAM_BOT_TOKEN=fake-sensitive-value\nGEMINI_FALLBACK_API_KEY=mock-sensitive-value\n`;
  writeFileSync(p.envFile, body);
  const env = mergeLaunchEnv(custom ? { WANDA_HOME: "../install" } : {}, readEnvFileSafe(p.envFile, false), baseDir, home);
  const launch: LaunchContext = { env, baseDir, home, execArgv: [] };
  const config = loadBrainConfig(env, home, { readOnly: true });
  const route = (overrides: Partial<LaunchContext> = {}) => resolveRuntimeBotRouting(config, { ...launch, ...overrides });
  return { home, root, p, baseDir, launch, env, config, route, body };
}

for (const name of ["default", "stark"]) for (const custom of [true, false]) test(`standard ${name}, custom install=${custom}: Node spelling, strict fallback, round trip`, t => {
  const { route, root, p, baseDir, config, home } = fixture(t, name, custom);
  const expected = { kind: "profile", profile: name, wandaHome: root, envFile: p.envFile, baseDir, targetFingerprint: runtimeTargetFingerprint(config) };
  assert.deepEqual(route(), expected);
  const path = relative(baseDir, p.envFile);
  for (const flag of ["--env-file", "--env-file-if-exists"]) for (const execArgv of [[flag, path], [`${flag}=${path}`]]) {
    const binding = route({ execArgv });
    assert.deepEqual(binding, expected);
    const encoded = encodeRuntimeRouting(binding);
    assert.doesNotMatch(encoded, /sensitive-value|TELEGRAM|GEMINI|DEFAULT_CWD/);
    assert.deepEqual(decodeRuntimeRouting(encoded), binding);
    if (binding.kind === "profile") {
      const nested = loadRuntimeLaunch(binding, {}, home);
      assert.equal(nested.env.STATE_FILE, p.stateFile);
      assert.deepEqual(resolveRuntimeBotRouting(config, nested), expected);
    }
  }
});

test("source priority: contradictions and ambiguous Node args stop fallback; only missing optional is absent", t => {
  const { p, env, home, route, body } = fixture(t);
  const other = resolve(home, "other.env"), missing = resolve(home, "missing");
  writeFileSync(other, body + `STATE_FILE=${home}/other.json\n`);
  const arg = `--env-file=${p.envFile}`;
  for (const execArgv of [[arg, arg], [arg, "--env-file-if-exists", missing], ["--env-file"], ["--env-file="], ["--env-file-if-exists", "--watch"],
    ["--env-file", missing], ["--env-file-if-exists", other], ["--env-file-bad"], ["--env-file=\0"]])
    assert.equal(route({ execArgv, env: { ...env, WANDA_PROFILE: "stark" } }).kind, "unresolved");
  assert.equal(route({ execArgv: ["--env-file-if-exists", missing] }).kind, "profile");
  assert.equal(route({ source: { envFile: other }, execArgv: [arg] }).kind, "unresolved");
  assert.equal(route({ source: { profile: "stark", envFile: p.envFile }, execArgv: [arg, arg] }).kind, "profile");
  assert.equal(route({ execArgv: [arg], env: { ...env, WANDA_PROFILE: "pepper" } }).kind, "profile");
  for (const profile of ["../stark", "bogus", "bots", "UPPER", "all"]) {
    assert.equal(route({ env: { ...env, WANDA_PROFILE: profile } }).kind, "unresolved");
  }
  assert.equal(route({ env: { ...env, WANDA_PROFILE: "  ", WANDA_BOT: "stark", WANDA_ENV_FILE: p.envFile } }).kind, "profile");
  assert.equal(route({ env: { ...env, WANDA_PROFILE: "stark", WANDA_BOT: "pepper", WANDA_ENV_FILE: other } }).kind, "unresolved");
  assert.equal(route({ env: { ...env, WANDA_PROFILE: "stark", WANDA_BOT: "pepper" } }).kind, "profile");
  assert.equal(route({ env: { ...env, AGY_BOT_ENV_FILE: other }, proxy: true }).kind, "unresolved");
});

test("external workspace/state and relative launch paths survive cwd changes; external overrides do not become file defaults", t => {
  const { p, baseDir, home, launch } = fixture(t);
  writeFileSync(p.envFile, `DEFAULT_CWD=project\nSTATE_FILE=data/brain.json\nALLOWED_CWD_ROOTS=project, ../vault\nKNOWLEDGE_ROOT=../vault\nKNOWLEDGE_INBOX=notes\nCLAUDE_BINARY=bin/claude\nPI_BINARY=pi\nAGY_BINARY=agy\nCODEX_BINARY=./codex\n`);
  const env = mergeLaunchEnv({}, readEnvFileSafe(p.envFile, false), baseDir, home);
  const config = loadBrainConfig(env, home, { readOnly: true });
  assert.equal(resolveRuntimeBotRouting(config, { ...launch, env }).kind, "unresolved");
  const context = { ...launch, env, execArgv: ["--env-file", p.envFile] };
  const route = resolveRuntimeBotRouting(config, context);
  assert.equal(route.kind, "profile");
  const reloaded = loadRuntimeLaunch(route, {}, home).env;
  assert.equal(reloaded.DEFAULT_CWD, resolve(baseDir, "project"));
  assert.equal(reloaded.STATE_FILE, resolve(baseDir, "data/brain.json"));
  assert.equal(reloaded.KNOWLEDGE_ROOT, resolve(home, "vault"));
  assert.equal(reloaded.KNOWLEDGE_INBOX, "notes");
  assert.equal(reloaded.ALLOWED_CWD_ROOTS, [resolve(baseDir, "project"), resolve(home, "vault")].join(","));
  assert.equal(reloaded.CLAUDE_BINARY, resolve(baseDir, "bin/claude")); assert.equal(reloaded.CODEX_BINARY, resolve(baseDir, "codex"));
  assert.equal(reloaded.PI_BINARY, "pi"); assert.equal(reloaded.AGY_BINARY, "agy");
  for (const changed of [{ stateFile: "elsewhere" }, { defaultCwd: home }, { allowedCwdRoots: [home] }, { knowledgeRoot: undefined }, { wandaHome: home }])
    assert.equal(resolveRuntimeBotRouting({ ...config, ...changed }, context).kind, "unresolved");
});

test("an external state/workspace pair cannot replace the installation root or drift on reload", t => {
  const { p, root, home, launch } = fixture(t);
  const project = resolve(home, "project");
  writeFileSync(p.envFile, `DEFAULT_CWD=${project}/workspace\nSTATE_FILE=${project}/state/state.json\n`);
  const env = readEnvFileSafe(p.envFile, false);
  const config = loadBrainConfig(env, home, { readOnly: true });
  const route = resolveRuntimeBotRouting(config, { ...launch, env, execArgv: ["--env-file", p.envFile] });
  assert.equal(route.kind, "profile"); assert.equal(route.wandaHome, root);
  const next = loadRuntimeLaunch(route, { WANDA_HOME: root }, home);
  assert.equal(next.env.WANDA_HOME, undefined);
  assert.equal(runtimeTargetFingerprint(loadBrainConfig(next.env, home, { readOnly: true })), runtimeTargetFingerprint(config));
  writeFileSync(p.envFile, `DEFAULT_CWD=${project}/workspace\nSTATE_FILE=${project}/state/state.json\nWANDA_HOME=${home}/other\n`);
  assert.throws(() => loadRuntimeLaunch(route, {}, home), /changed/);
});

test("arbitrary project state/workspace does not establish an installation; custom and legacy files remain files", t => {
  const { home, launch } = fixture(t);
  for (const dir of [resolve(home, "project"), resolve(home, ".wanda/profiles/stark")]) {
    const envFile = resolve(dir, ".env"), env = { STATE_FILE: resolve(dir, "state/state.json"), DEFAULT_CWD: resolve(dir, "workspace") };
    mkdirSync(dir, { recursive: true }); writeFileSync(envFile, `STATE_FILE=${env.STATE_FILE}\nDEFAULT_CWD=${env.DEFAULT_CWD}\n`);
    const config = loadBrainConfig(env, home, { readOnly: true });
    assert.equal(resolveRuntimeBotRouting(config, { ...launch, env }).kind, "unresolved");
    const route = resolveRuntimeBotRouting(config, { ...launch, env: { ...env, WANDA_ENV_FILE: envFile } });
    assert.equal(route.kind, "env-file"); assert.equal(route.wandaHome, undefined);
    assert.equal(loadRuntimeLaunch(route, {}, home).env.STATE_FILE, env.STATE_FILE);
  }
});

for (const kind of ["profile", "env-file"]) test(`${kind}: deleted, unsafe, drifted or overridden targets cannot be consumed`, t => {
  const { home, p, route, body } = fixture(t);
  const envFile = kind === "profile" ? p.envFile : resolve(home, "custom.env");
  writeFileSync(envFile, body);
  const source = { envFile }, binding = route({ source }); assert.equal(binding.kind, kind);
  if (binding.kind === "unresolved") assert.fail();
  const consume = () => loadRuntimeLaunch(binding, {}, home);
  assert.throws(() => loadRuntimeLaunch(binding, { STATE_FILE: resolve(home, "other") }, home));
  writeFileSync(envFile, body + "BOT_LOCALE=zh\n"); assert.equal(consume().env.BOT_LOCALE, "zh");
  writeFileSync(envFile, body + `STATE_FILE=${home}/other\n`); assert.throws(consume, /changed/);
  unlinkSync(envFile); assert.throws(consume); assert.equal(route({ source }).kind, "unresolved");
  const actual = resolve(home, "actual"); writeFileSync(actual, body); symlinkSync(actual, envFile);
  assert.throws(consume); assert.equal(route({ execArgv: ["--env-file", envFile] }).kind, "unresolved");
  unlinkSync(envFile);
  if (kind === "profile") {
    renameSync(p.profileDir, p.profileDir + "-moved"); symlinkSync(p.profileDir + "-moved", p.profileDir);
    writeFileSync(envFile, body); assert.throws(consume);
  }
});

test("wire format distinguishes absence from corruption and rejects forged fields, paths and versions", t => {
  const { route } = fixture(t), valid = route();
  assert.equal(decodeRuntimeRouting(undefined), undefined);
  for (const raw of ["", "null", "{", "x".repeat(16385), "{}", "[]", "\t" + encodeRuntimeRouting(valid),
    ...[{ v: 2 }, { extra: "credential" }, { profile: "../x" }, { profile: "all" }, { envFile: "/other" }, { baseDir: "relative" },
      { baseDir: "/foo/../bar" }, { baseDir: "/a\nb" }, { targetFingerprint: "garbled" }].map(v => JSON.stringify({ v: 1, ...valid, ...v }))])
    assert.deepEqual(decodeRuntimeRouting(raw), { kind: "unresolved" });
  const contaminated = { ...valid, extra: "credential" };
  assert.equal(encodeRuntimeRouting(contaminated), '{"v":1,"kind":"unresolved"}');
});
