import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { resolve } from "node:path";
import {
  findExpiredMemoryEntries, proposalDigest, proposalId, type ReviewProposal,
} from "../src/bridge/review/review.js";
import { ReviewFiles, hash } from "../src/bridge/review/files.js";
import { formatProposalDetails, formatProposalSummary } from "../src/bridge/review/format.js";
import { formatReviewResult } from "../src/bridge/review/cli.js";
import { listMemoryBackups, readMemoryBackup } from "../src/bridge/memory/backups.js";
import { buildSessionInstructions } from "../src/bridge/session/instructions.js";
import { t as i18nText } from "../src/i18n.js";
import { reviewFixture, ok } from "./review-helpers.js";
import { mockTelegram } from "./telegram-helpers.js";

test("findExpiredMemoryEntries skips frontmatter & opening file-level until, hashes slug safely, and fails closed on malformed frontmatter", async t => {
  const topicDoc = [
    "---",
    "summary: Wanda project · until 2026-01-01",
    "until: 2026-01-01",
    "---",
    "- First body item · until 2026-11-01",
    "- Active fact",
    "- Old milestone · until 2026-12-01",
  ].join("\n") + "\n";

  // Frontmatter already defines `until:`, so the first body line IS a regular scannable bullet.
  const entries = findExpiredMemoryEntries(topicDoc, "2026-12-11", { topic: "wanda", skipFrontmatter: true });
  assert.equal(entries.length, 2);
  assert.equal(entries[0]!.topic, "wanda");
  assert.equal(entries[0]!.lineNumber, 5);
  assert.equal(entries[1]!.lineNumber, 7);
  assert.equal(entries[1]!.removeText, "- Old milestone · until 2026-12-01\n");
  assert.match(entries[1]!.anchor, /^expiry:topic:[a-f0-9]{8}:2026-12-01:[a-f0-9]{12}$/);

  // Same expired line in MEMORY.md gets a distinct non-topic anchor.
  const coreEntries = findExpiredMemoryEntries("- Old milestone · until 2026-12-01\n", "2026-12-11");
  assert.notEqual(coreEntries[0]!.anchor, entries[1]!.anchor);

  // Without frontmatter `until:`, the opening content line's inline `· until` is file-level metadata and must NOT be removed.
  const headingUntilDoc = [
    "# Wanda project · until 2026-12-01",
    "- Keep this",
    "- Old task · until 2026-12-01",
  ].join("\n") + "\n";
  const headingEntries = findExpiredMemoryEntries(headingUntilDoc, "2026-12-11", { topic: "wanda", skipFrontmatter: true });
  assert.equal(headingEntries.length, 1);
  assert.equal(headingEntries[0]!.lineNumber, 3);
  assert.equal(headingEntries[0]!.removeText, "- Old task · until 2026-12-01\n");

  // Frontmatter without `until:` also preserves opening content line's file-level `· until`.
  const fmNoUntilDoc = "---\nsummary: Wanda\n---\n# Wanda · until 2026-12-01\n- Stale · until 2026-12-01\n";
  const fmNoUntilEntries = findExpiredMemoryEntries(fmNoUntilDoc, "2026-12-11", { topic: "wanda", skipFrontmatter: true });
  assert.equal(fmNoUntilEntries.length, 1);
  assert.equal(fmNoUntilEntries[0]!.lineNumber, 5);

  // Unclosed frontmatter fails closed (returns zero entries).
  const malformed = "---\nlocked: true\n- Old line · until 2026-12-01\n";
  assert.deepEqual(findExpiredMemoryEntries(malformed, "2026-12-11", { topic: "wanda", skipFrontmatter: true }), []);

  // Credential-like valid slug (`sk-abcdefghijkl`) must never collide with redactHistory or trigger state_invalid/degraded.
  const f = reviewFixture(t);
  const memDir = resolve(f.brain, "memory");
  fs.mkdirSync(memDir, { mode: 0o700 });
  fs.writeFileSync(resolve(memDir, "sk-abcdefghijkl.md"), "---\nsummary: SK project\n---\n- Temp · until 2026-12-01\n- Keep\n");
  const svc = f.service(async () => ({ proposals: [] }), { now: () => new Date("2026-12-11T08:00:00Z") });
  const run = ok(await svc.run());
  assert.equal(run.proposals?.length, 1);
  assert.equal(run.proposals![0]!.topic, "sk-abcdefghijkl");
  assert.equal(ok(svc.list()).readOnly, false);
});

test("zero-model expiry scan isolates identical lines across core and multiple topics, supports CRLF + frontmatter, and saves pre-write backups", async t => {
  const f = reviewFixture(t);
  const memDir = resolve(f.brain, "memory");
  fs.mkdirSync(memDir, { mode: 0o700 });
  const corePath = resolve(f.brain, "MEMORY.md");
  const alphaPath = resolve(memDir, "alpha.md");
  const betaPath = resolve(memDir, "beta.md");
  const lockedPath = resolve(memDir, "frozen.md");
  const roPath = resolve(memDir, "readonly.md");

  // Identical body lines across MEMORY.md, alpha (LF), and beta (CRLF + frontmatter).
  fs.writeFileSync(corePath, "- Shared expired · until 2026-12-01\n- Shared keep\n");
  fs.writeFileSync(alphaPath, "---\nsummary: Alpha\n---\n- Shared expired · until 2026-12-01\n- Shared keep\n");
  fs.writeFileSync(betaPath, "---\r\nsummary: Beta\r\n---\r\n- Shared expired · until 2026-12-01\r\n- Shared keep\r\n");
  fs.writeFileSync(lockedPath, "---\nsummary: Frozen\nlocked: true\n---\n- Locked expired · until 2026-12-01\n");
  fs.writeFileSync(roPath, "---\nsummary: RO\n---\n- RO expired · until 2026-12-01\n", { mode: 0o400 });
  t.after(() => { try { fs.chmodSync(roPath, 0o600); } catch { /* ignore */ } });

  let modelCalls = 0;
  const s1 = f.service(async () => { modelCalls++; return { proposals: [] }; }, {
    now: () => new Date("2026-12-11T08:00:00Z"),
  });

  const run = ok(await s1.run());
  assert.equal(modelCalls, 0);
  assert.equal(run.proposals?.length, 3);
  const coreProp = run.proposals!.find(p => p.topic === undefined)!;
  const alphaProp = run.proposals!.find(p => p.topic === "alpha")!;
  const betaProp = run.proposals!.find(p => p.topic === "beta")!;
  assert.ok(coreProp && alphaProp && betaProp);
  assert.equal(new Set([coreProp.proposalId, alphaProp.proposalId, betaProp.proposalId]).size, 3);

  // CLI and bilingual formatters surface memory/<slug>.md clearly.
  assert.match(formatProposalSummary(alphaProp, 0, "zh"), /memory\/alpha\.md/);
  assert.match(formatProposalDetails(alphaProp, "zh"), /目标文件：memory\/alpha\.md/);
  assert.match(formatProposalDetails(alphaProp, "en"), /Target: memory\/alpha\.md/);
  assert.match(formatReviewResult(run), /memory\/alpha\.md/);

  // Reload in fresh instance: reject alpha (suppressed permanently for alpha ONLY), approve beta (CRLF preserved + backup), approve core.
  const s2 = f.service(async () => ({ proposals: [] }), { now: () => new Date("2026-12-11T08:05:00Z") });
  ok(s2.reject(alphaProp.proposalId, alphaProp.digest));
  ok(s2.approve(betaProp.proposalId, betaProp.digest));
  assert.equal(fs.readFileSync(betaPath, "utf8"), "---\r\nsummary: Beta\r\n---\r\n- Shared keep\r\n");
  const backups = listMemoryBackups(f.options, "beta");
  assert.equal(backups.kind, "ok");
  assert.equal((backups as any).backups.length, 1);
  const snap = readMemoryBackup(f.options, (backups as any).backups[0].id);
  assert.equal(snap.kind, "ok");
  assert.match((snap as any).text, /Shared expired/);

  // Core proposal is unaffected by alpha rejection and beta approval.
  ok(s2.approve(coreProp.proposalId, coreProp.digest));
  assert.equal(fs.readFileSync(corePath, "utf8"), "- Shared keep\n");
  // Alpha keeps its line and stays suppressed on next run.
  assert.match(fs.readFileSync(alphaPath, "utf8"), /Shared expired/);
  assert.equal(ok(await s2.run()).noNew, true);
});

test("model routes project proposals to unlocked topics, binds digest, and handles bidirectional cross-run coverage", async t => {
  const f = reviewFixture(t);
  const memDir = resolve(f.brain, "memory");
  fs.mkdirSync(memDir, { mode: 0o700 });
  const wandaPath = resolve(memDir, "wanda.md");
  fs.writeFileSync(resolve(f.brain, "MEMORY.md"), "- Core fact\n");
  fs.writeFileSync(wandaPath, "---\nsummary: Wanda project\ncwd: ~/Code/Wanda\n---\n- Release v1.1 · until 2026-12-01\n");

  // First run (empty increment) creates a pending deterministic delete for wanda.md.
  const s1 = f.service(async () => ({ proposals: [] }), { now: () => new Date("2026-12-11T08:00:00Z") });
  const r1 = ok(await s1.run());
  assert.equal(r1.proposals?.length, 1);
  assert.equal(r1.proposals![0]!.topic, "wanda");
  const oldDelId = r1.proposals![0]!.proposalId;

  // New user history extends the Wanda deadline; model routes a topic patch and supersedes the old deterministic delete.
  f.archive([f.row("u-wanda", { role: "user", text: "Extend Wanda v1.1 deadline to 2026-12-31 and note zero deps." })]);
  let capturedPrompt = "";
  const s2 = f.service(async input => {
    capturedPrompt = input.prompt;
    return {
      proposals: [{
        topic: "wanda",
        operation: { op: "patch", oldText: "2026-12-01", text: "2026-12-31" },
        sourceAnchors: ["u-wanda"],
        rationale: "User extended Wanda project deadline.",
        uncertainty: "None.",
      }],
    };
  }, { now: () => new Date("2026-12-11T09:00:00Z") });
  const r2 = ok(await s2.run());
  assert.match(capturedPrompt, /Topic\/project routing/);
  assert.match(capturedPrompt, /"topic":"wanda"/);
  assert.equal(r2.proposals?.length, 1);
  const patchProp = r2.proposals![0]!;
  assert.equal(patchProp.topic, "wanda");
  assert.equal(patchProp.proposalId, proposalId(patchProp.inputAnchors, patchProp.operation, "wanda"));
  assert.notEqual(patchProp.digest, proposalDigest({ ...patchProp, topic: undefined } as Omit<ReviewProposal, "digest">));

  // Fresh service: old deterministic delete is expired, and empty-increment re-run stays suppressed while patch is pending.
  const s3 = f.service(async () => ({ proposals: [] }), { now: () => new Date("2026-12-11T09:05:00Z") });
  assert.equal(ok(s3.show(oldDelId)).proposal?.status, "expired");
  const r3 = ok(await s3.run());
  assert.equal(r3.noNew, true);

  // Approve patch -> updates memory/wanda.md cleanly with pre-write backup.
  ok(s3.approve(patchProp.proposalId, patchProp.digest));
  assert.match(fs.readFileSync(wandaPath, "utf8"), /Release v1\.1 · until 2026-12-31/);
});

test("topic review blocks operation.topic smuggling, frontmatter tampering, mid-run locks, and renders reviewLocked in Telegram", async t => {
  const f = reviewFixture(t);
  const memDir = resolve(f.brain, "memory");
  fs.mkdirSync(memDir, { mode: 0o700 });
  const wandaPath = resolve(memDir, "wanda.md");
  const plainPath = resolve(memDir, "plain.md");
  const lockedPath = resolve(memDir, "locked-one.md");
  fs.writeFileSync(resolve(f.brain, "MEMORY.md"), "- Core\n");
  fs.writeFileSync(wandaPath, "---\nsummary: Wanda\ncwd: ~/Code/Wanda\nuntil: 2026-12-31\n---\n- Fact 1\n");
  fs.writeFileSync(plainPath, "# Plain topic\n- Fact A\n");
  fs.writeFileSync(lockedPath, "---\nsummary: Locked\nlocked: true\n---\n- Secretless\n");
  f.archive([f.row("u-sec", { role: "user", text: "Update project notes." })]);

  // 1) Unknown/locked/invalid topics, operation.topic smuggling, and EVERY frontmatter-tampering variant fail with unsafe_proposal.
  for (const badCandidate of [
    { topic: "nonexistent", operation: { op: "add", text: "- X\n" } },
    { topic: "locked-one", operation: { op: "add", text: "- X\n" } },
    { topic: "../escape", operation: { op: "add", text: "- X\n" } },
    // operation.topic smuggling (outer topic omitted or mismatched, top-level or inside batch)
    { operation: { op: "add", text: "- Ghost\n", topic: "ghost" } },
    { operation: { op: "batch", operations: [{ op: "add", text: "- Ghost\n", topic: "ghost" }] } },
    { operation: { op: "batch", topic: "ghost", operations: [{ op: "add", text: "- Ghost\n" }] } },
    // Frontmatter tampering: remove closer, remove opener, remove entire block, prepend before opener, edit metadata, batch tamper
    { topic: "wanda", operation: { op: "remove", oldText: "---\n- Fact 1\n" } },
    { topic: "wanda", operation: { op: "patch", oldText: "---\nsummary: Wanda", text: "summary: Wanda" } },
    { topic: "wanda", operation: { op: "remove", oldText: "---\nsummary: Wanda\ncwd: ~/Code/Wanda\nuntil: 2026-12-31\n---\n" } },
    { topic: "wanda", operation: { op: "patch", oldText: "---\nsummary: Wanda", text: "Prepended\n---\nsummary: Wanda" } },
    { topic: "wanda", operation: { op: "patch", oldText: "summary: Wanda", text: "summary: Hijacked" } },
    { topic: "wanda", operation: { op: "patch", oldText: "cwd: ~/Code/Wanda", text: "locked: true" } },
    { topic: "wanda", operation: { op: "batch", operations: [{ op: "add", text: "- Ok\n" }, { op: "patch", oldText: "until: 2026-12-31", text: "until: 2099-01-01" }] } },
    // Introducing frontmatter on a frontmatter-less topic
    { topic: "plain", operation: { op: "patch", oldText: "# Plain topic", text: "---\nlocked: true\n---\n# Plain topic" } },
  ]) {
    const svc = f.service(async () => ({
      proposals: [{ ...badCandidate, sourceAnchors: ["u-sec"], rationale: "Test.", uncertainty: "None." }],
    }), { now: () => new Date("2026-12-11T08:00:00Z") });
    const res = await svc.run();
    assert.equal(res.kind, "error");
    assert.equal(res.error, "unsafe_proposal");
  }
  assert.equal(fs.existsSync(resolve(memDir, "ghost.md")), false);

  // 2) Tampered review-proposals.json with embedded operation.topic is rejected by checkedStore (state_invalid), never written.
  {
    const tf = reviewFixture(t);
    const badOp = { op: "add", text: "- Smuggled\n", topic: "ghost" } as unknown as ReviewProposal["operation"];
    const base = {
      operation: badOp,
      sourceAnchors: ["a1"],
      rationale: "Tampered",
      uncertainty: "None",
      proposalId: proposalId(["a1"], badOp),
      status: "pending" as const,
      inputAnchors: ["a1"],
      contextSummary: "user: hi",
      baseMemoryHash: "missing" as const,
      createdAt: "2026-12-11T08:00:00.000Z",
      expiresAt: "2026-12-18T08:00:00.000Z",
    };
    const tampered = { ...base, digest: proposalDigest(base) };
    const rf = new ReviewFiles(tf.options, true);
    rf.load("review-proposals.json");
    rf.save("review-proposals.json", { version: 1, proposals: [tampered], receipts: [] });
    const svc = tf.service();
    const listRes = svc.list();
    assert.equal(listRes.kind, "error");
    assert.equal(listRes.error, "state_invalid");
    const approveRes = svc.approve(tampered.proposalId, tampered.digest);
    assert.equal(approveRes.kind, "error");
    assert.equal(fs.existsSync(resolve(tf.brain, "memory", "ghost.md")), false);
  }

  // 3) Locking topic DURING model execution fails pre-save recheck with "locked" and leaves store/cursor untouched.
  const sMidLock = f.service(async () => {
    fs.chmodSync(wandaPath, 0o400);
    return {
      proposals: [{
        topic: "wanda",
        operation: { op: "add", text: "- Mid-run lock\n" },
        sourceAnchors: ["u-sec"], rationale: "Add fact.", uncertainty: "None.",
      }],
    };
  }, { now: () => new Date("2026-12-11T08:00:00Z") });
  const midLockRes = await sMidLock.run();
  fs.chmodSync(wandaPath, 0o600);
  assert.equal(midLockRes.kind, "error");
  assert.equal(midLockRes.error, "locked");

  // 4) Concurrent topic modification during model execution fails with conflict and leaves store/cursor untouched.
  const sConflict = f.service(async () => {
    fs.writeFileSync(wandaPath, "---\nsummary: Wanda\ncwd: ~/Code/Wanda\nuntil: 2026-12-31\n---\n- External edit\n");
    return {
      proposals: [{
        topic: "wanda",
        operation: { op: "add", text: "- Model add\n" },
        sourceAnchors: ["u-sec"], rationale: "Add fact.", uncertainty: "None.",
      }],
    };
  }, { now: () => new Date("2026-12-11T08:00:00Z") });
  const resConflict = await sConflict.run();
  assert.equal(resConflict.kind, "error");
  assert.equal(resConflict.error, "conflict");

  // 5) Locking topic AFTER proposal generation fails approve() with "locked" AND Telegram UI renders reviewLocked (en & zh).
  const sGen = f.service(async () => ({
    proposals: [{
      topic: "wanda",
      operation: { op: "add", text: "- Approved? No\n" },
      sourceAnchors: ["u-sec"], rationale: "Add fact.", uncertainty: "None.",
    }],
  }), { now: () => new Date("2026-12-11T08:00:00Z") });
  const generated = ok(await sGen.run());
  const prop = generated.proposals![0]!;
  fs.chmodSync(wandaPath, 0o400);
  t.after(() => { try { fs.chmodSync(wandaPath, 0o600); } catch { /* ignore */ } });
  const lockedApprove = sGen.approve(prop.proposalId, prop.digest);
  assert.equal(lockedApprove.kind, "error");
  assert.equal(lockedApprove.error, "locked");
  assert.equal(fs.readFileSync(wandaPath, "utf8"), "---\nsummary: Wanda\ncwd: ~/Code/Wanda\nuntil: 2026-12-31\n---\n- External edit\n");

  for (const locale of ["en", "zh"] as const) {
    const h = mockTelegram(t, { review: sGen }, "normal", { locale, languageCode: locale });
    await h.message(`/review approve ${prop.proposalId} ${prop.digest}`);
    const lastText = String(h.calls.filter(c => c.method === "sendMessage").at(-1)?.payload.text);
    assert.equal(lastText, i18nText(locale, "reviewLocked"));
  }
});

test("topic prompt budget never pushes valid core review into history_budget and never leaks excluded topics into expiredEntries", async t => {
  // Case A: Core prompt near 128 KiB still succeeds when adding a topic with 16 large expired lines; local scan still runs.
  {
    const f = reviewFixture(t);
    fs.writeFileSync(resolve(f.brain, "MEMORY.md"), "- Core " + "c".repeat(15_900) + "\n");
    // Prime 2 prior context events (~4 KiB each) plus 24 new events (~4.2 KiB each) so core prompt sits near 126 KiB.
    const ctxRows = [
      f.row("ctx-0", { role: "user", text: "Context 0: " + "k".repeat(4000) }),
      f.row("ctx-1", { role: "assistant", text: "Context 1: " + "k".repeat(4000) }),
    ];
    f.archive(ctxRows);
    ok(await f.service(async () => ({ proposals: [] }), { now: () => new Date("2026-12-11T07:00:00Z") }).run());
    const bigRows = Array.from({ length: 24 }, (_, i) =>
      f.row(`ev-${i}`, { role: "user", text: `Event ${i}: ` + "e".repeat(4000) }),
    );
    f.archive([...ctxRows, ...bigRows]);

    // Baseline without topics succeeds.
    const baseline = f.service(async () => ({ proposals: [] }), { now: () => new Date("2026-12-11T08:00:00Z") });
    assert.equal(ok(await baseline.run({ dryRun: true })).consumed, 24);

    // Add a topic with 16 large (~280 B) expired lines (~6 KiB) — must NOT push core batch into history_budget!
    const memDir = resolve(f.brain, "memory");
    fs.mkdirSync(memDir, { mode: 0o700 });
    const hugeExpired = Array.from({ length: 16 }, (_, i) =>
      `- Stale topic line ${i} ${"x".repeat(250)} · until 2026-12-01`,
    ).join("\n") + "\n";
    fs.writeFileSync(resolve(memDir, "heavy.md"), "---\nsummary: Heavy\n---\n" + hugeExpired + "- Pad " + "p".repeat(4000) + "\n");

    let capturedPrompt = "";
    const withHeavy = f.service(async input => {
      capturedPrompt = input.prompt;
      return { proposals: [] };
    }, { now: () => new Date("2026-12-11T08:00:00Z") });
    const res = ok(await withHeavy.run());
    assert.equal(res.consumed, 24);
    assert.ok(Buffer.byteLength(capturedPrompt, "utf8") <= 128 * 1024);
    // Excluded topic is absent from both `topics` and `expiredEntries` in prompt, yet local scan still produces 8 remove proposals.
    assert.doesNotMatch(capturedPrompt, /"topic":"heavy"/);
    assert.equal(res.proposals?.length, 8);
    assert.ok(res.proposals!.every(p => p.topic === "heavy"));
  }

  // Case B: Two 14 KiB topics (`alpha`, `beta`) exceed the 24 KiB topic cap -> `beta` excluded from BOTH `topics` and `expiredEntries`.
  {
    const f = reviewFixture(t);
    const memDir = resolve(f.brain, "memory");
    fs.mkdirSync(memDir, { mode: 0o700 });
    fs.writeFileSync(resolve(f.brain, "MEMORY.md"), "- Core\n");
    fs.writeFileSync(resolve(memDir, "alpha.md"), "---\nsummary: Alpha\n---\n- " + "a".repeat(14_000) + "\n");
    fs.writeFileSync(resolve(memDir, "beta.md"), "---\nsummary: Beta\n---\n- " + "b".repeat(14_000) + "\n- Beta stale · until 2026-12-01\n");
    f.archive([f.row("u1", { role: "user", text: "Check projects." })]);

    let capturedPrompt = "";
    const svc = f.service(async input => {
      capturedPrompt = input.prompt;
      return { proposals: [] };
    }, { now: () => new Date("2026-12-11T08:00:00Z") });
    const res = ok(await svc.run());
    assert.match(capturedPrompt, /"topic":"alpha"/);
    assert.doesNotMatch(capturedPrompt, /"topic":"beta"/);
    assert.doesNotMatch(capturedPrompt, /Beta stale/);
    // Local deterministic scan still produces beta's expired cleanup proposal!
    assert.equal(res.proposals?.length, 1);
    assert.equal(res.proposals![0]!.topic, "beta");
  }
});

test("legacy v1.1.0 review-proposals.json without topic field loads, validates digest, and approves cleanly", t => {
  const f = reviewFixture(t);
  const memPath = resolve(f.brain, "MEMORY.md");
  const initialMem = "- Legacy core\n";
  fs.writeFileSync(memPath, initialMem);
  const memHash = hash(Buffer.from(initialMem, "utf8"));
  const op = { op: "add" as const, text: "- Approved legacy item\n" };
  const inputAnchors = ["v2:legacy-1"];
  const id = proposalId(inputAnchors, op);
  const legacyBase = {
    operation: op,
    sourceAnchors: ["v2:legacy-1"],
    rationale: "Legacy v1.1.0 proposal without topic key.",
    uncertainty: "None.",
    proposalId: id,
    status: "pending" as const,
    inputAnchors,
    contextSummary: "user: remember legacy item",
    baseMemoryHash: memHash,
    createdAt: "2026-12-11T08:00:00.000Z",
    expiresAt: "2026-12-18T08:00:00.000Z",
  };
  const legacyProposal = { ...legacyBase, digest: proposalDigest(legacyBase) };
  const rf = new ReviewFiles(f.options, true);
  rf.load("review-proposals.json");
  rf.save("review-proposals.json", {
    version: 1,
    proposals: [legacyProposal],
    receipts: [],
  });

  const svc = f.service(async () => ({ proposals: [] }), { now: () => new Date("2026-12-11T09:00:00Z") });
  const listed = ok(svc.list());
  assert.equal(listed.proposals?.length, 1);
  assert.equal(listed.proposals![0]!.topic, undefined);
  ok(svc.approve(legacyProposal.proposalId, legacyProposal.digest));
  assert.equal(fs.readFileSync(memPath, "utf8"), "- Legacy core\n- Approved legacy item\n");
});

test("proactive topic memory nudge appears only when memory/ has valid topics (strict 0 extra bytes when absent)", t => {
  const f = reviewFixture(t);
  const withoutTopics = buildSessionInstructions(f.options).text;
  const emptyDirBaselineBytes = Buffer.byteLength(withoutTopics, "utf8");
  assert.doesNotMatch(withoutTopics, /brief closing line offering to update that memory\/<topic>\.md/);

  // Creating an empty memory/ directory also adds strictly 0 bytes.
  const memDir = resolve(f.brain, "memory");
  fs.mkdirSync(memDir, { mode: 0o700 });
  assert.equal(Buffer.byteLength(buildSessionInstructions(f.options).text, "utf8"), emptyDirBaselineBytes);
  assert.equal(buildSessionInstructions(f.options).text, withoutTopics);

  fs.writeFileSync(resolve(memDir, "wanda.md"), "---\nsummary: Wanda project\n---\n- Context\n");
  const withTopics = buildSessionInstructions(f.options).text;
  assert.match(withTopics, /brief closing line offering to update that memory\/<topic>\.md/);
  assert.match(withTopics, /stay silent on routine turns; never write without confirmation; skip \[locked\] topics/);
});
