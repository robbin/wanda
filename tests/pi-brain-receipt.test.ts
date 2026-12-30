import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { eventUpdate, type PiToolCall } from "../src/backend/pi/protocol.js";
import { memoryWrite } from "../src/bridge/memory/store.js";
import { knowledgeCapture } from "../src/bridge/knowledge/capture.js";
import { piSetup } from "./pi-helpers.js";
import { temp, until } from "./fixture-helpers.js";

// Pi 1.10 convertMcpResult preserves CallToolResult alongside model-facing content.
function frames(tool: string, args: unknown, business: unknown, isError = false) {
  const id = { toolName: "mcp__wanda_brain__" + tool, toolCallId: "PRIVATE-" + tool };
  const content = [{ type: "text", text: JSON.stringify(business) }];
  const flags = isError ? { isError: true } : {};
  const result = { content, details: { server: "wanda-brain", tool }, structuredContent: { content, ...flags }, ...flags };
  return [{ type: "tool_execution_start", ...id, args }, { type: "tool_execution_end", ...id, result, isError, durationMs: 3 }] as const;
}
const saved = { kind: "ok", bytes: 16384, limit: 16384, percent: 100, exists: true, version: "a".repeat(64), topic: "private", hint: "topic_growing_large" };
const [start, end] = frames("memory_write", { topic: "private", text: "PRIVATE" }, saved);
const payload = (frames: unknown[], crash = false) => "frames:" + JSON.stringify({ frames, crash });

test("Pi cross-checks both identities, both content copies and all error flags", () => {
  function receipt(patch: Record<string, unknown>, enabled = true, initial = start) {
    const tools = new Map<string, PiToolCall>();
    eventUpdate(initial, tools, enabled);
    const update = eventUpdate({ ...end, ...patch }, tools, enabled)!;
    assert.equal(tools.size, 0);
    assert.doesNotMatch(JSON.stringify(update), /PRIVATE\.md|private|oldText|backupId|topic_growing_large/);
    return update.brainWriteReceipt;
  }
  assert.deepEqual(receipt({}), { tool: "memory_write", targetKind: "topic", outcome: "ok", budgetState: "soft_warn" });
  assert.equal(receipt({}, false), undefined);
  assert.equal(receipt({ toolName: "mcp__other__memory_write" }), undefined);
  assert.equal(receipt({ toolName: undefined }), undefined);
  assert.equal(receipt({}, true, { ...start, toolName: "mcp__other__memory_write" }), undefined);
  assert.equal(eventUpdate(end, new Map(), true)?.brainWriteReceipt, undefined);
  const { result } = end;
  for (const patch of [
    { isError: true }, { isError: undefined }, { result: undefined },
    ...[{ content: [] }, { content: [...result.content, ...result.content] }, { content: [{ type: "text", text: "[truncated]" }] },
      { details: { ...result.details, fullOutputPath: "/PRIVATE.md" } }, { details: { ...result.details, server: "other" } },
      { details: { ...result.details, tool: "knowledge_capture" } }, { structuredContent: undefined },
      { structuredContent: { content: result.content, isError: true } }, { isError: true }].map(p => ({ result: { ...result, ...p } })),
  ]) assert.equal(receipt(patch)?.outcome, "uncertain");
  assert.equal(receipt({}, true, { ...start, args: { topic: "different" } })?.outcome, "uncertain");
});

test("Pi accepts the actual business shapes produced by both writers, including uncertain append", t => {
  const root = temp(t), knowledgeRoot = resolve(root, "vault"), defaultCwd = resolve(root, "brain");
  mkdirSync(knowledgeRoot); mkdirSync(defaultCwd);
  const options = { defaultCwd, knowledgeRoot, allowedRoots: [root], stateFile: resolve(root, "state/state.json") };
  const memory = { op: "add", text: "PRIVATE", expectedVersion: "missing" }, capture = { mode: "append", content: "PRIVATE" };
  const tools = new Map<string, PiToolCall>();
  const updates = [
    ...frames("memory_write", memory, memoryWrite(options, memory)),
    ...frames("knowledge_capture", capture, knowledgeCapture(options, capture)),
    ...frames("memory_write", memory, memoryWrite(options, memory), true),
    ...frames("knowledge_capture", capture, { kind: "error", error: "uncertain", stopRetry: true, message: "PRIVATE" }, true),
  ].map(f => eventUpdate(f, tools, true)?.brainWriteReceipt).filter(Boolean);
  assert.deepEqual(updates, [
    { tool: "memory_write", targetKind: "core", outcome: "ok", budgetState: "normal" },
    { tool: "knowledge_capture", targetKind: "knowledge", outcome: "ok" },
    { tool: "memory_write", targetKind: "core", outcome: "error", errorCode: "conflict" },
    { tool: "knowledge_capture", targetKind: "knowledge", outcome: "uncertain", errorCode: "uncertain", stopRetry: true },
  ]);
});

test("Pi RPC gates receipts by the process mount, clears pending writes on settlement and isolates process exits", async t => {
  const h = piSetup(t);
  h.client.configureBrain({ ...h.config, mcpEnabled: false });
  const off = await h.client.newSession(h.cwd);
  h.client.configureBrain({ ...h.config, mcpEnabled: true });
  const { sessionId } = await h.client.newSession(h.cwd);
  const receipts = () => h.updates.flatMap(e => e.update.brainWriteReceipt ?? []);
  await h.client.prompt(off.sessionId, payload([start, end])).promise;
  await h.client.prompt(sessionId, payload([start])).promise;
  await h.client.prompt(sessionId, payload([end])).promise;
  assert.deepEqual(receipts(), []);
  await h.client.prompt(sessionId, payload([start, end])).promise;
  assert.deepEqual(receipts(), [{ tool: "memory_write", targetKind: "topic", outcome: "ok", budgetState: "soft_warn" }]);
  await assert.rejects(h.client.prompt(sessionId, payload([start], true)).promise, /backend_closed/);
  await until(() => h.disconnects.some(d => d.id === sessionId));
  await h.client.resumeSession(sessionId, h.cwd);
  await h.client.prompt(sessionId, payload([end])).promise;
  assert.equal(receipts().length, 1);
});

test("Pi write receipts reach turn-end and a disconnect settles only unfinished calls", async t => {
  const h = piSetup(t);
  const pending = frames("knowledge_capture", { content: "PRIVATE" }, {})[0];
  await h.manager.prompt("1", payload([start, end, pending], true));
  await until(() => h.events.some(event => event.kind === "turn-end"));
  const finished = h.events.find(event => event.kind === "turn-end")!;
  assert.equal(finished.turn.replayRisk, true);
  assert.deepEqual(finished.turn.brainWriteReceipts, [
    { seq: 1, tool: "memory_write", targetKind: "topic", outcome: "ok", budgetState: "soft_warn" },
    { seq: 2, tool: "knowledge_capture", targetKind: "knowledge", outcome: "cancelled" },
  ]);
});
