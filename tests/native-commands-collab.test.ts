import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { TurnTracker } from "../src/bridge/session/turn-tracker.js";
import { ProgressRenderer, truncateProgressTitle } from "../src/telegram/progress-renderer.js";
import { Watch } from "../src/bridge/session/watch.js";
import { t as text, type Locale } from "../src/i18n.js";
import { redact } from "../src/logger.js";
import type { PromptContentBlock } from "../src/backend/types.js";
import { setup, until } from "./helpers.js";
import { mockTelegram, emitUpdate } from "./telegram-helpers.js";

const reserved = ["help", "new", "cancel", "cwd", "status", "model", "effort", "mode", "sessions", "resume", "usage", "send", "commands"];
const nativeNames = ["swarm", "teamwork", "boost", "plan", "goal", "grill-me", "Mixed-Case"];
const prompts = (h: ReturnType<typeof setup>) => h.sent.filter(f => f.method === "session/prompt")
  .map(f => (f.params as { prompt: PromptContentBlock[] }).prompt);
const lastReply = (h: ReturnType<typeof mockTelegram>) => String(h.calls.findLast(c => c.method === "sendMessage")?.payload.text);

function progress(t: TestContext, locale: Locale = "zh") {
  const tracker = new TurnTracker(() => {}, () => {}), turn = tracker.register("s", 1);
  let now = turn.startedAt;
  const sends: string[] = [], edits: string[] = [], ids: number[] = [];
  const renderer = new ProgressRenderer({
    send: async body => { sends.push(body); return 42; },
    edit: async (id, body) => { ids.push(id); edits.push(body); },
  }, turn, 60_000, locale, 0, () => now);
  t.after(() => renderer.dispose());
  return { tracker, turn, renderer, sends, edits, ids,
    at: (seconds: number) => { now = turn.startedAt + seconds * 1000; },
    flush: async () => { renderer.flush(); await renderer["work"]; },
    latest: () => edits.at(-1) ?? sends.at(-1) ?? "",
  };
}

test("native commands preserve canonical spelling, suffix handling and exact multiline arguments end to end", async t => {
  const h = mockTelegram(t, {}, "native-commands");
  const cases = [
    ["/swarm build", "/swarm build"], ["/teamwork review", "/teamwork review"],
    ["/grill-me details", "/grill-me details"], ["/boost", "/boost"], ["/plan", "/plan"], ["/goal", "/goal"],
    ["/SWARM  build\n  preserve spaces  ", "/swarm  build\n  preserve spaces  "],
    ["/teamwork\nreview\nthen test", "/teamwork\nreview\nthen test"],
    ["/GRILL-ME@FIXTURE_BOT\nquestions", "/grill-me\nquestions"],
    ["/mixed-case args", "/Mixed-Case args"], ["/COMPACT\nkeep decisions", "/compact\nkeep decisions"],
  ];
  for (const [input, expected] of cases) {
    await h.message(input!);
    assert.deepEqual(prompts(h).at(-1), [{ type: "text", text: expected }]);
    await until(() => !h.manager.snapshot("1").turn);
  }
  for (const value of ["/not-advertised", "/swarm@another_bot ignored", "/swarm.bad", "/1invalid"]) await h.message(value);
  assert.equal(prompts(h).length, cases.length);
  assert.ok(h.calls.some(c => c.payload.text === text("zh", "unknownCommand")));
  await emitUpdate(h, { sessionUpdate: "available_commands_update", availableCommands: reserved.map(name => ({ name })) });
  for (const name of reserved) assert.equal(await h.manager.nativeCommand("1", "/" + name.toUpperCase() + "\nargument"), false);
  await h.message("/HELP"); await h.message("/commands"); await h.message("/status");
  assert.equal(prompts(h).length, cases.length);
  assert.equal(await h.manager.nativeCommand("1", "/swarm"), false); // Removed by the new advertisement.
});

test("reserved native commands are rejected before lazy loading or userInput", async t => {
  const h = setup(t), input = t.mock.method(h.manager, "userInput");
  for (const name of reserved) assert.equal(await h.manager.nativeCommand("1", "/" + name), false);
  assert.equal(input.mock.callCount(), 0); assert.equal(h.launches(), 0);
});

for (const locale of ["en", "zh"] as const) test("/commands lazy loading, sanitized descriptions, empty output and help: " + locale, async t => {
  const h = mockTelegram(t, {}, "native-commands", { languageCode: locale });
  const input = t.mock.method(h.manager, "userInput");
  assert.equal(h.launches(), 0);
  await Promise.all([h.message("/commands"), h.manager.listNativeCommands("1")]);
  assert.equal(h.launches(), 1);
  assert.equal(h.sent.filter(f => f.method === "session/new").length, 1);
  const snapshot = h.manager.snapshot("1");
  assert.deepEqual([...snapshot.availableCommands], nativeNames);
  assert.deepEqual(snapshot.availableCommandList.map(c => c.name), nativeNames);
  assert.ok(lastReply(h).startsWith(text(locale, "nativeCommandsTitle")));
  assert.ok(lastReply(h).includes("/swarm — Coordinate workers "));
  assert.ok(lastReply(h).includes(text(locale, "redactedUrl")));
  assert.ok(lastReply(h).includes(text(locale, "redactedField")));
  assert.doesNotMatch(lastReply(h), /https:|HIDDEN|PRIVATE/);
  const before = h.sent.length;
  await h.message("/commands"); assert.equal(h.sent.length, before);
  const list = await h.manager.listNativeCommands("1"); list[0]!.name = "mutated";
  snapshot.availableCommandList[0]!.name = "also-mutated"; snapshot.availableCommands.clear();
  assert.equal((await h.manager.listNativeCommands("1"))[0]!.name, "swarm");
  await emitUpdate(h, { sessionUpdate: "available_commands_update", availableCommands: [] });
  await h.message("/commands"); assert.equal(lastReply(h), text(locale, "nativeCommandsEmpty"));
  await h.message("/help"); assert.ok(lastReply(h).includes("/commands"));
  assert.equal(input.mock.callCount(), 0); assert.equal(prompts(h).length, 0);
});

test("/commands cold empty list, metadata validation, truncation and automatic reply splitting", async t => {
  const h = mockTelegram(t, {}, "native-empty");
  await h.message("/commands"); assert.equal(lastReply(h), text("zh", "nativeCommandsEmpty"));
  await emitUpdate(h, { sessionUpdate: "available_commands_update", availableCommands: [
    { name: "Canonical", description: "line\nnext\tlast\u0000\u007fdone" }, { name: "CANONICAL", description: "duplicate" },
    { name: "empty", description: " \n\t " }, { name: "number", description: 42 },
    { name: "unsafe", description: 'password="' + "PRIVATE ".repeat(100) + '" safe' },
    null, { name: 1 }, { name: "/bad" }, { name: "has space" },
    ...Array.from({ length: 60 }, (_, i) => ({ name: "cmd-" + i, description: "x".repeat(500) })),
  ] });
  const list = await h.manager.listNativeCommands("1");
  assert.equal(list.length, 64); assert.equal(list[0]!.name, "Canonical");
  assert.equal(list[0]!.description, "line next last done");
  assert.equal(list[1]!.description, undefined); assert.equal(list[2]!.description, undefined);
  assert.ok(list.every(c => !c.description || c.description.length <= 120));
  const offset = h.calls.length; await h.message("/commands");
  const sends = h.calls.slice(offset).filter(c => c.method === "sendMessage");
  assert.ok(sends.length > 1); assert.ok(sends.every(c => String(c.payload.text).length <= 4096 && !c.payload.parse_mode));
  assert.doesNotMatch(JSON.stringify(sends), /PRIVATE|password/);
  assert.ok(sends.map(c => c.payload.text).join("").includes("/cmd-59 — " + "x".repeat(120)));
});

test("/commands during a silent turn preserves the recovery deadline and automatic continuation", async t => {
  t.mock.method(Watch.prototype, "start", () => {});
  const h = mockTelegram(t, {}, "native-commands", { stallRecoveryEnabled: true, stallTimeoutMs: 1000, stallBackoffBaseMs: 0 });
  const watch = h.manager["watch"]; let now = Date.now(); watch["now"] = () => now;
  await h.message("silent-hold");
  const turn = h.manager.snapshot("1").turn!, entry = watch["entries"].get(turn.sessionId)!, activity = entry.activity;
  const input = t.mock.method(h.manager, "userInput");
  now += 900; await h.message("/commands");
  assert.equal(input.mock.callCount(), 0); assert.equal(h.manager.snapshot("1").turn, turn);
  assert.equal(entry.recoverySuspended, false); assert.equal(entry.activity, activity);
  watch.tick(); assert.equal(turn.canceling, false);
  now += 100; watch.tick(); assert.equal(turn.canceling, true);
  await until(() => h.events.filter(e => e.kind === "turn-end").length === 2);
  assert.deepEqual(h.events.filter(e => e.kind === "turn-end").map(e => e.outcome), ["cancelled", "completed"]);
  assert.equal(prompts(h).length, 2);
});

test("collaboration classification uses name/kind/title, stays sticky and deduplicates per turn", () => {
  const tracker = new TurnTracker(() => {}, () => {}), turn = tracker.register("s", 1);
  const names = ["invoke_subagent", "swarm", "run_workflow", "send_message", "manage_subagents", "mcp_paseo_create_agent", "mcp_paseo_send_agent_prompt"];
  let count = 0;
  for (const field of ["name", "kind", "title"]) for (const name of names) {
    const toolCallId = String(count++);
    tracker.update({ sessionUpdate: "tool_call", toolCallId, [field]: name, status: "pending" });
    tracker.update({ sessionUpdate: "tool_call_update", toolCallId, title: "Working", status: "in_progress" });
    assert.equal(turn.activeTools.get(toolCallId)?.category, "agent");
  }
  for (const title of ["Subagent: reviewer", "Spawn sub-agent reviewer", "Run workflow: checks", "Swarm: review"]) {
    const toolCallId = String(count++);
    tracker.update({ sessionUpdate: "tool_call", toolCallId, title });
    assert.equal(turn.activeTools.get(toolCallId)?.category, "agent");
  }
  assert.equal(turn.launchedAgents, count);
  for (const title of ["read_file", "shell", "Read workflow.md", "swarming", "ordinary agent notes"]) {
    tracker.update({ sessionUpdate: "tool_call", toolCallId: title, title });
    assert.equal(turn.activeTools.get(title)?.category, "tool");
  }
  tracker.update({ sessionUpdate: "tool_call", toolCallId: "late", title: "Starting" });
  tracker.update({ sessionUpdate: "tool_call_update", toolCallId: "late", name: "invoke_subagent" });
  assert.equal(turn.launchedAgents, count + 1);
  tracker.register("s", 2); assert.equal(turn.launchedAgents, count + 1); // Steer is still the same turn.
  tracker.settle(1); tracker.settle(2);
  const next = tracker.register("s", 3);
  assert.equal(next.launchedAgents, 0); assert.equal(next.completedTools, 0); assert.equal(next.failedTools, 0);
  assert.equal(next.cancelledTools, 0); assert.equal(next.lastFinishedTool, undefined);
  tracker.update({ sessionUpdate: "tool_call", toolCallId: "late", name: "invoke_subagent", status: "completed" });
  assert.equal(next.launchedAgents, 1); assert.equal(next.completedTools, 1);
});

test("terminal tool events count once, never resurrect tools, and new body clears the last-finished title", () => {
  const tracker = new TurnTracker(() => {}, () => {}), turn = tracker.register("s", 1);
  for (const [i, status] of ["completed", "failed", "cancelled", "canceled"].entries()) {
    const toolCallId = String(i);
    tracker.update({ sessionUpdate: "tool_call", toolCallId, name: "swarm", title: "Task " + i });
    for (const next of [status, status, "completed", "in_progress"])
      tracker.update({ sessionUpdate: "tool_call_update", toolCallId, title: null, status: next });
  }
  assert.equal(turn.completedTools, 1); assert.equal(turn.failedTools, 1); assert.equal(turn.cancelledTools, 2);
  assert.equal(turn.launchedAgents, 4); assert.equal(turn.activeTools.size, 0); assert.equal(turn.lastFinishedTool, "Task 3");
  tracker.update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thought" } });
  tracker.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: " \n" } });
  assert.equal(turn.lastFinishedTool, "Task 3");
  tracker.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "new body" } });
  assert.equal(turn.lastFinishedTool, undefined);
  tracker.update({ sessionUpdate: "tool_call_update", toolCallId: "3", status: "canceled" });
  assert.equal(turn.lastFinishedTool, undefined);
});

for (const locale of ["en", "zh"] as const) test("parallel tasks show only latest active task with inline overflow, safely in one placeholder: " + locale, async t => {
  const h = progress(t, locale);
  for (let i = 0; i < 5; i++) h.tracker.update({ sessionUpdate: "tool_call", toolCallId: String(i),
    name: i % 2 ? "shell" : "invoke_subagent", title: "Task " + i + " https://private.invalid --token HIDDEN " + "x".repeat(200), status: "in_progress" });
  await h.flush();
  assert.equal(h.sends.length, 1); assert.equal(h.edits.length, 1); assert.deepEqual(h.ids, [42]);
  assert.doesNotMatch(h.latest(), /Task [0-3]|https:|HIDDEN/);
  const overflow = text(locale, "moreToolsProgress", { count: 4 });
  assert.ok(h.latest().includes(text(locale, "agentProgress", {
    title: truncateProgressTitle(redact("Task 4 https://private.invalid --token HIDDEN " + "x".repeat(200), locale), 30 - (" " + overflow).length),
  }) + " " + overflow));
  assert.ok(h.latest().includes(text(locale, "agentsSummary", { count: 3 })));
  assert.equal(h.latest().trim().split("\n").length, 2);
  await h.flush(); await h.flush(); assert.equal(h.edits.length, 1);
});

test("compact progress stays within 3 lines and truncates wide/long titles cleanly", async t => {
  assert.equal(truncateProgressTitle("gh run list -R robbin/wanda"), "gh run list -R robbin/wanda");
  assert.equal(truncateProgressTitle("gh run view 48553230710 -R robbin/wanda --log | tail -n 30"), "gh run view 48553230710 -R…");
  assert.equal(truncateProgressTitle("gh run list -R robbin/wanda -L 3 --json databaseId,displayTitle"), "gh run list -R robbin/wanda…");
  assert.equal(truncateProgressTitle("检查生产环境部署日志并确认是否已经正常上线"), "检查生产环境部署日志并确认是…");
  assert.equal(truncateProgressTitle("line1\n  line2"), "line1 line2");
  const h = progress(t, "zh");
  h.tracker.update({ sessionUpdate: "tool_call", toolCallId: "1", name: "shell", title: "gh run list -R robbin/wanda -L 5", status: "in_progress" });
  h.tracker.update({ sessionUpdate: "tool_call_update", toolCallId: "1", status: "completed" });
  h.tracker.update({ sessionUpdate: "tool_call", toolCallId: "2", name: "shell", title: "gh run list -R robbin/wanda -L 3 --json databaseId,displayTitle", status: "in_progress" });
  h.tracker.update({ sessionUpdate: "tool_call_update", toolCallId: "2", status: "completed" });
  h.tracker.update({ sessionUpdate: "tool_call", toolCallId: "3", name: "shell", title: "gh run view 48553230710 -R robbin/wanda --log | tail -n 30", status: "in_progress" });
  h.at(45);
  await h.flush();
  assert.deepEqual(h.latest().trim().split("\n"), [
    "⏳ gh run view 48553230710 -R…",
    "✓ gh run list -R robbin/wanda…",
    "已完成 2 · 已运行 45s",
  ]);
  h.tracker.update({ sessionUpdate: "tool_call_update", toolCallId: "3", status: "failed" });
  await h.flush();
  assert.deepEqual(h.latest().trim().split("\n"), [
    "处理中…",
    "✗ gh run view 48553230710 -R…",
    "已完成 2 · 失败 1 · 已运行 45s",
  ]);
});

for (const locale of ["en", "zh"] as const) test("silent gaps show sanitized last-finished title and compact counters, but never override human/cancel states: " + locale, async t => {
  const h = progress(t, locale), title = "Review https://private.invalid token=HIDDEN " + "x".repeat(200);
  h.tracker.update({ sessionUpdate: "tool_call", toolCallId: "a", name: "run_workflow", title });
  h.tracker.update({ sessionUpdate: "tool_call_update", toolCallId: "a", status: "completed" });
  await h.flush();
  assert.ok(h.latest().includes(text(locale, "lastFinishedProgress", { title: truncateProgressTitle(redact(title, locale)) })));
  assert.ok(h.latest().includes(text(locale, "agentsSummary", { count: 1 }) + " · " + text(locale, "completedToolsSummary", { done: 1 })));
  assert.doesNotMatch(h.latest(), /https:|HIDDEN/);
  h.tracker.update({ sessionUpdate: "tool_call", toolCallId: "b", title: "Failed tool", status: "failed" });
  h.tracker.update({ sessionUpdate: "tool_call", toolCallId: "c", title: "Canceled tool", status: "canceled" });
  await h.flush();
  assert.ok(h.latest().includes("⊘ Canceled tool"));
  assert.ok(h.latest().includes(text(locale, "failedToolsSummary", { failed: 1 })));
  assert.ok(h.latest().includes(text(locale, "cancelledToolsSummary", { count: 1 })));
  h.at(30); h.turn.steerCount = 1;
  for (const state of ["approval", "question", "cancel"] as const) {
    if (state === "approval") h.turn.pendingApprovals.add("a");
    if (state === "question") h.turn.pendingQuestions.add("q");
    if (state === "cancel") h.turn.canceling = true;
    await h.flush();
    assert.equal(h.latest(), text(locale, state === "approval" ? "waitingApproval" : state === "question" ? "waitingQuestion" : "cancellingProgress") +
      text(locale, "steerProgress", { count: 1 }) + "\n\n");
    h.turn.pendingApprovals.clear(); h.turn.pendingQuestions.clear(); h.turn.canceling = false;
  }
  h.tracker.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Fresh answer" } });
  await h.flush(); assert.equal(h.turn.lastFinishedTool, undefined);
  assert.ok(h.latest().endsWith("Fresh answer")); assert.doesNotMatch(h.latest(), /[✓✗⊘]/);
});

for (const locale of ["en", "zh"] as const) test("elapsed heartbeat uses 15-second buckets without repeated Telegram edits: " + locale, async t => {
  const h = progress(t, locale);
  await h.flush(); const initial = h.edits.length;
  for (let second = 0; second < 15; second++) { h.at(second); await h.flush(); }
  assert.equal(h.edits.length, initial); assert.doesNotMatch(h.latest(), /Elapsed|已运行/);
  h.at(15); await h.flush(); assert.equal(h.edits.length, initial + 1);
  assert.ok(h.latest().includes(text(locale, "elapsedProgress", { seconds: 15 })));
  for (let second = 16; second < 30; second++) { h.at(second); await h.flush(); }
  assert.equal(h.edits.length, initial + 1);
  h.at(30); await h.flush(); assert.equal(h.edits.length, initial + 2);
  assert.ok(h.latest().includes(text(locale, "elapsedProgress", { seconds: 30 })));
  h.at(60); await h.flush(); assert.ok(h.latest().includes(text(locale, "elapsedProgress", { seconds: 60 })));
  assert.equal(h.sends.length, 1); assert.ok(h.ids.every(id => id === 42));
});

test("/swarm collaboration closes the main turn and automatically delivers background subagent output", async t => {
  const h = mockTelegram(t, {}, "native-collab", { asyncOutput: { textSettleMs: 20, usageSettleMs: 10 } });
  await h.message("/swarm build");
  await until(() => h.manager.snapshot("1").turn?.activeTools.size === 5);
  const turn = h.manager.snapshot("1").turn!;
  assert.equal(turn.launchedAgents, 3);
  await until(() => h.calls.some(c => c.method === "editMessageText" && String(c.payload.text).includes("(+4)")));
  const progressCall = h.calls.find(c => c.method === "editMessageText" && String(c.payload.text).includes("(+4)"))!;
  assert.ok(String(progressCall.payload.text).includes("⏳ Task 4 (+4)"));
  assert.ok(String(progressCall.payload.text).includes("多 Agent 协作 3"));
  assert.equal(h.calls.filter(c => c.method === "sendMessage").length, 1);
  await emitUpdate(h, { sessionUpdate: "agent_message_chunk", messageId: "main-answer", content: { type: "text", text: "Main turn finished" } });
  await h.client["request"]("test/finish", { sessionId: turn.sessionId }).promise;
  await until(() => h.events.some(e => e.kind === "async-output") && h.calls.some(c => c.payload.text === "Background subagent result"));
  assert.equal(h.manager.snapshot("1").turn, undefined); assert.equal(prompts(h).length, 1);
  assert.ok(h.calls.some(c => c.method === "editMessageText" && c.payload.message_id === progressCall.payload.message_id && c.payload.text === "Main turn finished"));
  assert.equal(h.calls.filter(c => c.method === "sendMessage" && c.payload.text === "Background subagent result").length, 1);
  assert.equal(h.calls.filter(c => c.method === "sendMessage").length, 2);
});

test("/commands and cold-start native commands wait briefly for post-open available_commands_update", async t => {
  const h = mockTelegram(t, {}, "normal");
  const originalNew = h.client.newSession.bind(h.client);
  h.client.newSession = async cwd => {
    const session = await originalNew(cwd);
    setTimeout(() => {
      void emitUpdate(h, { sessionUpdate: "available_commands_update", availableCommands: [
        { name: "swarm", description: "Run a swarm" },
        { name: "plan", description: "Plan carefully" },
      ] });
    }, 20);
    return session;
  };
  await h.message("/commands");
  const reply = String(h.calls.findLast(c => c.method === "sendMessage")?.payload.text ?? "");
  assert.ok(reply.includes("/swarm — Run a swarm"));
  assert.ok(reply.includes("/plan — Plan carefully"));

  // Cold-start native command also waits for post-open advertisement instead of failing with unknownCommand.
  const h2 = mockTelegram(t, {}, "normal");
  const originalNew2 = h2.client.newSession.bind(h2.client);
  h2.client.newSession = async cwd => {
    const session = await originalNew2(cwd);
    setTimeout(() => {
      void emitUpdate(h2, { sessionUpdate: "available_commands_update", availableCommands: [{ name: "swarm" }] });
    }, 20);
    return session;
  };
  await h2.message("/SWARM test");
  assert.deepEqual(prompts(h2), [[{ type: "text", text: "/swarm test" }]]);
});
