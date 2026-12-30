import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs, { existsSync, mkdirSync, writeFileSync, symlinkSync, truncateSync, renameSync, unlinkSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { ClaudeCodeClient } from "../src/backend/claude/client.js";
import { SessionManager, StateStore } from "../src/core-runtime.js";
import { Api, InputFile } from "grammy";
import { extractOutboundFiles, parseOutboundRequest, prepareOutboundFile, OutboundFileError, safeOutboundFilename,
  MAX_OUTBOUND_FILE_BYTES, MAX_OUTBOUND_PHOTO_BYTES, MAX_OUTBOUND_FILES_PER_TURN, MAX_CAPTION_LENGTH,
  MAX_OUTBOUND_MEDIA_GROUP_BYTES, MAX_OUTBOUND_MEDIA_GROUP_ITEMS,
  OUTBOUND_MEDIA_GROUP_BASE_OVERHEAD_BYTES, OUTBOUND_MEDIA_GROUP_ITEM_OVERHEAD_BYTES,
  estimateOutboundMediaGroupItemBytes,
  type OutboundFile, type OutboundFileErrorCode } from "../src/bridge/outbound-files.js";
import type { CronJob } from "../src/bridge/cron/scheduler.js";
import { sendOutboundFile, sendOutboundMediaGroup } from "../src/telegram/outbound.js";
import { ProgressRenderer } from "../src/telegram/progress-renderer.js";
import { TurnTracker } from "../src/bridge/session/turn-tracker.js";
import { Watch } from "../src/bridge/session/watch.js";
import { t as text } from "../src/i18n.js";
import { log } from "../src/logger.js";
import { setup, temp, until } from "./helpers.js";
import { mockTelegram, emitUpdate, TEST_TOKEN } from "./telegram-helpers.js";

function files(t: TestContext) {
  const root = temp(t), cwd = resolve(root, "work"), stateFile = resolve(root, "state.json");
  mkdirSync(cwd);
  const put = (name: string, data = "file bytes") => {
    const path = resolve(cwd, name); mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, data); return path;
  };
  const options = { baseCwd: cwd, allowedRoots: [cwd], stateFile, home: cwd };
  return { root, cwd, stateFile, put, options, prepare: (path: string) => prepareOutboundFile(path, options) };
}
test("file delivery intersects both root sets and blocks denied names, targets and directory aliases", async t => {
  const h = files(t), root = resolve(h.cwd, "public"), denied = resolve(root, "Café");
  const safe = h.put("public/Café-other/ok"), secret = h.put("public/Café/private"), outside = h.put("other/report");
  const alias = resolve(root, "alias");
  symlinkSync(secret, alias);
  const filesystem = { enforceRoots: true, allowedRoots: [root], deniedPaths: [denied] };
  const manager = new SessionManager(new ClaudeCodeClient({ env: { HOME: h.root } }), new StateStore(h.stateFile), {
    defaultCwd: h.cwd, allowedCwdRoots: [h.cwd], stateFile: h.stateFile, quietNoticeMs: 0, cancelTimeoutMs: 5000, capabilityPolicy: { filesystem } });
  t.after(() => manager.dispose());
  for (const prepare of [(name: string) => prepareOutboundFile(name, { ...h.options, filesystem }),
    (name: string) => manager.prepareOutboundFile("1", name, undefined, h.cwd)]) {
    assert.equal(prepare(safe).data.toString(), "file bytes");
    for (const name of [secret, alias, outside, "other/report"]) assert.throws(() => prepare(name), OutboundFileError, name);
    if (process.platform === "darwin") assert.throws(() => prepare(resolve(root, "CAFE\u0301/private")), OutboundFileError);
  }
  assert.throws(() => prepareOutboundFile(safe, { ...h.options, allowedRoots: [denied], filesystem }), OutboundFileError);
  assert.throws(() => prepareOutboundFile(safe, { ...h.options, filesystem: { ...filesystem, allowedRoots: [] } }), OutboundFileError);
});

test("send-file cannot access private recovery files or locks by requested name or canonical target", t => {
  const h = files(t), safe = h.put("public/file");
  const store = (name: string) => ({ dir: resolve(h.cwd, name), lockPath: h.put(name + ".lock"),
    relativeTo: h.cwd, includePaths: [h.cwd] });
  const filesystem = { enforceRoots: true, allowedRoots: [h.cwd], trash: store("trash"), preWriteSnapshot: store("snapshots") };
  const manager = new SessionManager(new ClaudeCodeClient({ env: { HOME: h.root } }), new StateStore(h.stateFile), {
    defaultCwd: h.cwd, allowedCwdRoots: [h.cwd], stateFile: h.stateFile, quietNoticeMs: 0, cancelTimeoutMs: 5000, capabilityPolicy: { filesystem } });
  t.after(() => manager.dispose());
  for (const { dir, lockPath } of [filesystem.trash, filesystem.preWriteSnapshot]) {
    const content = h.put(resolve(dir, "id/content.bin")), meta = h.put(resolve(dir, "id/meta.json"));
    symlinkSync(dir, dir + "-alias");
    symlinkSync(lockPath, lockPath + "-alias");
    symlinkSync(safe, resolve(dir, "out"));
    for (const path of [content, meta, lockPath, lockPath + "-alias", resolve(dir + "-alias", "id/content.bin"), resolve(dir, "out")]) {
      rejectsFile(() => prepareOutboundFile(path, { ...h.options, filesystem }), "blocked");
      rejectsFile(() => manager.prepareOutboundFile("1", path, undefined, h.cwd), "blocked");
    }
  }
  assert.equal(manager.prepareOutboundFile("1", safe, undefined, h.cwd).data.toString(), "file bytes");
});

function rejectsFile(operation: () => unknown, code: OutboundFileErrorCode) {
  assert.throws(operation, (error: unknown) => {
    assert.ok(error instanceof OutboundFileError); assert.equal(error.code, code);
    assert.equal(error.message, code); assert.doesNotMatch(error.label, /[\\/\x00-\x1f]/);
    return true;
  });
}

test("protocol parses independent lines, captions and first pipe without touching ordinary Markdown", () => {
  const parsed = extractOutboundFiles("Intro\n\n [[send-file: a.txt | one\t two | three ]] \n\n\nMiddle\n[[send-file: b.png]]\nEnd");
  assert.equal(parsed.text, "Intro\n\nMiddle\nEnd");
  assert.deepEqual(parsed.requests, [{ rawPath: "a.txt", caption: "one two | three" }, { rawPath: "b.png" }]);
  assert.equal(parsed.truncated, 0);
  assert.deepEqual(parseOutboundRequest(" a.txt | \x00 \t "), { rawPath: "a.txt" });
  assert.equal(parseOutboundRequest("a | " + "x".repeat(2000)).caption?.length, MAX_CAPTION_LENGTH);
  for (const value of ["[foo](file:///tmp/foo)", "prefix [[send-file: a]]", "[[send-file: a]] suffix", "[[send-file:]]", "before\n\n\n\nafter"]) {
    assert.deepEqual(extractOutboundFiles(value), { text: value, requests: [], truncated: 0 });
  }
  assert.deepEqual(extractOutboundFiles("[[send-file: a]]"), { text: "", requests: [{ rawPath: "a" }], truncated: 0 });
  assert.deepEqual(extractOutboundFiles("[[send-file: | caption]]"), { text: "", requests: [], truncated: 0 });
});
test("a bare send-file marker in ordinary prose stays visible without requesting files", () => {
  const text = "[[send-file]] 不需要文件，如果你要，我可以整理成一份可保存的简报。";
  assert.deepEqual(extractOutboundFiles(text), { text, requests: [], truncated: 0 });
});
test("protocol honors fence character/length, CRLF, unclosed fences and preserves code whitespace exactly", () => {
  for (const marker of ["```", "~~~~", "`````", "~~~"]) {
    const code = `  ${marker}text\r\n[[send-file: hidden]]\r\n\r\n\r\n${marker[0] === "`" ? "~~~" : "```"}\r\n${marker.slice(1)}\r\n[[send-file: still-hidden]]\r\n${marker}not-a-close\r\n${marker + marker[0]}\r\n`;
    const parsed = extractOutboundFiles(code + "[[send-file: visible]]\r\n");
    assert.equal(parsed.text, code); assert.deepEqual(parsed.requests, [{ rawPath: "visible" }]);
    const unclosed = marker + "\n[[send-file: hidden]]\n\n";
    assert.equal(extractOutboundFiles(unclosed).text, unclosed);
    assert.equal(extractOutboundFiles(unclosed).requests.length, 0);
  }
});
test("protocol strips all matched lines, keeps 10 requests and counts overflow", () => {
  const result = extractOutboundFiles(Array.from({ length: 14 }, (_, i) => `[[send-file: ${i}.txt]]`).join("\n"));
  assert.equal(result.requests.length, MAX_OUTBOUND_FILES_PER_TURN); assert.equal(result.truncated, 4); assert.equal(result.text, "");
});

test("relative/absolute/home paths return fd-read Buffers and sanitized basenames, not paths", t => {
  const h = files(t), path = h.put("sub/报告.png");
  for (const name of [path, "sub/报告.png", "~/sub/报告.png"]) {
    const file = h.prepare(name);
    assert.equal(file.kind, "photo"); assert.equal(file.filename, "报告.png");
    assert.ok(Buffer.isBuffer(file.data)); assert.equal(file.data.toString(), "file bytes");
    assert.deepEqual(Object.keys(file).sort(), ["data", "filename", "kind"]);
  }
  rejectsFile(() => h.prepare("~"), "notFile");
  symlinkSync(h.cwd, resolve(h.root, "alias"));
  assert.equal(prepareOutboundFile(path, { ...h.options, allowedRoots: [resolve(h.root, "alias")] }).filename, "报告.png");
  const caption = prepareOutboundFile(path, { ...h.options, caption: " \x00hello\n<>& | world " });
  assert.equal(caption.caption, "hello<>& | world");
  assert.doesNotMatch(safeOutboundFilename("../some\\file\x00.png"), /[\\/\x00]/);
  assert.ok(safeOutboundFilename("a".repeat(200) + ".pdf").endsWith(".pdf"));
});
test("rejects URLs, controls, missing/dead links, outside roots, escaping symlinks, directories and FIFO", t => {
  const h = files(t);
  for (const path of ["", " ", "a\n.txt", "a\x00.txt", "https://host/private?token=SECRET", "file:///tmp/secret", "ftp://host/a"])
    rejectsFile(() => h.prepare(path), "invalidPath");
  rejectsFile(() => h.prepare("missing"), "notFound");
  symlinkSync(resolve(h.cwd, "missing"), resolve(h.cwd, "dead")); rejectsFile(() => h.prepare("dead"), "notFound");
  const outside = h.put("../outside.txt"); rejectsFile(() => h.prepare(outside), "notAllowed");
  symlinkSync(outside, resolve(h.cwd, "escape")); rejectsFile(() => h.prepare("escape"), "notAllowed");
  mkdirSync(resolve(h.cwd, "dir")); rejectsFile(() => h.prepare("dir"), "notFile");
  const fifo = resolve(h.cwd, "fifo"); execFileSync("mkfifo", [fifo]); rejectsFile(() => h.prepare(fifo), "notFile");
  rejectsFile(() => prepareOutboundFile("/dev/null", { ...h.options, allowedRoots: ["/dev"] }), "notFile");
});
test("state file and temporary siblings are isolated even through aliases", t => {
  const h = files(t); writeFileSync(h.stateFile, "private"); writeFileSync(h.stateFile + ".tmp", "private");
  const options = { ...h.options, allowedRoots: [h.root] };
  for (const name of [h.stateFile, h.stateFile + ".tmp"]) rejectsFile(() => prepareOutboundFile(name, options), "blocked");
  symlinkSync(h.stateFile, h.put("alias.txt") + ".link");
  rejectsFile(() => prepareOutboundFile("alias.txt.link", options), "blocked");
  symlinkSync(h.stateFile, resolve(h.root, "state-alias"));
  rejectsFile(() => prepareOutboundFile(h.stateFile, { ...options, stateFile: resolve(h.root, "state-alias") }), "blocked");
});
test("sensitive filenames and directory segments are blocked case-insensitively, including symlinks", t => {
  const h = files(t);
  const names = [".env", ".env.local", ".ENV.production", ".ssh/id_rsa", ".gnupg/export.txt", ".aws/credentials", ".kube/settings",
    ".docker/data", ".config/gh/hosts.yml", ".config/gcloud/data", ".config/wanda/data", ".config/agy-telegram-bot/data", ".wanda/state/data", ".git/config", ".gemini/config/data",
    ".npmrc", ".pypirc", ".netrc", ".git-credentials", ".pgpass", "authorized_keys", "known_hosts", "id_rsa", "id_rsa2", "id_ed25519.backup",
    "id_ecdsa", "id_dsa.old", "server.PEM", "private.key", "cert.p12", "cert.pfx", "store.jks", "db.kdbx", "private.ppk",
    "oauth_creds.json", "application_default_credentials.json", "credentials.json", "token.json", "secrets.json", "secrets.yml", "secrets.yaml",
    "service-account-test.json", "service_account.json", "ServiceAccount123.JSON", ".gemini/oauth-backup.json", ".gemini/auth_cache", ".SSH/key.pub"];
  for (const name of names) { h.put(name); rejectsFile(() => h.prepare(name), "blocked"); }
  for (const name of [".env.example", ".env.sample", ".env.local.template", "id_rsa.pub", "id_ed25519.pub", "ordinary.txt"]) {
    h.put(name); assert.equal(h.prepare(name).data.toString(), "file bytes");
  }
  symlinkSync(resolve(h.cwd, ".env"), resolve(h.cwd, "innocent.txt")); rejectsFile(() => h.prepare("innocent.txt"), "blocked");
  symlinkSync(resolve(h.cwd, "ordinary.txt"), resolve(h.cwd, "alias.key")); rejectsFile(() => h.prepare("alias.key"), "blocked");
});
test("empty and >50MB files are rejected before read; <=50MB accepted; image threshold is inclusive", t => {
  const h = files(t), empty = h.put("empty", ""), large = h.put("large");
  rejectsFile(() => h.prepare(empty), "empty");
  truncateSync(large, MAX_OUTBOUND_FILE_BYTES + 1); rejectsFile(() => h.prepare(large), "tooLarge");
  truncateSync(large, MAX_OUTBOUND_FILE_BYTES); assert.equal(h.prepare(large).data.byteLength, MAX_OUTBOUND_FILE_BYTES);
  const photo = h.put("big.jpg"); truncateSync(photo, MAX_OUTBOUND_PHOTO_BYTES);
  assert.equal(h.prepare(photo).kind, "photo"); truncateSync(photo, MAX_OUTBOUND_PHOTO_BYTES + 1);
  assert.equal(h.prepare(photo).kind, "document");
});

// Native named imports must follow the mocked builtin exports, and be restored before the next test.
function mockFs<K extends keyof typeof fs>(t: TestContext, key: K, implementation: typeof fs[K]) {
  t.mock.method(fs, key, implementation as never); syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
}
test("opened descriptor is fstat-checked, read directly and closed on success and read failure", t => {
  const h = files(t), path = h.put("file.txt"), originalRead = fs.readSync, originalClose = fs.closeSync;
  let seen: number | undefined, closed = 0, fail = false;
  mockFs(t, "readSync", ((fd: number, buffer: Buffer, offset: number, length: number, position: null) => {
    assert.equal(typeof fd, "number"); seen = fd;
    if (fail) throw new Error("/private/path token=DO_NOT_ECHO");
    return originalRead(fd, buffer, offset, length, position);
  }) as typeof fs.readSync);
  mockFs(t, "closeSync", ((fd: number) => { if (fd === seen) closed++; originalClose(fd); }) as typeof fs.closeSync);
  assert.equal(h.prepare(path).data.toString(), "file bytes"); assert.equal(closed, 1);
  fail = true; rejectsFile(() => h.prepare(path), "notAllowed"); assert.equal(closed, 2);
  assert.throws(() => fs.fstatSync(seen!));
});
for (const bytes of [0, MAX_OUTBOUND_FILE_BYTES + 1]) test("rechecks actual Buffer size after read: " + bytes, t => {
  const h = files(t); h.put("file");
  let read = 0;
  mockFs(t, "readSync", ((_fd: number, buffer: Buffer, offset: number, length: number) => {
    assert.ok(length <= 64 * 1024);
    const count = Math.min(length, bytes - read); buffer.fill(65, offset, offset + count); read += count; return count;
  }) as typeof fs.readSync);
  rejectsFile(() => h.prepare("file"), bytes ? "tooLarge" : "empty");
});
for (const replacement of ["symlink", "directory", "fifo", "regular", "parent-symlink"] as const)
  test("rejects file/ancestor replacement between validation and open: " + replacement, t => {
    const h = files(t), path = h.put("sub/file"), outside = h.put("../outside/file", "private");
    const open = fs.openSync;
    mockFs(t, "openSync", ((name: fs.PathLike, flags: number, mode?: fs.Mode) => {
      assert.ok(flags & fs.constants.O_NOFOLLOW); assert.ok(flags & fs.constants.O_NONBLOCK);
      if (replacement === "parent-symlink") {
        renameSync(dirname(path), dirname(path) + "-old"); symlinkSync(dirname(outside), dirname(path));
      } else {
        renameSync(path, path + "-old");
        if (replacement === "symlink") symlinkSync(outside, path);
        if (replacement === "directory") mkdirSync(path);
        if (replacement === "fifo") execFileSync("mkfifo", [path]);
        if (replacement === "regular") writeFileSync(path, "replacement");
      }
      return open(name, flags, mode);
    }) as typeof fs.openSync);
    rejectsFile(() => h.prepare(path), replacement === "directory" || replacement === "fifo" ? "notFile" : "notAllowed");
  });
test("post-open changes cannot make a descriptor upload a different path's contents", t => {
  const h = files(t), path = h.put("file.txt"), read = fs.readSync;
  let swapped = false;
  mockFs(t, "readSync", ((fd: number, buffer: Buffer, offset: number, length: number, position: null) => {
    if (!swapped) { swapped = true; unlinkSync(path); symlinkSync(h.put("../private", "DO_NOT_ECHO"), path); }
    return read(fd, buffer, offset, length, position);
  }) as typeof fs.readSync);
  assert.equal(h.prepare(path).data.toString(), "file bytes");
});

test("safe error labels and closed logs never retain URLs, paths, credentials, content or raw errors", t => {
  const h = files(t), output: string[] = [];
  t.mock.method(console, "log", (value: unknown) => { output.push(String(value)); });
  for (const raw of ["https://user:password@host/SECRET", "file:///host/private", h.cwd + "/token=SECRET.txt",
    h.cwd + "/sk-abcdefghijklmnopqrstuvwxyz.txt", h.cwd + "/sk-\x00abcdefghijklmnopqrstuvwxyz.txt",
    h.cwd + "/ｔｏｋｅｎ=SECRET.txt", h.cwd + "/123456:abcdefghijklmnopqrstuvwxyz.txt"]) {
    const error = new OutboundFileError("blocked", raw);
    assert.doesNotMatch(JSON.stringify(error), /SECRET|abcdefghijklmnopqrstuvwxyz|https:|file:|\/host/);
    assert.ok(!JSON.stringify(error).includes(h.cwd));
  }
  log("outbound_file_blocked", { ...({ path: h.cwd, filename: "SECRET", error: "token=SECRET", url: "https://private" } as {}) });
  assert.deepEqual(Object.keys(JSON.parse(output[0]!)).sort(), ["event", "time"]);
});

for (const extension of ["png", "JPG", "jpeg", "webp", "mp3", "m4a", "ogg", "wav", "flac", "aac", "pdf", "gif", "svg", "md", "csv", "zip", "txt"])
  test("extension routing sends a Buffer-backed InputFile with plain caption: " + extension, async t => {
    const h = files(t), file = prepareOutboundFile(h.put("file." + extension), { ...h.options, caption: "<>& caption" });
    const expected = /^(png|jpg|jpeg|webp)$/i.test(extension) ? "sendPhoto" : /^(mp3|m4a|ogg|wav|flac|aac)$/.test(extension) ? "sendAudio" : "sendDocument";
    const api = new Api(TEST_TOKEN), calls: string[] = [];
    api.config.use(async (_prev, method, payload) => {
      calls.push(method); const record = payload as unknown as Record<string, unknown>;
      const input = record.photo ?? record.audio ?? record.document;
      assert.ok(input instanceof InputFile); assert.equal(input.filename, file.filename);
      const data = await input.toRaw(); assert.ok(Buffer.isBuffer(data)); assert.equal(data, file.data);
      assert.equal(record.caption, "<>& caption"); assert.equal(record.parse_mode, undefined);
      return { ok: true, result: true } as Awaited<ReturnType<typeof _prev>>;
    });
    await sendOutboundFile(api, "1", file); assert.deepEqual(calls, [expected]);
  });
for (const kind of ["photo", "audio", "document"] as const) for (const status of [400, 403, 429])
  test(`media retry/fallback rules: ${kind}, ${status}`, async () => {
    const api = new Api(TEST_TOKEN), calls: string[] = [];
    api.config.use(async (_prev, method, payload) => {
      calls.push(method); assert.equal((payload as { caption?: string }).caption, undefined);
      if (calls.length === 1) return { ok: false, error_code: status, description: "PHOTO_INVALID_DIMENSIONS token=SECRET https://private",
        parameters: { retry_after: 0 } };
      return { ok: true, result: true } as Awaited<ReturnType<typeof _prev>>;
    });
    const operation = sendOutboundFile(api, "1", { kind, data: Buffer.from("bytes"), filename: "file" });
    const first = kind === "photo" ? "sendPhoto" : kind === "audio" ? "sendAudio" : "sendDocument";
    if (status === 403 || (kind === "document" && status === 400)) { await assert.rejects(operation); assert.deepEqual(calls, [first]); }
    else { await operation; assert.deepEqual(calls, [first, status === 429 ? first : "sendDocument"]); }
  });
test("document fallback is attempted once, not recursively", async () => {
  const api = new Api(TEST_TOKEN), calls: string[] = [];
  api.config.use(async (_prev, method) => { calls.push(method); return { ok: false, error_code: 400, description: "private" }; });
  await assert.rejects(sendOutboundFile(api, "1", { kind: "photo", data: Buffer.from("bytes"), filename: "file.png" }));
  assert.deepEqual(calls, ["sendPhoto", "sendDocument"]);
});

for (const locale of ["en", "zh"] as const) test("progress hides complete directives in previews and gives file-only completion: " + locale, async () => {
  const tracker = new TurnTracker(() => {}, () => {}), turn = tracker.register("s", 1);
  turn.currentSegmentText = "[[send-file: /private/file.txt]]";
  const rendered: string[] = [], requests: unknown[] = [];
  const renderer = new ProgressRenderer({ send: async value => { rendered.push(value); return 1; },
    edit: async (_, value) => { rendered.push(value); }, sendFiles: async (...args) => { requests.push(args); } }, turn, 60000, locale);
  renderer.flush(); await renderer["work"];
  assert.ok(rendered.every(value => !value.includes("send-file") && !value.includes("/private")));
  await renderer.finish(turn, "completed"); await renderer.finish(turn, "completed");
  assert.equal(rendered.at(-1), text(locale, "outboundCompleted", { count: 1 }));
  assert.deepEqual((requests[0] as unknown[]).slice(0, 2), [[{ rawPath: "/private/file.txt" }], 0]);
  assert.equal(requests.length, 1);
  const signal = (requests[0] as unknown[])[2] as AbortSignal;
  assert.equal(signal.aborted, false); await renderer.dispose(); assert.equal(signal.aborted, true);
});
for (const outcome of ["cancelled", "failed"] as const) test("progress never invokes sendFiles for " + outcome, async () => {
  const tracker = new TurnTracker(() => {}, () => {}), turn = tracker.register("s", 1);
  turn.currentSegmentText = "[[send-file: file.txt]]";
  const renderer = new ProgressRenderer({ send: async () => 1, edit: async () => {}, sendFiles: async () => { assert.fail("must not send"); } }, turn);
  await renderer.finish(turn, outcome);
});

test("manager uses owned session cwd even when unloaded, otherwise default cwd without starting a session", async t => {
  const h = setup(t); writeFileSync(resolve(h.cwd, "file"), "default"); writeFileSync(resolve(h.other, "file"), "active");
  assert.equal(h.manager.prepareOutboundFile("1", "file").data.toString(), "default"); assert.equal(h.launches(), 0);
  await h.manager.newSession("1", h.other); assert.equal(h.manager.outboundBaseCwd("1"), h.other);
  assert.equal(h.manager.prepareOutboundFile("1", "file").data.toString(), "active");
  await h.client.forceReset("test"); const launches = h.launches();
  assert.equal(h.manager.outboundBaseCwd("1"), h.other);
  assert.equal(h.manager.prepareOutboundFile("1", "file").data.toString(), "active");
  assert.equal(h.launches(), launches); assert.equal(h.manager.snapshot("1").loaded, false);
});
const mediaCalls = (h: ReturnType<typeof mockTelegram>) => h.calls.filter(c => ["sendMediaGroup", "sendPhoto", "sendAudio", "sendDocument"].includes(c.method));
async function finish(h: ReturnType<typeof mockTelegram>) {
  await h.client["request"]("test/finish", { sessionId: h.manager.snapshot("1").state.activeSessionId }).promise;
  await until(() => !h.manager.snapshot("1").turn);
}
test("Agent completed turn sends clean text then media, truncates, continues after blocked/send failures", async t => {
  const h = mockTelegram(t), logs: string[] = [];
  t.mock.method(console, "log", (value: unknown) => { logs.push(String(value)); });
  writeFileSync(resolve(h.cwd, "good.png"), "photo"); writeFileSync(resolve(h.cwd, "fail.txt"), "file"); writeFileSync(resolve(h.cwd, ".env"), "SECRET");
  h.ui.bot.api.config.use(async (prev, method, payload, signal) => {
    if (method === "sendDocument") throw new Error(h.cwd + " token=SECRET https://private");
    return prev(method, payload, signal);
  });
  await h.startHeldTurn();
  await emitUpdate(h, { sessionUpdate: "agent_message_chunk", content: { type: "text", text:
    "Ready\n[[send-file: .env]]\n[[send-file: fail.txt]]\n" + "[[send-file: good.png | <caption>]]\n".repeat(10) } });
  await finish(h);
  await until(() => h.calls.some(c => c.payload.text === text("zh", "outboundTruncated", { count: 2 })));
  const media = mediaCalls(h);
  assert.deepEqual(media.map(c => c.method), ["sendMediaGroup"]);
  assert.equal((media[0]!.payload.media as unknown[]).length, 8);
  const isFinalReady = (c: { method: string; payload: Record<string, unknown> }) =>
    c.method === "editMessageText" && /^Ready\n\n\n<i>⏱ /.test(String(c.payload.text));
  assert.ok(h.calls.some(isFinalReady));
  const finalIndex = h.calls.findIndex(isFinalReady);
  assert.ok(h.calls.findIndex(c => c.method === "sendMediaGroup") > finalIndex);
  assert.doesNotMatch(JSON.stringify(h.calls), /send-file|SECRET|https:\/\/private/);
  assert.ok(!JSON.stringify(h.calls).includes(h.cwd));
  assert.deepEqual(logs.map(line => JSON.parse(line).event), ["outbound_file_blocked", "telegram_error"]);
  assert.ok(logs.every(line => Object.keys(JSON.parse(line)).sort().join() === "event,time"));
  const prompts = h.sent.filter(f => f.method === "session/prompt");
  assert.deepEqual((prompts[0]!.params as { prompt: unknown }).prompt, [{ type: "text", text: "silent-hold" }]);
});
for (const outcome of ["cancelled", "failed"] as const) test("Telegram turn " + outcome + " cannot upload files", async t => {
  const h = mockTelegram(t); writeFileSync(resolve(h.cwd, "file.txt"), "file");
  await h.startHeldTurn();
  await emitUpdate(h, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "[[send-file: file.txt]]" } });
  if (outcome === "cancelled") await h.message("/cancel"); else await h.client.forceReset("offline-test");
  await h.ui.dispose(); assert.equal(mediaCalls(h).length, 0);
  assert.ok(h.events.some(e => e.kind === "turn-end" && e.outcome === outcome));
});
for (const locale of ["en", "zh"] as const) test("/send usage, successful pull and sanitized failures: " + locale, async t => {
  const h = mockTelegram(t, {}, "normal", { languageCode: locale });
  writeFileSync(resolve(h.cwd, "a b.txt"), "bytes");
  const userInput = t.mock.method(h.manager, "userInput");
  await h.message("/send"); assert.equal(h.calls.at(-1)?.payload.text, text(locale, "sendUsage"));
  await h.message("/send a b.txt | <>& caption | tail");
  assert.equal(mediaCalls(h).length, 1); assert.equal(mediaCalls(h)[0]?.payload.caption, "<>& caption | tail");
  for (const path of [resolve(h.cwd, "missing"), "https://private/token=SECRET", "/outside/token=SECRET"])
    await h.message("/send " + path);
  assert.ok(h.calls.some(c => c.payload.text === text(locale, "outboundError", { label: "missing", reason: text(locale, "outboundNotFound") })));
  assert.doesNotMatch(JSON.stringify(h.calls), /SECRET|https:|\/outside/); assert.ok(!JSON.stringify(h.calls).includes(h.cwd));
  assert.equal(userInput.mock.callCount(), 0); assert.equal(h.launches(), 0);
});
test("/send during a running turn preserves its silence deadline and automatic continuation", async t => {
  t.mock.method(Watch.prototype, "start", () => {});
  const h = mockTelegram(t, {}, "normal", { stallRecoveryEnabled: true, stallTimeoutMs: 1000, stallBackoffBaseMs: 0 });
  writeFileSync(resolve(h.cwd, "file.txt"), "bytes");
  const watch = h.manager["watch"]; let now = Date.now(); watch["now"] = () => now;
  await h.startHeldTurn();
  const turn = h.manager.snapshot("1").turn!, entry = watch["entries"].get(turn.sessionId)!, activity = entry.activity;
  now += 900; await h.message("/send file.txt"); await h.message("/send missing.txt"); await h.message("/send");
  assert.equal(entry.activity, activity); assert.equal(h.client.sessions.turns.values().next().value!.recovery!["stopped"], false); assert.equal(h.manager.snapshot("1").turn, turn);
  assert.equal(mediaCalls(h).length, 1); h.client.sessions.turns.get(turn.sessionId)!.recovery!.tick(Date.now() + 1100); assert.ok(h.sent.some(f => f.method === "session/cancel"));
  await until(() => h.events.filter(e => e.kind === "turn-end").length === 1);
  assert.deepEqual(h.events.filter(e => e.kind === "turn-end").map(e => e.outcome), ["completed"]);
});
test("unauthorized and non-private /send is ignored before reading files or contacting ACP/Telegram", async t => {
  const h = mockTelegram(t), prepare = t.mock.method(h.manager, "prepareOutboundFile");
  await h.message("/send /private", 2); await h.message("/send /private", 1, "group");
  assert.equal(prepare.mock.callCount(), 0); assert.equal(h.calls.length, 0); assert.equal(h.launches(), 0);
});

test("sendOutboundMediaGroup sends 2..10 photos with threadId, Buffer InputFiles, and plain captions", async () => {
  assert.equal(MAX_OUTBOUND_MEDIA_GROUP_ITEMS, 10);
  assert.equal(MAX_OUTBOUND_MEDIA_GROUP_BYTES, 45 * 1024 * 1024);
  const api = new Api(TEST_TOKEN);
  const calls: Array<{ method: string; payload: Record<string, unknown> }> = [];
  api.config.use(async (_prev, method, payload) => {
    calls.push({ method, payload: payload as unknown as Record<string, unknown> });
    return { ok: true, result: [] } as Awaited<ReturnType<typeof _prev>>;
  });
  await sendOutboundMediaGroup(api, "1:42", []);
  assert.equal(calls.length, 0);

  const single: OutboundFile = { kind: "photo", filename: "one.png", data: Buffer.from("one"), caption: "single" };
  await sendOutboundMediaGroup(api, "1:42", [single]);
  assert.deepEqual(calls.map(c => c.method), ["sendPhoto"]);
  assert.equal(calls[0]!.payload.message_thread_id, 42);

  calls.length = 0;
  const photos: OutboundFile[] = [
    { kind: "photo", filename: "a.png", data: Buffer.from("alpha"), caption: "<>& first" },
    { kind: "photo", filename: "b.jpg", data: Buffer.from("beta") },
    { kind: "photo", filename: "c.webp", data: Buffer.from("gamma"), caption: "third" },
  ];
  await sendOutboundMediaGroup(api, "1:42", photos);
  assert.deepEqual(calls.map(c => c.method), ["sendMediaGroup"]);
  assert.equal(calls[0]!.payload.message_thread_id, 42);
  const media = calls[0]!.payload.media as Array<{ type: string; media: unknown; caption?: string; parse_mode?: string }>;
  assert.equal(media.length, 3);
  for (let i = 0; i < photos.length; i++) {
    assert.equal(media[i]!.type, "photo");
    assert.ok(media[i]!.media instanceof InputFile);
    assert.equal((media[i]!.media as InputFile).filename, photos[i]!.filename);
    assert.equal(await (media[i]!.media as InputFile).toRaw(), photos[i]!.data);
    assert.equal(media[i]!.caption, photos[i]!.caption);
    assert.equal(media[i]!.parse_mode, undefined);
  }
});

test("sendOutboundMediaGroup retries 429, falls back on 400 per-photo, and never falls back on 403 or thread-not-found", async () => {
  const photos: OutboundFile[] = [
    { kind: "photo", filename: "good.png", data: Buffer.from("good") },
    { kind: "photo", filename: "tall.png", data: Buffer.from("tall") },
    { kind: "photo", filename: "blocked.png", data: Buffer.from("blocked") },
  ];

  // 429 retry reconstructs fresh InputFiles and succeeds without falling back.
  {
    const api = new Api(TEST_TOKEN);
    const calls: string[] = [];
    const seenInputs: InputFile[] = [];
    api.config.use(async (_prev, method, payload) => {
      calls.push(method);
      const media = (payload as unknown as { media?: Array<{ media: InputFile }> }).media;
      if (media?.[0]?.media) seenInputs.push(media[0].media);
      if (calls.length === 1) return { ok: false, error_code: 429, description: "rate limit", parameters: { retry_after: 0 } };
      return { ok: true, result: [] } as Awaited<ReturnType<typeof _prev>>;
    });
    await sendOutboundMediaGroup(api, "1", photos.slice(0, 2));
    assert.deepEqual(calls, ["sendMediaGroup", "sendMediaGroup"]);
    assert.equal(seenInputs.length, 2);
    assert.notEqual(seenInputs[0], seenInputs[1]);
  }

  // 400 falls back to per-photo sendOutboundFile (bad photo falls back to sendDocument, 403 reports via callback and continues).
  {
    const api = new Api(TEST_TOKEN);
    const calls: Array<{ method: string; name?: string }> = [];
    const fallbackErrors: Array<{ filename: string; index: number }> = [];
    api.config.use(async (_prev, method, payload) => {
      const record = payload as unknown as Record<string, unknown>;
      const input = (record.photo ?? record.document) as InputFile | undefined;
      calls.push({ method, name: input?.filename });
      if (method === "sendMediaGroup") return { ok: false, error_code: 400, description: "PHOTO_INVALID_DIMENSIONS" };
      if (method === "sendPhoto" && input?.filename === "tall.png") return { ok: false, error_code: 400, description: "PHOTO_INVALID_DIMENSIONS" };
      if (method === "sendPhoto" && input?.filename === "blocked.png") return { ok: false, error_code: 403, description: "forbidden" };
      return { ok: true, result: true } as Awaited<ReturnType<typeof _prev>>;
    });
    await sendOutboundMediaGroup(api, "1", photos, undefined, (file, index) => {
      fallbackErrors.push({ filename: file.filename, index });
    });
    assert.deepEqual(calls, [
      { method: "sendMediaGroup", name: undefined },
      { method: "sendPhoto", name: "good.png" },
      { method: "sendPhoto", name: "tall.png" },
      { method: "sendDocument", name: "tall.png" },
      { method: "sendPhoto", name: "blocked.png" },
    ]);
    assert.deepEqual(fallbackErrors, [{ filename: "blocked.png", index: 2 }]);
  }

  // 403 and thread-not-found throw immediately without per-photo fallback.
  for (const failure of [
    { error_code: 403, description: "bot was blocked" },
    { error_code: 400, description: "Bad Request: message thread not found" },
  ]) {
    const api = new Api(TEST_TOKEN);
    const calls: string[] = [];
    api.config.use(async (_prev, method) => {
      calls.push(method);
      return { ok: false, ...failure };
    });
    await assert.rejects(sendOutboundMediaGroup(api, "1:9", photos.slice(0, 2)));
    assert.deepEqual(calls, ["sendMediaGroup"]);
  }

  // Pre-aborted signal makes zero Telegram API calls.
  {
    const api = new Api(TEST_TOKEN);
    const controller = new AbortController();
    controller.abort();
    const calls: string[] = [];
    api.config.use(async (_prev, method) => {
      calls.push(method);
      return { ok: true, result: [] } as Awaited<ReturnType<typeof _prev>>;
    });
    await assert.rejects(sendOutboundMediaGroup(api, "1", photos, controller.signal));
    assert.deepEqual(calls, []);
  }

  // Abort during 429 retry wait stops immediately without retrying.
  {
    const api = new Api(TEST_TOKEN);
    const controller = new AbortController();
    const calls: string[] = [];
    api.config.use(async (_prev, method) => {
      calls.push(method);
      setImmediate(() => controller.abort());
      return { ok: false, error_code: 429, description: "rate limit", parameters: { retry_after: 3600 } };
    });
    await assert.rejects(sendOutboundMediaGroup(api, "1", photos.slice(0, 2), controller.signal), { name: "AbortError" });
    assert.deepEqual(calls, ["sendMediaGroup"]);
  }

  // Abort stops mid-fallback after the first photo completes.
  {
    const api = new Api(TEST_TOKEN);
    const controller = new AbortController();
    const calls: string[] = [];
    api.config.use(async (_prev, method) => {
      calls.push(method);
      if (method === "sendMediaGroup") return { ok: false, error_code: 400, description: "bad photo" };
      controller.abort();
      return { ok: true, result: true } as Awaited<ReturnType<typeof _prev>>;
    });
    await assert.rejects(sendOutboundMediaGroup(api, "1", photos, controller.signal));
    assert.deepEqual(calls, ["sendMediaGroup", "sendPhoto"]);
  }

  // onFallbackError returning "stop" terminates fallback cleanly without synthetic exceptions.
  {
    const api = new Api(TEST_TOKEN);
    const calls: string[] = [];
    api.config.use(async (_prev, method) => {
      calls.push(method);
      if (method === "sendMediaGroup") return { ok: false, error_code: 400, description: "bad photo" };
      return { ok: false, error_code: 403, description: "forbidden" };
    });
    const outcome = await sendOutboundMediaGroup(api, "1", photos, undefined, () => "stop");
    assert.equal(outcome, "stop");
    assert.deepEqual(calls, ["sendMediaGroup", "sendPhoto"]);
  }
});

test("pending album flushes before prepareOutboundFile failures and enforces 10-photo / 11-photo boundaries", async t => {
  const h = mockTelegram(t);
  for (let i = 1; i <= 11; i++) writeFileSync(resolve(h.cwd, `shot${i}.png`), `shot-${i}`);

  // Pending album directly followed by a missing file flushes album(A,B) -> error -> album(C,D).
  await h.startHeldTurn();
  await emitUpdate(h, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: [
    "Split around missing",
    "[[send-file: shot1.png]]",
    "[[send-file: shot2.png]]",
    "[[send-file: absent.png]]",
    "[[send-file: shot3.png]]",
    "[[send-file: shot4.png]]",
  ].join("\n") } });
  await finish(h);
  await until(() => mediaCalls(h).length === 2 && h.ui.outputQueueStats().pending === 0 && h.ui.outputQueueStats().deliveries === 0);

  const albumNames = mediaCalls(h).map(c => (c.payload.media as Array<{ media: InputFile }>).map(m => m.media.filename));
  assert.deepEqual(albumNames, [["shot1.png", "shot2.png"], ["shot3.png", "shot4.png"]]);
  const firstAlbumIdx = h.calls.findIndex(c => c.method === "sendMediaGroup");
  const missingNoticeIdx = h.calls.findIndex(c => c.method === "sendMessage" && c.payload.text === text("zh", "outboundError", {
    label: "absent.png", reason: text("zh", "outboundNotFound"),
  }));
  const secondAlbumIdx = h.calls.findLastIndex(c => c.method === "sendMediaGroup");
  assert.ok(firstAlbumIdx >= 0 && firstAlbumIdx < missingNoticeIdx && missingNoticeIdx < secondAlbumIdx);

  // Exactly 10 photos form a single album with no truncation notice.
  h.calls.length = 0;
  await h.startHeldTurn();
  await emitUpdate(h, { sessionUpdate: "agent_message_chunk", content: { type: "text", text:
    "Ten\n" + Array.from({ length: 10 }, (_, i) => `[[send-file: shot${i + 1}.png]]`).join("\n") } });
  await finish(h);
  await until(() => mediaCalls(h).length === 1 && h.ui.outputQueueStats().pending === 0 && h.ui.outputQueueStats().deliveries === 0);
  assert.deepEqual(mediaCalls(h).map(c => c.method), ["sendMediaGroup"]);
  assert.equal((mediaCalls(h)[0]!.payload.media as unknown[]).length, 10);
  assert.equal(h.calls.some(c => c.payload.text === text("zh", "outboundTruncated", { count: 1 })), false);

  // 11 photos send 10 in one album and emit a truncation notice for the 11th.
  h.calls.length = 0;
  await h.startHeldTurn();
  await emitUpdate(h, { sessionUpdate: "agent_message_chunk", content: { type: "text", text:
    "Eleven\n" + Array.from({ length: 11 }, (_, i) => `[[send-file: shot${i + 1}.png]]`).join("\n") } });
  await finish(h);
  await until(() => h.calls.some(c => c.payload.text === text("zh", "outboundTruncated", { count: 1 }))
    && h.ui.outputQueueStats().pending === 0 && h.ui.outputQueueStats().deliveries === 0);
  assert.deepEqual(mediaCalls(h).map(c => c.method), ["sendMediaGroup"]);
  assert.equal((mediaCalls(h)[0]!.payload.media as unknown[]).length, 10);
});

test("mixed media preserves exact order and flushes albums around docs, audio, and blocked/missing files", async t => {
  const h = mockTelegram(t);
  for (const name of ["p1.png", "p2.jpg", "p3.webp", "p4.png", "p5.png"]) writeFileSync(resolve(h.cwd, name), name);
  writeFileSync(resolve(h.cwd, "doc.pdf"), "pdf");
  writeFileSync(resolve(h.cwd, "clip.mp3"), "mp3");
  writeFileSync(resolve(h.cwd, ".env"), "SECRET=1");

  await h.startHeldTurn();
  await emitUpdate(h, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: [
    "Mixed deliverables",
    "[[send-file: p1.png | first]]",
    "[[send-file: p2.jpg | second]]",
    "[[send-file: doc.pdf]]",
    "[[send-file: p3.webp]]",
    "[[send-file: clip.mp3]]",
    "[[send-file: .env]]",
    "[[send-file: missing.png]]",
    "[[send-file: p4.png]]",
    "[[send-file: p5.png]]",
  ].join("\n") } });
  await finish(h);
  await until(() => mediaCalls(h).length === 5);

  const summary = mediaCalls(h).map(c => c.method === "sendMediaGroup"
    ? `album:${(c.payload.media as Array<{ media: InputFile }>).map(m => m.media.filename).join("+")}`
    : `${c.method}:${((c.payload.photo ?? c.payload.audio ?? c.payload.document) as InputFile).filename}`);
  assert.deepEqual(summary, [
    "album:p1.png+p2.jpg",
    "sendDocument:doc.pdf",
    "sendPhoto:p3.webp",
    "sendAudio:clip.mp3",
    "album:p4.png+p5.png",
  ]);
  const blockedIndex = h.calls.findIndex(c => c.method === "sendMessage" && c.payload.text === text("zh", "outboundError", {
    label: safeOutboundFilename(".env"), reason: text("zh", "outboundBlocked"),
  }));
  const missingIndex = h.calls.findIndex(c => c.method === "sendMessage" && c.payload.text === text("zh", "outboundError", {
    label: "missing.png", reason: text("zh", "outboundNotFound"),
  }));
  const audioIndex = h.calls.findIndex(c => c.method === "sendAudio");
  const lastAlbumIndex = h.calls.findLastIndex(c => c.method === "sendMediaGroup");
  assert.ok(audioIndex < blockedIndex && blockedIndex < missingIndex && missingIndex < lastAlbumIndex);
});

test("consecutive photos account for multipart overhead and split into multiple albums above 45 MB", async t => {
  const h = mockTelegram(t);
  const tenMb = Buffer.alloc(MAX_OUTBOUND_PHOTO_BYTES, 0x61);
  const fiveMb = Buffer.alloc(5 * 1024 * 1024, 0x62);
  const nineMb = Buffer.alloc(9 * 1024 * 1024, 0x63);
  for (let i = 1; i <= 4; i++) writeFileSync(resolve(h.cwd, `exact${i}.png`), tenMb);
  writeFileSync(resolve(h.cwd, "exact5.png"), fiveMb);
  for (let i = 1; i <= 6; i++) writeFileSync(resolve(h.cwd, `nine${i}.png`), nineMb);

  const sampleBytes = estimateOutboundMediaGroupItemBytes({ data: fiveMb, filename: "exact5.png", caption: "中文说明".repeat(50) });
  assert.ok(sampleBytes > fiveMb.byteLength + OUTBOUND_MEDIA_GROUP_ITEM_OVERHEAD_BYTES);
  assert.ok(OUTBOUND_MEDIA_GROUP_BASE_OVERHEAD_BYTES >= 1024);
  const plainCaptionBytes = estimateOutboundMediaGroupItemBytes({ data: Buffer.alloc(1), filename: "q.png", caption: "a".repeat(MAX_CAPTION_LENGTH) });
  const escapedCaptionBytes = estimateOutboundMediaGroupItemBytes({ data: Buffer.alloc(1), filename: "q.png", caption: '"'.repeat(MAX_CAPTION_LENGTH) });
  assert.equal(escapedCaptionBytes - plainCaptionBytes, MAX_CAPTION_LENGTH);

  // JSON-escaped captions (1024 quotes) push 5 x (9 MiB - 1800 B) past the 45 MiB budget and force a split.
  const nearNineMb = Buffer.alloc(9 * 1024 * 1024 - 1800, 0x64);
  for (let i = 1; i <= 5; i++) writeFileSync(resolve(h.cwd, `esc${i}.png`), nearNineMb);
  const quoteCaption = '"'.repeat(MAX_CAPTION_LENGTH);
  await h.startHeldTurn();
  await emitUpdate(h, { sessionUpdate: "agent_message_chunk", content: { type: "text", text:
    "Escaped captions\n" + [1, 2, 3, 4, 5].map(i => `[[send-file: esc${i}.png | ${quoteCaption}]]`).join("\n") } });
  await finish(h);
  await until(() => mediaCalls(h).length === 2 && h.ui.outputQueueStats().pending === 0 && h.ui.outputQueueStats().deliveries === 0);
  assert.deepEqual(mediaCalls(h).map(c => c.method), ["sendMediaGroup", "sendPhoto"]);
  assert.equal((mediaCalls(h)[0]!.payload.media as unknown[]).length, 4);
  h.calls.length = 0;

  // Raw bytes equal exactly 45 MiB (10+10+10+10+5), but multipart overhead + Chinese caption pushes the 5th photo into a second batch.
  const zhCaption = "中文长配文测试".repeat(30);
  await h.startHeldTurn();
  await emitUpdate(h, { sessionUpdate: "agent_message_chunk", content: { type: "text", text:
    "Exact raw 45MiB\n" + [1, 2, 3, 4, 5].map(i => `[[send-file: exact${i}.png | ${zhCaption}]]`).join("\n") } });
  await finish(h);
  await until(() => mediaCalls(h).length === 2 && h.ui.outputQueueStats().pending === 0 && h.ui.outputQueueStats().deliveries === 0);

  const exactCalls = mediaCalls(h);
  assert.deepEqual(exactCalls.map(c => c.method), ["sendMediaGroup", "sendPhoto"]);
  assert.deepEqual(
    (exactCalls[0]!.payload.media as Array<{ media: InputFile }>).map(m => m.media.filename),
    ["exact1.png", "exact2.png", "exact3.png", "exact4.png"],
  );
  assert.equal((exactCalls[1]!.payload.photo as InputFile).filename, "exact5.png");

  // 6 x 9 MiB photos split into two full albums (4 + 2).
  h.calls.length = 0;
  await h.startHeldTurn();
  await emitUpdate(h, { sessionUpdate: "agent_message_chunk", content: { type: "text", text:
    "Two albums\n" + [1, 2, 3, 4, 5, 6].map(i => `[[send-file: nine${i}.png]]`).join("\n") } });
  await finish(h);
  await until(() => mediaCalls(h).length === 2 && h.ui.outputQueueStats().pending === 0 && h.ui.outputQueueStats().deliveries === 0);

  const albumCalls = mediaCalls(h);
  assert.deepEqual(albumCalls.map(c => c.method), ["sendMediaGroup", "sendMediaGroup"]);
  assert.deepEqual(
    albumCalls.map(c => (c.payload.media as Array<{ media: InputFile }>).map(m => m.media.filename)),
    [["nine1.png", "nine2.png", "nine3.png", "nine4.png"], ["nine5.png", "nine6.png"]],
  );
});

test("bot media-group 400 falls back per-photo while 403 reports error and continues remaining files", async t => {
  const h = mockTelegram(t);
  for (const name of ["ok.png", "tall.png", "p3.png", "p4.png"]) writeFileSync(resolve(h.cwd, name), name);
  writeFileSync(resolve(h.cwd, "after.txt"), "after");

  let groupCalls = 0;
  h.ui.bot.api.config.use(async (prev, method, payload, signal) => {
    const record = payload as unknown as Record<string, unknown>;
    if (method === "sendMediaGroup") {
      groupCalls++;
      if (groupCalls === 1) return { ok: false, error_code: 400, description: "PHOTO_INVALID_DIMENSIONS" } as Awaited<ReturnType<typeof prev>>;
      return { ok: false, error_code: 403, description: "forbidden token=SECRET" } as Awaited<ReturnType<typeof prev>>;
    }
    if (method === "sendPhoto" && (record.photo as InputFile | undefined)?.filename === "tall.png") {
      return { ok: false, error_code: 400, description: "PHOTO_INVALID_DIMENSIONS" } as Awaited<ReturnType<typeof prev>>;
    }
    return prev(method, payload, signal);
  });

  await h.startHeldTurn();
  await emitUpdate(h, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: [
    "Fallback check",
    "[[send-file: ok.png]]",
    "[[send-file: tall.png]]",
    "[[send-file: after.txt]]",
    "[[send-file: p3.png]]",
    "[[send-file: p4.png]]",
  ].join("\n") } });
  await finish(h);
  await until(() => h.calls.some(c => c.method === "sendMessage" && String(c.payload.text).includes("p3.png, p4.png")));

  assert.deepEqual(mediaCalls(h).map(c => c.method), [
    "sendPhoto",     // ok.png from first album fallback
    "sendDocument",  // tall.png from first album fallback (after sendPhoto 400)
    "sendDocument",  // after.txt
  ]);
  assert.equal(groupCalls, 2);
  assert.doesNotMatch(JSON.stringify(h.calls), /SECRET/);
});

test("media-group thread-not-found stops without falling back or sending remaining files", async t => {
  const deleted = { error_code: 400, description: "Bad Request: message thread not found" };
  const h = mockTelegram(t, {}, "phase2", {
    api: async method => {
      if (method === "sendMediaGroup") throw deleted;
      return undefined;
    },
  });
  writeFileSync(resolve(h.cwd, "a.png"), "a");
  writeFileSync(resolve(h.cwd, "b.png"), "b");
  writeFileSync(resolve(h.cwd, "c.txt"), "c");

  await h.startHeldTurn("silent-hold", 10);
  await emitUpdate(h, { sessionUpdate: "agent_message_chunk", content: { type: "text", text:
    "Topic album\n[[send-file: a.png]]\n[[send-file: b.png]]\n[[send-file: c.txt]]" } }, "1:10");
  await h.client["request"]("test/finish", { sessionId: h.manager.snapshot("1:10").state.activeSessionId }).promise;
  await until(() => !h.manager.snapshot("1:10").turn);
  await until(() => h.calls.some(c => c.method === "sendMediaGroup")
    && h.ui.outputQueueStats().pending === 0 && h.ui.outputQueueStats().deliveries === 0);

  assert.deepEqual(mediaCalls(h).map(c => c.method), ["sendMediaGroup"]);
  assert.equal(h.calls.some(c => c.method === "sendPhoto" || c.method === "sendDocument"), false);
});

test("cron strict delivery handles album 403, thread-not-found, and partial 400-fallback 403 without archiving history", async t => {
  for (const scenario of ["album-403", "album-thread-not-found", "fallback-403"] as const) {
    const h = mockTelegram(t, {}, "normal", {
      api: async (method, record) => {
        if (method === "sendMediaGroup") {
          if (scenario === "album-403") throw { error_code: 403, description: "forbidden" };
          if (scenario === "album-thread-not-found") throw { error_code: 400, description: "Bad Request: message thread not found" };
          throw { error_code: 400, description: "PHOTO_INVALID_DIMENSIONS" };
        }
        if (scenario === "fallback-403" && method === "sendPhoto" && (record.photo as InputFile | undefined)?.filename === "b.png") {
          throw { error_code: 403, description: "forbidden" };
        }
        return undefined;
      },
    });
    for (const name of ["a.png", "b.png", "c.png"]) writeFileSync(resolve(h.cwd, name), name);
    writeFileSync(resolve(h.cwd, "after.txt"), "after");
    const job: CronJob = {
      id: "album-job", name: "Album Job", prompt: "check", enabled: true, everyMinutes: 1,
      mode: "full", heartbeat: false, timeoutSeconds: 300, chatId: 1, threadId: 22, cwd: h.cwd,
    };
    const outcome = await h.ui.deliverScheduledResult(job, {
      status: "ok",
      text: "Album report\n[[send-file: a.png]]\n[[send-file: b.png]]\n[[send-file: c.png]]\n[[send-file: after.txt]]",
      cwd: h.cwd, sessionId: "isolated", durationMs: 1,
    }, { source: "scheduled", signal: new AbortController().signal });

    assert.equal(outcome, scenario === "album-thread-not-found" ? "topic_not_found" : "error");
    assert.equal(existsSync(resolve(h.cwd, "history")), false);
    if (scenario === "album-thread-not-found") {
      assert.deepEqual(mediaCalls(h).map(c => c.method), ["sendMediaGroup"]);
    } else if (scenario === "fallback-403") {
      // a.png succeeds, b.png fails 403, c.png and after.txt still deliver, yet strictTopic marks cron delivery failed.
      assert.deepEqual(mediaCalls(h).map(c => c.method), ["sendMediaGroup", "sendPhoto", "sendPhoto", "sendPhoto", "sendDocument"]);
    }
  }
});

test("topic deletion mid-album-fallback stops remaining photos and files", async t => {
  const deleted = { error_code: 400, description: "Bad Request: message thread not found" };
  let photoAttempts = 0;
  const h = mockTelegram(t, {}, "phase2", {
    api: async method => {
      if (method === "sendMediaGroup") throw { error_code: 400, description: "PHOTO_INVALID_DIMENSIONS" };
      if (method === "sendPhoto") {
        photoAttempts++;
        if (photoAttempts === 2) throw deleted;
      }
      return undefined;
    },
  });
  for (const name of ["p1.png", "p2.png", "p3.png"]) writeFileSync(resolve(h.cwd, name), name);
  writeFileSync(resolve(h.cwd, "tail.txt"), "tail");

  await h.startHeldTurn("silent-hold", 15);
  await emitUpdate(h, { sessionUpdate: "agent_message_chunk", content: { type: "text", text:
    "Mid fallback delete\n[[send-file: p1.png]]\n[[send-file: p2.png]]\n[[send-file: p3.png]]\n[[send-file: tail.txt]]" } }, "1:15");
  await h.client["request"]("test/finish", { sessionId: h.manager.snapshot("1:15").state.activeSessionId }).promise;
  await until(() => !h.manager.snapshot("1:15").turn);
  await until(() => photoAttempts === 2 && h.ui.outputQueueStats().pending === 0 && h.ui.outputQueueStats().deliveries === 0);

  assert.deepEqual(mediaCalls(h).map(c => c.method), ["sendMediaGroup", "sendPhoto", "sendPhoto"]);
  assert.equal(h.calls.some(c => c.method === "sendDocument"), false);
});
