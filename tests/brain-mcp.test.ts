import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { AcpProxy, MAX_FRAME_BYTES } from "../src/backend/agy/proxy.js";
import { attachBrainMcp, buildBrainMcp } from "../src/backend/brain-mcp.js";
import { loadBrainConfig, loadConfig } from "../src/config.js";
import { setup as managerSetup } from "./helpers.js";

function setup(t: TestContext, extra: NodeJS.ProcessEnv = {}) {
  const root = realpathSync(mkdtempSync(resolve(tmpdir(), "wanda-mount-"))), cwd = resolve(root, "brain");
  mkdirSync(cwd); t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { DEFAULT_CWD: cwd, ALLOWED_CWD_ROOTS: root, STATE_FILE: resolve(root, "state.json"), AUTO_SEED_SKILL_MANAGER: "false", ...extra };
  const config = loadBrainConfig(env, root), proxy = new AcpProxy(config);
  const wire = (value: unknown) => JSON.stringify(value) + "\n";
  return { root, cwd, config, proxy, env, wire };
}
for (const method of ["session/new", "session/load", "session/resume"]) test("proxy mounts " + method + " preserving ID, extensions and other MCPs, independent of memory injection", t => {
  const h = setup(t), other = { name: "other", type: "http", url: "https://example.invalid/mcp", headers: [], _meta: { keep: true } };
  writeFileSync(resolve(h.cwd, "MEMORY.md"), "FROZEN_MEMORY");
  const request = { jsonrpc: "2.0", id: "custom-id", method, params: { cwd: h.cwd, ...(method !== "session/new" ? { sessionId: "restored" } : {}), mcpServers: [other], _meta: { vendor: 1 } }, extension: "keep" };
  const next = JSON.parse(h.proxy.upstream(h.wire(request)));
  assert.equal(next.id, "custom-id"); assert.equal(next.extension, "keep"); assert.deepEqual(next.params._meta, request.params._meta);
  assert.deepEqual(next.params.mcpServers[0], other); assert.equal(next.params.mcpServers[1].name, "wanda-brain");
  const sid = method === "session/new" ? "fresh" : "restored";
  h.proxy.downstream(h.wire({ jsonrpc: "2.0", id: "custom-id", result: method === "session/new" ? { sessionId: sid } : {} }));
  const prompt = JSON.parse(h.proxy.upstream(h.wire({ jsonrpc: "2.0", id: 2, method: "session/prompt", params: { sessionId: sid, prompt: "hello" } })));
  assert.equal(prompt.params.prompt.includes("FROZEN_MEMORY"), method === "session/new");
});
test("identical scope deduplicates; different config preserves all originals and logs only a closed event", t => {
  const h = setup(t), server = buildBrainMcp(h.config)!, params = { cwd: h.cwd, mcpServers: [server, { ...server, env: [...server.env].reverse(), extension: true }] };
  const merged = attachBrainMcp(params, server); assert.deepEqual(merged.mcpServers, [server]);
  assert.equal(attachBrainMcp({ ...params, mcpServers: [server] }, server).mcpServers instanceof Array, true);
  const logs: string[] = []; t.mock.method(console, "log", (value: string) => logs.push(value));
  const bad = { ...params, mcpServers: [{ ...server, env: [{ name: "STATE_FILE", value: "/secret/DO_NOT_RETAIN" }] }] };
  assert.equal(attachBrainMcp(bad, server), bad); assert.equal(logs.length, 1); assert.equal(JSON.parse(logs[0]!).event, "mcp_mount_conflict");
  assert.doesNotMatch(logs.join(""), /DO_NOT_RETAIN|secret/);
});
test("malformed requests remain byte-identical; other methods never mount and oversize augmentation degrades", t => {
  const h = setup(t);
  for (const params of [{ cwd: h.cwd }, { cwd: h.cwd, mcpServers: null }, { cwd: h.cwd, mcpServers: [{}] }, { cwd: h.cwd, mcpServers: [{ name: "x", command: "node", args: [], env: {} }] }, { cwd: 1, mcpServers: [] }, { cwd: "relative", mcpServers: [] }]) {
    const frame = h.wire({ jsonrpc: "2.0", id: 1, method: "session/new", params }); assert.equal(h.proxy.upstream(frame), frame);
  }
  for (const value of ["not-json\n", h.wire({ jsonrpc: "1.0", id: 1, method: "session/new", params: { cwd: h.cwd, mcpServers: [] } }), h.wire({ id: 1, method: "session/new", params: { cwd: h.cwd, mcpServers: [] } }), h.wire({ jsonrpc: "2.0", method: "session/new", params: { cwd: h.cwd, mcpServers: [] } }), h.wire({ jsonrpc: "2.0", id: 1, method: "custom/method", params: { cwd: h.cwd, mcpServers: [] } })]) assert.equal(h.proxy.upstream(value), value);
  const unsafeId = h.wire({ jsonrpc: "2.0", id: "RAW_ID", method: "session/new", params: { cwd: h.cwd, mcpServers: [] } }).replace('"RAW_ID"', "9007199254740993");
  assert.equal(h.proxy.upstream(unsafeId), unsafeId);
  t.mock.method(console, "log", () => {});
  const head = h.wire({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: h.cwd, mcpServers: [], large: "" } });
  const frame = head.replace('"large":""', '"large":"' + "x".repeat(MAX_FRAME_BYTES - Buffer.byteLength(head) - 8) + '"');
  assert.equal(h.proxy.upstream(frame), frame);
});
for (const flag of ["WANDA_MCP_ENABLED", "HISTORY_ARCHIVE_ENABLED"]) test(flag + " has orthogonal mounting semantics without disabling chat", t => {
  const h = setup(t, { [flag]: "false" }), frame = h.wire({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: h.cwd, mcpServers: [] } });
  if (flag === "WANDA_MCP_ENABLED") { assert.equal(h.proxy.upstream(frame), frame); assert.equal(buildBrainMcp(h.config), undefined); }
  else { const server = buildBrainMcp(h.config)!; assert.ok(server); assert.equal(server.env.find(e => e.name === flag)!.value, "false");
    assert.equal(JSON.parse(h.proxy.upstream(frame)).params.mcpServers[0].name, "wanda-brain"); }
});
test("both config paths default MCP on, reject invalid switch, accept explicit off without Telegram dependency in brain", t => {
  const h = setup(t); assert.equal(h.config.mcpEnabled, true);
  assert.throws(() => loadBrainConfig({ ...h.env, WANDA_MCP_ENABLED: "yes" }, h.root));
  const full = { ...h.env, TELEGRAM_BOT_TOKEN: "synthetic", TELEGRAM_ALLOWED_USER_IDS: "1" };
  assert.equal(loadConfig(full).mcpEnabled, true); assert.equal(loadConfig({ ...full, WANDA_MCP_ENABLED: "false" }).mcpEnabled, false);
});
for (const knowledgeWorkspace of [false, true]) test(`Telegram mounts identical minimal new/load/resume descriptors (knowledge=${knowledgeWorkspace})`, async t => {
  const h = managerSetup(t, { knowledgeWorkspace });
  await h.manager.newSession("1");
  const first = h.sent.find(f => "method" in f && f.method === "session/new")! as any;
  assert.equal(first.params.mcpServers.length, 1); assert.equal(first.params.mcpServers[0].name, "wanda-brain");
  const knowledge = first.params.mcpServers[0].env.filter((e: { name: string }) => e.name === "KNOWLEDGE_ROOT");
  assert.deepEqual(knowledge, knowledgeWorkspace ? [{ name: "KNOWLEDGE_ROOT", value: h.config.knowledgeRoot }] : []);
  await h.client.loadSession("historic", h.cwd); await h.client.resumeSession("historic", h.cwd);
  const restores = h.sent.filter(f => "method" in f && ["session/load", "session/resume"].includes(f.method ?? "")) as any[];
  assert.equal(restores.length, 2); for (const frame of restores) assert.deepEqual(frame.params.mcpServers, first.params.mcpServers);
  assert.equal(h.sent.filter(f => "method" in f && f.method === "session/new").length, 1);
});
