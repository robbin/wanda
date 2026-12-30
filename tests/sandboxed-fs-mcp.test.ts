import test from "node:test";
import assert from "node:assert/strict";
import fs, { existsSync, readFileSync, readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { hash } from "../src/core/canonical-hash.js";
import { SandboxedFsMcpSession } from "../src/mcp/sandboxed-fs-server.js";
import { sandboxedFsEnvironment } from "../src/mcp/sandboxed-fs-entry.js";
import { buildSandboxedFsMcp } from "../src/backend/sandboxed-fs-mcp.js";
import { MCP_VERSIONS } from "../src/mcp/protocol.js";
import { workspaceFixture, writeNote } from "./fixture-helpers.js";

const frame = (method: string, params = {}, id?: number) => JSON.stringify({ jsonrpc: "2.0", id, method, params });
const init = frame("initialize", { protocolVersion: MCP_VERSIONS[0], clientInfo: { name: "test", version: "1" }, capabilities: {} }, 1);
const ready = frame("notifications/initialized");
const call = (name: string, args: unknown) => frame("tools/call", { name, arguments: args }, 2);

test("wanda-fs negotiates MCP and exposes five strict tools with enforced state and path rules", t => {
  const { cwd } = workspaceFixture(t);
  const s = new SandboxedFsMcpSession({ allowedRoots: [cwd], stateFile: resolve(cwd, "state.json"),
    deniedPaths: [resolve(cwd, "private")], readOnlyPaths: [resolve(cwd, "docs")] });
  const request = (wire: string) => JSON.parse(JSON.stringify(s.handle(wire)));
  assert.equal(request(frame("tools/list", {}, 1)).error.code, -32000);
  assert.equal(request(init).result.serverInfo.name, "wanda-fs"); assert.equal(s.handle(ready), undefined);
  const tools = request(frame("tools/list", {}, 2)).result.tools;
  assert.deepEqual(tools.map((tool: { name: string }) => tool.name), ["fs_read", "fs_write", "fs_edit", "fs_list", "fs_search"]);
  for (const tool of tools) {
    assert.equal(tool.annotations.readOnlyHint, !["fs_write", "fs_edit"].includes(tool.name));
    assert.equal(tool.inputSchema.additionalProperties, false); assert.ok(tool.inputSchema.required.includes("path"));
  }
  const invoke = (name: string, args: unknown) => JSON.parse(request(call(name, args)).result.content[0].text);
  const path = "notes/a";
  assert.equal(invoke("fs_write", { path, content: "before" }).written, true);
  assert.equal(invoke("fs_edit", { path, oldText: "before", newText: "after" }).replacements, 1);
  assert.deepEqual(invoke("fs_read", { path }), { content: "after", version: hash("after") });
  const bypass = request(call("fs_trash", { path, expectedVersion: hash("after") })).result;
  assert.equal(bypass.isError, true);
  assert.deepEqual(JSON.parse(bypass.content[0].text), { error: "denied_path" });
  assert.deepEqual(invoke("fs_trash", {}), { error: "denied_path" });
  assert.deepEqual(invoke("fs_list", { path: "notes" }).entries, [{ path: "a", type: "file" }]);
  assert.equal(invoke("fs_search", { path: ".", query: "after" }).matches[0].path, path);
  for (const target of [".env", "state.json", "private/file", "../escape", "docs/blocked"]) {
    const result = request(call("fs_write", { path: target, content: "private-payload" })).result;
    assert.equal(result.isError, true); assert.ok(!JSON.stringify(result).includes("private-payload"));
    assert.ok(!JSON.stringify(result).includes(cwd));
  }
  assert.equal(invoke("fs_read", { path, rejectBinary: false }).error, "invalid_input");
  assert.equal(request(call("fs_write", { path, content: 42 })).result.isError, true);
  assert.equal(request(call("memory_write", {})).error.code, -32602);
});

test("wanda-fs masks full-file credentials before pagination and literal search without shifting lines", t => {
  const { cwd } = workspaceFixture(t), path = "text";
  const lines = ["before", "-----BEGIN RSA PRIVATE KEY-----", "hidden-middle", "-----END RSA PRIVATE KEY-----", "after"];
  writeNote(cwd, path, lines.join("\n"));
  const session = new SandboxedFsMcpSession({ allowedRoots: [cwd] });
  session.handle(init); session.handle(ready);
  const invoke = (name: string, args: unknown) => JSON.parse(JSON.parse(JSON.stringify(session.handle(call(name, args)))).result.content[0].text);
  const hidden = "[credential hidden]";
  assert.equal(invoke("fs_read", { path }).content, ["before", hidden, hidden, hidden, "after"].join("\n"));
  assert.deepEqual(invoke("fs_read", { path, offset: 2, limit: 1 }), { content: hidden, version: hash(lines.join("\n")) });
  assert.deepEqual(invoke("fs_edit", { path, oldText: "hidden-middle absent", newText: "x" }),
    { error: "edit_conflict", reason: "not_found", candidates: [2, 3, 4].map(n => "L" + n + ": " + hidden) });
  assert.deepEqual(invoke("fs_edit", { path, oldText: "PRIVATE KEY", newText: "x" }),
    { error: "edit_conflict", reason: "multiple_matches", candidates: ["L2: " + hidden, "L4: " + hidden] });
  assert.deepEqual(invoke("fs_search", { path: ".", query: "middle" }).matches, []);
  assert.deepEqual(invoke("fs_search", { path: ".", query: "after" }).matches, [{ path, line: 5, text: "after" }]);
  assert.equal(invoke("fs_read", { path, redactSecrets: false }).error, "invalid_input");
});

test("opt-in trash validates the complete version, rejects extra arguments and forwards recovery receipts", t => {
  const { cwd, root } = workspaceFixture(t), path = "note.md", target = writeNote(cwd, path, "one\ntwo");
  const trash = { dir: resolve(root, "trash"), lockPath: resolve(root, "trash.lock"), relativeTo: cwd, includePaths: [cwd] };
  const s = new SandboxedFsMcpSession({ allowedRoots: [cwd], trash });
  s.handle(init); s.handle(ready);
  const request = (wire: string) => JSON.parse(JSON.stringify(s.handle(wire))).result;
  const tools = request(frame("tools/list", {}, 2)).tools;
  assert.equal(tools.length, 6);
  const tool = tools.at(-1);
  assert.equal(tool.name, "fs_trash");
  assert.equal(tool.annotations.readOnlyHint, false);
  assert.deepEqual(tool.inputSchema.required, ["path", "expectedVersion"]);
  assert.equal(tool.inputSchema.additionalProperties, false);
  const invoke = (args: object, error = false) => {
    const result = request(call("fs_trash", args));
    assert.equal(!!result.isError, error);
    return JSON.parse(result.content[0].text);
  };
  const read = JSON.parse(request(call("fs_read", { path, limit: 1 })).content[0].text);
  assert.deepEqual(read, { content: "one", version: hash("one\ntwo") });
  const valid = { path, expectedVersion: read.version };
  for (const args of [{ path }, { ...valid, extra: true }, { ...valid, expectedVersion: "missing" },
    { ...valid, expectedVersion: "A".repeat(64) }, { ...valid, expectedVersion: "0".repeat(63) }])
    assert.deepEqual(invoke(args, true), { error: "invalid_input" });
  assert.deepEqual(invoke({ path, expectedVersion: hash("one") }, true), { error: "edit_conflict" });
  assert.equal(readFileSync(target, "utf8"), "one\ntwo");
  const success = invoke(valid);
  assert.deepEqual(success, { trashed: true, trashId: success.trashId, expiresAt: success.expiresAt, uncertain: false });
  assert.ok(Number.isFinite(Date.parse(success.expiresAt)) && !existsSync(target));
  assert.equal(readFileSync(resolve(trash.dir, success.trashId, "content.bin"), "utf8"), "one\ntwo");
  writeNote(cwd, path, "one\ntwo");
  const { unlinkSync } = fs;
  t.mock.method(fs, "unlinkSync", (file: string) => {
    unlinkSync(file);
    if (file === target) throw new Error("uncertain");
  });
  const uncertain = invoke(valid);
  assert.deepEqual(uncertain, { trashed: true, trashId: uncertain.trashId, expiresAt: uncertain.expiresAt, uncertain: true, stopRetry: true });
  assert.notEqual(success.trashId, uncertain.trashId);
  assert.equal(readFileSync(resolve(trash.dir, uncertain.trashId, "content.bin"), "utf8"), "one\ntwo");
});

test("wanda-fs reports concurrent edits without returning the new file contents", t => {
  const { cwd } = workspaceFixture(t), path = writeNote(cwd, "shared", "before");
  const s = new SandboxedFsMcpSession({ allowedRoots: [cwd] });
  s.handle(init); s.handle(ready);
  const { fsyncSync } = fs;
  t.mock.method(fs, "fsyncSync", (fd: number) => {
    fsyncSync(fd);
    if (fs.fstatSync(fd).size === 5) fs.writeFileSync(path, "manual change");
  });
  const result = JSON.parse(JSON.stringify(s.handle(call("fs_edit", { path, oldText: "before", newText: "after" })))).result;
  assert.equal(result.isError, true);
  assert.deepEqual(JSON.parse(result.content[0].text), { error: "edit_conflict", reason: "concurrent_change" });
  assert.equal(readFileSync(path, "utf8"), "manual change");
});

test("wanda-fs protects the configured state file through aliases on disk", t => {
  const { cwd } = workspaceFixture(t);
  const stateFile = writeNote(cwd, "AGENTS.md", "private");
  const session = new SandboxedFsMcpSession({ allowedRoots: [cwd], stateFile });
  session.handle(init); session.handle(ready);
  const path = process.platform === "darwin" ? "agents.md" : "AGENTS.md";
  for (const [name, args] of [["fs_read", { path }], ["fs_write", { path, content: "no" }],
    ["fs_edit", { path, oldText: "private", newText: "no" }]] as const) {
    const reply = JSON.parse(JSON.stringify(session.handle(call(name, args)))).result;
    assert.equal(reply.isError, true);
    assert.deepEqual(JSON.parse(reply.content[0].text), { error: "denied_path" });
  }
});

test("isolated stdio entry has a minimal environment, rejects malformed policy and sends protocol-only output", t => {
  const { cwd, stateFile } = workspaceFixture(t);
  const dir = resolve(cwd, ".history"); writeNote(cwd, "relative", "before");
  const server = buildSandboxedFsMcp({ enforceRoots: true, allowedRoots: [cwd],
    preWriteSnapshot: { dir, relativeTo: cwd, lockPath: resolve(cwd, "history.lock"), includePaths: [cwd] } }, { stateFile, defaultCwd: cwd })!;
  assert.equal(server.name, "wanda-fs");
  const env = Object.fromEntries(server.env.map(e => [e.name, e.value]));
  assert.deepEqual(sandboxedFsEnvironment({ ...env, OTHER: "ignored", PATH: "/untrusted", WANDA_PI_BRAIN_MCP: "ignored" }), env);
  const input = [init, ready, call("fs_write", { path: "relative", content: "ok" }), call("fs_read", { path: "relative" })].join("\n");
  const run = (policy: string) => spawnSync(server.command, server.args, { env: { ...env, WANDA_FS_POLICY: policy }, input, encoding: "utf8", timeout: 10000 });
  const good = run(env.WANDA_FS_POLICY!);
  assert.equal(good.status, 0, good.stderr); assert.equal(good.stderr, "");
  const replies = good.stdout.trim().split("\n").map(line => JSON.parse(line));
  assert.equal(replies.length, 3); assert.equal(JSON.parse(replies[2].result.content[0].text).content, "ok");
  assert.equal(readFileSync(resolve(dir, readdirSync(dir)[0]!, "content.bin"), "utf8"), "before");
  const bad = run("not-a-policy"); assert.equal(bad.status, 1); assert.equal(bad.stdout, ""); assert.equal(bad.stderr, "wanda_fs_failed\n");
});
