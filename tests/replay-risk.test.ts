import assert from "node:assert/strict";
import test from "node:test";
import { piCapabilityTool } from "../src/backend/pi/capabilities.js";
import { classifyReplayRisk, normalizeDeclaredReadOnlyTools } from "../src/backend/replay-risk.js";
import { AGENT_BACKENDS } from "../src/backend/types.js";
import { TurnTracker } from "../src/bridge/session/turn-tracker.js";
import { BRAIN_TOOLS } from "../src/policy/brain-tools.js";
import { DISCOVERY_TOOL_NAMES, SHELL_TOOL_NAMES } from "../src/policy/capability-policy.js";
import { classifyAcpPermissionToolCall } from "../src/policy/permission-policy.js";
import { SANDBOXED_FS_TOOLS } from "../src/policy/sandboxed-fs-tools.js";

test("only exact, backend-specific Wanda MCP registrations can attest to reads", () => {
  for (const backend of AGENT_BACKENDS) {
    for (const [server, tools] of [["wanda-brain", BRAIN_TOOLS], ["wanda-fs", SANDBOXED_FS_TOOLS]] as const) {
      for (const [tool, { readOnly }] of Object.entries(tools)) {
        const risk = readOnly ? "readonly" : "side_effect";
        for (const segment of [server, server.replace("-", "_")]) {
          const name = `mcp__${segment}__${tool}`;
          const supported = segment === server ? backend === "claude" || backend === "codex" && server === "wanda-brain" : backend === "pi";
          const declared = new Set([name]);
          assert.equal(classifyReplayRisk(backend, { name }, declared, true), supported ? risk : "unknown", `${backend}: ${name}`);
          if (server === "wanda-fs") {
            assert.equal(classifyReplayRisk(backend, { name }, declared), "unknown");
            assert.equal(classifyReplayRisk(backend, { name }, declared, false), "unknown");
          }
        }
        const rawInput = { ServerName: server, ToolName: tool };
        assert.equal(classifyReplayRisk(backend, { name: "call_mcp_tool", rawInput }),
          backend === "agy" && server === "wanda-brain" ? risk : "unknown");
      }
    }
    for (const name of ["mcpToolCall", "dynamicToolCall", "CALL_MCP_TOOL", "mcp__wanda_fs__FS_READ", "mcp__wanda-fs__fs_list_more",
      "MCP__WANDA_BRAIN__memory_list", "mcp__other__fs_read", "mcp__wanda_fs__constructor", "mcp__wanda_brain__memory_read_extra"]) {
      assert.equal(classifyReplayRisk(backend, { name, title: "Read", kind: "read" }, new Set([name]), true), "unknown");
    }
  }
});

test("declarations require exact identities and cannot override reserved names, even with an unfiltered set", () => {
  const blocked = [...SHELL_TOOL_NAMES, ...DISCOVERY_TOOL_NAMES, ...Object.keys(BRAIN_TOOLS), ...Object.keys(SANDBOXED_FS_TOOLS),
    "commandExecution", "fileChange", "collabAgentToolCall", "imageGeneration", "Task", "Agent", "send_command_input", "invoke_subagent",
    "mcp", "mcpToolCall", "call_mcp_tool", "mcp__foreign__lookup", "", " lookup", "lookup\n", "a/b", "a b", "a".repeat(129)]
    .flatMap(name => [name, name.toUpperCase()]);
  assert.equal(normalizeDeclaredReadOnlyTools(blocked).size, 0);
  const name = "catalog:Lookup.v1-beta_2", declared = new Set([...blocked, name]);
  for (const backend of AGENT_BACKENDS) {
    for (const tool of blocked) {
      const risk = classifyReplayRisk(backend, { name: tool }, declared);
      assert.equal(risk === "readonly", backend === "pi" && tool === "tool_search", `${backend}: ${tool}`);
    }
    assert.equal(classifyReplayRisk(backend, { name }, declared), "readonly");
    assert.equal(classifyReplayRisk(backend, { name }), "unknown");
    for (const tool of [undefined, "READ", name.toLowerCase(), `other_${name}`])
      assert.equal(classifyReplayRisk(backend, { name: tool, title: name, kind: "read" }, declared), "unknown");
  }
  assert.equal(classifyReplayRisk("pi", { name: "tool_search" }), "readonly");
});

test("Pi deletion patterns and background actions are never declarable reads", () => {
  for (const alias of ["batch_delete_items", "project_remove", "unlink_all", "delete", "remove", "unlink",
    "schedule", "swarm_wait", "post_message"]) {
    for (const name of [alias, alias.toUpperCase()]) {
      assert.equal(normalizeDeclaredReadOnlyTools([name], { allowedTools: [name] }).size, 0);
      for (const backend of AGENT_BACKENDS) {
        const declared = new Set([name, "lookup"]);
        assert.equal(classifyReplayRisk(backend, { name }, declared), "side_effect");
        assert.notEqual(classifyReplayRisk(backend, { name: "lookup", title: name }, declared), "readonly");
      }
    }
  }
  assert.equal(classifyReplayRisk("pi", { name: "undeleted_items" }, new Set(["undeleted_items"])), "readonly");
});

test("Pi isolation, ACP approvals and replay risk share file mutation aliases", () => {
  for (const alias of ["apply_patch", "multiedit", "multi_edit", "notebookedit", "rm_file", "remove_file", "unlink_file", "delete_file"]) {
    for (const name of [alias, alias.toUpperCase()]) {
      assert.equal(piCapabilityTool(name)?.nativeFile, true);
      assert.equal(classifyAcpPermissionToolCall({ name }).sensitive, true);
      assert.equal(normalizeDeclaredReadOnlyTools([name]).size, 0);
      for (const backend of AGENT_BACKENDS) assert.equal(classifyReplayRisk(backend, { name }, new Set([name])), "side_effect");
    }
  }
});

test("declarations snapshot only own string data entries without invoking accessors or iterators", () => {
  for (const invalid of [undefined, null, "lookup", new Set(["lookup"]), { length: 1, 0: "lookup" }])
    assert.equal(normalizeDeclaredReadOnlyTools(invalid as unknown as string[]).size, 0);
  const names = ["lookup", "lookup", 1, null, {}, "x".repeat(128)] as string[];
  names.length = 9;
  Object.defineProperty(names, 7, { get() { assert.fail("accessor invoked"); } });
  Object.defineProperty(names, Symbol.iterator, { get() { assert.fail("iterator invoked"); } });
  Object.setPrototypeOf(names, { 6: "inherited" });
  const all = normalizeDeclaredReadOnlyTools(names, { allowedTools: [] });
  const allowedTools = ["lookup", "late"];
  const limited = normalizeDeclaredReadOnlyTools(names, { allowedTools });
  names[0] = "late"; allowedTools.length = 0;
  assert.deepEqual([...all], ["lookup", "x".repeat(128)]);
  assert.deepEqual([...limited], ["lookup"]);
  assert.equal(normalizeDeclaredReadOnlyTools(["lookup"], { allowedTools: ["LOOKUP"] }).size, 0);
});

const conflicts = [{ kind: "edit" }, { kind: "WRITE" }, { kind: "execute" }, { kind: "delete" }, { kind: "move" },
  { title: "memory_write" }, { title: "mcp__wanda_fs__fs_edit" }, { title: "Apply_Patch" }, { title: "run_command" }, { title: "fs_trash" }, { command: "run" }, { cmd: "run" },
  { title: "Run command" }, { title: "Write file" }, { title: "Edit file" }, { title: "Delete file" }, { title: "Move file" },
  { title: "MCP Tool knowledge_capture" }, { title: "MCP Tool foreign_lookup" }, { title: "MCP Tool MEMORY_READ" },
  { title: "wanda-brain: memory_write" }, { title: "wanda_fs: fs_write" }, { title: "Write file: note" },
  { mcp: { server: "other" } }, { rawInput: { mcp: true } }, { args: { mcp: { server: "other" } } },
  { rawInput: { CommandLine: "run" } }, { args: { CMD: "run" } }, { rawInput: { commands: ["run"] } },
  { args: { Commands: ["run"] } }, { commands: ["run"] }, { title: "schedule" }, { title: "batch_delete_items" }];

test("agy rejects conflicting MCP identities and write evidence on either input", () => {
  const name = "call_mcp_tool", rawInput = { ServerName: "wanda-brain", ToolName: "memory_list" };
  for (const input of [{ rawInput }, { args: rawInput }, { rawInput, args: rawInput }])
    assert.equal(classifyReplayRisk("agy", { name, ...input }), "readonly");
  assert.equal(classifyReplayRisk("agy", { name, rawInput, title: "MCP Tool memory_list" }), "readonly");
  assert.equal(classifyReplayRisk("agy", { title: "MCP Tool memory_list", kind: "read" }), "unknown");
  assert.equal(classifyReplayRisk("agy", { name, title: "MCP Tool memory_list" }), "unknown");
  for (const args of [{}, { ...rawInput, ServerName: "other" }, { ...rawInput, ToolName: "memory_read" }])
    assert.equal(classifyReplayRisk("agy", { name, rawInput, args }), "unknown");
  for (const conflict of conflicts) {
    assert.equal(classifyReplayRisk("agy", { name: "view_file", ...conflict }), "side_effect");
    for (const backend of AGENT_BACKENDS)
      assert.equal(classifyReplayRisk(backend, { name: "lookup", ...conflict }, new Set(["lookup"])), "unknown");
    assert.notEqual(classifyReplayRisk("pi", { name: "read", ...conflict }), "readonly");
    assert.notEqual(classifyReplayRisk("claude", { name: "mcp__wanda-fs__fs_read", ...conflict }, undefined, true), "readonly");
    assert.equal(classifyReplayRisk("agy", { name, ...conflict,
      rawInput: { ...rawInput, ...conflict.rawInput }, args: { ...rawInput, ...conflict.args } }), "side_effect");
  }
  assert.notEqual(classifyReplayRisk("agy", { name, rawInput: { ...rawInput, Arguments: { command: "run" } } }), "readonly");
  assert.equal(classifyReplayRisk("agy", { name: "lookup", args: { ToolName: "memory_list" } }, new Set(["lookup"])), "unknown");
  assert.equal(classifyReplayRisk("agy", { name: "lookup", args: rawInput }, new Set(["lookup"])), "unknown");
});

test("anonymous MCP identities cannot borrow a declared read's tool ID", () => {
  const tracker = new TurnTracker(() => {}, () => {}, { backendKind: "agy", readOnlyTools: new Set(["lookup"]) });
  const read = { ServerName: "wanda-brain", ToolName: "memory_list" };
  for (const frame of [
    { rawInput: { ServerName: "paseo", ToolName: "create_agent" } },
    { args: { ServerName: "other", ToolName: "memory_list" } },
    { rawInput: { ServerName: "wanda-brain" } }, { args: { ToolName: "memory_list" } },
    { rawInput: { ...read, ToolName: "unknown" } }, { args: { ...read, ToolName: "knowledge_capture" } },
    { rawInput: read, args: {} }, { rawInput: {}, args: read },
    { rawInput: read, args: { ...read, ToolName: "memory_read" } },
    { rawInput: read, args: { ...read, ServerName: "other" } },
    { rawInput: read, args: { ...read, Arguments: { topic: "different" } } },
    { rawInput: read, args: { ...read, Arguments: { commands: ["run"] } } },
    { rawInput: read, title: "Launch subagent" },
  ]) {
    const turn = tracker.register("s", 1);
    tracker.update({ sessionUpdate: "tool_call", toolCallId: "1", name: "lookup" });
    assert.equal(turn.replayRisk, false);
    tracker.update({ sessionUpdate: "tool_call_update", toolCallId: "1", ...frame, status: "completed" });
    assert.equal(turn.replayRisk, true, JSON.stringify(frame));
    tracker.settle(1);
  }
});

test("anonymous agy continuations may repeat a consistent read-only brain identity", () => {
  const tracker = new TurnTracker(() => {}, () => {}, { backendKind: "agy" });
  const rawInput = { ServerName: "wanda-brain", ToolName: "memory_read", Arguments: { topic: "notes" } };
  for (const frame of [{ rawInput }, { args: rawInput }, { rawInput, args: structuredClone(rawInput) }]) {
    const turn = tracker.register("s", 1);
    tracker.update({ sessionUpdate: "tool_call", toolCallId: "1", name: "call_mcp_tool", rawInput });
    tracker.update({ sessionUpdate: "tool_call_update", toolCallId: "1", ...frame, status: "completed" });
    assert.equal(turn.replayRisk, false);
    assert.equal(turn.completedTools, 1);
    tracker.settle(1);
  }
});

test("a subagent approval alone vetoes a declared read without waiting for a tool frame", () => {
  const tracker = new TurnTracker(() => {}, () => {}, { backendKind: "agy", readOnlyTools: new Set(["lookup"]) });
  const turn = tracker.register("s", 1);
  tracker.approvedTool({ name: "lookup", title: "Launch subagent" });
  assert.equal(turn.replayRisk, true);
  assert.equal(turn.hadToolCalls, true);
  tracker.settle(1);
});

test("anonymous continuations cannot erase write evidence or borrow another tool's identity", () => {
  const tracker = new TurnTracker(() => {}, () => {}, { backendKind: "pi", readOnlyTools: new Set(["lookup"]) });
  const search = tracker.register("s", 1);
  tracker.update({ sessionUpdate: "tool_call", toolCallId: "search", name: "tool_search" });
  tracker.update({ sessionUpdate: "tool_call_update", toolCallId: "search", title: "tool_search", status: "completed" });
  assert.equal(search.replayRisk, false);
  tracker.settle(1);
  for (const conflict of [...conflicts, { args: { ToolName: "knowledge_capture" } }, { toolCallId: "unseen" }, { toolCallId: "" }, { title: "Launch subagent" }]) {
    const turn = tracker.register("s", 1);
    tracker.approvedTool({ name: "lookup" });
    tracker.update({ sessionUpdate: "tool_call", toolCallId: "id", name: "lookup" });
    tracker.update({ sessionUpdate: "tool_call_update", toolCallId: "id", status: "in_progress" });
    assert.equal(turn.replayRisk, false);
    tracker.update({ sessionUpdate: "tool_call_update", toolCallId: "id", ...conflict });
    tracker.update({ sessionUpdate: "tool_call_update", toolCallId: "id", name: "lookup", status: "completed" });
    assert.ok(turn.replayRisk && turn.hadToolCalls);
    tracker.settle(1);
  }
});
