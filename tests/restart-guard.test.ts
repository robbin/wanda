import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { EventEmitter } from "node:events";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { temp } from "./helpers.js";
import { RestartGuard, restartGuardPath, RESTART_WINDOW_MS } from "../src/ops/restart-guard.js";
import { runGuardedRuntime as guardedRuntime } from "../src/index.js";
const runGuardedRuntime = (...[run, guard, options]: Parameters<typeof guardedRuntime>) =>
  guardedRuntime(run, guard, { setExitCode: () => {}, ...options });
import { protectedStatePaths, isProtectedStatePath } from "../src/bridge/file-safety.js";

function fixture(t: Parameters<typeof temp>[0]) {
  const root = temp(t), state = resolve(root, "state/state.json"), events: string[] = [];
  let now = Date.parse("2026-01-01T00:00:00.000Z");
  const make = () => new RestartGuard(state, { now: () => now, log: e => events.push(e), fingerprint: () => ({ pid: 42, startTime: "123" }) });
  return { state, file: restartGuardPath(state), events, make, advance: (ms: number) => { now += ms; } };
}
test("third failure trips across independent processes; blocked startup never invokes runtime", async t => {
  const h = fixture(t);
  for (const code of [1, 1, 0]) {
    const guard = h.make();
    assert.equal(guard.begin(), true); assert.equal(guard.failure(), code); h.advance(1000);
  }
  const state = h.make().inspect()!;
  assert.equal(state.failures.length, 3); assert.ok(state.trippedAt);
  assert.deepEqual(state.lastStart, { pid: 42, startTime: "123", startedAt: "2026-01-01T00:00:02.000Z" });
  assert.equal(fs.statSync(h.file).mode & 0o777, 0o600);
  assert.equal(await runGuardedRuntime(async () => { assert.fail("must not initialize ACP/Telegram"); }, h.make()), 0);
  assert.deepEqual(h.events, ["restart_circuit_open", "restart_circuit_open"]);
  assert.equal(h.make().reset(), true); assert.equal(h.make().begin(), true);
  assert.deepEqual(h.make().inspect()?.failures, []); assert.equal(h.make().inspect()?.trippedAt, undefined);
});
test("old failures slide out; stable timer starts only after started and cancels on shutdown", async t => {
  const h = fixture(t); h.make().failure(); h.advance(RESTART_WINDOW_MS + 1);
  assert.equal(h.make().failure(), 1); assert.equal(h.make().inspect()?.failures.length, 1);
  let scheduled: (() => void) | undefined, cancelled = false;
  assert.equal(await runGuardedRuntime(async hooks => {
    assert.equal(scheduled, undefined); hooks.started();
    const fire = scheduled as (() => void) | undefined; assert.ok(fire); fire();
    assert.deepEqual(h.make().inspect()?.failures, []);
  }, h.make(), { schedule: (callback, ms) => { assert.equal(ms, RESTART_WINDOW_MS); scheduled = callback; return () => { cancelled = true; }; } }), 0);
  assert.equal(cancelled, true);
});
test("guarded startup errors are accounted once; normal signal is not an abnormal failure", async t => {
  const h = fixture(t);
  assert.equal(await runGuardedRuntime(async () => { throw new Error("never logged"); }, h.make()), 1);
  assert.equal(h.make().inspect()?.failures.length, 1);
  const events = new EventEmitter() as EventEmitter & Pick<NodeJS.Process, "on" | "off">;
  assert.equal(await runGuardedRuntime(async () => { events.emit("SIGTERM"); throw new Error(); }, h.make(), { events }), 0);
  assert.equal(h.make().inspect()?.failures.length, 1);
  for (const name of ["SIGTERM", "SIGINT", "uncaughtException", "unhandledRejection"]) assert.equal(events.listenerCount(name), 0);
});
test("uncaught runtime failures clean up and exit once with guarded code", async t => {
  const h = fixture(t); h.make().failure(); h.make().failure();
  const events = new EventEmitter() as EventEmitter & Pick<NodeJS.Process, "on" | "off">;
  let cleaned = 0, exitCode: number | undefined;
  let resolveExit!: () => void; const exited = new Promise<void>(resolve => { resolveExit = resolve; });
  const result = await runGuardedRuntime(async hooks => {
    hooks.shutdown(async () => { cleaned++; });
    events.emit("unhandledRejection", new Error("private"));
    events.emit("uncaughtException", new Error("private"));
    await exited;
  }, h.make(), { events, schedule: () => () => {}, exit: code => { exitCode = code; resolveExit(); } });
  assert.equal(result, 0); assert.equal(exitCode, 0); assert.equal(cleaned, 1);
  assert.equal(h.make().inspect()?.failures.length, 3);
});
for (const kind of ["json", "schema", "version", "unreadable", "symlink", "hardlink", "directory"] as const) {
  test(`invalid ${kind} degrades open but is never overwritten, even by reset`, t => {
    const h = fixture(t); fs.mkdirSync(dirname(h.file), { recursive: true });
    const target = resolve(dirname(h.file), "original"); fs.writeFileSync(target, "private");
    if (kind === "directory") fs.mkdirSync(h.file);
    else if (kind === "symlink") fs.symlinkSync(target, h.file);
    else if (kind === "hardlink") fs.linkSync(target, h.file);
    else fs.writeFileSync(h.file, kind === "schema" ? '{"version":1,"failures":["invalid"]}' : kind === "version" ? '{"version":2,"failures":[]}' : "broken");
    if (kind === "unreadable") fs.chmodSync(h.file, 0);
    const before = fs.lstatSync(h.file), guard = h.make();
    assert.equal(guard.begin(), true); assert.equal(guard.failure(), 1); assert.equal(guard.reset(), false);
    assert.equal(fs.lstatSync(h.file).ino, before.ino); assert.equal(fs.readFileSync(target, "utf8"), "private");
    assert.deepEqual(h.events, ["restart_guard_state_invalid"]);
  });
}
test("restart guard is protected, including temporary aliases and descendants", t => {
  const h = fixture(t), paths = protectedStatePaths(h.state);
  for (const file of [h.file, h.file + ".tmp-x", h.file + "-alias", resolve(h.file, "child")]) assert.ok(isProtectedStatePath(file, paths));
});
test("reset on absent state is read-only, atomic write uses nofollow/exclusive/0600/fsync", t => {
  const h = fixture(t); assert.equal(h.make().reset(), true); assert.equal(fs.existsSync(dirname(h.file)), false);
  const calls: string[] = [];
  const io = { ...fs,
    openSync: ((path: fs.PathLike, flags: number, mode?: fs.Mode) => {
      assert.ok(flags & fs.constants.O_NOFOLLOW);
      if (String(path).startsWith(h.file + ".tmp-")) { assert.ok(flags & fs.constants.O_EXCL); assert.equal(mode, 0o600); calls.push("temp"); }
      return fs.openSync(path, flags, mode);
    }) as typeof fs.openSync,
    fsyncSync: (fd: number) => { calls.push("sync"); fs.fsyncSync(fd); },
    renameSync: (a: fs.PathLike, b: fs.PathLike) => { calls.push("rename"); fs.renameSync(a, b); },
  };
  assert.equal(new RestartGuard(h.state, { fs: io, fingerprint: () => ({ pid: 42 }), log: () => {} }).begin(), true);
  assert.deepEqual(calls, ["temp", "sync", "rename", "sync"]);
});
test("raced corruption during atomic save is retained", t => {
  const h = fixture(t); h.make().begin();
  let raced = false;
  const guard = new RestartGuard(h.state, { log: e => h.events.push(e), fs: { ...fs, fsyncSync: fd => {
    fs.fsyncSync(fd); if (!raced) { raced = true; fs.writeFileSync(h.file, "raced-invalid"); }
  } } });
  assert.equal(guard.failure(), 1); assert.equal(fs.readFileSync(h.file, "utf8"), "raced-invalid");
  assert.deepEqual(h.events, ["restart_guard_state_invalid"]);
  assert.deepEqual(fs.readdirSync(dirname(h.file)), ["restart-guard.json"]);
});
test("failure is persisted and stable timer cancelled BEFORE cleanup crosses the deadline", async t => {
  const h = fixture(t); h.make().failure(); h.make().failure();
  let stableCancelled = false, cleanupRan = false, immediateCode: number | undefined;
  const code = await runGuardedRuntime(async hooks => {
    hooks.started();
    hooks.shutdown(async () => {
      cleanupRan = true;
      assert.equal(stableCancelled, true);
      assert.ok(h.make().inspect()?.trippedAt);
      assert.equal(h.make().inspect()?.failures.length, 3);
      assert.equal(immediateCode, 0);
      h.advance(RESTART_WINDOW_MS + 1);
    });
    throw new Error("startup or polling failed");
  }, h.make(), {
    setExitCode: code => { immediateCode = code; },
    schedule: (_callback, ms, keepAlive) => {
      if (ms === RESTART_WINDOW_MS) { assert.ok(!keepAlive); return () => { stableCancelled = true; }; }
      assert.equal(ms, 10_000); assert.equal(keepAlive, true); return () => {};
    },
  });
  assert.equal(code, 0); assert.equal(cleanupRan, true); assert.ok(h.make().inspect()?.trippedAt);
});
test("fatal cleanup watchdog stays referenced and exits 1 even with no other live handles", () => {
  const entry = new URL("../src/index.ts", import.meta.url).href;
  const script = `
    import { runGuardedRuntime } from ${JSON.stringify(entry)};
    const nativeTimeout = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms, ...args) => nativeTimeout(() => {
      if (ms === 10000) console.log("watchdog-fired"); fn(...args);
    }, ms === 10000 ? 30 : ms);
    await runGuardedRuntime(async hooks => {
      hooks.shutdown(() => new Promise(() => {}));
      process.emit("unhandledRejection", new Error("private-error"));
      await new Promise(() => {});
    }, { begin: () => true, failure: () => 1, reset: () => true });
  `;
  const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
    encoding: "utf8", timeout: 10_000, env: { PATH: process.env.PATH },
  });
  assert.equal(result.status, 1, result.stderr); assert.match(result.stdout, /watchdog-fired/);
  assert.doesNotMatch(result.stdout + result.stderr, /private-error/);
});
test("unexpected fields and invalid calendar timestamps are corrupt, never propagated into writes", t => {
  const h = fixture(t); fs.mkdirSync(dirname(h.file), { recursive: true });
  for (const value of [{ version: 1, failures: [], token: "private" }, { version: 1, failures: ["2026-02-31T00:00:00.000Z"] },
    { version: 1, failures: [], lastStart: { pid: 42, startedAt: "2026-01-01T00:00:00.000Z", error: "private" } }]) {
    const before = JSON.stringify(value); fs.writeFileSync(h.file, before);
    assert.equal(h.make().reset(), false); assert.equal(fs.readFileSync(h.file, "utf8"), before);
  }
});
