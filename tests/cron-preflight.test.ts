import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { runCronPreflight, validatePreflightCommand, type CronPreflightOptions, type CronPreflightResult } from "../src/bridge/cron-preflight.js";

const error = { outcome: "error", errorKind: "preflight" };
const sleep = (ms: number) => new Promise<void>(done => setTimeout(done, ms));
async function until(check: () => boolean, ms = 3000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) { if (Date.now() > deadline) assert.fail("condition timed out"); await sleep(10); }
}
function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(resolve(tmpdir(), "wanda-preflight-"))), cwd = resolve(root, "jobs");
  mkdirSync(cwd); mkdirSync(resolve(root, "state"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const options: CronPreflightOptions = {
    config: { command: "check.mjs", timeoutSeconds: 5, noAgent: true },
    jobId: "daily", cwd, allowedRoots: [root], stateFile: resolve(root, "state/state.json"),
    source: "scheduled", time: "2026-06-03T01:02:03Z",
  };
  const script = (body: string, name = "check.mjs", mode = 0o600) => {
    const path = resolve(cwd, name); mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, body, { mode }); chmodSync(path, mode); return path;
  };
  const run = (body: string, changes: Partial<CronPreflightOptions> = {}) => {
    script(body); return runCronPreflight({ ...options, ...changes });
  };
  return { root, cwd, options, script, run };
}

test("command paths resolve relative to cwd; lexical and canonical roots must both allow the file", t => {
  const h = fixture(t), file = h.script("console.log('ok')");
  const validate = (path: string, roots = h.options.allowedRoots) => validatePreflightCommand(path, h.cwd, roots, h.options.stateFile);
  assert.equal(validate("./check.mjs"), realpathSync(file));
  assert.equal(validate(file), realpathSync(file));
  assert.equal(validate("../jobs/check.mjs"), realpathSync(file));
  assert.throws(() => validate(file, [resolve(h.root, "job")]));
  assert.throws(() => validate("../outside.mjs"));
  assert.throws(() => validate(file, []));
  for (const command of ["", " ", "check.mjs\n", "check.mjs\0", "node", "check.mjs --arg"]) assert.throws(() => validate(command));
  const external = mkdtempSync(resolve(tmpdir(), "wanda-preflight-outside-"));
  t.after(() => rmSync(external, { recursive: true, force: true }));
  writeFileSync(resolve(external, "x.mjs"), "");
  symlinkSync(external, resolve(h.cwd, "escape"));
  assert.throws(() => validate("escape/x.mjs")); // Lexically allowed, canonically outside.
  symlinkSync(h.cwd, resolve(external, "alias"));
  assert.throws(() => validate(resolve(external, "alias/check.mjs"))); // Canonically allowed, lexically outside.
  symlinkSync(h.cwd, resolve(h.root, "safe-alias"));
  assert.equal(validate(resolve(h.root, "safe-alias/check.mjs")), realpathSync(file));
  // Canonical paths remain valid when the configured root itself is a directory alias.
  assert.equal(validate(realpathSync(file), [resolve(h.root, "safe-alias")]), realpathSync(file));
});

test("sensitive ancestors and protected state aliases are rejected under both path spellings", t => {
  const h = fixture(t);
  for (const name of [".ssh/x.mjs", ".env/x.mjs", ".npmrc/x.mjs", ".config/gcloud/x.mjs", "secret.key/x.mjs"]) {
    h.script("", name);
    assert.throws(() => validatePreflightCommand(name, h.cwd, [h.root], h.options.stateFile));
  }
  symlinkSync(resolve(h.cwd, ".ssh"), resolve(h.cwd, "innocent"));
  assert.throws(() => validatePreflightCommand("innocent/x.mjs", h.cwd, [h.root], h.options.stateFile));
  h.script("", "normal/x.mjs"); symlinkSync(resolve(h.cwd, "normal"), resolve(h.cwd, ".gnupg"));
  assert.throws(() => validatePreflightCommand(".gnupg/x.mjs", h.cwd, [h.root], h.options.stateFile));
  for (const name of ["state.json", "cron-state.json", "cron-deliveries.json", "cron-kv.json", "cron-outputs.json", "cron-broadcasts.json"]) {
    for (const suffix of ["", ".tmp.mjs", "-wal.mjs", ".lock/run.mjs"]) {
      const path = resolve(h.root, "state", name + suffix);
      mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, "private", { mode: 0o600 });
      assert.throws(() => validatePreflightCommand(path, h.cwd, [h.root], h.options.stateFile));
      assert.equal(readFileSync(path, "utf8"), "private");
    }
  }
});

test("symlink commands, hardlinks, directories, and non-executable non-JS files are refused", t => {
  const h = fixture(t), file = h.script("");
  symlinkSync(file, resolve(h.cwd, "link.mjs"));
  symlinkSync(resolve(h.cwd, "missing"), resolve(h.cwd, "broken.mjs"));
  mkdirSync(resolve(h.cwd, "directory.mjs"));
  h.script("", "check.sh"); h.script("", "check.cjs");
  for (const name of ["link.mjs", "broken.mjs", "directory.mjs", "check.sh", "check.cjs"]) {
    assert.throws(() => validatePreflightCommand(name, h.cwd, [h.root], h.options.stateFile));
  }
  linkSync(file, resolve(h.cwd, "hard.mjs"));
  for (const name of ["check.mjs", "hard.mjs"]) assert.throws(() => validatePreflightCommand(name, h.cwd, [h.root], h.options.stateFile));
});

test("a replaced cwd cannot redirect an approved absolute script outside its workspace or into state", async t => {
  for (const targetKind of ["outside", "state", "other-allowed"] as const) {
    const h = fixture(t), command = resolve(h.root, "approved.mjs"), marker = resolve(h.root, "executed");
    writeFileSync(command, `import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, process.cwd());`);
    const outside = realpathSync(mkdtempSync(resolve(tmpdir(), "wanda-preflight-cwd-outside-")));
    t.after(() => rmSync(outside, { recursive: true, force: true }));
    const other = resolve(h.root, "other"); mkdirSync(other);
    renameSync(h.cwd, h.cwd + "-original");
    symlinkSync(targetKind === "outside" ? outside : targetKind === "state" ? dirname(h.options.stateFile) : other, h.cwd);
    // The script itself remains valid; only the approved working directory has changed.
    assert.equal(validatePreflightCommand(command, h.cwd, h.options.allowedRoots, h.options.stateFile), command);
    assert.deepEqual(await runCronPreflight({ ...h.options, config: { ...h.options.config, command } }), error);
    assert.equal(existsSync(marker), false);
  }
});

test("non-executable .js/.mjs use Node; executable files spawn directly without a shell", async t => {
  const h = fixture(t);
  for (const name of ["check.js", "check.mjs"]) {
    h.script("console.log(process.argv.slice(2).join('|'))", name);
    const args = ["$(touch leaked)", "a; touch leaked", "two words", "--literal"];
    assert.deepEqual(await runCronPreflight({ ...h.options, config: { ...h.options.config, command: name, args } }),
      { outcome: "ok", text: args.join("|") });
    assert.equal(existsSync(resolve(h.cwd, "leaked")), false);
  }
  if (process.platform !== "win32") {
    for (const name of ["check.sh", "executable.mjs", "literal; command.sh"]) {
      h.script("#!/bin/sh\nprintf direct", name, 0o700);
      assert.deepEqual(await runCronPreflight({ ...h.options, config: { ...h.options.config, command: name } }), { outcome: "ok", text: "direct" });
    }
  }
});

test("environment is allowlisted, explicit cron JSON replaces inherited values, and credentials are absent", async t => {
  const h = fixture(t);
  const injected = { WANDA_CRON_JOB_ID: "wrong", WANDA_CRON_UPSTREAM: "wrong", SECRET_TOKEN: "secret-marker", TELEGRAM_BOT_TOKEN: "secret-marker", NODE_OPTIONS: "--require=/not/a/module", npm_config_token: "secret-marker", NODE_V8_COVERAGE: resolve(h.root, "coverage-leak") };
  const previous = Object.fromEntries(Object.keys(injected).map(key => [key, process.env[key]]));
  Object.assign(process.env, injected);
  t.after(() => { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  const kv = { count: 4, active: true }, upstreamContexts = [{ id: "upstream", text: "上下文", truncated: true }];
  const result = await h.run("console.log(JSON.stringify(process.env))", { kv, upstreamContexts, source: "manual" });
  assert.equal(result.outcome, "ok"); if (result.outcome !== "ok") return;
  const env = JSON.parse(result.text);
  const expected: Record<string, string> = {};
  for (const key of ["PATH", "HOME", "USER", "LANG", "LC_ALL", "TZ", "TMPDIR"]) if (process.env[key] !== undefined) expected[key] = process.env[key]!;
  Object.assign(expected, { WANDA_CRON_JOB_ID: "daily", WANDA_CRON_SOURCE: "manual", WANDA_CRON_TIME: h.options.time,
    WANDA_CRON_KV: JSON.stringify(kv), WANDA_CRON_UPSTREAM: JSON.stringify(upstreamContexts) });
  // CoreFoundation adds this on macOS during Node startup, even when spawn receives a clean env.
  if (process.platform === "darwin") delete env.__CF_USER_TEXT_ENCODING;
  assert.deepEqual(env, expected);
  assert.equal(existsSync(resolve(h.root, "coverage-leak")), false);
  const without = await h.run("console.log(JSON.stringify(process.env))", { upstreamContexts: [] });
  assert.equal(without.outcome, "ok"); if (without.outcome !== "ok") return;
  const minimal = JSON.parse(without.text);
  assert.equal(minimal.WANDA_CRON_UPSTREAM, undefined); assert.equal(minimal.WANDA_CRON_KV, "{}");
});

test("upstream UTF-8 JSON has a 24 KiB limit, truncates five 16 KiB texts, and preserves metadata", async t => {
  const h = fixture(t), prefix = Buffer.byteLength(JSON.stringify([{ id: "up", text: "" }]));
  const text = "a".repeat(24 * 1024 - prefix);
  assert.deepEqual(await h.run("console.log(Buffer.byteLength(process.env.WANDA_CRON_UPSTREAM))", { upstreamContexts: [{ id: "up", text }] }), { outcome: "ok", text: "24576" });
  for (const upstreamContexts of [
    [{ id: "up", text: text + "中" }],
    Array.from({ length: 5 }, (_, i) => ({ id: `up-${i}`, finishedAt: h.options.time, text: "😀".repeat(4096) })),
    [{ id: "short", text: "short", truncated: true }, { id: "metadata", finishedAt: h.options.time },
      { id: "escaped", text: '\\"\n'.repeat(16384) }],
  ]) {
    const original = structuredClone(upstreamContexts);
    const result = await h.run("console.log(process.env.WANDA_CRON_UPSTREAM)", { upstreamContexts });
    assert.equal(result.outcome, "ok"); if (result.outcome !== "ok") continue;
    assert.ok(Buffer.byteLength(result.text) <= 24 * 1024);
    const parsed = JSON.parse(result.text) as NonNullable<CronPreflightOptions["upstreamContexts"]>;
    assert.equal(parsed.length, original.length);
    for (let i = 0; i < original.length; i++) {
      const before = original[i]!, after = parsed[i]!;
      assert.equal(after.id, before.id);
      assert.equal(after.finishedAt, "finishedAt" in before ? before.finishedAt : undefined);
      if (before.text === undefined) { assert.equal(after.text, undefined); continue; }
      assert.ok(before.text.startsWith(after.text!));
      assert.ok(after.text!.isWellFormed()); assert.ok(after.text!.length > 0);
      if (after.text !== before.text) assert.equal(after.truncated, true);
    }
    assert.deepEqual(upstreamContexts, original); // Do not mutate the scheduler's cached contexts.
  }
});

for (const noAgent of [true, false]) {
  test(`plain output, silent sentinels and exit codes (noAgent=${noAgent})`, async t => {
    const h = fixture(t), config = { ...h.options.config, noAgent };
    for (const text of ["", " \n\t", "\n [[NO_NOTIFY]] \t"]) {
      assert.deepEqual(await h.run(`console.log(${JSON.stringify(text)})`, { config }), { outcome: "silent" });
    }
    for (const text of [" hello \n", "[[NO_NOTIFY]] extra", "{broken", "[1,2]", '{"extra":true}', '{"skip":"true"}', '{"notify":3}', '{"context":null}', '{"skip":true,"kvPatch":{"unexpected":1}}', '{"__proto__":{}}']) {
      assert.deepEqual(await h.run(`console.log(${JSON.stringify(text)})`, { config }), noAgent
        ? { outcome: "ok", text: text.trim() } : { outcome: "continue", context: text.trim() });
    }
    assert.deepEqual(await h.run("console.log('ignored'); process.exitCode = 2", { config }), { outcome: "silent" });
    assert.deepEqual(await h.run("console.log('ignored'); process.exitCode = 7", { config }), { ...error, errorCode: 7 });
  });
  test(`strict protocol JSON carries valid patches without leaking notify into context (noAgent=${noAgent})`, async t => {
    const h = fixture(t), config = { ...h.options.config, noAgent }, kvPatch = { set: { counter: 1 }, del: ["old"] };
    const cases: Array<[object, CronPreflightResult]> = [
      [{ skip: true, notify: "ignored", context: "ignored", kvPatch }, { outcome: "silent", kvPatch }],
      [{ notify: " news ", context: " context ", kvPatch }, noAgent ? { outcome: "ok", text: "news", kvPatch } : { outcome: "continue", context: " context ", kvPatch }],
      [{ notify: "  ", context: " fallback ", kvPatch }, noAgent ? { outcome: "ok", text: "fallback", kvPatch } : { outcome: "continue", context: " fallback ", kvPatch }],
      [{ notify: "news", kvPatch }, noAgent ? { outcome: "ok", text: "news", kvPatch } : { outcome: "continue", context: "", kvPatch }],
      [{ kvPatch }, noAgent ? { outcome: "silent", kvPatch } : { outcome: "continue", context: "", kvPatch }],
      [{}, noAgent ? { outcome: "silent" } : { outcome: "continue", context: "" }],
      [{ skip: false, context: "" }, noAgent ? { outcome: "silent" } : { outcome: "continue", context: "" }],
    ];
    for (const [output, expected] of cases) assert.deepEqual(await h.run(`console.log(${JSON.stringify(JSON.stringify(output))})`, { config }), expected);
  });
}

test("stdout limit is byte-based, inclusive at 64 KiB, and never returns partial output or patches", async t => {
  const h = fixture(t);
  const exact = await h.run("process.stdout.write('x'.repeat(64 * 1024))");
  assert.equal(exact.outcome, "ok"); if (exact.outcome === "ok") assert.equal(Buffer.byteLength(exact.text), 64 * 1024);
  for (const body of ["process.stdout.write('x'.repeat(64 * 1024 + 1))", "process.stdout.write('中'.repeat(24000))", "process.stdout.write('x'.repeat(1024 * 1024)); setInterval(() => {}, 1000)"]) {
    assert.deepEqual(await h.run(body), error);
  }
  assert.deepEqual(await h.run("process.stderr.write('private'.repeat(100000)); console.log('ok')"), { outcome: "ok", text: "ok" });
});

test("validation/spawn/signalled exits return only closed errors, never raw errors, paths or output in logs", async t => {
  const h = fixture(t), logs: unknown[][] = [];
  for (const key of ["log", "warn", "error"] as const) t.mock.method(console, key, (...values: unknown[]) => { logs.push(values); });
  assert.deepEqual(await runCronPreflight(h.options), error);
  for (const timeoutSeconds of [0, -1, 121, 1.5, NaN]) assert.deepEqual(await h.run("", { config: { ...h.options.config, timeoutSeconds } }), error);
  for (const args of [["\0"], Array(33).fill("x"), ["x".repeat(1025)]]) {
    assert.deepEqual(await h.run("", { config: { ...h.options.config, args } }), error);
  }
  assert.deepEqual(await h.run("", { config: { ...h.options.config, command: "x".repeat(1025) } }), error);
  assert.deepEqual(await h.run("console.log(process.argv.slice(2).length)", { config: { ...h.options.config, args: Array(32).fill("x".repeat(1024)) } }), { outcome: "ok", text: "32" });
  // Missing cwd is rejected before invocation; the invalid interpreter below exercises spawn failure.
  h.script("console.log('private output')");
  assert.deepEqual(await runCronPreflight({ ...h.options, cwd: resolve(h.root, "missing"), config: { ...h.options.config, command: resolve(h.cwd, "check.mjs") } }), error);
  if (process.platform !== "win32") {
    h.script("#!/definitely/not/an/interpreter\n", "bad.sh", 0o700);
    assert.deepEqual(await runCronPreflight({ ...h.options, config: { ...h.options.config, command: "bad.sh" } }), error);
    assert.deepEqual(await h.run("process.kill(process.pid, 'SIGKILL')"), error);
  }
  assert.deepEqual(await h.run("console.error('private stderr'); console.log('private stdout'); process.exitCode=3"), { ...error, errorCode: 3 });
  assert.deepEqual(logs, []);
});

test("default timeout is 30 seconds and a pre-aborted signal does not spawn", async t => {
  const h = fixture(t), timers = t.mock.method(globalThis, "setTimeout");
  assert.deepEqual(await h.run("console.log('ok')", { config: { ...h.options.config, timeoutSeconds: undefined as unknown as number } }), { outcome: "ok", text: "ok" });
  assert.ok(timers.mock.calls.some(call => call.arguments[1] === 30000));
  const controller = new AbortController(); controller.abort();
  assert.deepEqual(await h.run("import fs from 'node:fs'; fs.writeFileSync('spawned', 'bad')", { signal: controller.signal }), { outcome: "cancelled" });
  assert.equal(existsSync(resolve(h.cwd, "spawned")), false);
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    // Linux containers may leave adopted zombies until init reaps them; zombies are not live survivors.
    return !execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim().startsWith("Z");
  } catch { return false; }
}
for (const mode of ["timeout", "abort", "early-exit-pipe", "early-exit-no-pipe", "early-exit-abort"] as const) {
  test(`POSIX group TERM → KILL reaps resistant descendants: ${mode}`, { skip: process.platform === "win32", timeout: 8000 }, async t => {
    const h = fixture(t), controller = new AbortController(), ready = resolve(h.cwd, "ready.json");
    const earlyExit = mode.startsWith("early-exit");
    const grandchild = `
      const fs = require('node:fs');
      process.on('SIGTERM', () => {});
      // Publish readiness atomically: existence must imply a complete PID record.
      fs.writeFileSync('ready.tmp', JSON.stringify({ leader: process.ppid, descendant: process.pid }));
      fs.renameSync('ready.tmp', 'ready.json');
      setInterval(() => {}, 1000);
    `;
    const body = `
      import { spawn } from 'node:child_process';
      import { existsSync } from 'node:fs';
      process.on('SIGTERM', () => {});
      const descendant = spawn(process.execPath, ['-e', ${JSON.stringify(grandchild)}], {
        stdio: ['ignore', ${JSON.stringify(mode === "early-exit-no-pipe" ? "ignore" : "inherit")}, 'ignore']
      });
      descendant.unref();
      setInterval(() => { if (${earlyExit} && existsSync('ready.json')) process.exit(0); }, 10);
    `;
    let pids: { leader: number; descendant: number } | undefined;
    t.after(() => { if (pids) { try { process.kill(-pids.leader, "SIGKILL"); } catch { /* Already reaped. */ } } });
    const started = Date.now();
    const result = h.run(body, { signal: controller.signal, config: { ...h.options.config, timeoutSeconds: 1 } });
    await until(() => existsSync(ready));
    pids = JSON.parse(readFileSync(ready, "utf8"));
    assert.ok(alive(pids!.descendant));
    if (mode === "abort") controller.abort();
    if (mode === "early-exit-abort") { await until(() => !alive(pids!.leader)); controller.abort(); }
    const expected = mode === "timeout" ? { outcome: "timeout", errorKind: "timeout", errorCode: undefined }
      : mode === "abort" || mode === "early-exit-abort" ? { outcome: "cancelled" } : { outcome: "silent" };
    assert.deepEqual(await result, expected);
    assert.ok(Date.now() - started < 4000);
    await until(() => !alive(pids!.leader) && !alive(pids!.descendant));
  });
}
