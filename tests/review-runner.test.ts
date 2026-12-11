import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { runReviewModel, reviewChildEnvironment, type ReviewRunnerEvidence } from "../src/bridge/review/runner.js";
function fixture(t: TestContext, mode: string) {
  const root = mkdtempSync(resolve(tmpdir(), "wanda-review-fixture-")), binary = resolve(root, "agy-" + mode + ".mjs");
  writeFileSync(binary, `#!${process.execPath}\nimport ${JSON.stringify(pathToFileURL(resolve("tests/fixture-review.mjs")).href)};\n`, { mode: 0o700 });
  t.after(() => rmSync(root, { recursive: true, force: true })); return { root, binary };
}
test("runner explicit environment allowlist rejects unrelated credentials, hooks and proxy userinfo", () => {
  const e = reviewChildEnvironment({ HOME: "/home/user", PATH: "/bin", LANG: "en", TELEGRAM_BOT_TOKEN: "hidden", CLOUD_SECRET: "hidden", NODE_OPTIONS: "--import evil",
    AGY_API_KEY: "hidden", HTTPS_PROXY: "http://user:pass@proxy.invalid", HTTP_PROXY: "http://localhost:7890", ALL_PROXY: "http://proxy.invalid?token=secret" }, "/tmp/runtime");
  assert.equal(e.HTTP_PROXY, "http://localhost:7890"); assert.equal(e.HTTPS_PROXY, undefined); assert.equal(e.ALL_PROXY, undefined);
  assert.deepEqual(Object.keys(e).sort(), ["HOME", "PATH", "LANG", "HTTP_PROXY", "TMPDIR", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME"].sort());
});
test("runner uses plan/sandbox/no customizations, rejects all permission/native client requests and exits cleanly", async t => {
  const f = fixture(t, "permissions"); let evidence: ReviewRunnerEvidence | undefined;
  const result = JSON.parse(await runReviewModel(f.binary, "synthetic", AbortSignal.timeout(5000), {
    env: { ...process.env, TEST_LEAK: "secret", TELEGRAM_BOT_TOKEN: "secret", NODE_OPTIONS: "--bad-hook" }, evidence: e => { evidence = e; },
  }));
  assert.deepEqual(result.invalidEnvironment, []); assert.equal(result.denied, 3); assert.equal(result.flagsSafe, true);
  assert.equal(evidence!.mode, "plan"); assert.equal(evidence!.permissionRequestsDenied, 1); assert.equal(evidence!.otherRequestsDenied, 2);
  assert.equal(evidence!.exitCode, 0); assert.equal(evidence!.cleanup, true);
});
for (const mode of ["no-plan", "large"]) test("runner fails closed and reclaims process on " + mode, async t => {
  const f = fixture(t, mode); let evidence: ReviewRunnerEvidence | undefined;
  await assert.rejects(runReviewModel(f.binary, "synthetic", AbortSignal.timeout(5000), { evidence: e => { evidence = e; } }));
  assert.equal(evidence!.cleanup, true); if (mode === "large") assert.ok(evidence!.outputBytes > 65536);
});
test("abort/timeout path kills detached process group including TERM-resistant child", async t => {
  const f = fixture(t, "hold"), controller = new AbortController(); let evidence: ReviewRunnerEvidence | undefined;
  const promise = runReviewModel(f.binary, "synthetic", controller.signal, { evidence: e => { evidence = e; } });
  const check = assert.rejects(promise);
  for (let i = 0; i < 100 && !existsSync(resolve(f.root, "child.pid")); i++) await sleep(20);
  assert.ok(existsSync(resolve(f.root, "child.pid"))); const pid = Number(readFileSync(resolve(f.root, "child.pid"), "utf8"));
  await sleep(100); controller.abort(); await check;
  assert.equal(evidence!.cleanup, true); assert.equal(evidence!.aborted, true);
  const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  for (let i = 0; i < 100 && alive(); i++) await sleep(20);
  assert.equal(alive(), false);
});
test("runner refuses over-budget input or pre-aborted calls before spawn", async () => {
  await assert.rejects(runReviewModel("does-not-exist", "x".repeat(131073), new AbortController().signal));
  await assert.rejects(runReviewModel("does-not-exist", "synthetic", AbortSignal.abort()));
});
