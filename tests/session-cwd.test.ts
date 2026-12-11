import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { normalizeSessionCwd, normalizeSessionCwds } from "../src/backend/agy/session-cwd.js";
import { RpcAcpClient } from "../src/backend/agy/client.js";
import type { SessionInfo } from "../src/backend/types.js";
import { temp } from "./helpers.js";
import { busySetup } from "./busy-helpers.js";

for (const name of ["space name", "中文项目", "café 🚀", "a+b #?%&", "中文/嵌套 项目"]) test(`cwd decoding: ${name}`, t => {
  const root = temp(t), actual = resolve(root, name), encoded = resolve(root, name.split("/").map(encodeURIComponent).join("/"));
  mkdirSync(actual, { recursive: true });
  assert.equal(normalizeSessionCwd(encoded), actual);
  assert.equal(normalizeSessionCwd(encoded.replace(/%[0-9A-F]{2}/g, s => s.toLowerCase())), actual);
  assert.equal(normalizeSessionCwd(actual), actual);
  assert.equal(normalizeSessionCwd(pathToFileURL(actual).href), actual);
  assert.equal(normalizeSessionCwd(pathToFileURL(actual).href.replace(/^file:/, "FILE:")), actual);
});
test("existing percent entries and dangling symlinks win; decoded paths must be directories", t => {
  const root = temp(t);
  for (const name of ["literal%20dir", "literal%20file", "literal%20link"]) {
    mkdirSync(resolve(root, decodeURIComponent(name)));
    if (name.endsWith("dir")) mkdirSync(resolve(root, name));
    else if (name.endsWith("file")) writeFileSync(resolve(root, name), "fixture");
    else symlinkSync(resolve(root, "missing"), resolve(root, name));
    assert.equal(normalizeSessionCwd(resolve(root, name)), resolve(root, name));
  }
  writeFileSync(resolve(root, "decoded file"), "fixture");
  assert.equal(normalizeSessionCwd(resolve(root, "decoded%20file")), resolve(root, "decoded%20file"));
  assert.equal(normalizeSessionCwd(resolve(root, "absent%20dir")), resolve(root, "absent%20dir"));
  mkdirSync(resolve(root, "target")); symlinkSync(resolve(root, "target"), resolve(root, "decoded link"));
  assert.equal(normalizeSessionCwd(resolve(root, "decoded%20link")), resolve(root, "decoded link"));
});
test("file URLs decode missing paths without probing; decoding happens exactly once", t => {
  const root = temp(t), literal = resolve(root, "one%20pass");
  mkdirSync(literal); mkdirSync(resolve(root, "one pass"));
  assert.equal(normalizeSessionCwd(resolve(root, "one%2520pass")), literal);
  assert.equal(normalizeSessionCwd(pathToFileURL(literal).href), literal);
  const missing = resolve(root, "missing directory");
  assert.equal(normalizeSessionCwd(pathToFileURL(missing).href), missing);
  assert.equal(normalizeSessionCwd(pathToFileURL(missing).href.replace("file:///", "file://localhost/")), missing);
  for (const url of ["file:/", "file:///", "file://localhost/"]) assert.equal(normalizeSessionCwd(url), "/");
});
test("unsafe, ambiguous, relative and malformed cwd values stay unchanged without IO", () => {
  const candidates = ["", "relative%20dir", "../space%20name", "~/space%20name", "https://example.test/a%20b", "/plain/中文", "/tmp/%", "/tmp/%ZZ", "/tmp/%E4%B8", "/tmp/%FF",
    "file:relative", "file://", "file://localhost", "FILE://LOCALHOST", "file://remote.test/tmp/name", "file:///tmp/%ZZ", "file:///tmp/a?query", "file:///tmp/a#fragment", "file:///tmp/a\\b", "file:///tmp/a\nb", "file:///tmp/space name"];
  for (const name of ["a%2Fb", "a%2fb", "a%5Cb", "a%5cb", "a%00b", "a\0b", "%2e", "%2E%2e", ".%2e", "%2e."])
    candidates.push(`/tmp/${name}/child`, `file:///tmp/${name}/child`);
  let calls = 0;
  const probe = () => { calls++; throw new Error("unexpected probe"); };
  for (const cwd of candidates) assert.equal(normalizeSessionCwd(cwd, { lstat: probe, stat: probe }), cwd);
  assert.equal(calls, 0);
});
test("only lstat ENOENT permits a stat of the decoded candidate; all errors are contained", () => {
  const cwd = "/fixture/a%20b";
  for (const code of ["EACCES", "EPERM", "EIO", "ENOTDIR", undefined]) {
    const calls: string[] = [];
    const result = normalizeSessionCwd(cwd, {
      lstat: path => { calls.push(path); throw Object.assign(new Error(), { code }); },
      stat: path => { calls.push(path); return { isDirectory: () => true }; },
    });
    assert.equal(result, cwd); assert.deepEqual(calls, [cwd]);
  }
  for (const error of [new Error(), null, undefined]) assert.equal(normalizeSessionCwd(cwd, {
    lstat: () => { throw error; }, stat: () => assert.fail("must not probe"),
  }), cwd);
  const calls: string[] = [];
  assert.equal(normalizeSessionCwd(cwd, {
    lstat: path => { calls.push(`lstat:${path}`); throw Object.assign(new Error(), { code: "ENOENT" }); },
    stat: path => { calls.push(`stat:${path}`); return { isDirectory: () => true }; },
  }), "/fixture/a b");
  assert.deepEqual(calls, ["lstat:/fixture/a%20b", "stat:/fixture/a b"]);
  assert.equal(normalizeSessionCwd(cwd, { lstat: () => { throw { code: "ENOENT" }; }, stat: () => { throw { code: "EACCES" }; } }), cwd);
});
test("session list caches within each call only, keeps nullish cwd and never mutates input", t => {
  const root = temp(t), cwd = resolve(root, "new%20directory");
  const sessions: readonly SessionInfo[] = Object.freeze([Object.freeze({ sessionId: "1", cwd, title: "literal %20" }), Object.freeze({ sessionId: "2", cwd }),
    Object.freeze({ sessionId: "3", cwd: null }), Object.freeze({ sessionId: "4" }), Object.freeze({ sessionId: "5", cwd: "" })]);
  let calls = 0;
  const result = normalizeSessionCwds(sessions, path => { calls++; return path.replace("%20", " "); });
  assert.equal(calls, 1); assert.equal(result[0]!.title, "literal %20"); assert.equal(sessions[0]!.cwd, cwd);
  assert.deepEqual(result.slice(2), sessions.slice(2));
  assert.equal(normalizeSessionCwds(sessions)[0]!.cwd, cwd);
  mkdirSync(resolve(root, "new directory"));
  assert.equal(normalizeSessionCwds(sessions)[0]!.cwd, resolve(root, "new directory"));
  mkdirSync(cwd); assert.equal(normalizeSessionCwds(sessions)[0]!.cwd, cwd);
});
test("normalized ACP summaries support manager local filtering and resume", async t => {
  const h = busySetup(t), cwd = resolve(h.root, "中文 space"); mkdirSync(cwd);
  await h.manager.setCwd("1", cwd);
  const rpc = new RpcAcpClient(() => { throw new Error("no transport expected"); });
  rpc["call"] = async () => ({ sessions: [
    { sessionId: "local", cwd: pathToFileURL(cwd).href },
    { sessionId: "encoded", cwd: resolve(h.root, encodeURIComponent("中文 space")) },
    { sessionId: "other", cwd: h.cwd },
  ] });
  h.client.listSessions = rpc.listSessions.bind(rpc);
  const sessions = await h.manager.listSessions("1");
  assert.deepEqual(sessions.map(s => s.sessionId), ["local", "encoded"]);
  await h.manager.resumeSession("1", sessions[0]!);
  assert.equal(h.manager.snapshot("1").state.activeSessionCwd, cwd);
  assert.equal(h.manager.snapshot("1").state.activeSessionId, "local");
});
test("RpcAcpClient.listSessions normalizes its parsed response and preserves optional fields", async t => {
  const root = temp(t), cwd = resolve(root, "中文 space"); mkdirSync(cwd);
  const client = new RpcAcpClient(() => { throw new Error("no transport expected"); });
  const sessions = [{ sessionId: "1", cwd: pathToFileURL(cwd).href, title: "中文" },
    { sessionId: "2", cwd: resolve(root, encodeURIComponent("中文 space")) }, { sessionId: "3", cwd: null }, { sessionId: "4" }];
  client["call"] = async () => ({ sessions });
  const result = await client.listSessions(root);
  assert.deepEqual(result.map(s => s.cwd), [cwd, cwd, null, undefined]);
  assert.equal(result[0]!.title, "中文"); assert.match(sessions[0]!.cwd!, /^file:/);
});
