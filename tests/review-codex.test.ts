import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, linkSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runCodexReviewModel, type ReviewRunnerEvidence } from "../src/bridge/review/runner.js";
import { ReviewService } from "../src/bridge/review/review.js";
import { loadBrainConfig } from "../src/config.js";
import { temp, until } from "./helpers.js";

function fixture(t: TestContext, scenario: string) {
  const root = temp(t), source = resolve(root, ".codex"), auth = resolve(source, "auth.json"), trace = resolve(root, "trace");
  const binary = resolve(root, "codex.mjs"), script = fileURLToPath(new URL("./fixture-codex.mjs", import.meta.url));
  mkdirSync(source, { mode: 0o700 });
  writeFileSync(auth, "{}", { mode: 0o600 }); writeFileSync(resolve(source, "config.toml"), "[mcp_servers.host_secret]");
  writeFileSync(binary, `#!${process.execPath}\nprocess.argv.splice(2,0,...${JSON.stringify([trace, scenario, source])});\nawait import(${JSON.stringify(script)});\n`, { mode: 0o700 });
  const env = { HOME: root, TELEGRAM_BOT_TOKEN: "fixture", NODE_OPTIONS: "--no-warnings", OPENAI_API_KEY: "fixture" };
  let evidence: ReviewRunnerEvidence | undefined;
  const controller = new AbortController();
  const run = (timeoutMs?: number) => runCodexReviewModel(binary, "synthetic", controller.signal, {
    env, model: "large", effort: "high", timeoutMs, evidence: e => { evidence = e; },
  });
  const rows = () => existsSync(trace) ? readFileSync(trace, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
  const verify = () => {
    assert.ok(evidence?.cleanup); assert.equal(readFileSync(auth, "utf8"), "{}");
    for (const s of rows().filter(r => r.startup)) {
      assert.equal(s.privateHome, 0o700); assert.equal(s.privateAuth, 0o600); assert.ok(!s.same && s.isolated);
      assert.equal(dirname(s.home), dirname(s.cwd)); assert.ok(!existsSync(dirname(s.home)));
      assert.doesNotMatch(s.config, /host_secret|wanda-brain/);
      for (const key of ["hooks", "plugins", "apps", "shell_tool", "include_instructions"]) assert.ok(s.config.includes(key + " = false"));
    }
    return evidence;
  };
  return { root, auth, binary, env, controller, run, rows, verify };
}

test("Codex Review isolates auth, retries preflight only, verifies no tools and constrains output", async t => {
  const f = fixture(t, "review-retry"); assert.equal(await f.run(), '{"proposals":[]}');
  const rows = f.rows(); assert.equal(rows.filter(r => r.startup).length, 2);
  const calls = rows.filter(r => r.method).slice(1);
  assert.deepEqual(calls.map(r => r.method), ["initialize", "initialized", "thread/start", "mcpServerStatus/list", "hooks/list", "skills/list", "turn/start", "thread/unsubscribe"]);
  const thread = calls[2].params, turn = calls[6].params;
  assert.equal(thread.ephemeral, true); assert.equal(thread.sandbox, "read-only"); assert.deepEqual(thread.environments, []);
  assert.equal(thread.config, undefined); assert.deepEqual(thread.dynamicTools, []);
  assert.equal(turn.approvalPolicy, "untrusted"); assert.deepEqual(turn.sandboxPolicy, { type: "readOnly", networkAccess: false });
  assert.deepEqual(turn.outputSchema.required, ["proposals"]); assert.equal(turn.outputSchema.additionalProperties, false);
  assert.deepEqual([turn.model, turn.effort], ["large", "high"]);
  assert.equal(f.verify().toolCallsObserved, 0);
});
for (const scenario of ["mcp", "hooks", "skills", "tool", "approval", "form", "other", "after-submit", "error", "large"]) {
  test(`Codex Review rejects ${scenario} without replay or auth writeback`, async t => {
    const f = fixture(t, `review-${scenario}`);
    await assert.rejects(f.run(), /model_failed/);
    const evidence = f.verify(), rows = f.rows();
    assert.equal(rows.filter(r => r.startup).length, 1);
    assert.equal(rows.filter(r => r.method === "turn/start").length, ["mcp", "hooks", "skills"].includes(scenario) ? 0 : 1);
    if (scenario === "tool") assert.equal(evidence.toolCallsObserved, 1);
    if (["approval", "form", "other"].includes(scenario)) {
      const reply = rows.find(r => r.id === "callback-1");
      assert.ok(reply?.error?.code === -32601 || reply?.result?.decision === "decline" || reply?.result?.action === "decline");
    }
  });
}
test("Codex Review rejects linked or publicly readable auth before starting a process", async t => {
  for (const kind of ["symlink", "hardlink", "mode"]) {
    const f = fixture(t, "review");
    if (kind === "mode") chmodSync(f.auth, 0o644);
    else { renameSync(f.auth, f.auth + ".bak"); (kind === "symlink" ? symlinkSync : linkSync)(f.auth + ".bak", f.auth); }
    await assert.rejects(f.run(), /model_failed/); assert.deepEqual(f.rows(), []); f.verify();
  }
});
test("Codex Review reclaims descendants, handles cancellation and shares a bounded deadline", async t => {
  const f = fixture(t, "review-descendant"); await f.run(); f.verify();
  const pid = f.rows().find(r => r.pid).pid;
  await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } });
  const c = fixture(t, "review-hang"), result = c.run();
  await until(() => c.rows().some(r => r.method === "turn/start")); c.controller.abort();
  await assert.rejects(result, /cancelled/); c.verify();
  const timeout = fixture(t, "review-hang"); await assert.rejects(timeout.run(250), /timeout/); timeout.verify();
});
test("ReviewService routes Codex without fallback and commits only after complete safe output", async t => {
  for (const mode of ["review", "review-tool"]) {
    const f = fixture(t, mode), cwd = resolve(f.root, "brain"), stateFile = resolve(f.root, "state/state.json");
    mkdirSync(resolve(cwd, "history"), { recursive: true }); mkdirSync(dirname(stateFile));
    writeFileSync(resolve(cwd, "history/2026-01.jsonl"), JSON.stringify({ v: 2, id: "e1", origin: "interactive", kind: "message", role: "user",
      chatKey: "test", sessionId: "s", ts: "2026-01-01T00:00:00.000Z", text: "The user prefers plain text." }) + "\n");
    const env = { ...f.env, AGENT_BACKEND: "codex", CODEX_BINARY: f.binary, DEFAULT_CWD: cwd, STATE_FILE: stateFile, ALLOWED_CWD_ROOTS: f.root };
    const config = loadBrainConfig(env, f.root, { readOnly: true });
    const result = await new ReviewService({ ...config, allowedRoots: config.allowedCwdRoots }, { env }).run();
    assert.equal(result.kind, mode === "review" ? "ok" : "error");
    assert.equal(existsSync(resolve(dirname(stateFile), "review-state.json")), mode === "review");
    assert.equal(f.rows().filter(r => r.method === "turn/start").length, 1);
  }
});
