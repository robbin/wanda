import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { hash } from "../src/core/canonical-hash.js";
import { withFileLock } from "../src/core/file-lock.js";
import { isTrashPathAllowed, normalizeTrashPolicy, type SandboxedTrashPolicy } from "../src/core/trash-policy.js";
import { sandboxedList, sandboxedRead, sandboxedTrash, sandboxedWrite } from "../src/policy/sandboxed-fs.js";
import { workspaceFixture, writeNote } from "./fixture-helpers.js";

const MiB = 1024 * 1024, day = 86400000;
const version = hash("old");
function fixture(t: TestContext, options: Partial<SandboxedTrashPolicy> = {}) {
  const { root, cwd } = workspaceFixture(t);
  const notes = resolve(cwd, "notes"), target = writeNote(notes, "note.md", "old");
  const dir = resolve(cwd, ".trash"), lockPath = resolve(cwd, "trash.lock"), lockDir = resolve(root, "writers");
  const trash = { dir, lockPath, relativeTo: cwd, includePaths: [notes], ...options };
  const policy = { allowedRoots: [cwd], lockDir, trash };
  const remove = (expected = version) => sandboxedTrash(target, expected, policy);
  const names = () => fs.existsSync(dir) ? fs.readdirSync(dir) : [];
  const ids = () => names().filter(name => !name.startsWith("."));
  const copy = (id: string) => fs.readFileSync(resolve(dir, id, "content.bin"));
  return { root, cwd, notes, target, dir, lockPath, lockDir, policy, remove, names, ids, copy };
}

function seed(dir: string, size: number, expires = Date.now() + day) {
  const id = Date.now() + "-" + randomUUID(), path = resolve(dir, id);
  fs.mkdirSync(path, { recursive: true, mode: 0o700 });
  const file = resolve(path, "content.bin");
  fs.writeFileSync(file, "", { mode: 0o600 });
  fs.truncateSync(file, size);
  fs.writeFileSync(resolve(path, "meta.json"), JSON.stringify({ id, size, sha256: hash(""), originalPath: "notes/file.txt",
    deletedAt: new Date(expires - day).toISOString(), expiresAt: new Date(expires).toISOString(), mimeType: "text/plain" }), { mode: 0o600 });
  return id;
}

test("private recovery copy contains exact bytes and seven-field metadata; storage and lock are inaccessible", t => {
  const h = fixture(t), now = Date.now();
  t.mock.method(Date, "now", () => now);
  for (const [name, data, mimeType] of [
    ["中文.md", Buffer.from("\ufeff一\r\n二"), "text/markdown"], ["empty.txt", Buffer.alloc(0), "text/plain"],
    ["image.bin", Buffer.from([0, 0xff, 1]), "application/octet-stream"],
    ["data.json", Buffer.from("{}"), "application/json"], ["text.yml", Buffer.from("a: b"), "application/yaml"],
    ["text.yaml", Buffer.from("a: b"), "application/yaml"], ["data.csv", Buffer.from("a,b"), "text/csv"],
    ["doc.pdf", Buffer.from("%PDF"), "application/pdf"], ["photo.JPG", Buffer.alloc(1), "image/jpeg"],
    ["photo.jpeg", Buffer.alloc(1), "image/jpeg"], ["image.png", Buffer.alloc(1), "image/png"],
    ["image.gif", Buffer.alloc(1), "image/gif"], ["image.webp", Buffer.alloc(1), "image/webp"],
    ["image.svg", Buffer.alloc(1), "image/svg+xml"], ["image.avif", Buffer.alloc(1), "image/avif"],
  ] as const) {
    const path = writeNote(h.notes, name, data);
    const { version } = sandboxedRead(path, h.policy, { rejectBinary: false, limit: 1, redactSecrets: true });
    const receipt = sandboxedTrash("notes/" + name, version, h.policy), id = receipt.trashId;
    const expiresAt = new Date(now + 30 * day).toISOString();
    assert.deepEqual(receipt, { trashed: true, trashId: id, expiresAt, uncertain: false });
    assert.match(id, /^\d{13}-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
    assert.equal(Number(id.slice(0, 13)), now);
    assert.ok(!fs.existsSync(path));
    const entry = resolve(h.dir, id), meta = resolve(entry, "meta.json");
    assert.deepEqual(h.copy(id), data);
    assert.ok(fs.statSync(meta).size <= 16 * 1024);
    assert.deepEqual(JSON.parse(fs.readFileSync(meta, "utf8")), { id, size: data.length, sha256: hash(data),
      originalPath: "notes/" + name, deletedAt: new Date(now).toISOString(), expiresAt, mimeType });
    for (const dir of [h.dir, entry]) assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    for (const file of [meta, resolve(entry, "content.bin")]) {
      assert.equal(fs.statSync(file).mode & 0o777, 0o600);
      assert.throws(() => sandboxedRead(file, h.policy), /denied_path/);
    }
  }
  assert.deepEqual(sandboxedList(".", h.policy), [{ path: "notes", type: "directory" }]);
  for (const path of [h.lockPath, resolve(h.dir, "other")]) assert.throws(() => sandboxedWrite(path, "x", h.policy), /denied_path/);
  assert.deepEqual(h.names(), h.ids());
});

test("trash is opt-in and applies root, exclusion, path segment, sensitive and state rules before mutation", t => {
  const h = fixture(t, { rejectDotNames: true, rejectDoubleDot: true, maxDepth: 2, maxSegmentBytes: 16,
    deniedSegmentNames: ["output"], deniedSegmentSuffixes: [".lock"] });
  const path = (name: string) => resolve(h.notes, name);
  const policy = { ...h.policy, trash: { ...h.policy.trash, excludePaths: [path("excluded")] },
    readOnlyPaths: [path("readonly")], deniedPaths: [path("denied")], stateFile: path("state.json") };
  const remove = (file: string) => sandboxedTrash(file, version, policy);
  assert.throws(() => sandboxedTrash(h.target, version, { allowedRoots: [h.cwd] }), /denied_path/);
  assert.throws(() => remove(h.notes), /denied_path/);
  assert.throws(() => remove(writeNote(h.cwd, "notes2/note", "old")), /denied_path/);
  assert.throws(() => remove(writeNote(h.root, "outside", "old")), /outside_roots/);
  assert.throws(() => remove(writeNote(h.notes, "readonly/x", "old")), /read_only/);
  for (const name of [".draft.md", "foo..bar.md", "output/report.md", "project.lock", "excluded/x", "a/b/c", "一二三四五六",
    "denied", "state.json", "state.json-wal"]) {
    const file = writeNote(h.notes, name, "old");
    assert.throws(() => remove(file), /denied_path/);
    assert.ok(fs.existsSync(file));
  }
  assert.throws(() => sandboxedTrash(writeNote(h.notes, ".env", "old"), version,
    { ...h.policy, trash: { ...h.policy.trash, rejectDotNames: false } }), /denied_path/);
  fs.symlinkSync(h.target, path("alias"));
  fs.symlinkSync(h.notes, path("link"));
  assert.throws(() => remove(path("alias")), /symlink/);
  assert.throws(() => remove(path("link/note.md")), /symlink/);
  for (const includePaths of [[path("link")], [h.notes, h.target]]) {
    assert.throws(() => sandboxedTrash(h.target, version, { ...policy, trash: { ...policy.trash, includePaths } }), /denied_path/);
  }
  assert.throws(() => remove(path("a")), /not_file/);
  assert.throws(() => remove(path("missing")), /not_found/);
  fs.linkSync(h.target, path("hard"));
  assert.throws(() => remove(h.target), /hardlink/);
  assert.deepEqual(h.names(), []);
  assert.ok(remove(writeNote(h.notes, "excluded2/ok.md", "old")).trashed);
});

test("trash checks both raw and NFC segment names before moving files", t => {
  const h = fixture(t, { deniedSegmentNames: ["café"], deniedSegmentPrefixes: ["private"],
    deniedSegmentSuffixes: ["\u0301.tmp", ".baké"], deniedSegmentSubstrings: [".sqlite"] });
  const trash = normalizeTrashPolicy(h.policy.trash);
  for (const name of ["a.sqlite\u0301.md", "PRIVATE\u0301-data/note.md", "e\u0301.tmp", "a.bake\u0301", "cafe\u0301/note.md"]) {
    assert.equal(isTrashPathAllowed(name, trash), false, name);
    const path = writeNote(h.notes, name, "old");
    assert.throws(() => sandboxedTrash(path, version, h.policy), /denied_path/, name);
    assert.equal(fs.readFileSync(path, "utf8"), "old");
  }
  assert.deepEqual(h.names(), []);

  // Keep canonical equivalents in separate directories on normalization-insensitive filesystems.
  const allowed = "a.sqlité.md";
  assert.ok(isTrashPathAllowed(allowed, trash));
  assert.ok(sandboxedTrash(writeNote(h.notes, "other/" + allowed, "old"), version, h.policy).trashed);
});

test("trash rules cannot redirect through links inside a root, even for a direct canonical request", t => {
  const h = fixture(t), archive = resolve(h.cwd, "archive");
  fs.renameSync(h.notes, archive);
  fs.symlinkSync(archive, h.notes);
  const target = writeNote(archive, "a.md", "old");
  for (const relativeTo of [h.notes, h.cwd]) {
    const trash = { ...h.policy.trash, relativeTo, includePaths: [h.notes] };
    assert.throws(() => sandboxedTrash(target, version, { ...h.policy, trash }), /denied_path/);
  }
  const link = resolve(h.cwd, "nested");
  fs.symlinkSync(h.cwd, link);
  const redirected = resolve(link, "archive");
  for (const relativeTo of [redirected, h.cwd]) {
    const trash = { ...h.policy.trash, relativeTo, includePaths: relativeTo === h.cwd ? [redirected, archive] : [redirected] };
    assert.throws(() => sandboxedTrash(target, version, { ...h.policy, trash }), /denied_path/);
  }
  assert.equal(fs.readFileSync(target, "utf8"), "old");
  assert.deepEqual(h.names(), []);
});

test("trash accepts host aliases at and above the canonical sandbox root", t => {
  const h = fixture(t), alias = resolve(h.root, "alias");
  fs.symlinkSync(h.cwd, alias);
  const trash = { ...h.policy.trash, relativeTo: alias, includePaths: [resolve(alias, "notes")] };
  assert.throws(() => sandboxedTrash(h.target, version, { allowedRoots: [alias], trash }), /symlink/);
  if (process.platform === "darwin") {
    for (const root of ["/var", "/tmp"]) assert.throws(() => sandboxedRead(root, { allowedRoots: [root] }), /not_file/);
  }
  assert.ok(sandboxedTrash(h.target, version, { ...h.policy, trash }).trashed);
  fs.writeFileSync(h.target, "old");
  assert.ok(sandboxedTrash(h.target, version, { allowedRoots: [resolve(alias, "notes")], trash }).trashed);
});

test("version, lock contention, unsafe store names and directory permissions fail closed", t => {
  const h = fixture(t);
  for (const invalid of ["", version.toUpperCase(), hash("other")]) assert.throws(() => h.remove(invalid), /edit_conflict/);
  withFileLock(h.lockPath, lock => { assert.throws(() => h.remove(), /edit_conflict/); lock.verify(); });
  fs.chmodSync(h.dir, 0o755);
  assert.throws(() => h.remove(), /denied_path/);
  fs.rmdirSync(h.dir);
  const other = resolve(h.root, "other");
  fs.mkdirSync(other, { mode: 0o700 });
  fs.symlinkSync(other, h.dir);
  assert.throws(() => h.remove(), /denied_path/);
  fs.unlinkSync(h.dir);
  fs.symlinkSync(h.target, h.lockPath);
  assert.throws(() => h.remove(), /denied_path/);
  assert.equal(fs.readFileSync(h.target, "utf8"), "old");
  assert.deepEqual(h.names(), []);
});

test("default 50 MiB per file, 200 MiB total and 500 entries never evict live history", t => {
  const h = fixture(t);
  fs.truncateSync(h.target, 50 * MiB + 1);
  assert.throws(() => h.remove(), /size_limit/);
  fs.writeFileSync(h.target, "old");
  const initial = Array.from({ length: 4 }, () => seed(h.dir, 50 * MiB));
  assert.throws(() => h.remove(), /limit_exceeded/);
  assert.deepEqual(h.ids().sort(), initial.sort());
  fs.truncateSync(resolve(h.dir, initial[0]!, "content.bin"), 50 * MiB - 3);
  for (let i = 4; i < 499; i++) seed(h.dir, 0);
  h.remove();
  assert.equal(h.ids().length, 500);
  fs.writeFileSync(h.target, "");
  assert.throws(() => h.remove(hash("")), /limit_exceeded/);
  assert.equal(h.ids().length, 500);
  assert.ok(fs.existsSync(h.target));
});

test("expire at the cutoff, protect staged or malformed entries, and sweep only stale reservations", t => {
  const h = fixture(t, { maxFileBytes: 3, maxEntries: 4, retentionDays: 1 }), now = Date.now();
  t.mock.method(Date, "now", () => now);
  seed(h.dir, 0, now);
  const pending = seed(h.dir, 0, now - 1), live = seed(h.dir, 0, now + 1), damaged = seed(h.dir, 0, now);
  fs.writeFileSync(resolve(h.dir, damaged, "meta.json"), "{");
  for (const name of [".stage-" + pending, ".stage-old", ".purge-old", ".purge-new"]) {
    const path = resolve(h.dir, name);
    fs.mkdirSync(path);
    if (name.endsWith("old")) fs.utimesSync(path, 1, 1);
  }
  const receipt = h.remove();
  assert.equal(receipt.expiresAt, new Date(now + day).toISOString());
  assert.deepEqual(h.names().sort(), [pending, live, damaged, receipt.trashId, ".stage-" + pending, ".purge-new"].sort());
  fs.writeFileSync(h.target, "old");
  assert.throws(() => h.remove(), /limit_exceeded/);
  fs.utimesSync(resolve(h.dir, ".stage-" + pending), 1, 1);
  h.remove();
  assert.ok(!h.ids().includes(pending));
});

for (const fault of ["write", "rename", "after rename", "store sync", "lock", "target", "parent", "unlink"]) {
  test(`before deletion: ${fault} failure leaves the original and no staged or published copy`, t => {
    const h = fixture(t);
    fs.mkdirSync(h.dir, { mode: 0o700 });
    const { renameSync, fsyncSync, unlinkSync } = fs;
    let injected = false;
    const inject = () => { injected = true; throw new Error("fault"); };
    t.mock.method(fs, "fsyncSync", (fd: number) => {
      const stat = fs.fstatSync(fd);
      if (fault === "write" && stat.isFile() && stat.size === 3) inject();
      if (fault === "store sync" && !injected && stat.ino === fs.statSync(h.dir).ino) inject();
      fsyncSync(fd);
    });
    t.mock.method(fs, "renameSync", (from: string, to: string) => {
      if (!from.endsWith("/entry")) return renameSync(from, to);
      if (fault === "rename") inject();
      renameSync(from, to);
      if (fault === "after rename") inject();
      if (fault === "lock") { injected = true; unlinkSync(h.lockPath); }
      if (fault === "target") { injected = true; fs.writeFileSync(h.target, "manual"); }
      if (fault === "parent") {
        injected = true;
        renameSync(h.notes, h.notes + "-moved");
        fs.mkdirSync(h.notes);
        renameSync(resolve(h.notes + "-moved", "note.md"), h.target);
      }
    });
    t.mock.method(fs, "unlinkSync", (path: string) => {
      if (path === h.target && fault === "unlink") inject();
      unlinkSync(path);
    });
    assert.throws(() => h.remove(), fault === "target" || fault === "parent" ? /edit_conflict/ : { name: "SandboxedFsError" });
    assert.ok(injected);
    assert.equal(fs.readFileSync(h.target, "utf8"), fault === "target" ? "manual" : "old");
    assert.deepEqual(h.names(), []);
    assert.deepEqual(fs.readdirSync(h.lockDir), []);
  });
}

for (const fault of ["after publish", "unlink", "purge sync"]) {
  test(`interrupted rollback after ${fault} leaves only a sweepable purge orphan`, t => {
    const h = fixture(t), { unlinkSync, renameSync, rmSync } = fs;
    t.mock.method(fs, "renameSync", (from: string, to: string) => {
      renameSync(from, to);
      if (fault === "after publish" && from.endsWith("/entry")) throw new Error("published");
    });
    t.mock.method(fs, "unlinkSync", (path: string) => {
      if (path === h.target) throw new Error("still intact");
      unlinkSync(path);
    });
    if (fault === "purge sync") {
      const { fsyncSync } = fs;
      t.mock.method(fs, "fsyncSync", (fd: number) => {
        if (h.names().some(name => name.startsWith(".purge-")) && fs.fstatSync(fd).ino === fs.statSync(h.dir).ino)
          throw new Error("interrupted sync");
        fsyncSync(fd);
      });
    }
    t.mock.method(fs, "rmSync", (path: string, options: fs.RmOptions) => {
      if (!path.includes("/.purge-")) return rmSync(path, options);
      unlinkSync(resolve(path, "content.bin"));
      throw new Error("interrupted cleanup");
    });
    assert.throws(() => h.remove(), /io_error/);
    t.mock.restoreAll();
    assert.equal(fs.readFileSync(h.target, "utf8"), "old");
    assert.equal(h.names().length, 1);
    const orphan = h.names()[0]!;
    assert.match(orphan, /^\.purge-/);
    assert.equal(fs.existsSync(resolve(h.dir, orphan, "content.bin")), fault === "purge sync");
    assert.ok(h.remove().trashed);
    assert.ok(h.names().includes(orphan));
    fs.utimesSync(resolve(h.dir, orphan), 1, 1);
    fs.writeFileSync(h.target, "old");
    assert.ok(h.remove().trashed);
    assert.deepEqual(h.names(), h.ids());
  });
}

for (const fault of ["after unlink", "replacement", "changed", "parent sync", "cleanup"]) {
  test(`uncertain ${fault} preserves the published copy and stops retries`, t => {
    const h = fixture(t), { unlinkSync, fsyncSync, rmdirSync } = fs;
    const parent = fs.statSync(h.notes).ino;
    let checked = false;
    t.mock.method(fs, "unlinkSync", (path: string) => {
      if (path !== h.target) return unlinkSync(path);
      assert.ok(fs.existsSync(h.lockPath));
      assert.equal(fs.readdirSync(h.lockDir).length, 1);
      assert.equal(h.ids().length, 1);
      assert.ok(h.names().includes(".stage-" + h.ids()[0]));
      assert.throws(() => sandboxedWrite(h.target, "racing", h.policy), /edit_conflict/);
      checked = true;
      if (fault === "changed") { fs.writeFileSync(path, "manual"); throw new Error("changed"); }
      if (fault === "replacement") {
        fs.renameSync(path, path + ".previous");
        fs.writeFileSync(path, "old");
        throw new Error("replacement");
      }
      unlinkSync(path);
      if (fault === "after unlink") throw new Error("uncertain");
    });
    t.mock.method(fs, "fsyncSync", (fd: number) => {
      if (fault === "parent sync" && fs.fstatSync(fd).ino === parent) throw new Error("sync");
      fsyncSync(fd);
    });
    t.mock.method(fs, "rmdirSync", (path: string) => {
      if (fault === "cleanup" && path.includes("/.stage-")) throw new Error("cleanup");
      rmdirSync(path);
    });
    const result = h.remove();
    assert.ok(checked && result.trashed && result.uncertain && result.stopRetry);
    assert.deepEqual(h.copy(result.trashId), Buffer.from("old"));
    assert.equal(h.names().length, fault === "cleanup" ? 2 : 1);
    assert.equal(fs.existsSync(h.target), ["changed", "replacement"].includes(fault));
    assert.ok(!fs.existsSync(h.lockPath));
    assert.deepEqual(fs.readdirSync(h.lockDir), []);
  });
}
