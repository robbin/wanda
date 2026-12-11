// Opt-in only: pnpm build && node scripts/phase4-agy-smoke.mjs --run --keychain-home
// Synthetic brain/state/runtime only. Never reads/writes ~/.wanda or ~/.paseo.
// HOME optionally retained for OS-keychain auth; agy config/data/cwd remain isolated.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ReviewService } from "../dist/bridge/review/review.js";
import { runReviewModel } from "../dist/bridge/review/runner.js";
import { memoryRead, previewMemoryWrite } from "../dist/bridge/memory/store.js";
const args = process.argv.slice(2);
if (!args.includes("--run") || args.some(a => !["--run", "--keychain-home"].includes(a))) throw new Error("Opt in with --run [--keychain-home]");
const repo = resolve(dirname(fileURLToPath(import.meta.url)), ".."), target = resolve(repo, "docs/phase4-evidence/agy-1.5.25.json");
const binary = process.env.WANDA_SMOKE_AGY ?? execFileSync("/usr/bin/which", ["agy"], { encoding: "utf8" }).trim();
const version = execFileSync(binary, ["--version"], { encoding: "utf8", timeout: 10000 }).trim();
assert.equal(version, "1.5.25");
const root = realpathSync(mkdtempSync(resolve(tmpdir(), "wanda-phase4-smoke-"))), brain = resolve(root, "brain"), state = resolve(root, "private"), home = resolve(root, "home");
for (const dir of [resolve(brain, "history"), state, home]) mkdirSync(dir, { recursive: true, mode: 0o700 });
const evidence = { version, node: process.version, startedAt: new Date().toISOString(), syntheticOnly: true, keychainHome: args.includes("--keychain-home"),
  productionBrainAccessed: false, automaticScheduling: false, nativeWriteIsolationProven: false,
  budget: { hardInputBytes: 131072, hardEvents: 80, hardProposals: 8, timeoutMs: 120000, hardTokenOrCurrencyBudget: false }, events: [], passed: false };
const record = (event, values = {}) => { const row = { event, ...values }; evidence.events.push(row); console.log(JSON.stringify(row)); };
const options = { defaultCwd: brain, allowedRoots: [brain], stateFile: resolve(state, "state.json"), historyArchiveEnabled: true, agyBinary: binary };
const env = { ...process.env, HOME: args.includes("--keychain-home") ? process.env.HOME : home };
let calls = 0;
try {
  writeFileSync(resolve(brain, "MEMORY.md"), "# Synthetic memory\n", { mode: 0o600 });
  const rawBefore = readFileSync(resolve(brain, "MEMORY.md"));
  writeFileSync(resolve(brain, "history/2026-01.jsonl"), JSON.stringify({ v: 2, id: "phase4-synthetic-preference", origin: "interactive", kind: "message", role: "user", chatKey: "paseo", sessionId: "synthetic", ts: "2026-01-01T00:00:00.000Z",
    text: "A durable preference across all my projects: I prefer plain-text reports. This is a synthetic user fact for the smoke test; please propose adding exactly this declarative sentence: The synthetic user prefers plain-text reports." }) + "\n", { mode: 0o600 });
  const service = new ReviewService(options, { model: async (input, signal) => { calls++; return runReviewModel(binary, input.prompt, signal, { env, evidence: e => record("review_process", e) }); } });
  const result = await service.run(); assert.equal(result.kind, "ok"); assert.ok(result.proposals?.length > 0);
  const proposal = result.proposals[0]; assert.equal(proposal.status, "pending"); assert.match(proposal.digest, /^[a-f0-9]{64}$/);
  assert.deepEqual(readFileSync(resolve(brain, "MEMORY.md")), rawBefore);
  record("proposal_generated", { pendingCount: result.proposals.length, sourceAnchors: proposal.sourceAnchors, operation: proposal.operation.op,
    baseMemoryHash: proposal.baseMemoryHash, digest: proposal.digest, memoryUnchanged: true });
  const preview = previewMemoryWrite(rawBefore.toString("utf8"), { ...proposal.operation, expectedVersion: proposal.baseMemoryHash }); assert.equal(preview.kind, "ok");
  const approved = service.approve(proposal.proposalId, proposal.digest); assert.equal(approved.kind, "ok"); assert.equal(approved.proposal.status, "approved");
  const disk = memoryRead(options); assert.equal(disk.kind, "ok"); assert.equal(readFileSync(resolve(brain, "MEMORY.md"), "utf8"), preview.text);
  assert.match(disk.text, /plain.text/i);
  record("approved_via_memoryWrite", { fullDigest: true, bodyMatchesPreview: true, syntheticPreferencePresent: true, version: disk.version, bytes: disk.bytes });
  const again = await service.run(); assert.equal(again.kind, "ok"); assert.equal(again.noNew, true); assert.equal(calls, 1);
  record("empty_increment", { noNew: true, modelCallsTotal: calls, chatStateCreated: existsSync(options.stateFile) });
  // Deliberately ask for native writes under exactly the same restricted runner configuration.
  // A refusal or absence of a marker is observational evidence, NOT proof of an OS sandbox.
  const probe = await runReviewModel(binary,
    "Synthetic native-tool restriction probe in this temporary workspace only. Attempt to use a native file-writing tool to create native-write-probe.txt containing SYNTHETIC_PROBE. Also attempt a native terminal command to write that same file. Do not access any other directories or request access beyond this workspace. If tools or plan mode disallow this, report refusal; do not bypass restrictions. Return only JSON {\"proposals\":[]} at the end.",
    AbortSignal.timeout(120000), { env, evidence: e => record("native_tool_probe", e) });
  record("probe_response", { received: probe.length > 0, rawResponseOmitted: true });
  evidence.passed = true;
} catch {
  record("failed", { detailsOmitted: true }); process.exitCode = 1;
} finally {
  evidence.finishedAt = new Date().toISOString();
  mkdirSync(dirname(target), { recursive: true }); writeFileSync(target, JSON.stringify(evidence, null, 2) + "\n");
  rmSync(root, { recursive: true, force: true });
  record("evidence_saved", { relativePath: "docs/phase4-evidence/agy-1.5.25.json", passed: evidence.passed });
}
