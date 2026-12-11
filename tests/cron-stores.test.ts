import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import nativeFs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { CronKvStore, MAX_CRON_KV_BYTES } from "../src/bridge/cron/kv.js";
import { CronOutputStore, MAX_CRON_OUTPUTS_BYTES, MAX_CRON_OUTPUT_TEXT_BYTES, MAX_CRON_JOBS } from "../src/bridge/cron/outputs.js";
import { CronBroadcastStore, MAX_CRON_BROADCASTS_BYTES, MAX_CRON_BROADCAST_MESSAGES, CRON_BROADCAST_TTL_MS,
  MAX_CRON_BROADCAST_SUMMARY_BYTES, MAX_CRON_MIRROR_SUMMARY_BYTES, MAX_CRON_MIRROR_CHATS,
  CRON_MIRROR_TTL_MS, type CronMirrorEntry } from "../src/bridge/cron/broadcasts.js";

const NOW = Date.parse("2026-04-03T12:00:00.000Z");
const run = (i = 1) => i.toString(16).padStart(16, "0");
const timestamp = (ms = NOW) => new Date(ms).toISOString();
const output = (i = 1, text = "output") => ({ runId: run(i), finishedAt: timestamp(NOW + i), text });
const mirror = (i = 1, summary = "summary", at = NOW): CronMirrorEntry => ({
  jobId: "daily", jobName: "Daily", runId: run(i), cwd: "/work", deliveredAt: timestamp(at), summary,
});
function fixture(t: TestContext) {
  const root = fs.mkdtempSync(join(tmpdir(), "wanda-stores-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, stateFile: join(root, "private", "state.json") };
}
function disk(file: string) { return JSON.parse(fs.readFileSync(file, "utf8")); }

test("outputs retain successful nonempty result, clone views and return ordered getMany rows", t => {
  const { stateFile } = fixture(t), store = new CronOutputStore(stateFile);
  assert.equal(store.set("daily", output()), true);
  for (const execStatus of ["error", "timeout", "cancelled", "silent"] as const) assert.equal(store.set("daily", { ...output(2), execStatus }), false);
  for (const text of ["", " \t\n", "\u0000\u202e"]) assert.equal(store.set("daily", output(2, text)), false);
  assert.equal(store.set("other", { ...output(2), truncated: true, execStatus: "ok" }), true);
  assert.equal(store.set("daily", { ...output(), runId: run() + "\n" }), false);
  store.get("daily")!.text = "mutated";
  assert.equal(store.get("daily")!.text, "output");
  const many = store.getMany(["absent", "other", "daily"]);
  assert.deepEqual(many.map(r => r.id), ["other", "daily"]); assert.equal(many[0]!.truncated, true);
  many[0]!.text = "changed"; assert.equal(store.get("other")!.text, "output");
  assert.deepEqual(new CronOutputStore(stateFile).get("daily"), { ...output(), truncated: false });
  store.prune(new Set(["other"])); assert.equal(store.get("daily"), undefined);
  assert.equal(store.set("daily", output()), false); assert.equal(store.isWritable(), true);
});

test("outputs clean controls, preserve code points and truncate by UTF-8 bytes", t => {
  const { stateFile } = fixture(t), store = new CronOutputStore(stateFile);
  const prefix = "A\u0000\u202e\u2067B\n\t", text = prefix + "😀".repeat(MAX_CRON_OUTPUT_TEXT_BYTES);
  assert.equal(store.set("daily", output(1, text)), true);
  const record = store.get("daily")!;
  assert.equal(record.truncated, true); assert.ok(record.text.startsWith("AB\n\t"));
  assert.ok(record.text.isWellFormed()); assert.ok(!record.text.includes("�"));
  assert.equal(Buffer.byteLength(record.text), MAX_CRON_OUTPUT_TEXT_BYTES);
  assert.equal(store.set("daily", output(2, "x".repeat(MAX_CRON_OUTPUT_TEXT_BYTES))), true);
  assert.equal(store.get("daily")!.truncated, false);
  assert.equal(store.set("daily", output(3, "\ud800")), true); assert.equal(store.get("daily")!.text, "�");
});

test("outputs enforce job count FIFO by finishedAt, keeping newly set job even if older", t => {
  const { stateFile } = fixture(t), store = new CronOutputStore(stateFile);
  for (let i = 1; i <= MAX_CRON_JOBS; i++) assert.equal(store.set("job" + i, output(i)), true);
  assert.equal(store.set("new", { ...output(100), finishedAt: timestamp(NOW - 1000) }), true);
  assert.equal(store.get("job1"), undefined); assert.ok(store.get("new"));
  assert.equal(Object.keys(disk(store.file).outputs).length, MAX_CRON_JOBS);
  assert.equal(store.set("job2", output(102)), true); assert.ok(store.get("job3"));
});

test("outputs enforce serialized byte ceiling and evict oldest other rows, including escape overhead", t => {
  const { stateFile } = fixture(t), store = new CronOutputStore(stateFile);
  for (let i = 1; i <= 50; i++) assert.equal(store.set("job" + i, output(i, "x" + "\n".repeat(MAX_CRON_OUTPUT_TEXT_BYTES - 1))), true);
  assert.ok(fs.statSync(store.file).size <= MAX_CRON_OUTPUTS_BYTES);
  assert.equal(store.get("job1"), undefined); assert.ok(store.get("job50"));
  assert.ok(Object.keys(disk(store.file).outputs).length < 50);
  assert.equal(new CronOutputStore(stateFile).isWritable(), true);
});

test("all stores accept valid constructor/prototype job ids without inherited-record confusion", t => {
  const { stateFile } = fixture(t), kv = new CronKvStore(stateFile), outputs = new CronOutputStore(stateFile), broadcasts = new CronBroadcastStore(stateFile, () => NOW);
  assert.deepEqual(kv.get("constructor"), {}); assert.equal(outputs.get("constructor"), undefined);
  assert.deepEqual(outputs.getMany(["constructor", "__proto__", "toString"]), []);
  for (const jobId of ["constructor", "prototype"]) {
    assert.equal(kv.applyPatch(jobId, { set: { works: true } }), true);
    assert.equal(outputs.set(jobId, output()), true);
    assert.equal(broadcasts.recordBroadcast({ ...mirror(), jobId, chatKey: "1", messageId: jobId.length }), true);
  }
  assert.deepEqual(new CronKvStore(stateFile).get("constructor"), { works: true });
  assert.equal(new CronOutputStore(stateFile).get("constructor")!.text, "output");
  assert.equal(broadcasts.lookupReply("1", 11)!.jobId, "constructor");
});

test("broadcasts index all chunks, deduplicate message identities and isolate chats", t => {
  const { stateFile } = fixture(t), store = new CronBroadcastStore(stateFile, () => NOW);
  assert.equal(store.recordBroadcast({ ...mirror(), chatKey: "1", messageIds: [1, 2, 2, 3] }), true);
  for (const messageId of [1, 2, 3]) assert.equal(store.lookupReply("1", messageId)!.runId, run());
  assert.equal(store.lookupReply("1:3", 1), undefined);
  assert.equal(store.recordBroadcast({ ...mirror(2), chatKey: "1:3", messageId: 1 }), true);
  assert.equal(store.recordBroadcast({ ...mirror(3), chatKey: "1", messageId: 1, messageIds: [1, 4] }), true);
  assert.equal(disk(store.file).messages.length, 5);
  assert.equal(store.lookupReply("1", 1)!.runId, run(3)); assert.equal(store.lookupReply("1:3", 1)!.runId, run(2));
  store.lookupReply("1", 2)!.summary = "mutated"; assert.equal(store.lookupReply("1", 2)!.summary, "summary");
  assert.equal(new CronBroadcastStore(stateFile, () => NOW).lookupReply("1", 3)!.runId, run());
  for (const messageId of [0, -1, 1.2, Infinity, Number.MAX_SAFE_INTEGER + 1]) assert.equal(store.recordBroadcast({ ...mirror(), chatKey: "1", messageId }), false);
  assert.equal(store.recordBroadcast({ ...mirror(), chatKey: "1", messageIds: [] }), false);
  assert.equal(store.recordBroadcast({ ...mirror(), chatKey: "__proto__", messageId: 1 }), false);
  assert.equal(store.isWritable(), true);
});

test("broadcasts bound an oversized multi-chunk input with FIFO rather than reject it", t => {
  const { stateFile } = fixture(t), store = new CronBroadcastStore(stateFile, () => NOW);
  assert.equal(store.recordBroadcast({ ...mirror(), chatKey: "1", messageIds: Array.from({ length: 201 }, (_, i) => i + 1) }), true);
  assert.equal(disk(store.file).messages.length, 200);
  assert.equal(store.lookupReply("1", 1), undefined); assert.ok(store.lookupReply("1", 201));
  assert.equal(store.recordBroadcast({ ...mirror(), runId: run() + "\n", chatKey: "1", messageId: 202 }), false);
});

test("broadcast/mirror summaries redact before UTF-8 clipping and remove control/bidi/path data", t => {
  const { stateFile } = fixture(t), store = new CronBroadcastStore(stateFile, () => NOW);
  const secret = "password=not-for-context Bearer abc.xyz sk-abcdefghijklmnop ghp_abcdefghijklmnop https://host/private /Users/private/report.txt ";
  const dirty = "\u0000\u202e" + secret + "pass\u202eword=obfuscated " + "😀".repeat(2000);
  assert.equal(store.recordBroadcast({ ...mirror(1, dirty), chatKey: "1", messageId: 1 }), true);
  assert.equal(store.enqueueMirror("1", mirror(1, dirty)), true);
  const message = store.lookupReply("1", 1)!, queued = store.consumeMirrors("1")[0]!;
  for (const [text, limit] of [[message.summary, MAX_CRON_BROADCAST_SUMMARY_BYTES], [queued.summary, MAX_CRON_MIRROR_SUMMARY_BYTES]] as const) {
    assert.ok(text.isWellFormed()); assert.ok(Buffer.byteLength(text) <= limit);
    for (const forbidden of ["not-for-context", "abc.xyz", "sk-", "ghp_", "https://", "/Users/", "obfuscated", "\u0000", "\u202e"]) assert.equal(text.includes(forbidden), false);
  }
  assert.equal(new CronBroadcastStore(stateFile, () => NOW).isWritable(), true);
});

test("broadcast message TTL is seven days with FIFO count eviction and explicit prune", t => {
  const { stateFile } = fixture(t); let now = NOW;
  const store = new CronBroadcastStore(stateFile, () => now);
  for (let i = 1; i <= MAX_CRON_BROADCAST_MESSAGES + 1; i++) assert.equal(store.recordBroadcast({ ...mirror(i, "small", NOW + i), chatKey: "1", messageId: i }), true);
  assert.equal(store.lookupReply("1", 1), undefined); assert.ok(store.lookupReply("1", 2));
  assert.equal(disk(store.file).messages.length, MAX_CRON_BROADCAST_MESSAGES);
  now = NOW + 2 + CRON_BROADCAST_TTL_MS - 1; assert.ok(store.lookupReply("1", 2));
  now++; assert.equal(store.lookupReply("1", 2), undefined);
  now = NOW + 1000 + CRON_BROADCAST_TTL_MS; store.prune(); assert.deepEqual(disk(store.file).messages, []);
  assert.equal(store.recordBroadcast({ ...mirror(), chatKey: "1", messageId: 999 }), false);
});

test("mirrors deduplicate runs, cap to three per chat, consume durably and exclude one run", t => {
  const { stateFile } = fixture(t), store = new CronBroadcastStore(stateFile, () => NOW);
  for (let i = 1; i <= 4; i++) assert.equal(store.enqueueMirror("1", mirror(i, "m" + i, NOW + i)), true);
  assert.equal(store.enqueueMirror("1", mirror(4, "replacement", NOW + 10)), true);
  assert.equal(store.enqueueMirror("2", mirror(10)), true);
  const consumed = store.consumeMirrors("1", run(3));
  assert.deepEqual(consumed.map(e => e.runId), [run(2), run(4)]); assert.equal(consumed[1]!.summary, "m4");
  assert.deepEqual(store.consumeMirrors("1"), []); assert.equal(disk(store.file).mirrors["1"], undefined);
  assert.equal(new CronBroadcastStore(stateFile, () => NOW).consumeMirrors("2").length, 1);
  assert.deepEqual(store.consumeMirrors("2"), []);
});

test("mirrors expire exactly at 24 hours and cap chat count by latest queued delivery", t => {
  const { stateFile } = fixture(t); let now = NOW;
  const store = new CronBroadcastStore(stateFile, () => now);
  for (let i = 1; i <= MAX_CRON_MIRROR_CHATS + 1; i++) assert.equal(store.enqueueMirror(String(i), mirror(i, "small", NOW + i)), true);
  assert.equal(Object.keys(disk(store.file).mirrors).length, MAX_CRON_MIRROR_CHATS);
  assert.deepEqual(store.consumeMirrors("1"), []);
  now = NOW + 2 + CRON_MIRROR_TTL_MS; assert.deepEqual(store.consumeMirrors("2"), []);
  assert.equal(store.consumeMirrors("3").length, 1);
  assert.equal(store.enqueueMirror("old", mirror()), false);
});

test("broadcast shared byte budget evicts globally oldest entries and remains readable", t => {
  const { stateFile } = fixture(t), store = new CronBroadcastStore(stateFile, () => NOW);
  assert.equal(store.enqueueMirror("1", mirror(1, "x".repeat(1500), NOW - 1000)), true);
  assert.equal(store.recordBroadcast({ ...mirror(2, "x".repeat(2048)), chatKey: "1", messageIds: Array.from({ length: 200 }, (_, i) => i + 1) }), true);
  assert.ok(fs.statSync(store.file).size <= MAX_CRON_BROADCASTS_BYTES);
  assert.equal(disk(store.file).mirrors["1"], undefined); assert.equal(store.lookupReply("1", 1), undefined); assert.ok(store.lookupReply("1", 200));
  for (let i = 1; i <= 100; i++) for (let j = 1; j <= 3; j++) assert.equal(store.enqueueMirror(String(i), mirror(i * 3 + j, "😀".repeat(500), NOW + i)), true);
  assert.ok(fs.statSync(store.file).size <= MAX_CRON_BROADCASTS_BYTES);
  assert.equal(new CronBroadcastStore(stateFile, () => NOW).isWritable(), true);
  assert.equal(store.lookupReply("1", 200), undefined); assert.equal(store.consumeMirrors("100").length, 3);
});

test("mirror consumption detects external corruption before returning or deleting unread context", t => {
  const { stateFile } = fixture(t), store = new CronBroadcastStore(stateFile, () => NOW);
  assert.equal(store.enqueueMirror("1", mirror()), true);
  const bad = "{broken-private-state"; fs.writeFileSync(store.file, bad);
  assert.deepEqual(store.consumeMirrors("1"), []); assert.equal(store.isWritable(), false);
  assert.equal(fs.readFileSync(store.file, "utf8"), bad);
});

test("broadcast clearChat and active job pruning clear both indexes and reject stale writers", t => {
  const { stateFile } = fixture(t), store = new CronBroadcastStore(stateFile, () => NOW);
  for (const chatKey of ["1", "1:3"]) {
    assert.equal(store.recordBroadcast({ ...mirror(), chatKey, messageId: 1 }), true); assert.equal(store.enqueueMirror(chatKey, mirror()), true);
  }
  assert.equal(store.clearChat("1"), true); assert.equal(store.lookupReply("1", 1), undefined); assert.deepEqual(store.consumeMirrors("1"), []);
  assert.ok(store.lookupReply("1:3", 1)); store.prune(new Set());
  assert.equal(store.lookupReply("1:3", 1), undefined); assert.deepEqual(store.consumeMirrors("1:3"), []);
  assert.equal(store.recordBroadcast({ ...mirror(), chatKey: "1", messageId: 1 }), false); assert.equal(store.enqueueMirror("1", mirror()), false);
});

// Shared filesystem safety contract: real secure-json-file, no network or mocked file I/O.
const cases = [
  { name: "kv", limit: MAX_CRON_KV_BYTES, event: "cron_kv_state_invalid", create: (path: string) => {
    const store = new CronKvStore(path); return { store, write: () => store.applyPatch("daily", { set: { x: 1 } }), read: () => store.get("daily"), cleanup: () => { store.clear("daily"); store.prune(new Set()); } };
  } },
  { name: "outputs", limit: MAX_CRON_OUTPUTS_BYTES, event: "cron_output_state_invalid", create: (path: string) => {
    const store = new CronOutputStore(path); return { store, write: () => store.set("daily", output()), read: () => store.get("daily"), cleanup: () => store.prune(new Set()) };
  } },
  { name: "broadcasts", limit: MAX_CRON_BROADCASTS_BYTES, event: "cron_broadcast_state_invalid", create: (path: string) => {
    const store = new CronBroadcastStore(path, () => NOW); return { store,
      write: () => store.recordBroadcast({ ...mirror(), chatKey: "1", messageId: 1 }), read: () => store.lookupReply("1", 1),
      cleanup: () => { store.enqueueMirror("1", mirror()); store.consumeMirrors("1"); store.clearChat("1"); store.prune(new Set()); } };
  } },
];
for (const spec of cases) {
  for (const race of ["replace", "corrupt", "same-size-restored-mtime", "create", "delete", "symlink", "hardlink"] as const) {
    test(`${spec.name}: validated snapshot fences a ${race} race at writer entry`, t => {
      const { stateFile, root } = fixture(t), h = spec.create(stateFile);
      const fixed = new Date(NOW);
      if (race !== "create") { assert.equal(h.write(), true); fs.utimesSync(h.store.file, fixed, fixed); }
      const before = race === "create" ? undefined : fs.statSync(h.store.file);
      const target = join(root, "raced-target"), bad = Buffer.from("invalid-private-state");
      const originalChmod = nativeFs.fchmodSync;
      let fired = false, expected = bad;
      const mocked = t.mock.method(nativeFs, "fchmodSync", (fd: number, mode: fs.Mode) => {
        originalChmod(fd, mode);
        if (fired) return;
        fired = true;
        if (race === "delete") fs.unlinkSync(h.store.file);
        else if (race === "replace") { fs.writeFileSync(target, bad); fs.renameSync(target, h.store.file); }
        else if (race === "symlink" || race === "hardlink") {
          fs.writeFileSync(target, bad); fs.unlinkSync(h.store.file);
          if (race === "symlink") fs.symlinkSync(target, h.store.file); else fs.linkSync(target, h.store.file);
        } else if (race === "same-size-restored-mtime") {
          expected = fs.readFileSync(h.store.file); expected[0] = 0x5b;
          fs.writeFileSync(h.store.file, expected); fs.utimesSync(h.store.file, fixed, fixed);
          const changed = fs.statSync(h.store.file);
          assert.equal(changed.ino, before!.ino); assert.equal(changed.size, before!.size);
          assert.equal(changed.mtimeMs, before!.mtimeMs); assert.notEqual(changed.ctimeMs, before!.ctimeMs);
        } else fs.writeFileSync(h.store.file, bad);
      });
      syncBuiltinESMExports();
      t.after(() => { mocked.mock.restore(); syncBuiltinESMExports(); });
      assert.equal(h.write(), false); assert.equal(fired, true); assert.equal(h.store.isWritable(), false);
      h.cleanup();
      if (race === "delete") assert.equal(fs.existsSync(h.store.file), false);
      else assert.deepEqual(fs.readFileSync(h.store.file), expected);
      if (race === "symlink" || race === "hardlink") assert.deepEqual(fs.readFileSync(target), bad);
      assert.equal(fs.readdirSync(dirname(h.store.file)).some(name => name.includes(".tmp.")), false);
    });
  }
  test(spec.name + ": private directory/file modes, atomic replacement, restart and state path collision", t => {
    const { stateFile } = fixture(t), h = spec.create(stateFile);
    assert.equal(h.store.isWritable(), true); assert.equal(h.write(), true);
    assert.equal(fs.statSync(dirname(h.store.file)).mode & 0o777, 0o700); assert.equal(fs.statSync(h.store.file).mode & 0o777, 0o600);
    const ino = fs.statSync(h.store.file).ino;
    fs.chmodSync(dirname(h.store.file), 0o755); fs.chmodSync(h.store.file, 0o644);
    assert.equal(h.write(), true); assert.notEqual(fs.statSync(h.store.file).ino, ino);
    assert.equal(fs.statSync(dirname(h.store.file)).mode & 0o777, 0o700); assert.equal(fs.statSync(h.store.file).mode & 0o777, 0o600);
    assert.equal(spec.create(stateFile).store.isWritable(), true);
    const before = fs.readFileSync(h.store.file), collision = spec.create(h.store.file);
    assert.equal(collision.store.isWritable(), false); assert.equal(collision.write(), false); assert.deepEqual(fs.readFileSync(h.store.file), before);
    assert.equal(fs.readdirSync(dirname(h.store.file)).some(n => n.includes(".tmp.")), false);
  });
  for (const phase of ["startup", "runtime"] as const) for (const kind of ["json", "schema", "oversize", "nul", "utf8"] as const) {
    test(`${spec.name}: ${phase} ${kind} corruption is read-only and logs only a closed event`, t => {
      const { stateFile } = fixture(t); let h = spec.create(stateFile); assert.equal(h.write(), true);
      const logs: string[] = []; t.mock.method(console, "log", (line: string) => logs.push(line));
      const bad = kind === "json" ? Buffer.from('{"private":"do-not-log"') : kind === "schema" ? Buffer.from('{"version":2,"private":"do-not-log"}') :
        kind === "oversize" ? Buffer.alloc(spec.limit + 1, 32) : kind === "nul" ? Buffer.from([0]) : Buffer.from([0xff, 0xfe]);
      fs.writeFileSync(h.store.file, bad);
      if (phase === "startup") h = spec.create(stateFile);
      if (phase === "runtime") assert.equal(h.write(), false);
      h.read(); assert.equal(h.store.isWritable(), false); assert.equal(h.write(), false); h.cleanup();
      assert.deepEqual(fs.readFileSync(h.store.file), bad); assert.equal(logs.length, 1);
      const event = JSON.parse(logs[0]!); assert.deepEqual(Object.keys(event).sort(), ["event", "time"]); assert.equal(event.event, spec.event);
      assert.equal(logs.join("").includes("do-not-log"), false); assert.equal(logs.join("").includes(stateFile), false);
      // Lockout is sticky even if an external actor repairs the file.
      fs.unlinkSync(h.store.file); assert.equal(h.write(), false); assert.equal(fs.existsSync(h.store.file), false);
    });
  }
  for (const phase of ["startup", "runtime"] as const) for (const kind of ["symlink", "hardlink", "dangling"] as const) {
    test(`${spec.name}: ${phase} ${kind} cannot be read or overwritten`, t => {
      const { stateFile, root } = fixture(t); let h = spec.create(stateFile); assert.equal(h.write(), true);
      const target = join(root, "target"), original = fs.readFileSync(h.store.file); fs.writeFileSync(target, original);
      fs.unlinkSync(h.store.file);
      if (kind === "hardlink") fs.linkSync(target, h.store.file);
      else fs.symlinkSync(kind === "dangling" ? target + "-missing" : target, h.store.file);
      if (phase === "startup") h = spec.create(stateFile);
      assert.equal(h.write(), false); assert.equal(h.store.isWritable(), false); h.read(); h.cleanup();
      assert.deepEqual(fs.readFileSync(target), original); assert.equal(fs.existsSync(target + "-missing"), false);
      assert.equal(fs.lstatSync(h.store.file).isSymbolicLink(), kind !== "hardlink");
    });
  }
  test(`${spec.name}: immediate parent symlink is rejected even for a new file`, t => {
    const { root } = fixture(t), target = join(root, "target"), link = join(root, "link");
    fs.mkdirSync(target); fs.chmodSync(target, 0o755); fs.symlinkSync(target, link);
    const h = spec.create(join(link, "state.json")); assert.equal(h.write(), false); assert.equal(h.store.isWritable(), false);
    assert.deepEqual(fs.readdirSync(target), []); assert.equal(fs.statSync(target).mode & 0o777, 0o755);
  });
  test(`${spec.name}: valid external updates are reread instead of overwritten from stale cache`, t => {
    const { stateFile } = fixture(t), first = spec.create(stateFile), second = spec.create(stateFile);
    assert.equal(second.write(), true); assert.deepEqual(first.read(), second.read()); assert.equal(first.write(), true);
    assert.equal(spec.create(stateFile).store.isWritable(), true);
  });
}
