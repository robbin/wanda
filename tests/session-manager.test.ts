import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { setup, until, temp } from "./helpers.js";
import { StateStore } from "../src/bridge/state-store.js";
import { loadConfig, validateCwd } from "../src/config.js";
import { parseSupportedVersion } from "../src/index.js";
import { Watch } from "../src/bridge/session/watch.js";
import type { PendingApproval } from "../src/bridge/session/manager.js";
import { UiErrorCode } from "../src/i18n.js";
const params = (frame: { params?: unknown }) => frame.params as Record<string, unknown>;
const prefs = { preferredModel: "carbon", preferredEffort: "low", preferredMode: "plan" };
const approval = (h: ReturnType<typeof setup>): PendingApproval | undefined =>
  h.events.findLast(e => e.kind === "approval")?.approval;
test("idle /new closes, creates, replays model -> latest effort -> mode and persists securely", async t => {
  const h = setup(t);
  h.store.set("1", { defaultCwd: h.cwd, ...prefs, updatedAt: new Date().toISOString() });
  await h.manager.ensureSession("1");
  const old = h.manager.snapshot("1").state.activeSessionId;
  const before = h.sent.length;
  await h.manager.newSession("1");
  assert.notEqual(h.manager.snapshot("1").state.activeSessionId, old);
  const frames = h.sent.slice(before);
  assert.deepEqual(frames.map(f => f.method), ["session/close", "session/new", "session/set_config_option", "session/set_config_option", "session/set_config_option"]);
  assert.deepEqual(frames.filter(f => f.method === "session/set_config_option").map(f => [params(f).configId, params(f).value]),
    [["model", "carbon"], ["thought_level", "low"], ["mode", "plan"]]);
  const persisted = new StateStore(h.stateFile).get("1")!;
  assert.equal(persisted.preferredModel, "carbon"); assert.equal(persisted.activeSessionCwd, h.cwd);
  assert.equal(statSync(h.stateFile).mode & 0o777, 0o600);
  assert.equal(statSync(resolve(h.stateFile, "..")).mode & 0o777, 0o700);
});
test("/new rejects active task; force cancels before close and new", async t => {
  const h = setup(t); await h.manager.prompt("1", "hold");
  await until(() => h.manager.snapshot("1").turn?.currentSegmentText);
  await assert.rejects(h.manager.newSession("1"), { name: "UiError", code: UiErrorCode.TaskRunning });
  const before = h.sent.length;
  await h.manager.newSession("1", undefined, true);
  assert.deepEqual(h.sent.slice(before).map(f => f.method), ["session/cancel", "session/close", "session/new"]);
  assert.equal(h.manager.snapshot("1").turn, undefined);
  assert.equal(h.manager.snapshot("1").state.activeSessionId, "session-2");
});
test("/resume replays defaults; Orchestrator omits effort without an error", async t => {
  const h = setup(t);
  h.store.set("1", { defaultCwd: h.cwd, ...prefs, updatedAt: new Date().toISOString() });
  await h.manager.resumeSession("1", { sessionId: "old-session", cwd: h.cwd });
  assert.deepEqual(h.manager.snapshot("1").options.map(o => o.currentValue), ["carbon", "low", "plan"]);
  await h.manager.setConfig("1", "model", "orchestrator");
  const before = h.sent.length;
  await h.manager.resumeSession("1", { sessionId: "old-session", cwd: h.cwd });
  assert.equal(h.manager.snapshot("1").options.some(o => o.id === "thought_level"), false);
  assert.deepEqual(h.sent.slice(before).filter(f => f.method === "session/set_config_option").map(f => params(f).configId), ["model", "mode"]);
  assert.equal(h.store.get("1")!.preferredEffort, "low");
});
test("replay validates effort against NEW model options (carbon cannot accept xhigh)", async t => {
  const h = setup(t);
  h.store.set("1", { defaultCwd: h.cwd, ...prefs, preferredEffort: "xhigh", updatedAt: new Date().toISOString() });
  await h.manager.ensureSession("1");
  assert.equal(h.manager.snapshot("1").options.find(o => o.id === "thought_level")?.currentValue, "high");
  assert.equal(h.sent.some(f => f.method === "session/set_config_option" && params(f).configId === "thought_level"), false);
});
test("permission maps correct optionId; duplicate click and wrong chat are rejected atomically", async t => {
  const h = setup(t); await h.manager.prompt("1", "permission");
  await until(() => approval(h)); const a = approval(h)!;
  assert.match(a.token, /^[a-f0-9]{8}$/); assert.ok(Buffer.byteLength("p:" + a.token + ":1") <= 16);
  assert.ok(!a.text.includes("secret"));
  assert.equal(await h.manager.approve("2", a.token, 0), false);
  assert.equal(await h.manager.approve("1", a.token, 99), false);
  const results = await Promise.all([h.manager.approve("1", a.token, 1), h.manager.approve("1", a.token, 0)]);
  assert.deepEqual(results, [true, false]);
  const replies = h.sent.filter(f => f.id === a.request.rpcId && f.result);
  assert.equal(replies.length, 1);
  assert.deepEqual(replies[0]!.result, { outcome: { outcome: "selected", optionId: "deny-once" } });
  await until(() => !h.manager.snapshot("1").turn);
});
test("native agy PascalCase approval parameters are shown, redacted and limited to 500 characters", async t => {
  const h = setup(t, { mode: "native-permission", permissionPolicy: "strict" });
  await h.manager.prompt("1", "permission");
  await until(() => approval(h));
  const text = approval(h)!.text;
  for (const field of ["CommandLine: echo native", "Path: /workspace/native.txt", "Cmd: pwd",
    "FILE_PATH: /workspace/file.py", "FilePath: /workspace/other.txt", "CWD: /workspace", "URL: [URL hidden]"])
    assert.ok(text.includes(field), field);
  assert.ok(!text.includes("SHOULD_NOT_APPEAR")); assert.ok(!text.includes("Nested:"));
  assert.equal(text.length, 500);
  await h.manager.cancel("1");
});
test("permission invalidates on cancel and on disconnect, with card update events", async t => {
  const h = setup(t);
  await h.manager.prompt("1", "permission"); await until(() => approval(h));
  const first = approval(h)!; await h.manager.cancel("1");
  assert.equal(await h.manager.approve("1", first.token, 0), false); assert.deepEqual(first.status, { code: "cancelled" });
  await h.manager.prompt("1", "permission");
  await until(() => approval(h)?.token !== first.token);
  const second = approval(h)!;
  await h.client.forceReset("test_disconnect");
  assert.equal(await h.manager.approve("1", second.token, 0), false);
  assert.deepEqual(second.status, { code: "reset" });
  assert.ok(h.events.some(e => e.kind === "approval-end" && e.approval.token === second.token));
});
test("foreign-session and cancellation-racing permission requests receive immediate cancelled outcomes", async t => {
  const h = setup(t, { mode: "cancel-permission" });
  await h.manager.prompt("1", "foreign-permission");
  await until(() => !h.manager.snapshot("1").turn);
  assert.deepEqual(h.sent.find(f => f.id === "foreign-request")?.result, { outcome: { outcome: "cancelled" } });
  assert.equal(h.events.filter(e => e.kind === "approval").length, 0);
  await h.manager.prompt("1", "hold");
  await h.manager.cancel("1");
  await until(() => h.sent.some(f => f.id === "late-permission"));
  assert.deepEqual(h.sent.find(f => f.id === "late-permission")?.result, { outcome: { outcome: "cancelled" } });
  assert.equal(h.events.filter(e => e.kind === "approval").length, 0);
});
test("unexpected exit lazily restarts and resumes, never resends failed prompt", async t => {
  const h = setup(t);
  await h.manager.ensureSession("1"); await h.manager.setConfig("1", "model", "carbon");
  const sid = h.manager.snapshot("1").state.activeSessionId;
  await h.manager.prompt("1", "crash");
  await until(() => h.events.some(e => e.kind === "notice"));
  assert.equal(h.manager.snapshot("1").loaded, false);
  assert.equal(h.launches(), 1);
  await h.manager.prompt("1", "recovered");
  await until(() => !h.manager.snapshot("1").turn);
  assert.equal(h.launches(), 2);
  assert.equal(h.manager.snapshot("1").state.activeSessionId, sid);
  assert.equal(h.manager.snapshot("1").options.find(o => o.id === "model")?.currentValue, "carbon");
  assert.equal(h.sent.filter(f => f.method === "session/resume").length, 1);
  assert.equal(h.sent.filter(f => f.method === "session/prompt").length, 2);
});
test("cancel timeout resets backend; /new force waits for cleanup then creates", async t => {
  const h = setup(t, { cancelTimeoutMs: 80 });
  await h.manager.prompt("1", "hang-cancel");
  await until(() => h.manager.snapshot("1").turn?.currentSegmentText);
  await h.manager.newSession("1", undefined, true);
  assert.equal(h.launches(), 2); assert.equal(h.manager.snapshot("1").turn, undefined);
  assert.ok(h.events.some(e => e.kind === "notice" && e.code === "cancelTimeoutNotice"));
  assert.equal(h.sent.filter(f => f.method === "session/new").length, 2);
});
test("cancel watchdog is armed even when stdin is blocked behind another prompt", async t => {
  const h = setup(t, { mode: "blocked-input", cancelTimeoutMs: 100 });
  await h.manager.prompt("1", "hold");
  await until(() => h.manager.snapshot("1").turn?.currentSegmentText);
  await h.manager.prompt("1", "x".repeat(2_000_000));
  assert.equal(await h.manager.cancel("1"), true);
  assert.equal(h.manager.snapshot("1").turn, undefined);
  assert.ok(h.events.some(e => e.kind === "notice" && e.code === "cancelTimeoutNotice"));
});
test("same-chat concurrent acquisition and config commands are serialized, not duplicated", async t => {
  const h = setup(t);
  await Promise.all([h.manager.ensureSession("1"), h.manager.ensureSession("1"), h.manager.setConfig("1", "model", "carbon")]);
  assert.equal(h.sent.filter(f => f.method === "session/new").length, 1);
  assert.equal(h.manager.snapshot("1").state.preferredModel, "carbon");
});
test("/sessions sorts newest, deduplicates locally, selects cwd's 8 or global fallback", async t => {
  const h = setup(t);
  const local = await h.manager.listSessions("1");
  assert.equal(local.length, 8); assert.ok(local.every(s => s.cwd === h.cwd));
  assert.equal(local[0]!.sessionId, "history-11"); assert.ok(local[0]!.updatedAt!.startsWith("2023"));
  const all = await h.manager.listSessions("1", true);
  assert.equal(all.length, 8); assert.ok(all.some(s => s.cwd !== h.cwd));
  assert.equal(new Set(all.map(s => s.sessionId)).size, all.length);
  const empty = resolve(h.root, "empty"); mkdirSync(empty);
  await h.manager.setCwd("1", empty);
  assert.deepEqual(await h.manager.listSessions("1"), all);
  assert.equal((await h.manager.resolveSession("1", "2", all)).sessionId, all[1]!.sessionId);
  assert.equal((await h.manager.resolveSession("1", "history-11")).sessionId, "history-11");
  assert.equal((await h.manager.resolveSession("1", "history-1")).sessionId, "history-1");
  await assert.rejects(h.manager.resolveSession("1", "history-"), { name: "UiError", code: UiErrorCode.SessionNotUnique });
});
test("/sessions compares canonical cwd aliases and tolerates missing history directories", async t => {
  const h = setup(t);
  const alias = resolve(h.root, "work-alias"); symlinkSync(h.cwd, alias);
  t.mock.method(h.client, "listSessions", async () => [
    { sessionId: "foreign", cwd: h.other, updatedAt: "2026-03-03" },
    { sessionId: "gone", cwd: resolve(h.root, "missing"), updatedAt: "2026-03-02" },
    { sessionId: "aliased", cwd: alias, updatedAt: "2026-03-01" },
    { sessionId: "unknown", updatedAt: "2026-02-01" },
  ]);
  assert.deepEqual((await h.manager.listSessions("1")).map(s => s.sessionId), ["aliased"]);
  assert.equal((await h.manager.listSessions("1", true)).length, 4);
});
test("/resume prefixes deduplicate IDs and choose the latest record, but reject distinct matches", async t => {
  const h = setup(t);
  t.mock.method(h.client, "listSessions", async () => [
    { sessionId: "unique-session", cwd: h.other, updatedAt: "2025-01-01" },
    { sessionId: "unique-session", cwd: h.cwd, updatedAt: "2026-01-01" },
    { sessionId: "other-session", cwd: h.cwd, updatedAt: "2026-02-01" },
  ]);
  const chosen = await h.manager.resolveSession("1", "unique-");
  assert.equal(chosen.sessionId, "unique-session"); assert.equal(chosen.cwd, h.cwd);
  assert.equal((await h.manager.resolveSession("1", "unique-session")).cwd, h.cwd);
  t.mock.method(h.client, "listSessions", async () => [
    { sessionId: "unique-a", cwd: h.cwd }, { sessionId: "unique-a", cwd: h.cwd }, { sessionId: "unique-b", cwd: h.cwd },
  ]);
  await assert.rejects(h.manager.resolveSession("1", "unique-"), { name: "UiError", code: UiErrorCode.SessionNotUnique });
});
test("steer refreshes quiet-notice activity even without new backend updates", { timeout: 8000 }, async t => {
  let now = 10000;
  t.mock.method(Date, "now", () => now);
  t.mock.method(Watch.prototype, "start", () => {}); // Drive wall-clock ticks deterministically.
  const h = setup(t, { quietNoticeMs: 1000 });
  await h.manager.prompt("1", "hold");
  await until(() => h.manager.snapshot("1").turn?.currentSegmentText);
  const watch = h.manager["watch"];
  const notices = () => h.events.filter(e => e.kind === "notice");
  now += 900; watch.tick(); assert.equal(notices().length, 0);
  await h.manager.prompt("1", "silent-hold");
  now += 100; watch.tick(); assert.equal(notices().length, 0);
  now += 900; watch.tick(); assert.equal(notices().length, 1);
  now += 100;
  await h.manager.prompt("1", "silent-hold");
  watch.tick(); assert.equal(notices().length, 1);
  now += 1000; watch.tick(); assert.equal(notices().length, 2);
  assert.equal(h.manager.snapshot("1").turn?.steerCount, 2);
});
test("cancelled/canceled tools clear busy state so quiet notices can resume", { timeout: 8000 }, async t => {
  let now = 10000;
  t.mock.method(Date, "now", () => now);
  t.mock.method(Watch.prototype, "start", () => {});
  const h = setup(t, { quietNoticeMs: 1000 });
  await h.manager.prompt("1", "hold");
  await until(() => h.manager.snapshot("1").turn?.currentSegmentText);
  const sessionId = h.manager.snapshot("1").state.activeSessionId!, watch = h.manager["watch"];
  let expectedNotices = 0;
  for (const status of ["cancelled", "canceled"]) {
    await h.transports[0]!.send({ jsonrpc: "2.0", id: "start-" + status, method: "test/update", params: {
      sessionId, update: { sessionUpdate: "tool_call", toolCallId: status, title: "test tool", status: "in_progress" },
    } });
    await until(() => h.manager.snapshot("1").turn?.activeTools.has(status));
    now += 1000; watch.tick();
    assert.equal(h.events.filter(e => e.kind === "notice").length, expectedNotices);
    await h.transports[0]!.send({ jsonrpc: "2.0", id: "end-" + status, method: "test/update", params: {
      sessionId, update: { sessionUpdate: "tool_call_update", toolCallId: status, status },
    } });
    await until(() => h.manager.snapshot("1").turn?.activeTools.size === 0);
    now += 1000; watch.tick();
    assert.equal(h.events.filter(e => e.kind === "notice").length, ++expectedNotices);
  }
});
test("/cwd affects next /new only; /resume rejects during active turn", async t => {
  const h = setup(t); await h.manager.ensureSession("1"); await h.manager.setCwd("1", h.other);
  assert.equal(h.manager.snapshot("1").state.activeSessionCwd, h.cwd);
  await h.manager.newSession("1"); assert.equal(h.manager.snapshot("1").state.activeSessionCwd, h.other);
  await h.manager.prompt("1", "hold");
  await assert.rejects(h.manager.resumeSession("1", { sessionId: "history-11", cwd: h.cwd }), { name: "UiError", code: UiErrorCode.ResumeWhileRunning });
  await h.manager.cancel("1");
});
test("configuration fails closed; auto-mkdir default; state/cwd symlink and traversal isolation", t => {
  const root = temp(t);
  const env = { TELEGRAM_BOT_TOKEN: "test-only-token", TELEGRAM_ALLOWED_USER_IDS: "1, 2" };
  const c = loadConfig(env, root);
  assert.equal(c.defaultCwd, resolve(root, ".wanda/workspace")); assert.ok(statSync(c.defaultCwd).isDirectory());
  assert.equal(c.stateFile, resolve(root, ".wanda/state/state.json"));
  for (const ids of ["", "0", "-1", "NaN", "1,", "9007199254740993"])
    assert.throws(() => loadConfig({ ...env, TELEGRAM_ALLOWED_USER_IDS: ids }, root), /配置无效|白名单 ID/);
  assert.throws(() => loadConfig({ ...env, STATE_FILE: "~/.wanda/workspace/state.json" }, root), { name: "UiError", code: UiErrorCode.CwdContainsState });
  const protectedDir = resolve(root, "protected"); mkdirSync(protectedDir);
  const file = resolve(protectedDir, "state.json"); writeFileSync(file, "{}");
  const alias = resolve(root, "alias"); symlinkSync(protectedDir, alias);
  assert.throws(() => validateCwd(alias, [root], file), { name: "UiError", code: UiErrorCode.CwdContainsState });
  assert.throws(() => validateCwd(resolve(root, ".."), [root], c.stateFile), { name: "UiError", code: UiErrorCode.CwdNotAllowed });
  assert.throws(() => validateCwd(file, [root], c.stateFile), { name: "UiError", code: UiErrorCode.CwdNotDirectory });
  assert.throws(() => loadConfig({ ...env, AGY_PROCESS_PER_SESSION: "maybe" }, root), /配置无效/);
});
test("state store atomically replaces without leaking preferences into workspace; corrupt file not overwritten", t => {
  const root = temp(t), file = resolve(root, "state", "state.json");
  const store = new StateStore(file);
  store.set("1", { defaultCwd: resolve(root, "work"), updatedAt: "now", preferredEffort: "low" });
  store.set("1", { defaultCwd: resolve(root, "work"), updatedAt: "later", preferredEffort: "high" });
  assert.equal(new StateStore(file).get("1")!.preferredEffort, "high");
  writeFileSync(file, "{broken", { mode: 0o600 });
  assert.throws(() => new StateStore(file), /拒绝覆盖/); assert.equal(readFileSync(file, "utf8"), "{broken");
});
test("launchd example sends stdout and stderr to the specified log without loading it", () => {
  const plist = readFileSync(resolve("scripts/com.example.wanda.plist.example"), "utf8");
  for (const key of ["StandardOutPath", "StandardErrorPath"]) {
    assert.ok(plist.includes("<key>" + key + "</key><string>/Users/YOUR_USER/Library/Logs/wanda.log</string>"));
  }
});
test("minimum agy version >=1.5.15, future majors allowed, malformed/pre-release baseline rejected", () => {
  for (const version of ["1.5.15", "1.5.22", "1.6.0", "2.0.0"]) assert.equal(parseSupportedVersion("agy " + version), version);
  for (const version of ["1.5.14", "0.9.0", "1.4.99", "garbage", "1.5.15-beta"]) assert.throws(() => parseSupportedVersion(version));
});
