import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { ReviewService, type ReviewModel, type ReviewResult } from "../src/bridge/review/review.js";

export function reviewFixture(t: TestContext) {
  const root = mkdtempSync(resolve(tmpdir(), "wanda-review-test-")), brain = resolve(root, "brain"), state = resolve(root, "private");
  mkdirSync(resolve(brain, "history"), { recursive: true }); mkdirSync(state);
  const options = { defaultCwd: brain, allowedRoots: [brain], stateFile: resolve(state, "state.json"), historyArchiveEnabled: true };
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const archive = (rows: unknown[], month = "2026-01", append = false) => (append ? appendFileSync : writeFileSync)(resolve(brain, "history", month + ".jsonl"), rows.map(r => JSON.stringify(r)).join("\n") + "\n");
  const row = (id: string, overrides = {}) => ({ v: 2, id, origin: "interactive", kind: "message", role: "user", chatKey: "paseo", sessionId: "s", ts: "2026-01-01T00:00:00.000Z", text: "The user prefers plain text.", ...overrides });
  const candidate = (anchors: string[], text = "The user prefers plain text.\n") => ({ operation: { op: "add" as const, text }, sourceAnchors: anchors, rationale: "Explicit durable preference.", uncertainty: "Confirm scope." });
  const model: ReviewModel = async input => ({ proposals: [candidate(input.events.map(e => e.anchor))] });
  const service = (m: ReviewModel = model, extra = {}) => new ReviewService(options, { model: m, ...extra });
  return { root, brain, state, options, archive, row, candidate, model, service };
}
export function ok(result: ReviewResult): Extract<ReviewResult, { kind: "ok" }> { assert.equal(result.kind, "ok", JSON.stringify(result)); return result as Extract<ReviewResult, { kind: "ok" }>; }
export function err(result: ReviewResult, code: string): void { assert.equal(result.kind, "error"); if (result.kind === "error") assert.equal(result.error, code); }
