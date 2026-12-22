import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs, { mkdtempSync, writeFileSync, rmSync, readFileSync, existsSync, chmodSync, mkdirSync, renameSync, symlinkSync, realpathSync, linkSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, dirname } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { reviewPrompt, reviewChildEnvironment, reviewSourceEnvironment } from "../src/backend/review.js";
import type { ReviewPromptOptions } from "../src/core-runtime.js";
import { temp } from "./fixture-helpers.js";
import { AgyBackend } from "../src/backend/agy/client.js";
import { ReviewService } from "../src/bridge/review/review.js";
import { reviewFixture } from "./review-helpers.js";
function fixture(t: TestContext, mode: string) {
  const root = mkdtempSync(resolve(tmpdir(), "wanda-review-fixture-")), binary = resolve(root, "agy-" + mode + ".mjs");
  writeFileSync(binary, `#!${process.execPath}\nimport ${JSON.stringify(pathToFileURL(resolve("tests/fixture-review.mjs")).href)};\n`, { mode: 0o700 });
  t.after(() => rmSync(root, { recursive: true, force: true })); return { root, binary };
}
test("assembled reviews retain only their own auth inputs and safe base environment", () => {
  const env = { HOME: "/work", TELEGRAM_BOT_TOKEN: "hidden", GEMINI_API_KEY: "hidden",
    CLAUDE_CONFIG_DIR: "/auth", ANTHROPIC_API_KEY: "fixture", CODEX_HOME: "/codex", PI_CODING_AGENT_DIR: "/pi", NODE_OPTIONS: "--inspect" };
  for (const kind of ["pi", "agy", "codex", "claude"] as const) {
    const source = reviewSourceEnvironment(kind, env);
    assert.deepEqual(Object.keys(source).sort(), kind === "claude" ? ["ANTHROPIC_API_KEY", "CLAUDE_CONFIG_DIR", "HOME"]
      : kind === "codex" ? ["CODEX_HOME", "HOME"] : kind === "pi" ? ["HOME", "PI_CODING_AGENT_DIR"] : ["HOME"]);
    assert.equal(source.PI_CODING_AGENT_DIR, kind === "pi" ? "/pi" : undefined);
    const empty = reviewSourceEnvironment(kind, { PI_CODING_AGENT_DIR: "" });
    assert.equal(empty.PI_CODING_AGENT_DIR, kind === "pi" ? "" : undefined);
    const child = reviewChildEnvironment(source, "/sandbox");
    assert.equal(child.HOME, env.HOME);
    assert.equal(child.ANTHROPIC_API_KEY, undefined);
    assert.equal(child.CODEX_HOME, undefined);
    assert.equal(child.PI_CODING_AGENT_DIR, undefined);
  }
  assert.deepEqual(reviewSourceEnvironment("pi", {}), {});
});

test("runner explicit environment allowlist rejects unrelated credentials, hooks and proxy userinfo", () => {
  const e = reviewChildEnvironment({ HOME: "/home/user", PATH: "/bin", LANG: "en", TELEGRAM_BOT_TOKEN: "hidden", CLOUD_SECRET: "hidden", NODE_OPTIONS: "--import evil",
    AGY_API_KEY: "hidden", HTTPS_PROXY: "http://user:pass@proxy.invalid", HTTP_PROXY: "http://localhost:7890", ALL_PROXY: "http://proxy.invalid?token=secret" }, "/tmp/runtime");
  assert.equal(e.HTTP_PROXY, "http://localhost:7890"); assert.equal(e.HTTPS_PROXY, undefined); assert.equal(e.ALL_PROXY, undefined);
  assert.deepEqual(Object.keys(e).sort(), ["HOME", "PATH", "LANG", "HTTP_PROXY", "TMPDIR", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME"].sort());
});

function piEnvFixture(t: TestContext) {
  const { root, binary } = fixture(t, "pi");
  const script = pathToFileURL(resolve("tests/fixture-pi.mjs")).href;
  writeFileSync(binary, `#!${process.execPath}
import { statSync, writeFileSync } from "node:fs";
const dir = process.env.PI_CODING_AGENT_DIR;
writeFileSync(${JSON.stringify(resolve(root, "trace"))}, JSON.stringify({
  dir, home: process.env.HOME, mode: dir && (statSync(dir).mode & 0o777),
  deep: process.env.DEEPSEEK_API_KEY, unrelated: process.env.OTHER_API_KEY
}));
process.env.PI_FIXTURE_MODE = "missing-extension";
await import(${JSON.stringify(script)});`, { mode: 0o700 });
  const config = { agentBackend: "pi" as const, piBinary: binary, piThinking: "high" } as const;
  const trace = () => JSON.parse(readFileSync(resolve(root, "trace"), "utf8"));
  return { config, root, trace };
}

test("review credentials are explicit, validated and confined to a private Pi profile", async t => {
  const { config, root, trace } = piEnvFixture(t);
  const env = { HOME: root, PI_CODING_AGENT_DIR: resolve(root, "missing"), OTHER_API_KEY: "not-forwarded" };
  for (const key of ["HOME", "PATH", "TMPDIR", "XDG_STATE_HOME", "XDG_API_KEY", "PI_CODING_AGENT_DIR",
    "CODEX_HOME", "HTTP_PROXY", "https_proxy", "ALL_PROXY", "NO_PROXY", "NODE_OPTIONS", "LD_PRELOAD",
    "TELEGRAM_API_KEY", "WECHAT_AUTH_TOKEN", "bad-key", "X=Y_API_KEY", "1_API_KEY"]) {
    assert.throws(() => reviewPrompt(config, env, { extraEnv: { [key]: "blocked" } }), /invalid_review_env/);
  }
  assert.throws(() => reviewPrompt(config, env, { extraEnv: {}, isolatedPiAgentDir: false }), { message: "invalid_review_env" });
  const extraEnv = { GEMINI_API_KEY: "explicit-gemini", DEEPSEEK_API_KEY: "explicit-deep" };
  const run = reviewPrompt(config, env, { extraEnv, thinking: "off" });
  Object.assign(extraEnv, { HOME: root });
  const result = JSON.parse(await run("env", AbortSignal.timeout(5000)));
  assert.equal(result.gemini, "explicit-gemini");
  assert.equal(result.args[result.args.indexOf("--thinking") + 1], "off");
  const { home, dir, mode, deep, unrelated } = trace();
  assert.notEqual(home, root); assert.equal(dir, resolve(home, "pi-agent"));
  assert.equal(mode, 0o700); assert.equal(existsSync(home), false);
  assert.equal(deep, "explicit-deep"); assert.equal(unrelated, undefined);
  await assert.rejects(run("tool", AbortSignal.timeout(5000)), /review_tool_denied/);
  assert.equal(existsSync(trace().home), false);
  await reviewPrompt(config, env, { isolatedPiAgentDir: true })("env", AbortSignal.timeout(5000));
  assert.equal(trace().mode, 0o700);
});

test("Pi reviews preserve the default profile or forward a validated directory relative to the source HOME", async t => {
  const { config, root, trace } = piEnvFixture(t);
  const source = resolve(root, "profile");
  mkdirSync(source, { mode: 0o700 });
  await reviewPrompt(config, { HOME: root })("env", AbortSignal.timeout(5000));
  assert.deepEqual(trace(), { home: root });
  for (const mode of [0o700, 0o755]) {
    chmodSync(source, mode);
    for (const PI_CODING_AGENT_DIR of [source, "~/profile"]) {
      await reviewPrompt(config, { HOME: root, PI_CODING_AGENT_DIR })("env", AbortSignal.timeout(5000));
      assert.deepEqual(trace(), { home: root, dir: realpathSync(source), mode });
    }
  }
  await reviewPrompt(config, { HOME: root, PI_CODING_AGENT_DIR: "~" })("env", AbortSignal.timeout(5000));
  assert.deepEqual(trace(), { home: root, dir: realpathSync(root), mode: 0o700 });
});

test("Pi reviews revalidate the agent directory on each run even with isolation disabled", async t => {
  const { config, root, trace } = piEnvFixture(t);
  const source = resolve(root, "profile");
  mkdirSync(source, { mode: 0o700 });
  const run = reviewPrompt(config, { HOME: root, PI_CODING_AGENT_DIR: source }, { isolatedPiAgentDir: false });
  await run("env", AbortSignal.timeout(5000));
  assert.deepEqual(trace(), { home: root, dir: realpathSync(source), mode: 0o700 });
  rmSync(resolve(root, "trace"));
  chmodSync(source, 0o722);
  await assert.rejects(run("env", AbortSignal.timeout(5000)), { message: "pi_unsafe_agent_dir" });
  assert.equal(existsSync(resolve(root, "trace")), false);
});

function piReviewFixture(t: TestContext) {
  const root = realpathSync(temp(t)), source = resolve(root, "source"), trace = resolve(root, "trace");
  mkdirSync(source, { mode: 0o700 });
  const piModelsFile = resolve(source, "models.json"), piBinary = resolve(root, "pi.mjs");
  const prepare = (options: ReviewPromptOptions, agentDir = source) => reviewPrompt({ agentBackend: "pi", piBinary },
    { HOME: root, PI_CODING_AGENT_DIR: agentDir }, options);
  writeFileSync(piBinary, `#!${process.execPath}
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
const trace = ${JSON.stringify(trace)};
writeFileSync(trace, "started");
const dir = process.env.PI_CODING_AGENT_DIR;
const files = Object.fromEntries(readdirSync(dir).map(name => {
  const file = resolve(dir, name);
  return [name, { mode: statSync(file).mode & 0o777, content: readFileSync(file, "utf8") }];
}));
writeFileSync(trace, JSON.stringify({ home: process.env.HOME, dir, mode: statSync(dir).mode & 0o777, files }));
process.env.PI_FIXTURE_MODE = "missing-extension";
await import(${JSON.stringify(pathToFileURL(resolve("tests/fixture-pi.mjs")).href)});`, { mode: 0o700 });
  const reject = async (path: string, message = "pi_models_file_unavailable") => {
    await assert.rejects(prepare({ piModelsFile: path })("env", AbortSignal.timeout(5000)), { message });
    assert.equal(existsSync(trace), false);
  };
  return { root, source, piModelsFile, trace, prepare, reject };
}

test("an empty Pi agent directory requires a fresh empty private profile", async t => {
  const { root, trace, prepare } = piReviewFixture(t);
  const run = prepare({ isolatedPiAgentDir: false }, "");
  await assert.rejects(run("env", AbortSignal.timeout(5000)), { message: "pi_unsafe_agent_dir" });
  assert.equal(existsSync(trace), false);
  await prepare({}, "")("env", AbortSignal.timeout(5000));
  const result = JSON.parse(readFileSync(trace, "utf8"));
  assert.notEqual(result.home, root);
  assert.deepEqual(result, { home: result.home, dir: resolve(result.home, "pi-agent"), mode: 0o700, files: {} });
  assert.equal(existsSync(result.home), false);
});

test("Pi reviews reject unsafe agent directories without starting Pi or disclosing paths", async t => {
  const { root, source, trace, prepare } = piReviewFixture(t);
  const reject = async (path: string) => {
    await assert.rejects(prepare({}, path)("env", AbortSignal.timeout(5000)), { message: "pi_unsafe_agent_dir" });
    assert.equal(existsSync(trace), false);
  };
  writeFileSync(resolve(root, "file"), "{}");
  symlinkSync(source, resolve(root, "leaf"));
  symlinkSync(root, resolve(root, "parent"));
  for (const path of [resolve(root, "missing"), resolve(root, "file"), "source", "~other/dir", "   ",
    source + "/../source", "~/source/../source", resolve(root, "leaf"), resolve(root, "parent/source")])
    await reject(path);
  for (const suffix of ["\\..\\dir", "\n", "\u202e", "\u2028", "\u2029", "\ud800"]) {
    mkdirSync(source + suffix);
    await reject(source + suffix);
  }
  for (const mode of [0o722, 0o777]) {
    chmodSync(source, mode);
    await reject(source);
  }
  chmodSync(source, 0o700);
  const uid = fs.statSync(source).uid;
  t.mock.method(process as { getuid(): number }, "getuid", () => uid + 1);
  await reject(source);
});

test("a review models file alone isolates Pi and publishes only a fresh private models.json", async t => {
  const { root, source, piModelsFile, trace, prepare } = piReviewFixture(t);
  for (const name of ["auth.json", "settings.json", "mcp.json", "other.json"]) writeFileSync(resolve(source, name), "{}");
  const options = { piModelsFile }, run = prepare(options, resolve(root, "missing"));
  options.piModelsFile = resolve(source, "auth.json");
  const publish = t.mock.method(fs, "linkSync");
  const config = { providers: { example: { apiKey: "$EXAMPLE_API_KEY", headers: { Example: "static" },
    models: [{ id: "sample", name: "!display", headers: { Example: "a!b" } }], modelOverrides: { sample: { headers: {} } } } } };
  for (const content of [JSON.stringify(config, null, 2) + "\n", "{}".padEnd(1024 * 1024)]) {
    writeFileSync(piModelsFile, content, { mode: 0o600 });
    await run("env", AbortSignal.timeout(5000));
    const result = JSON.parse(readFileSync(trace, "utf8"));
    assert.notEqual(result.home, root);
    assert.equal(result.dir, resolve(result.home, "pi-agent"));
    assert.equal(result.mode, 0o700);
    assert.deepEqual(result.files, { "models.json": { mode: 0o600, content } });
    assert.ok(publish.mock.calls.some(call => call.arguments[1] === resolve(result.dir, "models.json")));
    assert.equal(existsSync(result.home), false);
    assert.equal(readFileSync(piModelsFile, "utf8"), content);
  }
});

test("disabling Pi review retries isolates settings with or without a models file", async t => {
  const { root, source, piModelsFile, trace, prepare } = piReviewFixture(t);
  for (const name of ["auth.json", "settings.json", "mcp.json"]) writeFileSync(resolve(source, name), "{}");
  writeFileSync(piModelsFile, "{}", { mode: 0o600 });
  for (const withModels of [false, true]) {
    const options = { piDisableRetries: true, piModelsFile: withModels ? piModelsFile : undefined };
    const run = prepare(options, resolve(root, "missing"));
    options.piDisableRetries = false;
    await run("env", AbortSignal.timeout(5000));
    const { home, dir, mode, files } = JSON.parse(readFileSync(trace, "utf8"));
    assert.notEqual(home, root);
    assert.equal(dir, resolve(home, "pi-agent"));
    assert.equal(mode, 0o700);
    assert.deepEqual(Object.keys(files).sort(), withModels ? ["models.json", "settings.json"] : ["settings.json"]);
    if (withModels) assert.deepEqual(files["models.json"], { mode: 0o600, content: "{}" });
    assert.equal(files["settings.json"].mode, 0o600);
    assert.deepEqual(JSON.parse(files["settings.json"].content), {
      retry: { enabled: false, maxRetries: 0, provider: { maxRetries: 0, maxRetryDelayMs: 0 } },
      cacheWarming: "off",
    });
    assert.equal(existsSync(home), false);
  }
});

test("isolated Pi reviews leave settings absent unless retries are explicitly disabled", async t => {
  const { trace, prepare } = piReviewFixture(t);
  for (const options of [{}, { piDisableRetries: false }]) {
    await prepare({ isolatedPiAgentDir: true, ...options })("env", AbortSignal.timeout(5000));
    assert.deepEqual(JSON.parse(readFileSync(trace, "utf8")).files, {});
  }
});

test("review rejects invalid Pi retry options before starting Pi", t => {
  const { trace, prepare } = piReviewFixture(t);
  const invalid = { message: "invalid_review_pi_retries" };
  for (const value of [null, 0, 1, "false", {}])
    assert.throws(() => prepare({ piDisableRetries: value as boolean }), invalid);
  assert.throws(() => prepare({ piDisableRetries: true, isolatedPiAgentDir: false }), invalid);
  assert.equal(existsSync(trace), false);
});

test("review rejects invalid models paths and disabled isolation at initialization", t => {
  const { root, piModelsFile, trace, prepare } = piReviewFixture(t);
  const invalid = { message: "invalid_review_pi_models_file" };
  for (const path of [false, null, 1, "", "models.json", root + "/../models.json", root + "/a\\..\\models.json",
    root + "/auth.json", root + "/.ssh/models.json", root + "/auth.json/", piModelsFile + "\ud800",
    piModelsFile + "\0", piModelsFile + "\u202e", piModelsFile + "\u2028", piModelsFile + "\u2029"])
    assert.throws(() => prepare({ piModelsFile: path as string }), invalid);
  assert.throws(() => prepare({ piModelsFile, isolatedPiAgentDir: false }), invalid);
  assert.equal(existsSync(trace), false);
});

test("review rejects missing, linked or non-private models files before starting Pi", async t => {
  const { root, source, piModelsFile, reject } = piReviewFixture(t);
  await reject(piModelsFile);
  await reject(source);
  writeFileSync(piModelsFile, "{}", { mode: 0o600 });
  symlinkSync(piModelsFile, resolve(root, "leaf"));
  symlinkSync(source, resolve(root, "parent"));
  await reject(resolve(root, "leaf"));
  await reject(resolve(root, "parent/models.json"));
  chmodSync(piModelsFile, 0o644);
  await reject(piModelsFile, "unsafe_pi_models_file");
  chmodSync(piModelsFile, 0o600);
  const uid = fs.statSync(piModelsFile).uid;
  const owner = t.mock.method(process as { getuid(): number }, "getuid", () => uid + 1);
  await reject(piModelsFile, "unsafe_pi_models_file");
  owner.mock.restore();
  linkSync(piModelsFile, resolve(root, "hard"));
  await reject(piModelsFile);
});

test("review rejects invalid models data and command credentials or headers before starting Pi", async t => {
  const { piModelsFile, reject } = piReviewFixture(t);
  for (const data of ["{}".padEnd(1024 * 1024 + 1), "{}\0", '{"private":invalid}',
    Buffer.concat([Buffer.from('{"name":"'), Buffer.from([0xff]), Buffer.from('"}')])]) {
    writeFileSync(piModelsFile, data, { mode: 0o600 });
    await reject(piModelsFile);
  }
  const headers = { First: "ok", Second: "!command" };
  for (const value of [null, [], "text", { providers: [] }, { providers: null },
    ...[null, { apiKey: "!command" }, { headers }, { models: [{}, { headers }] }, { modelOverrides: { sample: { headers } } },
      { headers: [] }, { models: {} }, { modelOverrides: [] }].map(example => ({ providers: { first: {}, example } }))]) {
    writeFileSync(piModelsFile, JSON.stringify(value));
    await reject(piModelsFile, "unsafe_pi_models_file");
  }
});

function failDirectorySync(t: TestContext) {
  const sync = fs.fsyncSync;
  t.mock.method(fs, "fsyncSync", (fd: number) => {
    if (fs.fstatSync(fd).isDirectory()) throw new Error("private diagnostic");
    sync(fd);
  });
}

test("review aborts before starting Pi if settings publication is uncertain", async t => {
  const { trace, prepare } = piReviewFixture(t);
  const publish = t.mock.method(fs, "linkSync");
  failDirectorySync(t);
  await assert.rejects(prepare({ piDisableRetries: true })("env", AbortSignal.timeout(5000)), { message: "directory_sync_failed" });
  assert.equal(existsSync(trace), false);
  assert.equal(publish.mock.callCount(), 1);
  const [call] = publish.mock.calls;
  assert.ok(call);
  const file = String(call.arguments[1]);
  assert.equal(file, resolve(dirname(file), "settings.json"));
  assert.equal(existsSync(dirname(dirname(file))), false);
});

test("review aborts on failed or uncertain models publication and clears the private copy", async t => {
  const { piModelsFile, reject } = piReviewFixture(t);
  writeFileSync(piModelsFile, "{}", { mode: 0o600 });
  const writes = t.mock.method(fs, "writeFileSync");
  const publish = t.mock.method(fs, "linkSync");
  publish.mock.mockImplementationOnce(() => { throw new Error("private diagnostic"); });
  await reject(piModelsFile);
  failDirectorySync(t);
  await reject(piModelsFile);
  assert.equal(publish.mock.callCount(), 2);
  for (const call of publish.mock.calls) assert.equal(existsSync(dirname(dirname(String(call.arguments[1])))), false);
  assert.equal(writes.mock.callCount(), 2);
  for (const call of writes.mock.calls) assert.deepEqual(call.arguments[1], Buffer.alloc(2));
});

for (const op of ["patch", "remove"]) test("AGY review preserves exact oldText through " + op + " preview", async t => {
  const f = reviewFixture(t), agy = fixture(t, "normal");
  const memory = "Prefers /plan for complex tasks.", file = resolve(f.brain, "MEMORY.md");
  writeFileSync(file, memory);
  f.archive([f.row("a", { text: "prior /swarm" })]);
  const sent = t.mock.method(AgyBackend.prototype, "prompt");
  const run = reviewPrompt({ agyBinary: agy.binary }, {});
  const change = op === "patch" ? { op, text: "Prefers short plans." } : { op };
  const review = new ReviewService({ ...f.options, extraRules: "rule /plan" }, async (prompt, signal, start) => {
    await run(prompt, signal, start);
    // Simulate a model copying oldText from the JSON actually sent to AGY.
    const reference = JSON.parse(String(sent.mock.calls[0]!.arguments[1]).slice(start));
    return JSON.stringify({ proposals: [{ ...f.candidate([reference.newEvents[0].anchor]),
      operation: { ...change, oldText: reference.memory } }] });
  });
  const result = await review.run();
  assert.equal(sent.mock.callCount(), 1);
  const wire = String(sent.mock.calls[0]!.arguments[1]);
  assert.match(wire, /rule \/plan/);
  const json = wire.split("\n").at(-1)!;
  assert.doesNotMatch(json, /\/(?:plan|swarm)/);
  assert.ok(json.includes("\\u002fplan") && json.includes("\\u002fswarm"));
  assert.equal(result.kind, "ok");
  assert.deepEqual(result.proposals?.[0]?.operation, { ...change, oldText: memory });
  assert.equal(readFileSync(file, "utf8"), memory);
});

test("AGY review allows slash expansion at the 128 KiB input limit without accepting larger raw prompts", async t => {
  const agy = fixture(t, "normal"), run = reviewPrompt({ agyBinary: agy.binary }, {});
  const sent = t.mock.method(AgyBackend.prototype, "prompt");
  // A short advertised command expands a full window beyond the old 256 KiB wire limit.
  const open = AgyBackend.prototype.newSession;
  t.mock.method(AgyBackend.prototype, "newSession", async function (this: AgyBackend, ...args: Parameters<typeof open>) {
    const session = await open.apply(this, args);
    this["receive"]({ jsonrpc: "2.0", method: "session/update", params: { sessionId: session.sessionId,
      update: { sessionUpdate: "available_commands_update", availableCommands: [{ name: "x" }] } } });
    return session;
  });
  const limit = 128 * 1024, rules = "Review\n", prefix = rules + '{"memory":"/plan ', suffix = '"}';
  const room = limit - Buffer.byteLength(prefix + suffix);
  const prompt = prefix + "/x ".repeat(Math.floor(room / 3)).padEnd(room, " ") + suffix;
  assert.equal(Buffer.byteLength(prompt), limit);
  await run(prompt, AbortSignal.timeout(5000), rules.length);
  const wire = String(sent.mock.calls[0]!.arguments[1]);
  assert.equal(Buffer.byteLength(wire), limit + 5 * (1 + Math.floor(room / 3)));
  assert.ok(wire.includes("\\u002fplan"));
  assert.deepEqual(JSON.parse(wire.slice(rules.length)), JSON.parse(prompt.slice(rules.length)));
  await assert.rejects(run(prompt + " ", AbortSignal.timeout(5000), rules.length), /review_input_too_large/);
  assert.equal(sent.mock.callCount(), 1);
});

test("Agy requires plan, uses a private sandbox and omits fallback credentials", async t => {
  const f = fixture(t, "normal");
  const r = JSON.parse(await reviewPrompt({ agyBinary: f.binary }, { GEMINI_API_KEY: "fixture" })("review", AbortSignal.timeout(5000)));
  assert.equal(r.flagsSafe, true); assert.deepEqual(r.invalidEnvironment, []);
  const bad = fixture(t, "no-plan");
  await assert.rejects(reviewPrompt({ agyBinary: bad.binary }, {})("review", AbortSignal.timeout(5000)), /plan_required/);
});
test("abort/timeout path kills detached process group including TERM-resistant child", async t => {
  const f = fixture(t, "hold"), controller = new AbortController();
  const promise = reviewPrompt({ agyBinary: f.binary }, {})("synthetic", controller.signal);
  const check = assert.rejects(promise);
  for (let i = 0; i < 100 && !existsSync(resolve(f.root, "child.pid")); i++) await sleep(20);
  assert.ok(existsSync(resolve(f.root, "child.pid"))); const pid = Number(readFileSync(resolve(f.root, "child.pid"), "utf8"));
  await sleep(100); controller.abort(); await check;
  const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  for (let i = 0; i < 100 && alive(); i++) await sleep(20);
  assert.equal(alive(), false);
});

for (const kind of ["pi", "claude"] as const) test(kind + " uses the normal client with ephemeral no-tool flags", async t => {
  const { root, binary } = fixture(t, kind);
  const env = { HOME: root, TELEGRAM_BOT_TOKEN: "hidden", GEMINI_FALLBACK_API_KEY: "hidden" };
  const start = (scenario: string) => {
    const script = pathToFileURL(resolve("tests/fixture-" + kind + ".mjs")).href;
    const setup = kind === "pi" ? 'process.env.PI_FIXTURE_MODE = "missing-extension"' :
      "process.argv.splice(2,0,..." + JSON.stringify([resolve(root, "trace"), scenario]) + ")";
    writeFileSync(binary, `#!${process.execPath}\n${setup}; await import(${JSON.stringify(script)});\n`, { mode: 0o700 });
    return reviewPrompt({ agentBackend: kind, piBinary: binary, claudeBinary: binary }, env);
  };
  const run = start("review"), r = JSON.parse(await run("env", AbortSignal.timeout(5000)));
  const args: string[] = r.args;
  if (kind === "pi") {
    for (const flag of ["--no-tools", "--no-extensions", "--no-session", "--no-mcp", "--no-skills"]) assert.ok(args.includes(flag));
    assert.equal(r.telegram, null); assert.equal(r.fallback, null);
    await assert.rejects(run("tool", AbortSignal.timeout(5000)));
  } else {
    assert.equal(r.mode, "plan"); assert.equal(existsSync(r.cwd), false);
    assert.ok(args.includes("--safe-mode") && args.includes("--no-session-persistence"));
    assert.equal(args[args.indexOf("--tools") + 1], "");
    await reviewPrompt({ agentBackend: "claude", claudeBinary: binary, claudeEffort: "high" }, env,
      { effort: "low" })("env", AbortSignal.timeout(5000));
    assert.match(readFileSync(resolve(root, "trace"), "utf8"), /"effortLevel":"low"/);
    await assert.rejects(start("review-tools")("tool", AbortSignal.timeout(5000)));
  }
});

function codexFixture(t: TestContext, scenario: string) {
  const root = temp(t), source = resolve(root, ".codex"), auth = resolve(source, "auth.json"), trace = resolve(root, "trace");
  const binary = resolve(root, "codex.mjs"), script = fileURLToPath(new URL("./fixture-codex.mjs", import.meta.url));
  mkdirSync(source, { mode: 0o700 });
  writeFileSync(auth, "{}", { mode: 0o600 }); writeFileSync(resolve(source, "config.toml"), "[mcp_servers.host_secret]");
  writeFileSync(binary, `#!${process.execPath}\nprocess.argv.splice(2,0,...${JSON.stringify([trace, scenario, source])});\nawait import(${JSON.stringify(script)});\n`, { mode: 0o700 });
  const env = { HOME: root, TELEGRAM_BOT_TOKEN: "fixture", NODE_OPTIONS: "--no-warnings", OPENAI_API_KEY: "fixture" };
  const controller = new AbortController();
  const run = () => reviewPrompt({ agentBackend: "codex", codexBinary: binary, codexModel: "large", codexEffort: "high" }, env)(
    "synthetic", AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]));
  // The child appends NDJSON; only a terminating newline publishes a record.
  const rows = () => existsSync(trace) ? readFileSync(trace, "utf8").split("\n").slice(0, -1).map(line => JSON.parse(line)) : [];
  const verify = () => {
    assert.equal(readFileSync(auth, "utf8"), "{}");
    for (const s of rows().filter(r => r.startup)) {
      assert.equal(s.privateHome, 0o700); assert.equal(s.privateAuth, 0o600); assert.ok(!s.same && s.isolated);
      assert.equal(dirname(s.home), dirname(s.cwd)); assert.ok(!existsSync(dirname(s.home)));
      assert.doesNotMatch(s.config, /host_secret|wanda-brain/);
      for (const key of ["hooks", "plugins", "apps", "shell_tool", "include_instructions"]) assert.ok(s.config.includes(key + " = false"));
    }
  };
  return { root, auth, binary, env, controller, run, rows, verify };
}

test("Codex uses the shared app server with private auth, disabled tools and read-only ephemeral thread", async t => {
  const f = codexFixture(t, "review"); assert.equal(await f.run(), '{"proposals":[]}');
  const thread = f.rows().find(r => r.method === "thread/start").params;
  assert.equal(thread.ephemeral, true); assert.equal(thread.sandbox, "read-only");
  assert.deepEqual(thread.environments, []); assert.deepEqual(thread.dynamicTools, []); f.verify();
});
test("Codex review effort overrides the session default", async t => {
  const f = codexFixture(t, "review");
  const run = reviewPrompt({ agentBackend: "codex", codexBinary: f.binary, codexModel: "large", codexEffort: "high" },
    f.env, { effort: "low" });
  await run("synthetic", AbortSignal.timeout(5000));
  assert.equal(f.rows().find(r => r.method === "turn/start").params.effort, "low");
  f.verify();
});
for (const scenario of ["tool", "error", "after-submit"]) test("Codex stops on " + scenario, async t => {
  const f = codexFixture(t, "review-" + scenario);
  await assert.rejects(f.run()); f.verify();
  assert.equal(f.rows().filter(r => r.method === "turn/start").length, 1);
});
test("Codex does not follow linked auth or loosen its permissions", async t => {
  const f = codexFixture(t, "review");
  chmodSync(f.auth, 0o644); await assert.rejects(f.run());
  renameSync(f.auth, f.auth + ".real"); chmodSync(f.auth + ".real", 0o600);
  symlinkSync(f.auth + ".real", f.auth); await assert.rejects(f.run());
  assert.equal(f.rows().length, 0);
});
