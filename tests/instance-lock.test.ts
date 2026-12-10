import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { dirname, resolve } from "node:path";
import { acquireInstanceLock, inspectInstanceLock, instanceLockPath, InstanceLockError } from "../src/ops/instance-lock.js";
import { getOwnProcessFingerprint } from "../src/ops/process-fingerprint.js";
import { runGuardedRuntime } from "../src/index.js";
import { RestartGuard, restartGuardPath } from "../src/ops/restart-guard.js";
import { temp, until } from "./helpers.js";

function stale(state: string, extra = {}) {
  fs.mkdirSync(dirname(state), { recursive: true });
  const record = { version: 1, pid: 123456789, token: randomUUID(), acquiredAt: "2026-01-01T00:00:00.000Z", ...extra };
  fs.writeFileSync(instanceLockPath(state), JSON.stringify(record)); return record;
}
const dead = () => { throw Object.assign(new Error(), { code: "ESRCH" }); };
test("exclusive private profile lock; independent profiles; release is idempotent", t => {
  const root = temp(t), a = resolve(root, "a/state.json"), b = resolve(root, "b/state.json");
  assert.equal(inspectInstanceLock(a), "missing"); assert.equal(fs.existsSync(dirname(a)), false);
  const one = acquireInstanceLock(a), two = acquireInstanceLock(b);
  t.after(() => { one.release(); two.release(); });
  assert.equal(fs.statSync(one.path).mode & 0o777, 0o600);
  const metadata = JSON.parse(fs.readFileSync(one.path, "utf8"));
  assert.equal(metadata.pid, process.pid); assert.equal(metadata.startTime, getOwnProcessFingerprint()?.startTime);
  assert.equal(metadata.version, 1); assert.ok(metadata.token); assert.ok(Date.parse(metadata.acquiredAt));
  assert.equal(inspectInstanceLock(a), "occupied");
  assert.throws(() => acquireInstanceLock(a), (e: unknown) => e instanceof InstanceLockError && e.reason === "occupied");
  one.release(); one.release(); assert.equal(inspectInstanceLock(a), "missing"); two.verify();
});
test("dead PID and positively mismatched startTime recover; absent fingerprint and EPERM fail closed", t => {
  const state = resolve(temp(t), "state/state.json");
  for (const deps of [{ probe: dead }, { probe: () => {}, capture: () => ({ pid: 42, startTime: "new" }) }]) {
    stale(state, { pid: 42, startTime: "old" });
    assert.equal(inspectInstanceLock(state, deps), "stale");
    const lock = acquireInstanceLock(state, deps); assert.equal(lock.recovered, true); lock.release();
    assert.deepEqual(fs.readdirSync(dirname(state)), []);
  }
  for (const deps of [
    { probe: () => {}, capture: () => undefined },
    { probe: () => { throw Object.assign(new Error(), { code: "EPERM" }); }, capture: () => ({ pid: 42, startTime: "new" }) },
  ]) {
    const record = stale(state, { pid: 42, startTime: "old" });
    assert.equal(inspectInstanceLock(state, deps), "occupied");
    assert.throws(() => acquireInstanceLock(state, deps));
    assert.deepEqual(JSON.parse(fs.readFileSync(instanceLockPath(state), "utf8")), record);
  }
});
test("damaged, symlink, hardlink and oversized locks are never repaired or overwritten", t => {
  const root = temp(t), state = resolve(root, "state.json"), path = instanceLockPath(state), target = resolve(root, "target");
  for (const content of ["{", "{}", "x".repeat(4097)]) {
    fs.writeFileSync(path, content); assert.equal(inspectInstanceLock(state), "unknown");
    assert.throws(() => acquireInstanceLock(state)); assert.equal(fs.readFileSync(path, "utf8"), content);
  }
  fs.unlinkSync(path); fs.writeFileSync(target, "untouched");
  for (const link of [fs.symlinkSync, fs.linkSync]) {
    link(target, path); assert.equal(inspectInstanceLock(state), "unknown"); assert.throws(() => acquireInstanceLock(state));
    assert.equal(fs.readFileSync(target, "utf8"), "untouched"); fs.unlinkSync(path);
  }
});
test("state directory symlink/replacement is refused and release never deletes a successor", t => {
  const root = temp(t), state = resolve(root, "state/state.json"), other = resolve(root, "other"); fs.mkdirSync(other);
  fs.symlinkSync(other, dirname(state)); assert.equal(inspectInstanceLock(state), "unknown"); assert.throws(() => acquireInstanceLock(state));
  assert.deepEqual(fs.readdirSync(other), []); fs.unlinkSync(dirname(state));
  const lock = acquireInstanceLock(state);
  fs.renameSync(dirname(state), other + "-saved"); fs.mkdirSync(dirname(state));
  const successor = acquireInstanceLock(state); lock.release(); successor.verify(); successor.release();
  const original = acquireInstanceLock(state); fs.unlinkSync(original.path);
  const next = acquireInstanceLock(state); original.release(); next.verify(); next.release();
});
test("directory swap during exclusive open fails before metadata write", t => {
  const root = temp(t), state = resolve(root, "state/state.json"); fs.mkdirSync(dirname(state));
  let swapped = false;
  const io = { ...fs, openSync: ((path: fs.PathLike, flags: number, mode?: fs.Mode) => {
    if (!swapped && String(path) === instanceLockPath(state)) {
      swapped = true; fs.renameSync(dirname(state), dirname(state) + "-saved"); fs.mkdirSync(dirname(state));
    }
    return fs.openSync(path, flags, mode);
  }) as typeof fs.openSync };
  assert.throws(() => acquireInstanceLock(state, { fs: io }));
  assert.equal(fs.readFileSync(instanceLockPath(state), "utf8"), "");
});
test("delayed stale contender cannot reclaim a newly installed live generation", t => {
  const state = resolve(temp(t), "state/state.json"); stale(state);
  let winner: ReturnType<typeof acquireInstanceLock> | undefined;
  const io = { ...fs, mkdirSync: ((path: fs.PathLike, options?: fs.MakeDirectoryOptions) => {
    if (String(path).includes(".reclaim.") && !winner) winner = acquireInstanceLock(state, { probe: dead });
    return fs.mkdirSync(path, options);
  }) as typeof fs.mkdirSync };
  assert.throws(() => acquireInstanceLock(state, { fs: io, probe: dead }));
  assert.ok(winner); winner.verify(); winner.release();
  assert.deepEqual(fs.readdirSync(dirname(state)), []);
});
test("runtime rejects a second start before guard.begin or any state writes and releases after errors", async t => {
  const state = resolve(temp(t), "state/state.json"), guard = new RestartGuard(state);
  let finish!: () => void;
  const running = runGuardedRuntime(async () => { await new Promise<void>(r => { finish = r; }); }, guard,
    { events: new EventEmitter() as unknown as Pick<NodeJS.Process, "on" | "off">, setExitCode: () => {} });
  const before = fs.readFileSync(restartGuardPath(state));
  assert.equal(await runGuardedRuntime(async () => assert.fail("duplicate runtime started"), new RestartGuard(state)), 1);
  assert.deepEqual(fs.readFileSync(restartGuardPath(state)), before);
  finish(); assert.equal(await running, 0); assert.equal(inspectInstanceLock(state), "missing");
  assert.equal(await runGuardedRuntime(async () => { throw new Error(); }, new RestartGuard(state), { setExitCode: () => {} }), 1);
  assert.equal(inspectInstanceLock(state), "missing");
});

const entry = new URL("../src/ops/instance-lock.ts", import.meta.url).href;
function child(state: string, mode: "hold" | "race" = "hold") {
  return spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import { acquireInstanceLock } from ${JSON.stringify(entry)};
    process.send('ready');
    process.once('message', () => {
      try {
        const lock = acquireInstanceLock(${JSON.stringify(state)});
        process.send('acquired');
        ${mode === "hold" ? "setInterval(() => {}, 1000);" : "process.once('message', () => { lock.release(); process.exit(0); });"}
      } catch { process.send('blocked'); process.exit(1); }
    });
  `], { stdio: ["ignore", "pipe", "pipe", "ipc"], env: { PATH: process.env.PATH } });
}
test("real crashed process is recovered automatically; concurrent stale reclaimers have one winner", async t => {
  const state = resolve(temp(t), "state/state.json"), crashed = child(state);
  t.after(() => { if (crashed.exitCode === null) crashed.kill("SIGKILL"); });
  await once(crashed, "message"); const acquired = once(crashed, "message"); crashed.send("go");
  assert.equal((await acquired)[0], "acquired");
  const died = once(crashed, "exit"); crashed.kill("SIGKILL"); await died;
  assert.equal(inspectInstanceLock(state), "stale");
  const children = Array.from({ length: 4 }, () => child(state, "race"));
  t.after(() => { for (const c of children) if (c.exitCode === null) c.kill("SIGKILL"); });
  await Promise.all(children.map(c => once(c, "message")));
  const results = children.map(c => once(c, "message"));
  for (const c of children) c.send("go");
  const messages = (await Promise.all(results)).map(([message]) => message);
  assert.equal(messages.filter(message => message === "acquired").length, 1);
  assert.equal(messages.filter(message => message === "blocked").length, 3);
  children[messages.indexOf("acquired")]!.send("release");
  await until(() => children.every(c => c.exitCode !== null));
  assert.equal(inspectInstanceLock(state), "missing"); assert.deepEqual(fs.readdirSync(dirname(state)), []);
});

test("canonical ancestor aliases and different filenames in one state directory share one lock", t => {
  const root = temp(t), real = resolve(root, "real"), alias = resolve(root, "alias");
  fs.mkdirSync(real); fs.symlinkSync(real, alias);
  const state = resolve(real, "new/state.json"), throughAlias = resolve(alias, "new/other.json");
  assert.equal(instanceLockPath(state), instanceLockPath(throughAlias));
  const lock = acquireInstanceLock(throughAlias); t.after(() => lock.release());
  assert.equal(inspectInstanceLock(state), "occupied"); assert.throws(() => acquireInstanceLock(state));
  lock.release(); assert.equal(inspectInstanceLock(state), "missing");
});
test("interrupted stale reclamation fails closed rather than racing an unknown reclaimer", t => {
  const state = resolve(temp(t), "state/state.json"), record = stale(state);
  const claim = instanceLockPath(state) + ".reclaim." + record.token; fs.mkdirSync(claim);
  const before = fs.readFileSync(instanceLockPath(state));
  assert.throws(() => acquireInstanceLock(state, { probe: dead }));
  assert.deepEqual(fs.readFileSync(instanceLockPath(state)), before); assert.ok(fs.existsSync(claim));
});
test("release checks token even when a lock inode is retained", t => {
  const state = resolve(temp(t), "state.json"), lock = acquireInstanceLock(state);
  const successor = { ...JSON.parse(fs.readFileSync(lock.path, "utf8")), token: randomUUID() };
  fs.writeFileSync(lock.path, JSON.stringify(successor)); lock.release();
  assert.deepEqual(JSON.parse(fs.readFileSync(lock.path, "utf8")), successor);
});
