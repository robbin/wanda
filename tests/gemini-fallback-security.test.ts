import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { dirname, resolve } from "node:path";
import { loadConfig, loadBrainConfig, sanitizeChildEnv, validateCwd, type Config } from "../src/config.js";
import { createGeminiApiTransport, getGeminiApiProfileDir, prepareGeminiApiProfile, validateGeminiApiProfile } from "../src/backend/agy/gemini-profile.js";
import { StdioTransport } from "../src/backend/agy/transport.js";
import { reviewChildEnvironment } from "../src/bridge/review/runner.js";
import { queryUsage } from "../src/backend/agy/usage.js";
import { protectedStatePaths, isProtectedStatePath } from "../src/bridge/file-safety.js";
import { redact, redactSecrets, registerSecret } from "../src/logger.js";
import { childEnvironment, createDependencies, runService } from "../src/ops/service.js";

const fakeKey = "TEST_ONLY_fallback.[literal]+secret";
function fixture(t: TestContext, key = fakeKey) {
  const root = fs.mkdtempSync(resolve("tests", ".tmp-gemini-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { TELEGRAM_BOT_TOKEN: "TEST_ONLY_token", TELEGRAM_ALLOWED_USER_IDS: "123456789",
    DEFAULT_CWD: resolve(root, "workspace"), STATE_FILE: resolve(root, "state", "state.json"),
    ALLOWED_CWD_ROOTS: root, GEMINI_FALLBACK_API_KEY: key };
  const config = loadConfig(env, root);
  return { root, env, config, profile: getGeminiApiProfileDir(config) };
}

test("fallback configuration defaults are optional, do not create profile, and brain ignores invalid bot-only fields", t => {
  const h = fixture(t, "");
  assert.equal(h.config.geminiFallbackApiKey, undefined);
  assert.equal(h.config.geminiFallbackModel, "gemini-4-neon");
  assert.equal(h.config.geminiFallbackEffort, "medium");
  assert.equal(fs.existsSync(h.profile), false);
  assert.throws(() => createGeminiApiTransport(h.config), /gemini_fallback_key_missing/);
  assert.equal(fs.existsSync(h.profile), false);
  assert.doesNotThrow(() => loadBrainConfig({ ...h.env, GEMINI_FALLBACK_MODEL: "" }, h.root));
  assert.throws(() => loadConfig({ ...h.env, GEMINI_FALLBACK_MODEL: "", GEMINI_FALLBACK_API_KEY: fakeKey }, h.root), error => {
    assert.ok(!String(error).includes(fakeKey)); return true;
  });
  const override = loadConfig({ ...h.env, GEMINI_FALLBACK_MODEL: "custom", GEMINI_FALLBACK_EFFORT: "high" }, h.root);
  assert.equal(override.geminiFallbackModel, "custom"); assert.equal(override.geminiFallbackEffort, "high");
});

test("exact registered secrets are removed including overlaps and JSON escapes, without hiding ordinary URLs", t => {
  fixture(t);
  const quoted = 'TEST_ONLY_quoted"\\key';
  registerSecret(quoted); registerSecret(fakeKey + "_longer"); registerSecret("");
  const text = `${fakeKey}_longer ${fakeKey} ${quoted} ${JSON.stringify(quoted)} https://example.invalid/docs`;
  const clean = redactSecrets(text);
  for (const secret of [fakeKey, quoted, "_longer", JSON.stringify(quoted).slice(1, -1)]) assert.ok(!clean.includes(secret));
  assert.ok(clean.includes("https://example.invalid/docs"));
  assert.ok(!redact(`standalone ${fakeKey}`).includes(fakeKey));
  assert.ok(!redact("AIza" + "z".repeat(35)).includes("AIza"));
});

test("profile is private, minimal, idempotent, and protected from cwd/knowledge/outbound paths", t => {
  const h = fixture(t);
  assert.equal(validateGeminiApiProfile(h.config), h.profile);
  assert.equal(fs.existsSync(h.profile), false);
  assert.equal(prepareGeminiApiProfile(h.config), h.profile);
  const app = resolve(h.profile, "antigravity-api"), settings = resolve(app, "settings.json");
  assert.equal(fs.statSync(h.profile).mode & 0o777, 0o700);
  assert.equal(fs.statSync(app).mode & 0o777, 0o700);
  assert.equal(fs.statSync(settings).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(settings, "utf8"), '{"modelProvider": "gemini"}\n');
  assert.ok(!fs.readFileSync(settings, "utf8").includes(fakeKey));
  fs.chmodSync(h.profile, 0o755); fs.chmodSync(settings, 0o644);
  prepareGeminiApiProfile(h.config);
  assert.equal(fs.statSync(h.profile).mode & 0o777, 0o700);
  assert.equal(fs.statSync(settings).mode & 0o777, 0o600);
  const states = protectedStatePaths(h.config.stateFile);
  assert.equal(isProtectedStatePath(settings, states), true);
  assert.throws(() => validateCwd(app, [h.root], h.config.stateFile));
  const alias = resolve(h.root, "profile-alias"); fs.symlinkSync(app, alias);
  assert.throws(() => validateCwd(alias, [h.root], h.config.stateFile));
  assert.throws(() => loadConfig({ ...h.env, DEFAULT_CWD: app }, h.root));
  assert.throws(() => loadConfig({ ...h.env, KNOWLEDGE_ROOT: app }, h.root));
});

for (const part of ["ancestor", "profile", "app", "settings", "nested-cache"] as const)
  test("profile refuses symlink at " + part + " without touching its target", t => {
    const h = fixture(t), outside = resolve(h.root, "outside"); fs.mkdirSync(outside);
    const sentinel = resolve(outside, "sentinel"); fs.writeFileSync(sentinel, "unchanged");
    let config: Config = h.config;
    if (part === "ancestor") {
      const alias = resolve(h.root, "alias"); fs.symlinkSync(outside, alias);
      config = { ...h.config, stateFile: resolve(alias, "state.json") };
    } else {
      const target = part === "profile" ? h.profile : part === "app" ? resolve(h.profile, "antigravity-api")
        : part === "settings" ? resolve(h.profile, "antigravity-api/settings.json") : resolve(h.profile, "antigravity-api/cache/nested");
      fs.mkdirSync(dirname(target), { recursive: true });
      fs.symlinkSync(part === "settings" ? sentinel : outside, target);
    }
    assert.throws(() => validateGeminiApiProfile(config), /gemini_api_profile_unsafe/);
    assert.throws(() => prepareGeminiApiProfile(config), /gemini_api_profile_unsafe/);
    assert.deepEqual(fs.readdirSync(outside), ["sentinel"]);
    assert.equal(fs.readFileSync(sentinel, "utf8"), "unchanged");
  });

test("profile refuses dangling symlinks, hardlinked settings, and workspace overlap in either direction", t => {
  const h = fixture(t);
  fs.mkdirSync(resolve(h.profile, "antigravity-api"), { recursive: true });
  const target = resolve(h.profile, "antigravity-api/settings.json");
  fs.symlinkSync(resolve(h.root, "missing"), target);
  assert.throws(() => prepareGeminiApiProfile(h.config)); fs.unlinkSync(target);
  const outside = resolve(h.root, "outside.json"); fs.writeFileSync(outside, "unchanged"); fs.linkSync(outside, target);
  assert.throws(() => prepareGeminiApiProfile(h.config)); assert.equal(fs.readFileSync(outside, "utf8"), "unchanged");
  fs.unlinkSync(target);
  for (const workspace of [h.root, h.profile, resolve(h.profile, "subdir")]) {
    assert.throws(() => validateGeminiApiProfile({ ...h.config, defaultCwd: workspace }));
    assert.throws(() => validateGeminiApiProfile({ ...h.config, knowledgeRoot: workspace }));
  }
  const alias = resolve(h.root, "workspace-alias"); fs.symlinkSync(h.root, alias);
  assert.throws(() => validateGeminiApiProfile({ ...h.config, defaultCwd: alias }));
});

test("custom state paths cannot place an API profile under subscription directories", t => {
  const h = fixture(t);
  for (const relative of [".gemini/antigravity-cli", ".gemini/custom", "nested/.GeMiNi", "antigravity-cli/cache"]) {
    const parent = resolve(h.root, relative), config = { ...h.config, stateFile: resolve(parent, "state.json") };
    assert.throws(() => validateGeminiApiProfile(config), /gemini_api_profile_unsafe/);
    assert.throws(() => prepareGeminiApiProfile(config), /gemini_api_profile_unsafe/);
    assert.equal(fs.existsSync(parent), false);
    assert.equal(fs.existsSync(getGeminiApiProfileDir(config)), false);
  }
});

test("every ordinary child strips both keys; only explicit isolated API transport gets fallback key", async t => {
  const h = fixture(t);
  const source = { GEMINI_API_KEY: "TEST_ONLY_inherited", GEMINI_FALLBACK_API_KEY: fakeKey,
    TELEGRAM_BOT_TOKEN: "TEST_ONLY_token", TELEGRAM_ALLOWED_USER_IDS: "123", PATH: "/test/path" };
  for (const clean of [sanitizeChildEnv(source), childEnvironment(source), reviewChildEnvironment(source, h.root)]) {
    for (const key of Object.keys(source).filter(key => key !== "PATH")) assert.equal(clean[key], undefined);
    assert.equal(clean.PATH, source.PATH);
  }
  assert.equal(source.GEMINI_FALLBACK_API_KEY, fakeKey);
  const launches: { args: string[]; env: NodeJS.ProcessEnv }[] = [];
  t.mock.method(childProcess, "spawn", (_binary: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
    launches.push({ args, env: options.env });
    return Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const ordinary = new StdioTransport({ binary: "/offline/never-executed", env: source });
  await ordinary.close();
  for (const key of Object.keys(source).filter(key => key !== "PATH")) assert.equal(launches[0]!.env[key], undefined);
  const api = createGeminiApiTransport(h.config); await api.close();
  assert.equal(launches[1]!.env.GEMINI_API_KEY, fakeKey);
  for (const key of ["GEMINI_FALLBACK_API_KEY", "TELEGRAM_BOT_TOKEN", "TELEGRAM_ALLOWED_USER_IDS"]) assert.equal(launches[1]!.env[key], undefined);
  assert.deepEqual(launches[1]!.args, ["acp", "--disable-telemetry", "--process-per-session", "--gemini-dir", h.profile, "--app-data-dir", "antigravity-api"]);
  const apiNoWorker = createGeminiApiTransport({ ...h.config, processPerSession: false }); await apiNoWorker.close();
  assert.ok(!launches[2]!.args.includes("--process-per-session"));
  const previous = { ...process.env };
  try {
    Object.assign(process.env, source);
    let captured: NodeJS.ProcessEnv | undefined;
    await queryUsage("/offline/never-executed", { spawn: (_binary, _args, options) => {
      captured = options.env;
      throw new Error("offline spawn intentionally omitted");
    } });
    assert.ok(captured);
    for (const key of Object.keys(source).filter(key => key !== "PATH")) assert.equal(captured[key], undefined);
  } finally { for (const key of Object.keys(source)) { if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key]; } }
});

test("doctor reports configuration without secrets, checks isolation read-only with entirely mocked runners", async t => {
  const h = fixture(t), envFile = resolve(h.root, "fixture.env");
  fs.writeFileSync(envFile, Object.entries(h.env).map(([key, value]) => `${key}='${value}'`).join("\n"), { mode: 0o600 });
  const deps = createDependencies({ home: h.root, repoRoot: h.root, cwd: h.root, env: {},
    run: (_binary, args, env) => {
      assert.deepEqual(args, ["--version"]); assert.equal(env.GEMINI_API_KEY, undefined); assert.equal(env.GEMINI_FALLBACK_API_KEY, undefined);
      return { code: 0, stdout: "v24.18.0" };
    }, checkSkillManager: () => ({ kind: "unsafe" }) });
  const first = await runService(["doctor", "--dry-run", "--env-file", envFile], deps);
  assert.match(first.output, /Gemini API fallback: configured/);
  assert.match(first.output, /\[OK\] Gemini API profile isolation/);
  assert.ok(!first.output.includes(fakeKey)); assert.equal(fs.existsSync(h.profile), false);
  fs.mkdirSync(dirname(h.profile), { recursive: true }); fs.symlinkSync(h.config.defaultCwd, h.profile);
  const second = await runService(["doctor", "--dry-run", "--env-file", envFile], deps);
  assert.match(second.output, /\[FAIL\] Gemini API profile isolation/);
  assert.ok(!second.output.includes(fakeKey));
});
