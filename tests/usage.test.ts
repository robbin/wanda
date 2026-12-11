import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { queryUsage, formatUsage, USAGE_TIMEOUT_MS, USAGE_MAX_BYTES, parseUsage, formatUsageResult, type UsageDependencies } from "../src/backend/agy/usage.js";
import { stopProcessGroup } from "../src/backend/process-group.js";
import { fixture } from "./helpers.js";

function fixtureSpawn(mode: string): NonNullable<UsageDependencies["spawn"]> {
  return (binary, args, options) => {
    assert.equal(binary, "/offline/agy");
    assert.deepEqual(args, ["-p", "/usage", "--output-format", "json"]);
    assert.equal(options.detached, true);
    assert.deepEqual(options.stdio, ["ignore", "pipe", "pipe"]);
    assert.equal(options.env.TELEGRAM_BOT_TOKEN, undefined);
    assert.equal(options.env.TELEGRAM_ALLOWED_USER_IDS, undefined);
    return spawn(process.execPath, [fixture, mode, ...args], options);
  };
}
test("usage formats multiple model groups and 5h/weekly buckets; strips bridge environment", async () => {
  const token = process.env.TELEGRAM_BOT_TOKEN, ids = process.env.TELEGRAM_ALLOWED_USER_IDS;
  process.env.TELEGRAM_BOT_TOKEN = "fake-test-token"; process.env.TELEGRAM_ALLOWED_USER_IDS = "1";
  try {
    const text = formatUsageResult(await queryUsage("/offline/agy", { spawn: fixtureSpawn("usage-success") }), "zh");
    for (const expected of ["Gemini", "Claude", "5h：剩余 75.0%", "weekly：剩余 40.0%", "5h：剩余 10.0%", "weekly：未启用", "2026-12-03T12:00:00.000Z"])
      assert.ok(text.includes(expected), expected);
    assert.ok(!text.includes("SUCCESS")); assert.ok(!text.includes("fake-test-token"));
  } finally {
    if (token === undefined) delete process.env.TELEGRAM_BOT_TOKEN; else process.env.TELEGRAM_BOT_TOKEN = token;
    if (ids === undefined) delete process.env.TELEGRAM_ALLOWED_USER_IDS; else process.env.TELEGRAM_ALLOWED_USER_IDS = ids;
  }
});
for (const [mode, expected] of [["usage-auth", "auth"], ["usage-region", "region"],
  ["usage-malformed", "failed"], ["usage-large", "large"], ["usage-large-stderr", "large"]] as const) {
  test("usage returns only a safe classified message: " + mode, async () => {
    const result = await queryUsage("/offline/agy", { spawn: fixtureSpawn(mode) });
    assert.deepEqual(result, { kind: "error", code: expected });
    for (const locale of ["en", "zh"] as const) {
      const text = formatUsageResult(result, locale); assert.ok(!text.includes("DO_NOT_ECHO")); assert.ok(!text.includes("https://"));
    }
  });
}
test("default 18-second timeout stops the detached fixture group, including SIGKILL fallback", async t => {
  assert.equal(USAGE_TIMEOUT_MS, 18000); assert.equal(USAGE_MAX_BYTES, 1024 * 1024);
  const realSetTimeout = globalThis.setTimeout;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let processHandle: ReturnType<NonNullable<UsageDependencies["spawn"]>> | undefined;
  let stopped = false;
  const result = queryUsage("/offline/agy", {
    spawn: (binary, args, options) => processHandle = fixtureSpawn("usage-timeout")(binary, args, options),
    stop: async pid => {
      stopped = true;
      await stopProcessGroup(pid, { graceMs: 20, sleep: ms => new Promise(resolve => realSetTimeout(resolve, ms)) });
    },
  });
  const child = processHandle!;
  t.after(() => stopProcessGroup(child.pid, { graceMs: 1, sleep: ms => new Promise(resolve => realSetTimeout(resolve, ms)) }));
  await once(child.stdout, "data"); // Fixture has installed SIGTERM refusal.
  const exited = once(child, "exit");
  t.mock.timers.tick(17999); await Promise.resolve(); assert.equal(stopped, false);
  t.mock.timers.tick(1);
  assert.deepEqual(await result, { kind: "error", code: "timeout" }); assert.equal(stopped, true);
  const [, signal] = await exited; assert.equal(signal, "SIGKILL");
});
test("usage spawn failure and shutdown abort do not expose errors or leave processes", async t => {
  assert.deepEqual(await queryUsage("/offline/agy", { spawn: () => { throw new Error("RAW_SECRET"); } }), { kind: "error", code: "failed" });
  const controller = new AbortController();
  let child: ReturnType<NonNullable<UsageDependencies["spawn"]>> | undefined;
  const result = queryUsage("/offline/agy", { signal: controller.signal,
    spawn: (binary, args, options) => child = fixtureSpawn("usage-timeout")(binary, args, options) });
  t.after(() => stopProcessGroup(child?.pid));
  await once(child!.stdout, "data"); controller.abort();
  assert.deepEqual(await result, { kind: "error", code: "failed" });
});
test("usage captures the spawned identity once and forwards it even after successful exit", async () => {
  let captured = 0, stopped = 0, expectedPid: number | undefined;
  const result = await queryUsage("/offline/agy", { spawn: fixtureSpawn("usage-success"),
    captureFingerprint: pid => { captured++; expectedPid = pid; assert.ok(pid); return { pid, startTime: "captured-at-spawn" }; },
    stop: async (pid, options) => {
      stopped++; assert.equal(pid, expectedPid); assert.equal(options?.expectedStartTime, "captured-at-spawn");
      // Fixture has already exited; no persistent child workers.
      await stopProcessGroup(pid, { graceMs: 10 });
    },
  });
  assert.equal(result.kind, "success"); assert.equal(captured, 1); assert.equal(stopped, 1);
});
test("usage parser rejects malformed quotas and sanitizes displayed group labels", () => {
  assert.deepEqual(parseUsage(JSON.stringify({ status: "SUCCESS", command: { data: { groups: [{ name: "bad", buckets: [
    { window: "5h", remaining_fraction: 2 },
  ] }] } } })), { kind: "error", code: "failed" });
  const result = formatUsage(JSON.stringify({ status: "SUCCESS", command: { data: { groups: [
    { name: "Gemini token=SECRET https://example.invalid", buckets: [{ window: "weekly", remaining_fraction: null, reset_time: "bad" }] },
  ] } } }), "zh");
  assert.ok(!result.includes("SECRET")); assert.ok(!result.includes("https://")); assert.ok(result.includes("未统计"));
});
