import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { redactSecrets, redactStreamingSecrets, registerSecret } from "../src/logger.js";
import { ProgressRenderer, type ProgressPort } from "../src/telegram/progress-renderer.js";
import { TurnTracker, type TurnOutcome } from "../src/bridge/session/turn-tracker.js";
import type { OutboundFileRequest } from "../src/bridge/outbound-files.js";

const key = "TEST_ONLY_provider_streaming_key_93820471";
const url = "https://example.invalid/docs?section=streaming";
registerSecret(key);
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
function fixture(t: TestContext, overrides: Partial<ProgressPort> = {}) {
  const tracker = new TurnTracker(() => {}, () => {}), turn = tracker.register("offline-session", 1);
  const calls: Array<{ text: string; mode?: string }> = [];
  const renderer = new ProgressRenderer({
    send: async (text, mode) => { calls.push({ text, mode }); return 1; },
    edit: async (_id, text, mode) => { calls.push({ text, mode }); }, ...overrides,
  }, turn, 60000);
  t.after(() => renderer.dispose());
  return { tracker, turn, calls, renderer };
}
function noKeyFragments(text: string) {
  assert.ok(!text.includes(key));
  assert.ok(!text.includes(key.slice(0, 15)));
  assert.ok(!text.includes(key.slice(-15)));
}

test("streaming withholds every trailing secret prefix, including single characters, while final preserves ordinary text", () => {
  for (let length = 1; length <= key.length; length++)
    assert.equal(redactStreamingSecrets("Answer: " + key.slice(0, length)), "Answer: [credential hidden]");
  assert.equal(redactStreamingSecrets(key + " " + key.slice(0, 10)), "[credential hidden] [credential hidden]");
  assert.equal(redactSecrets("ordinary T"), "ordinary T");
  assert.equal(redactStreamingSecrets(url), url);
  assert.equal(redactSecrets(url), url);
  assert.equal(redactSecrets(`${url}&key=${key}`), `${url}&key=[credential hidden]`);
});

test("standalone AIza-style credentials are hidden without hiding normal surrounding links", () => {
  const googleKey = "AIza" + "z".repeat(35);
  assert.equal(redactSecrets(`${googleKey} ${url}`), `[credential hidden] ${url}`);
  assert.equal(redactSecrets(`${url}&key=${googleKey}`), `${url}&key=[credential hidden]`);
});

test("streaming supports overlapping and JSON-escaped registered keys", () => {
  const short = "TEST_ONLY_overlap_abab", long = short + "_long";
  registerSecret(short); registerSecret(long);
  assert.equal(redactStreamingSecrets(short), "[credential hidden]");
  assert.equal(redactStreamingSecrets(long), "[credential hidden]");
  assert.equal(redactStreamingSecrets(long.slice(0, -1)), "[credential hidden]");
  const periodic = "TEST_ONLY_periodic_TEST_ONLY"; registerSecret(periodic);
  assert.equal(redactStreamingSecrets(periodic), "[credential hidden]");
  const escaped = 'TEST_ONLY_quoted"\\secret'; registerSecret(escaped);
  const wire = JSON.stringify(escaped).slice(1, -1);
  for (let length = 1; length < wire.length; length++)
    assert.equal(redactStreamingSecrets("Answer: " + wire.slice(0, length)), "Answer: [credential hidden]");
});

test("flush redacts complete turn before tail slicing, preserving ordinary URLs", async t => {
  const h = fixture(t);
  // Without pre-slice redaction, the 3200-character window would begin inside the key.
  h.turn.currentSegmentText = "p".repeat(3000) + key + "q".repeat(3150) + "\n" + url;
  h.renderer.flush(); await tick();
  assert.ok(h.calls.length >= 2);
  const text = h.calls.at(-1)!.text;
  noKeyFragments(text); assert.ok(text.includes(url));
  assert.equal(h.calls.at(-1)!.mode, undefined);
});

test("flush never shows a key emitted one character at a time; updates do not mutate source text", async t => {
  const h = fixture(t);
  for (let length = 1; length <= key.length; length++) {
    h.turn.currentSegmentText = "Answer: " + key.slice(0, length);
    h.renderer.flush(); await tick();
    assert.ok(h.calls.at(-1)!.text.endsWith("Answer: [credential hidden]"));
    assert.equal(h.turn.currentSegmentText, "Answer: " + key.slice(0, length));
  }
  h.turn.currentSegmentText += "\n" + url;
  await h.renderer.finish(h.turn, "completed");
  noKeyFragments(h.calls.map(call => call.text).join("\n"));
  assert.ok(h.calls.at(-1)!.text.includes(url));
});

for (const outcome of ["completed", "failed", "cancelled"] as TurnOutcome[])
  test(`finish ${outcome} redacts the full payload before Telegram chunk splitting`, async t => {
    const h = fixture(t);
    h.turn.currentSegmentText = "p".repeat(4080) + key + "q".repeat(5000) + "\n" + url;
    await h.renderer.finish(h.turn, outcome);
    assert.ok(h.calls.length >= 3);
    for (const call of h.calls) noKeyFragments(call.text);
    const all = h.calls.map(call => call.text).join("");
    noKeyFragments(all); assert.ok(all.includes(url));
  });

test("finish sanitizes file directives before caption truncation/extraction", async t => {
  const files: OutboundFileRequest[] = [];
  const h = fixture(t, { sendFiles: async requests => { files.push(...requests); } });
  h.turn.currentSegmentText = `Report ${url}\n[[send-file: /offline/report.txt | ${"c".repeat(1008)}${key}]]`;
  await h.renderer.finish(h.turn, "completed");
  assert.equal(files.length, 1); assert.equal(files[0]!.rawPath, "/offline/report.txt");
  noKeyFragments(files[0]!.caption ?? "");
  assert.ok(!files[0]!.caption?.includes(key.slice(0, 10)));
  assert.ok(h.calls.at(-1)!.text.includes(url));
});

for (const outcome of ["completed", "failed", "cancelled"] as TurnOutcome[])
  test(`cut-off secret prefix stays hidden with truncation marker on ${outcome}`, async t => {
    const h = fixture(t);
    h.turn.currentSegmentText = "Answer: " + key.slice(0, 25); h.turn.textTruncated = true;
    h.renderer.flush(); await tick();
    assert.ok(!h.calls.at(-1)!.text.includes(key.slice(0, 15)));
    assert.ok(h.calls.at(-1)!.text.includes("[output truncated]"));
    await h.renderer.finish(h.turn, outcome);
    noKeyFragments(h.calls.map(call => call.text).join("\n"));
    assert.ok(h.calls.at(-1)!.text.includes("[output truncated]"));
  });

for (const outcome of ["failed", "cancelled"] as TurnOutcome[])
  test(`${outcome} partial key without truncation flag is also withheld`, async t => {
    const h = fixture(t); h.turn.currentSegmentText = "Answer: " + key.slice(0, 25);
    await h.renderer.finish(h.turn, outcome);
    noKeyFragments(h.calls.map(call => call.text).join("\n"));
  });
