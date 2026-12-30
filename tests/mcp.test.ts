import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { accessSync, constants, mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { Readable, Writable } from "node:stream";
import { McpSession, runMcp, MAX_MCP_FRAME_BYTES, MCP_VERSIONS } from "../src/mcp/server.js";
import { BRAIN_ENV_KEYS, brainEnvironment } from "../src/mcp/entry.js";
import { brainWriteCall, parseBrainWriteReceipt } from "../src/backend/brain-receipt.js";
import { TurnTracker } from "../src/bridge/session/turn-tracker.js";
import { buildBrainMcp } from "../src/backend/brain-mcp.js";
import { KNOWLEDGE_RG_PATHS } from "../src/bridge/knowledge/search.js";

type Frame = Record<string, any>;
const wire = (frame: Frame) => JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n";
const initialize = (protocolVersion: string = MCP_VERSIONS[0]) => ({ id: 1, method: "initialize", params: { protocolVersion, capabilities: {}, clientInfo: { name: "offline", version: "1" } } });
const initialized = { method: "notifications/initialized" };
function setup(t: TestContext) {
  const root = realpathSync(mkdtempSync(resolve(tmpdir(), "wanda-mcp-"))), cwd = resolve(root, "brain");
  mkdirSync(resolve(cwd, "history"), { recursive: true }); t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(resolve(cwd, "history/2026-06.jsonl"), JSON.stringify({ ts: "2026-06-01T00:00:00Z", v: 2, id: "test-event", origin: "interactive", sessionId: "synthetic", chatKey: "paseo", role: "user", kind: "message", text: "needle password=DO_NOT_RETAIN" }) + "\n");
  const options = { defaultCwd: cwd, allowedRoots: [root], stateFile: resolve(root, "state.json") };
  const env = { DEFAULT_CWD: cwd, ALLOWED_CWD_ROOTS: root, STATE_FILE: options.stateFile };
  const session = new McpSession(options), call = (frame: Frame) => session.handle(wire(frame)) as Frame | undefined;
  return { root, cwd, env, options, call };
}
test("MCP version negotiation, lifecycle, ping, four compact tools and structured errors", t => {
  const h = setup(t);
  assert.equal(h.call({ id: "early", method: "tools/list" })!.error.code, -32000);
  assert.deepEqual(h.call({ id: 0, method: "ping" })!.result, {});
  assert.equal(h.call(initialize("2099-future"))!.result.protocolVersion, MCP_VERSIONS[0]);
  assert.equal(h.call({ id: 2, method: "tools/list" })!.error.code, -32000);
  assert.equal(h.call(initialized), undefined);
  const tools = h.call({ id: 3, method: "tools/list" })!.result.tools;
  assert.equal(tools.length, 4); assert.deepEqual(tools.map((t: Frame) => t.name), ["session_search", "memory_read", "memory_list", "memory_write"]); assert.equal(tools[0].name, "session_search"); assert.equal(tools[0].annotations.readOnlyHint, true);
  assert.equal(tools[0].inputSchema.additionalProperties, false); assert.equal(tools[0].inputSchema.properties.path, undefined);
  assert.deepEqual(tools[0].inputSchema.properties.view, { type: "string", enum: ["sessions", "messages"] });
  assert.match(tools[3].description, /topic_growing_large.*knowledge base if configured/);
  assert.ok(Buffer.byteLength(JSON.stringify({ tools })) < 3500);
  assert.equal(h.call(initialize())!.error.code, -32600);
  assert.equal(h.call({ id: 4, method: "resources/list" })!.error.code, -32601);
  assert.equal(h.call({ id: 5, method: "tools/call", params: { name: "memory" } })!.error.code, -32602);
  assert.equal(h.call({ method: "notifications/cancelled", params: { requestId: 3 } }), undefined);
});
for (const version of MCP_VERSIONS) test("MCP supported version " + version, t => {
  assert.equal(setup(t).call(initialize(version))!.result.protocolVersion, version);
});
test("MCP rejects batches, invalid IDs/params and malformed JSON without leaking payload", () => {
  const s = new McpSession();
  for (const raw of ["[]", "null", '{"secret":', wire({ id: null, method: "ping" }), wire({ id: [], method: "ping" }), wire({ id: 1, method: "ping", params: [] }), wire({ id: 1, method: "ping", result: {} }), wire({ id: Number.MAX_SAFE_INTEGER + 1, method: "ping" })]) {
    const r = s.handle(raw) as Frame; assert.ok(r.error); assert.doesNotMatch(JSON.stringify(r), /secret/);
  }
  assert.equal((s.handle(wire({ id: 1, method: "initialize", params: {} })) as Frame).error.code, -32602);
});
test("MCP topic guidance reaches the model without changing tracked budget state or leaking into receipts", t => {
  const h = setup(t); h.call(initialize()); h.call(initialized);
  const tracker = new TurnTracker(() => {}, () => {}, { backendKind: "pi" }), turn = tracker.register("s", 1);
  const name = "mcp__wanda_brain__memory_write", topic = "private-topic", text = "😀".repeat(1024);
  const write = (id: number, args: object) => {
    const toolCallId = String(id);
    tracker.update({ sessionUpdate: "tool_call", toolCallId, name, rawInput: args, status: "in_progress" });
    const result = h.call({ id, method: "tools/call", params: { name: "memory_write", arguments: args } })!.result;
    const body = result.content[0].text;
    const receipt = parseBrainWriteReceipt(brainWriteCall(name, args)!, body, result.isError ?? false);
    tracker.update({ sessionUpdate: "tool_call_update", toolCallId, status: "completed", brainWriteReceipt: receipt });
    return JSON.parse(body);
  };
  const exact = write(2, { op: "add", text, topic, expectedVersion: "missing" });
  assert.equal(exact.bytes, 4096); assert.ok(!("hint" in exact));
  const larger = write(3, { op: "add", topic, text: "x", expectedVersion: exact.version });
  assert.equal(larger.bytes, 4097); assert.equal(larger.hint, "topic_growing_large");
  const main = write(4, { op: "add", text: text + "x", expectedVersion: "missing" });
  assert.equal(main.bytes, 4097); assert.ok(!("hint" in main));
  tracker.settle(1);
  assert.deepEqual(turn.brainWriteReceipts, ["topic", "topic", "core"].map((targetKind, i) =>
    ({ seq: i + 1, tool: "memory_write", targetKind, outcome: "ok", budgetState: "normal" })));
});

test("MCP calls share redacted queries, reject paths/write parameters; unavailable config does not kill protocol", t => {
  const h = setup(t); h.call(initialize()); h.call(initialized);
  const response = h.call({ id: "find", method: "tools/call", params: { name: "session_search", arguments: { query: "needle" } } })!;
  assert.equal(response.id, "find"); assert.equal(JSON.parse(response.result.content[0].text).messages[0].anchor, "test-event");
  assert.doesNotMatch(JSON.stringify(response), /DO_NOT_RETAIN/);
  assert.equal(h.call({ id: 2, method: "tools/call", params: { name: "session_search", arguments: { path: "/private" } } })!.result.isError, true);
  assert.equal(h.call({ id: 3, method: "tools/call", params: { name: "session_search", arguments: null } })!.result.isError, true);
  const s = new McpSession(); s.handle(wire(initialize())); s.handle(wire(initialized));
  assert.equal((s.handle(wire({ id: 2, method: "tools/call", params: { name: "session_search" } })) as Frame).result.isError, true);
  assert.deepEqual((s.handle(wire({ id: 3, method: "ping" })) as Frame).result, {});
});
test("session_search exposes bounded messages without changing the default sessions view", t => {
  const h = setup(t); h.call(initialize()); h.call(initialized);
  const call = (args: Frame) => h.call({ id: 2, method: "tools/call", params: { name: "session_search", arguments: args } })!.result;
  const bounds = { after: "2026-06-01", before: "2026-06-02" };
  assert.equal(JSON.parse(call(bounds).content[0].text).mode, "sessions");
  const input = { ...bounds, view: "messages", context: true, sessionId: "synthetic", month: "2026-06" };
  const result = JSON.parse(call(input).content[0].text);
  assert.equal(result.mode, "search"); assert.equal(result.messages[0].anchor, "test-event");
  assert.doesNotMatch(result.messages[0].text, /DO_NOT_RETAIN/);
  assert.deepEqual(JSON.parse(call({ ...input, before: bounds.after }).content[0].text).messages, []);
  assert.equal(call({ ...input, query: "needle" }).isError, true);
});

test("NDJSON handles split UTF-8/CRLF, multiple frames, invalid JSON recovery, EOF; serial backpressure", async t => {
  const h = setup(t), input = Buffer.from([wire(initialize()), wire(initialized), "not-json\n", ...Array.from({ length: 30 }, (_, id) => wire({ id: "中文-" + id, method: "ping" }))].join("").replaceAll("\n", "\r\n").trimEnd());
  let active = 0, peak = 0; const output: string[] = [];
  const sink = new Writable({ highWaterMark: 1, write(chunk, _encoding, done) {
    peak = Math.max(peak, ++active); output.push(chunk.toString()); setTimeout(() => { active--; done(); }, 1);
  } });
  await runMcp(Readable.from(Array.from(input, byte => Buffer.from([byte]))), sink, h.options);
  const frames = output.join("").trim().split("\n").map(s => JSON.parse(s));
  assert.equal(frames.length, 32); assert.equal(frames[1]!.error.code, -32700); assert.equal(frames.at(-1)!.id, "中文-29"); assert.equal(peak, 1);
});
test("oversized serialized IDs are rejected before memory_write; large replies preserve IDs and the stream", async t => {
  const h = setup(t), id = "中".repeat(1300), output: string[] = [];
  const write = (id: string, text: string) => ({ id, method: "tools/call",
    params: { name: "memory_write", arguments: { op: "add", expectedVersion: "missing", text } } });
  // Simulate a large result after a real side effect, not an oversized request.
  const handle = McpSession.prototype.handle;
  t.mock.method(McpSession.prototype, "handle", function(this: McpSession, raw: string) {
    const reply = handle.call(this, raw);
    if (reply?.id === id) return { ...reply, result: "大".repeat(400_000) };
    return reply;
  });
  const requests = [initialize(), initialized, write("中".repeat(2000), "rejected"), write("\0".repeat(800), "rejected"),
    write(id, "applied"), { id: 4, method: "ping" }, { id: 5, method: "tools/call", params: { name: "memory_read" } }];
  await runMcp(Readable.from(requests.map(wire)), new Writable({ write(chunk, _enc, done) {
    output.push(chunk.toString()); done();
  } }), h.options);
  assert.ok(output.every(line => Buffer.byteLength(line) <= MAX_MCP_FRAME_BYTES));
  const replies = output.map(line => JSON.parse(line));
  for (const index of [1, 2]) {
    assert.equal(replies[index].id, null); assert.equal(replies[index].error.code, -32600);
  }
  assert.equal(replies[3].id, id); assert.equal(replies[3].error.code, -32001);
  assert.equal(replies[3].error.data.retryable, false);
  assert.deepEqual(replies[4], { jsonrpc: "2.0", id: 4, result: {} });
  assert.equal(JSON.parse(replies[5].result.content[0].text).text.trim(), "applied");
});

test("MCP enforces frame limits even across chunks and rejects failed output without background queues", async () => {
  const sink = new Writable({ write(_c, _e, done) { done(); } });
  await assert.rejects(runMcp(Readable.from([Buffer.alloc(MAX_MCP_FRAME_BYTES, 32), Buffer.from("x")]), sink), /frame_too_large/);
  const broken = new Writable({ write(_c, _e, done) { done(new Error("closed")); } });
  await assert.rejects(runMcp(Readable.from([wire({ id: 1, method: "ping" })]), broken), /closed/);
});
test("mounted brain forwards RG_BINARY only when configured", t => {
  const h = setup(t), rgBinary = resolve(h.root, "bin/rg");
  const server = buildBrainMcp({ defaultCwd: h.cwd, allowedCwdRoots: [h.root], stateFile: h.options.stateFile, rgBinary })!;
  const env = Object.fromEntries(server.env.map(e => [e.name, e.value]));
  assert.equal(brainEnvironment(env).RG_BINARY, rgBinary);
});
for (const configured of [false, true]) test(`mounted entry cleans env, no PATH knowledge search, protocol-only EOF (knowledge=${configured})`, t => {
  const h = setup(t), knowledgeRoot = configured ? resolve(h.root, "knowledge") : undefined;
  if (knowledgeRoot) { mkdirSync(knowledgeRoot); writeFileSync(resolve(knowledgeRoot, "needle.md"), "# Offline note\nbody password=DO_NOT_RETAIN"); }
  const server = buildBrainMcp({ defaultCwd: h.cwd, allowedCwdRoots: [h.root], stateFile: h.options.stateFile, knowledgeRoot })!;
  const expectedKeys = BRAIN_ENV_KEYS.filter(k => k !== "RG_BINARY" && k !== "KNOWLEDGE_INBOX" && (configured || k !== "KNOWLEDGE_ROOT")).sort();
  assert.equal(server.command, realpathSync(process.execPath)); assert.ok(server.args.at(-1)!.startsWith("/"));
  assert.deepEqual(server.env.map(e => e.name).sort(), expectedKeys);
  const env = { ...process.env, KNOWLEDGE_ROOT: undefined, KNOWLEDGE_INBOX: undefined, RG_BINARY: undefined, ...Object.fromEntries(server.env.map(e => [e.name, e.value])), HOME: h.root,
    TELEGRAM_BOT_TOKEN: "DO_NOT_RETAIN", UNRELATED_SECRET: "DO_NOT_RETAIN", WANDA_ENV_FILE: resolve(h.root, "missing.env") };
  const frames = [initialize(), initialized, { id: 2, method: "tools/call", params: { name: "session_search", arguments: { query: "needle" } } },
    { id: 3, method: "tools/list" }, { id: 4, method: "tools/call", params: { name: "knowledge_search", arguments: { query: "needle body" } } }];
  const output = execFileSync(server.command, server.args, { env, cwd: h.root, input: frames.map(wire).join(""), encoding: "utf8", timeout: 10_000 });
  const replies = output.trim().split("\n").map(s => JSON.parse(s)); assert.equal(replies.length, 4);
  const tools = replies[2]!.result.tools;
  assert.equal(tools.length, configured ? 9 : 4); assert.ok(Buffer.byteLength(JSON.stringify({ tools })) < (configured ? 6500 : 3500));
  const knowledge = JSON.parse(replies[3]!.result.content[0].text);
  if (configured) {
    assert.equal(knowledge.kind, "ok"); assert.equal(knowledge.results[0].path, "needle.md");
    assert.equal(knowledge.engine, KNOWLEDGE_RG_PATHS.some(path => { try { accessSync(path, constants.X_OK); return true; } catch { return false; } }) ? "rg" : "node");
  } else assert.equal(knowledge.error, "unavailable");
  assert.equal(JSON.parse(replies[1]!.result.content[0].text).messages.length, 1); assert.doesNotMatch(output, /DO_NOT_RETAIN/);
  assert.equal(existsSync(resolve(h.root, ".wanda")), false); assert.equal(existsSync(h.options.stateFile), false);
  // An exit hook reports names only after entry cleanup. Probe code never prints environment values.
  const probe = "process.on('exit',()=>process.stdout.write(JSON.stringify({keys:Object.keys(process.env).sort()})+'\\n'))";
  const withProbe = execFileSync(server.command, ["--import", "data:text/javascript," + encodeURIComponent(probe), ...server.args], { env, cwd: h.root, input: "", encoding: "utf8", timeout: 10_000 });
  assert.deepEqual(JSON.parse(withProbe).keys, expectedKeys);
  assert.equal(JSON.parse(withProbe).keys.includes("PATH"), false);
});
test("wanda mcp CLI never loads dotenv/default home; missing config still initializes and exits cleanly", t => {
  const h = setup(t); writeFileSync(resolve(h.root, ".env"), Object.entries(h.env).map(([k, v]) => `${k}=${v}`).join("\n") + "\nTELEGRAM_BOT_TOKEN=DO_NOT_RETAIN\n");
  const output = execFileSync(process.execPath, ["--import", import.meta.resolve("tsx"), resolve("src/cli.ts"), "mcp"], {
    cwd: h.root, env: { HOME: h.root, WANDA_ENV_FILE: resolve(h.root, ".env") }, timeout: 10_000, encoding: "utf8",
    input: [initialize(), initialized, { id: 2, method: "tools/call", params: { name: "session_search" } }].map(wire).join(""),
  });
  const replies = output.trim().split("\n").map(s => JSON.parse(s)); assert.equal(replies.length, 2); assert.equal(replies[1]!.result.isError, true);
  assert.equal(existsSync(resolve(h.root, ".wanda")), false); assert.doesNotMatch(output, /DO_NOT_RETAIN/);
});
