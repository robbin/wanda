import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  MAX_SKILL_LEDGER_BYTES, MAX_SKILL_LEDGER_ENTRIES, SKILL_LEDGER_FILENAME,
  SkillLedgerError, SkillLedgerFiles, appendLedgerEntry, checkedLedgerStore,
  ledgerEntryHasUnsafeControl, makeSkillLedgerEntry, skillLedgerDigest,
  type SkillLedgerEntry, type SkillLedgerStore,
} from "../src/bridge/skills/ledger.js";
import {
  SKILL_LOCK_FILENAME, SkillProposalService,
  type SkillLedgerEntryView, type SkillProposal, type SkillProposalResult,
} from "../src/bridge/skills/proposals.js";
import {
  formatSkillLedgerDetails, formatSkillLedgerSummary,
} from "../src/bridge/skills/proposal-format.js";
import {
  executeSkillsArgs, formatSkillsCliResult, parseSkillsArgs,
} from "../src/bridge/skills/cli.js";
import { MAX_SKILL_BYTES } from "../src/bridge/skills/skills.js";

const repository = fileURLToPath(new URL("../", import.meta.url));
const epoch = Date.parse("2026-06-01T00:00:00.000Z");
const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const body = (name = "demo", text = "Follow the verified workflow.\n") =>
  `---\nname: ${name}\ndescription: Reusable offline workflow\n---\n${text}`;

type Hooks = {
  now?: () => Date;
  beforeDiskCommit?: () => void;
  afterDiskApply?: () => void;
  onLedgerError?: () => void;
  afterRollbackDiskApply?: () => void;
};

function ok(result: SkillProposalResult): Extract<SkillProposalResult, { kind: "ok" }> {
  assert.equal(result.kind, "ok", JSON.stringify(result));
  return result as Extract<SkillProposalResult, { kind: "ok" }>;
}
function err(result: SkillProposalResult, code?: string): Extract<SkillProposalResult, { kind: "error" }> {
  assert.equal(result.kind, "error", JSON.stringify(result));
  const error = result as Extract<SkillProposalResult, { kind: "error" }>;
  if (code) assert.equal(error.error, code);
  return error;
}
function proposal(result: SkillProposalResult): SkillProposal {
  const p = ok(result).proposal;
  assert.ok(p);
  return p;
}
function entry(result: SkillProposalResult): SkillLedgerEntryView {
  const e = ok(result).entry;
  assert.ok(e);
  return e;
}

function fixture(t: TestContext) {
  const root = mkdtempSync(resolve(repository, ".skill-ledger-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const brain = resolve(root, "brain"), state = resolve(root, "state");
  mkdirSync(brain, { mode: 0o700 });
  mkdirSync(state, { mode: 0o700 });
  const options = { defaultCwd: brain, allowedRoots: [brain], stateFile: resolve(state, "state.json") };
  const ledger = resolve(state, SKILL_LEDGER_FILENAME);
  const lock = resolve(state, SKILL_LOCK_FILENAME);
  const skills = resolve(brain, ".agents/skills");
  let clock = epoch;
  const service = (hooks: Hooks = {}) => new SkillProposalService(options, { now: () => new Date(clock), ...hooks });
  const path = (name = "demo") => resolve(skills, name, "SKILL.md");
  const put = (text = body(), name = "demo") => {
    const target = path(name);
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    writeFileSync(target, text, { mode: 0o600 });
    return target;
  };
  const readLedger = (): SkillLedgerStore => JSON.parse(readFileSync(ledger, "utf8")) as SkillLedgerStore;
  const writeLedger = (data: unknown) => writeFileSync(ledger, JSON.stringify(data) + "\n", { mode: 0o600 });
  const approveAction = (
    svc: SkillProposalService,
    req: { name: string; action: "create" | "update" | "delete"; rationale: string; content?: string },
  ) => {
    const p = proposal(svc.propose(req));
    return proposal(svc.approve(p.proposalId, p.digest));
  };
  const child = (method: "rollback" | "approve" | "propose", args: unknown[]): SkillProposalResult => {
    const module = new URL("../src/bridge/skills/proposals.ts", import.meta.url).href;
    const script = `import { SkillProposalService } from ${JSON.stringify(module)};\n` +
      `const s = new SkillProposalService(${JSON.stringify(options)}, { now: () => new Date(${clock}) });\n` +
      `console.log(JSON.stringify(s[${JSON.stringify(method)}](...${JSON.stringify(args)})));`;
    return JSON.parse(execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
      cwd: repository, encoding: "utf8", timeout: 15_000,
      env: { ...process.env, HOME: root, TMPDIR: root },
    }).trim()) as SkillProposalResult;
  };
  return {
    root, brain, state, options, ledger, lock, skills, path, put, service,
    readLedger, writeLedger, approveAction, child,
    advance: (ms: number) => { clock += ms; },
  };
}

test("approve records create, update and delete in 0600 skill-ledger.json with content-addressed dedup", t => {
  const f = fixture(t), s = f.service();
  assert.deepEqual(ok(s.history()).entries, []);
  assert.equal(existsSync(f.ledger), false);

  const v1 = body("demo", "Step 1: verify v1.\n");
  const v2 = body("demo", "Step 1: verify v2.\n");

  const p1 = f.approveAction(s, { name: "demo", action: "create", rationale: "Create v1", content: v1 });
  assert.equal(lstatSync(f.ledger).mode & 0o777, 0o600);
  f.advance(1000);
  const p2 = f.approveAction(s, { name: "demo", action: "update", rationale: "Update to v2", content: v2 });
  f.advance(1000);
  const p3 = f.approveAction(s, { name: "demo", action: "update", rationale: "Return to v1", content: v1 });
  f.advance(1000);
  const p4 = f.approveAction(s, { name: "demo", action: "delete", rationale: "Retire demo" });

  const store = f.readLedger();
  assert.equal(store.version, 1);
  assert.equal(store.entries.length, 4);
  assert.deepEqual(store.entries.map(e => e.kind), ["create", "update", "update", "delete"]);
  assert.deepEqual(store.entries.map(e => e.sourceId), [p1.proposalId, p2.proposalId, p3.proposalId, p4.proposalId]);
  assert.equal(store.entries[0]!.beforeHash, "missing");
  assert.equal(store.entries[0]!.afterHash, sha(v1));
  assert.equal(store.entries[1]!.beforeHash, sha(v1));
  assert.equal(store.entries[1]!.afterHash, sha(v2));
  assert.equal(store.entries[2]!.beforeHash, sha(v2));
  assert.equal(store.entries[2]!.afterHash, sha(v1));
  assert.equal(store.entries[3]!.beforeHash, sha(v1));
  assert.equal(store.entries[3]!.afterHash, "missing");

  // Content-addressed dedup: only 2 distinct blobs stored despite 4 entries referencing v1/v2.
  assert.deepEqual(Object.keys(store.blobs).sort(), [sha(v1), sha(v2)].sort());
  assert.equal(store.blobs[sha(v1)], v1);
  assert.equal(store.blobs[sha(v2)], v2);

  // history() returns newest first with accurate canRollback flags.
  const list = ok(s.history()).entries!;
  assert.equal(list.length, 4);
  assert.deepEqual(list.map(e => e.kind), ["delete", "update", "update", "create"]);
  assert.equal(list[0]!.canRollback, true);
  assert.equal(list[1]!.canRollback, false);
  assert.equal(list[2]!.canRollback, false);
  assert.equal(list[3]!.canRollback, false);

  // showHistory includes previews/diffs and accepts uppercase ID.
  const delDetail = entry(s.showHistory(list[0]!.entryId.toUpperCase()));
  assert.equal(delDetail.beforePreview, v1);
  assert.equal(delDetail.afterPreview, undefined);
  assert.equal(delDetail.diffSummary, undefined);
  assert.equal(delDetail.canRollback, true);

  const updDetail = entry(s.showHistory(list[2]!.entryId));
  assert.equal(updDetail.beforePreview, v1);
  assert.equal(updDetail.afterPreview, v2);
  assert.match(updDetail.diffSummary!, /-Step 1: verify v1\./);
  assert.match(updDetail.diffSummary!, /\+Step 1: verify v2\./);

  const createDetail = entry(s.showHistory(list[3]!.entryId));
  assert.equal(createDetail.beforePreview, undefined);
  assert.equal(createDetail.afterPreview, v1);
});

test("history filtering by name, limit clamping and invalid name rejection", t => {
  const f = fixture(t), s = f.service();
  for (let i = 0; i < 3; i++) {
    f.approveAction(s, { name: `alpha-${i}`, action: "create", rationale: `Create alpha-${i}`, content: body(`alpha-${i}`) });
    f.advance(1000);
  }
  f.approveAction(s, { name: "alpha-1", action: "update", rationale: "Patch alpha-1", content: body("alpha-1", "Updated\n") });

  assert.equal(ok(s.history(undefined, 2)).entries!.length, 2);
  const alpha1 = ok(s.history("alpha-1", 10)).entries!;
  assert.equal(alpha1.length, 2);
  assert.deepEqual(alpha1.map(e => e.kind), ["update", "create"]);
  assert.equal(ok(s.history("nonexistent")).entries!.length, 0);
  err(s.history("Invalid_Name"), "invalid_input");
  err(s.history("../escape"), "invalid_input");
  for (const id of ["", "a".repeat(8), "z".repeat(64)]) err(s.showHistory(id), "missing");
});

test("FIFO eviction by entry count (100) and byte budget (1 MiB) GCs orphan blobs while keeping newest", () => {
  let store: SkillLedgerStore = { version: 1, entries: [], blobs: {} };
  const shared = body("shared", "Shared content kept alive.\n");
  const sharedHash = sha(shared);

  // Entry 0 uses unique content; Entry 1 uses shared content.
  const firstBody = body("skill-0", "Unique blob that should be GCed.\n");
  const firstHash = sha(firstBody);
  const firstEntry = makeSkillLedgerEntry({
    name: "skill-0", kind: "create", sourceId: "1".repeat(64), rationale: "First",
    beforeHash: "missing", afterHash: firstHash, recordedAt: new Date(epoch).toISOString(),
  });
  store = appendLedgerEntry(store, firstEntry, { [firstHash]: firstBody });

  for (let i = 1; i <= MAX_SKILL_LEDGER_ENTRIES; i++) {
    const content = i === 1 ? shared : body(`skill-${i}`, `Body ${i}\n`);
    const h = sha(content);
    const e = makeSkillLedgerEntry({
      name: i === 1 ? "shared" : `skill-${i}`,
      kind: "create",
      sourceId: sha(`src-${i}`),
      rationale: `Entry ${i}`,
      beforeHash: "missing",
      afterHash: h,
      recordedAt: new Date(epoch + i * 1000).toISOString(),
    });
    store = appendLedgerEntry(store, e, { [h]: content });
  }

  assert.equal(store.entries.length, MAX_SKILL_LEDGER_ENTRIES);
  assert.equal(store.entries.some(e => e.entryId === firstEntry.entryId), false);
  assert.equal(Object.hasOwn(store.blobs, firstHash), false, "evicted entry's unreferenced blob must be GCed");
  assert.equal(Object.hasOwn(store.blobs, sharedHash), true);

  // Byte budget eviction: fill > 1 MiB with ~30 KiB blobs and ensure FIFO + GC keeps size <= 1 MiB.
  let byteStore: SkillLedgerStore = { version: 1, entries: [], blobs: {} };
  const addedHashes: string[] = [];
  for (let i = 0; i < 45; i++) {
    const prefix = body(`big-${i}`, `idx=${i}\n`);
    const content = prefix + "x".repeat(MAX_SKILL_BYTES - Buffer.byteLength(prefix));
    const h = sha(content);
    addedHashes.push(h);
    const e = makeSkillLedgerEntry({
      name: `big-${i}`, kind: "create", sourceId: sha(`big-src-${i}`), rationale: `Big ${i}`,
      beforeHash: "missing", afterHash: h, recordedAt: new Date(epoch + i * 1000).toISOString(),
    });
    byteStore = appendLedgerEntry(byteStore, e, { [h]: content });
    assert.ok(Buffer.byteLength(JSON.stringify(byteStore) + "\n", "utf8") <= MAX_SKILL_LEDGER_BYTES);
  }
  assert.ok(byteStore.entries.length < 45 && byteStore.entries.length > 10);
  assert.equal(Object.hasOwn(byteStore.blobs, addedHashes[0]!), false, "oldest evicted big blob must be GCed");
  assert.equal(Object.hasOwn(byteStore.blobs, addedHashes.at(-1)!), true, "newest blob must survive");
  assert.deepEqual(checkedLedgerStore(byteStore), byteStore);
});

for (const preserve of [false, true])
  test(`rollback of create deletes SKILL.md and removes only empty dir: preserve=${preserve}`, t => {
    const f = fixture(t), s = f.service();
    const content = body("demo", "Created skill.\n");
    f.approveAction(s, { name: "demo", action: "create", rationale: "Initial create", content });
    const attachment = resolve(dirname(f.path()), "notes.txt");
    if (preserve) writeFileSync(attachment, "keep me");

    const createEntry = ok(s.history("demo")).entries![0]!;
    assert.equal(createEntry.kind, "create");
    assert.equal(createEntry.canRollback, true);

    f.advance(1000);
    const rb = entry(s.rollback(createEntry.entryId.toUpperCase(), createEntry.digest.toUpperCase()));
    assert.equal(rb.kind, "rollback");
    assert.equal(rb.sourceId, createEntry.entryId);
    assert.equal(rb.beforeHash, sha(content));
    assert.equal(rb.afterHash, "missing");
    assert.equal(rb.canRollback, true);
    assert.equal(existsSync(f.path()), false);
    assert.equal(existsSync(dirname(f.path())), preserve);
    if (preserve) assert.equal(readFileSync(attachment, "utf8"), "keep me");

    // Rolling back the rollback recreates the skill identically.
    f.advance(1000);
    const redo = entry(s.rollback(rb.entryId, rb.digest));
    assert.equal(redo.kind, "rollback");
    assert.equal(redo.sourceId, rb.entryId);
    assert.equal(redo.beforeHash, "missing");
    assert.equal(redo.afterHash, sha(content));
    assert.equal(readFileSync(f.path(), "utf8"), content);
    assert.equal(lstatSync(f.path()).mode & 0o777, 0o600);
  });

for (const [encoding, original] of [
  ["LF", body("demo", "Original v1.\n")],
  ["CRLF", body("demo", "Original v1.\n").replace(/\n/g, "\r\n")],
  ["BOM CRLF", "\uFEFF" + body("demo", "Original v1.\n").replace(/\n/g, "\r\n")],
] as const)
  test(`rollback of update restores exact ${encoding} bytes and rollback-of-rollback reapplies update`, t => {
    const f = fixture(t), s = f.service();
    f.put(original, "demo");
    const updated = body("demo", "Updated v2.\n");
    f.approveAction(s, { name: "demo", action: "update", rationale: "Upgrade to v2", content: updated });
    assert.equal(readFileSync(f.path(), "utf8"), updated);

    const updateEntry = ok(s.history("demo")).entries![0]!;
    assert.equal(updateEntry.kind, "update");
    assert.equal(updateEntry.beforeHash, sha(Buffer.from(original, "utf8")));
    assert.equal(updateEntry.afterHash, sha(updated));

    f.advance(1000);
    const rb = entry(s.rollback(updateEntry.entryId, updateEntry.digest));
    assert.equal(rb.kind, "rollback");
    assert.equal(rb.sourceId, updateEntry.entryId);
    assert.equal(rb.beforeHash, sha(updated));
    assert.equal(rb.afterHash, sha(Buffer.from(original, "utf8")));
    assert.deepEqual(readFileSync(f.path()), Buffer.from(original, "utf8"));
    assert.equal(lstatSync(f.path()).mode & 0o777, 0o600);

    // Replaying the original updateEntry now conflicts because disk no longer matches updateEntry.afterHash.
    err(s.rollback(updateEntry.entryId, updateEntry.digest), "conflict");

    // Rolling back the rollback restores v2.
    f.advance(1000);
    const redo = entry(s.rollback(rb.entryId, rb.digest));
    assert.equal(redo.kind, "rollback");
    assert.equal(redo.sourceId, rb.entryId);
    assert.equal(readFileSync(f.path(), "utf8"), updated);
  });

test("rollback of delete recreates directory (0700) and restores exact deleted SKILL.md (0600)", t => {
  const f = fixture(t), s = f.service();
  const original = body("demo", "Keep this workflow.\n");
  f.put(original, "demo");
  f.approveAction(s, { name: "demo", action: "delete", rationale: "Temporary removal" });
  assert.equal(existsSync(f.path()), false);
  assert.equal(existsSync(dirname(f.path())), false);

  const delEntry = ok(s.history("demo")).entries![0]!;
  assert.equal(delEntry.kind, "delete");
  assert.equal(delEntry.canRollback, true);

  f.advance(1000);
  const rb = entry(s.rollback(delEntry.entryId, delEntry.digest));
  assert.equal(rb.kind, "rollback");
  assert.equal(rb.sourceId, delEntry.entryId);
  assert.equal(rb.beforeHash, "missing");
  assert.equal(rb.afterHash, sha(original));
  assert.equal(readFileSync(f.path(), "utf8"), original);
  assert.equal(lstatSync(dirname(f.path())).mode & 0o777, 0o700);
  assert.equal(lstatSync(f.path()).mode & 0o777, 0o600);
});

test("rollback refuses short prefix, wrong digest, unknown ID, and disk conflicts without modifying disk or ledger", t => {
  const f = fixture(t), s = f.service();
  const v1 = body("demo", "v1\n");
  const v2 = body("demo", "v2\n");
  f.put(v1, "demo");
  f.approveAction(s, { name: "demo", action: "update", rationale: "Update", content: v2 });
  const e = ok(s.history("demo")).entries![0]!;
  const ledgerBytes = readFileSync(f.ledger);

  for (const id of ["", e.entryId.slice(0, 8), e.entryId.slice(0, 63), "0".repeat(64)]) {
    err(s.rollback(id, e.digest), "missing");
  }
  for (const digest of ["", e.digest.slice(0, 8), e.digest.slice(0, 63), e.digest + "0", "0".repeat(64)]) {
    err(s.rollback(e.entryId, digest), "digest_mismatch");
  }
  assert.deepEqual(readFileSync(f.ledger), ledgerBytes);
  assert.equal(readFileSync(f.path(), "utf8"), v2);

  // Manual edit after update -> conflict.
  const manual = body("demo", "Manual edit must never be overwritten.\n");
  f.put(manual, "demo");
  assert.equal(ok(s.history("demo")).entries![0]!.canRollback, false);
  err(s.rollback(e.entryId, e.digest), "conflict");
  assert.equal(readFileSync(f.path(), "utf8"), manual);
  assert.deepEqual(readFileSync(f.ledger), ledgerBytes);
});

const ledgerMutations: Array<[string, (s: SkillLedgerStore) => void, boolean?]> = [
  ["wrong version", s => { (s as unknown as { version: number }).version = 2; }],
  ["unknown store field", s => { Object.assign(s, { extra: true }); }],
  ["duplicate entryId", s => { s.entries.push({ ...s.entries[0]! }); }],
  ["digest tamper", s => { s.entries[0]!.rationale = "tampered"; }],
  ["non-derived entryId", s => { s.entries[0]!.entryId = "a".repeat(64); }, true],
  ["missing blob", s => { delete s.blobs[s.entries[0]!.afterHash]; }],
  ["blob hash mismatch", s => { s.blobs[s.entries[0]!.afterHash] = body("demo", "corrupted\n"); }],
  ["orphan blob", s => { const x = body("orphan", "orphan\n"); s.blobs[sha(x)] = x; }],
  ["control char rationale", s => { s.entries[0]!.rationale = "bad\u202e"; }, true],
  ["secret rationale", s => { s.entries[0]!.rationale = "password=offline-fixture-secret"; }, true],
  ["create with non-missing beforeHash", s => { s.entries[0]!.beforeHash = s.entries[0]!.afterHash; }, true],
];

for (const [label, mutate, resign] of ledgerMutations)
  test("corrupt or tampered skill-ledger.json fails closed: " + label, t => {
    const f = fixture(t), s = f.service();
    f.approveAction(s, { name: "demo", action: "create", rationale: "Create", content: body("demo") });
    const e = ok(s.history()).entries![0]!;
    const store = f.readLedger();
    mutate(store);
    if (resign) for (const item of store.entries) {
      item.digest = skillLedgerDigest(item);
    }
    f.writeLedger(store);
    const rawBefore = readFileSync(f.ledger);

    let errors = 0;
    const onLedgerError = () => { errors++; };
    assert.equal(err(f.service({ onLedgerError }).history(), "state_invalid").readOnly, true);
    assert.equal(err(f.service({ onLedgerError }).showHistory(e.entryId), "state_invalid").readOnly, true);
    assert.equal(err(f.service({ onLedgerError }).rollback(e.entryId, e.digest), "state_invalid").readOnly, true);
    assert.equal(errors, 3);
    assert.deepEqual(readFileSync(f.ledger), rawBefore);
    assert.equal(existsSync(f.lock), false);
    assert.equal(readFileSync(f.path(), "utf8"), body("demo"));
  });

for (const kind of ["invalid-json", "utf8", "NUL", "oversize", "unreadable", "symlink", "hardlink", "directory"] as const)
  test("unsafe skill-ledger.json file fails closed without overwrite: " + kind, t => {
    const f = fixture(t), s = f.service();
    f.approveAction(s, { name: "demo", action: "create", rationale: "Create", content: body("demo") });
    const e = ok(s.history()).entries![0]!;
    if (kind === "invalid-json") writeFileSync(f.ledger, "{broken");
    if (kind === "utf8") writeFileSync(f.ledger, Buffer.from([0xff, 0xfe]));
    if (kind === "NUL") writeFileSync(f.ledger, "{}\0");
    if (kind === "oversize") writeFileSync(f.ledger, " ".repeat(MAX_SKILL_LEDGER_BYTES + 1));
    if (kind === "unreadable") chmodSync(f.ledger, 0);
    if (kind === "symlink") { renameSync(f.ledger, f.ledger + ".target"); symlinkSync(f.ledger + ".target", f.ledger); }
    if (kind === "hardlink") linkSync(f.ledger, f.ledger + ".target");
    if (kind === "directory") { unlinkSync(f.ledger); mkdirSync(f.ledger); }

    const stat = lstatSync(f.ledger);
    let ledgerErrors = 0;
    const onLedgerError = () => { ledgerErrors++; };
    assert.equal(err(f.service({ onLedgerError }).history(), "state_invalid").readOnly, true);
    assert.equal(err(f.service({ onLedgerError }).rollback(e.entryId, e.digest), "state_invalid").readOnly, true);
    assert.equal(ledgerErrors, 2);
    assert.equal(lstatSync(f.ledger).ino, stat.ino);
    assert.equal(existsSync(f.lock), false);

    // Crucial invariant: corrupt ledger must NEVER break approve() or leave skills.lock stuck!
    let approveLedgerErr = 0;
    const approving = f.service({ onLedgerError: () => { approveLedgerErr++; } });
    const next = body("demo", "Still approvable.\n");
    const approved = f.approveAction(approving, { name: "demo", action: "update", rationale: "Update", content: next });
    assert.equal(approved.status, "approved");
    assert.equal(approveLedgerErr, 1);
    assert.equal(readFileSync(f.path(), "utf8"), next);
    assert.equal(existsSync(f.lock), false);

    if (kind === "unreadable") chmodSync(f.ledger, 0o600);
  });

for (const failure of ["hook-throws", "ledger-replaced", "lock-replaced"] as const)
  test(`rollback disk apply followed by receipt failure retains skills.lock and returns approval_uncertain: ${failure}`, t => {
    const f = fixture(t), s = f.service();
    const v1 = body("demo", "v1\n");
    const v2 = body("demo", "v2\n");
    f.put(v1, "demo");
    f.approveAction(s, { name: "demo", action: "update", rationale: "Update", content: v2 });
    const e = ok(s.history("demo")).entries![0]!;

    let ledgerErrors = 0;
    const svc = f.service({
      onLedgerError: () => { ledgerErrors++; },
      afterRollbackDiskApply: () => {
        if (failure === "hook-throws") throw new Error("simulated post-disk failure");
        if (failure === "ledger-replaced") {
          renameSync(f.ledger, f.ledger + ".old");
          writeFileSync(f.ledger, "unrelated ledger\n");
        } else {
          renameSync(f.lock, f.lock + ".old");
          writeFileSync(f.lock, "other owner\n");
        }
      },
    });
    const res = err(svc.rollback(e.entryId, e.digest), "approval_uncertain");
    assert.equal(res.readOnly, true);
    assert.equal(readFileSync(f.path(), "utf8"), v1, "disk was already rolled back");
    assert.equal(existsSync(f.lock), true, "skills.lock must be retained across process restarts");
    if (failure !== "hook-throws") assert.equal(ledgerErrors, 1);

    // Same service is latched read-only; another process sees busy.
    err(svc.rollback(e.entryId, e.digest), "state_invalid");
    err(f.child("rollback", [e.entryId, e.digest]), "busy");
    if (failure !== "ledger-replaced") {
      const hist = ok(f.service().history("demo"));
      assert.equal(hist.readOnly, true);
      assert.equal(hist.entries![0]!.canRollback, false);
    }
  });

test("pre-commit ledger/lock tampering refuses rollback before touching SKILL.md", t => {
  const f = fixture(t), s = f.service();
  const v1 = body("demo", "v1\n");
  const v2 = body("demo", "v2\n");
  f.put(v1, "demo");
  f.approveAction(s, { name: "demo", action: "update", rationale: "Update", content: v2 });
  const e = ok(s.history("demo")).entries![0]!;
  const beforeLedger = readFileSync(f.ledger);

  const svc = f.service({
    beforeDiskCommit: () => {
      renameSync(f.ledger, f.ledger + ".old");
      writeFileSync(f.ledger, beforeLedger);
    },
  });
  err(svc.rollback(e.entryId, e.digest), "state_invalid");
  assert.equal(readFileSync(f.path(), "utf8"), v2, "SKILL.md must remain untouched");
  assert.equal(existsSync(f.lock), false);
});

test("SkillLedgerFiles rejects state dir overlapping brain or stateFile aliases", t => {
  const f = fixture(t);
  for (const stateFile of [resolve(f.brain, "state.json"), f.ledger, f.lock]) {
    assert.throws(() => new SkillLedgerFiles({ ...f.options, stateFile }), SkillLedgerError);
  }
  assert.equal(ledgerEntryHasUnsafeControl({ rationale: "ok", beforeHash: "missing", afterHash: "missing" }), false);
  assert.equal(ledgerEntryHasUnsafeControl({ rationale: "bad\u202e", beforeHash: "missing", afterHash: "missing" }), true);
});

test("bilingual ledger formatting shows rollback effect, full hashes, and strips commands on unsafe controls", t => {
  const f = fixture(t), s = f.service();
  const v1 = body("demo", "Old line\n");
  const v2 = body("demo", "New line\n");
  f.put(v1, "demo");
  f.approveAction(s, { name: "demo", action: "update", rationale: "Improve workflow", content: v2 });
  const hist = ok(s.history("demo")).entries!;
  const detail = entry(s.showHistory(hist[0]!.entryId));

  for (const locale of ["en", "zh"] as const) {
    const summary = formatSkillLedgerSummary(hist[0]!, 0, locale);
    assert.match(summary, /demo/);
    assert.ok(summary.includes(hist[0]!.recordedAt));
    assert.ok(summary.includes(locale === "zh" ? "可回滚" : "rollbackable"));

    const rendered = formatSkillLedgerDetails(detail, locale, { commandPrefix: "/skills" });
    assert.ok(rendered.includes(detail.entryId));
    assert.ok(rendered.includes(detail.digest));
    assert.ok(rendered.includes(`/skills rollback ${detail.entryId} ${detail.digest}`));
    assert.match(rendered, /-Old line/);
    assert.match(rendered, /\+New line/);

    const unsafe = { ...detail, rationale: "Safe\u202eHidden\u001b[31m" };
    const safeRendered = formatSkillLedgerDetails(unsafe, locale, { commandPrefix: "/skills" });
    assert.doesNotMatch(safeRendered, /[\u202e\u001b]/);
    assert.doesNotMatch(safeRendered, /\/skills rollback/);
    assert.doesNotMatch(formatSkillLedgerSummary(unsafe, 0, locale), /[\u202e\u001b]/);
  }
});

test("CLI parses history and rollback arguments and executes full offline history + rollback lifecycle", t => {
  const id = "a".repeat(64), digest = "b".repeat(64);
  assert.deepEqual(parseSkillsArgs(["history"]), { action: "history", name: undefined, limit: 20, json: false, envFile: undefined });
  assert.deepEqual(parseSkillsArgs(["history", "demo", "--limit", "5", "--json", "--env-file", "offline.env"]),
    { action: "history", name: "demo", limit: 5, json: true, envFile: "offline.env" });
  assert.deepEqual(parseSkillsArgs(["history", "--limit", "50", "demo"]),
    { action: "history", name: "demo", limit: 50, json: false, envFile: undefined });
  assert.deepEqual(parseSkillsArgs(["rollback", id, "--json", digest]),
    { action: "rollback", id, digest, json: true, envFile: undefined });

  for (const bad of [
    ["history", "a", "b"],
    ["history", "--limit"],
    ["history", "--limit", "0"],
    ["history", "--limit", "51"],
    ["history", "--limit", "-1"],
    ["history", "--limit", "1.5"],
    ["history", "--limit", "01"],
    ["history", "--limit", "abc"],
    ["history", "--limit", "5", "--limit", "10"],
    ["proposals", "--limit", "5"],
    ["rollback"],
    ["rollback", id],
    ["rollback", id, digest, "extra"],
    ["rollback", "--all", id, digest],
  ]) {
    assert.throws(() => parseSkillsArgs(bad), /usage/, JSON.stringify(bad));
  }

  const f = fixture(t), s = f.service();
  const exec = (args: string[]) => executeSkillsArgs(s, parseSkillsArgs(args));

  // Empty history formatting
  for (const locale of ["en", "zh"] as const) {
    assert.ok(formatSkillsCliResult(exec(["history"]), locale));
  }

  // Create -> update -> history -> rollback via CLI
  const v1 = body("demo", "CLI v1\n");
  const v2 = body("demo", "CLI v2\n");
  const p1 = proposal(exec(["propose", JSON.stringify({ name: "demo", action: "create", rationale: "CLI create", content: v1 })]));
  ok(exec(["approve", p1.proposalId, p1.digest]));
  f.advance(1000);
  const p2 = proposal(exec(["propose", JSON.stringify({ name: "demo", action: "update", rationale: "CLI update", content: v2 })]));
  ok(exec(["approve", p2.proposalId, p2.digest]));

  const histRes = ok(exec(["history", "demo", "--limit", "5"]));
  assert.equal(histRes.entries!.length, 2);
  const latest = histRes.entries![0]!;
  for (const locale of ["en", "zh"] as const) {
    const out = formatSkillsCliResult(histRes, locale);
    assert.ok(out.includes(latest.entryId));
    assert.ok(out.includes(latest.digest));
  }

  f.advance(1000);
  const rbRes = ok(exec(["rollback", latest.entryId, latest.digest]));
  assert.equal(readFileSync(f.path(), "utf8"), v1);
  for (const locale of ["en", "zh"] as const) {
    const out = formatSkillsCliResult(rbRes, locale);
    assert.ok(out.includes(`wanda skills rollback ${rbRes.entry!.entryId} ${rbRes.entry!.digest}`));
  }
});
