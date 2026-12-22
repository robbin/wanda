import test from "node:test";
import assert from "node:assert/strict";
import { GeminiWeeklyQuotaProbe, GEMINI_QUOTA_CACHE_MS, inspectGeminiWeeklyQuota, parseUsage, type UsageResult } from "../src/backend/agy/usage.js";
import { formatUsageResult } from "../src/telegram/usage.js";

function result(remaining?: number, disabled = false): UsageResult {
  return { kind: "success", groups: [{ id: "gemini", name: "Gemini", buckets: [
    { id: "gemini-weekly", window: "weekly", remaining, disabled, reset: "2026-12-03T12:00:00.000Z" },
    { id: "gemini-5h", window: "5h", remaining: 0, disabled: false, reset: "2026-12-01T12:00:00.000Z" },
  ] }, { id: "third-party", name: "Claude", buckets: [{ id: "3p-weekly", window: "weekly", remaining: 0, disabled: true }] }] };
}

test("Gemini weekly three-way inspection distinguishes weekly, short windows and third-party quotas", () => {
  assert.equal(inspectGeminiWeeklyQuota(result(0)).status, "exhausted");
  assert.equal(inspectGeminiWeeklyQuota(result(0.004087483510375023)).status, "exhausted");
  assert.equal(inspectGeminiWeeklyQuota(result(0.0049)).status, "exhausted");
  assert.equal(inspectGeminiWeeklyQuota(result(0.005)).status, "available");
  assert.equal(inspectGeminiWeeklyQuota(result(-0.1)).status, "exhausted");
  assert.equal(inspectGeminiWeeklyQuota(result(0.4, true)).status, "exhausted");
  assert.equal(inspectGeminiWeeklyQuota(result(undefined, true)).status, "exhausted");
  assert.equal(inspectGeminiWeeklyQuota(result(undefined)).status, "unknown");
  assert.equal(inspectGeminiWeeklyQuota(result(NaN)).status, "unknown");
  const available = inspectGeminiWeeklyQuota(result(0.4));
  assert.equal(available.status, "available"); assert.equal(available.remaining, 0.4);
  assert.equal(available.reset, "2026-12-03T12:00:00.000Z");
  assert.deepEqual(available.fiveHour, { remaining: 0, reset: "2026-12-01T12:00:00.000Z", disabled: false });
  for (const code of ["timeout", "failed", "region", "auth", "large"] as const)
    assert.deepEqual(inspectGeminiWeeklyQuota({ kind: "error", code }), { status: "unknown" });
  assert.equal(inspectGeminiWeeklyQuota({ kind: "success", groups: [] }).status, "unknown");
});

test("exact IDs take precedence over group text, legacy fallback requires Gemini group and absent bucket ID", () => {
  const legacy: UsageResult = { kind: "success", groups: [{ name: "Gemini subscription", buckets: [
    { window: "weekly", remaining: 0.7, disabled: false }, { window: "5h", remaining: 0, disabled: false },
  ] }] };
  assert.equal(inspectGeminiWeeklyQuota(legacy).status, "available");
  legacy.groups.push({ name: "Not Gemini", buckets: [{ id: "gemini-weekly", window: "other", remaining: 0, disabled: false }] });
  assert.equal(inspectGeminiWeeklyQuota(legacy).status, "exhausted");
  for (const name of ["Claude", "Gemini"]) {
    const foreign: UsageResult = { kind: "success", groups: [{ name, buckets: [{ id: "3p-weekly", window: "weekly", remaining: 0, disabled: true }] }] };
    assert.equal(inspectGeminiWeeklyQuota(foreign).status, "unknown");
  }
  const duplicates = result(0);
  if (duplicates.kind === "success") duplicates.groups.push(...duplicates.groups);
  assert.equal(inspectGeminiWeeklyQuota(duplicates).status, "unknown");
});

test("windowless models do not mask legacy or exact Gemini quotas, including unmeasured duplicates", () => {
  const inspect = (...buckets: object[]) => inspectGeminiWeeklyQuota(parseUsage(JSON.stringify({
    status: "SUCCESS", command: { data: { groups: [{ name: "Gemini", buckets: [
      { name: "weekly", window: null, disabled: true }, { id: "model", name: "5h", remaining_fraction: 0 },
      { window: " ", name: "weekly", remaining_fraction: null }, ...buckets,
    ] }] } },
  })));
  assert.deepEqual(inspect(), { status: "unknown" });
  const legacy = [{ id: " ", window: " weekly ", remaining_fraction: 0.7 }, { window: "5h", remaining_fraction: 0.3 }];
  const exact = [{ id: " gemini-weekly ", remaining_fraction: 0 }, { id: "gemini-5h", remaining_fraction: 0.8 }];
  assert.deepEqual(inspect(...legacy), { status: "available", remaining: 0.7, reset: undefined,
    fiveHour: { remaining: 0.3, reset: undefined, disabled: false } });
  assert.deepEqual(inspect(...legacy, ...exact), { status: "exhausted", remaining: 0, reset: undefined,
    fiveHour: { remaining: 0.8, reset: undefined, disabled: false } });
  assert.deepEqual(inspect(...legacy, ...legacy), { status: "unknown" });
  assert.deepEqual(inspect(...legacy, ...exact, { id: "gemini-weekly", remaining_fraction: null },
    { id: "gemini-5h", remaining_fraction: null }), { status: "unknown" });
});

test("usage preserves safe bucket/group IDs and existing display output", () => {
  const input = { status: "SUCCESS", command: { data: { groups: [{ id: "gemini-group", name: "Gemini", buckets: [
    { id: "gemini-weekly", window: "weekly", remaining_fraction: 0, reset_time: "2026-12-03T12:00:00Z" },
    { id: "gemini-5h", window: "5h", remaining_fraction: 0.5 },
  ] }] } } };
  const parsed = parseUsage(JSON.stringify(input)); assert.equal(parsed.kind, "success");
  if (parsed.kind !== "success") return;
  assert.equal(parsed.groups[0]!.id, "gemini-group"); assert.equal(parsed.groups[0]!.buckets[0]!.id, "gemini-weekly");
  assert.equal(inspectGeminiWeeklyQuota(parsed).status, "exhausted");
  assert.ok(!formatUsageResult(parsed).includes("gemini-weekly"));
  input.command.data.groups[0]!.id = "group\u0000\n";
  input.command.data.groups[0]!.buckets[0]!.id = "API_KEY=TEST_ONLY_NEVER_DISPLAY";
  const clean = parseUsage(JSON.stringify(input));
  assert.ok(!JSON.stringify(clean).includes("TEST_ONLY_NEVER_DISPLAY"));
  if (clean.kind === "success") assert.ok(!/[\x00-\x1f]/.test(clean.groups[0]!.id!));
});

test("quota probe coalesces concurrent callers, caches success for 60s from completion, then refreshes", async () => {
  assert.equal(GEMINI_QUOTA_CACHE_MS, 60000);
  let calls = 0, now = 0, finish!: (value: UsageResult) => void;
  const probe = new GeminiWeeklyQuotaProbe(() => { calls++; return new Promise(resolve => { finish = resolve; }); }, { now: () => now });
  const a = probe.probe(), b = probe.probe(); assert.equal(a, b);
  await Promise.resolve(); assert.equal(calls, 1);
  now = 8000; finish(result(0)); assert.equal((await a).status, "exhausted");
  now = 67999; assert.equal((await probe.probe()).status, "exhausted"); assert.equal(calls, 1);
  now = 68000; const next = probe.probe(); await Promise.resolve(); assert.equal(calls, 2);
  finish(result(0.8)); assert.equal((await next).status, "available");
});

test("failed or thrown probes yield unknown, coalesce in-flight but are not cached", async () => {
  let calls = 0;
  const probe = new GeminiWeeklyQuotaProbe(async () => {
    calls++; if (calls === 1) return { kind: "error", code: "timeout" };
    if (calls === 2) throw new Error("TEST_ONLY_RAW_ERROR");
    return result(0.5);
  });
  const a = probe.probe(); assert.equal(probe.probe(), a);
  assert.deepEqual(await a, { status: "unknown" }); assert.equal(calls, 1);
  assert.deepEqual(await probe.probe(), { status: "unknown" }); assert.equal(calls, 2);
  assert.equal((await probe.probe()).status, "available"); assert.equal(calls, 3);
  await probe.probe(); assert.equal(calls, 3);
});
