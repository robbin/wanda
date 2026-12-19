import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, rmSync, realpathSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { ReviewService, type ReviewResult } from "../src/bridge/review/review.js";

type ReviewModel = (input: { events: { anchor: string }[]; prompt: string }, signal: AbortSignal) => Promise<unknown>;
export function reviewFixture(t: TestContext) {
  const root = mkdtempSync(resolve(tmpdir(), "wanda-review-test-")), brain = resolve(root, "brain"), state = resolve(root, "private");
  mkdirSync(resolve(brain, "history"), { recursive: true }); mkdirSync(state);
  const options = { defaultCwd: brain, allowedRoots: [brain], stateFile: resolve(state, "state.json"), historyArchiveEnabled: true };
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const archive = (rows: unknown[], month = "2026-01", append = false) => (append ? appendFileSync : writeFileSync)(resolve(brain, "history", month + ".jsonl"), rows.map(r => JSON.stringify(r)).join("\n") + "\n");
  const row = (id: string, overrides = {}) => ({ v: 2, id, origin: "interactive", kind: "message", role: "user", chatKey: "paseo", sessionId: "s", ts: "2026-01-01T00:00:00.000Z", text: "The user prefers plain text.", ...overrides });
  const candidate = (anchors: string[], text = "The user prefers plain text.\n") => ({ operation: { op: "add" as const, text }, sourceAnchors: anchors, rationale: "Explicit durable preference.", uncertainty: "Confirm scope." });
  const model: ReviewModel = async input => ({ proposals: [candidate(input.events.map(e => e.anchor))] });
  const service = (m: ReviewModel = model, extra?: { now: () => Date }) => new ReviewService(options, async (prompt, signal) => {
    const events = JSON.parse(prompt.split("\n").at(-1)!).newEvents;
    return JSON.stringify(await m({ prompt, events }, signal));
  }, extra?.now);
  return { root, brain, state, options, archive, row, candidate, model, service };
}
export function piReviewProfileFixture(t: TestContext) {
  const f = reviewFixture(t), home = realpathSync(f.root);
  const profile = resolve(home, "bots/alpha/pi-agent"), binary = resolve(home, "pi.mjs"), trace = resolve(home, "trace");
  for (const dir of [resolve(home, ".pi/agent"), profile]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(binary, `#!${process.execPath}
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(trace)}, JSON.stringify({
  dir: process.env.PI_CODING_AGENT_DIR,
  leaked: ["TELEGRAM_BOT_TOKEN", "OTHER_API_KEY"].filter(key => key in process.env)
}));
process.env.PI_FIXTURE_MODE = "review";
await import(${JSON.stringify(new URL("./fixture-pi.mjs", import.meta.url).href)});`, { mode: 0o700 });
  const env = { DEFAULT_CWD: f.brain, ALLOWED_CWD_ROOTS: home, STATE_FILE: f.options.stateFile,
    AGENT_BACKEND: "pi", PI_BINARY: binary, PI_CODING_AGENT_DIR: "~/bots/alpha/pi-agent" };
  return { ...f, home, profile, env, trace: () => JSON.parse(readFileSync(trace, "utf8")) };
}

export function ok(result: ReviewResult): Extract<ReviewResult, { kind: "ok" }> { assert.equal(result.kind, "ok", JSON.stringify(result)); return result as Extract<ReviewResult, { kind: "ok" }>; }
export function err(result: ReviewResult, code: string): void { assert.equal(result.kind, "error"); if (result.kind === "error") assert.equal(result.error, code); }
