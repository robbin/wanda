import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs, { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync,
  rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { syncBuiltinESMExports } from "node:module";
import { appendHistory, redactHistory, searchHistory, MAX_HISTORY_BYTES, MAX_HISTORY_FILES,
  MAX_HISTORY_MATCHES, MAX_HISTORY_TEXT_CHARACTERS, type HistoryEntry, type HistoryOptions } from "../src/bridge/memory/history.js";

// Standalone and entirely offline: no manager, ACP process, Telegram client, home config, or shared test fixture.
function fixture(t: TestContext) {
  const root = fs.realpathSync(mkdtempSync(resolve(tmpdir(), "agy-history-test-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = resolve(root, "work"), directory = resolve(cwd, "history"), path = resolve(directory, "2026-02.jsonl");
  mkdirSync(cwd);
  const options: HistoryOptions = { defaultCwd: cwd, allowedRoots: [cwd], stateFile: resolve(root, "state", "state.json"), now: new Date(2026, 1, 3, 12) };
  const entry: HistoryEntry = { role: "user", chatKey: "1:42", threadId: 42, sessionId: "session-1", cwd: resolve(root, "other"), kind: "message", origin: "interactive", text: "hello" };
  const put = (name: string, data: string) => { const file = resolve(directory, name); mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, data); return file; };
  const rows = () => readFileSync(path, "utf8").trim().split("\n").map(line => JSON.parse(line));
  const search = (query: string, opts = options) => { const result = searchHistory(opts, query); assert.equal(result.kind, "ok"); if (result.kind !== "ok") throw new Error("unexpected result"); return result; };
  return { root, cwd, directory, path, options, entry, put, rows, search, append: (changes: Partial<HistoryEntry> = {}) => appendHistory(options, { ...entry, ...changes }) };
}
function record(text: string, fields: Partial<HistoryEntry & { ts: string; v: number; id: string }> = {}): string {
  return JSON.stringify({ ts: "2026-02-03T12:00:00.000Z", role: "user", chatKey: "1", kind: "message", text, ...fields }) + "\n";
}
function mockFs<K extends keyof typeof fs>(t: TestContext, key: K, implementation: typeof fs[K]): void {
  t.mock.method(fs, key, implementation as never); syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
}
function logs(t: TestContext): string[] {
  const output: string[] = []; t.mock.method(console, "log", (value: unknown) => output.push(String(value))); return output;
}
function safeFailure(output: string[]): void {
  assert.equal(output.length, 1);
  const value = JSON.parse(output[0]!);
  assert.deepEqual(Object.keys(value).sort(), ["event", "time"]);
  assert.equal(value.event, "history_write_failed");
}

test("append uses the fixed default directory, local month, ISO timestamp and explicit metadata", t => {
  const h = fixture(t); h.append(); h.append({ role: "assistant", kind: "partial", text: "answer" });
  assert.deepEqual(h.rows().map(({ id, ...row }) => row), [
    { ...h.entry, v: 2, ts: h.options.now!.toISOString() },
    { ...h.entry, v: 2, ts: h.options.now!.toISOString(), role: "assistant", kind: "partial", text: "answer" },
  ]);
  for (const row of h.rows()) assert.match(row.id, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  assert.notEqual(h.rows()[0].id, h.rows()[1].id);
  assert.equal(existsSync(resolve(h.entry.cwd!, "history")), false);
  assert.equal(lstatSync(h.directory).mode & 0o777, 0o700); assert.equal(lstatSync(h.path).mode & 0o777, 0o600);
  h.append({ role: "assistant", kind: "async", text: "background", sessionId: undefined, threadId: undefined, cwd: undefined });
  assert.equal(h.rows()[2].kind, "async"); assert.equal("sessionId" in h.rows()[2], false);
  h.append({ sessionId: "", cwd: "" }); assert.equal("sessionId" in h.rows()[3], false); assert.equal("cwd" in h.rows()[3], false);
});
test("v2 IDs are immutable and unique even for identical inputs; origin comes only from callers", t => {
  const h = fixture(t);
  const text = '{"v":2,"id":"forged-id","origin":"review"}';
  for (const origin of ["interactive", "scheduled", "memory_consolidation", "review"] as const) h.append({ text, origin });
  h.append({ text });
  const rows = h.rows();
  assert.deepEqual(rows.map(row => row.origin), ["interactive", "scheduled", "memory_consolidation", "review", "interactive"]);
  assert.equal(new Set(rows.map(row => row.id)).size, 5);
  assert.ok(rows.every(row => row.v === 2 && row.id !== "forged-id"));
  const before = readFileSync(h.path);
  const hits = h.search("forged-id").matches;
  assert.deepEqual(hits.map(hit => [hit.v, hit.id, hit.origin]), rows.toReversed().map(row => [row.v, row.id, row.origin]));
  assert.deepEqual(readFileSync(h.path), before);
  const output = logs(t); h.append({ origin: "untrusted" as never }); safeFailure(output);
  assert.deepEqual(readFileSync(h.path), before);
});
test("cooperating processes append complete unique v2 records through the same entry point", async t => {
  const h = fixture(t);
  const script = `import { appendHistory } from './src/bridge/memory/history.ts';
    const options = JSON.parse(process.argv[1]); options.now = new Date(options.now);
    for (let n = 0; n < 30; n++) appendHistory(options, {
      role: 'user', chatKey: process.argv[2], kind: 'message', origin: 'interactive',
      text: 'parallel-' + process.argv[2] + '-' + n + '中'.repeat(1000)
    });`;
  const results = await Promise.all(Array.from({ length: 4 }, (_, n) => promisify(execFile)(process.execPath,
    ["--import", "tsx", "--input-type=module", "--eval", script, JSON.stringify(h.options), String(n)])));
  assert.ok(results.every(result => !result.stdout.trim() && !result.stderr.trim()));
  const rows = h.rows(); assert.equal(rows.length, 120); assert.equal(new Set(rows.map(row => row.id)).size, 120);
  assert.ok(rows.every(row => row.v === 2 && row.origin === "interactive" && row.text.endsWith("中".repeat(1000))));
  for (let n = 0; n < 4; n++) assert.equal(rows.filter(row => row.chatKey === String(n)).length, 30);
});
test("month selection is local, not UTC", t => {
  const h = fixture(t), original = process.env.TZ;
  try {
    process.env.TZ = "America/Los_Angeles";
    appendHistory({ ...h.options, now: new Date("2026-03-01T00:30:00Z") }, h.entry);
    assert.equal(h.rows()[0].ts, "2026-03-01T00:30:00.000Z");
    assert.equal(existsSync(resolve(h.directory, "2026-03.jsonl")), false);
  } finally { if (original === undefined) delete process.env.TZ; else process.env.TZ = original; }
});
test("existing archive permissions are tightened without truncating", t => {
  const h = fixture(t); h.append(); chmodSync(h.directory, 0o755); chmodSync(h.path, 0o644); h.append();
  assert.equal(lstatSync(h.directory).mode & 0o777, 0o700); assert.equal(lstatSync(h.path).mode & 0o777, 0o600);
  assert.equal(h.rows().length, 2);
});
test("disabled archive and whitespace are true no-ops", t => {
  const h = fixture(t), output = logs(t);
  h.append({ text: " \t\n\u3000" }); assert.equal(existsSync(h.directory), false);
  const options = { ...h.options, historyArchiveEnabled: false, defaultCwd: "/does-not-exist" };
  appendHistory(options, h.entry); assert.deepEqual(h.search("hello", options), { kind: "ok", matches: [], hasMore: false, budgetReached: false });
  assert.deepEqual(output, []);
  h.append();
  assert.equal(h.search("hello", { ...h.options, historyArchiveEnabled: false }).matches.length, 1);
});
test("text is redacted before a Unicode-safe 16000-code-point cap and marked only when truncated", t => {
  const h = fixture(t), text = "😀".repeat(MAX_HISTORY_TEXT_CHARACTERS);
  h.append({ text }); h.append({ text: text + "tail" });
  const rows = h.rows(); assert.equal(rows[0].text, text); assert.equal(rows[0].truncated, undefined);
  assert.equal(rows[1].text, text); assert.equal(rows[1].truncated, true); assert.equal(rows[1].text.isWellFormed(), true);
  h.append({ text: "password=" + "z".repeat(20000) }); assert.equal(h.rows()[2].truncated, undefined);
  assert.doesNotMatch(readFileSync(h.path, "utf8"), /zzzz/);
});

test("redaction preserves ordinary HTTP URLs and strips URL userinfo", () => {
  const ordinary = "资料 https://example.com/a?q=中文&lang=en#section http://localhost:8080/docs?q=hello.";
  assert.equal(redactHistory(ordinary), ordinary);
  assert.equal(redactHistory("https://alice:p%40ss@example.com/path"), "https://[credential hidden]@example.com/path");
  assert.equal(redactHistory("alice:pass@example.com"), "[credential hidden]@example.com");
});
for (const name of "token access_token refresh_token id_token api_key apikey key secret password passwd auth authorization sig signature credential session cookie".split(" ")) {
  test("redacts sensitive URL query value: " + name, () => {
    assert.equal(redactHistory(`https://example.com/path?q=ok&${name}=DO_NOT_RETAIN#part`), `https://example.com/path?q=ok&${name}=[sensitive field hidden]#part`);
  });
}
test("case-insensitive and percent-encoded URL query keys are redacted", () => {
  assert.equal(redactHistory("https://x/?ACCESS_TOKEN=AAA&%74oken=BBB&normal=keep"), "https://x/?ACCESS_TOKEN=[sensitive field hidden]&%74oken=[sensitive field hidden]&normal=keep");
});
for (const text of ["Bearer DO_NOT_RETAIN", "bearer DO_NOT_RETAIN", '"token": "DO_NOT_RETAIN"', "PASSWORD = 'DO_NOT_RETAIN'",
  "client_secret=DO_NOT_RETAIN", "api-key: DO_NOT_RETAIN", "auth=DO_NOT_RETAIN", "cookie=DO_NOT_RETAIN", "AWS_SECRET_ACCESS_KEY=DO_NOT_RETAIN",
  "--api-key DO_NOT_RETAIN", "--access-token='DO_NOT_RETAIN'", '--password "DO_NOT_RETAIN words"', "--authorization DO_NOT_RETAIN",
  "--cookie DO_NOT_RETAIN", "--session DO_NOT_RETAIN", "note: token=DO_NOT_RETAIN", "--note --token DO_NOT_RETAIN",
  'password="first\\\"DO_NOT_RETAIN"', 'password="first\nDO_NOT_RETAIN"', "password=`DO_NOT_RETAIN`",
  '--password "first\\\"DO_NOT_RETAIN"', '--password "first\nDO_NOT_RETAIN"']) {
  test("redacts assignment, bearer or CLI secret: " + text.split(/[= :]/)[0], () => {
    assert.doesNotMatch(redactHistory(text), /DO_NOT_RETAIN/); assert.match(redactHistory(text), /hidden/);
  });
}
for (const key of ["123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef", "AIzaABCDEFGHIJKLMNOPQRSTUVWXYZabcdef", "sk-abcdefghijklmnopqrstuvwx",
  "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef", "github_pat_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef", "xoxb-1234567890-abcdefghijklm",
  "xoxa-1234567890-abcdefghijklm", "xoxp-1234567890-abcdefghijklm", "xoxr-1234567890-abcdefghijklm", "xoxs-1234567890-abcdefghijklm", "AKIAABCDEFGHIJKLMNOP"]) {
  test("redacts credential family " + key.slice(0, 5), () => {
    assert.equal(redactHistory("before " + key + " after"), "before [credential hidden] after");
  });
}
for (const type of ["", "RSA ", "EC ", "OPENSSH ", "ENCRYPTED "]) test("redacts PEM private keys " + type, () => {
  assert.equal(redactHistory(`before\n-----BEGIN ${type}PRIVATE KEY-----\nDO_NOT_RETAIN\n-----END ${type}PRIVATE KEY-----\nafter`), "before\n[credential hidden]\nafter");
  assert.equal(redactHistory(`-----BEGIN ${type}PRIVATE KEY-----\nDO_NOT_RETAIN`), "[credential hidden]");
  assert.match(redactHistory("-----BEGIN PUBLIC KEY-----\npublic\n-----END PUBLIC KEY-----"), /public/);
});
test("redaction is idempotent, including adjacent fields and URLs", () => {
  const input = 'token=AAA password=BBB --secret CCC https://a:pass@x/?token=DDD&key=EEE Authorization: Bearer FFF';
  const first = redactHistory(input); assert.doesNotMatch(first, /AAA|BBB|CCC|DDD|EEE|FFF/); assert.equal(redactHistory(first), first);
});

test("whitelist is checked at cwd, history directory and canonical targets", t => {
  const h = fixture(t), output = logs(t);
  appendHistory({ ...h.options, allowedRoots: [h.directory] }, h.entry);
  safeFailure(output); assert.equal(existsSync(h.directory), false);
});
test("state file inside default cwd is rejected before mkdir", t => {
  const h = fixture(t), output = logs(t);
  appendHistory({ ...h.options, stateFile: resolve(h.cwd, "state.json") }, h.entry);
  safeFailure(output); assert.equal(existsSync(h.directory), false); assert.deepEqual(h.search("x", { ...h.options, stateFile: resolve(h.cwd, "state.json") }).matches, []);
});
test("symlinked state targets inside cwd also violate isolation", t => {
  const h = fixture(t), output = logs(t), state = resolve(h.cwd, "state.json"); writeFileSync(state, "private");
  const link = resolve(h.root, "state-link"); symlinkSync(state, link);
  appendHistory({ ...h.options, stateFile: link }, h.entry); safeFailure(output); assert.equal(existsSync(h.directory), false);
});
for (const name of [".ssh/work", ".aws/work", ".config/wanda/work", ".config/agy-telegram-bot/work", ".wanda/state/work", ".env/work", "credentials.json/work", "state.json.backup/work"]) {
  test("checks sensitive and state-prefix paths at every ancestor: " + name, t => {
    const h = fixture(t), cwd = resolve(h.root, name), output = logs(t); mkdirSync(cwd, { recursive: true });
    const options = { ...h.options, defaultCwd: cwd, allowedRoots: [h.root], stateFile: resolve(h.root, "state.json") };
    appendHistory(options, h.entry); safeFailure(output); assert.equal(existsSync(resolve(cwd, "history")), false); assert.deepEqual(h.search("x", options).matches, []);
  });
}
test("canonical sensitive ancestors cannot be hidden behind an innocent cwd symlink", t => {
  const h = fixture(t), target = resolve(h.root, ".ssh", "work"), alias = resolve(h.root, "alias"), output = logs(t);
  mkdirSync(target, { recursive: true }); symlinkSync(target, alias);
  appendHistory({ ...h.options, defaultCwd: alias, allowedRoots: [h.root] }, h.entry); safeFailure(output);
  assert.equal(existsSync(resolve(target, "history")), false);
});
test("safe cwd and allowed-root aliases resolve canonically", t => {
  const h = fixture(t), alias = resolve(h.root, "alias"); symlinkSync(h.cwd, alias);
  appendHistory({ ...h.options, defaultCwd: alias, allowedRoots: [alias] }, h.entry); assert.equal(h.rows().length, 1);
});
for (const inside of [true, false]) test("history directory symlinks are rejected even if target is allowed: " + inside, t => {
  const h = fixture(t), target = resolve(inside ? h.cwd : h.root, "elsewhere"), output = logs(t);
  mkdirSync(target); symlinkSync(target, h.directory);
  h.append(); safeFailure(output); assert.deepEqual(fs.readdirSync(target), []); assert.deepEqual(h.search("hello").matches, []);
});
for (const kind of ["symlink", "hardlink", "directory", "fifo"] as const) test("rejects nonregular or aliased archive file: " + kind, t => {
  const h = fixture(t), output = logs(t), target = resolve(h.root, "private"); mkdirSync(h.directory); writeFileSync(target, "private");
  if (kind === "symlink") symlinkSync(target, h.path);
  if (kind === "hardlink") linkSync(target, h.path);
  if (kind === "directory") mkdirSync(h.path);
  if (kind === "fifo") execFileSync("mkfifo", [h.path]);
  h.append(); safeFailure(output); assert.equal(readFileSync(target, "utf8"), "private"); assert.deepEqual(h.search("private").matches, []);
});
for (const kind of ["symlink", "regular", "directory", "fifo", "parent-symlink", "parent-regular"] as const) {
  test("append checks descriptors and catches file/parent replacement races: " + kind, t => {
    const h = fixture(t); h.append(); const output = logs(t), open = fs.openSync;
    const outside = resolve(h.root, "outside"); mkdirSync(outside); writeFileSync(resolve(outside, "2026-02.jsonl"), "private");
    mockFs(t, "openSync", ((path: fs.PathLike, flags: number, mode?: fs.Mode) => {
      if (path === h.path) {
        assert.ok(flags & fs.constants.O_WRONLY); assert.ok(flags & fs.constants.O_CREAT); assert.ok(flags & fs.constants.O_APPEND);
        assert.ok(flags & fs.constants.O_NOFOLLOW); assert.ok(flags & fs.constants.O_NONBLOCK); assert.equal(mode, 0o600);
        if (kind.startsWith("parent-")) {
          renameSync(h.directory, h.directory + "-old");
          if (kind === "parent-symlink") symlinkSync(outside, h.directory);
          else { mkdirSync(h.directory); writeFileSync(h.path, "replacement"); }
        } else {
          renameSync(h.path, h.path + "-old");
          if (kind === "symlink") symlinkSync(resolve(outside, "2026-02.jsonl"), h.path);
          if (kind === "regular") writeFileSync(h.path, "replacement");
          if (kind === "directory") mkdirSync(h.path);
          if (kind === "fifo") execFileSync("mkfifo", [h.path]);
        }
      }
      return open(path, flags, mode);
    }) as typeof fs.openSync);
    h.append({ text: "MUST_NOT_WRITE" }); safeFailure(output);
    assert.equal(readFileSync(resolve(outside, "2026-02.jsonl"), "utf8"), "private");
    if (kind === "regular" || kind === "parent-regular") assert.equal(readFileSync(h.path, "utf8"), "replacement");
  });
}
test("write errors are swallowed, log no paths/content and close every opened descriptor", t => {
  const h = fixture(t), output = logs(t), open = fs.openSync, opened: number[] = [];
  mockFs(t, "openSync", ((path: fs.PathLike, flags: number, mode?: fs.Mode) => { const fd = open(path, flags, mode); opened.push(fd); return fd; }) as typeof fs.openSync);
  mockFs(t, "writeSync", (() => { throw new Error(h.root + " SECRET"); }) as typeof fs.writeSync);
  assert.doesNotThrow(() => h.append()); safeFailure(output); assert.equal(opened.length, 2);
  for (const fd of opened) assert.throws(() => fs.fstatSync(fd));
});
test("short append is diagnosed once without retry or tail repair", t => {
  const h = fixture(t), output = logs(t), write = fs.writeSync;
  let attempts = 0;
  mockFs(t, "writeSync", ((fd: number, data: Buffer) => {
    attempts++; return write(fd, data, 0, 12);
  }) as typeof fs.writeSync);
  h.append({ text: "incomplete event" });
  assert.equal(attempts, 1); safeFailure(output);
  const fragment = readFileSync(h.path);
  assert.equal(fragment.length, 12); assert.deepEqual(h.search("incomplete").matches, []);
  assert.deepEqual(readFileSync(h.path), fragment);
  t.mock.restoreAll(); syncBuiltinESMExports();
  h.append({ text: "joined to broken tail" }); h.append({ text: "later complete event" });
  assert.deepEqual(readFileSync(h.path).subarray(0, 12), fragment);
  assert.deepEqual(h.search("joined").matches, []);
  assert.equal(h.search("later complete").matches.length, 1);
});
test("even a logging failure cannot escape appendHistory", t => {
  const h = fixture(t); t.mock.method(console, "log", () => { throw new Error("broken log sink"); });
  assert.doesNotThrow(() => appendHistory({ ...h.options, now: new Date(NaN) }, h.entry));
});
test("invalid date is safely logged before any archive creation", t => {
  const h = fixture(t), output = logs(t); appendHistory({ ...h.options, now: new Date(NaN) }, h.entry); safeFailure(output); assert.equal(existsSync(h.directory), false);
});

test("search parses usage, month selection, case-insensitive literals, and regex", t => {
  const h = fixture(t); h.put("2026-02.jsonl", record("Hello world a.b /path 中文")); h.put("2026-01.jsonl", record("hello previous"));
  for (const query of ["", " \n", "2026-02", "2026-00 hello", "2026-13 hello"]) assert.equal(searchHistory(h.options, query).kind, "usage");
  assert.equal(h.search("HELLO").matches.length, 2); assert.equal(h.search("2026-02 hELLo").matches.length, 1);
  assert.equal(h.search("x".repeat(121)).matches.length, 0);
  assert.equal(h.search("中文").matches.length, 1); assert.equal(h.search("a.b").matches.length, 1); assert.equal(h.search("a*b").matches.length, 0);
  assert.equal(h.search("/HELLO.*world/").matches.length, 1); assert.equal(h.search("/HELLO/i").matches.length, 2);
  assert.equal(h.search("/a\\.b/").matches.length, 1); assert.equal(h.search("/(hello|world)/").matches.length, 2);
  assert.equal(h.search("/(?:hello|world)/").matches.length, 2);
  assert.equal(existsSync(resolve(h.cwd, "other")), false);
});
for (const query of ["/(/", "/hello/g", "/hello/I", "/missing", "/(a+)+$/", "/(a|aa)+$/", "/(a*)*/", "/(?:a{1,3}){2}/", "/a+a+$/", "/a{10000}/", "/(?=hello)/", "/(a)\\1/", "/a++/", "/" + "a".repeat(121) + "/"]) {
  test("invalid or potentially pathological regex rejected: " + query.slice(0, 35), t => {
    const h = fixture(t); assert.equal(searchHistory(h.options, query).kind, "invalid-regex"); assert.equal(existsSync(h.directory), false);
  });
}
test("search ignores malformed JSON, wrong schemas and unsafe/non-month filenames", t => {
  const h = fixture(t);
  h.put("2026-02.jsonl", 'not JSON\nnull\n[]\n{}\n' + record("needle", { role: "tool" as never }) + record("needle", { ts: "not-a-date" }) + record("needle", { threadId: "x" as never }) + record("real needle"));
  for (const file of ["2026-13.jsonl", "2026-2.jsonl", "notes.jsonl", "2026-02.jsonl.bak", "sub/2026-03.jsonl"]) h.put(file, record("needle"));
  mkdirSync(resolve(h.directory, "2026-04.jsonl"));
  const outside = resolve(h.root, "outside"); writeFileSync(outside, record("needle")); symlinkSync(outside, resolve(h.directory, "2026-05.jsonl"));
  const result = h.search("needle"); assert.equal(result.matches.length, 1); assert.equal(result.matches[0]!.line, 8);
  assert.equal(result.matches[0]!.excerpt, "real needle"); assert.equal(result.budgetReached, false);
});
test("legacy v1 and v2 rows coexist without inventing v1 provenance or rewriting the source", t => {
  const h = fixture(t);
  h.put("2026-01.jsonl", record("needle unversioned") + record("needle explicit v1", { v: 1 }));
  h.append({ text: "needle v2", origin: "memory_consolidation" });
  const before = readFileSync(resolve(h.directory, "2026-01.jsonl"));
  const hits = h.search("needle").matches;
  assert.equal(hits.length, 3); assert.equal(hits[0]!.v, 2); assert.equal(hits[0]!.origin, "memory_consolidation");
  assert.ok(hits[0]!.id);
  for (const hit of hits.slice(1)) for (const field of ["v", "id", "origin"]) assert.equal(field in hit, false);
  assert.deepEqual(readFileSync(resolve(h.directory, "2026-01.jsonl")), before);
});
for (const fields of [
  { v: 2 }, { v: 2, id: "event", origin: "invalid" }, { v: 2, id: "", origin: "interactive" },
  { v: 2, id: 42, origin: "interactive" }, { v: 2, id: "x".repeat(129), origin: "interactive" },
  { v: 2, id: "bad\nidentifier", origin: "interactive" }, { v: 3, id: "event", origin: "interactive" },
  { origin: "review" }, { v: 1, id: "mixed" },
]) test("invalid version/source metadata is a context barrier: " + JSON.stringify(fields), t => {
  const h = fixture(t);
  h.put("2026-02.jsonl", record("old answer", { role: "assistant" }) +
    record("malformed needle", fields as never) + record("valid needle"));
  const before = readFileSync(h.path), hits = h.search("needle").matches;
  assert.equal(hits.length, 1); assert.equal(hits[0]!.contextExcerpt, undefined);
  assert.deepEqual(readFileSync(h.path), before);
});
for (const tail of [record("tail needle", { role: "assistant" }).trimEnd(), '{"text":"broken needle', '{"text":"中'])
  test("unterminated tails are ignored even when valid JSON: " + tail.slice(0, 25), t => {
    const h = fixture(t); h.put("2026-02.jsonl", record("complete needle") + tail);
    const before = readFileSync(h.path), hits = h.search("needle").matches;
    assert.equal(hits.length, 1); assert.equal(hits[0]!.excerpt, "complete needle");
    assert.equal(hits[0]!.contextExcerpt, undefined); assert.deepEqual(readFileSync(h.path), before);
  });
test("a tail completed during a bounded read is visible only on the next search", t => {
  const h = fixture(t), tail = record("tail needle", { role: "assistant" }).trimEnd();
  h.put("2026-02.jsonl", record("question") + tail);
  const read = fs.readSync; let appended = false;
  mockFs(t, "readSync", ((...args: Parameters<typeof fs.readSync>) => {
    const count = (read as (...args: Parameters<typeof fs.readSync>) => number)(...args);
    if (!appended) { appended = true; fs.appendFileSync(h.path, "\n"); }
    return count;
  }) as typeof fs.readSync);
  assert.deepEqual(h.search("needle").matches, []);
  const hit = h.search("needle").matches[0]!;
  assert.equal(hit.excerpt, "tail needle"); assert.equal(hit.contextExcerpt, "question");
});
test("search never creates missing directories and emits no filesystem errors", t => {
  const h = fixture(t), output = logs(t); assert.deepEqual(h.search("anything").matches, []); assert.equal(existsSync(h.directory), false); assert.deepEqual(output, []);
});
test("newest month and line ordering, eight-hit limit and hasMore are deterministic", t => {
  const h = fixture(t); h.put("2026-02.jsonl", Array.from({ length: 8 }, (_, i) => record("needle " + i)).join(""));
  let result = h.search("needle"); assert.equal(result.matches.length, MAX_HISTORY_MATCHES); assert.equal(result.hasMore, false);
  assert.deepEqual(result.matches.map(hit => hit.excerpt), Array.from({ length: 8 }, (_, i) => "needle " + (7 - i)));
  h.put("2026-01.jsonl", record("needle older", { ts: "2027-01-01T00:00:00Z" }));
  result = h.search("needle"); assert.equal(result.hasMore, true); assert.equal(result.budgetReached, false); assert.equal(result.matches[0]!.excerpt, "needle 7");
});
test("excerpt surrounds late matches, is Unicode-safe and search redacts hand-edited archives", t => {
  const h = fixture(t); h.put("2026-02.jsonl", record("😀".repeat(500) + "needle" + "中".repeat(500) + " token=DO_NOT_RETAIN"));
  const hit = h.search("needle").matches[0]!; assert.match(hit.excerpt, /needle/); assert.ok(Array.from(hit.excerpt).length <= 202); assert.equal(hit.excerpt.isWellFormed(), true);
  assert.equal(h.search("DO_NOT_RETAIN").matches.length, 0);
});
test("neighbor context: users prefer following assistants; assistants prefer preceding users", t => {
  const h = fixture(t); h.put("2026-02.jsonl", record("old assistant", { role: "assistant", sessionId: "s" }) +
    record("needle user", { sessionId: "s", threadId: 42 }) + record("needle assistant", { role: "assistant", sessionId: "s", kind: "async" }) + record("later user", { sessionId: "s" }));
  const hits = h.search("needle").matches;
  assert.equal(hits[0]!.contextRole, "user"); assert.equal(hits[0]!.contextExcerpt, "needle user"); assert.equal(hits[0]!.kind, "async");
  assert.equal(hits[1]!.contextRole, "assistant"); assert.equal(hits[1]!.contextExcerpt, "needle assistant"); assert.equal(hits[1]!.threadId, 42);
});
test("neighbor fallback, no-session chatKey scoping, and 100-character context cap", t => {
  const h = fixture(t); h.put("2026-02.jsonl", record("reply " + "😀".repeat(200), { role: "assistant" }) + record("needle"));
  const hit = h.search("needle").matches[0]!; assert.equal(hit.contextRole, "assistant"); assert.ok(Array.from(hit.contextExcerpt!).length <= 102); assert.equal(hit.contextExcerpt!.isWellFormed(), true);
});
for (const variant of ["other-session", "other-chat", "mixed-session", "same-role", "invalid-between", "nonadjacent"] as const) {
  test("context never crosses unrelated or nonadjacent rows: " + variant, t => {
    const h = fixture(t); let before = record("context", { role: "assistant", ...(variant === "other-session" ? { sessionId: "old" } : {}), ...(variant === "other-chat" ? { chatKey: "2" } : {}) });
    if (variant === "same-role") before = record("context");
    if (variant === "invalid-between") before += "invalid JSON\n";
    if (variant === "nonadjacent") before += record("intervening");
    h.put("2026-02.jsonl", before + record("needle", variant === "other-session" || variant === "mixed-session" ? { sessionId: "new" } : {}));
    assert.equal(h.search("needle").matches[0]!.contextExcerpt, undefined);
  });
}
test("context never crosses a month boundary", t => {
  const h = fixture(t); h.put("2026-01.jsonl", record("question", { sessionId: "s" })); h.put("2026-02.jsonl", record("needle answer", { role: "assistant", sessionId: "s" }));
  assert.equal(h.search("needle").matches[0]!.contextExcerpt, undefined);
});
test("context skips interleaved sessions and chats to find the nearest conversation neighbor", t => {
  const h = fixture(t);
  h.put("2026-02.jsonl", record("question", { sessionId: "s" }) + record("unrelated", { sessionId: "other" }) +
    record("needle answer", { role: "assistant", sessionId: "s" }) + record("chat question", { chatKey: "2" }) +
    record("unrelated chat", { chatKey: "3" }) + record("needle chat answer", { role: "assistant", chatKey: "2" }));
  const hits = h.search("needle").matches;
  assert.equal(hits[0]!.contextExcerpt, "chat question"); assert.equal(hits[1]!.contextExcerpt, "question");
});
test("lexical cwd paths outside allowed roots are rejected even with safe canonical targets", t => {
  const h = fixture(t), alias = resolve(h.root, "unapproved-alias"), output = logs(t); symlinkSync(h.cwd, alias);
  appendHistory({ ...h.options, defaultCwd: alias }, h.entry); safeFailure(output); assert.equal(existsSync(h.directory), false);
});
test("24-file budget scans only the newest regular archive files", t => {
  const h = fixture(t), open = fs.openSync; let opened = 0;
  for (let i = 0; i < 25; i++) {
    const date = new Date(2024, i, 1), month = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
    h.put(month + ".jsonl", record(i === 0 ? "excluded oldest" : "other"));
  }
  mockFs(t, "openSync", ((path: fs.PathLike, flags: number, mode?: fs.Mode) => { opened++; assert.ok(flags & fs.constants.O_NOFOLLOW); assert.ok(flags & fs.constants.O_NONBLOCK); return open(path, flags, mode); }) as typeof fs.openSync);
  const result = h.search("oldest"); assert.equal(opened, MAX_HISTORY_FILES); assert.equal(result.budgetReached, true); assert.equal(result.hasMore, false); assert.deepEqual(result.matches, []);
  const selected = h.search("2024-01 oldest"); assert.equal(selected.matches.length, 1); assert.equal(selected.budgetReached, false);
});
test("20MiB budget reads a bounded newest tail and does not parse its initial fragment", t => {
  const h = fixture(t), read = fs.readSync; let bytes = 0;
  // A single oversized line followed by a valid newest row; only the latter is searchable.
  h.put("2026-02.jsonl", "x".repeat(MAX_HISTORY_BYTES + 200) + "\n" + record("newest needle"));
  h.put("2026-01.jsonl", record("old needle"));
  mockFs(t, "readSync", ((...args: Parameters<typeof fs.readSync>) => { const count = (read as (...args: Parameters<typeof fs.readSync>) => number)(...args); bytes += count; return count; }) as typeof fs.readSync);
  const result = h.search("needle"); assert.equal(bytes, MAX_HISTORY_BYTES); assert.equal(result.budgetReached, true); assert.equal(result.hasMore, false);
  assert.equal(result.matches.length, 1); assert.equal(result.matches[0]!.excerpt, "newest needle"); assert.equal(result.matches[0]!.line, undefined);
});
test("byte budget is shared across files, not applied independently", t => {
  const h = fixture(t), read = fs.readSync; let bytes = 0;
  for (const name of ["2026-01.jsonl", "2026-02.jsonl"]) h.put(name, "x".repeat(MAX_HISTORY_BYTES / 2 + 100) + "\n" + record("needle " + name));
  mockFs(t, "readSync", ((...args: Parameters<typeof fs.readSync>) => { const count = (read as (...args: Parameters<typeof fs.readSync>) => number)(...args); bytes += count; return count; }) as typeof fs.readSync);
  const result = h.search("needle"); assert.equal(bytes, MAX_HISTORY_BYTES); assert.equal(result.budgetReached, true); assert.equal(result.matches.length, 2);
});
for (const kind of ["symlink", "regular", "parent"] as const) test("search rejects raced-in file or ancestor replacements", t => {
  const h = fixture(t); h.put("2026-02.jsonl", record("needle original")); const open = fs.openSync;
  const outside = resolve(h.root, "outside"); mkdirSync(outside); writeFileSync(resolve(outside, "2026-02.jsonl"), record("needle private"));
  mockFs(t, "openSync", ((path: fs.PathLike, flags: number, mode?: fs.Mode) => {
    if (path === h.path) {
      if (kind === "parent") { renameSync(h.directory, h.directory + "-old"); symlinkSync(outside, h.directory); }
      else { renameSync(h.path, h.path + "-old"); if (kind === "symlink") symlinkSync(resolve(outside, "2026-02.jsonl"), h.path); else writeFileSync(h.path, record("needle replacement")); }
    }
    return open(path, flags, mode);
  }) as typeof fs.openSync);
  assert.deepEqual(h.search("needle").matches, []);
});
test("search read failures close descriptors and return a quiet empty result", t => {
  const h = fixture(t); h.put("2026-02.jsonl", record("needle")); const open = fs.openSync, output = logs(t), descriptors: number[] = [];
  mockFs(t, "openSync", ((path: fs.PathLike, flags: number, mode?: fs.Mode) => { const fd = open(path, flags, mode); descriptors.push(fd); return fd; }) as typeof fs.openSync);
  mockFs(t, "readSync", (() => { throw new Error(h.root + " private"); }) as typeof fs.readSync);
  assert.deepEqual(h.search("needle").matches, []); assert.deepEqual(output, []); for (const fd of descriptors) assert.throws(() => fs.fstatSync(fd));
});
test("multi-term searchHistory prefers strict AND and falls back to ranked OR with context and limit", t => {
  const h = fixture(t);
  h.put("2026-02.jsonl",
    record("reply for single", { role: "assistant", sessionId: "s1" }) +
    record("alpha only oldest", { role: "user", sessionId: "s1" }) +
    record("alpha beta pair", { role: "user", sessionId: "s2" }) +
    record("answer for pair", { role: "assistant", sessionId: "s2" }) +
    record("beta only newer", { role: "user", sessionId: "s3" }) +
    record("beta alpha reversed", { role: "user", sessionId: "s4" })
  );
  // Strict AND matches regardless of word order, no relaxed flag.
  const strict = h.search("alpha beta");
  assert.equal("relaxed" in strict, false);
  assert.deepEqual(strict.matches.map(m => m.excerpt), ["beta alpha reversed", "alpha beta pair"]);

  // Zero strict AND hits -> relaxed OR ranked by matched count desc then scan reverse order, preserving neighbor context.
  const relaxed = h.search("alpha beta missing");
  assert.equal(relaxed.relaxed, true);
  assert.equal(relaxed.hasMore, false);
  assert.deepEqual(relaxed.matches.map(m => m.excerpt), [
    "beta alpha reversed",
    "alpha beta pair",
    "beta only newer",
    "alpha only oldest",
  ]);
  assert.equal(relaxed.matches[1]!.contextRole, "assistant");
  assert.equal(relaxed.matches[1]!.contextExcerpt, "answer for pair");
  assert.equal(relaxed.matches[3]!.contextRole, "assistant");
  assert.equal(relaxed.matches[3]!.contextExcerpt, "reply for single");

  // Month filter works with relaxed OR.
  h.put("2026-01.jsonl", record("alpha old month"));
  const monthRelaxed = h.search("2026-01 alpha missing");
  assert.equal(monthRelaxed.relaxed, true);
  assert.deepEqual(monthRelaxed.matches.map(m => m.excerpt), ["alpha old month"]);

  // Regex, single term, deduplicated single term, and total-miss never set relaxed.
  for (const q of ["/alpha.*missing/", "missing", "missing missing", "missing1 missing2"]) {
    const res = h.search(q);
    assert.equal(res.matches.length, 0);
    assert.equal("relaxed" in res, false);
  }

  // Enforces MAX_HISTORY_MATCHES and sets hasMore on relaxed overflow.
  const h2 = fixture(t);
  h2.put("2026-02.jsonl", Array.from({ length: MAX_HISTORY_MATCHES + 2 }, (_, i) => record(`alpha item-${i}`)).join(""));
  const capped = h2.search("alpha missing");
  assert.equal(capped.relaxed, true);
  assert.equal(capped.matches.length, MAX_HISTORY_MATCHES);
  assert.equal(capped.hasMore, true);
  assert.equal(capped.matches[0]!.excerpt, `alpha item-${MAX_HISTORY_MATCHES + 1}`);
});
