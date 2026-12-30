import assert from "node:assert/strict";
import test from "node:test";
import { brainWriteCall, parseBrainWriteReceipt } from "../src/backend/brain-receipt.js";
import { updateSchema, type SessionUpdate } from "../src/backend/types.js";
import { TurnTracker } from "../src/bridge/session/turn-tracker.js";
import type { BrainWriteErrorCode, BrainWriteOutcome, BrainWriteReceipt, BrainWriteTargetKind, BrainWriteTool } from "../src/core-runtime.js";

const memory = "mcp__wanda_brain__memory_write", capture = "mcp__wanda_brain__knowledge_capture";
const topic = "private-slug";
const core = brainWriteCall(memory, {})!, file = brainWriteCall(memory, { topic })!;
const note = brainWriteCall(capture, { content: "PRIVATE" })!;
const saved = (bytes: number) => ({ kind: "ok", exists: true, version: "a".repeat(64), bytes, limit: 16384,
  percent: Math.round(bytes / 16384 * 100), backupId: "PRIVATE.md" });
const captured = { kind: "ok", created: true, path: "/PRIVATE/file.md", inbox: "/PRIVATE", mode: "note", inboxSource: "detected", bytes: 18000 };

test("only verified business results contribute budget state; receipts contain no input or storage identifiers", () => {
  for (const [bytes, budgetState] of [[0, "normal"], [12288, "soft_warn"], [16384, "soft_warn"], [20480, "oversized"]] as const) {
    assert.deepEqual(parseBrainWriteReceipt(core, JSON.stringify(saved(bytes)), false),
      { tool: "memory_write", targetKind: "core", outcome: "ok", budgetState });
    assert.deepEqual(parseBrainWriteReceipt(file, JSON.stringify({ ...saved(bytes), topic }), false),
      { tool: "memory_write", targetKind: "topic", outcome: "ok", budgetState });
  }
  assert.deepEqual(parseBrainWriteReceipt(note, JSON.stringify(captured), false),
    { tool: "knowledge_capture", targetKind: "knowledge", outcome: "ok" });
  assert.equal(brainWriteCall("mcp__other__memory_write", {}), undefined);
  assert.equal(brainWriteCall(memory + "_extra", {}), undefined);
});

test("only successful topic writes above 4 KiB may carry the growth hint", () => {
  const hint = "topic_growing_large";
  for (const [bytes, budgetState] of [[4097, "normal"], [12288, "soft_warn"], [20000, "oversized"]] as const) {
    assert.deepEqual(parseBrainWriteReceipt(file, JSON.stringify({ ...saved(bytes), topic, hint }), false),
      { tool: "memory_write", targetKind: "topic", outcome: "ok", budgetState });
    assert.deepEqual(parseBrainWriteReceipt(core, JSON.stringify({ ...saved(bytes), hint }), false),
      { tool: "memory_write", targetKind: "core", outcome: "uncertain" });
  }
  for (const invalid of [{ ...saved(4096), topic, hint }, { ...saved(0), topic, hint },
    { ...saved(4097), topic, hint: "unknown" }, { ...saved(4097), topic, hint: null },
    { ...saved(4097), topic, hint, text: "PRIVATE" }, { kind: "error", error: "budget", topic, hint }])
    assert.deepEqual(parseBrainWriteReceipt(file, JSON.stringify(invalid), invalid.kind === "error"),
      { tool: "memory_write", targetKind: "topic", outcome: "uncertain" });
});

test("errors use a closed vocabulary and stopRetry is literal true only", () => {
  const codes: BrainWriteErrorCode[] = ["budget", "conflict", "no_match", "multiple_matches", "unsafe_content", "sensitive_content",
    "invalid_input", "invalid_text", "lock_timeout", "uncertain", "circuit_open", "unavailable", "unknown"];
  for (const code of codes) {
    const text = JSON.stringify({ kind: "error", error: code === "unknown" ? "PRIVATE_CODE" : code, stopRetry: true,
      target: "memory/" + topic + ".md", candidates: ["PRIVATE"], message: "PRIVATE", oldText: "PRIVATE" });
    assert.deepEqual(parseBrainWriteReceipt(file, text, true), { tool: "memory_write", targetKind: "topic",
      outcome: code === "uncertain" ? "uncertain" : "error", errorCode: code, stopRetry: true });
    assert.equal(parseBrainWriteReceipt(file, text, false).outcome, "uncertain");
  }
  for (const stopRetry of [false, null, undefined, "true", 1]) {
    const text = JSON.stringify({ kind: "error", error: "uncertain", stopRetry });
    assert.deepEqual(parseBrainWriteReceipt(note, text, true),
      { tool: "knowledge_capture", targetKind: "knowledge", outcome: "uncertain", errorCode: "uncertain" });
  }
});

test("malformed, oversized, incomplete, mismatched and contradictory results never attest success", () => {
  const invalid = brainWriteCall(memory, { topic: "UPPERCASE" })!;
  const error = JSON.stringify({ kind: "error", error: "conflict", target: "MEMORY.md", stopRetry: true });
  assert.deepEqual(parseBrainWriteReceipt(invalid, error, true),
    { tool: "memory_write", targetKind: "unknown", outcome: "uncertain" });
  const body = JSON.stringify(saved(123));
  const exact = body.padEnd(65536);
  assert.equal(parseBrainWriteReceipt(core, exact, false).outcome, "ok");
  for (const text of [undefined, {}, "null", "[{}]", "{", "junk " + body, body + "…", exact + " ",
    JSON.stringify({ ...saved(1), backupId: "界".repeat(22000) }), JSON.stringify(captured), '{"kind":"ok"}',
    ...[{ error: "uncertain" }, { bytes: -1 }, { bytes: "123" }, { bytes: 0.5 }, { topic }, { mode: "note" },
      { target: "memory/other.md" }, { exists: false }, { version: null }, { text: "PRIVATE", truncated: true }, { tool: "knowledge_capture" }].map(patch => JSON.stringify({ ...saved(123), ...patch }))]) {
    assert.deepEqual(parseBrainWriteReceipt(core, text, false), { tool: "memory_write", targetKind: "core", outcome: "uncertain" });
  }
  for (const flag of [true, "false", undefined]) assert.equal(parseBrainWriteReceipt(core, body, flag).outcome, "uncertain");
  assert.equal(parseBrainWriteReceipt(file, body, false).outcome, "uncertain");
  assert.equal(parseBrainWriteReceipt(file, JSON.stringify({ ...saved(1), topic: "other" }), false).outcome, "uncertain");
  assert.equal(parseBrainWriteReceipt(note, body, false).outcome, "uncertain");
  assert.equal(parseBrainWriteReceipt(note, JSON.stringify({ ...captured, mode: "append" }), false).outcome, "uncertain");
});

const start = (toolCallId: string, name = memory, rawInput: unknown = {}): SessionUpdate =>
  ({ sessionUpdate: "tool_call", toolCallId, name, rawInput, status: "in_progress" });
const end = (toolCallId: string, status = "completed", brainWriteReceipt?: SessionUpdate["brainWriteReceipt"]): SessionUpdate =>
  ({ sessionUpdate: "tool_call_update", toolCallId, status, brainWriteReceipt });
const verified = parseBrainWriteReceipt(core, JSON.stringify(saved(123)), false);
const tracker = () => new TurnTracker(() => {}, () => {}, { backendKind: "pi" });

test("external ACP passthrough fields cannot masquerade as internal receipts", () => {
  const frame = { ...end("id", "completed", verified), extra: "retained" };
  const update = updateSchema.parse(frame);
  assert.equal(update.extra, "retained"); assert.ok(!("brainWriteReceipt" in update));
  const tr = tracker(), turn = tr.register("s", 1);
  tr.update(start("id")); tr.update(update);
  assert.equal(turn.brainWriteReceipts?.[0]?.outcome, "uncertain");
});

test("writes survive message chunks and UI ID eviction, retain replay risk and never rely on completion status", () => {
  const tr = tracker(), turn = tr.register("s", 1);
  tr.update(start("ordinary", "read")); tr.update(end("ordinary"));
  assert.equal(turn.replayRisk, false); assert.equal(turn.brainWriteReceipts, undefined);
  tr.update(start("PRIVATE")); tr.update(end("PRIVATE", "completed", verified));
  tr.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done" } });
  assert.equal(turn.replayRisk, true);
  assert.equal(turn.completedTools, 2); assert.deepEqual(turn.recentTools, []);
  for (let i = 0; i < 2050; i++) { tr.update(start(String(i), "read")); tr.update(end(String(i))); }
  tr.update(start("PRIVATE")); tr.update(end("PRIVATE", "completed", verified));
  tr.update(start("topic", memory, { topic, text: "PRIVATE" })); tr.update(end("topic"));
  tr.update(start("capture", capture)); tr.update(end("capture", "failed"));
  tr.update(start("mismatch", capture)); tr.update(end("mismatch", "completed", verified));
  tr.update(start("failed")); tr.update(end("failed", "failed", verified));
  const receipt = (seq: number, tool: BrainWriteTool, targetKind: BrainWriteTargetKind, outcome: BrainWriteOutcome): BrainWriteReceipt =>
    ({ seq, tool, targetKind, outcome });
  assert.deepEqual(turn.brainWriteReceipts, [
    { seq: 1, ...verified }, receipt(2, "memory_write", "topic", "uncertain"),
    receipt(3, "knowledge_capture", "knowledge", "uncertain"), receipt(4, "knowledge_capture", "knowledge", "uncertain"),
    receipt(5, "memory_write", "core", "uncertain"),
  ]);
  assert.equal(turn.failedTools, 2); assert.equal(turn.cancelledTools, 0);
  assert.doesNotMatch(JSON.stringify(turn.brainWriteReceipts), /PRIVATE|private-slug/);
});

test("Wanda MCP calls without a local result adapter are uncertain; unrelated tools are ignored", () => {
  const tr = tracker(), turn = tr.register("s", 1);
  for (const server of ["unrelated", "wanda-brain"]) {
    tr.update(start(server, "call_mcp_tool", { ServerName: server, ToolName: "memory_write", Arguments: { topic } }));
    tr.update(updateSchema.parse(end(server, "completed", verified)));
  }
  assert.deepEqual(turn.brainWriteReceipts, [{ seq: 1, tool: "memory_write", targetKind: "topic", outcome: "uncertain" }]);
});

test("completed write overflow stops at 32 without affecting normal tool counts", () => {
  const tr = tracker(), turn = tr.register("s", 1);
  const extra = { ...verified, toolCallId: "PRIVATE", text: "PRIVATE", path: "/PRIVATE", backupId: "PRIVATE" };
  for (let i = 0; i < 35; i++) {
    tr.update(start(String(i))); tr.update(end(String(i), "completed", extra));
  }
  assert.equal(turn.completedTools, 35); assert.equal(turn.brainWriteReceiptsOverflow, true);
  assert.deepEqual(turn.brainWriteReceipts, Array.from({ length: 32 }, (_, i) => ({ seq: i + 1, ...verified })));
});

test("bounded write IDs cover both completed calls and outstanding calls; next turn starts fresh", () => {
  const tr = tracker(), turn = tr.register("s", 1);
  for (let i = 0; i < 40; i++) {
    tr.update(start(String(i)));
    if (i % 2) tr.update(end(String(i), "completed", verified));
  }
  tr.settle(1);
  assert.equal(turn.brainWriteReceiptsOverflow, true);
  assert.deepEqual(turn.brainWriteReceipts?.map(r => r.seq), Array.from({ length: 32 }, (_, i) => i + 1));
  assert.equal(turn.brainWriteReceipts?.filter(r => r.outcome === "cancelled").length, 16);
  assert.equal(turn.completedTools, 20); assert.equal(turn.cancelledTools, 0);
  const next = tr.register("s", 2);
  tr.update(start("0")); tr.update(end("0", "completed", verified)); tr.settle(2);
  assert.deepEqual(next.brainWriteReceipts, [{ seq: 1, ...verified }]);
  assert.equal(next.brainWriteReceiptsOverflow, undefined);
});

test("cancellation keeps retry metadata only from a matching uncertain receipt", () => {
  const tr = tracker(), turn = tr.register("s", 1);
  const identity = { tool: "memory_write", targetKind: "core" } as const;
  const uncertain = { ...identity, outcome: "uncertain", errorCode: "uncertain", stopRetry: true } as const;
  const drafts = [verified, { ...uncertain, outcome: "error", errorCode: "conflict" }, uncertain,
    { ...uncertain, targetKind: "topic" }, { ...uncertain, outcome: "cancelled" }] as const;
  for (const [i, draft] of drafts.entries()) {
    tr.update(start(String(i)));
    tr.update(end(String(i), i % 2 ? "canceled" : "cancelled", draft));
  }
  assert.deepEqual(turn.brainWriteReceipts, [
    { ...identity, seq: 1, outcome: "uncertain" },
    { ...identity, seq: 2, outcome: "uncertain" },
    { ...uncertain, seq: 3 },
    { ...identity, seq: 4, outcome: "uncertain" },
    { ...identity, seq: 5, outcome: "cancelled" },
  ]);
});

for (const finish of ["normal", "cancel", "abort"]) test("unsettled writes are cancelled before publishing turn-end: " + finish, () => {
  let outcomes: BrainWriteOutcome[] | undefined;
  const tr = new TurnTracker(() => {}, turn => { outcomes = turn.brainWriteReceipts?.map(r => r.outcome); });
  const turn = tr.register("s", 1);
  for (const status of ["cancelled", "canceled"]) { tr.update(start(status)); tr.update(end(status, status)); }
  tr.update(start("already-done")); tr.update(end("already-done", "cancelled", verified));
  tr.update(start("pending", capture));
  if (finish === "abort") tr.abort();
  else { if (finish === "cancel") tr.cancel(); tr.settle(1, false, finish === "cancel"); }
  assert.deepEqual(outcomes, ["cancelled", "cancelled", "uncertain", "cancelled"]);
  assert.equal(turn.cancelledTools, 3);
});
