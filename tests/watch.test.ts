import test from "node:test";
import assert from "node:assert/strict";
import { Watch } from "../src/bridge/session/watch.js";
test("stall detection is opt-in, busy/cancel suppressed, once per activity and suspend survives activity/clear", () => {
  let now = 0, stalls = 0;
  const watch = new Watch({ now: () => now, stallTimeoutMs: 1000, onStall: () => stalls++, onTimeout: () => {} });
  watch.track("s"); watch.setBusy("s", true); now = 1000; watch.tick(); assert.equal(stalls, 0);
  watch.setBusy("s", false); watch.tick(); watch.tick(); assert.equal(stalls, 1);
  watch.activity("s"); now += 999; watch.tick(); assert.equal(stalls, 1);
  now++; watch.tick(); assert.equal(stalls, 2);
  watch.clearStall("s"); watch.tick(); assert.equal(stalls, 3);
  watch.suspendStall("s"); watch.activity("s"); watch.clearStall("s"); now += 1000; watch.tick(); assert.equal(stalls, 3);
  watch.track("s"); now += 1000; watch.tick(); assert.equal(stalls, 4);
  watch.activity("s"); watch.cancel("s"); now += 1000; watch.tick(); assert.equal(stalls, 4);
  watch.dispose();
  const off = new Watch({ now: () => now, onStall: () => stalls++, onTimeout: () => {} });
  off.track("s"); now += 5000; off.tick(); assert.equal(stalls, 4);
});
test("stall clock jumps rebase activity, and quiet notices cannot starve stall detection", () => {
  let now = 0, stalls = 0, quiet = 0;
  const watch = new Watch({ now: () => now, stallTimeoutMs: 1000, quietNoticeMs: 1000,
    onStall: () => stalls++, onQuiet: () => quiet++, onTimeout: () => {} });
  watch.track("s"); now = 120000; watch.tick(); assert.equal(stalls, 0);
  now = 10; watch.tick(); now += 999; watch.tick(); assert.equal(stalls, 0);
  now++; watch.tick(); assert.equal(stalls, 1); assert.equal(quiet, 1);
});
test("cancel settles before 5s, no timeout; repeated cancel does not extend deadline", () => {
  let now = 0; const failed: string[] = [];
  const watch = new Watch({ now: () => now, onTimeout: id => failed.push(id) });
  watch.track("a"); watch.cancel("a");
  now = 4999; watch.tick(); watch.finish("a"); now = 5000; watch.tick();
  assert.deepEqual(failed, []);
  watch.track("b"); watch.cancel("b"); now += 3000; watch.tick(); watch.cancel("b");
  now += 2000; watch.tick(); assert.deepEqual(failed, ["b"]);
  watch.tick(); assert.equal(failed.length, 1);
});
test("clock jump >5s and backwards rebase cancellation instead of killing after wake", () => {
  let now = 0, killed = 0;
  const watch = new Watch({ now: () => now, onTimeout: () => killed++ });
  watch.track("a"); watch.cancel("a"); now = 120000; watch.tick(); assert.equal(killed, 0);
  now += 4999; watch.tick(); assert.equal(killed, 0);
  now = 100; watch.tick(); now += 4999; watch.tick(); assert.equal(killed, 0);
  now++; watch.tick(); assert.equal(killed, 1);
});
test("quiet notice is observational, suppressed for tools/approvals, emitted once per activity", () => {
  let now = 0, notices = 0, killed = 0;
  const watch = new Watch({ now: () => now, quietNoticeMs: 1000, onQuiet: () => notices++, onTimeout: () => killed++ });
  watch.track("s"); watch.setBusy("s", true); now = 1000; watch.tick(); assert.equal(notices, 0);
  watch.setBusy("s", false); watch.tick(); watch.tick(); assert.equal(notices, 1);
  watch.activity("s"); now += 1000; watch.tick(); assert.equal(notices, 2); assert.equal(killed, 0);
  watch.dispose();
});
