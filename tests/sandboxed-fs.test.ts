import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs, { existsSync, linkSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { sandboxedRead, sandboxedWrite, sandboxedEdit, sandboxedList, sandboxedSearch, SandboxedFsError } from "../src/core/sandboxed-fs.js";
import { hash } from "../src/core/canonical-hash.js";
import * as api from "../src/core-runtime.js";
import { isSensitivePath } from "../src/policy/sensitive-paths.js";
import { isProtectedStatePath, protectedStatePaths } from "../src/policy/state-paths.js";
import { workspaceFixture, writeNote } from "./fixture-helpers.js";

function setup(t: TestContext) {
  const { root, cwd } = workspaceFixture(t), path = (name: string) => resolve(cwd, name);
  const state = protectedStatePaths(path("state.json"));
  const policy = { allowedRoots: [cwd], deniedPaths: ["MEMORY.md", "memory", "history"].map(path),
    readOnlyPaths: [path("docs"), path("fixed.md")], isSensitivePath, isProtectedStatePath: (p: string) => isProtectedStatePath(p, state) };
  return { root, cwd, path, policy };
}
const blocked = (code: SandboxedFsError["code"]) => (error: unknown) => error instanceof SandboxedFsError && error.code === code && error.message === code;

test("relative and absolute containment, non-following parent creation and link/device rejection", t => {
  const { root, cwd, path, policy } = setup(t);
  const outside = writeNote(root, "outside", "hidden");
  symlinkSync(root, path("link")); symlinkSync(outside, path("alias")); linkSync(outside, path("hard"));
  execFileSync("mkfifo", [path("pipe")]);
  for (const [target, code] of [["../outside", "outside_roots"], [outside, "outside_roots"], ["nul\0x", "invalid_path"],
    ["link/outside", "symlink"], ["alias", "symlink"], ["hard", "hardlink"], ["pipe", "not_file"], [cwd, "not_file"]] as const) {
    assert.throws(() => sandboxedRead(target, policy), blocked(code));
    assert.throws(() => sandboxedWrite(target, "no", policy), blocked(code));
  }
  assert.throws(() => sandboxedRead("/dev/null", { allowedRoots: ["/dev"] }), SandboxedFsError);
  assert.throws(() => sandboxedWrite("link/new/leaf", "x", policy), blocked("symlink"));
  assert.equal(existsSync(resolve(root, "new")), false);
  assert.throws(() => sandboxedList("link", policy), blocked("symlink"));
  assert.throws(() => sandboxedSearch("link", "hidden", policy), blocked("symlink"));
  assert.deepEqual(sandboxedList(".", policy), []); assert.deepEqual(sandboxedSearch(".", "hidden", policy), []);
  assert.equal(readFileSync(outside, "utf8"), "hidden");
});

test("policy filters exact files, descendants, sensitive and protected state paths in every operation", t => {
  const { cwd, policy, path } = setup(t);
  for (const name of ["MEMORY.md", "memory/topic", "history/chat", ".env", ".ssh/id_rsa", "state.json", "state.json.tmp-x", "memory-backups/x"]) {
    writeNote(cwd, name, "hidden");
    for (const action of [() => sandboxedRead(name, policy), () => sandboxedWrite(name, "x", policy),
      () => sandboxedEdit(name, { oldText: "hidden", newText: "x" }, policy), () => sandboxedList(name, policy),
      () => sandboxedSearch(name, "hidden", policy)]) assert.throws(action, blocked("denied_path"));
  }
  assert.deepEqual(sandboxedList(".", policy, { depth: 4 }), []);
  assert.deepEqual(sandboxedSearch(".", "hidden", policy), []);
  for (const name of ["docs/a", "fixed.md"]) {
    writeNote(cwd, name, "ok"); assert.equal(sandboxedRead(name, policy).content, "ok");
    assert.throws(() => sandboxedWrite(name, "x", policy), blocked("read_only"));
    assert.throws(() => sandboxedEdit(name, { oldText: "ok", newText: "x" }, policy), blocked("read_only"));
  }
  assert.throws(() => sandboxedWrite("docs/new/note", "no", policy), blocked("read_only"));
  assert.ok(!existsSync(path("docs/new")));
  sandboxedWrite("docs-public/a", "ok", policy); sandboxedWrite("memory2", "ok", policy);
});

test("wanda/core file operations enforce shared sensitive and state policy in addition to caller checks", t => {
  const { cwd, path } = setup(t);
  const basic = { allowedRoots: [cwd] };
  const strict = { ...basic, stateFile: path("private.json"), isSensitivePath: (p: string) => p === path("custom"),
    isProtectedStatePath: (p: string) => p === path("extra") };
  for (const name of [".env", ".ssh/id_rsa", "custom", "extra", "private.json", "private.json-wal"]) {
    writeNote(cwd, name, "needle");
    if (name.startsWith(".")) assert.throws(() => api.sandboxedRead(name, basic), blocked("denied_path"));
    assert.throws(() => api.sandboxedRead(name, strict), blocked("denied_path"));
    assert.throws(() => api.sandboxedWrite(name, "x", strict), blocked("denied_path"));
    assert.throws(() => api.sandboxedEdit(name, { oldText: "needle", newText: "x" }, strict), blocked("denied_path"));
  }
  assert.deepEqual(api.sandboxedList(".", strict, { depth: 3 }), []);
  assert.deepEqual(api.sandboxedSearch(".", "needle", strict), []);
});

test("state suffixes and descendants follow macOS case and Unicode aliases", t => {
  const { cwd, path } = setup(t);
  const stateFile = writeNote(cwd, "AGENTS.md", "private"), states = protectedStatePaths(stateFile);
  const name = process.platform === "darwin" ? "agents.md" : "AGENTS.md";
  for (const suffix of ["", "/child", ".tmp", ".lock", "-wal", "-shm", "-journal"]) {
    assert.ok(isProtectedStatePath(path(name + suffix), states));
    if (process.platform === "darwin") assert.ok(isProtectedStatePath(path("cafe\u0301" + suffix.toUpperCase()), [path("CAFÉ")]));
  }
  const policy = { allowedRoots: [cwd], stateFile };
  assert.throws(() => api.sandboxedRead(name, policy), blocked("denied_path"));
  assert.throws(() => api.sandboxedWrite(name, "no", policy), blocked("denied_path"));
  assert.equal(readFileSync(stateFile, "utf8"), "private");
});

test("explicit lock directories must be private, owned directories rather than links", t => {
  const { root, cwd } = setup(t), lockDir = resolve(root, "locks"), alias = resolve(root, "alias");
  const policy = { allowedRoots: [cwd], lockDir };
  sandboxedWrite("shared", "initial", policy);
  const stat = fs.lstatSync(lockDir);
  assert.equal(stat.mode & 0o777, 0o700);
  assert.equal(stat.uid, process.getuid?.());
  symlinkSync(lockDir, alias);
  assert.throws(() => sandboxedWrite("shared", "linked", { ...policy, lockDir: alias }), blocked("denied_path"));
  fs.chmodSync(lockDir, 0o750);
  assert.throws(() => sandboxedWrite("shared", "public", policy), blocked("denied_path"));
  assert.equal(readFileSync(resolve(cwd, "shared"), "utf8"), "initial");
});

for (const separateTemp of [false, true]) test(`two processes editing the same baseline cannot both publish (separate TMPDIR: ${separateTemp})`, t => {
  const { cwd, root, path } = setup(t), policy = { allowedRoots: [cwd] };
  const env = separateTemp ? { ...process.env, TMPDIR: root } : process.env;
  const target = writeNote(cwd, "shared", "one;two");
  const rename = fs.renameSync;
  let competitor = "";
  // Run B after A's final stat check, while A is still inside publication.
  t.mock.method(fs, "renameSync", (from: string, to: string) => {
    if (to === target && !competitor) competitor = execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import { sandboxedEdit } from "./src/core/sandboxed-fs.ts";
      try { sandboxedEdit("shared", { oldText: "two", newText: "B" }, JSON.parse(process.argv[1])); console.log("published"); }
      catch (error) { console.log(error.code); }
    `, JSON.stringify(policy)], { env, timeout: 10000, encoding: "utf8" }).trim();
    rename(from, to);
  });
  sandboxedEdit("shared", { oldText: "one", newText: "A" }, policy);
  assert.equal(competitor, "edit_conflict");
  assert.equal(readFileSync(path("shared"), "utf8"), "A;two");
  assert.deepEqual(fs.readdirSync(cwd), ["shared"]);
  sandboxedEdit("shared", { oldText: "two", newText: "B" }, policy);
  assert.equal(readFileSync(target, "utf8"), "A;B");
});

test("bounded UTF-8 reads, private atomic creation, literal edits and concurrent replacement checks", t => {
  const { cwd, policy, path } = setup(t);
  const name = "a/b/c";
  const { stat } = sandboxedWrite(name, "one\ntwo\ntwo", policy, { createOnly: true });
  assert.equal(statSync(path(name)).mode & 0o777, 0o600);
  assert.throws(() => sandboxedWrite(name, "no", policy, { createOnly: true }), blocked("edit_conflict"));
  assert.equal(sandboxedRead(name, policy, { offset: 1, limit: 1 }).content, "two");
  for (const oldText of ["zero", "two", ""]) assert.throws(() => sandboxedEdit(name, { oldText, newText: "x" }, policy), blocked("edit_conflict"));
  assert.equal(sandboxedEdit(name, { oldText: "two", newText: "$&", replaceAll: true }, policy).replacements, 2);
  assert.equal(sandboxedRead(name, policy).content, "one\n$&\n$&");
  assert.throws(() => sandboxedWrite(name, "stale", policy, { expectedStat: stat }), blocked("edit_conflict"));
  // Change the destination after staging the edit but before publication.
  const sync = fs.fsyncSync;
  t.mock.method(fs, "fsyncSync", (fd: number) => {
    sync(fd);
    if (fs.fstatSync(fd).size === Buffer.byteLength("x\n$&\n$&")) writeFileSync(path(name), "manual change");
  });
  assert.throws(() => sandboxedEdit(name, { oldText: "one", newText: "x" }, policy),
    { code: "edit_conflict", details: { reason: "concurrent_change" } });
  assert.equal(sandboxedRead(name, policy).content, "manual change");
  writeNote(cwd, "binary", "abc\0"); writeNote(cwd, "invalid", Buffer.from([255]));
  for (const binary of ["binary", "invalid"]) assert.throws(() => sandboxedRead(binary, policy), blocked("binary_file"));
  assert.equal(sandboxedRead("binary", policy, { rejectBinary: false }).content, "abc\0");
  assert.throws(() => sandboxedRead(name, { ...policy, maxReadBytes: 3 }), blocked("size_limit"));
  assert.throws(() => sandboxedWrite(name, "中文", { ...policy, maxWriteBytes: 4 }), blocked("size_limit"));
});

test("read versions cover every raw byte before slicing, UTF-8 decoding and redaction", t => {
  const { cwd, policy } = setup(t);
  const text = "\ufefffirst\r\n-----BEGIN PRIVATE KEY-----\nbody\n-----END PRIVATE KEY-----\nlast";
  writeNote(cwd, "note", text);
  const result = sandboxedRead("note", policy, { offset: 2, limit: 1, redactSecrets: true });
  assert.equal(result.content, "[credential hidden]");
  assert.equal(result.version, hash(text));
  assert.equal(sandboxedRead("note", policy).version, result.version);
  const data = Buffer.from([0, 0xff, 0xc0]);
  writeNote(cwd, "binary", data);
  assert.equal(sandboxedRead("binary", policy, { rejectBinary: false }).version, hash(data));
});

test("edit diagnostics use only full-document redaction with original line numbers", t => {
  const { cwd, policy } = setup(t);
  writeNote(cwd, "note", "# Heading\n-----BEGIN PRIVATE KEY-----\nneedle\n-----END PRIVATE KEY-----\nneedle context\nend");
  const edit = (oldText: string) => sandboxedEdit("note", { oldText, newText: "new" }, policy);
  assert.throws(() => edit("needle"), { code: "edit_conflict", message: "edit_conflict",
    details: { reason: "multiple_matches", candidates: ["L3: [credential hidden]", "L5: … context"] } });
  assert.throws(() => edit("needle not present"), { code: "edit_conflict",
    details: { reason: "not_found", candidates: ["L5: needle context"] } });
  assert.throws(() => edit(""), { code: "edit_conflict", details: { reason: "not_found", candidates: ["L1: # Heading"] } });
});

test("edits reject mixed-separator traversal and non-string inputs, and bound the complete UTF-8 result before joining", t => {
  const { policy, cwd } = setup(t);
  writeNote(cwd, "note", "文a文a");
  for (const path of ["..\\note", "sub/..\\note", "sub\\../note"])
    assert.throws(() => sandboxedEdit(path, { oldText: "文", newText: "a" }, policy), blocked("outside_roots"));
  for (const edit of [{ oldText: 1, newText: "ok" }, { oldText: "文a文a", newText: null }])
    assert.throws(() => sandboxedEdit("note", edit as unknown as Parameters<typeof sandboxedEdit>[1], policy), blocked("invalid_path"));
  const edit = { oldText: "a", newText: "字", replaceAll: true };
  // The over-limit edit must be rejected by the preflight, not the write
  // limit applied to an already materialized result.
  const measured = t.mock.method(Buffer, "byteLength");
  try {
    assert.throws(() => sandboxedEdit("note", edit, { ...policy, maxWriteBytes: 11 }), blocked("size_limit"));
    assert.ok(!measured.mock.calls.some(call => call.arguments[0] === "文字文字"));
  } finally { measured.mock.restore(); }
  assert.equal(sandboxedRead("note", policy).content, "文a文a");
  sandboxedEdit("note", edit, { ...policy, maxWriteBytes: 12 });
  assert.equal(sandboxedRead("note", policy).content, "文字文字");
  sandboxedEdit("note", { oldText: "文字", newText: "a", replaceAll: true }, { ...policy, maxWriteBytes: 2 });
  assert.equal(sandboxedRead("note", policy).content, "aa");
});

test("a competing create at publication cannot be overwritten", t => {
  const { path, policy } = setup(t);
  const link = fs.linkSync;
  t.mock.method(fs, "linkSync", (from: string, to: string) => {
    if (to === path("new")) writeFileSync(to, "winner", { flag: "wx" });
    link(from, to);
  });
  assert.throws(() => sandboxedWrite("new", "stale", policy, { createOnly: true }), blocked("edit_conflict"));
  assert.equal(readFileSync(path("new"), "utf8"), "winner");
  assert.deepEqual(sandboxedList(".", policy), [{ path: "new", type: "file" }]);
});

test("bounded list and literal search: depth, entries, files, bytes, matches and deadline", t => {
  const { cwd, policy, path } = setup(t);
  mkdirSync(path("dir")); writeNote(cwd, "dir/sub/a.txt", "Ab.c\nab.c");
  writeNote(cwd, "dir/b.md", "ab.c"); writeNote(cwd, "dir/c", "ab.c\0"); writeNote(cwd, "dir/d", "abxc");
  assert.equal(sandboxedList("dir", { ...policy, maxListDepth: 1 }, { depth: 4 }).length, 4);
  assert.equal(sandboxedList("dir", { ...policy, maxListEntries: 2 }, { limit: 8 }).length, 2);
  assert.equal(sandboxedSearch("dir", "ab.c", policy).length, 3);
  assert.deepEqual(sandboxedSearch("dir", "ab.c", policy, { caseSensitive: true, filename: ".txt" }), [{ path: "sub/a.txt", line: 2, text: "ab.c" }]);
  assert.equal(sandboxedSearch("dir", "ab.c", { ...policy, maxSearchDepth: 1 }, { depth: 10 }).length, 1);
  assert.equal(sandboxedSearch("dir", "ab.c", { ...policy, maxSearchMatches: 1 }).length, 1);
  assert.ok(sandboxedSearch("dir", "ab.c", { ...policy, maxSearchFiles: 1 }).length <= 2);
  assert.deepEqual(sandboxedSearch("dir", "ab.c", { ...policy, maxSearchFileBytes: 2 }), []);
  let now = 0; t.mock.method(performance, "now", () => ++now);
  assert.throws(() => sandboxedList("dir", { ...policy, listTimeoutMs: 2 }), blocked("timeout"));
  assert.throws(() => sandboxedSearch("dir", "ab.c", { ...policy, searchTimeoutMs: 2 }), blocked("timeout"));
});
