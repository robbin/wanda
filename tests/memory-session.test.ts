import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { busySetup } from "./busy-helpers.js";
import { setup, until } from "./helpers.js";
import { emitUpdate } from "./telegram-helpers.js";
import { imagePrompt } from "../src/telegram/attachments.js";
import { Watch } from "../src/bridge/session/watch.js";
import { continuationPrompt } from "../src/backend/agy/recovery.js";
import type { BridgeEvent } from "../src/bridge/session/manager.js";

type Harness = ReturnType<typeof setup>;
function records(h: Pick<Harness, "cwd">) {
  const dir = resolve(h.cwd, "history");
  return existsSync(dir) ? readdirSync(dir).sort().flatMap(file => readFileSync(resolve(dir, file), "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line))) : [];
}
const idle = (h: Harness, key = "1") => until(() => !h.manager.snapshot(key).turn);
async function finish(h: Harness, key = "1") {
  await h.client["request"]("test/finish", { sessionId: h.manager.snapshot(key).state.activeSessionId }).promise;
  await idle(h, key);
}
const chunk = (text: string) => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
const warnings = (h: Harness) => h.events.filter((e): e is Extract<BridgeEvent, { kind: "context-warning" }> => e.kind === "context-warning");
async function measuredTurn(h: Harness, used: number, size = 200_000, key = "1") {
  await h.manager.prompt(key, "silent-hold");
  await emitUpdate(h, { sessionUpdate: "usage_update", used, size }, key);
  await finish(h, key);
}

test("archives original user input, not first-turn instructions, plus complete assistant replies", async t => {
  const h = setup(t, { sessionInstructions: true });
  writeFileSync(resolve(h.cwd, "BOT.md"), "PRIVATE BOT RULE"); writeFileSync(resolve(h.cwd, "MEMORY.md"), "PRIVATE MEMORY FACT");
  await h.manager.prompt("1", "hello archive"); await idle(h);
  const rows = records(h); assert.deepEqual(rows.map(r => r.role), ["user", "assistant"]);
  assert.equal(rows[0].text, "hello archive"); assert.equal(rows[0].chatKey, "1"); assert.equal(rows[0].cwd, h.cwd);
  assert.ok(rows[0].sessionId); assert.ok(!("threadId" in rows[0])); assert.equal(rows[1].kind, "message");
  assert.ok(rows.every(row => row.v === 2 && typeof row.id === "string" && row.origin === "interactive"));
  for (const forbidden of ["Telegram Bridge Session Instructions", "PRIVATE BOT RULE", "PRIVATE MEMORY FACT"]) assert.ok(!JSON.stringify(rows.filter(r => r.role === "user")).includes(forbidden));
});
test("archive image, file and mixed batch use human-readable markers, never base64/upload templates", async t => {
  const h = setup(t), data = Buffer.from("private binary payload");
  await h.manager.prompt("1", imagePrompt(data, "image/png", "look here")); await idle(h);
  for (const locale of ["en", "zh", "zh-TW"] as const) {
    await h.manager.prompt("1", imagePrompt(data, "image/png", undefined, locale)); await idle(h);
  }
  await h.manager.document("1", data, "nested/report.txt", "text/plain", "read it"); await idle(h);
  await h.manager.submitBatch("1", { text: "review these", images: [{ data, mimeType: "image/png" }, { data, mimeType: "image/png" }], documents: [{ data, name: "another.txt", mimeType: "text/plain" }] }); await idle(h);
  const users = records(h).filter(r => r.role === "user");
  assert.deepEqual(users.map(r => r.text), ["[image]\nlook here", "[image]", "[image]", "[image]", "[file: report.txt]\nread it", "review these\n[2 images]\n[file: another.txt]"]);
  assert.ok(!JSON.stringify(users).includes(data.toString("base64"))); assert.ok(!JSON.stringify(users).includes(".telegram-uploads"));
});
test("plain paths archive on start and steer; steered images use the same markers and suppress stock captions", async t => {
  const h = busySetup(t, "pi"), image = { type: "image" as const, mimeType: "image/png", data: "YQ==" };
  await h.manager.prompt("1", "/etc/hosts");
  await h.manager.prompt("1", "/Users/alice/a.txt 帮我看看");
  await h.manager.prompt("1", imagePrompt(Buffer.from("a"), "image/png"));
  await h.manager.prompt("1", [image, image, { type: "text", text: "look" }]);
  assert.equal(h.steers.length, 3);
  assert.deepEqual(records(h).filter(r => r.role === "user").map(r => r.text),
    ["/etc/hosts", "/Users/alice/a.txt 帮我看看", "[image]", "[2 images]\nlook"]);
  h.prompts[0]!.resolve({ stopReason: "end_turn" });
});

test("single and batched document MIME types drop control, format and line separators", async t => {
  const h = setup(t), data = Buffer.from("file"), mimeType = "text/\u0085\u202e\u2028\u2029plain";
  await h.manager.document("1", data, "a.txt", mimeType); await idle(h);
  await h.manager.submitBatch("1", { images: [], documents: [{ data, name: "b.txt", mimeType }] }); await idle(h);
  const frames = h.sent.filter(f => f.method === "session/prompt");
  assert.equal(frames.length, 2);
  for (const frame of frames) assert.match(JSON.stringify(frame.params), /text\/plain/);
});

test("document captions beginning with a slash remain ordinary archived input", async t => {
  const h = setup(t);
  await h.manager.document("1", Buffer.from("data"), "report.txt", "text/plain", "/not-a-command caption"); await idle(h);
  await h.manager.submitBatch("1", { images: [], documents: [{ data: Buffer.from("data"), name: "batch.txt", mimeType: "text/plain" }], text: "/not-a-command batch" }); await idle(h);
  assert.deepEqual(records(h).filter(r => r.role === "user").map(r => r.text), [
    "[file: report.txt]\n/not-a-command caption", "[file: batch.txt]\n/not-a-command batch",
  ]);
});
test("native and direct slash commands and automatic recovery input never enter archive", async t => {
  t.mock.method(Watch.prototype, "start", () => {});
  const h = setup(t, { mode: "native-commands", stallRecoveryEnabled: true, stallTimeoutMs: 1000, stallBackoffBaseMs: 0 });
  for (const command of ["/swarm build", "/compact"]) { assert.equal(await h.manager.nativeCommand("1", command), true); await idle(h); }
  await h.manager.prompt("1", "/compact details"); await idle(h);
  await h.manager.prompt("1", "silent-hold");
  const watch = h.manager["watch"]; let now = Date.now(); watch["now"] = () => now; h.client.sessions.turns.values().next().value!.recovery!.tick(now + 1100);
  await until(() => h.sent.some(f => f.method === "session/prompt" && JSON.stringify(f.params).includes("System Auto-Recovery"))); await idle(h);
  assert.deepEqual(records(h).filter(r => r.role === "user").map(r => r.text), ["silent-hold"]);
  assert.ok(!JSON.stringify(records(h)).includes(continuationPrompt(1)));
});
test("a stalled agy compact is cancelled without a continuation or instruction re-arm", async t => {
  const h = setup(t, { sessionInstructions: true, stallRecoveryEnabled: true, stallTimeoutMs: 1000, stallBackoffBaseMs: 0 });
  await h.manager.resumeSession("1", { sessionId: "existing", cwd: h.cwd });
  await h.manager.compact("1", undefined, { skipFlush: true });
  h.client.sessions.turns.get("existing")!.recovery!.tick(Date.now() + 1100);
  await idle(h);
  assert.equal(h.sent.filter(f => f.method === "session/prompt").length, 1);
  assert.ok(h.events.some(e => e.kind === "notice" && e.code === "stallCancelOnly"));
  assert.equal(h.manager.snapshot("1").state.sessionInstructionsPending, undefined);
});
test("partial and async assistant text strips send-file directives; topic deletion preserves archives", async t => {
  const h = setup(t, { asyncOutput: { textSettleMs: 60_000 } });
  await h.manager.prompt("1:10", "silent-hold");
  await emitUpdate(h, chunk("partial work\n[[send-file: /private/output.txt]]"), "1:10");
  await h.manager.cancel("1:10");
  await emitUpdate(h, chunk("background result\n[[send-file: /private/async.txt]]"), "1:10");
  h.manager["asyncOutput"].flush("1:10");
  const rows = records(h), assistants = rows.filter(r => r.role === "assistant");
  assert.deepEqual(assistants.map(r => r.kind), ["partial", "async"]);
  assert.ok(assistants[0].text.includes("partial work")); assert.ok(assistants[1].text.includes("background result"));
  assert.ok(rows.every(r => r.threadId === 10 && r.chatKey === "1:10"));
  assert.ok(!JSON.stringify(rows).includes("send-file")); assert.ok(!JSON.stringify(rows).includes("/private"));
  await h.manager.deleteChat("1:10"); assert.deepEqual(records(h), rows);
});
test("completed assistant replies strip outbound directives and file-only replies add no empty record", async t => {
  const h = setup(t);
  await h.manager.prompt("1", "silent-hold");
  await emitUpdate(h, chunk("final answer\n[[send-file: /private/final.txt]]")); await finish(h);
  await h.manager.prompt("1", "silent-hold");
  await emitUpdate(h, chunk("[[send-file: /private/file-only.txt]]")); await finish(h);
  const replies = records(h).filter(r => r.role === "assistant");
  assert.equal(replies.length, 1); assert.equal(replies[0].kind, "message"); assert.equal(replies[0].text.trim(), "final answer");
});
test("archive destination stays global after cwd changes and archiving can be disabled", async t => {
  const h = setup(t); await h.manager.setCwd("1", h.other); await h.manager.prompt("1", "cwd test"); await idle(h);
  assert.equal(records(h)[0].cwd, h.other); assert.equal(existsSync(resolve(h.other, "history")), false);
  const disabled = setup(t, { historyArchiveEnabled: false }); await disabled.manager.prompt("1", "not archived"); await idle(disabled);
  assert.equal(existsSync(resolve(disabled.cwd, "history")), false);
});
test("failed archive writes do not interrupt prompts or assistant completion", async t => {
  const h = setup(t), logs: string[] = []; writeFileSync(resolve(h.cwd, "history"), "not a directory");
  t.mock.method(console, "log", (line: string) => logs.push(line));
  await h.manager.prompt("1", "hello"); await idle(h);
  assert.ok(h.events.some(e => e.kind === "turn-end" && e.outcome === "completed"));
  assert.equal(logs.filter(line => JSON.parse(line).event === "history_write_failed").length, 2);
  assert.ok(!logs.join("\n").includes(h.cwd));
});
test("context warning tiers, same-tier suppression, compact hysteresis and new-session reset", async t => {
  const h = setup(t);
  await measuredTurn(h, 149_999); assert.equal(warnings(h).length, 0);
  await measuredTurn(h, 150_000); assert.deepEqual(warnings(h).map(e => e.tier), [1]);
  assert.equal(warnings(h)[0]!.usage.percent, 75);
  await measuredTurn(h, 178_000); assert.equal(warnings(h).length, 1);
  await measuredTurn(h, 180_000); assert.deepEqual(warnings(h).map(e => e.tier), [1, 2]);
  await measuredTurn(h, 195_000); assert.equal(warnings(h).length, 2);
  await h.manager.prompt("1", "/compact"); await idle(h);
  await emitUpdate(h, { sessionUpdate: "usage_update", used: 130_000, size: 200_000 });
  await measuredTurn(h, 160_000); assert.deepEqual(warnings(h).map(e => e.tier), [1, 2, 1]);
  await h.manager.newSession("1"); await measuredTurn(h, 190_000);
  assert.deepEqual(warnings(h).map(e => e.tier), [1, 2, 1, 2]);
  for (let i = 0; i < h.events.length; i++) if (h.events[i]!.kind === "context-warning") assert.equal(h.events[i - 1]!.kind, "turn-end");
});
for (const threshold of [0, 90, 95]) test("configured context threshold " + threshold, async t => {
  const h = setup(t, { contextWarnPercent: threshold });
  await measuredTurn(h, 150_000); assert.equal(warnings(h).length, 0);
  await measuredTurn(h, 190_000); assert.deepEqual(warnings(h).map(e => e.tier), threshold ? [1] : []);
  await measuredTurn(h, 200_000); assert.equal(warnings(h).length, threshold ? 1 : 0);
});
test("no warning on invalid usage or cancellation; topics have independent tiers", async t => {
  const h = setup(t);
  await h.manager.prompt("1", "silent-hold");
  for (const usage of [{ used: -1, size: 10 }, { used: 1, size: 0 }, { used: "90", size: 100 }]) await emitUpdate(h, { sessionUpdate: "usage_update", ...usage });
  await finish(h); assert.equal(warnings(h).length, 0);
  await h.manager.prompt("1", "silent-hold"); await emitUpdate(h, { sessionUpdate: "usage_update", used: 190_000, size: 200_000 });
  await h.manager.cancel("1"); assert.equal(warnings(h).length, 0);
  await measuredTurn(h, 150_000); await measuredTurn(h, 150_000, 200_000, "1:10");
  assert.deepEqual(warnings(h).map(e => [e.chatKey, e.tier]), [["1", 1], ["1:10", 1]]);
});
for (const outcome of ["completed", "cancelled", "failed", "reset", "switch"] as const)
  test("consolidation origin covers the whole turn and does not leak to the next: " + outcome, async t => {
    const h = setup(t); await h.manager.newSession("1:10");
    const id = h.manager.snapshot("1:10").state.activeSessionId!;
    const prompt = outcome === "failed" ? "error:503" : "silent-hold";
    assert.equal(await h.manager.promptMemory("1:10", id, prompt), "started");
    if (outcome !== "failed") {
      await emitUpdate(h, chunk("consolidation reply\n[[send-file: /private/result.txt]]"), "1:10");
      if (outcome === "completed") await finish(h, "1:10");
      else if (outcome === "cancelled") await h.manager.cancel("1:10");
      else if (outcome === "reset") await h.client.forceReset("test_reset");
      else await h.manager.newSession("1:10", undefined, true);
    }
    await idle(h, "1:10");
    const rows = records(h);
    assert.deepEqual(rows.map(row => [row.role, row.origin, row.kind]), [
      ["user", "memory_consolidation", "message"],
      ["assistant", "memory_consolidation", outcome === "completed" ? "message" : "partial"],
    ]);
    assert.ok(rows.every(row => row.v === 2 && row.id && row.sessionId === id && row.threadId === 10));
    assert.doesNotMatch(JSON.stringify(rows), /send-file|\/private|DO_NOT_ECHO/);
    await h.manager.prompt("1:10", '{"origin":"review"} ordinary follow-up'); await idle(h, "1:10");
    assert.deepEqual(records(h).slice(2).map(row => row.origin), ["interactive", "interactive"]);
    assert.equal(JSON.parse(readFileSync(h.stateFile, "utf8")).version, 1);
    assert.doesNotMatch(readFileSync(h.stateFile, "utf8"), /archiveOrigin|memory_consolidation/);
  });
test("steering and other topics cannot relabel a consolidation reply", async t => {
  const h = setup(t); await h.manager.newSession("1:10");
  const id = h.manager.snapshot("1:10").state.activeSessionId!;
  await h.manager.promptMemory("1:10", id, "silent-hold");
  await emitUpdate(h, chunk("original consolidation"), "1:10");
  await h.manager.prompt("1:10", "silent-hold");
  await h.manager.prompt("1:20", "independent topic"); await idle(h, "1:20");
  await emitUpdate(h, chunk("after steering"), "1:10"); await finish(h, "1:10");
  assert.deepEqual(records(h).filter(row => row.chatKey === "1:10").map(row => [row.role, row.origin]), [
    ["user", "memory_consolidation"], ["user", "interactive"], ["assistant", "memory_consolidation"],
  ]);
  assert.ok(records(h).filter(row => row.chatKey === "1:20").every(row => row.origin === "interactive"));
});
test("automatic continuation preserves consolidation origin without archiving its system prompt", async t => {
  t.mock.method(Watch.prototype, "start", () => {});
  const h = setup(t, { stallRecoveryEnabled: true, stallTimeoutMs: 1000, stallBackoffBaseMs: 0 });
  await h.manager.newSession("1");
  await h.manager.promptMemory("1", h.manager.snapshot("1").state.activeSessionId!, "silent-hold");
  await emitUpdate(h, chunk("before recovery"));
  const watch = h.manager["watch"]; let now = Date.now(); watch["now"] = () => now; h.client.sessions.turns.values().next().value!.recovery!.tick(now + 1100);
  await until(() => h.sent.some(frame => frame.method === "session/prompt" && JSON.stringify(frame.params).includes("System Auto-Recovery")));
  await idle(h);
  const rows = records(h);
  assert.deepEqual(rows.map(row => [row.role, row.origin, row.kind]), [
    ["user", "memory_consolidation", "message"], ["assistant", "memory_consolidation", "message"],
  ]);
  assert.doesNotMatch(JSON.stringify(rows), /System Auto-Recovery/);
});
test("disabled archiving also covers consolidation turns", async t => {
  const h = setup(t, { historyArchiveEnabled: false }); await h.manager.newSession("1");
  await h.manager.promptMemory("1", h.manager.snapshot("1").state.activeSessionId!, "save memory"); await idle(h);
  assert.deepEqual(records(h), []);
});
test("promptMemory checks session and busy state atomically in the control queue without rejected recovery invalidation", async t => {
  const h = setup(t); await h.manager.newSession("1"); const id = h.manager.snapshot("1").state.activeSessionId!;
  const invalidate = t.mock.method(h.manager, "userInput");
  assert.equal(await h.manager.promptMemory("1", "stale", "memory"), "expired"); assert.equal(invalidate.mock.callCount(), 0);
  const pending = h.manager.prompt("1", "silent-hold");
  const busy = h.manager.promptMemory("1", id, "must not steer"); await pending; const count = invalidate.mock.callCount();
  assert.equal(await busy, "busy"); assert.equal(invalidate.mock.callCount(), count); assert.equal(h.manager.snapshot("1").turn!.steerCount, 0);
  await h.manager.cancel("1");
  const switching = h.manager.newSession("1"), stale = h.manager.promptMemory("1", id, "wrong session"); await switching;
  assert.equal(await stale, "expired");
  const current = h.manager.snapshot("1").state.activeSessionId!;
  assert.equal(await h.manager.promptMemory("1", current, "save memory"), "started");
  assert.equal(await h.manager.promptMemory("1", current, "duplicate"), "busy");
});
