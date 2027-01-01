import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs, { appendFileSync, chmodSync, existsSync, linkSync, mkdirSync, readFileSync, readdirSync, statSync,
  symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { withFileLock } from "../src/core/file-lock.js";
import { appendHistoryChecked, scanHistory, syncHistoryIndex, withHistory, MAX_REACTION_LINE_BYTES, MAX_REACTIONS_READ_BYTES,
  REACTIONS_FILENAME, parseReactionRecord, readHistoryReactions, setHistoryReaction, type SetHistoryReactionInput } from "../src/bridge/memory/history.js";
import { workspaceFixture } from "./fixture-helpers.js";

const ts = "2026-06-15T12:00:00.000Z";
const input = { target: "msg-1", emoji: "👍" };
const record = { v: 1, ts, actor: "user", ...input };
const line = (fields: object = {}) => JSON.stringify({ ...record, ...fields });
function fixture(t: TestContext) {
  const h = workspaceFixture(t), directory = resolve(h.cwd, "history");
  const options = { ...h.options, now: new Date(ts) };
  const path = resolve(directory, REACTIONS_FILENAME);
  const put = (data: string | Buffer) => { mkdirSync(directory, { recursive: true }); writeFileSync(path, data); };
  const set = (fields: Partial<SetHistoryReactionInput> = {}) => setHistoryReaction(options, { ...input, ...fields });
  const read = (targets?: Iterable<string>) => readHistoryReactions(options, targets);
  return { ...h, options, directory, path, put, set, read };
}
function empty(result: ReturnType<typeof readHistoryReactions>, unavailable = false) {
  assert.equal(Object.getPrototypeOf(result.reactions), null);
  assert.deepEqual(result, { reactions: Object.create(null), unavailable });
}

test("v1 records require an ISO timestamp, user actor, safe target and one standard emoji or null", () => {
  assert.deepEqual(parseReactionRecord(line({ emoji: "❤", chatKey: "a\u200Db\0", extra: true })), { ...record, emoji: "❤️", chatKey: "ab" });
  assert.deepEqual(parseReactionRecord(line({ emoji: null })), { ...record, emoji: null });
  assert.equal(parseReactionRecord(line({ target: "x".repeat(256) }))?.target.length, 256);
  assert.equal(parseReactionRecord(line({ ts: "2026-06-15T14:00:00+02:00" }))?.emoji, "👍");
  for (const value of ["", "{", "null", "[]", line({ v: 2 }), line({ ts: 100 }), line({ ts: "June 15 2026" }),
    line({ ts: "2026-02-30T00:00:00Z" }), line({ actor: undefined }), line({ actor: "assistant" }), line({ target: "" }),
    line({ target: "bad\u200Btarget" }), line({ emoji: 42 }), line({ emoji: "👍👍" }), line({ emoji: undefined }),
    line({ chatKey: {} }), line({ extra: "界".repeat(MAX_REACTION_LINE_BYTES / 2) })]) assert.equal(parseReactionRecord(value), undefined);
});

test("disabled and invalid writes never create history, locks or a state directory", t => {
  const h = fixture(t);
  assert.deepEqual(setHistoryReaction({ ...h.options, historyArchiveEnabled: false }, input), { status: "disabled" });
  empty(readHistoryReactions({ ...h.options, historyArchiveEnabled: false }));
  for (const fields of [{ target: null }, { target: "" }, { target: "a".repeat(257) }, { target: "a b" }, { target: "a\0" },
    { target: "a\u200D" }, { target: "token=example" }, { actor: "assistant" }, { actor: null }, { emoji: {} },
    { emoji: "👍\uFE0F" }, { emoji: undefined }, { chatKey: 1 }]) {
    assert.deepEqual(h.set(fields as Partial<SetHistoryReactionInput>), { status: "invalid" });
  }
  assert.deepEqual(readdirSync(h.cwd), []);
  assert.deepEqual(readdirSync(h.root), ["work"]);
});

test("physical order wins across clock changes; replacing, filtering and clearing are append-only", t => {
  const h = fixture(t);
  assert.deepEqual(h.set({ emoji: "❤", chatKey: "a\u200Db" + "x".repeat(150) }), { status: "saved" });
  assert.deepEqual(JSON.parse(readFileSync(h.path, "utf8")), { ...record, emoji: "❤️", chatKey: "ab" + "x".repeat(126) });
  assert.equal(h.read().reactions[input.target]?.user, "❤️");
  assert.equal(statSync(h.directory).mode & 0o777, 0o700);
  assert.equal(statSync(h.path).mode & 0o777, 0o600);
  chmodSync(h.directory, 0o755); chmodSync(h.path, 0o644);
  h.options.now = new Date(0);
  assert.equal(h.set({ actor: "user", emoji: "👩🏽‍💻" }).status, "saved");
  assert.equal(statSync(h.directory).mode & 0o777, 0o700);
  assert.equal(statSync(h.path).mode & 0o777, 0o600);
  for (const target of ["__proto__", "constructor"]) assert.equal(h.set({ target, emoji: "🤷🏽‍♀️" }).status, "saved");
  const result = h.read();
  assert.equal(result.unavailable, false);
  assert.equal(Object.getPrototypeOf(result.reactions), null);
  assert.equal(result.reactions[input.target]?.user, "👩🏽‍💻");
  for (const target of ["__proto__", "constructor"]) assert.deepEqual(result.reactions[target], { user: "🤷🏽‍♀️" });
  assert.deepEqual(Object.keys(h.read(new Set(["constructor", "missing"])).reactions), ["constructor"]);
  empty(h.read([]));
  assert.equal(h.set({ emoji: null }).status, "saved");
  empty(h.read([input.target]));
  assert.equal(Object.keys(h.read().reactions).length, 2);
  assert.equal(readFileSync(h.path, "utf8").trim().split("\n").length, 5);
  assert.deepEqual(readdirSync(h.directory), ["reactions.jsonl"]);
});

test("reads do not create directories, locks or SQLite caches, or change permissions", t => {
  const h = fixture(t);
  empty(h.read());
  assert.ok(!existsSync(h.directory));
  mkdirSync(h.directory); chmodSync(h.directory, 0o755);
  empty(h.read());
  assert.deepEqual(readdirSync(h.directory), []);
  h.put(line() + "\n"); chmodSync(h.path, 0o644);
  assert.equal(h.read().reactions[input.target]?.user, "👍");
  assert.equal(statSync(h.path).mode & 0o777, 0o644);
  assert.equal(statSync(h.directory).mode & 0o777, 0o755);
  assert.deepEqual(readdirSync(h.directory), [REACTIONS_FILENAME]);
  assert.deepEqual(readdirSync(h.root), ["work"]);
});

test("only complete, bounded UTF-8 lines apply; a torn tail is separated on the next append", t => {
  const h = fixture(t);
  const exact = line().padEnd(MAX_REACTION_LINE_BYTES - (Buffer.byteLength(line()) - line().length));
  const invalid = Buffer.from(line({ emoji: null, chatKey: "X" }));
  invalid[invalid.indexOf("X")] = 0xff;
  h.put(Buffer.concat([Buffer.from(exact + "\n\n{\n"), invalid, Buffer.from("\n" + line({ emoji: null }).padEnd(MAX_REACTION_LINE_BYTES + 1) +
    "\n" + line({ target: "another", emoji: "🧧" }) + "\n" + line({ emoji: null }))]));
  assert.equal(h.read().reactions[input.target]?.user, "👍");
  assert.equal(h.read().reactions.another?.user, "🧧");
  h.put(line() + '\n{"v":1');
  assert.equal(h.set({ emoji: "❤️‍🔥" }).status, "saved");
  assert.ok(readFileSync(h.path, "utf8").startsWith(line() + '\n{"v":1\n{'));
  assert.equal(h.read().reactions[input.target]?.user, "❤️‍🔥");
});

test("the 8 MiB read cap is inclusive; overflow or an unreadable file yields no partial state", t => {
  const h = fixture(t);
  h.put(line() + "\n");
  truncateSync(h.path, MAX_REACTIONS_READ_BYTES);
  assert.equal(h.read().reactions[input.target]?.user, "👍");
  appendFileSync(h.path, "x");
  empty(h.read(), true);
  h.put(line() + "\n"); chmodSync(h.path, 0);
  empty(h.read(), true);
});

test("a file that changes during the snapshot cannot yield partial results", t => {
  const h = fixture(t);
  h.put(line() + "\n");
  const read = fs.readSync;
  t.mock.method(fs, "readSync", (fd: number, buffer: Buffer, offset: number, length: number, position: number | null) => {
    const n = read(fd, buffer, offset, length, position);
    appendFileSync(h.path, line({ emoji: null }) + "\n");
    return n;
  }, { times: 1 });
  empty(h.read(), true);
});

for (const kind of ["symlink", "hardlink", "linked directory", "outside root", "directory"])
  test(`unsafe reaction path: ${kind} rejects reads and writes without touching the target`, t => {
    const h = fixture(t), other = resolve(h.root, REACTIONS_FILENAME);
    writeFileSync(other, line() + "\n"); chmodSync(other, 0o644);
    if (kind === "linked directory") symlinkSync(h.root, h.directory);
    else if (kind === "outside root") h.options.allowedRoots = [resolve(h.root, "elsewhere")];
    else {
      mkdirSync(h.directory);
      if (kind === "directory") mkdirSync(h.path);
      else (kind === "symlink" ? symlinkSync : linkSync)(other, h.path);
    }
    empty(h.read(), true);
    const logs = t.mock.method(console, "log", () => {});
    assert.equal(h.set().status, "failed");
    assert.equal(logs.mock.callCount(), 1);
    assert.doesNotMatch(JSON.stringify(logs.mock.calls[0]!.arguments), /msg-1|reactions\.jsonl|👍/);
    assert.equal(readFileSync(other, "utf8"), line() + "\n");
    assert.equal(statSync(other).mode & 0o777, 0o644);
  });

test("profiles sharing a canonical workspace contend on the data lock, while reads remain lock-free", t => {
  const h = fixture(t), alias = resolve(h.root, "alias");
  symlinkSync(h.cwd, alias);
  const other = { ...h.options, defaultCwd: alias, stateFile: resolve(h.root, "other/state.json") };
  assert.equal(h.set().status, "saved");
  withFileLock(h.path + ".lock", () => {
    assert.equal(setHistoryReaction(other, { ...input, emoji: null }).status, "locked");
    assert.equal(readHistoryReactions(other).reactions[input.target]?.user, "👍");
  });
  assert.equal(setHistoryReaction(other, { ...input, emoji: null }).status, "saved");
  empty(h.read());
});

test("concurrent profiles retry only lock contention and retain every successful append", async t => {
  const h = fixture(t);
  const script = `import assert from 'node:assert/strict';
    import { setTimeout as sleep } from 'node:timers/promises';
    import { setHistoryReaction } from './src/bridge/memory/reactions.ts';
    const options = JSON.parse(process.argv[1]), name = process.argv[2];
    for (let i = 0; i < 12; i++) {
      for (let retry = 0;; retry++) {
        const { status } = setHistoryReaction(options, { target: name + i, emoji: '🧧' });
        if (status === 'saved') break;
        assert.equal(status, 'locked'); assert.ok(retry < 200);
        await sleep(5);
      }
    }`;
  await Promise.all(["one", "two"].map(name => promisify(execFile)(process.execPath,
    ["--import", "tsx", "--input-type=module", "--eval", script, JSON.stringify({ defaultCwd: h.cwd, allowedRoots: [h.root],
      stateFile: resolve(h.root, name, "state.json") }), name])));
  const lines = readFileSync(h.path, "utf8").trim().split("\n");
  assert.equal(lines.length, 24);
  assert.equal(Object.keys(h.read().reactions).length, 24);
  assert.deepEqual(readdirSync(h.directory), [REACTIONS_FILENAME]);
});

test("monthly history inventory ignores the sidecar even when it contains a valid monthly row", t => {
  const h = fixture(t);
  assert.equal(appendHistoryChecked(h.options, { chatKey: "1", role: "user", origin: "interactive", kind: "message", text: "Hello" }).status, "appended");
  h.put(readFileSync(resolve(h.directory, "2026-06.jsonl")));
  assert.equal(h.set().status, "saved");
  assert.ok(syncHistoryIndex(h.options, true));
  assert.equal(scanHistory(h.options).rows.length, 1);
  assert.deepEqual(withHistory(h.options, db => db.prepare("SELECT filename FROM indexed_files").all().map(r => r.filename)), ["2026-06.jsonl"]);
});
