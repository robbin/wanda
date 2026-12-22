import test from "node:test";
import assert from "node:assert/strict";
import { BackgroundTasks, MAX_BACKGROUND_TOOL_IDS } from "../src/backend/agy/background-tasks.js";

const background = { rawOutput: "Tool is running as a background task", status: "completed" };
const exit = (exit_code: unknown = 0, status = "completed") => ({ status, rawOutput: { exit_code } });

test("tool metadata evicts oldest inactive ids without losing active guard classification", () => {
  const tasks = new BackgroundTasks();
  tasks.observe("daemon", "run_command", { rawInput: { IsDaemon: true } }, "one", "execute");
  tasks.observe("agent", "invoke_subagent", {}, "one", "other");
  tasks.observe("cron", "schedule", { rawInput: { CronExpression: "* * * * *" } }, "one", "execute");
  tasks.observe("old-read", "read_file", {});
  // Updating an existing id does not change insertion order (FIFO, not LRU).
  tasks.observe("newer-read", "read_file", {});
  tasks.observe("old-read", "read_file", {});
  for (let i = 0; i < MAX_BACKGROUND_TOOL_IDS * 2; i++) tasks.observe(`read-${i}`, "read_file", { status: "completed" });
  assert.equal(tasks["tools"].size, MAX_BACKGROUND_TOOL_IDS);
  assert.equal(tasks["tools"].has("old-read"), false);
  assert.equal(tasks["tools"].has("read-0"), false);
  assert.equal(tasks["tools"].has(`read-${MAX_BACKGROUND_TOOL_IDS * 2 - 1}`), true);
  assert.deepEqual(tasks["tools"].get("daemon"), { name: "run_command", kind: "execute" });
  assert.deepEqual(tasks["tools"].get("agent"), { name: "invoke_subagent", kind: "other" });
  assert.deepEqual(tasks["tools"].get("cron"), { name: "schedule", kind: "execute" });
  tasks.observe("agent", undefined, exit()); assert.equal(tasks.has("agent"), true);
  tasks.observe("daemon", undefined, exit()); tasks.observe("cron", undefined, exit());
  assert.deepEqual(tasks.counts(), { total: 1, turn: 1, transport: 0 });
  assert.equal(tasks["tools"].has("daemon"), false);
});
test("released identity cache is bounded FIFO and recent late echoes cannot resurrect guards", () => {
  const tasks = new BackgroundTasks();
  tasks.observe("active", "invoke_subagent", {}, "turn");
  for (let i = 0; i < MAX_BACKGROUND_TOOL_IDS * 2; i++) {
    tasks.observe(`done-${i}`, "run_command", background, "turn");
    tasks.observe(`done-${i}`, undefined, exit());
  }
  assert.equal(tasks["released"].size, MAX_BACKGROUND_TOOL_IDS);
  assert.equal(tasks["released"].has("done-0"), false);
  assert.equal(tasks["released"].values().next().value, `done-${MAX_BACKGROUND_TOOL_IDS}`);
  const recent = `done-${MAX_BACKGROUND_TOOL_IDS * 2 - 1}`;
  tasks.observe(recent, "run_command", { rawInput: { IsDaemon: true } });
  assert.equal(tasks.has(recent), false);
  assert.equal(tasks["tools"].has(recent), false);
  assert.equal(tasks.has("active"), true);
  assert.equal(tasks["tools"].get("active")?.name, "invoke_subagent");
  tasks.endTurn("turn"); tasks.startTurn("next");
  assert.equal(tasks["released"].size, MAX_BACKGROUND_TOOL_IDS);
  assert.equal(tasks["released"].has("active"), true);
});
test("live guards take precedence over the metadata budget and converge after exits", () => {
  const tasks = new BackgroundTasks();
  for (let i = 0; i <= MAX_BACKGROUND_TOOL_IDS; i++) tasks.observe(`live-${i}`, "run_command", { rawInput: { IsDaemon: true } });
  tasks.observe("ordinary", "read_file", {});
  assert.equal(tasks.size, MAX_BACKGROUND_TOOL_IDS + 1);
  assert.equal(tasks["tools"].size, tasks.size, "only live metadata may exceed the cache budget");
  assert.equal(tasks["tools"].has("ordinary"), false);
  for (let i = 0; i <= MAX_BACKGROUND_TOOL_IDS; i++) {
    assert.equal(tasks["tools"].get(`live-${i}`)?.name, "run_command");
    tasks.observe(`live-${i}`, undefined, exit());
  }
  assert.equal(tasks.size, 0); assert.equal(tasks["tools"].size, 0);
  assert.equal(tasks["released"].size, MAX_BACKGROUND_TOOL_IDS);
});

test("turn launchers survive completion and release only on the next safe turn", () => {
  const tasks = new BackgroundTasks();
  tasks.startTurn("one");
  tasks.observe("agent", "invoke_subagent", { status: "completed", rawInput: { prompt: "private payload" } }, "one");
  tasks.observe("schedule", "schedule", { status: "completed", rawInput: {} }, "one");
  tasks.observe("command", "run_command", background, "one");
  assert.deepEqual(tasks.counts(), { total: 3, turn: 3, transport: 0 });
  tasks.startTurn("recovery");
  assert.equal(tasks.size, 3, "unsafe end does not release guards");
  tasks.endTurn("other"); tasks.startTurn("other"); assert.equal(tasks.size, 3);
  tasks.endTurn("one"); assert.equal(tasks.size, 3, "end marks; does not release immediately");
  tasks.startTurn("two"); assert.equal(tasks.size, 0);
  for (const name of ["invoke_subagent", "schedule", "run_command"])
    for (const id of ["agent", "schedule", "command"]) tasks.observe(id, name, background, "two");
  assert.equal(tasks.size, 0, "late echoes never resurrect released identities");
  assert.doesNotMatch(JSON.stringify([...tasks["pending"].values(), ...tasks["tools"].values()]), /private payload/);
});
test("swarm additions and waits survive launcher exit until the next safe turn", () => {
  const tasks = new BackgroundTasks();
  const launches = [
    { toolCallId: "add", title: "swarm", rawInput: { action: "add" } },
    { toolCallId: "wait", title: "swarm_wait" },
  ];
  tasks.startTurn("one");
  for (const launch of launches) {
    tasks.update({ ...launch, status: "completed" }, "one");
    tasks.update({ toolCallId: launch.toolCallId, ...exit() }, "one");
    tasks.update({ toolCallId: launch.toolCallId, ...exit(1, "failed") }, "one");
    assert.equal(tasks["pending"].get(launch.toolCallId)?.kind, "async");
  }
  tasks.startTurn("unsafe");
  tasks.endTurn("one");
  assert.deepEqual(tasks.counts(), { total: 2, turn: 2, transport: 0 });
  tasks.startTurn("two");
  assert.equal(tasks.size, 0);
  for (const launch of launches) tasks.update(launch, "two");
  assert.equal(tasks.size, 0);
});

test("swarm requires an exact add action, including when it arrives after the tool identity", () => {
  const tasks = new BackgroundTasks();
  for (const action of ["status", "models", "title", "kill", "model", "Add", undefined]) {
    const toolCallId = String(action);
    tasks.update({ toolCallId, name: "swarm", rawInput: { action, IsDaemon: true }, ...background });
    tasks.update({ toolCallId, ...background });
  }
  tasks.update({ toolCallId: "split", title: "swarm" });
  assert.equal(tasks.size, 0);
  tasks.update({ toolCallId: "split", rawInput: { action: "add" } });
  assert.equal(tasks.has("split"), true);
});

test("board and MCP identities exclude launcher-like titles, inputs and sparse output within the FIFO budget", () => {
  const tasks = new BackgroundTasks();
  const frames = [
    { title: "read_board" }, { title: "post_message" }, { title: "call_mcp_tool" },
    { mcp: true, title: "swarm" }, { mcp: { server: "test" }, title: "schedule" },
    { mcp: true, name: "swarm_wait" }, { mcp: true },
  ];
  const rawInput = { action: "add", IsDaemon: true, CronExpression: "* * * * *", message: "private board text" };
  for (const [index, frame] of frames.entries()) {
    const toolCallId = String(index);
    tasks.update({ toolCallId, ...frame, ...background, rawInput });
    tasks.update({ toolCallId, rawInput, rawOutput: "task id: private" });
    tasks.update({ toolCallId, title: "schedule", rawInput });
    assert.deepEqual(tasks["tools"].get(toolCallId), { name: frame.mcp ? "mcp" : frame.title, kind: undefined });
  }
  for (let i = 0; i < MAX_BACKGROUND_TOOL_IDS; i++)
    tasks.update({ toolCallId: "later-" + i, ...frames[i % frames.length] });
  assert.equal(tasks.size, 0);
  assert.equal(tasks["tools"].size, MAX_BACKGROUND_TOOL_IDS);
  assert.equal(tasks["tools"].has("0"), false);
  assert.equal(tasks["tools"].has("later-0"), true);
});

test("autonomous jobs without turn ownership survive until a completed adopted turn", () => {
  const tasks = new BackgroundTasks();
  tasks.observe("job", "invoke_subagent", {});
  tasks.endTurn("old"); tasks.startTurn("next"); assert.equal(tasks.size, 1);
  tasks.endTurn("next"); tasks.startTurn("last"); assert.equal(tasks.size, 0);
});
test("daemon and recurring schedules protect transport, never downgrade, and release on finite terminal exit", () => {
  const tasks = new BackgroundTasks();
  tasks.observe("daemon", "run_command", { rawInput: { IsDaemon: true } }, "one");
  tasks.observe("cron", "schedule", { rawInput: { CronExpression: " * * * * * " } }, "one");
  tasks.observe("daemon", undefined, { status: "completed" }, "two");
  tasks.observe("cron", "schedule", { rawInput: { CronExpression: "" } }, "two");
  tasks.endTurn("one"); tasks.startTurn("two");
  assert.deepEqual(tasks.counts(), { total: 2, turn: 0, transport: 2 });
  for (const code of [undefined, "0", NaN, Infinity]) tasks.observe("daemon", undefined, { status: "completed", rawOutput: { exit_code: code } });
  tasks.observe("daemon", undefined, exit(0, "in_progress"));
  assert.equal(tasks.size, 2);
  tasks.observe("daemon", undefined, exit());
  tasks.observe("cron", undefined, exit(1, "failed"));
  assert.equal(tasks.size, 0);
  tasks.observe("daemon", "run_command", { rawInput: { IsDaemon: true } });
  assert.equal(tasks.size, 0);
});
test("async launcher exit is not job completion; command exits are, even when name arrives late", () => {
  const tasks = new BackgroundTasks();
  tasks.observe("a", "invoke_subagent", {}, "one");
  tasks.observe("a", undefined, exit()); assert.equal(tasks.has("a"), true);
  tasks.observe("b", "schedule", {}, "one");
  tasks.observe("b", undefined, exit()); assert.equal(tasks.has("b"), true);
  tasks.observe("c", undefined, background, "one");
  tasks.observe("c", undefined, exit()); assert.equal(tasks.has("c"), true, "unknown jobs remain conservative");
  tasks.observe("c", "run_command", {});
  tasks.observe("c", undefined, exit()); assert.equal(tasks.has("c"), false);
  tasks.observe("d", "run_command", background, "one");
  tasks.observe("d", undefined, { status: "completed", rawOutput: { exit_code: 0, text: "task id: running" } });
  assert.equal(tasks.has("d"), true, "launcher exit with background text is not completion");
  tasks.observe("d", undefined, exit(-1, "failed")); assert.equal(tasks.has("d"), false);
});
test("background output shapes are transient; read/edit/search/MCP quotes and fake flags never protect", () => {
  const tasks = new BackgroundTasks();
  for (const [i, rawOutput] of ["task id: abc", { output: "Tool is running as a background task" }, { text: "task id: xyz" }, { content: "task id: abc" }].entries())
    tasks.observe(`shape${i}`, "run_command", { rawOutput }, "one");
  tasks.observe("content", undefined, { content: [{ type: "content", content: { type: "text", text: "task id: xyz" } }] }, "one", "execute");
  assert.equal(tasks.size, 5);
  for (const [i, name] of ["view_file", "read_file", "edit_file", "search", "call_mcp_tool"].entries()) {
    tasks.observe(`no${i}`, name, { rawInput: { IsDaemon: true }, ...background }, "one");
    tasks.observe(`no${i}`, undefined, background, "one");
  }
  for (const kind of ["read", "edit", "search"]) {
    tasks.observe(kind, undefined, {}, "one", kind);
    tasks.observe(kind, undefined, background, "one");
  }
  tasks.observe("false-daemon", "run_command", { rawInput: { IsDaemon: "true" } }, "one");
  tasks.observe("empty-cron", "schedule", { rawInput: { CronExpression: "  " } }, "one");
  assert.deepEqual(tasks.counts(), { total: 6, turn: 6, transport: 0 });
  const stored = JSON.stringify([...tasks["pending"], ...tasks["tools"]]);
  assert.doesNotMatch(stored, /task id|background task|rawInput|rawOutput|Arguments/);
});
