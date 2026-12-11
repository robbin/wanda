import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, existsSync, rmSync, renameSync } from "node:fs";
import { resolve } from "node:path";
import { reviewFixture, ok, err } from "./review-helpers.js";
import { ReviewFiles } from "../src/bridge/review/files.js";
import { ReviewService } from "../src/bridge/review/review.js";
import { REVIEW_LIMITS } from "../src/bridge/review/history.js";

test("new appends after proposal/cursor crash cannot expand replay batch or repeat model", async t => {
  const f = reviewFixture(t); f.archive([f.row("a")]); let calls = 0;
  const model = async () => { calls++; return { proposals: [f.candidate([calls === 1 ? "a" : "b"], "Fact " + calls + "\n")] }; };
  err(await f.service(model, { afterProposalsSaved: () => { throw new Error("crash"); } }).run(), "state_invalid");
  f.archive([f.row("b")], "2026-01", true);
  const recovered = f.service(model); const result = ok(await recovered.run()); assert.equal(result.recovered, true); assert.equal(result.consumed, 1); assert.equal(calls, 1);
  assert.equal(ok(await recovered.run()).consumed, 1); assert.equal(calls, 2); assert.equal(ok(recovered.list()).proposals!.length, 2);
});
test("persist proposal failure cannot advance cursor; corrupt commit pairing fails closed", async t => {
  const f = reviewFixture(t); f.archive([f.row("a")]);
  const original = ReviewFiles.prototype.save;
  const mock = t.mock.method(ReviewFiles.prototype, "save", function (this: ReviewFiles, name: "review-state.json" | "review-proposals.json", value: unknown) {
    if (name === "review-proposals.json") throw new Error("injected failure"); return original.call(this, name, value);
  });
  err(await f.service().run(), "state_invalid"); assert.equal(existsSync(resolve(f.state, "review-state.json")), false); mock.mock.restore();
  ok(await f.service().run()); const statePath = resolve(f.state, "review-state.json"), state = JSON.parse(readFileSync(statePath, "utf8"));
  state.files["2026-01.jsonl"].offset = 1; writeFileSync(statePath, JSON.stringify(state));
  const s = f.service(); assert.equal(ok(s.list()).readOnly, true); err(await s.run(), "state_invalid");
});
test("memory succeeds but status persistence fails: report uncertain, never blindly apply twice", async t => {
  const f = reviewFixture(t); f.archive([f.row("a")]); const s = f.service(), p = ok(await s.run()).proposals![0]!;
  const mock = t.mock.method(ReviewFiles.prototype, "save", () => { throw new Error("injected status failure"); });
  err(s.approve(p.proposalId, p.digest), "approval_uncertain"); const disk = readFileSync(resolve(f.brain, "MEMORY.md")); mock.mock.restore();
  const restarted = f.service(); assert.equal(ok(restarted.show(p.proposalId)).proposal!.status, "pending"); err(restarted.approve(p.proposalId, p.digest), "conflict");
  assert.deepEqual(readFileSync(resolve(f.brain, "MEMORY.md")), disk);
});
test("deleted proposal state with nonempty cursor is not recreated; missing cursor after later commits cannot replay", async t => {
  const f = reviewFixture(t); f.archive([f.row("a")]); ok(await f.service().run());
  f.archive([f.row("b")], "2026-02"); ok(await f.service().run());
  const proposalPath = resolve(f.state, "review-proposals.json"), statePath = resolve(f.state, "review-state.json");
  renameSync(proposalPath, proposalPath + ".backup"); const missing = f.service(); assert.equal(ok(missing.list()).readOnly, true); err(await missing.run(), "state_invalid"); assert.equal(existsSync(proposalPath), false);
  renameSync(proposalPath + ".backup", proposalPath); rmSync(statePath); err(await f.service().run(), "state_invalid"); assert.equal(existsSync(statePath), false);
});
test("late append to an older month is consumed; same-inode truncate retaining anchor can reposition", async t => {
  const f = reviewFixture(t); f.archive([f.row("a"), f.row("ignored", { kind: "partial" })]); f.archive([f.row("b")], "2026-02"); ok(await f.service().run());
  // The last committed anchor is ignored; retaining it allows explicit reposition after truncation.
  f.archive([f.row("ignored", { kind: "partial" }), f.row("late")]);
  const s = f.service(async input => { assert.deepEqual(input.events.map(e => e.anchor), ["late"]); return { proposals: [] }; });
  assert.equal(ok(await s.run()).consumed, 1); assert.equal(ok(await s.run()).noNew, true);
});
test("input bytes bound whole prompt and secondary redaction precedes clipping; source summaries limited", async t => {
  const f = reviewFixture(t); f.archive(Array.from({ length: 10 }, (_, i) => f.row("e" + i, { text: "password=secret-not-visible\n" + "汉".repeat(15000) })));
  let count = 0;
  const s = f.service(async input => {
    count = input.events.length; assert.ok(count < 10); assert.ok(Buffer.byteLength(input.prompt) <= REVIEW_LIMITS.inputBytes); assert.doesNotMatch(input.prompt, /secret-not-visible/);
    return { proposals: [f.candidate(input.events.map(e => e.anchor))] };
  });
  const result = ok(await s.run()), p = result.proposals![0]!; assert.equal(result.consumed, count); assert.equal(result.budgetReached, true);
  assert.ok(Buffer.byteLength(p.contextSummary) <= 2400); assert.doesNotMatch(p.contextSummary, /secret-not-visible/);
});
test("disabled archive and explicit cancellation never call model or touch memory", async t => {
  const f = reviewFixture(t); f.archive([f.row("a")]); let calls = 0; const model = async () => { calls++; return { proposals: [] }; };
  err(await new ReviewService({ ...f.options, historyArchiveEnabled: false }, { model }).run(), "disabled");
  err(await f.service(model).run({ signal: AbortSignal.abort() }), "cancelled"); assert.equal(calls, 0); assert.equal(existsSync(resolve(f.state, "review-state.json")), false);
});
