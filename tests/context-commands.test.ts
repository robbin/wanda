import test from "node:test";
import assert from "node:assert/strict";
import { setup, until } from "./helpers.js";
import { emitUpdate, mockTelegram } from "./telegram-helpers.js";
import { formatContextUsage } from "../src/telegram/formatter.js";
import { COMMANDS } from "../src/telegram/bot.js";
import { formatUsageResult, type UsageResult } from "../src/backend/agy/usage.js";
import type { PromptContentBlock, PromptResult } from "../src/backend/types.js";

const prompts = (h: ReturnType<typeof setup>) => h.sent.filter(f => f.method === "session/prompt");
test("context metadata validates numbers, captures prompt usage, and formats /status", async t => {
  const h = mockTelegram(t);
  await h.message("/status");
  assert.ok(h.calls.some(c => String(c.payload.text).includes("上下文：未统计")));
  await h.message("hello"); await until(() => !h.manager.snapshot("1").turn);
  assert.deepEqual(h.manager.snapshot("1").contextUsage, { used: 24500, size: 1048576 });
  assert.deepEqual(h.manager.snapshot("1").lastTurnUsage, { totalTokens: 1, cachedReadTokens: 300 });
  await h.message("/status");
  assert.ok(h.calls.some(c => String(c.payload.text).includes("上下文：24.5k / 1048.6k（2.3%）")));
  for (const pair of [{ used: -1, size: 100 }, { used: 1, size: 0 }, { used: "10", size: 100 },
    { used: null, size: 100 }, { used: 1, size: -100 }, { used: Infinity, size: 100 }, { used: 1, size: NaN }]) {
    await emitUpdate(h, { sessionUpdate: "usage_update", ...pair });
    assert.deepEqual(h.manager.snapshot("1").contextUsage, { used: 24500, size: 1048576 });
  }
  await emitUpdate(h, { sessionUpdate: "usage_update", used: 0, size: 100 });
  assert.equal(formatContextUsage(h.manager.snapshot("1").contextUsage, "zh"), "上下文：0 / 100（0.0%）");
});
test("new/resume/reset clear context and turn usage; commands emitted before session response are retained", async t => {
  const h = setup(t, { mode: "phase2" });
  await h.manager.ensureSession("1");
  assert.ok(h.manager.snapshot("1").availableCommands.has("native-test"));
  await h.manager.prompt("1", "first"); await until(() => !h.manager.snapshot("1").turn);
  await h.manager.newSession("1");
  assert.equal(h.manager.snapshot("1").contextUsage, undefined);
  assert.equal(h.manager.snapshot("1").lastTurnUsage, undefined);
  await h.manager.prompt("1", "second"); await until(() => !h.manager.snapshot("1").turn);
  await h.manager.resumeSession("1", { sessionId: "history", cwd: h.cwd });
  assert.equal(h.manager.snapshot("1").contextUsage, undefined);
  assert.equal(h.manager.snapshot("1").lastTurnUsage, undefined);
  await h.manager.prompt("1", "third"); await until(() => !h.manager.snapshot("1").turn);
  await h.client.forceReset("test_disconnect");
  assert.equal(h.manager.snapshot("1").contextUsage, undefined);
  assert.equal(h.manager.snapshot("1").lastTurnUsage, undefined);
  assert.equal(h.manager.snapshot("1").availableCommands.size, 0);
});
test("late prompt usage from a reset turn cannot repopulate cleared statistics", async t => {
  const h = setup(t);
  let settle!: (result: PromptResult) => void;
  t.mock.method(h.client, "prompt", () => ({ rpcId: 999, promise: new Promise<PromptResult>(resolve => { settle = resolve; }) }));
  await h.manager.prompt("1", "held"); await h.client.forceReset("test");
  settle({ stopReason: "end_turn", usage: { totalTokens: 999 } });
  await Promise.resolve(); assert.equal(h.manager.snapshot("1").lastTurnUsage, undefined);
});
test("compact and live native slash commands pass through, local and unknown commands never do", async t => {
  const h = mockTelegram(t);
  await h.message("/compact preserve decisions");
  await h.message("/native-test@fixture_bot hello");
  await h.message("/made-up secret");
  await h.message("/native-test@another_bot ignored");
  await h.message("/status");
  assert.deepEqual(prompts(h).map(f => (f.params as { prompt: PromptContentBlock[] }).prompt), [
    [{ type: "text", text: "/compact preserve decisions" }], [{ type: "text", text: "/native-test hello" }],
  ]);
  assert.ok(h.calls.some(c => c.payload.text === "未知命令，请用 /help 查看"));
  assert.equal(h.manager.snapshot("1").turn?.steerCount, 1);
  await until(() => !h.manager.snapshot("1").turn);
  await emitUpdate(h, { sessionUpdate: "available_commands_update", availableCommands: [{ name: "replacement" }, { name: 5 }, null] });
  await h.message("/native-test");
  assert.equal(prompts(h).length, 2);
  await h.message("/replacement"); assert.equal(prompts(h).length, 3);
  assert.ok(COMMANDS.some(c => c.command === "compact")); assert.ok(COMMANDS.some(c => c.command === "usage"));
});
test("concurrent usage queries share one subprocess job and shutdown aborts it", async t => {
  let count = 0;
  const h = mockTelegram(t, { queryUsage: async (_binary, dependencies) => {
    count++;
    return new Promise<UsageResult>(resolve => dependencies!.signal!.addEventListener("abort", () => resolve({ kind: "error", code: "failed" }), { once: true }));
  } });
  const first = h.message("/usage"); await until(() => count === 1);
  const second = h.message("/usage");
  // Let Grammy dispatch both commands before aborting the shared query.
  await new Promise<void>(done => setImmediate(done));
  assert.equal(count, 1);
  h.ui.abortPendingOperations();
  await Promise.all([first, second]); assert.equal(h.launches(), 0);
});
test("/usage calls the configured binary without sending any ACP prompt", async t => {
  let called = "";
  const h = mockTelegram(t, { queryUsage: async (binary, dependencies) => {
    called = binary; assert.ok(dependencies?.signal); return { kind: "success", groups: [] };
  } });
  await h.message("/usage");
  assert.equal(called, "offline-agy"); assert.equal(h.launches(), 0);
  assert.ok(h.calls.some(c => c.payload.text === formatUsageResult({ kind: "success", groups: [] }, "zh")));
});
