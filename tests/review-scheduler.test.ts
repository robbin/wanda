import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ReviewAutoScheduler, type ReviewAutoDelivery, type ReviewAutoEvent } from "../src/bridge/review/scheduler.js";
import type { ReviewProposal, ReviewResult } from "../src/bridge/review/review.js";
import { reviewFixture } from "./review-helpers.js";
import { loadConfig } from "../src/config.js";
import { temp } from "./helpers.js";

test("REVIEW_AUTO configuration defaults, strict booleans and inclusive integer bounds", t => {
  const home = temp(t), env = { TELEGRAM_BOT_TOKEN: "42:offline-test-only", TELEGRAM_ALLOWED_USER_IDS: "1" };
  const load = (extra: Record<string, string> = {}) => loadConfig({ ...env, ...extra }, home, { readOnly: true });
  const defaults = load(); assert.equal(defaults.reviewAutoEnabled, false);
  assert.equal(defaults.reviewAutoIntervalMinutes, 360); assert.equal(defaults.reviewAutoMaxRunsPerDay, 4);
  for (const value of ["true", "false"]) assert.equal(load({ REVIEW_AUTO_ENABLED: value }).reviewAutoEnabled, value === "true");
  for (const value of ["", "yes", "1", "TRUE", " true "]) assert.throws(() => load({ REVIEW_AUTO_ENABLED: value }));
  for (const [key, field, min, max] of [
    ["REVIEW_AUTO_INTERVAL_MINUTES", "reviewAutoIntervalMinutes", 15, 10080],
    ["REVIEW_AUTO_MAX_RUNS_PER_DAY", "reviewAutoMaxRunsPerDay", 1, 24],
  ] as const) {
    for (const value of [min, max]) assert.equal(load({ [key]: String(value) })[field], value);
    for (const value of ["", String(min - 1), String(max + 1), "-1", "1.5", "NaN", "Infinity", "1e2", " 15 ", "0x10", "9".repeat(400)])
      assert.throws(() => load({ [key]: value }), key + "=" + value);
  }
  assert.equal(load({ REVIEW_AUTO_ENABLED: "true", HISTORY_ARCHIVE_ENABLED: "false" }).historyArchiveEnabled, false);
});

function fakeProposal(overrides: Partial<ReviewProposal> = {}): ReviewProposal {
  return {
    proposalId: "a".repeat(64),
    status: "pending",
    operation: { op: "add", text: "User prefers concise answers.\n" },
    sourceAnchors: ["ev-1"],
    inputAnchors: ["ev-1"],
    rationale: "Durable preference",
    uncertainty: "low",
    contextSummary: "user: I prefer concise answers.",
    baseMemoryHash: "missing",
    digest: "b".repeat(64),
    createdAt: "2026-06-15T10:00:00.000Z",
    expiresAt: "2026-06-22T10:00:00.000Z",
    ...overrides,
  };
}

test("disabled config or disabled archive does not schedule timer and returns disabled", async () => {
  let scheduled = 0, runs = 0;
  const fakeSetInterval = (() => { scheduled++; return { unref() {} }; }) as unknown as typeof setInterval;
  for (const config of [
    { enabled: false, intervalMinutes: 30, maxRunsPerDay: 2, historyArchiveEnabled: true },
    { enabled: true, intervalMinutes: 30, maxRunsPerDay: 2, historyArchiveEnabled: false },
  ]) {
    const scheduler = new ReviewAutoScheduler(config, {
      review: { run: async () => { runs++; return { kind: "ok", noNew: true, proposals: [] }; } },
      deliver: async () => { throw new Error("must not deliver"); },
      setInterval: fakeSetInterval,
    });
    scheduler.start();
    assert.equal(await scheduler.tick(), "disabled");
    await scheduler.stop();
  }
  assert.equal(scheduled, 0);
  assert.equal(runs, 0);
});

test("start registers unref'd interval once, fires ticks, and stop clears cleanly", async () => {
  let callback: (() => void) | undefined, intervalMs = 0, unrefCalled = false, cleared = 0, runs = 0;
  const handle = { unref: () => { unrefCalled = true; } } as unknown as ReturnType<typeof setInterval>;
  const scheduler = new ReviewAutoScheduler(
    { enabled: true, intervalMinutes: 15, maxRunsPerDay: 3 },
    {
      review: { run: async () => { runs++; return { kind: "ok", noNew: true, proposals: [] }; } },
      deliver: async () => {},
      setInterval: ((fn: () => void, ms?: number) => { callback = fn; intervalMs = ms ?? 0; return handle; }) as unknown as typeof setInterval,
      clearInterval: ((h: ReturnType<typeof setInterval>) => { if (h === handle) cleared++; }) as unknown as typeof clearInterval,
    },
  );
  scheduler.start();
  scheduler.start(); // idempotent
  assert.equal(intervalMs, 15 * 60_000);
  assert.equal(unrefCalled, true);
  assert.equal(runs, 0);
  callback!();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(runs, 1);
  await scheduler.stop();
  await scheduler.stop(); // idempotent
  assert.equal(cleared, 1);
  assert.equal(await scheduler.tick(), "disabled");
});

test("noNew does not consume daily quota; pending proposals deliver; empty stays silent; UTC rollover resets quota", async () => {
  let currentTime = new Date("2026-06-15T10:00:00Z");
  const queue: ReviewResult[] = [
    { kind: "ok", noNew: true, consumed: 0, proposals: [] },
    { kind: "ok", noNew: true, consumed: 0, proposals: [] },
    {
      kind: "ok",
      consumed: 3,
      budgetReached: true,
      readOnly: false,
      proposals: [fakeProposal({ status: "pending" }), fakeProposal({ proposalId: "c".repeat(64), status: "expired" })],
    },
    { kind: "ok", consumed: 2, proposals: [] },
    { kind: "ok", consumed: 1, proposals: [fakeProposal({ proposalId: "d".repeat(64), status: "pending" })] },
  ];
  const deliveries: ReviewAutoDelivery[] = [];
  const events: Array<{ event: ReviewAutoEvent; count?: number }> = [];
  const scheduler = new ReviewAutoScheduler(
    { enabled: true, intervalMinutes: 60, maxRunsPerDay: 2 },
    {
      review: { run: async () => queue.shift()! },
      deliver: async payload => { deliveries.push(payload); },
      onEvent: (event, fields) => events.push({ event, ...(fields?.count !== undefined ? { count: fields.count } : {}) }),
      now: () => currentTime,
    },
  );

  // Two noNew runs consume 0 quota and emit no completed/deliver.
  assert.equal(await scheduler.tick(), "no_new");
  assert.equal(await scheduler.tick(), "no_new");
  assert.equal(deliveries.length, 0);

  // Run 1 of 2: delivers only pending proposals.
  assert.equal(await scheduler.tick(), "delivered");
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0]!.proposals.length, 1);
  assert.equal(deliveries[0]!.consumed, 3);
  assert.equal(deliveries[0]!.budgetReached, true);

  // Run 2 of 2: empty pending -> silent.
  assert.equal(await scheduler.tick(), "empty");
  assert.equal(deliveries.length, 1);

  // Daily limit reached -> skipped_limit emitted only once per UTC day.
  assert.equal(await scheduler.tick(), "limit");
  assert.equal(await scheduler.tick(), "limit");
  assert.equal(events.filter(e => e.event === "skipped_limit").length, 1);

  // Next UTC day resets quota and limit log.
  currentTime = new Date("2026-06-16T00:00:01Z");
  assert.equal(await scheduler.tick(), "delivered");
  assert.equal(deliveries.length, 2);
  assert.deepEqual(
    events.filter(e => e.event === "completed"),
    [{ event: "completed", count: 1 }, { event: "completed", count: 0 }, { event: "completed", count: 1 }],
  );
});

test("recovered run does not consume daily quota but delivers pending proposals", async () => {
  const deliveries: ReviewAutoDelivery[] = [];
  let calls = 0;
  const scheduler = new ReviewAutoScheduler(
    { enabled: true, intervalMinutes: 60, maxRunsPerDay: 1 },
    {
      review: {
        run: async () => {
          calls++;
          if (calls === 1) return { kind: "ok", recovered: true, consumed: 1, proposals: [fakeProposal()] };
          return { kind: "ok", consumed: 1, proposals: [] };
        },
      },
      deliver: async payload => { deliveries.push(payload); },
      now: () => new Date("2026-06-15T10:00:00Z"),
    },
  );
  assert.equal(await scheduler.tick(), "delivered");
  assert.equal(deliveries.length, 1);
  // Quota is still 0/1 after recovered run, so second call succeeds and uses the 1/1 quota.
  assert.equal(await scheduler.tick(), "empty");
  assert.equal(await scheduler.tick(), "limit");
});

test("mutual exclusion with inFlight, external isBusy, and review busy error without consuming quota", async () => {
  let externalBusy = true;
  let release!: () => void;
  let call = 0;
  const events: ReviewAutoEvent[] = [];
  const scheduler = new ReviewAutoScheduler(
    { enabled: true, intervalMinutes: 60, maxRunsPerDay: 1 },
    {
      isBusy: () => externalBusy,
      review: {
        run: async () => {
          call++;
          if (call === 1) return { kind: "error", error: "busy", message: "locked" };
          await new Promise<void>(r => { release = r; });
          return { kind: "ok", consumed: 1, proposals: [] };
        },
      },
      deliver: async () => {},
      onEvent: event => events.push(event),
      now: () => new Date("2026-06-15T10:00:00Z"),
    },
  );

  // External busy skips without calling review.run or consuming quota.
  assert.equal(await scheduler.tick(), "busy");
  assert.equal(call, 0);

  // Review lock busy error skips without consuming quota.
  externalBusy = false;
  assert.equal(await scheduler.tick(), "busy");
  assert.equal(call, 1);

  // Concurrent tick while inFlight returns busy immediately.
  const first = scheduler.tick();
  assert.equal(await scheduler.tick(), "busy");
  release();
  assert.equal(await first, "empty");

  // Only the completed run consumed the daily quota of 1.
  assert.equal(await scheduler.tick(), "limit");
  assert.equal(events.filter(e => e === "skipped_busy").length, 2);
});

test("state_invalid/state_budget/disabled halts future ticks without notifying user; ordinary errors count against quota", async () => {
  for (const haltError of ["state_invalid", "state_budget", "disabled"] as const) {
    let runs = 0, delivered = 0, cleared = 0;
    const events: ReviewAutoEvent[] = [];
    const handle = { unref() {} } as unknown as ReturnType<typeof setInterval>;
    const scheduler = new ReviewAutoScheduler(
      { enabled: true, intervalMinutes: 30, maxRunsPerDay: 5 },
      {
        review: { run: async () => { runs++; return { kind: "error", error: haltError, message: "bad" }; } },
        deliver: async () => { delivered++; },
        onEvent: event => events.push(event),
        setInterval: (() => handle) as unknown as typeof setInterval,
        clearInterval: (() => { cleared++; }) as unknown as typeof clearInterval,
      },
    );
    scheduler.start();
    assert.equal(await scheduler.tick(), "failed");
    assert.equal(await scheduler.tick(), "disabled");
    assert.equal(runs, 1);
    assert.equal(delivered, 0);
    assert.equal(cleared, 1);
    assert.deepEqual(events, ["started", "state_invalid"]);
  }

  // Ordinary error consumes quota, does not deliver; cancelled does not consume quota.
  const errors: ReviewResult[] = [
    { kind: "error", error: "cancelled", message: "cancelled" },
    { kind: "error", error: "timeout", message: "timeout" },
  ];
  let delivered = 0;
  const events: ReviewAutoEvent[] = [];
  const scheduler = new ReviewAutoScheduler(
    { enabled: true, intervalMinutes: 30, maxRunsPerDay: 1 },
    {
      review: { run: async () => errors.shift()! },
      deliver: async () => { delivered++; },
      onEvent: event => events.push(event),
      now: () => new Date("2026-06-15T10:00:00Z"),
    },
  );
  assert.equal(await scheduler.tick(), "failed"); // cancelled -> quota still 0
  assert.equal(await scheduler.tick(), "failed"); // timeout -> quota becomes 1
  assert.equal(await scheduler.tick(), "limit");
  assert.equal(delivered, 0);
  assert.deepEqual(events, ["started", "failed", "started", "failed", "skipped_limit"]);
});

test("stop aborts in-flight run and skips delivery; delivery errors are caught safely", async () => {
  let aborted = false, delivered = 0;
  let resolveRun!: (result: ReviewResult) => void;
  const scheduler = new ReviewAutoScheduler(
    { enabled: true, intervalMinutes: 30, maxRunsPerDay: 5 },
    {
      review: {
        run: async ({ signal } = {}) => {
          signal?.addEventListener("abort", () => { aborted = true; });
          return new Promise<ReviewResult>(r => { resolveRun = r; });
        },
      },
      deliver: async () => { delivered++; },
    },
  );
  const running = scheduler.tick();
  const stopping = scheduler.stop();
  assert.equal(aborted, true);
  resolveRun({ kind: "ok", consumed: 1, proposals: [fakeProposal()] });
  await stopping;
  assert.equal(await running, "failed");
  assert.equal(delivered, 0);

  // Delivery throw is caught and reported as failed without unhandled rejection.
  const events: ReviewAutoEvent[] = [];
  const failingDelivery = new ReviewAutoScheduler(
    { enabled: true, intervalMinutes: 30, maxRunsPerDay: 5 },
    {
      review: { run: async () => ({ kind: "ok", consumed: 1, proposals: [fakeProposal()] }) },
      deliver: async () => { throw new Error("telegram down"); },
      onEvent: event => events.push(event),
    },
  );
  assert.equal(await failingDelivery.tick(), "failed");
  assert.deepEqual(events, ["started", "completed", "failed"]);
});

test("end-to-end with ReviewService stays strictly read-only on MEMORY.md", async t => {
  const f = reviewFixture(t);
  f.archive([f.row("ev1")]);
  const service = f.service();
  const deliveries: ReviewAutoDelivery[] = [];
  const scheduler = new ReviewAutoScheduler(
    { enabled: true, intervalMinutes: 60, maxRunsPerDay: 2, historyArchiveEnabled: true },
    {
      review: service,
      deliver: async payload => { deliveries.push(payload); },
      now: () => new Date("2026-06-15T10:00:00Z"),
    },
  );

  assert.equal(await scheduler.tick(), "delivered");
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0]!.proposals.length, 1);
  assert.equal(deliveries[0]!.proposals[0]!.status, "pending");
  // MEMORY.md must never be created or modified by automatic review.
  assert.equal(existsSync(resolve(f.brain, "MEMORY.md")), false);
  // Second tick sees no new events and does not re-notify.
  assert.equal(await scheduler.tick(), "no_new");
  assert.equal(deliveries.length, 1);
  assert.ok(readFileSync(resolve(f.state, "review-proposals.json"), "utf8").includes(deliveries[0]!.proposals[0]!.proposalId));
});
