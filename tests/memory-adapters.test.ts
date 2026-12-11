import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { resolve, dirname } from "node:path";
import { execFileSync } from "node:child_process";
import { temp } from "./helpers.js";
import { McpSession, type McpOptions, MEMORY_WRITE_TOOL } from "../src/mcp/server.js";
import { memoryRead } from "../src/bridge/memory/store.js";
import { runCli } from "../src/cli.js";
import { buildBrainMcp } from "../src/backend/brain-mcp.js";
import { protectedStatePaths, isProtectedStatePath } from "../src/bridge/file-safety.js";
import { prepareOutboundFile } from "../src/bridge/outbound-files.js";
import { appendHistory, scanHistory } from "../src/bridge/memory/history.js";
import { loadLongTermMemory } from "../src/bridge/memory/memory.js";
import { memoryInstructions } from "../src/bridge/session/instructions.js";
import { memoryConsolidationPrompt } from "../src/i18n.js";

function fixture(t: TestContext) {
  const root = temp(t), cwd = resolve(root, "brain"), stateFile = resolve(root, "state/state.json"); fs.mkdirSync(cwd); fs.mkdirSync(dirname(stateFile));
  const options = { defaultCwd: cwd, allowedRoots: [root], stateFile };
  const env = { DEFAULT_CWD: cwd, ALLOWED_CWD_ROOTS: root, STATE_FILE: stateFile, HISTORY_ARCHIVE_ENABLED: "false" };
  return { root, cwd, stateFile, options, env, path: resolve(cwd, "MEMORY.md") };
}
const wire = (method: string, params: object = {}, id?: number) => JSON.stringify({ jsonrpc: "2.0", method, params, ...(id === undefined ? {} : { id }) });
function session(options: McpOptions) {
  const s = new McpSession(options); let id = 0;
  const rpc = (method: string, params: object = {}) => s.handle(wire(method, params, ++id)) as any;
  rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } }); s.handle(wire("notifications/initialized"));
  return { rpc, call: (name: string, args?: unknown) => JSON.parse(rpc("tools/call", { name, ...(args === undefined ? {} : { arguments: args }) }).result.content[0].text) };
}
test("MCP write annotations and no arbitrary paths; session-local 3-failure latch, success resets, reads do not reset", t => {
  const h = fixture(t), a = session(h.options), b = session(h.options);
  assert.deepEqual(MEMORY_WRITE_TOOL.annotations, { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
  for (let i = 0; i < 2; i++) assert.equal(a.call("memory_write", {}).stopRetry, undefined);
  assert.equal(a.call("memory_read").version, "missing");
  assert.equal(a.call("memory_write", { expectedVersion: "missing", op: "add", text: "first" }).kind, "ok");
  for (let i = 0; i < 2; i++) assert.equal(a.call("memory_write", { path: "/PRIVATE_SENTINEL" }).stopRetry, undefined);
  const third = a.call("memory_write", {}); assert.equal(third.stopRetry, true); assert.match(third.message, /reply directly/);
  const latest = b.call("memory_read").version;
  assert.equal(a.call("memory_write", { expectedVersion: latest, op: "add", text: "blocked" }).error, "circuit_open");
  assert.equal(b.call("memory_write", { expectedVersion: latest, op: "add", text: " second" }).kind, "ok");
  assert.equal(a.call("memory_read").text, "first second"); assert.equal(a.call("memory_read", { path: "/PRIVATE_SENTINEL" }).error, "invalid_input");
  assert.equal(fs.readFileSync(h.path, "utf8"), "first second");
});
for (const mcpEnabled of [false, true]) for (const historyArchiveEnabled of [false, true]) test(`switch matrix mcp=${mcpEnabled} history=${historyArchiveEnabled} through mounted entry`, t => {
  const h = fixture(t), options = { ...h.options, mcpEnabled, historyArchiveEnabled }, s = session(options);
  const names = s.rpc("tools/list").result.tools.map((tool: any) => tool.name);
  assert.deepEqual(names, mcpEnabled ? [...(historyArchiveEnabled ? ["session_search"] : []), "memory_read", "memory_write"] : []);
  const mount = buildBrainMcp({ ...options, allowedCwdRoots: options.allowedRoots }); assert.equal(!!mount, mcpEnabled);
  if (mount) assert.equal(mount.env.find(e => e.name === "HISTORY_ARCHIVE_ENABLED")!.value, String(historyArchiveEnabled));
  const frames = [wire("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } }, 1), wire("notifications/initialized"), wire("tools/list", {}, 2),
    wire("tools/call", { name: "memory_write", arguments: { expectedVersion: "missing", op: "add", text: "fact" } }, 3),
    wire("tools/call", { name: "memory_read" }, 4), wire("tools/call", { name: "session_search" }, 5)];
  const output = execFileSync(process.execPath, ["--import", import.meta.resolve("tsx"), resolve("src/mcp/entry.ts")], {
    env: { ...h.env, WANDA_MCP_ENABLED: String(mcpEnabled), HISTORY_ARCHIVE_ENABLED: String(historyArchiveEnabled) }, cwd: h.root,
    input: frames.join("\n") + "\n", encoding: "utf8", timeout: 10_000,
  }).trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(output[1].result.tools.map((x: any) => x.name), names);
  assert.equal(JSON.parse(output[2].result.content[0].text).kind, mcpEnabled ? "ok" : "error");
  assert.equal(JSON.parse(output[3].result.content[0].text).kind, mcpEnabled ? "ok" : "error");
  assert.equal(JSON.parse(output[4].result.content[0].text).kind === "error", !mcpEnabled || !historyArchiveEnabled);
  assert.equal(fs.existsSync(h.path), mcpEnabled);
});
test("CLI --env-file/--json shares read/write contract, batch, conflict and closed errors without mutating env", async t => {
  const h = fixture(t), file = resolve(h.root, "test.env"), original = { WANDA_MCP_ENABLED: "false" };
  fs.writeFileSync(file, Object.entries(h.env).map(([k, v]) => `${k}=${v}`).join("\n"));
  const run = async (args: string[]) => { const out: string[] = [], err: string[] = []; const code = await runCli(["memory", ...args], {
    home: h.root, appRoot: h.root, cwd: h.root, env: original, isTTY: false, stdout: s => out.push(s), stderr: s => err.push(s),
  }); return { code, out: out.join("\n"), err: err.join("\n") }; };
  let r = await run(["read", "--json", "--env-file", file]); assert.equal(r.code, 0); assert.equal(JSON.parse(r.out).version, "missing");
  r = await run(["write", JSON.stringify({ expectedVersion: "missing", op: "batch", operations: [{ op: "add", text: "fact\r\n" }, { op: "patch", oldText: "fact", text: "updated" }] }), "--json", "--env-file", file]);
  assert.equal(r.code, 0); assert.equal(JSON.parse(r.out).version, (memoryRead(h.options) as any).version); assert.equal(fs.readFileSync(h.path, "utf8"), "updated\r\n");
  r = await run(["write", '{"op":"add","text":"x","expectedVersion":"missing"}', "--json", "--env-file", file]); assert.equal(r.code, 1); assert.equal(JSON.parse(r.out).error, "conflict");
  r = await run(["read", "--env-file", file]); assert.match(r.out, /version: [a-f0-9]{64}/); assert.match(r.out, /updated/);
  r = await run(["write", "PRIVATE_SENTINEL", "--env-file", file]); assert.equal(r.code, 1); assert.doesNotMatch(r.err, /PRIVATE_SENTINEL/);
  r = await run(["read", "--env-file", file + "-missing"]); assert.equal(r.code, 1); assert.doesNotMatch(r.err, /test.env/);
  assert.deepEqual(original, { WANDA_MCP_ENABLED: "false" }); assert.equal(fs.existsSync(resolve(h.root, ".wanda")), false);
});
test("all state aliases, suffixes and reserved subtrees are blocked for memory, history and outbound files", t => {
  const h = fixture(t), stateDir = dirname(h.stateFile), alias = resolve(h.root, "alias"); fs.symlinkSync(stateDir, alias);
  const states = protectedStatePaths(resolve(alias, "state.json"));
  for (const name of ["state.json", "cron-state.json", "memory.lock", "review-state.json", "review-proposals.json", "cache"]) {
    for (const base of [alias, stateDir]) assert.ok(states.includes(resolve(base, name)));
    for (const suffix of ["", ".tmp-123", ".lock", "-wal", "-shm", "-journal"]) {
      const path = resolve(stateDir, name + suffix); fs.writeFileSync(path, "private");
      assert.equal(isProtectedStatePath(path, states), true); assert.throws(() => prepareOutboundFile(path, { ...h.options, baseCwd: h.cwd }));
      fs.unlinkSync(path);
    }
  }
  const protectedBrain = resolve(stateDir, "memory.lock.tmp"), month = resolve(protectedBrain, "history/2026-06.jsonl");
  fs.mkdirSync(dirname(month), { recursive: true }); fs.writeFileSync(resolve(protectedBrain, "MEMORY.md"), "private"); fs.writeFileSync(month, "private\n");
  const blocked = { ...h.options, defaultCwd: protectedBrain };
  assert.equal(loadLongTermMemory(blocked).kind, "skipped"); assert.equal(memoryRead(blocked).kind, "error"); assert.equal(scanHistory(blocked).unavailable, true);
  appendHistory(blocked, { role: "user", chatKey: "test", kind: "message", origin: "interactive", text: "must not append" });
  assert.equal(fs.readFileSync(month, "utf8"), "private\n");
  // Canonical alias of the lock file must not become a readable/appended archive.
  const safeMonth = resolve(h.cwd, "history/2026-06.jsonl"); fs.mkdirSync(dirname(safeMonth)); fs.writeFileSync(safeMonth, "private\n");
  fs.symlinkSync(safeMonth, resolve(stateDir, "memory.lock")); assert.equal(scanHistory(h.options).rows.filter(Boolean).length, 0);
  appendHistory({ ...h.options, now: new Date(2026, 5, 1) }, { role: "user", chatKey: "test", kind: "message", origin: "interactive", text: "must not append" });
  assert.equal(fs.readFileSync(safeMonth, "utf8"), "private\n");
});
test("maintenance prompts prefer versioned tools, preserve frozen/data boundaries and stop retry semantics", () => {
  for (const text of [memoryInstructions("/brain"), memoryConsolidationPrompt("zh", "/brain/MEMORY.md"), memoryConsolidationPrompt("en", "/brain/MEMORY.md")])
    for (const phrase of ["memory_read", "memory_write", "expectedVersion", "wanda memory", "stopRetry"]) assert.ok(text.includes(phrase), phrase);
  assert.match(memoryInstructions("/brain"), /snapshot frozen/);
});
