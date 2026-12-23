import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import { workspaceFixture } from "./fixture-helpers.js";
import { withFileLock } from "../src/core/file-lock.js";
import { CronState } from "../src/bridge/cron/state.js";
import { cronDestination, mountedCron } from "../src/bridge/session/runtime.js";
import { cronApprovalDisplay } from "../src/bridge/session/approval-display.js";
import { buildBrainMcp, sessionBrain } from "../src/backend/brain-mcp.js";
import { brainWriteCall, parseBrainWriteReceipt } from "../src/backend/brain-receipt.js";
import { classifyReplayRisk } from "../src/backend/replay-risk.js";
import { classify as claude } from "../src/backend/claude/approvals.js";
import { classify as codex, mcpMethod, patchMethod, PatchIndex } from "../src/backend/codex/approvals.js";
import { threadConfig } from "../src/backend/codex/protocol.js";
import { buildSandboxedFsMcp } from "../src/backend/sandboxed-fs-mcp.js";
import { SandboxedFsMcpSession } from "../src/mcp/sandboxed-fs-server.js";
import { CRON_DELETE_TOOL, CRON_LIST_TOOL, CRON_UPSERT_TOOL, runCronTool } from "../src/core-runtime.js";
import { McpSession, MCP_VERSIONS } from "../src/mcp/server.js";
import { allowInIsolated, confirmInDefault, type CronTools } from "../src/policy/brain-tools.js";

const target = { id: "daily", expectedVersion: "missing" };
const create = { ...target, prompt: "check", everyMinutes: 10 };
const init = { id: 1, method: "initialize", params: { protocolVersion: MCP_VERSIONS[0], capabilities: {}, clientInfo: { name: "test", version: "1" } } };
const ready = { method: "notifications/initialized" }, list = { id: 2, method: "tools/list" };
const frame = (name: string, args: unknown = {}) => ({ id: 3, method: "tools/call", params: { name, arguments: args } });
const wire = (value: object) => JSON.stringify({ jsonrpc: "2.0", ...value }) + "\n";
function rpc(session: McpSession | SandboxedFsMcpSession) {
  const handle = (v: object) => (session.handle(wire(v)) as { result: { tools: { name: string }[]; content: { text: string }[] } })?.result;
  handle(init); handle(ready);
  return { names: handle(list).tools.map(t => t.name), call: (name: string, args?: unknown) =>
    JSON.parse(handle(frame(name, args)).content[0]!.text) };
}
function fixture(t: TestContext, cronTools: CronTools = "full") {
  const h = workspaceFixture(t);
  const options = { ...h.options, allowedIds: new Set([1, 2]), cronTools, cronEnabled: false,
    agentBackend: "codex" as const, cronDestination: { chatId: 2, threadId: 8 } };
  const brain = { ...options, allowedCwdRoots: options.allowedRoots };
  return { ...h, options, brain, path: resolve(h.cwd, "schedules.json"), ...rpc(new McpSession(options)) };
}

test("Cron metadata, strict Claude-compatible schemas, hidden and read-only direct calls", t => {
  for (const tool of [CRON_DELETE_TOOL, CRON_LIST_TOOL, CRON_UPSERT_TOOL]) {
    const read = tool.name === "cron_list";
    assert.equal(confirmInDefault(tool.name), !read);
    assert.equal(allowInIsolated(tool.name), read);
    assert.equal(tool.annotations.readOnlyHint, read);
    assert.equal(tool.annotations.destructiveHint, tool.name === "cron_delete");
    const schema = z.fromJSONSchema(tool.inputSchema as z.core.JSONSchema.BaseSchema);
    assert.ok(schema.safeParse(read ? {} : tool.name === "cron_delete" ? target : create).success);
    assert.ok(!schema.safeParse({ ...create, backend: "other" }).success);
  }
  for (const mount of ["none", "readonly", "full"] as const) {
    const h = fixture(t, mount);
    assert.deepEqual(h.names.filter(n => n.startsWith("cron_")), mount === "none" ? [] :
      mount === "readonly" ? ["cron_list"] : ["cron_list", "cron_upsert", "cron_delete"]);
    if (mount !== "full") {
      assert.equal(h.call("cron_upsert", create).error, "unavailable");
      assert.equal(h.call("cron_delete", target).error, "unavailable");
      assert.equal(existsSync(h.path), false);
    }
  }
});

test("only a mounted Telegram context derives a destination; custom hosts supply it explicitly", t => {
  const { brain } = fixture(t);
  const config = { ...brain, channel: "telegram", cancelTimeoutMs: 10, quietNoticeMs: 0 };
  assert.deepEqual(cronDestination(config, "1:7"), { chatId: 1, threadId: 7 });
  assert.equal(cronDestination(config, "9:7"), undefined);
  assert.deepEqual(cronDestination({ ...config, channel: "custom" }, "1:7"), brain.cronDestination);
  assert.equal(mountedCron(config), "full");
  assert.equal(mountedCron(config, true), "readonly");
  assert.equal(mountedCron({ ...config, mcpEnabled: false }), "none");
  assert.equal(mountedCron({ ...config, capabilityPolicy: { allowedMcpServers: [] } }), "none");
  assert.equal(mountedCron({ ...config, capabilityPolicy: { allowedTools: ["mcp__wanda-brain__cron_list"] } }), "readonly");
});

test("versioned MCP CRUD preserves delivery, emits safe disk snapshots, and shares preview defaults", t => {
  const h = fixture(t), call = h.call;
  const empty = call("cron_list");
  assert.deepEqual(empty.jobs, []); assert.equal(empty.version, "missing");
  const input = { ...create, mode: "full", name: "Daily", prompt: "password=PRIVATE " + "z".repeat(2000),
    preflight: { command: "echo", args: ["--token", "PRIVATE"] } };
  const preview = cronApprovalDisplay("cron_upsert", input, h.options)!;
  assert.match(preview.text, /chatId: 2 · threadId: 8/);
  assert.ok(preview.truncated); assert.doesNotMatch(preview.text, /PRIVATE/);
  assert.equal(existsSync(h.path), false);
  const saved = call("cron_upsert", input);
  assert.deepEqual(saved, { kind: "ok", tool: "cron_upsert", id: "daily" });
  assert.equal(call("cron_delete", target).error, "file_changed");
  new CronState(h.stateFile).update(state => {
    state.jobs.daily = { consecutiveFailures: 1, lastStatus: "error", lastTriggeredSlot: "PRIVATE", lastTriggeredZone: "UTC", lastTriggeredMinute: 123 };
    state.recentBroadcasts.push({ jobId: "daily", jobName: "Daily", deliveredAt: new Date().toISOString(),
      chatKey: "2:8", summary: "PRIVATE", messageIds: [44] });
  });
  const summary = call("cron_list"), detail = call("cron_list", { id: "daily" });
  assert.equal(summary.schedulerEnabled, false); assert.equal(detail.runtimeAvailable, false);
  assert.equal(summary.jobs[0].lastStatus, "error"); assert.equal(detail.job.consecutiveFailures, 1);
  assert.equal(detail.job.preflight.command, "echo"); assert.equal(detail.job.threadId, 8);
  assert.match(detail.job.prompt, /zzz/); assert.equal(summary.jobs[0].prompt, undefined);
  assert.equal(summary.jobs[0].preflight, undefined);
  assert.doesNotMatch(JSON.stringify([summary, detail]), /PRIVATE|recentBroadcasts|lastTriggered/);
  const patch = { id: "daily", expectedVersion: summary.version, name: null, cron: "0 8 * * *" };
  const review = cronApprovalDisplay("cron_upsert", patch, h.options)!;
  for (const field of ["Update daily", "scheduler paused", "0 8 * * *", "full", "preflight", "echo", "threadId: 8", "zzz"])
    assert.ok(review.text.includes(field), field);
  assert.doesNotMatch(review.text, /PRIVATE/);
  assert.equal(call("cron_upsert", patch).kind, "ok");
  const raw = JSON.parse(readFileSync(h.path, "utf8")).jobs[0];
  assert.equal(raw.name, undefined); assert.equal(raw.everyMinutes, undefined);
  assert.equal(raw.chatId, 2); assert.equal(raw.threadId, 8); assert.match(raw.prompt, /PRIVATE/);
  assert.equal(cronApprovalDisplay("cron_upsert", patch, h.options), undefined);
  const del = { ...target, expectedVersion: call("cron_list").version };
  assert.match(cronApprovalDisplay("cron_delete", del, h.options)!.text, /Delete daily/);
  assert.equal(call("cron_delete", del).kind, "ok");
  assert.equal(call("cron_list", { id: "daily" }).error, "not_found");
  assert.equal(call("cron_delete", { ...target, expectedVersion: call("cron_list").version }).error, "not_found");
});

test("tool boundaries reject invalid fields, destinations, paths and stale writes without leaking input", t => {
  const h = fixture(t);
  for (const input of [target, null, { id: "daily", prompt: "missing version" }, ...[
    { id: "../bad" }, { mode: "auto" }, { cron: "* * * * *" }, { chatId: 9 }, { cwd: "../../" },
    { prompt: null }, { preflight: { command: "../PRIVATE" } }, { expectedVersion: 1 }, { unknown: 1 },
    { threadId: -1 }, { preflight: { command: "echo", unexpected: true } },
  ].map(data => ({ ...create, ...data }))]) {
    const result = runCronTool(h.options, "cron_upsert", input);
    assert.ok(result.kind === "error" && result.error === "invalid_input", JSON.stringify(input));
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
  }
  assert.equal(existsSync(h.path), false);
  withFileLock(h.path + ".lock", () => assert.equal(h.call("cron_upsert", create).error, "lock_busy"));
  assert.equal(h.call("cron_upsert", { ...create, chatId: 1 }).kind, "ok");
  assert.equal(h.call("cron_list", { id: "daily" }).job.threadId, undefined);
  const invalid = { ...h.options, cronDestination: { chatId: 9 } };
  assert.equal(runCronTool(invalid, "cron_upsert", create).kind, "error");
  const other = fixture(t);
  symlinkSync(h.path, other.path);
  assert.equal(other.call("cron_upsert", create).kind, "error");
  assert.equal(other.call("cron_list").kind, "error");
});

test("consecutive write failures share a circuit; successful writes reset it, reads stay available", t => {
  const { call } = fixture(t);
  for (let i = 0; i < 2; i++) assert.equal(call("cron_delete", {}).error, "invalid_input");
  assert.equal(call("cron_upsert", create).kind, "ok");
  assert.equal(call("cron_upsert", create).stopRetry, undefined);
  assert.equal(call("cron_delete", target).stopRetry, undefined);
  const version = call("cron_list").version;
  assert.equal(call("cron_upsert", create).stopRetry, true);
  assert.equal(call("cron_delete", { ...target, expectedVersion: version }).error, "circuit_open");
  assert.equal(call("cron_list").version, version);
});

test("real mounted stdio passes only projected configuration, preserves command lookup and isolates each session", t => {
  const h = fixture(t), wide = { ...h.brain, token: "PRIVATE", cronDestination: { chatId: 2, threadId: 8, token: "PRIVATE" } };
  for (const ephemeral of [true, false]) {
    const mount = sessionBrain(wide, { ephemeral, approvedFull: true }, "claude")!;
    const server = buildBrainMcp(mount)!;
    assert.doesNotMatch(JSON.stringify(server), /PRIVATE|TELEGRAM_BOT_TOKEN/);
    const env = Object.fromEntries(server.env.map(e => [e.name, e.value]));
    const input = [init, ready, list, frame("cron_upsert", { ...create, preflight: { command: "echo" } }), frame("cron_list")].map(wire).join("");
    const stdout = execFileSync(server.command, server.args, { cwd: h.cwd, env, input, encoding: "utf8", timeout: 10000 });
    const [, tools, result, read] = stdout.trim().split("\n").map(s => JSON.parse(s).result);
    assert.equal(tools.tools.some((v: { name: string }) => v.name === "cron_delete"), !ephemeral);
    assert.equal(JSON.parse(result.content[0].text).kind, ephemeral ? "error" : "ok");
    assert.equal(JSON.parse(read.content[0].text).jobs.length, ephemeral ? 0 : 1);
    assert.equal(existsSync(h.path), !ephemeral);
  }
  assert.equal(h.call("cron_list").jobs[0].mode, "plan");
  assert.equal(wide.cronTools, "full");
  assert.equal(sessionBrain(wide, { ephemeral: true, interactive: true }, "pi")?.cronTools, "full");
  assert.equal(sessionBrain({ ...wide, cronTools: "none" }, { ephemeral: true }, "agy")?.cronTools, "none");
});

test("Claude and Codex gate mounted mutations before auto, validate native callbacks and block unattended patches", t => {
  const { brain, cwd } = fixture(t);
  const config = threadConfig(brain)!;
  assert.match(JSON.stringify(config), /"cron_upsert":\{"approval_mode":"prompt"\}/);
  const patch = new PatchIndex();
  for (const mode of ["plan", "default", "auto"] as const) for (const unattended of [false, true]) {
    for (const [tool, input] of [["cron_list", {}], ["cron_upsert", create], ["cron_delete", target]] as const) {
      const name = "mcp__wanda-brain__" + tool;
      const check = (tool_params: unknown) => codex(mcpMethod, { mode: "form", serverName: "wanda-brain",
        _meta: { codex_approval_kind: "mcp_tool_call", tool_name: tool, tool_params } }, patch, cwd, mode, brain, undefined, unattended);
      const expected = tool === "cron_list" ? "allow" : unattended || mode === "plan" ? "deny" : mode === "auto" ? "allow" : "confirm";
      for (const result of [check(input), claude(name, input, mode, cwd, brain, undefined, undefined, unattended)]) {
        assert.equal(typeof result === "string" ? result : "confirm", expected);
        if (typeof result !== "string") assert.deepEqual(result.rawInput, input);
      }
      if (tool !== "cron_list") for (const malformed of [undefined, null, [], {}, "bad", { ...input, extra: true }, { ...input, expectedVersion: 5 }])
        assert.equal(check(malformed), "deny");
      assert.equal(claude(name, input, mode, cwd, { ...brain, cronTools: "none" }), "deny");
    }
  }
  const path = resolve(cwd, "schedules.json");
  writeFileSync(path, "{}"); symlinkSync(path, resolve(cwd, "alias"));
  for (const file_path of [path, "alias"]) {
    assert.equal(claude("Write", { file_path, content: "test" }, "auto", cwd, brain, undefined, undefined, true), "deny");
    patch.observe({ id: file_path, type: "fileChange", changes: [{ path: file_path, diff: "x", kind: { type: "update" } }] }, false);
    assert.equal(codex(patchMethod, { itemId: file_path }, patch, cwd, "auto", brain, undefined, true), "deny");
  }
});

test("wanda-fs denies schedule writes and edits even without an approval callback", t => {
  const h = fixture(t), dir = resolve(h.cwd, "nested"); mkdirSync(dir);
  const server = buildSandboxedFsMcp({ enforceRoots: true, allowedRoots: [h.cwd] }, { defaultCwd: dir, scheduleRoot: h.cwd })!;
  const policy = JSON.parse(server.env.find(e => e.name === "WANDA_FS_POLICY")!.value);
  const { call } = rpc(new SandboxedFsMcpSession({ ...policy, defaultCwd: dir }));
  assert.equal(call("fs_write", { path: h.path, content: "x" }).error, "read_only");
  writeFileSync(h.path, "x");
  assert.equal(call("fs_edit", { path: h.path, oldText: "x", newText: "y" }).error, "read_only");
  assert.equal(readFileSync(h.path, "utf8"), "x");
});

test("Cron replay risk and receipt attestations use exact backend identities", () => {
  for (const tool of ["cron_list", "cron_upsert", "cron_delete"]) {
    for (const kind of ["agy", "pi", "claude", "codex"] as const) {
      const update = kind === "agy" ? { name: "call_mcp_tool", rawInput: { ServerName: "wanda-brain", ToolName: tool } }
        : { name: (kind === "pi" ? "mcp__wanda_brain__" : "mcp__wanda-brain__") + tool };
      assert.equal(classifyReplayRisk(kind, update), tool === "cron_list" ? "readonly" : "side_effect");
    }
    const call = brainWriteCall("wanda-brain." + tool, target);
    if (tool === "cron_list") { assert.equal(call, undefined); continue; }
    const body = JSON.stringify({ kind: "ok", tool, id: "daily" });
    assert.deepEqual(parseBrainWriteReceipt(call!, body, false), { tool, targetKind: "cron", outcome: "ok" });
    assert.equal(parseBrainWriteReceipt(call!, body.replace("daily", "other"), false).outcome, "uncertain");
    assert.equal(parseBrainWriteReceipt(call!, JSON.stringify({ kind: "error", error: "file_changed" }), true).errorCode, "file_changed");
  }
});
