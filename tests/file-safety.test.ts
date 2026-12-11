import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, resolve } from "node:path";
import { temp } from "./helpers.js";
import { mockTelegram } from "./telegram-helpers.js";
import { BinaryFileError, protectedStatePaths, readFdBounded } from "../src/bridge/file-safety.js";
import { prepareOutboundFile, MAX_OUTBOUND_FILE_BYTES } from "../src/bridge/outbound-files.js";
import { loadCustomBotInstructions, MAX_BOT_INSTRUCTIONS_BYTES } from "../src/bridge/session/instructions.js";
import { loadLongTermMemory } from "../src/bridge/memory/memory.js";
import { readBotSkill } from "../src/bridge/skills/skills.js";
import { saveUpload } from "../src/bridge/uploads.js";
import { redact } from "../src/logger.js";
import { parseCronExpression, matchesCron } from "../src/bridge/cron/expr.js";

function fixture(t: TestContext) {
  const root = temp(t), cwd = resolve(root, "work"), stateFile = resolve(root, "custom-state", "chat.json");
  fs.mkdirSync(cwd); fs.mkdirSync(dirname(stateFile));
  return { root, cwd, stateFile, options: { defaultCwd: cwd, baseCwd: cwd, allowedRoots: [root], stateFile } };
}
function syncMocks(t: TestContext) {
  syncBuiltinESMExports(); t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
}
for (const entry of ["outbound", "instructions", "memory", "skills"] as const) for (const phase of ["before", "after-open"] as const)
  test(`hardlinks rejected by ${entry} ${phase}`, t => {
    const h = fixture(t), path = resolve(h.cwd, entry === "instructions" ? "BOT.md" : entry === "memory" ? "MEMORY.md" : entry === "skills" ? ".agents/skills/test/SKILL.md" : "report.txt");
    fs.mkdirSync(dirname(path), { recursive: true }); fs.writeFileSync(path, "DO_NOT_READ");
    if (phase === "before") fs.linkSync(path, path + ".alias");
    else {
      const open = fs.openSync;
      t.mock.method(fs, "openSync", ((...args: Parameters<typeof fs.openSync>) => {
        const fd = open(...args); fs.linkSync(path, path + ".alias"); return fd;
      }) as typeof fs.openSync); syncMocks(t);
    }
    if (entry === "outbound") assert.throws(() => prepareOutboundFile(path, h.options));
    if (entry === "instructions") assert.equal(loadCustomBotInstructions(h.options).kind, "skipped");
    if (entry === "memory") assert.equal(loadLongTermMemory(h.options).kind, "skipped");
    if (entry === "skills") assert.equal(readBotSkill(h.options, "test").kind, "skipped");
  });
test("protected paths cover lexical/canonical custom state siblings and suffixes", t => {
  const h = fixture(t), alias = resolve(h.root, "alias"); fs.symlinkSync(dirname(h.stateFile), alias);
  const states = protectedStatePaths(resolve(alias, "chat.json"));
  for (const dir of [alias, dirname(h.stateFile)]) for (const file of ["chat.json", "cron-state.json", "skill-ledger.json"]) assert.ok(states.includes(resolve(dir, file)));
  for (const name of ["cron-state.json", "cron-state.json.tmp.123", "chat.json.bak", "skill-ledger.json", "skill-ledger.json.tmp-123", "skill-ledger.json.bak"]) {
    const path = resolve(dirname(h.stateFile), name); fs.writeFileSync(path, "private");
    assert.throws(() => prepareOutboundFile(path, h.options));
    const link = resolve(h.cwd, "BOT.md"); fs.symlinkSync(path, link);
    assert.equal(loadCustomBotInstructions(h.options).kind, "skipped"); fs.unlinkSync(link);
  }
});
for (const name of ["cron-state.json", "skill-ledger.json", "skill-ledger.json.tmp-123"]) test("Telegram /send blocks protected state in a custom directory: " + name, async t => {
  const h = mockTelegram(t); fs.mkdirSync(dirname(h.stateFile), { recursive: true });
  const path = resolve(dirname(h.stateFile), name); fs.writeFileSync(path, "private authorization");
  await h.message("/send " + path);
  assert.equal(h.calls.some(c => ["sendPhoto", "sendDocument", "sendAudio"].includes(c.method)), false);
  assert.doesNotMatch(JSON.stringify(h.calls), /private authorization/);
});
for (const entry of ["outbound", "instructions"] as const) test(`${entry}: growing inode is read in bounded chunks and refused`, t => {
  const h = fixture(t), path = resolve(h.cwd, entry === "outbound" ? "report.txt" : "BOT.md"); fs.writeFileSync(path, "small");
  const limit = entry === "outbound" ? MAX_OUTBOUND_FILE_BYTES : MAX_BOT_INSTRUCTIONS_BYTES;
  const fstat = fs.fstatSync, read = fs.readSync; let grown = false, bytes = 0;
  t.mock.method(fs, "fstatSync", ((...args: Parameters<typeof fs.fstatSync>) => {
    const stat = fstat(...args); if (!grown) { grown = true; fs.truncateSync(path, limit * 2); } return stat;
  }) as typeof fs.fstatSync);
  t.mock.method(fs, "readSync", ((fd: number, buffer: Buffer, offset: number, length: number, position: null) => {
    assert.ok(buffer.length <= 64 * 1024); const n = read(fd, buffer, offset, length, position); bytes += n; return n;
  }) as typeof fs.readSync); syncMocks(t);
  if (entry === "outbound") assert.throws(() => prepareOutboundFile(path, h.options));
  else assert.equal(loadCustomBotInstructions(h.options).kind, "skipped");
  assert.equal(bytes, limit + 1);
});
test("skill ledger outbound isolation rejects direct, symlink and hardlink aliases", t => {
  const h = fixture(t), path = resolve(dirname(h.stateFile), "skill-ledger.json"); fs.writeFileSync(path, "PRIVATE_LEDGER_BLOBS");
  const symlink = resolve(h.cwd, "report.json"), hardlink = resolve(h.cwd, "snapshot.json");
  fs.symlinkSync(path, symlink); fs.linkSync(path, hardlink);
  for (const candidate of [path, symlink, hardlink]) assert.throws(() => prepareOutboundFile(candidate, h.options));
});
test("bounded reader handles short reads, empty input and exact limit", t => {
  const h = fixture(t), path = resolve(h.cwd, "file"); fs.writeFileSync(path, "abc");
  const read = fs.readSync;
  t.mock.method(fs, "readSync", ((fd: number, buffer: Buffer, offset: number, length: number, position: null) => read(fd, buffer, offset, Math.min(length, 1), position)) as typeof fs.readSync); syncMocks(t);
  for (const limit of [0, 2, 3, 10]) {
    const fd = fs.openSync(path, "r");
    try { if (limit < 3) assert.throws(() => readFdBounded(fd, limit)); else assert.equal(readFdBounded(fd, limit).toString(), "abc"); }
    finally { fs.closeSync(fd); }
  }
  fs.writeFileSync(path, ""); const fd = fs.openSync(path, "r");
  try { assert.equal(readFdBounded(fd, 0).length, 0); } finally { fs.closeSync(fd); }
});
test("bounded reader optionally stops at the first NUL-containing chunk and reports actual bytes", t => {
  const h = fixture(t), path = resolve(h.cwd, "binary");
  for (const nulAt of [0, 64 * 1024 + 17]) {
    const data = Buffer.alloc(256 * 1024, 120); data[nulAt] = 0; fs.writeFileSync(path, data);
    const fd = fs.openSync(path, "r"), consumed = nulAt === 0 ? 64 * 1024 : 128 * 1024;
    try {
      assert.throws(() => readFdBounded(fd, data.length, { rejectBinary: true }),
        (error: unknown) => error instanceof BinaryFileError && error.bytesRead === consumed);
      assert.equal(readFdBounded(fd, data.length).length, data.length - consumed);
    } finally { fs.closeSync(fd); }
    const ordinary = fs.openSync(path, "r");
    try { assert.deepEqual(readFdBounded(ordinary, data.length), data); } finally { fs.closeSync(ordinary); }
  }
});
for (const component of ["cwd", "uploads", "ancestor"] as const) for (const phase of ["open", "fstat"] as const)
  test(`upload refuses ${component} replacement at ${phase}, never writes or cleans through changed parents`, t => {
    const h = fixture(t), folder = resolve(h.cwd, ".telegram-uploads"); fs.mkdirSync(folder);
    const parent = component === "cwd" ? h.cwd : component === "uploads" ? folder : h.root;
    let swapped = false, sentinel = "", movedFile = "", opened = "";
    const swap = () => {
      if (swapped) return; swapped = true;
      fs.renameSync(parent, parent + "-moved"); fs.mkdirSync(parent);
      sentinel = opened; fs.mkdirSync(dirname(sentinel), { recursive: true }); fs.writeFileSync(sentinel, "must survive cleanup");
      movedFile = parent + "-moved" + opened.slice(parent.length);
    };
    const open = fs.openSync, fstat = fs.fstatSync;
    t.mock.method(fs, "openSync", ((...args: Parameters<typeof fs.openSync>) => {
      opened = String(args[0]); const fd = open(...args); if (phase === "open") swap(); return fd;
    }) as typeof fs.openSync);
    t.mock.method(fs, "fstatSync", ((...args: Parameters<typeof fs.fstatSync>) => {
      const stat = fstat(...args); if (phase === "fstat") swap(); return stat;
    }) as typeof fs.fstatSync); syncMocks(t);
    // Renamed fixture ancestors are owned by this test too.
    t.after(() => fs.rmSync(parent + "-moved", { recursive: true, force: true }));
    assert.throws(() => saveUpload(h.cwd, "report.txt", Buffer.from("DO_NOT_WRITE")));
    assert.equal(fs.readFileSync(sentinel, "utf8"), "must survive cleanup");
    assert.equal(fs.readFileSync(movedFile).length, 0);
  });
test("upload rejects hardlink raced in after exclusive creation", t => {
  const h = fixture(t), open = fs.openSync; let alias = "";
  t.mock.method(fs, "openSync", ((...args: Parameters<typeof fs.openSync>) => {
    const fd = open(...args); alias = String(args[0]) + ".alias"; fs.linkSync(String(args[0]), alias); return fd;
  }) as typeof fs.openSync); syncMocks(t);
  assert.throws(() => saveUpload(h.cwd, "file", Buffer.from("private"))); assert.equal(fs.readFileSync(alias).length, 0);
});
test("redaction consumes escaped quotes for JSON/assignment and CLI values", () => {
  for (const value of [JSON.stringify({ password: 'prefix"SUFFIX' }), String.raw`password="prefix\"SUFFIX"`, String.raw`password='prefix\'SUFFIX'`,
    String.raw`--password "prefix\"SUFFIX"`, String.raw`--token 'prefix\'SUFFIX'`, JSON.stringify({ api_key: 'prefix\\"SUFFIX' })])
    assert.doesNotMatch(redact(value), /prefix|SUFFIX/);
});
test("Vixie wildcard steps in DOM/DOW retain AND semantics", () => {
  for (let day = 1; day <= 7; day++) {
    const date = new Date(`2025-06-0${day}T09:00:00Z`);
    assert.equal(matchesCron(parseCronExpression("0 9 */1 * 1"), date, "UTC"), day === 2);
    assert.equal(matchesCron(parseCronExpression("0 9 */1 * 1"), date, "UTC"), matchesCron(parseCronExpression("0 9 * * 1"), date, "UTC"));
    assert.equal(matchesCron(parseCronExpression("0 9 2 * */1"), date, "UTC"), day === 2);
  }
});
