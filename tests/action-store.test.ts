import test from "node:test";
import assert from "node:assert/strict";
import { CardActionStore, clearCardButtons, type BoundCardAction } from "../src/telegram/action-store.js";

interface TestAction extends BoundCardAction {
  kind: "approve" | "reject";
  itemId: string;
}

test("CardActionStore constructor validates maxSize, tokenBytes, and defaultTtlMs", () => {
  for (const badMax of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => new CardActionStore<TestAction>(badMax, 1000), RangeError);
  }
  for (const badBytes of [0, -2, 2.5, Number.NaN]) {
    assert.throws(() => new CardActionStore<TestAction>(4, 1000, badBytes), RangeError);
  }
  for (const badTtl of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => new CardActionStore<TestAction>(4, badTtl), RangeError);
  }
  assert.doesNotThrow(() => new CardActionStore<TestAction>(1, 0, 4));
});

test("CardActionStore: binding, match predicate, synchronous anti-replay, and consumeMessage scope", () => {
  let clock = 1_000;
  const store = new CardActionStore<TestAction>(16, 10_000, 8, () => clock);
  const tApprove = store.add({ chatKey: "100:1", messageId: 42, kind: "approve", itemId: "a" });
  const tReject = store.add({ chatKey: "100:1", messageId: 42, kind: "reject", itemId: "a" });
  const tOtherCard = store.add({ chatKey: "100:1", messageId: 43, kind: "approve", itemId: "b" });

  // Wrong chatKey, wrong messageId, missing messageId, or failing match predicate must NOT consume.
  assert.equal(store.consume(tApprove, "999:1", 42, { consumeMessage: true }), undefined);
  assert.equal(store.consume(tApprove, "100:1", 99, { consumeMessage: true }), undefined);
  assert.equal(store.consume(tApprove, "100:1", undefined, { consumeMessage: true }), undefined);
  assert.equal(store.consume(tApprove, "100:1", 42, { match: a => a.kind === "reject", consumeMessage: true }), undefined);
  assert.equal(store.size, 3);

  // Authentic consume with consumeMessage removes the sibling on message 42, leaving message 43 untouched.
  const first = store.consume(tApprove, "100:1", 42, { match: a => a.kind === "approve", consumeMessage: true });
  assert.equal(first?.itemId, "a");
  assert.equal(store.has(tApprove), false);
  assert.equal(store.has(tReject), false);
  assert.equal(store.has(tOtherCard), true);

  // Immediate replay returns undefined.
  assert.equal(store.consume(tApprove, "100:1", 42), undefined);
  clock += 1;
});

test("CardActionStore: evictMessage evicts whole oldest card while default FIFO evicts single oldest token", () => {
  const clock = 1_000;
  const whole = new CardActionStore<TestAction>(3, 10_000, 8, () => clock);
  const a1 = whole.add({ chatKey: "1", messageId: 10, kind: "approve", itemId: "a1" }, { evictMessage: true });
  const a2 = whole.add({ chatKey: "1", messageId: 10, kind: "reject", itemId: "a2" }, { evictMessage: true });
  const b1 = whole.add({ chatKey: "1", messageId: 20, kind: "approve", itemId: "b1" }, { evictMessage: true });
  const c1 = whole.add({ chatKey: "1", messageId: 30, kind: "approve", itemId: "c1" }, { evictMessage: true });
  assert.equal(whole.has(a1), false);
  assert.equal(whole.has(a2), false);
  assert.equal(whole.has(b1), true);
  assert.equal(whole.has(c1), true);
  assert.equal(whole.size, 2);

  const fifo = new CardActionStore<TestAction>(3, 10_000, 8, () => clock);
  const f1 = fifo.add({ chatKey: "1", messageId: 10, kind: "approve", itemId: "f1" });
  const f2 = fifo.add({ chatKey: "1", messageId: 10, kind: "reject", itemId: "f2" });
  const f3 = fifo.add({ chatKey: "1", messageId: 20, kind: "approve", itemId: "f3" });
  const f4 = fifo.add({ chatKey: "1", messageId: 30, kind: "approve", itemId: "f4" });
  assert.equal(fifo.has(f1), false);
  assert.equal(fifo.has(f2), true);
  assert.equal(fifo.has(f3), true);
  assert.equal(fifo.has(f4), true);
});

test("CardActionStore: allowExpired cleans bound expired record before prune, rejects bad binding, and misses after prune", () => {
  let clock = 1_000;
  const store = new CardActionStore<TestAction>(8, 5_000, 8, () => clock);
  const t1 = store.add({ chatKey: "1", messageId: 10, kind: "approve", itemId: "one" });
  const t2 = store.add({ chatKey: "1", messageId: 20, kind: "approve", itemId: "two" });

  clock = 6_000; // expires <= now
  // Standard lookup/consume prunes and rejects.
  assert.equal(store.getBound(t1, "1", 10, { allowExpired: true })?.itemId, "one");
  // Wrong binding is still rejected even with allowExpired: true, and does not consume.
  assert.equal(store.consume(t1, "2", 10, { allowExpired: true }), undefined);
  assert.equal(store.has(t1), true);
  // Authentic expired consume succeeds before prune.
  assert.equal(store.consume(t1, "1", 10, { allowExpired: true })?.itemId, "one");
  assert.equal(store.has(t1), false);
  // After periodic prune(), expired entries are gone.
  store.prune();
  assert.equal(store.consume(t2, "1", 20, { allowExpired: true }), undefined);
});

test("clearCardButtons reports threadNotFound accurately and swallows delivery errors", async () => {
  const seen: unknown[] = [];
  const calls: Array<{ chatId: string; messageId: number }> = [];
  let mode: "ok" | "generic" | "thread" = "ok";
  const host = {
    bot: {
      api: {
        editMessageReplyMarkup: async (chatId: string, messageId: number) => {
          calls.push({ chatId, messageId });
          if (mode === "generic") throw new Error("network timeout");
          if (mode === "thread") throw { error_code: 400, description: "Bad Request: message thread not found" };
        },
      },
    } as never,
    deliveryError: (error: unknown) => { seen.push(error); },
  };

  assert.deepEqual(await clearCardButtons(host, "-100123:9", 55), { threadNotFound: false });
  assert.deepEqual(calls[0], { chatId: "-100123", messageId: 55 });
  assert.equal(seen.length, 0);

  mode = "generic";
  assert.deepEqual(await clearCardButtons(host, "-100123:9", 56), { threadNotFound: false });
  assert.equal(seen.length, 1);

  mode = "thread";
  assert.deepEqual(await clearCardButtons(host, "-100123:9", 57), { threadNotFound: true });
  assert.equal(seen.length, 2);
});
