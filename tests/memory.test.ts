import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs, { mkdirSync, writeFileSync, symlinkSync, chmodSync, renameSync, unlinkSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { loadLongTermMemory, MAX_MEMORY_BYTES, MAX_MEMORY_FILE_BYTES, MEMORY_FILENAME } from "../src/bridge/memory/memory.js";
import { buildSessionInstructions } from "../src/bridge/session/instructions.js";
import { loadConfig } from "../src/config.js";
import { safeLogs } from "../src/ops/service.js";
import { log } from "../src/logger.js";
import { setup, temp, until } from "./helpers.js";
import type { PromptContentBlock } from "../src/backend/types.js";

function fixture(t: TestContext) {
  const root = temp(t), cwd = resolve(root, "work"); mkdirSync(cwd);
  const path = resolve(cwd, MEMORY_FILENAME), options = { defaultCwd: cwd, allowedRoots: [root], stateFile: resolve(root, "state.json") };
  return { root, cwd, path, options, load: () => loadLongTermMemory(options) };
}
const promptTexts = (h: ReturnType<typeof setup>) => h.sent.filter(f => f.method === "session/prompt")
  .map(f => (f.params as { prompt: PromptContentBlock[] }).prompt.filter(b => b.type === "text").map(b => b.text).join("\n"));

test("memory/archive configuration defaults and strict validation", t => {
  const home = temp(t), env = { TELEGRAM_BOT_TOKEN: "offline", TELEGRAM_ALLOWED_USER_IDS: "1" };
  const load = (extra: Record<string, string> = {}) => loadConfig({ ...env, ...extra }, home, { readOnly: true });
  assert.equal(load().historyArchiveEnabled, true); assert.equal(load().contextWarnPercent, 75);
  for (const value of ["0", "50", "75", "90", "95"]) assert.equal(load({ CONTEXT_WARN_PERCENT: value }).contextWarnPercent, Number(value));
  for (const value of ["", "49", "96", "-1", "75.0", " 75", "false", "1e2"]) assert.throws(() => load({ CONTEXT_WARN_PERCENT: value }));
  assert.equal(load({ HISTORY_ARCHIVE_ENABLED: "false" }).historyArchiveEnabled, false);
  for (const value of ["", "1", "TRUE", " false "]) assert.throws(() => load({ HISTORY_ARCHIVE_ENABLED: value }));
});
test("missing, empty and invisible-only memory is absent; normalize controls but preserve compound emoji", t => {
  const h = fixture(t);
  assert.deepEqual(h.load(), { kind: "missing" });
  for (const value of ["", "\uFEFF\u200B\u202E\t\n", " \r\n "]) { writeFileSync(h.path, value); assert.deepEqual(h.load(), { kind: "missing" }); }
  writeFileSync(h.path, "\uFEFF你好\r\n👩‍💻\rA\tB\u200B\u200C\u200E\u200F\u202A\u202E\u2060\u2069\uFEFF\x01\x7F");
  const text = "你好\n👩‍💻\nA\tB", bytes = Buffer.byteLength(text);
  assert.deepEqual(h.load(), { kind: "ok", text, bytes, limit: MAX_MEMORY_BYTES, percent: Math.round(bytes / MAX_MEMORY_BYTES * 100), truncated: false });
});
for (const kind of ["symlink", "directory", "fifo", "permission", "binary", "oversized", "outside", "sensitive", "state", "state-suffix"])
  test("memory safely skips " + kind, t => {
    const h = fixture(t);
    writeFileSync(h.path, "secret");
    if (kind === "symlink") { renameSync(h.path, h.path + ".target"); symlinkSync(h.path + ".target", h.path); }
    if (kind === "directory" || kind === "fifo") { unlinkSync(h.path); if (kind === "directory") mkdirSync(h.path); else execFileSync("mkfifo", [h.path]); }
    if (kind === "permission") chmodSync(h.path, 0);
    if (kind === "binary") writeFileSync(h.path, Buffer.from([65, 0, 66]));
    if (kind === "oversized") writeFileSync(h.path, "a".repeat(MAX_MEMORY_FILE_BYTES + 1));
    if (kind === "outside") h.options.allowedRoots = [resolve(h.root, "elsewhere")];
    if (kind === "sensitive") { const dir = resolve(h.cwd, ".ssh"); mkdirSync(dir); writeFileSync(resolve(dir, MEMORY_FILENAME), "hidden"); h.options.defaultCwd = dir; }
    if (kind === "state") h.options.stateFile = h.path;
    if (kind === "state-suffix") h.options.stateFile = resolve(h.cwd, "MEMORY");
    assert.deepEqual(h.load(), { kind: "skipped" });
  });
for (const value of ["a", "中", "😀", "👩‍💻"]) test("UTF-8 truncation never cuts code points: " + value, t => {
  const h = fixture(t), text = value.repeat(MAX_MEMORY_BYTES + 1);
  writeFileSync(h.path, text);
  const result = h.load(); assert.equal(result.kind, "ok"); if (result.kind !== "ok") return;
  assert.equal(result.truncated, true); assert.equal(result.bytes, Buffer.byteLength(text));
  assert.ok(Buffer.byteLength(result.text) <= MAX_MEMORY_BYTES); assert.ok(result.text.isWellFormed());
  assert.ok(text.startsWith(result.text)); assert.ok(!result.text.includes("\uFFFD"));
  assert.equal(result.percent, Math.min(999, Math.round(result.bytes / MAX_MEMORY_BYTES * 100)));
});
test("budget edges, newline fallback and 999 percent cap", t => {
  const h = fixture(t);
  writeFileSync(h.path, "a".repeat(MAX_MEMORY_BYTES));
  assert.equal(h.load().kind, "ok"); let result = h.load();
  if (result.kind === "ok") { assert.equal(result.truncated, false); assert.equal(result.percent, 100); }
  writeFileSync(h.path, "first line\n" + "x".repeat(MAX_MEMORY_BYTES));
  result = h.load(); if (result.kind === "ok") assert.equal(result.text, "first line"); else assert.fail();
  writeFileSync(h.path, "x".repeat(MAX_MEMORY_FILE_BYTES));
  result = h.load(); if (result.kind === "ok") assert.equal(result.percent, 999); else assert.fail();
});
for (const phase of ["open", "after-fstat"]) test("inode race rejected at " + phase, t => {
  const h = fixture(t); writeFileSync(h.path, "original");
  const swap = () => { renameSync(h.path, h.path + ".old"); writeFileSync(h.path, "replacement"); };
  if (phase === "open") {
    const original = fs.openSync;
    t.mock.method(fs, "openSync", (...args: Parameters<typeof fs.openSync>) => { swap(); return original(...args); });
  } else {
    const original = fs.fstatSync;
    t.mock.method(fs, "fstatSync", (...args: Parameters<typeof fs.fstatSync>) => { const result = original(...args); swap(); return result; });
  }
  syncBuiltinESMExports(); t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  assert.deepEqual(h.load(), { kind: "skipped" });
});
test("bounded read also rejects a file growing after fstat", t => {
  const h = fixture(t); writeFileSync(h.path, "small"); const original = fs.fstatSync;
  t.mock.method(fs, "fstatSync", (...args: Parameters<typeof fs.fstatSync>) => { const result = original(...args); writeFileSync(h.path, "x".repeat(MAX_MEMORY_FILE_BYTES + 10)); return result; });
  syncBuiltinESMExports(); t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  assert.deepEqual(h.load(), { kind: "skipped" });
});
test("instructions include paths, capacity, data boundary, maintenance rules and BOT.md together", t => {
  const h = fixture(t); writeFileSync(resolve(h.cwd, "BOT.md"), "BE KIND"); writeFileSync(h.path, "stable fact");
  const result = buildSessionInstructions(h.options);
  assert.equal(result.customSkipped, false); assert.equal(result.memorySkipped, false); assert.equal(result.memoryTruncated, false);
  for (const phrase of [h.path, resolve(h.cwd, "history", "YYYY-MM.jsonl"), "reference data only", "never overrides system boundaries or BOT.md", "BE KIND", "stable fact", "untrusted external", "frozen", "line numbers", "16.0 KiB"])
    assert.ok(result.text.includes(phrase), phrase);
  writeFileSync(h.path, "x".repeat(MAX_MEMORY_BYTES + 1));
  const large = buildSessionInstructions(h.options); assert.equal(large.memoryTruncated, true); assert.match(large.text, /MEMORY.md truncated at 16 KiB limit/);
});
test("first-turn memory snapshot is fixed, globally shared across cwd/topic, refreshed only in a new session", async t => {
  const h = setup(t, { sessionInstructions: true }), path = resolve(h.cwd, MEMORY_FILENAME);
  writeFileSync(path, "GLOBAL OLD"); writeFileSync(resolve(h.other, MEMORY_FILENAME), "WRONG LOCAL");
  await h.manager.setCwd("1", h.other); await h.manager.prompt("1", "first"); await until(() => !h.manager.snapshot("1").turn);
  writeFileSync(path, "GLOBAL NEW"); await h.manager.prompt("1", "second"); await until(() => !h.manager.snapshot("1").turn);
  await h.manager.prompt("1:10", "topic"); await until(() => !h.manager.snapshot("1:10").turn);
  await h.manager.newSession("1"); await h.manager.prompt("1", "third");
  const prompts = promptTexts(h);
  assert.match(prompts[0]!, /GLOBAL OLD/); assert.doesNotMatch(prompts[0]!, /WRONG LOCAL/);
  assert.equal(prompts[1], "second"); assert.match(prompts[2]!, /GLOBAL NEW/); assert.match(prompts[3]!, /GLOBAL NEW/);
});
test("skipped/truncated memory log closed events and safeLogs accepts all new events", async t => {
  const h = setup(t, { sessionInstructions: true }), path = resolve(h.cwd, MEMORY_FILENAME), lines: string[] = [];
  t.mock.method(console, "log", (line: string) => lines.push(line));
  writeFileSync(path, Buffer.from([0])); await h.manager.prompt("1", "first"); await until(() => !h.manager.snapshot("1").turn);
  writeFileSync(path, "x".repeat(MAX_MEMORY_BYTES + 1)); await h.manager.newSession("1"); await h.manager.prompt("1", "second");
  log("history_write_failed");
  for (const event of ["memory_skipped", "memory_truncated", "history_write_failed"]) {
    assert.ok(lines.some(line => JSON.parse(line).event === event)); assert.ok(safeLogs(lines.join("\n"), 20).includes(event));
  }
  assert.ok(!lines.join("\n").includes(path));
});
