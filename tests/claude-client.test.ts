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
import { redact, redactSecrets, redactStreamingSecrets } from "../src/logger.js";
import { ClaudeDecoder } from "../src/backend/claude/transport.js";
import { classify, modes } from "../src/backend/claude/approvals.js";
import { checkClaudeVersion, parseSupportedClaudeVersion } from "../src/backend/claude/version.js";
import { CLAUDE_CAPABILITIES, type ElicitationRequest, type SessionUpdate } from "../src/backend/types.js";
import { SessionManager } from "../src/bridge/session/manager.js";
import { parseQuestionForm } from "../src/bridge/session/questions.js";
import { CronScheduler, jobDigest } from "../src/bridge/cron/scheduler.js";
import { StateStore } from "../src/bridge/state-store.js";
import { buildCrossCwdSkillIndex } from "../src/bridge/skills/skills.js";
import { loadConfig, loadBrainConfig } from "../src/config.js";
import { temp, until } from "./helpers.js";
import { mockTelegram } from "./telegram-helpers.js";

const fixture = fileURLToPath(new URL("./fixture-claude.mjs", import.meta.url));
function setup(t: TestContext, scenario = "normal", options: ConstructorParameters<typeof ClaudeCodeClient>[0] = {}) {
  const root = temp(t), trace = resolve(root, "trace"), cwd = resolve(root, "work"), stateFile = resolve(root, "state/state.json");
  mkdirSync(cwd);
  const launches: string[][] = [], brain = { defaultCwd: cwd, allowedCwdRoots: [root], stateFile };
  const client = new ClaudeCodeClient({ ...options, env: { HOME: root, TELEGRAM_BOT_TOKEN: "private", GEMINI_API_KEY: "private",
    CLAUDECODE: "1", CLAUDE_CODE_PERMISSION_MODE: "auto", NODE_OPTIONS: "bad" },
    spawn: ((binary: string, args: string[], opts: Parameters<typeof spawn>[2]) => {
      assert.equal(binary, "claude"); assert.deepEqual(opts!.env, { HOME: root }); assert.ok(opts!.detached);
      launches.push(args); return spawn(process.execPath, [fixture, trace, scenario, ...args], opts!);
    }) as typeof spawn });
  t.after(() => client.dispose()); client.configureBrain(brain);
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
  for (const f of ["[]", "{", '{"type":"result"}', '{"type":"control_response","response":{}}', '{"type":"keep_alive","request":{}}'])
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
  await assert.rejects(h.client.prompt(id, "error").promise, { kind: "rate_limited" });
  await h.client.closeSession(id); assert.ok(!existsSync(file));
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
for (const policy of ["strict", "relaxed"] as const) for (const mode of modes) test(`Claude permissions ${policy}/${mode}`, async t => {
  const h = setup(t, "normal", { permissionPolicy: policy, approvalMode: mode }), { sessionId } = await h.client.newSession(h.cwd);
  const cards: string[] = [];
  h.client.onPermissionRequest(r => { cards.push(r.toolCall.title!); void h.client.respondPermission(r.rpcId, { outcome: "selected", optionId: "allow" }); });
  await h.client.prompt(sessionId, "permissions").promise;
  const plan = mode === "plan", auto = mode === "auto";
  assert.deepEqual(h.replies().map(r => r.behavior), [!plan, !plan, false, false, true, !plan, true, !plan].map(ok => ok ? "allow" : "deny"));
  assert.equal(cards.length, plan || auto ? 0 : policy === "relaxed" ? 2 : mode === "accept-edits" ? 3 : 4);
  assert.doesNotMatch(JSON.stringify(h.replies()), /bypassPermissions|permission_suggestions/);
  if (!plan) assert.deepEqual(h.replies()[0].updatedInput, { command: "pwd" });
  for (const [name, input] of [["Bash", { command: "sh -lc 'rm -rf dir'" }], ["Write", { file_path: "BOT.md", content: "x" }],
    ["Read", { file_path: h.brain.stateFile }], ["Read", { file_path: ".claude/settings.json" }]] as const) {
    const verdict = classify(name, input, mode, policy, h.cwd, h.brain);
    assert.equal(typeof verdict === "string" ? verdict : "card", plan ? "deny" : auto ? "allow" : "card");
  }
  for (const [name, input] of [["Bash", { command: "pwd", extra: "unsafe" }], ["mcp__wanda_brain__memory_read", {}],
    ["mcp__wanda-brain__memory_write", {}], ["Write", { file_path: "file" }]] as const)
    assert.equal(classify(name, input, mode, policy, h.cwd, h.brain), "deny");
});
test("Claude Grep accepts file-plus-glob without weakening path checks", t => {
  const h = setup(t), src = resolve(h.cwd, "src"); mkdirSync(src);
  writeFileSync(resolve(src, "index.ts"), "foo");
  const grep = (path: string, glob: string, mode: "plan" | "default" = "plan") =>
    classify("Grep", { pattern: "foo", path, glob }, mode, "strict", h.cwd, h.brain);
  assert.equal(grep("src/index.ts", "*.ts"), "allow");
  assert.equal(grep("src/index.ts", "*.ts", "default"), "allow");
  assert.equal(grep("src", "*.ts"), "allow");
  for (const glob of ["../*.ts", ".env", ".claude/*"]) assert.equal(grep("src/index.ts", glob), "deny");
  assert.equal(grep("src/.env", "*.ts"), "deny");
});
test("Claude strict web cards show a safe destination and redacted search query, never the prompt", async t => {
  const h = setup(t, "normal", { permissionPolicy: "strict" });
  const manager = new SessionManager(h.client, new StateStore(h.brain.stateFile), { ...h.brain, cancelTimeoutMs: 2000, quietNoticeMs: 0 });
  t.after(() => manager.dispose());
  const cards: { text: string; raw: unknown; token: string }[] = [];
  manager.onEvent(e => {
    if (e.kind === "approval") cards.push({ text: e.approval.text, raw: e.approval.request.toolCall.rawInput, token: e.approval.token });
  });
  await manager.prompt("1", "web"); await until(() => cards.length === 2);
  assert.deepEqual(cards[0]!.raw, { query: redact("docs token=private-query") });
  assert.deepEqual(cards[1]!.raw, { url: redact("https://example.org/private-path?token=private-url") });
  assert.match(cards[0]!.text, /query: docs/); assert.match(cards[1]!.text, /example\.org/);
  assert.doesNotMatch(JSON.stringify(cards), /private-/);
  for (const card of cards) await manager.approve("1", card.token, 1);
  await until(() => !manager.snapshot("1").turn);
});
test("Claude withdrawal stales callback; three explicit denials interrupt", async t => {
  const h = setup(t), { sessionId: id } = await h.client.newSession(h.cwd), keys: number[] = [];
  h.client.onPermissionRequest(r => keys.push(Number(r.rpcId)));
  const withdrawn: number[] = [];
  h.client.onRequestCancelled((session, key) => { assert.equal(session, id); withdrawn.push(Number(key)); });
  const turn = h.client.prompt(id, "withdraw"); await until(() => keys.length === 2);
  for (const key of keys) await h.client.respondPermission(key, { outcome: "selected", optionId: "deny" });
  await turn.promise; assert.equal(h.replies().length, 1); assert.deepEqual(withdrawn, [keys[0]]);
  const denied = h.client.prompt(id, "denies"); await until(() => keys.length === 5);
  for (const key of keys.slice(2)) await h.client.respondPermission(key, { outcome: "selected", optionId: "deny" });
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

test("Claude /bg inherits auto, /btw and unapproved or stale cron force plan; only current approved full uses auto", async t => {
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
  assert.equal(scheduler.approveJob(full.id, jobDigest({ ...full, approvalScope: undefined })).kind, "digest_mismatch");
  assert.equal(scheduler.triggerJob(full.id), "started"); await until(() => !scheduler.listJobs().jobs[0]?.running);
  for (const job of view) {
    assert.equal(scheduler.approveJob(job.id, jobDigest(job)).kind, "ok"); assert.equal(scheduler.triggerJob(job.id), "started");
    await until(() => !scheduler.listJobs().jobs.find(j => j.id === job.id)?.running);
  }
  assert.deepEqual(h.launches.slice(3).map(a => arg(a, "--permission-mode")), ["plan", "default", "plan", "plan"]);
  assert.ok(h.launches.slice(1).every(a => a.includes("--no-session-persistence")));
  assert.deepEqual(cards, []); assert.equal(h.replies().length, 34);
  jobs[0]!.prompt = "changed after approval";
  writeFileSync(resolve(h.cwd, "schedules.json"), JSON.stringify({ version: 1, jobs }));
  assert.equal(scheduler.triggerJob(full.id), "started");
  await until(() => !scheduler.listJobs().jobs[0]?.running);
  assert.equal(h.launches.length, 8);
  assert.equal(arg(h.launches.at(-1)!, "--permission-mode"), "plan");
});
test("Claude /usage reads existing session only, contextualizes estimated cost and subscription windows", async t => {
  const h = setup(t), telegram = mockTelegram(t, {}, "phase2", { locale: "en" });
  t.mock.method(telegram.manager, "backendCapabilities", () => CLAUDE_CAPABILITIES);
  const last = () => String(telegram.calls.findLast(c => c.method === "sendMessage")?.payload.text);
  await telegram.message("/usage"); assert.match(last(), /No active/); assert.equal(h.launches.length, 0);
  const { sessionId } = await h.client.newSession(h.cwd);
  t.mock.method(telegram.manager, "getSessionStats", () => h.client.getSessionStats(sessionId));
  await telegram.message("/usage"); assert.match(last(), /Claude Code/); assert.match(last(), /max/); assert.match(last(), /25%/);
  assert.match(last(), /Weekly: 46.5%/); assert.match(last(), /120 \/ 1000/); assert.match(last(), /Estimated session cost/);
  assert.doesNotMatch(last(), /Messages:|undefined/);
});
