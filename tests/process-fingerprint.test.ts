import test from "node:test";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { captureProcessFingerprint, getOwnProcessFingerprint, isSameProcess } from "../src/ops/process-fingerprint.js";

const psTime = "Wed Dec  9 10:01:02 2026\n";
const noPs = () => { assert.fail("procfs capture must not spawn ps"); };
function stat(comm: string, start = "9876543210123456789") {
  return `123 (${comm}) S ${Array.from({ length: 18 }, (_, i) => i + 1).join(" ")} ${start} 23 24\n`;
}
for (const comm of ["node", "worker with spaces", "worker ) (nested))", "worker\n) odd (name)"]) {
  test("Linux field 22 is exact, including comm: " + JSON.stringify(comm), () => {
    assert.deepEqual(captureProcessFingerprint(123, { platform: "linux", readFile: path => {
      assert.equal(path, "/proc/123/stat"); return stat(comm);
    }, execFile: noPs }), { pid: 123, startTime: "9876543210123456789" });
  });
}
test("Linux normalizes integer jiffies without floating point loss", () => {
  assert.deepEqual(captureProcessFingerprint(123, { platform: "linux", readFile: () => stat("node", "00042"), execFile: noPs }), { pid: 123, startTime: "42" });
});
for (const raw of ["", "123 node S 1 2", "124 (node) S 1 2", "123 (node) S 1 2", stat("node", "-1"), stat("node", "NaN")]) {
  test("malformed procfs is not a fingerprint: " + raw.slice(0, 40), () => {
    assert.equal(captureProcessFingerprint(123, { platform: "linux", readFile: () => raw, execFile: noPs }), undefined);
  });
}
for (const platform of ["darwin", "freebsd", "linux"] as const) {
  test("bounded POSIX fallback with minimal environment: " + platform, () => {
    let calls = 0;
    const result = captureProcessFingerprint(123, { platform,
      readFile: () => { throw new Error("proc unavailable"); },
      execFile: (file, args, options) => {
        calls++;
        assert.equal(file, "/bin/ps"); assert.deepEqual(args, ["-o", "lstart=", "-p", "123"]);
        assert.equal(options.shell, false); assert.equal(options.timeout, 2000); assert.equal(options.maxBuffer, 4096);
        assert.equal(options.encoding, "utf8"); assert.deepEqual(options.stdio, ["ignore", "pipe", "ignore"]);
        assert.deepEqual(options.env, { PATH: "/usr/bin:/bin", LC_ALL: "C", TZ: "UTC", NODE_V8_COVERAGE: undefined });
        return " \t" + psTime;
      },
    });
    assert.deepEqual(result, { pid: 123, startTime: "Wed Dec 9 10:01:02 2026" }); assert.equal(calls, 1);
  });
}
for (const value of ["", "  \n", "garbage", psTime + psTime]) test("empty/malformed/multiple ps rows fail closed: " + JSON.stringify(value), () => {
  assert.equal(captureProcessFingerprint(123, { platform: "darwin", execFile: () => value }), undefined);
});
test("probe exceptions including timeout/ESRCH/permissions do not escape", () => {
  for (const code of ["ETIMEDOUT", "ESRCH", "EACCES"]) assert.equal(captureProcessFingerprint(123, {
    platform: "linux", readFile: () => { throw Object.assign(new Error("PRIVATE"), { code }); },
    execFile: () => { throw Object.assign(new Error("PRIVATE"), { code }); },
  }), undefined);
});
test("invalid PIDs and unsupported Windows do not execute/read anything", () => {
  for (const pid of [undefined, 0, -1, NaN, Infinity, 1.2, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(captureProcessFingerprint(pid, { platform: "linux", readFile: noPs, execFile: noPs }), undefined);
  }
  assert.equal(captureProcessFingerprint(123, { platform: "win32", readFile: noPs, execFile: noPs }), undefined);
});
test("comparison requires same pid and nonblank exact startTime, without coercion", () => {
  const fp = { pid: 123, startTime: "42" };
  assert.equal(isSameProcess(fp, { ...fp }), true);
  for (const other of [undefined, { pid: 124, startTime: "42" }, { pid: 123, startTime: "43" }, { pid: 123, startTime: "042" }, { pid: 123, startTime: "" }]) {
    assert.equal(isSameProcess(fp, other), false); assert.equal(isSameProcess(other, fp), false);
  }
  assert.equal(isSameProcess(undefined, undefined), false);
  for (const startTime of ["", "  "]) assert.equal(isSameProcess({ pid: 1, startTime }, { pid: 1, startTime }), false);
});
test("a failed startup self capture is cached too, without later retry or startup failure", async t => {
  const original = fs.readFileSync;
  t.mock.method(fs, "readFileSync", (...args: Parameters<typeof fs.readFileSync>) => {
    if (String(args[0]) === `/proc/${process.pid}/stat`) throw new Error("no proc access");
    return original(...args);
  });
  t.mock.method(childProcess, "execFileSync", () => { throw new Error("ps unavailable"); }); syncBuiltinESMExports();
  let fresh: typeof import("../src/ops/process-fingerprint.js");
  try {
    fresh = await import(new URL("../src/ops/process-fingerprint.ts?failed-startup-capture", import.meta.url).href);
    assert.equal(fresh.getOwnProcessFingerprint(), undefined);
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
  assert.equal(fresh!.getOwnProcessFingerprint(), undefined);
});
test("self fingerprint is captured once, immutable, and requires no per-lock probe", t => {
  const expected = getOwnProcessFingerprint();
  assert.ok(expected); assert.equal(expected.pid, process.pid); assert.ok(expected.startTime);
  t.mock.method(childProcess, "execFileSync", noPs); t.mock.method(fs, "readFileSync", noPs); syncBuiltinESMExports();
  try {
    assert.equal(getOwnProcessFingerprint(), expected); assert.equal(getOwnProcessFingerprint(), expected);
    assert.equal(Object.isFrozen(expected), true);
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
});
