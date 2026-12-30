import assert from "node:assert/strict";
import test from "node:test";
import { getSecretRegistryRevision, redactSecrets, redactSecretsPreserveLines, redactSettledSecrets, redactStreamingBatch,
  redactStreamingSecrets, redactTurnSegments, registerSecret } from "../src/core/secrets.js";
import { redactHistory } from "../src/core/text-redaction.js";
import { sandboxedEdit } from "../src/core/sandboxed-fs.js";
import { previewMemoryWrite } from "../src/bridge/memory/store.js";
import { workspaceFixture, writeNote } from "./fixture-helpers.js";
import { turnText, TurnTracker } from "../src/bridge/session/turn-tracker.js";

const hidden = "[credential hidden]";
const body = "0123456789abcdefghij";
const pem = "-----BEGIN RSA PRIVATE KEY-----\nfixture\n\nmore data\n-----END RSA PRIVATE KEY-----";
const samples = [
  "sk-" + body, "sk-ant-" + body + "_-", "AIza" + body + "-_",
  ...[..."pousr"].map(c => "gh" + c + "_" + body), "github_pat_" + body + "_abc",
  "AKIA" + "AB09".repeat(4), "ASIA" + "09XY".repeat(4),
  "Authorization: Bearer " + body, "aUtHoRiZaTiOn:\t bEaReR  0123456789._~+/=-",
  pem, "-----BEGIN PRIVATE KEY-----\nunfinished", "-----BEGIN EC PRIVATE KEY-----",
];

test("vendor keys, authorization headers and private keys stay hidden at every stream cut", () => {
  for (const token of samples) {
    const input = "Answer: " + token;
    assert.equal(redactSecrets(input), "Answer: " + hidden);
    for (let cut = 1; cut <= token.length; cut++) {
      const partial = "Answer: " + token.slice(0, cut);
      assert.equal(redactStreamingSecrets(partial), "Answer: " + hidden, token.slice(0, 4) + " cut " + cut);
      assert.equal(redactStreamingSecrets(partial + token.slice(cut)), "Answer: " + hidden);
    }
    assert.equal(redactSecrets(redactSecrets(input)), "Answer: " + hidden);
    const tracker = new TurnTracker(() => {}, () => {}, { maxOutputChars: 10 });
    const turn = tracker.register("session", 1);
    tracker.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: input } });
    assert.equal(turnText(turn), "Answer: " + hidden + "\n\n[output truncated]");
  }
  assert.equal(redactSecrets("Authorization: Bearer " + body + "\nRepeated: " + body), hidden + "\nRepeated: " + hidden);
  assert.equal(redactSecrets(pem + " OK " + pem + "\nafter"), hidden + " OK " + hidden + "\nafter");
  assert.equal(redactSecrets("before " + samples.slice(0, 12).join(", ") + " after"),
    "before " + samples.slice(0, 12).map(() => hidden).join(", ") + " after");
});

test("non-credentials and short resolved prefixes survive, including common identifiers and URLs", () => {
  for (const value of [
    "abcdef0123".repeat(4), "cfe448c7-1b7d-4846-8c42-c19269a89fe4", "007f".repeat(16),
    "const task = 'task-" + body + "';", "not_sk-" + body, "https://example.org/task-" + body + "?v=1",
    "ordinary words", "testing", "Authorization: Basic " + body, "-----BEGIN PUBLIC KEY-----\ncontent\n-----END PUBLIC KEY-----\n",
  ]) {
    assert.equal(redactSecrets(value), value);
    assert.equal(redactStreamingSecrets(value), value);
  }
  for (const prefix of ["s", "sk", "sk-", "sk-ant-", "AIza", "github_pat_", "AKIA", "Authorization: Bearer short", "-----BEGIN"]) {
    assert.equal(redactSecrets(prefix), prefix);
    assert.equal(redactStreamingSecrets(prefix + "!"), prefix + "!");
  }
});

test("overlapping bearer repeats fail closed within bounded work across redactors and both edit tools", t => {
  const { cwd } = workspaceFixture(t);
  const header = (length: number) => "Authorization: Bearer " + "a".repeat(length) + "\n";
  const headers = Array.from({ length: 200 }, (_, i) => header(16 + i)).join("");
  // The first case would allocate tens of millions of ranges. The second
  // exhausts the interval limit even though it needs only one literal scan.
  for (const prefix of [headers, header(16)]) {
    const text = "# visible\n" + prefix + "a".repeat(180000) + "\nneedle one\nneedle two";
    const start = performance.now();
    assert.equal(redactSecrets(text), hidden);
    const elapsed = performance.now() - start;
    t.diagnostic(`${text.length} bytes: ${elapsed.toFixed(2)} ms`);
    assert.ok(elapsed < 500);
    assert.equal(redactHistory(text), hidden);
    assert.equal(redactSecretsPreserveLines(text), text.split("\n").map(() => hidden).join("\n"));
    assert.equal(redactStreamingSecrets(text), hidden);
    assert.equal(redactStreamingBatch(text), undefined);
    assert.deepEqual(redactTurnSegments([text, "PRIVATE"], false, 1), ["", hidden]);
    const state = { carryTail: "", inPemBlock: false };
    assert.equal(redactSettledSecrets(text, state, false), hidden);
    assert.equal(redactSettledSecrets("PRIVATE suffix", state, true), hidden);
    assert.equal(redactSettledSecrets("next", state, true), "next");
    const path = writeNote(cwd, "note", text);
    for (const oldText of ["needle", "credential missing"]) {
      assert.throws(() => sandboxedEdit(path, { oldText, newText: "" }, { allowedRoots: [cwd] }),
        { code: "edit_conflict", details: { reason: oldText === "needle" ? "multiple_matches" : "not_found", candidates: [] } });
      const result = previewMemoryWrite(text, { op: "remove", oldText, expectedVersion: "missing" });
      assert.equal(result.kind, "error");
      assert.deepEqual(result.candidates, []);
    }
  }
});

test("repeat scanning preserves overlaps within budget and bounds streaming suffix comparisons", () => {
  const token = "a".repeat(16);
  assert.equal(redactSecrets("before " + token + "aaa\nAuthorization: Bearer " + token + "\nafter"),
    "before " + hidden + "\n" + hidden + "\nafter");
  const header = "Authorization: Bearer " + "x".repeat(8192) + "! end";
  assert.equal(redactStreamingSecrets(header), hidden);
  assert.equal(redactSecrets(header), hidden + "! end");
});

test("exact, escaped and generic ranges merge without leaking fragments", () => {
  const secret = 'fixture"\\\nvalue', revision = getSecretRegistryRevision();
  registerSecret(secret);
  registerSecret(secret);
  assert.equal(getSecretRegistryRevision(), revision + 1);
  for (const value of [secret, JSON.stringify(secret).slice(1, -1)]) {
    assert.equal(redactSecrets(value), hidden);
    for (let i = 1; i <= value.length; i++) assert.equal(redactStreamingSecrets(value.slice(0, i)), hidden);
  }
  registerSecret("sk-" + body.slice(0, 10));
  assert.equal(redactSecrets("sk-" + body), hidden);
  assert.equal(redactStreamingSecrets("sk-" + body.slice(0, 16)), hidden);
  registerSecret(body + "!suffix");
  assert.equal(redactSecrets("sk-" + body + "!suffix"), hidden);
});
