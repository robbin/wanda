import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CronKvStore, parseCronKvPatch, applyCronKvPatch, extractCronKvDirectives,
  MAX_CRON_KV_BYTES, MAX_CRON_KV_JOB_BYTES, MAX_CRON_KV_KEYS, type CronKvPatch } from "../src/bridge/cron/kv.js";

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(join(tmpdir(), "wanda-kv-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const stateFile = join(root, "private", "state.json"), store = new CronKvStore(stateFile);
  return { root, stateFile, store };
}
const directive = (patch: unknown) => `[[cron-kv: ${JSON.stringify(patch)}]]`;

test("KV scalar/array parser cleans controls and bidi, counts UTF-8 bytes and clones", () => {
  const source = { set: { text: "a\u0000\u202e\u2066b\n\t", values: ["x", 1, false, null], empty: null } };
  const parsed = parseCronKvPatch(source)!;
  assert.deepEqual(parsed, { set: { text: "ab\n\t", values: ["x", 1, false, null], empty: null } });
  source.set.values.push("changed"); assert.equal((parsed.set!.values as unknown[]).length, 4);
  assert.ok(parseCronKvPatch({ set: { x: "😀".repeat(1024) } }));
  assert.equal(parseCronKvPatch({ set: { x: "😀".repeat(1024) + "x" } }), undefined);
  assert.ok(parseCronKvPatch({ set: { x: "\u0000".repeat(10000) + "x" } }));
  assert.equal(parseCronKvPatch({ set: { x: "\ud800" } })!.set!.x, "�");
  assert.ok(parseCronKvPatch({ set: { x: Array(200).fill(null) } }));
  assert.equal(parseCronKvPatch({ set: { x: Array(201).fill(null) } }), undefined);
});

test("KV rejects unknown fields, non-JSON values, unsafe keys and prototype pollution", () => {
  for (const value of [null, [], 1, { extra: true }, { set: undefined }, { del: null }, { del: Array(1) },
    { set: { x: undefined } }, { set: { x: NaN } }, { set: { x: Infinity } }, { set: { x: 1n } },
    { set: { x: {} } }, { set: { x: [[1]] } }, { set: { x: [undefined] } }, { set: { x: new Date() } },
    { set: { "": 1 } }, { set: { "a\n": 1 } }, { set: { "a b": 1 } }, { set: { ["x".repeat(65)]: 1 } },
    JSON.parse('{"set":{"__proto__":{"polluted":true}}}'), Object.create({ set: { x: 1 } })]) {
    assert.equal(parseCronKvPatch(value), undefined);
  }
  const getter = { get set() { throw new Error("must not invoke"); } };
  assert.equal(parseCronKvPatch(getter), undefined);
  const revoked = Proxy.revocable({}, {}); revoked.revoke();
  assert.equal(parseCronKvPatch(revoked.proxy), undefined);
  assert.equal(({} as { polluted?: boolean }).polluted, undefined);
  assert.deepEqual(parseCronKvPatch({ set: { "A.b_c:d-e": true }, del: ["a", "a"] }), { set: { "A.b_c:d-e": true }, del: ["a"] });
});

test("KV accepts empty patches and legal prototype-named keys without changing prototypes", t => {
  const { stateFile, store } = fixture(t);
  assert.deepEqual(parseCronKvPatch({}), {});
  assert.deepEqual(applyCronKvPatch({ a: 1 }, {}), { a: 1 });
  const input = JSON.parse('{"set":{"__proto__":["safe"],"constructor":1,"prototype":true}}');
  const patch = parseCronKvPatch(input)!;
  assert.ok(Object.hasOwn(patch.set!, "__proto__"));
  assert.equal(Object.getPrototypeOf(patch.set!), Object.prototype);
  assert.equal(store.applyPatch("constructor", patch), true);
  const read = new CronKvStore(stateFile).get("constructor");
  assert.equal(Object.getPrototypeOf(read), Object.prototype);
  assert.ok(Object.hasOwn(read, "__proto__"));
  assert.deepEqual(read["__proto__"], ["safe"]);
  assert.equal(read.constructor, 1); assert.equal(read.prototype, true);
  (read["__proto__"] as string[]).push("changed");
  assert.deepEqual(store.get("constructor")["__proto__"], ["safe"]);
  assert.equal(store.applyPatch("constructor", { del: ["__proto__", "constructor", "prototype"] }), true);
  assert.deepEqual(store.get("constructor"), {});
  assert.equal(store.applyPatch("prototype", {}), true);
  assert.equal(({} as { safe?: unknown }).safe, undefined);
  assert.equal(Object.getPrototypeOf({}), Object.prototype);
  assert.deepEqual(extractCronKvDirectives("[[cron-kv: {}]]"), { text: "", patches: [{}], invalid: 0 });
});

test("KV pure merge deletes before sets and is atomic at key and byte budgets", () => {
  const original = { a: [1, 2], b: false }, patch: CronKvPatch = { del: ["a", "b"], set: { a: [3] } };
  const merged = applyCronKvPatch(original, patch)!;
  assert.deepEqual(merged, { a: [3] }); (merged.a as number[]).push(4);
  assert.deepEqual(original, { a: [1, 2], b: false }); assert.deepEqual(patch.set!.a, [3]);
  const full = Object.fromEntries(Array.from({ length: MAX_CRON_KV_KEYS }, (_, i) => ["k" + i, i]));
  assert.equal(applyCronKvPatch(full, { set: { extra: 1 } }), undefined);
  assert.ok(applyCronKvPatch(full, { del: ["k0"], set: { extra: 1 } }));
  const large = Object.fromEntries(Array.from({ length: 4 }, (_, i) => ["k" + i, "x".repeat(4096)]));
  assert.ok(Buffer.byteLength(JSON.stringify(large)) > MAX_CRON_KV_JOB_BYTES);
  assert.equal(parseCronKvPatch({ set: large }), undefined);
  assert.equal(applyCronKvPatch({ a: "x".repeat(4096), b: "x".repeat(4096), c: "x".repeat(4096) }, { set: { d: "x".repeat(4096) } }), undefined);
});

test("KV persists, returns isolated views, clears, prunes and blocks stale job writers", t => {
  const { stateFile, store } = fixture(t);
  assert.deepEqual(store.get("missing"), {}); assert.equal(store.keyCount("missing"), 0);
  assert.equal(store.applyPatch("daily", { set: { count: 1, list: [true] } }), true);
  const read = store.get("daily"); (read.list as boolean[]).push(false); read.count = 99;
  assert.equal(store.keyCount("daily"), 2); assert.deepEqual(new CronKvStore(stateFile).get("daily"), { count: 1, list: [true] });
  assert.equal(store.applyPatch("other", { set: { x: "ok" } }), true);
  store.prune(new Set(["daily"])); assert.deepEqual(store.get("other"), {});
  assert.equal(store.applyPatch("other", { set: { x: 1 } }), false);
  assert.equal(store.clear("daily"), true); assert.deepEqual(new CronKvStore(stateFile).get("daily"), {});
  for (const id of ["__proto__", "UPPER", "a\n", ""]) assert.equal(store.applyPatch(id, { set: { x: 1 } }), false);
  assert.equal(store.isWritable(), true);
});

test("KV rejects total budget without poisoning store or partially applying patches", t => {
  const { store } = fixture(t), set = { a: "x".repeat(4096), b: "x".repeat(4096), c: "x".repeat(4096), d: "x".repeat(3500) };
  let rejected = false;
  for (let i = 0; i < 30; i++) {
    const before = fs.existsSync(store.file) ? fs.readFileSync(store.file) : undefined;
    if (!store.applyPatch("job" + i, { set })) {
      assert.deepEqual(fs.readFileSync(store.file), before); assert.deepEqual(store.get("job" + i), {}); rejected = true; break;
    }
  }
  assert.equal(rejected, true); assert.equal(store.isWritable(), true); assert.ok(fs.statSync(store.file).size <= MAX_CRON_KV_BYTES);
  assert.equal(store.applyPatch("job0", { del: ["a"] }), true);
  assert.equal(store.applyPatch("small", { set: { works: true } }), true);
});

test("KV rejects external schema pollution without overwriting and exposes no inherited keys", t => {
  const { store } = fixture(t);
  assert.equal(store.applyPatch("daily", { set: { x: 1 } }), true);
  const bad = '{"version":1,"jobs":{"daily":{"__proto__":{"polluted":true}}}}';
  fs.writeFileSync(store.file, bad);
  assert.deepEqual(store.get("daily"), {}); assert.equal(store.isWritable(), false);
  assert.equal(store.clear("daily"), false); store.prune(new Set());
  assert.equal(fs.readFileSync(store.file, "utf8"), bad); assert.equal(({} as { polluted?: boolean }).polluted, undefined);
});

test("KV extraction applies only standalone directives, preserving prose and NO_NOTIFY", () => {
  const patch = { set: { count: 2 } }, line = directive(patch);
  const source = `Hello\r\n${line}\r\n[[NO_NOTIFY]]\r\n${directive({ del: ["old"] })}`;
  assert.deepEqual(extractCronKvDirectives(source), { text: "Hello\r\n[[NO_NOTIFY]]\r\n", patches: [patch, { del: ["old"] }], invalid: 0 });
  for (const untouched of [`inline ${line}`, `${line} trailing`, `${line}x`, `${line} [[NO_NOTIFY]]`, `${line} ${line}`, `> ${line}`, "[[NO_NOTIFY]]", "ordinary\n\ntext\n"]) {
    assert.deepEqual(extractCronKvDirectives(untouched), { text: untouched, patches: [], invalid: 0 });
  }
  assert.equal(extractCronKvDirectives(`${line}\n[[NO_NOTIFY]]`).text.trim(), "[[NO_NOTIFY]]");
  assert.equal(extractCronKvDirectives(`[[NO_NOTIFY]]\n${line}`).text.trim(), "[[NO_NOTIFY]]");
});

test("KV directive delimiters inside JSON strings and arrays do not terminate the line", () => {
  const patch = { set: { x: ["]] [[NO_NOTIFY]]", 'escaped "\\"]]"', "tail"] } };
  assert.deepEqual(extractCronKvDirectives(directive(patch)), { text: "", patches: [patch], invalid: 0 });
});

test("KV extraction respects backtick/tilde fences, longer markers and unclosed blocks", () => {
  const line = directive({ set: { x: 1 } });
  for (const marker of ["```", "~~~", "````", "~~~~"]) {
    const code = `${marker}json\n${line}\n${marker}\n`;
    assert.deepEqual(extractCronKvDirectives(code + line), { text: code, patches: [{ set: { x: 1 } }], invalid: 0 });
  }
  const text = `\`\`\`\`\n\`\`\`\n${line}\n~~~\n${line}\n\`\`\`\`not-a-close\n${line}`;
  assert.deepEqual(extractCronKvDirectives(text), { text, patches: [], invalid: 0 });
});

test("KV extraction strips malformed and oversized directives without an arbitrary patch count cap", () => {
  const bad = ["[[cron-kv: nope]]", "[[cron-kv: []]]", "[[cron-kv:", directive({ set: { x: {} } }),
    directive({ set: { x: "x".repeat(33000) } }), '[[cron-kv: {"set":{"__proto__":{}}}]]'];
  assert.deepEqual(extractCronKvDirectives(bad.join("\n") + "\nvisible"), { text: "visible", patches: [], invalid: bad.length });
  const many = Array.from({ length: 100 }, (_, i) => directive({ set: { x: i } })).join("\n");
  const result = extractCronKvDirectives(many);
  assert.equal(result.text, ""); assert.equal(result.patches.length, 100); assert.equal(result.invalid, 0);
  assert.deepEqual(extractCronKvDirectives(""), { text: "", patches: [], invalid: 0 });
});


test("applyPatches commits ordered set/delete merges once and returns structured failures without partial writes", t => {
  const { store } = fixture(t);
  assert.equal(store.applyPatch("daily", { set: { cursor: 1, remove: true } }), true);
  const persist = t.mock.method(store as unknown as { persist: typeof store["persist"] }, "persist");
  assert.deepEqual(store.applyPatches("daily", [{ set: { cursor: 2, next: "first" } }, { del: ["remove", "next"], set: { cursor: 3 } }]), { ok: true });
  assert.equal(persist.mock.callCount(), 1); assert.deepEqual(store.get("daily"), { cursor: 3 });
  const full = Object.fromEntries(Array.from({ length: 63 }, (_, i) => ["k" + i, i]));
  assert.equal(store.clear("daily"), true); assert.equal(store.applyPatch("daily", { set: full }), true);
  persist.mock.resetCalls(); const before = fs.readFileSync(store.file);
  assert.deepEqual(store.applyPatches("daily", [{ set: { added: 1 } }, { set: { overflow: 2 } }]), { ok: false, reason: "budget" });
  assert.equal(persist.mock.callCount(), 0); assert.deepEqual(fs.readFileSync(store.file), before); assert.deepEqual(store.get("daily"), full);
  assert.deepEqual(store.applyPatches("daily", [{ del: ["k0"] }, { set: { bad: {} } } as unknown as CronKvPatch]), { ok: false, reason: "invalid" });
  assert.deepEqual(fs.readFileSync(store.file), before);
});
test("applyPatches rejects a cumulative job byte budget and total file budget atomically", t => {
  const { store } = fixture(t), initial = { a: "x".repeat(4096), b: "x".repeat(4096) };
  store.applyPatch("daily", { set: initial }); const before = fs.readFileSync(store.file);
  assert.deepEqual(store.applyPatches("daily", [{ set: { c: "x".repeat(4096) } }, { set: { d: "x".repeat(4096) } }]), { ok: false, reason: "budget" });
  assert.deepEqual(fs.readFileSync(store.file), before); assert.deepEqual(store.get("daily"), initial);
  const set = { a: "x".repeat(4096), b: "x".repeat(4096), c: "x".repeat(4096), d: "x".repeat(3500) };
  for (let i = 0; i < 30; i++) {
    const previous = fs.readFileSync(store.file);
    const result = store.applyPatches("job" + i, [{ set }]);
    if (!result.ok) { assert.equal(result.reason, "budget"); assert.deepEqual(fs.readFileSync(store.file), previous); return; }
  }
  assert.fail("expected total budget rejection");
});
