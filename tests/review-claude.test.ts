import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runClaudeReviewModel, type ReviewRunnerEvidence } from "../src/bridge/review/runner.js";
import { REVIEW_LIMITS } from "../src/bridge/review/history.js";

const fixture = fileURLToPath(new URL("./fixture-claude.mjs", import.meta.url));
function run(scenario: string, controller = new AbortController(), timeoutMs = 5000) {
  let cwd = "", evidence: ReviewRunnerEvidence | undefined;
  const result = runClaudeReviewModel("claude", "offline", controller.signal, {
    timeoutMs, evidence: e => { evidence = e; }, env: { HOME: "/mock", TELEGRAM_BOT_TOKEN: "fixture", ANTHROPIC_API_KEY: "mock-auth-only",
      GEMINI_API_KEY: "ignored", CLAUDECODE: "1", NODE_OPTIONS: "bad", HTTPS_PROXY: "http://proxy:9999" },
    spawn: ((binary: string, args: string[], opts: Parameters<typeof spawn>[2]) => {
      assert.equal(binary, "claude"); assert.deepEqual(args, ["-p", "--verbose", "--input-format", "stream-json", "--output-format", "stream-json",
        "--safe-mode", "--tools", "", "--strict-mcp-config", "--no-session-persistence", "--permission-prompts", "none"]);
      cwd = String(opts!.cwd);
      assert.equal(opts!.detached, true); assert.equal(opts!.env!.ANTHROPIC_API_KEY, "mock-auth-only");
      assert.equal(opts!.env!.HTTPS_PROXY, "http://proxy:9999");
      for (const key of ["TELEGRAM_BOT_TOKEN", "GEMINI_API_KEY", "CLAUDECODE", "NODE_OPTIONS"]) assert.ok(!(key in opts!.env!));
      return spawn(process.execPath, [fixture, "-", scenario, ...args], opts!);
    }) as typeof spawn,
  });
  return { result, evidence: () => { assert.ok(cwd && !existsSync(cwd)); assert.ok(evidence?.cleanup); return evidence; } };
}
test("Claude review uses stdin and fresh no-tools process; requires clean exit and cleanup", async () => {
  const h = run("ok"); assert.equal(await h.result, '{"proposals":[]}');
  assert.equal(h.evidence().exitCode, 0); assert.equal(h.evidence().toolCallsObserved, 0);
});
test("Claude review ignores benign OAuth status but still inspects nested events", async () => {
  const h = run("auth"); assert.equal(await h.result, '{"proposals":[]}');
  assert.equal(h.evidence().toolCallsObserved, 0);
  const unsafe = run("auth-tool"); await assert.rejects(unsafe.result, /model_failed/);
  assert.equal(unsafe.evidence().toolCallsObserved, 1);
});
for (const scenario of ["missing", "tools", "mcp", "control", "tool", "nested", "result-tool", "hook", "exit", "truncated", "large", "scan"]) {
  test(`Claude review fails closed: ${scenario}`, async () => {
    const h = run(scenario); await assert.rejects(h.result, /model_failed/); h.evidence();
    if (scenario === "control") assert.equal(h.evidence().permissionRequestsDenied, 1);
  });
}
test("Claude review input, timeout, cancellation and missing executable", async () => {
  const c = new AbortController();
  await assert.rejects(runClaudeReviewModel("/offline/missing", "x".repeat(REVIEW_LIMITS.inputBytes + 1), c.signal), /history_budget/);
  await assert.rejects(runClaudeReviewModel("/offline/missing", "x", c.signal), /model_failed/);
  const timeout = run("wait", c, 100); await assert.rejects(timeout.result, /timeout/); assert.ok(timeout.evidence().aborted);
  const cancelled = run("wait", c); c.abort(); await assert.rejects(cancelled.result, /cancelled/); assert.ok(cancelled.evidence().aborted);
});
