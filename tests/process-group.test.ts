import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { stopProcessGroup } from "../src/backend/process-group.js";
import { fixture, sleep } from "./helpers.js";
import { captureProcessFingerprint } from "../src/ops/process-fingerprint.js";
test("SIGTERM -> 1s -> liveness -> SIGKILL; ESRCH is idempotent", async () => {
  const calls: Array<number | string> = [];
  await stopProcessGroup(123, {
    kill: (pid, signal) => { assert.equal(pid, -123); calls.push(signal); },
    sleep: async ms => { calls.push(ms); },
  });
  assert.deepEqual(calls, ["SIGTERM", 1000, 0, "SIGKILL"]);
  await stopProcessGroup(123, { kill: () => { throw Object.assign(new Error(), { code: "ESRCH" }); } });
  await stopProcessGroup(undefined);
  await assert.rejects(stopProcessGroup(123, { kill: () => { throw Object.assign(new Error("sensitive"), { code: "EPERM" }); } }), /^Error: process_group_cleanup_failed$/);
});
test("macOS transient EPERM retries until reaped ESRCH; never signals a disappeared group again", async () => {
  const signals: Array<string | number> = [], waits: number[] = [];
  await stopProcessGroup(123, {
    kill: (_pid, signal) => {
      signals.push(signal);
      throw Object.assign(new Error(), { code: signals.length === 1 ? "EPERM" : "ESRCH" });
    },
    sleep: async ms => { waits.push(ms); },
  });
  assert.deepEqual(signals, ["SIGTERM", "SIGTERM"]); assert.deepEqual(waits, [25]);
});
test("matching identity is checked before TERM and KILL", async () => {
  const calls: Array<string | number> = [];
  await stopProcessGroup(123, { expectedStartTime: "before", probeStartTime: pid => {
    assert.equal(pid, 123); calls.push("probe"); return "before";
  }, kill: (pid, signal) => { assert.equal(pid, -123); calls.push(signal); }, sleep: async ms => { calls.push(ms); } });
  assert.deepEqual(calls, ["probe", "SIGTERM", 1000, 0, "probe", "SIGKILL"]);
});
test("PID reuse before TERM sends no signals and logs only a closed event and PID", async t => {
  const lines: string[] = []; t.mock.method(console, "log", (line: string) => lines.push(line));
  await stopProcessGroup(123, { expectedStartTime: "private-start", probeStartTime: () => "different-private-start",
    kill: () => assert.fail("must not signal a reused PID/group"), sleep: async () => assert.fail("must stop immediately") });
  assert.equal(lines.length, 1);
  const event = JSON.parse(lines[0]!); assert.equal(event.event, "pid_reuse_avoided"); assert.equal(event.pid, 123);
  assert.deepEqual(Object.keys(event).sort(), ["event", "pid", "time"]); assert.ok(!lines[0]!.includes("private"));
});
for (const probeThrows of [false, true]) for (const liveness of ["alive", "EPERM", "EIO"]) {
  test(`unavailable fingerprint blocks cleanup for ${liveness} leader (throw=${probeThrows})`, async t => {
    t.mock.method(console, "log", () => {}); const calls: unknown[] = [];
    await stopProcessGroup(123, { expectedStartTime: "before", probeStartTime: () => {
      if (probeThrows) throw new Error("probe failure"); return undefined;
    }, kill: (pid, signal) => {
      calls.push([pid, signal]); assert.equal(pid, 123); assert.equal(signal, 0);
      if (liveness !== "alive") throw Object.assign(new Error(), { code: liveness });
    }, sleep: async () => assert.fail("must not wait or escalate") });
    assert.deepEqual(calls, [[123, 0]]);
  });
}
test("confirmed absent leader still permits orphan group cleanup", async () => {
  const calls: unknown[] = [];
  await stopProcessGroup(123, { expectedStartTime: "before", probeStartTime: () => undefined,
    kill: (pid, signal) => { calls.push([pid, signal]); if (pid > 0) throw Object.assign(new Error(), { code: "ESRCH" }); },
    sleep: async () => {} });
  assert.deepEqual(calls, [[123, 0], [-123, "SIGTERM"], [-123, 0], [123, 0], [-123, "SIGKILL"]]);
});
for (const next of ["reused", undefined]) test("identity is rechecked before KILL: " + next, async t => {
  t.mock.method(console, "log", () => {}); let probe = 0; const signals: unknown[] = [];
  await stopProcessGroup(123, { expectedStartTime: "before", probeStartTime: () => ++probe === 1 ? "before" : next,
    kill: (pid, signal) => signals.push([pid, signal]), sleep: async () => {} });
  assert.equal(probe, 2); assert.deepEqual(signals, [[-123, "SIGTERM"], [-123, 0], ...(next === undefined ? [[123, 0]] : [])]);
});
for (const phase of ["SIGTERM", "SIGKILL"]) test("EPERM retries recheck identity: " + phase, async t => {
  t.mock.method(console, "log", () => {}); let reused = false; const signals: unknown[] = [];
  await stopProcessGroup(123, { expectedStartTime: "before", probeStartTime: () => reused ? "after" : "before",
    kill: (_pid, signal) => { signals.push(signal); if (signal === phase) { reused = true; throw Object.assign(new Error(), { code: "EPERM" }); } },
    sleep: async () => {} });
  assert.deepEqual(signals, phase === "SIGTERM" ? ["SIGTERM"] : ["SIGTERM", 0, "SIGKILL"]);
});
test("an ESRCH group is never targeted again even with matching fingerprint", async () => {
  let probes = 0, signals = 0;
  await stopProcessGroup(123, { expectedStartTime: "before", probeStartTime: () => { probes++; return "before"; },
    kill: () => { signals++; throw Object.assign(new Error(), { code: "ESRCH" }); }, sleep: async () => assert.fail() });
  assert.equal(probes, 1); assert.equal(signals, 1);
});
for (const mode of ["group-term", "group-ignore", "group-tree"]) test("real detached fixture cleanup: " + mode, async t => {
  const child = spawn(process.execPath, [fixture, mode], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
  t.after(async () => { await stopProcessGroup(child.pid, { graceMs: 10 }); });
  const expectedStartTime = captureProcessFingerprint(child.pid)?.startTime;
  assert.ok(expectedStartTime);
  const [ready] = await once(child.stdout, "data");
  const worker = mode === "group-tree" ? (JSON.parse(String(ready)) as { worker: number }).worker : undefined;
  const exited = once(child, "exit");
  await stopProcessGroup(child.pid, { graceMs: 50, expectedStartTime });
  const [, signal] = await exited;
  assert.equal(signal, mode === "group-ignore" ? "SIGKILL" : "SIGTERM");
  if (worker) {
    // A killed orphan can briefly remain a zombie; kill(0) alone cannot distinguish it.
    await sleep(50);
    const probe = spawn("ps", ["-o", "stat=", "-p", String(worker)]);
    let state = ""; probe.stdout.on("data", data => { state += data; });
    await once(probe, "close");
    assert.ok(!state.trim() || state.trim().startsWith("Z"), "worker must not remain running");
  }
});
