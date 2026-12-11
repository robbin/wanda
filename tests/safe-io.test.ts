import test from "node:test";
import assert from "node:assert/strict";
import fs, { existsSync, linkSync, lstatSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { acquireExclusiveLock, PrivateStateFiles, readSafeUtf8Snapshot } from "../src/bridge/safe-io.js";
import { temp } from "./helpers.js";

const fail = (tag = "safe_io_failed"): never => { throw new Error(tag); };

test("readSafeUtf8Snapshot: allowMissing false preserves ENOENT while default returns undefined", t => {
  const dir = temp(t);
  const missing = resolve(dir, "nope.json");
  assert.equal(readSafeUtf8Snapshot(missing, 1024, () => {}, () => fail()), undefined);
  assert.throws(
    () => readSafeUtf8Snapshot(missing, 1024, () => {}, () => fail(), { allowMissing: false }),
    (error: NodeJS.ErrnoException) => error.code === "ENOENT",
  );
});

test("readSafeUtf8Snapshot: rejects post-read current metadata drift (size, mtimeMs, ctimeMs)", t => {
  const dir = temp(t);
  const file = resolve(dir, "doc.txt");
  writeFileSync(file, "hello");

  for (const field of ["size", "mtimeMs", "ctimeMs"] as const) {
    let lstatCalls = 0;
    const io: Pick<typeof fs, "lstatSync" | "openSync" | "fstatSync" | "readSync" | "closeSync" | "realpathSync"> = {
      lstatSync: ((p: fs.PathLike) => {
        const st = fs.lstatSync(p);
        lstatCalls++;
        if (lstatCalls === 2) {
          return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { [field]: (st[field] as number) + 1 });
        }
        return st;
      }) as typeof fs.lstatSync,
      openSync: fs.openSync,
      fstatSync: fs.fstatSync,
      readSync: fs.readSync,
      closeSync: fs.closeSync,
      realpathSync: fs.realpathSync,
    };
    assert.throws(
      () => readSafeUtf8Snapshot(file, 1024, () => {}, () => fail("metadata_drift"), { io }),
      /metadata_drift/,
      `should reject post-read current.${field} mutation`,
    );
  }
});

test("readSafeUtf8Snapshot: rejects post-read unreadable mode when requireReadableMode is enabled", t => {
  const dir = temp(t);
  const file = resolve(dir, "secret.json");
  writeFileSync(file, "{}");

  for (const stage of ["after", "current"] as const) {
    let fstatCalls = 0;
    let lstatCalls = 0;
    const io: Pick<typeof fs, "lstatSync" | "openSync" | "fstatSync" | "readSync" | "closeSync" | "realpathSync"> = {
      lstatSync: ((p: fs.PathLike) => {
        const st = fs.lstatSync(p);
        lstatCalls++;
        if (stage === "current" && lstatCalls === 2) {
          return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { mode: st.mode & ~0o777 });
        }
        return st;
      }) as typeof fs.lstatSync,
      openSync: fs.openSync,
      fstatSync: ((fd: number) => {
        const st = fs.fstatSync(fd);
        fstatCalls++;
        if (stage === "after" && fstatCalls === 2) {
          return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { mode: st.mode & ~0o777 });
        }
        return st;
      }) as typeof fs.fstatSync,
      readSync: fs.readSync,
      closeSync: fs.closeSync,
      realpathSync: fs.realpathSync,
    };
    assert.throws(
      () => readSafeUtf8Snapshot(file, 1024, () => {}, () => fail("mode_rejected"), { requireReadableMode: true, io }),
      /mode_rejected/,
      `should reject unreadable ${stage}.mode`,
    );
  }
});

test("readSafeUtf8Snapshot: rejects symlinks, hardlinks, and NUL bytes", t => {
  const dir = temp(t);
  const target = resolve(dir, "real.txt");
  const sym = resolve(dir, "link.txt");
  const hard = resolve(dir, "hard.txt");
  const bin = resolve(dir, "bin.txt");
  writeFileSync(target, "ok");
  symlinkSync(target, sym);
  assert.throws(() => readSafeUtf8Snapshot(sym, 1024, () => {}, () => fail("sym_rejected")), /sym_rejected/);

  linkSync(target, hard);
  assert.throws(() => readSafeUtf8Snapshot(target, 1024, () => {}, () => fail("hard_rejected")), /hard_rejected/);
  unlinkSync(hard);

  writeFileSync(bin, Buffer.from([0x61, 0x00, 0x62]));
  assert.throws(() => readSafeUtf8Snapshot(bin, 1024, () => {}, () => fail("nul_rejected")), /nul_rejected/);
});

test("acquireExclusiveLock: lazy payload skipped on busy lock, cleaned up on payload throw, and never unlinks replacement", t => {
  const dir = temp(t);
  const lockPath = resolve(dir, "state.lock");
  let payloadCalls = 0;

  const first = acquireExclusiveLock(lockPath, () => {}, {
    busy: () => fail("busy"),
    fail: () => fail("lock_fail"),
    payload: () => { payloadCalls++; return '{"owner":"first"}\n'; },
  });
  assert.equal(payloadCalls, 1);
  assert.equal(readFileSync(lockPath, "utf8"), '{"owner":"first"}\n');

  let busyPayloadCalls = 0;
  assert.throws(
    () => acquireExclusiveLock(lockPath, () => {}, {
      busy: () => fail("busy"),
      fail: () => fail("lock_fail"),
      payload: () => { busyPayloadCalls++; return "never"; },
    }),
    /busy/,
  );
  assert.equal(busyPayloadCalls, 0);

  // Keep the original inode allocated via rename so Linux filesystems cannot reuse it for the replacement.
  const originalIno = lstatSync(lockPath).ino;
  const archivedLockPath = resolve(dir, "state.lock.orig");
  renameSync(lockPath, archivedLockPath);
  writeFileSync(lockPath, '{"owner":"replacement"}\n');
  const replacementIno = lstatSync(lockPath).ino;
  assert.notEqual(replacementIno, originalIno);
  first.release();
  assert.equal(existsSync(lockPath), true);
  assert.equal(lstatSync(lockPath).ino, replacementIno);
  unlinkSync(lockPath);
  unlinkSync(archivedLockPath);

  // Payload callback throwing must release the newly created lock file and propagate the error.
  assert.throws(
    () => acquireExclusiveLock(lockPath, () => {}, {
      busy: () => fail("busy"),
      fail: () => fail("lock_fail"),
      payload: () => { throw new Error("payload_boom"); },
    }),
    /payload_boom/,
  );
  assert.equal(existsSync(lockPath), false);
});

test("PrivateStateFiles: invalid maxBytes fails via custom fail handler instead of leaking raw errors or bypassing budget", t => {
  const dir = temp(t);
  const stateDir = resolve(dir, "state");
  const files = new PrivateStateFiles({
    directory: stateDir,
    create: true,
    fail: (code = "state_invalid") => { throw new Error(code); },
    assertDirectorySafe: () => {},
  });

  assert.equal(files.load("data.json", 1024), undefined);
  for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY, 1.5]) {
    assert.throws(() => files.readSnapshot("data.json", bad), /^Error: state_invalid$/);
    assert.throws(() => files.save("data.json", { ok: true }, { maxBytes: bad, budgetCode: "budget" }), /^Error: state_invalid$/);
  }

  files.save("data.json", { ok: true }, { maxBytes: 1024, budgetCode: "budget", verifyStaged: true, verifySaved: true });
  assert.deepEqual(files.load("data.json", 1024), { ok: true });
  assert.throws(() => files.save("data.json", { big: "x".repeat(64) }, { maxBytes: 16, budgetCode: "budget" }), /^Error: budget$/);
});
