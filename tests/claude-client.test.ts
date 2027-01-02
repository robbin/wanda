import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, linkSync, mkdirSync, readFileSync, renameSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ClaudeCodeClient } from "../src/backend/claude/client.js";
import { claudeAuthEnvironment } from "../src/backend/claude/environment.js";
import { Output, parseStats } from "../src/backend/claude/protocol.js";
import { redactSecrets, redactStreamingSecrets } from "../src/logger.js";
import { ClaudeDecoder } from "../src/backend/claude/transport.js";
import type { CapabilityPolicy } from "../src/policy/capability-policy.js";
import { APPROVAL_MODES as modes, type ApprovalMode } from "../src/policy/permission-policy.js";
import { classify } from "../src/backend/claude/approvals.js";
import { backendCli } from "../src/backend/registry.js";
const { parse: parseSupportedClaudeVersion, checkVersion: checkClaudeVersion } = backendCli.claude;
import { CLAUDE_CAPABILITIES, type ElicitationRequest, type SessionUpdate } from "../src/backend/types.js";
import { SessionManager } from "../src/bridge/session/manager.js";
import { parseQuestionForm } from "../src/bridge/session/questions.js";
import { CronScheduler } from "../src/bridge/cron/scheduler.js";
import { StateStore } from "../src/bridge/state-store.js";
import { buildCrossCwdSkillIndex } from "../src/bridge/skills/skills.js";
import { loadConfig, loadBrainConfig } from "../src/config.js";
import { temp, until } from "./fixture-helpers.js";
import { mockTelegram } from "./telegram-helpers.js";

const fixture = fileURLToPath(new URL("./fixture-claude.mjs", import.meta.url));
function setup(t: TestContext, scenario = "normal", options: ConstructorParameters<typeof ClaudeCodeClient>[0] = {}, withBrain = true) {
  const root = temp(t), trace = resolve(root, "trace"), cwd = resolve(root, "work"), stateFile = resolve(root, "state/state.json");
  mkdirSync(cwd);
  const launches: string[][] = [], brain = { defaultCwd: cwd, allowedCwdRoots: [root], stateFile };
  const client = new ClaudeCodeClient({ ...options, env: { HOME: root, TELEGRAM_BOT_TOKEN: "private", GEMINI_API_KEY: "private",
    CLAUDECODE: "1", CLAUDE_CODE_PERMISSION_MODE: "auto", NODE_OPTIONS: "bad" },
    spawn: ((binary: string, args: string[], opts: Parameters<typeof spawn>[2]) => {
      assert.equal(binary, "claude"); assert.deepEqual(opts!.env, { HOME: root, WANDA_AGENT_SUBPROCESS: "1" }); assert.ok(opts!.detached);
      launches.push(args);
      // Node may inject NODE_V8_COVERAGE in place; keep the client's reusable env pristine.
      return spawn(process.execPath, [fixture, trace, scenario, ...args], { ...opts, env: { ...opts!.env } });
    }) as typeof spawn });
  t.after(() => client.dispose()); if (withBrain) client.configureBrain(brain);
  const rows = () => existsSync(trace) ? readFileSync(trace, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
  const replies = () => rows().filter(f => f.type === "control_response").map(f => f.response.response);
  const file = (id: string) => resolve(root, ".claude/projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"), id + ".jsonl");
  return { root, cwd, brain, client, launches, rows, replies, file };
}
const arg = (args: string[], key: string) => args[args.indexOf(key) + 1]!;

test("Claude config and baseline gate, no hardcoded effort/model list", async t => {
  const home = temp(t), env = { TELEGRAM_BOT_TOKEN: "fixture", TELEGRAM_ALLOWED_USER_IDS: "1", AGENT_BACKEND: "claude" };
  assert.equal(loadConfig(env, home, { readOnly: true }).claudeBinary, "claude");
  const custom = { ...env, CLAUDE_BINARY: "local", CLAUDE_MODEL: "model", CLAUDE_EFFORT: "future", CLAUDE_APPROVAL_MODE: "plan" };
  for (const c of [loadConfig(custom, home), loadBrainConfig(custom, home)]) {
    assert.deepEqual([c.claudeBinary, c.claudeModel, c.claudeEffort, c.claudeApprovalMode], ["local", "model", "future", "plan"]);
  }
  assert.throws(() => loadConfig({ ...custom, CLAUDE_APPROVAL_MODE: "bypassPermissions" }, home));
  assert.equal(await checkClaudeVersion("offline", async () => "2.1.346 (Claude Code)"), "2.1.346");
  for (const v of ["2.1.345", "2.1.346-rc.1", "unknown"]) assert.throws(() => parseSupportedClaudeVersion(v));
});
test("Claude registers credentials, not ordinary base URLs, feature flags or content types", () => {
  const env = {
    ANTHROPIC_API_KEY: "mock-api-value", ANTHROPIC_AUTH_TOKEN: "mock-auth-value", CLAUDE_CODE_OAUTH_TOKEN: "mock-oauth-value",
    ANTHROPIC_BASE_URL: "https://api.anthropic.com",
    ANTHROPIC_CUSTOM_HEADERS: "X-Flag: 1\nAccept: application/json\nX-Key: 2\nAuthorization: Bearer mock-header-value\nX-API-Key: mock-key-value",
  };
  assert.deepEqual(claudeAuthEnvironment(env), env);
  const plain = "1 2 https://api.anthropic.com application/json";
  assert.equal(redactSecrets(plain), plain);
  assert.equal(redactStreamingSecrets("Step 1"), "Step 1");
  const headers = "X-Flag: 1\nAccept: application/json";
  claudeAuthEnvironment({ ANTHROPIC_CUSTOM_HEADERS: headers });
  assert.equal(redactSecrets(headers), headers);
  claudeAuthEnvironment({ ANTHROPIC_BASE_URL: "https://user:mock%40password@example.org?token=mock-query-value&model=ordinary-model" });
  assert.equal(redactSecrets("ordinary-model"), "ordinary-model");
  for (const secret of [env.ANTHROPIC_API_KEY, env.ANTHROPIC_AUTH_TOKEN, env.CLAUDE_CODE_OAUTH_TOKEN,
    "mock-header-value", "mock-key-value", "mock@password", "mock%40password", "mock-query-value"])
    assert.equal(redactSecrets(secret), "[credential hidden]");
});
test("Claude reconciles delayed text snapshots against the text block, not the following tool", () => {
  const chunks: string[] = [], output = new Output(u => chunks.push((u.content as { text: string }).text));
  const stream = (event: { type: string; [key: string]: unknown }) => output.observe({ type: "stream_event", session_id: "s", event });
  stream({ type: "message_start", message: { id: "m" } });
  stream({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
  stream({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hello" } });
  stream({ type: "content_block_start", index: 1, content_block: { type: "tool_use" } });
  stream({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{}" } });
  output.observe({ type: "assistant", session_id: "s", message: { id: "m", content: [{ type: "text", text: "hello" }] } });
  assert.deepEqual(chunks, ["hello"]);
});
test("Claude reset timestamps normalize ISO, seconds and milliseconds and reject invalid dates", () => {
  const reset = (resets_at: string | number) => parseStats("s", {
    session: { total_cost_usd: 0, model_usage: {} }, rate_limits: { five_hour: { utilization: 10, resets_at } },
  }, { totalTokens: 0, maxTokens: 100, percentage: 0 }).rateLimits?.primary?.resetsAt;
  const iso = "2026-04-01T00:00:00Z", ms = Date.parse(iso);
  for (const value of [iso, ms, ms / 1000]) assert.equal(reset(value), ms / 1000);
  assert.equal(reset(253402300799000), 253402300799);
  for (const value of [253402300800000, "+010000-01-01T00:00:00Z", "invalid", "1969-01-01T00:00:00Z"]) assert.equal(reset(value), undefined);
});
test("Claude decoder handles UTF-8, multi-frame chunks, truncation, size and ambiguous envelopes", () => {
  const frames: unknown[] = [], d = new ClaudeDecoder(f => frames.push(f));
  for (const b of Buffer.from('{"type":"system","subtype":"status","value":"你好"}\r\n')) d.push(Buffer.from([b]));
  d.push(Buffer.from('{"type":"keep_alive"}\n{"type":"keep_alive"}\n')); d.end(); assert.equal(frames.length, 3);
  d.push(Buffer.from('{"type":"future_event","extra":123}\n')); assert.equal(frames.length, 3);
  for (const f of ['{"type":"control_future"}', '{"type":"future_event","request":{}}', "[]", "{", '{"type":"result"}', '{"type":"control_response","response":{}}', '{"type":"keep_alive","request":{}}'])
    assert.throws(() => d.push(Buffer.from(f + "\n")));
  assert.throws(() => new ClaudeDecoder(() => {}, 3).push(Buffer.from("1234")));
  d.push(Buffer.from("{}")); assert.throws(() => d.end());
});
for (const scenario of ["unsafe", "truncated", "duplicate", "stall"]) test(`Claude startup fails closed: ${scenario}`, async t => {
  const h = setup(t, scenario, { startupTimeoutMs: scenario === "stall" ? 80 : 3000 });
  await assert.rejects(h.client.newSession(h.cwd));
  assert.ok(!existsSync(arg(h.launches[0]!, "--mcp-config")));
});
test("Claude session launch isolation, onSent, image framing, partial snapshots, tools, manual vs automatic compact", async t => {
  const h = setup(t), updates: SessionUpdate[] = [];
  h.client.onSessionUpdate((_, u) => updates.push(u));
  const { sessionId: id } = await h.client.newSession(h.cwd);
  const args = h.launches[0]!, file = arg(args, "--mcp-config");
  assert.equal(arg(args, "--permission-prompt-tool"), "stdio"); assert.equal(arg(args, "--setting-sources"), "user");
  assert.equal(arg(args, "--permission-mode"), "default"); assert.ok(args.includes("--strict-mcp-config"));
  assert.ok(!args.includes("--add-dir") && !args.includes("--plugin-dir"));
  assert.equal(statSync(file).mode & 0o777, 0o600); assert.equal(statSync(dirname(file)).mode & 0o777, 0o700);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, "utf8")).mcpServers), ["wanda-brain"]);
  assert.ok(JSON.parse(arg(args, "--settings")).permissions.ask.includes("mcp__*"));
  let sent = 0;
  await h.client.prompt(id, "stream", { onSent: () => sent++ }).promise;
  assert.equal(sent, 1); assert.equal(updates.filter(u => u.sessionUpdate === "agent_message_chunk").map(u => (u.content as { text: string }).text).join(""), "你好done");
  assert.equal(updates.filter(u => u.sessionUpdate === "tool_call").length, 2);
  assert.match(String(updates.find(u => u.sessionUpdate === "tool_call")?.rawInput), /^[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify(updates), /private-|duplicate/);
  await h.client.prompt(id, [{ type: "image", mimeType: "image/png", data: "YWJj" }]).promise;
  assert.deepEqual(h.rows().at(-1).message.content[0].source, { type: "base64", media_type: "image/png", data: "YWJj" });
  const compact = h.client.compact(id, "short"); assert.throws(() => h.client.prompt(id, "concurrent"));
  assert.deepEqual(await compact, { tokensBefore: 90, estimatedTokensAfter: 40 });
  assert.equal(h.replies()[0].behavior, "deny"); assert.equal(h.rows().findLast(f => f.type === "user").message.content, "/compact short");
  await h.client.prompt(id, "auto-boundary").promise;
  assert.deepEqual(updates.filter(u => u.contextReset || u.compacted), [
    { sessionUpdate: "usage_update", contextReset: true, compacted: true },
    { sessionUpdate: "usage_update", contextReset: true },
    { sessionUpdate: "usage_update", compacted: true },
    { sessionUpdate: "usage_update", contextReset: true, compacted: true },
  ]);
  await assert.rejects(h.client.prompt(id, "error").promise, { kind: "rate_limited" });
  await h.client.closeSession(id); assert.ok(!existsSync(file));
});
for (const scenario of ["direct", "queued", "compact-skipped", "compact-cancelled", "compact-failed"])
  test("Claude prompt-based /compact refreshes only after a boundary and successful result: " + scenario, async t => {
    const h = setup(t, scenario), updates: SessionUpdate[] = [];
    const manager = new SessionManager(h.client, new StateStore(h.brain.stateFile), { ...h.brain, cancelTimeoutMs: 2000, quietNoticeMs: 0 });
    t.after(() => manager.dispose());
    h.client.onSessionUpdate((_, update) => updates.push(update));
    const idle = () => until(() => !manager.snapshot("1").turn && !manager.listQueue("1").items.length);
    const prompts = () => h.rows().filter(f => f.type === "user").map(f => f.message.content);
    await manager.prompt("1", "first");
    if (scenario === "queued") {
      assert.equal((await manager.enqueueTask("1", "/compact"))?.position, 1);
      assert.equal((await manager.enqueueTask("1", "after"))?.position, 2);
    } else {
      await idle(); await manager.prompt("1", "/compact");
    }
    await idle();
    const successful = scenario === "direct" || scenario === "queued";
    assert.equal(updates.filter(u => u.contextReset).length, scenario === "compact-skipped" ? 0 : 1);
    assert.equal(updates.filter(u => u.compacted).length, Number(successful));
    if (scenario !== "queued") {
      assert.equal(manager.snapshot("1").state.sessionInstructionsPending, successful ? true : undefined);
      await manager.prompt("1", "after"); await idle();
    }
    assert.equal(prompts()[1], "/compact");
    if (successful) assert.match(prompts()[2], /Telegram Bridge Session Instructions[\s\S]*after$/);
    else assert.equal(prompts()[2], "after");
    await manager.prompt("1", "ordinary"); await idle(); assert.equal(prompts()[3], "ordinary");
  });

test("Claude process cap includes opening and closing; empty resume, exclusive transcript, model effort and plan restart", async t => {
  const h = setup(t, "normal", { maxSessions: 1 });
  const opening = h.client.newSession(h.cwd); await assert.rejects(h.client.newSession(h.cwd), /pool_full/);
  const { sessionId: id } = await opening; assert.ok(!existsSync(h.file(id)));
  const closing = h.client.closeSession(id); await assert.rejects(h.client.newSession(h.cwd), /pool_full/); await closing;
  const resume = h.client.resumeSession(id, h.cwd); await assert.rejects(h.client.resumeSession(id, h.cwd)); await resume;
  assert.equal(arg(h.launches.at(-1)!, "--session-id"), id);
  await h.client.setConfigOption(id, "thought_level", "high");
  const options = await h.client.setConfigOption(id, "model", "custom2");
  assert.deepEqual(options.find(o => o.id === "thought_level")!.options.map(o => o.value), ["custom-effort"]);
  await assert.rejects(h.client.setConfigOption(id, "thought_level", "high"));
  await h.client.setConfigOption(id, "thought_level", "custom-effort");
  await h.client.prompt(id, "first").promise;
  await h.client.setConfigOption(id, "mode", "plan");
  assert.equal(arg(h.launches.at(-1)!, "--resume"), id); assert.equal(arg(h.launches.at(-1)!, "--tools"), "Read,Glob,Grep");
  assert.match(arg(h.launches.at(-1)!, "--disallowedTools"), /mcp__wanda-brain__memory_write/);
  await h.client.setConfigOption(id, "mode", "auto"); assert.equal(arg(h.launches.at(-1)!, "--permission-mode"), "default");
  assert.equal(h.rows().filter(r => r.type === "user").length, 1);
});
test("Claude interrupt drains cancelled result on exit 1, no reuse or sibling reset", async t => {
  const h = setup(t), { sessionId: id } = await h.client.newSession(h.cwd), sibling = await h.client.newSession(h.cwd);
  const turn = h.client.prompt(id, "hold"); await assert.rejects(h.client.setConfigOption(id, "mode", "auto"), /busy/);
  await h.client.cancel(id); assert.equal((await turn.promise).stopReason, "cancelled");
  assert.throws(() => h.client.prompt(id, "again")); await h.client.prompt(sibling.sessionId, "alive").promise;
});
test("Claude abandoned /usage cannot detach a prompt; a failed plan restart invalidates its binding", async t => {
  const h = setup(t), { sessionId: id } = await h.client.newSession(h.cwd);
  const c = new AbortController(), query = h.client.getSessionStats(id, { signal: c.signal });
  c.abort(); await assert.rejects(query);
  await h.client.prompt(id, "alive").promise;
  const disconnected: string[] = [];
  h.client.onDisconnect((_, id) => disconnected.push(id!));
  writeFileSync(h.file(id), "invalid transcript\n");
  await assert.rejects(h.client.setConfigOption(id, "mode", "plan"), /unavailable/);
  assert.deepEqual(disconnected, [id]);
  assert.throws(() => h.client.prompt(id, "stale"));
});
test("Claude rejects unexpected MCP server before any approval", async t => {
  const h = setup(t, "wrong"), { sessionId } = await h.client.newSession(h.cwd);
  await assert.rejects(h.client.prompt(sessionId, "permissions").promise); assert.deepEqual(h.replies(), []);
});
test("Claude routes only interactive default Cron writes through can_use_tool", async t => {
  const h = setup(t), cards: unknown[] = [];
  h.client.configureBrain({ ...h.brain, cronTools: "full", allowedIds: new Set([1]) });
  h.client.onPermissionRequest(req => {
    cards.push(req.toolCall.name);
    void h.client.respondPermission(req.rpcId, { outcome: "selected", optionId: "allow" });
  });
  for (const ephemeral of [true, false]) {
    const { sessionId } = await h.client.newSession(h.cwd, { ephemeral, approvedFull: true });
    assert.equal(mounted(h.launches.at(-1)!)["wanda-brain"].env.WANDA_CRON_TOOLS, ephemeral ? "readonly" : "full");
    await h.client.prompt(sessionId, "cron-gates").promise;
    const write = ephemeral ? "deny" : "allow";
    assert.deepEqual(h.replies().slice(-3).map(r => r.behavior), ["allow", write, write]);
  }
  assert.deepEqual(cards, ["mcp__wanda-brain__cron_upsert", "mcp__wanda-brain__cron_delete"]);
});

for (const mode of modes) test(`Claude permissions ${mode}`, async t => {
  const h = setup(t, "normal", { approvalMode: mode }), { sessionId } = await h.client.newSession(h.cwd);
  const cards: string[] = [];
  h.client.onPermissionRequest(r => {
    assert.ok(r.risk && !("risk" in r.toolCall));
    cards.push(r.toolCall.title!);
    void h.client.respondPermission(r.rpcId, { outcome: "selected", optionId: "allow" });
  });
  await h.client.prompt(sessionId, "permissions").promise;
  const plan = mode === "plan", auto = mode === "auto";
  assert.deepEqual(h.replies().map(r => r.behavior), [!plan, !plan, false, false, true, !plan, true, !plan].map(ok => ok ? "allow" : "deny"));
  assert.equal(cards.length, plan || auto ? 0 : 2);
  assert.doesNotMatch(JSON.stringify(h.replies()), /bypassPermissions|permission_suggestions/);
  if (!plan) assert.deepEqual(h.replies()[0].updatedInput, { command: "pwd" });
  for (const [name, input] of [["Bash", { command: "sh -lc 'rm -rf dir'" }], ["Write", { file_path: "BOT.md", content: "x" }],
    ["Read", { file_path: h.brain.stateFile }], ["Read", { file_path: ".claude/settings.json" }]] as const) {
    const verdict = classify(name, input, mode, h.cwd, h.brain);
    assert.equal(typeof verdict === "string" ? verdict : "card", plan ? "deny" : auto ? "allow" : "card");
  }
  assert.notEqual(classify("Write", { file_path: "shared/skills/x/SKILL.md", content: "x" }, "default", h.cwd, h.brain), "allow");
  assert.notEqual(classify("Bash", { command: "/opt/bin/wanda -b x memory restore backup --yes" }, "default", h.cwd, h.brain), "allow");
  const bash = (args: Record<string, unknown>) => classify("Bash", args, mode, h.cwd, h.brain);
  assert.deepEqual(bash({ command: "pwd", extra: "future" }), bash({ command: "pwd" }));
  for (const [name, input] of [["Bash", { command: "pwd", dangerouslyDisableSandbox: true }], ["Bash", { command: 7 }], ["mcp__wanda_brain__memory_read", {}],
    ["mcp__wanda-brain__memory_write", {}], ["Write", { file_path: "file" }]] as const)
    assert.equal(classify(name, input, mode, h.cwd, h.brain), "deny");
});
const fsTrash = "mcp__wanda-fs__fs_trash", fsRead = "mcp__wanda-fs__fs_read", brainRead = "mcp__wanda-brain__memory_read";
const filesystem = { enforceRoots: true, allowedRoots: ["/work"] };
const restricted = { disableShell: true, disableUntrustedExtensions: true, disableDynamicToolDiscovery: true,
  allowedTools: ["WebSearch"], allowedMcpServers: ["wanda-fs"], filesystem };
const deniedNative = ["Read", "Glob", "Grep", "Edit", "Write", "NotebookEdit", "Bash", "WebFetch", "AskUserQuestion"];
const mounted = (args: string[]) => JSON.parse(readFileSync(arg(args, "--mcp-config"), "utf8")).mcpServers;

test("Claude checks schemas, server and tool lists before auto and never restores a disabled native tool", t => {
  const { cwd, brain } = setup(t);
  const check = (name: string, input: Record<string, unknown>, policy?: CapabilityPolicy, mode: ApprovalMode = "auto") =>
    classify(name, input, mode, cwd, brain, undefined, policy);
  for (const [name, input] of [
    ["Bash", { command: "pwd" }], ["Read", { file_path: "x" }], ["Write", { file_path: "x", content: "" }],
    ["WebFetch", { url: "https://example.org", prompt: "x" }], ["Unknown", {}], [brainRead, {}],
    ["mcp__wanda_fs__fs_read", { path: "x" }], ["mcp__external__fs_read", { path: "x" }],
    [fsRead, { path: "x", command: "pwd" }], [fsRead, { path: "x", offset: -1 }], [fsRead, {}],
    ["mcp__wanda-fs__fs_edit", { path: "x", oldText: "", newText: "y" }],
  ] as const) assert.equal(check(name, input, restricted), "deny", name);
  assert.equal(check("Bash", { command: "pwd" }, { disableShell: true, allowedTools: ["Bash"] }), "deny");
  assert.equal(check("Read", { file_path: "x" }, { filesystem, allowedTools: ["Read"] }), "deny");
  assert.equal(check("WebSearch", { query: "docs" }, restricted), "allow");
  assert.equal(check(fsRead, { path: "x" }), "deny");
  const list = "mcp__wanda-brain__memory_list";
  assert.equal(check(list, {}, undefined, "plan"), "allow");
  assert.equal(check(list, { topic: "x" }), "deny");
  assert.equal(check(list, {}, restricted), "deny");
  for (const [policy, fs, memory] of [
    [{ allowedTools: ["WebSearch"] }, "deny", "deny"],
    [{ allowedTools: [fsRead] }, "allow", "deny"],
    [{ allowedTools: [fsRead], allowedMcpServers: [] }, "deny", "deny"],
    [{ allowedTools: ["WebSearch"], allowedMcpServers: ["wanda-fs", "wanda-brain"] }, "allow", "allow"],
    [{ allowedTools: ["WebSearch", brainRead], allowedMcpServers: ["wanda-fs", "wanda-brain"] }, "deny", "allow"],
    [{ allowedTools: [fsRead, brainRead], allowedMcpServers: ["wanda-fs"] }, "allow", "deny"],
  ] as const) {
    assert.equal(check(fsRead, { path: "x" }, { filesystem, ...policy }), fs);
    assert.equal(check(brainRead, {}, { filesystem, ...policy }), memory);
  }
  for (const mode of modes) {
    for (const [name, args, write] of [
      ["fs_read", {}, false], ["fs_list", { depth: 2 }, false], ["fs_search", { query: "ok" }, false],
      ["fs_write", { content: "" }, true], ["fs_edit", { oldText: "a", newText: "b" }, true],
    ] as const) assert.equal(check("mcp__wanda-fs__" + name, { path: "x", ...args }, restricted, mode),
      mode === "plan" && write ? "deny" : "allow");
  }
});

const trashPolicy = { ...restricted, filesystem: { ...filesystem,
  trash: { dir: "/trash", lockPath: "/private/trash.lock", relativeTo: "/work", includePaths: ["/work"] } } };

test("Claude enforces trash opt-in, one-time approvals and unattended denial through can_use_tool", async t => {
  const input = { path: "notes/a.md", expectedVersion: "a".repeat(64) };
  assert.equal(classify(fsTrash, input, "auto", "/work", undefined, undefined, restricted), "deny");
  for (const path of ["one\ntwo", "token=PRIVATE", "notes/[URL hidden].md", "x".repeat(501)])
    assert.equal(classify(fsTrash, { ...input, path }, "default", "/work", undefined, undefined, trashPolicy), "deny");
  assert.equal(classify(fsTrash, input, "auto", "/work", undefined, undefined, { ...trashPolicy, allowedTools: [fsRead] }), "deny");
  for (const mode of modes) assert.equal(classify(fsTrash, input, mode, "/work", undefined, undefined, trashPolicy, true), "deny");
  for (const [enabled, mode, unattended] of [[false, "auto", false], [true, "default", false], [true, "auto", false],
    [true, "plan", false], [true, "auto", true]] as const) {
    const h = setup(t, "normal", { capabilityPolicy: enabled ? trashPolicy : restricted, approvalMode: mode });
    const { sessionId } = await h.client.newSession(h.cwd, { ephemeral: unattended, approvedFull: unattended });
    assert.equal(arg(h.launches[0]!, "--disallowedTools").split(",").includes(fsTrash), !enabled || mode === "plan");
    let approvals = 0;
    h.client.onPermissionRequest(req => {
      assert.equal(req.toolCall.name, fsTrash);
      assert.deepEqual(req.risk, { category: "destructive_delete", subreason: "delete_tool" });
      assert.deepEqual(req.toolCall.rawInput, { path: input.path });
      assert.deepEqual(req.options.map(o => o.kind), ["allow_once", "reject_once"]);
      void h.client.respondPermission(req.rpcId, { outcome: "selected", optionId: ++approvals === 1 ? "allow" : "deny" });
    });
    await h.client.prompt(sessionId, "trash-gates").promise;
    const granted = enabled && !unattended && mode !== "plan";
    assert.equal(approvals, mode === "default" ? 2 : 0);
    assert.deepEqual(h.replies().map(r => r.behavior), [granted ? "allow" : "deny", granted && mode === "auto" ? "allow" : "deny", "deny", "deny"]);
    if (granted) assert.deepEqual(h.replies()[0].updatedInput, input);
    await h.client.closeSession(sessionId);
  }
});

test("Claude system/init rejects missing enabled trash and extra disabled trash", async t => {
  for (const [scenario, capabilityPolicy] of [["missing-trash", trashPolicy], ["extra-trash", restricted]] as const) {
    const h = setup(t, scenario, { capabilityPolicy });
    const { sessionId } = await h.client.newSession(h.cwd);
    await assert.rejects(h.client.prompt(sessionId, "ok").promise);
  }
});

test("Claude preserves the same restricted surface through compact, resume and both plan restarts", async t => {
  const policy = structuredClone(restricted);
  const h = setup(t, "normal", { capabilityPolicy: policy, approvalMode: "auto" });
  policy.allowedTools.push("WebFetch"); policy.filesystem.allowedRoots.push("/"); policy.disableShell = false;
  const { sessionId: id } = await h.client.newSession(h.cwd);
  h.client.onPermissionRequest(() => assert.fail("hard denials must not prompt"));
  async function verify(plan = false) {
    assert.equal(h.client.hasSandboxedFs(id), true);
    const args = h.launches.at(-1)!;
    assert.ok(args.includes("--strict-mcp-config"));
    assert.equal(arg(args, "--setting-sources"), "");
    assert.equal(arg(args, "--permission-mode"), plan ? "plan" : "default");
    assert.equal(arg(args, "--tools"), plan ? "" : "WebSearch");
    assert.deepEqual(arg(args, "--disallowedTools").split(","), [...deniedNative, ...(plan ? ["mcp__wanda-fs__fs_write", "mcp__wanda-fs__fs_edit"] : []), fsTrash]);
    const servers = mounted(args);
    assert.deepEqual(Object.keys(servers), ["wanda-fs"]);
    const fs = servers["wanda-fs"];
    assert.equal(fs.type, "stdio"); assert.match(fs.args.at(-1), /sandboxed-fs-entry\.[tj]s$/);
    assert.deepEqual(fs.env, { DEFAULT_CWD: h.cwd, STATE_FILE: h.brain.stateFile, WANDA_FS_POLICY: JSON.stringify(filesystem) });
    await h.client.prompt(id, "guardrails").promise;
    assert.deepEqual(h.replies().slice(-14).map(r => r.behavior), Array.from({ length: 14 }, (_, i) =>
      i === 5 || i === 6 && !plan ? "allow" : "deny"));
  }
  await verify();
  await h.client.setConfigOption(id, "mode", "default");
  assert.equal(h.launches.length, 1);
  await verify();
  assert.deepEqual(await h.client.compact(id), { tokensBefore: 90, estimatedTokensAfter: 40 });
  await verify();
  await h.client.closeSession(id);
  await h.client.resumeSession(id, h.cwd, { approvalMode: "auto", requireExisting: true });
  await verify();
  await h.client.setConfigOption(id, "mode", "plan"); await verify(true);
  await h.client.setConfigOption(id, "mode", "auto"); await verify();
  assert.equal(h.launches.length, 4);
  for (const args of h.launches.slice(1)) assert.equal(arg(args, "--resume"), id);
  await h.client.closeSession(id);
  assert.equal(h.client.hasSandboxedFs(id), false);
  for (const args of h.launches) assert.ok(!existsSync(arg(args, "--mcp-config")));
});

test("Claude filters individual tools on both mounted servers and denies writes in plan", async t => {
  const h = setup(t, "normal", { capabilityPolicy: { filesystem, allowedTools: [brainRead, fsRead], disableShell: true } });
  const { sessionId: id } = await h.client.newSession(h.cwd, { ephemeral: true });
  const args = h.launches[0]!;
  assert.equal(arg(args, "--tools"), "");
  assert.deepEqual(Object.keys(mounted(args)), ["wanda-brain", "wanda-fs"]);
  const denied = arg(args, "--disallowedTools").split(",");
  for (const name of ["Bash", "WebSearch", "mcp__wanda-brain__memory_write", "mcp__wanda-fs__fs_write",
    "mcp__wanda-fs__fs_edit", "mcp__wanda-fs__fs_search", "mcp__wanda-fs__fs_list"]) assert.ok(denied.includes(name));
  await h.client.prompt(id, "guardrails").promise;
  assert.deepEqual(h.replies().map(r => r.behavior), Array.from({ length: 14 }, (_, i) => i === 4 || i === 5 ? "allow" : "deny"));
});

test("Claude supports filesystem-only state protection, disabled MCP and a shell-only policy", async t => {
  const stateFile = resolve(temp(t), "state.json");
  const fs = setup(t, "normal", { stateFile, capabilityPolicy: { filesystem } }, false);
  const { sessionId } = await fs.client.newSession(fs.cwd);
  const args = fs.launches[0]!;
  assert.deepEqual(Object.keys(mounted(args)), ["wanda-fs"]);
  assert.equal(mounted(args)["wanda-fs"].env.STATE_FILE, stateFile);
  assert.equal(arg(args, "--tools"), "Bash,WebFetch,WebSearch,AskUserQuestion");
  assert.equal(arg(args, "--disallowedTools"), "Read,Glob,Grep,Edit,Write,NotebookEdit," + fsTrash);
  await fs.client.prompt(sessionId, "ok").promise;
  const none = setup(t, "normal", { capabilityPolicy: { filesystem, allowedMcpServers: [], allowedTools: ["Read"] } });
  const opened = await none.client.newSession(none.cwd);
  assert.equal(none.client.hasSandboxedFs(opened.sessionId), false);
  assert.equal(arg(none.launches[0]!, "--tools"), "");
  assert.ok(!none.launches[0]!.includes("--mcp-config") && none.launches[0]!.includes("--strict-mcp-config"));
  await none.client.prompt(opened.sessionId, "ok").promise;
  const shell = setup(t, "normal", { capabilityPolicy: { disableShell: true } });
  await shell.client.newSession(shell.cwd);
  assert.equal(arg(shell.launches[0]!, "--disallowedTools"), "Bash");
  assert.equal(arg(shell.launches[0]!, "--tools"), "Read,Glob,Grep,Edit,Write,NotebookEdit,WebFetch,WebSearch,AskUserQuestion");
  assert.deepEqual(Object.keys(mounted(shell.launches[0]!)), ["wanda-brain"]);
});

test("Claude refuses a required unavailable filesystem before spawning, and never falls back to native files", async t => {
  const policy = { filesystem: { enforceRoots: false, allowedRoots: [], deniedPaths: ["/private"] } };
  const strict = setup(t, "normal", { capabilityPolicy: policy });
  await assert.rejects(strict.client.newSession(strict.cwd), /claude_filesystem_unavailable/);
  assert.equal(strict.launches.length, 0);
  for (const scenario of ["normal", "phantom-tool"]) {
    const h = setup(t, scenario, { capabilityPolicy: { ...policy, failClosed: false } });
    const { sessionId } = await h.client.newSession(h.cwd);
    assert.equal(h.client.hasSandboxedFs(sessionId), false);
    assert.deepEqual(Object.keys(mounted(h.launches[0]!)), ["wanda-brain"]);
    assert.ok(!arg(h.launches[0]!, "--tools").includes("Read"));
    const result = h.client.prompt(sessionId, "test").promise;
    if (scenario === "normal") await result; else await assert.rejects(result);
  }
});

for (const scenario of ["extra-tool", "extra-server", "duplicate-server", "failed-server", "missing-server", "missing-tool", "compact-drift"])
  test(`Claude disconnects on a mismatched capability handshake: ${scenario}`, async t => {
    const h = setup(t, scenario, { capabilityPolicy: { disableShell: true, filesystem } });
    const { sessionId: id } = await h.client.newSession(h.cwd);
    const disconnected: (string | undefined)[] = [];
    h.client.onDisconnect((_, id) => disconnected.push(id));
    if (scenario === "compact-drift") {
      await h.client.prompt(id, "first").promise;
      await assert.rejects(h.client.compact(id));
    } else await assert.rejects(h.client.prompt(id, "guardrails").promise);
    assert.throws(() => h.client.prompt(id, "again"), /unavailable/);
    await h.client.closeSession(id);
    assert.deepEqual(disconnected, [id]);
    assert.deepEqual(h.replies(), []);
    assert.ok(!existsSync(arg(h.launches[0]!, "--mcp-config")));
  });

test("Claude Grep accepts file-plus-glob without weakening path checks", t => {
  const h = setup(t), src = resolve(h.cwd, "src"); mkdirSync(src);
  writeFileSync(resolve(src, "index.ts"), "foo");
  const grep = (path: string, glob: string, mode: "plan" | "default" = "plan") =>
    classify("Grep", { pattern: "foo", path, glob }, mode, h.cwd, h.brain);
  assert.equal(grep("src/index.ts", "*.ts"), "allow");
  assert.equal(classify("Grep", { pattern: "x", path: h.brain.stateFile, file_path: "src" }, "plan", h.cwd, h.brain), "deny");
  assert.equal(grep("src/index.ts", "*.ts", "default"), "allow");
  assert.equal(grep("src", "*.ts"), "allow");
  for (const glob of ["../*.ts", ".env", ".claude/*"]) assert.equal(grep("src/index.ts", glob), "deny");
  assert.equal(grep("src/.env", "*.ts"), "deny");
});
test("Claude validates known fields without letting future fields shadow targets", t => {
  const { cwd } = setup(t);
  const check = (name: string, input: Record<string, unknown>) => classify(name, input, "default", cwd);
  assert.equal(check("Write", { file_path: "file", content: "ok", future: 123 }), "allow");
  assert.equal(check("Write", { file_path: 123, content: "x" }), "deny");
  assert.equal(check("Edit", { file_path: "file", old_string: "x" }), "deny");
  assert.equal(check("Bash", { command: "pwd", run_in_background: true }), "deny");
  assert.notEqual(check("NotebookEdit", { file_path: "ok", notebook_path: ".env", new_source: "x" }), "allow");
  assert.notEqual(check("Glob", { file_path: "ok", path: ".ssh", pattern: "*" }), "allow");
  assert.equal(check("Read", { file_path: "ok", glob: 123 }), "allow");
  assert.equal(check("WebSearch", { query: "docs" }), "allow");
  assert.equal(check("WebFetch", { url: "https://example.org/" }), "deny");
});
test("Claude withdrawal stales callback; three explicit denials interrupt", async t => {
  const h = setup(t), { sessionId: id } = await h.client.newSession(h.cwd), keys: number[] = [];
  h.client.onPermissionRequest(r => keys.push(Number(r.rpcId)));
  const withdrawn: number[] = [];
  h.client.onRequestCancelled((session, key) => { assert.equal(session, id); withdrawn.push(Number(key)); });
  const turn = h.client.prompt(id, "withdraw"); await until(() => keys.length === 2);
  for (const key of keys) await h.client.respondPermission(key, { outcome: "selected", optionId: "deny" });
  await turn.promise; assert.equal(h.replies().length, 1); assert.deepEqual(withdrawn, [keys[0]]);
  const denied = h.client.prompt(id, "denies");
  for (let i = 2; i < 5; i++) {
    await until(() => keys.length > i);
    await h.client.respondPermission(keys[i]!, { outcome: "selected", optionId: "deny" });
  }
  assert.equal((await denied.promise).stopReason, "cancelled");
});
test("Claude questions are sequential, single-field, exact-key and all-or-nothing", async t => {
  const h = setup(t), { sessionId: id } = await h.client.newSession(h.cwd), questions: ElicitationRequest[] = [];
  h.client.onElicitationRequest(q => questions.push(q));
  const turn = h.client.prompt(id, "ask"); await until(() => questions.length === 1);
  assert.equal(parseQuestionForm(questions[0]!.requestedSchema)?.kind, "single");
  const first = questions[0]!.rpcId;
  await h.client.respondElicitation(first, { action: "accept", content: { q0: "A" } });
  assert.equal(parseQuestionForm(questions[1]!.requestedSchema)?.kind, "multiple"); assert.equal(h.replies().length, 0);
  await h.client.respondElicitation(first, { action: "cancel" });
  await h.client.respondElicitation(questions[1]!.rpcId, { action: "accept", content: { q1: ["A", "B"] } });
  await turn.promise; assert.deepEqual(h.replies()[0].updatedInput.answers, { " Exact? ": "A", "Second?": "A, B" });
  const single = h.client.prompt(id, "single"); await until(() => questions.length === 3);
  await h.client.respondElicitation(questions.at(-1)!.rpcId, { action: "cancel" }); await single.promise;
  await h.client.prompt(id, "duplicate-question").promise;
  const cancelled = h.client.prompt(id, "ask"); await until(() => questions.length === 4);
  await h.client.respondElicitation(questions.at(-1)!.rpcId, { action: "accept", content: { q0: "B" } });
  await h.client.respondElicitation(questions.at(-1)!.rpcId, { action: "decline" }); await cancelled.promise;
  assert.deepEqual(h.replies().map(r => r.behavior), ["allow", "deny", "deny", "deny"]);
  assert.ok(!("updatedInput" in h.replies().at(-1)));
});
test("Claude lists only owned matching cwd; no first message; rejects changed inode, links, corrupt data and foreign id", async t => {
  const h = setup(t), { sessionId: id } = await h.client.newSession(h.cwd);
  await h.client.prompt(id, "private BOT.md").promise; await h.client.closeSession(id);
  const file = h.file(id), foreign = randomUUID(), original = readFileSync(file);
  writeFileSync(h.file(foreign), original.toString().replace(id, foreign));
  const found = await h.client.listSessions(); assert.equal(found.length, 1); assert.doesNotMatch(found[0]!.title!, /private|BOT.md/);
  appendFileSync(file, JSON.stringify({ type: "custom-title", customTitle: "Title\nclean" }) + "\n");
  assert.equal((await h.client.listSessions())[0]!.title, "Title clean");
  await assert.rejects(h.client.resumeSession(foreign, h.cwd)); await assert.rejects(h.client.resumeSession(id, h.root));
  for (const bad of [Buffer.from([0xff, 10]), Buffer.from('{"type":"user"}'), Buffer.from(original.toString().replace(id, foreign)), Buffer.from(original.toString().replace(h.cwd, h.root))]) {
    writeFileSync(file, bad); await assert.rejects(h.client.resumeSession(id, h.cwd));
  }
  writeFileSync(file, original); linkSync(file, file + ".link"); await assert.rejects(h.client.resumeSession(id, h.cwd));
  renameSync(file, file + ".old"); writeFileSync(file, original); await assert.rejects(h.client.resumeSession(id, h.cwd));
  renameSync(file, file + ".new"); symlinkSync(file + ".new", file); await assert.rejects(h.client.resumeSession(id, h.cwd));
  assert.deepEqual(await h.client.listSessions(), []);
});
test("Claude uses one private index across clients; rejects corrupt, linked and mismatched receipts", async t => {
  const h = setup(t), index = h.brain.stateFile + ".claude-sessions.json";
  const { sessionId } = await h.client.newSession(h.cwd);
  await h.client.prompt(sessionId, "do not index this prompt").promise;
  await h.client.closeSession(sessionId);
  const other = new ClaudeCodeClient({ env: { HOME: h.root } });
  other.configureBrain(h.brain); t.after(() => other.dispose());
  assert.deepEqual((await other.listSessions()).map(s => s.sessionId), [sessionId]);
  const data = readFileSync(index, "utf8");
  assert.doesNotMatch(data, /do not index this prompt/);
  assert.equal(statSync(index).mode & 0o777, 0o600);
  for (const invalid of ["{", JSON.stringify({ [randomUUID()]: JSON.parse(data)[sessionId] })]) {
    writeFileSync(index, invalid);
    assert.deepEqual(await other.listSessions(), []);
    await assert.rejects(h.client.resumeSession(sessionId, h.cwd));
  }
  writeFileSync(index, data); renameSync(index, index + ".saved"); symlinkSync(index + ".saved", index);
  assert.deepEqual(await other.listSessions(), []);
  await assert.rejects(h.client.newSession(h.cwd));
  assert.equal(readFileSync(index + ".saved", "utf8"), data);
});
test("Claude lists and resumes large transcripts with UTF-8 split across both sample boundaries", async t => {
  const h = setup(t), { sessionId: id } = await h.client.newSession(h.cwd);
  await h.client.prompt(id, "private first message").promise; await h.client.closeSession(id);
  const file = h.file(id), window = 256 * 1024, prefix = '{"type":"assistant","text":"', suffix = '"}\n';
  const title = JSON.stringify({ type: "custom-title", customTitle: "最新标题" }) + "\n";
  const pad = window - statSync(file).size - prefix.length - 1;
  appendFileSync(file, prefix + "x".repeat(pad) + "界" + suffix);
  const batch = (prefix + "x".repeat(680) + suffix).repeat(1024);
  for (let n = 0; n < 50; n++) appendFileSync(file, batch);
  appendFileSync(file, prefix + "界" + "y".repeat(window - Buffer.byteLength(suffix + title) - 1) + suffix + title);
  assert.ok(statSync(file).size > 32 * 1024 * 1024);
  assert.equal((await h.client.listSessions())[0]?.title, "最新标题");
  await h.client.resumeSession(id, h.cwd); assert.equal(arg(h.launches.at(-1)!, "--resume"), id);
  await h.client.closeSession(id);
  renameSync(file, file + ".original");
  symlinkSync(file + ".original", file);
  assert.deepEqual(await h.client.listSessions(), []); await assert.rejects(h.client.resumeSession(id, h.cwd));
  renameSync(file, file + ".symlink"); renameSync(file + ".original", file);
  appendFileSync(file, JSON.stringify({ type: "user", sessionId: id, cwd: h.root }) + "\n");
  assert.deepEqual(await h.client.listSessions(), []); await assert.rejects(h.client.resumeSession(id, h.cwd));
});
test("Claude local skill index applies private shadowing, allowlist and frontmatter validation", t => {
  const h = setup(t), knowledgeRoot = resolve(h.root, "knowledge");
  for (const [root, name] of [[h.cwd, "local"], [h.cwd, "bad"], [knowledgeRoot, "bad"], [knowledgeRoot, "visible"], [knowledgeRoot, "hidden"]] as const) {
    const dir = resolve(root, ".agents/skills", name); mkdirSync(dir, { recursive: true });
    writeFileSync(resolve(dir, "SKILL.md"), name === "bad" && root === h.cwd ? "bad" : `---\nname: ${name}\ndescription: skill\n---\n`);
  }
  const index = buildCrossCwdSkillIndex({ ...h.brain, allowedRoots: [h.root], knowledgeRoot, knowledgeSkills: ["visible", "bad"] }, h.cwd, true);
  assert.match(index, /local/); assert.match(index, /visible/); assert.doesNotMatch(index, /bad|hidden/);
});

test("Claude /bg inherits auto, /btw and implicit cron use plan; explicit full and auto use auto", async t => {
  const h = setup(t), manager = new SessionManager(h.client, new StateStore(h.brain.stateFile), { ...h.brain, cancelTimeoutMs: 2000, quietNoticeMs: 0 });
  t.after(() => manager.dispose());
  const cards: string[] = []; manager.onEvent(e => { if (e.kind === "approval" || e.kind === "question") cards.push(e.kind); });
  await manager.ensureSession("1"); await manager.setConfig("1", "mode", "auto");
  manager.startBackgroundTask("1", "permissions"); await until(() => !manager.listBackgroundTasks("1").length);
  await manager.runSideQuestion("1", "permissions");
  assert.deepEqual(h.launches.map(args => arg(args, "--permission-mode")), ["default", "default", "plan"]);
  const jobs = ["full", "auto", undefined].map((mode, i) => ({ id: `job${i}`, everyMinutes: 60, prompt: i ? "permissions" : "ask", mode }));
  writeFileSync(resolve(h.cwd, "schedules.json"), JSON.stringify({ version: 1, jobs }));
  const scheduler = new CronScheduler({ ...h.brain, allowedIds: new Set([1]), cronEnabled: true, cronMaxConcurrency: 1 }, manager, async (_, result) => result.status);
  t.after(() => scheduler.stop());
  const view = scheduler.listJobs().jobs, full = view[0]!;
  assert.equal(view[2]?.mode, "plan");
  assert.equal(scheduler.setEnabled(full.id, true, "stale"), false);
  assert.equal(scheduler.triggerJob(full.id), "started"); await until(() => !scheduler.listJobs().jobs[0]?.running);
  for (const job of view) {
    assert.ok(scheduler.setEnabled(job.id, true)); assert.equal(scheduler.triggerJob(job.id), "started");
    await until(() => !scheduler.listJobs().jobs.find(j => j.id === job.id)?.running);
  }
  assert.deepEqual(h.launches.slice(3).map(a => arg(a, "--permission-mode")), ["default", "default", "default", "plan"]);
  assert.ok(h.launches.slice(1).every(a => a.includes("--no-session-persistence")));
  assert.deepEqual(cards, []); assert.equal(h.replies().length, 34);
  jobs[0]!.prompt = "changed after listing";
  writeFileSync(resolve(h.cwd, "schedules.json"), JSON.stringify({ version: 1, jobs }));
  assert.equal(scheduler.triggerJob(full.id, "1", full.revision), "stale");
  assert.equal(scheduler.triggerJob(full.id), "started");
  await until(() => !scheduler.listJobs().jobs[0]?.running);
  assert.equal(h.launches.length, 8);
  assert.equal(arg(h.launches.at(-1)!, "--permission-mode"), "default");
});
test("Claude /usage reads existing session only, contextualizes estimated cost and subscription windows", async t => {
  const h = setup(t), telegram = mockTelegram(t, {}, "phase2", { locale: "en" });
  t.mock.method(telegram.manager, "backendCapabilities", () => CLAUDE_CAPABILITIES);
  t.mock.method(telegram.manager, "supportsProviders", () => false);
  const last = () => String(telegram.calls.findLast(c => c.method === "sendMessage")?.payload.text);
  await telegram.message("/usage"); assert.match(last(), /No active/); assert.equal(h.launches.length, 0);
  const { sessionId } = await h.client.newSession(h.cwd);
  t.mock.method(telegram.manager, "getSessionStats", () => h.client.getSessionStats(sessionId));
  await telegram.message("/usage"); assert.match(last(), /Claude Code/); assert.match(last(), /max/); assert.match(last(), /25%/);
  assert.match(last(), /Weekly: 46.5%/); assert.match(last(), /120 \/ 1000/); assert.match(last(), /Estimated session cost/);
  assert.doesNotMatch(last(), /Messages:|undefined/);
});

test("v2.2 receipt upgrade: discover only verified private owners, resume after idle close and restart", async t => {
  const h = setup(t), dir = h.brain.stateFile + ".claude-sessions";
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  mkdirSync(dirname(h.file("x")), { recursive: true });
  const receipt = (kind: string) => {
    const id = randomUUID(), file = h.file(id);
    writeFileSync(file, JSON.stringify({ type: "user", sessionId: id, cwd: h.cwd }) + "\n");
    const stat = statSync(file);
    const row = { id, cwd: h.cwd, sent: kind !== "unsent", identity: kind === "replaced" ? "0:1" : stat.dev + ":" + stat.ino };
    if (kind !== "foreign") writeFileSync(resolve(dir, kind === "wrong-id" ? randomUUID() : id), JSON.stringify(row), { mode: kind === "public" ? 0o644 : 0o600 });
    return id;
  };
  const id = receipt("valid"), bad = ["foreign", "unsent", "replaced", "public", "wrong-id"].map(receipt);
  assert.deepEqual((await h.client.listSessions()).map(s => s.sessionId), [id]);
  assert.equal(statSync(dir + ".json").mode & 0o777, 0o600);
  for (const other of bad) await assert.rejects(h.client.resumeSession(other, h.cwd));
  await h.client.resumeSession(id, h.cwd); await h.client.closeSession(id);
  await h.client.resumeSession(id, h.cwd, { requireExisting: true });
  assert.equal(arg(h.launches.at(-1)!, "--resume"), id);
  await h.client.dispose();
  renameSync(dir, dir + ".old");
  const restarted = new ClaudeCodeClient({ env: { HOME: h.root }, spawn: ((_bin: string, args: string[], options: Parameters<typeof spawn>[2]) =>
    spawn(process.execPath, [fixture, resolve(h.root, "trace"), "normal", ...args], options)) as typeof spawn });
  t.after(() => restarted.dispose()); restarted.configureBrain(h.brain);
  assert.equal((await restarted.resumeSession(id, h.cwd, { requireExisting: true })).sessionId, id);
});
