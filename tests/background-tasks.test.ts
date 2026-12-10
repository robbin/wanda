import test from "node:test";
import assert from "node:assert/strict";
import { BackgroundTasks } from "../src/acp/background-tasks.js";

const background = { rawOutput: "Tool is running as a background task", status: "completed" };
const exit = (exit_code: unknown = 0, status = "completed") => ({ status, rawOutput: { exit_code } });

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
