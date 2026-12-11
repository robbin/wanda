import test from "node:test";
import assert from "node:assert/strict";
import { isValidTimeZone, parseCronExpression as parse, matchesCron, slotKeyAt, nextCronRun } from "../src/bridge/cron/expr.js";

test("five fields support lists, ranges and all step forms", () => {
  const e = parse("1,5-9/2,20/15 */6 1-31/2 2,6-8 0,7");
  assert.deepEqual([...e.minute], [1, 5, 7, 9, 20, 35, 50]);
  assert.deepEqual([...e.hour], [0, 6, 12, 18]); assert.deepEqual([...e.month], [2, 6, 7, 8]);
  assert.deepEqual([...e.dow], [0]); assert.equal(parse("* * * * *").minute.size, 60);
});
test("reject malformed, empty, backwards, out-of-bounds and zero-step fields", () => {
  for (const value of ["", "* * * *", "* * * * * *", "60 * * * *", "* 24 * * *", "* * 0 * *", "* * * 13 *", "* * * * 8",
    "*/0 * * * *", "5-2 * * * *", "1,,2 * * * *", "1, * * * *", "-1 * * * *", "1.5 * * * *", "* * * * MON", "1/2/3 * * * *", "1-99/2 * * * *", "*/9007199254740992 * * * *"]) assert.throws(() => parse(value), value);
});
test("Vixie DOM/DOW OR, wildcard AND, Sunday 0/7", () => {
  const monday = new Date("2025-06-02T00:00:00Z"), first = new Date("2025-07-01T00:00:00Z");
  for (const date of [monday, first]) assert.equal(matchesCron(parse("0 0 1 * 1"), date, "UTC"), true);
  assert.equal(matchesCron(parse("0 0 * * 1"), first, "UTC"), false);
  assert.equal(matchesCron(parse("0 0 1 * *"), monday, "UTC"), false);
  for (const day of ["0", "7"]) assert.equal(matchesCron(parse(`0 0 * * ${day}`), new Date("2025-06-01T00:00Z"), "UTC"), true);
});
test("IANA validation, local slots and cross-day Shanghai matching", () => {
  for (const tz of ["UTC", "Asia/Shanghai", "America/New_York"]) assert.equal(isValidTimeZone(tz), true);
  for (const tz of ["", "invalid/timezone", "+08:00"]) assert.equal(isValidTimeZone(tz), false);
  const d = new Date("2025-12-31T16:05:59Z");
  assert.equal(slotKeyAt(d, "Asia/Shanghai"), "2026-01-01T00:05");
  assert.equal(slotKeyAt(d, "UTC"), "2025-12-31T16:05");
  assert.equal(matchesCron(parse("5 0 1 1 *"), d, "Asia/Shanghai"), true);
  assert.match(slotKeyAt(d), /^\d{4}-\d\d-\d\dT\d\d:\d\d$/);
});
test("next is strictly after, handles leap years and impossible calendar dates", () => {
  assert.equal(nextCronRun(parse("* * * * *"), new Date("2025-01-01T00:00:59Z"), "UTC")?.toISOString(), "2025-01-01T00:01:00.000Z");
  assert.equal(nextCronRun(parse("0 0 29 2 *"), new Date("2024-03-01T00:00Z"), "UTC")?.toISOString(), "2028-02-29T00:00:00.000Z");
  assert.equal(nextCronRun(parse("0 0 29 2 *"), new Date("2096-03-01T00:00Z"), "UTC")?.toISOString(), "2104-02-29T00:00:00.000Z");
  assert.equal(nextCronRun(parse("0 0 31 2 *"), new Date("2025-01-01T00:00Z"), "UTC"), undefined);
  assert.equal(nextCronRun(parse("0 0 * * *"), new Date("2025-01-01T15:59Z"), "Asia/Shanghai")?.toISOString(), "2025-01-01T16:00:00.000Z");
});
test("DST skips nonexistent local minutes and distinguishes instants but dedupes repeated wall slots", () => {
  assert.equal(nextCronRun(parse("30 2 * * *"), new Date("2025-03-09T05:00Z"), "America/New_York")?.toISOString(), "2025-03-10T06:30:00.000Z");
  const a = new Date("2025-11-02T05:30Z"), b = new Date("2025-11-02T06:30Z");
  assert.equal(slotKeyAt(a, "America/New_York"), slotKeyAt(b, "America/New_York"));
  assert.equal(nextCronRun(parse("30 1 * * *"), a, "America/New_York")?.getTime(), b.getTime());
});

test("Vixie wildcard flag recognizes every star component in DOM and DOW lists", () => {
  for (const dom of ["*", "*/1", "*/1,1", "1,*/1"]) {
    const expr = parse(`0 9 ${dom} * 1`);
    assert.equal(expr.domWildcard, true);
    assert.equal(matchesCron(expr, new Date("2025-06-02T09:00Z"), "UTC"), true);
    assert.equal(matchesCron(expr, new Date("2025-06-03T09:00Z"), "UTC"), false);
  }
  for (const dow of ["*", "*/1", "*/2", "*/1,1", "1,*/1"]) assert.equal(parse(`0 9 1 * ${dow}`).dowWildcard, true);
});
