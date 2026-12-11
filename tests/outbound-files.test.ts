import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs, { mkdirSync, writeFileSync, symlinkSync, truncateSync, renameSync, unlinkSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { Api, InputFile } from "grammy";
import { extractOutboundFiles, parseOutboundRequest, prepareOutboundFile, OutboundFileError, safeOutboundFilename,
  MAX_OUTBOUND_FILE_BYTES, MAX_OUTBOUND_PHOTO_BYTES, MAX_OUTBOUND_FILES_PER_TURN, MAX_CAPTION_LENGTH,
  type OutboundFileErrorCode } from "../src/bridge/outbound-files.js";
import { sendOutboundFile } from "../src/telegram/outbound.js";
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
const mediaCalls = (h: ReturnType<typeof mockTelegram>) => h.calls.filter(c => ["sendPhoto", "sendAudio", "sendDocument"].includes(c.method));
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
  await h.message("silent-hold");
  await emitUpdate(h, { sessionUpdate: "agent_message_chunk", content: { type: "text", text:
    "Ready\n[[send-file: .env]]\n[[send-file: fail.txt]]\n" + "[[send-file: good.png | <caption>]]\n".repeat(10) } });
  await finish(h);
  await until(() => h.calls.some(c => c.payload.text === text("zh", "outboundTruncated", { count: 2 })));
  assert.equal(mediaCalls(h).length, 8);
  assert.ok(h.calls.some(c => c.method === "editMessageText" && c.payload.text === "Ready\n"));
  const finalIndex = h.calls.findIndex(c => c.method === "editMessageText" && c.payload.text === "Ready\n");
  assert.ok(h.calls.findIndex(c => c.method === "sendPhoto") > finalIndex);
  assert.doesNotMatch(JSON.stringify(h.calls), /send-file|SECRET|https:\/\/private/);
  assert.ok(!JSON.stringify(h.calls).includes(h.cwd));
  assert.deepEqual(logs.map(line => JSON.parse(line).event), ["outbound_file_blocked", "telegram_error"]);
  assert.ok(logs.every(line => Object.keys(JSON.parse(line)).sort().join() === "event,time"));
  const prompts = h.sent.filter(f => f.method === "session/prompt");
  assert.deepEqual((prompts[0]!.params as { prompt: unknown }).prompt, [{ type: "text", text: "silent-hold" }]);
});
for (const outcome of ["cancelled", "failed"] as const) test("Telegram turn " + outcome + " cannot upload files", async t => {
  const h = mockTelegram(t); writeFileSync(resolve(h.cwd, "file.txt"), "file");
  await h.message("silent-hold");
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
  await h.message("silent-hold");
  const turn = h.manager.snapshot("1").turn!, entry = watch["entries"].get(turn.sessionId)!, activity = entry.activity;
  now += 900; await h.message("/send file.txt"); await h.message("/send missing.txt"); await h.message("/send");
  assert.equal(entry.activity, activity); assert.equal(entry.recoverySuspended, false); assert.equal(h.manager.snapshot("1").turn, turn);
  assert.equal(mediaCalls(h).length, 1); now += 100; watch.tick(); assert.equal(turn.canceling, true);
  await until(() => h.events.filter(e => e.kind === "turn-end").length === 2);
  assert.deepEqual(h.events.filter(e => e.kind === "turn-end").map(e => e.outcome), ["cancelled", "completed"]);
});
test("unauthorized and non-private /send is ignored before reading files or contacting ACP/Telegram", async t => {
  const h = mockTelegram(t), prepare = t.mock.method(h.manager, "prepareOutboundFile");
  await h.message("/send /private", 2); await h.message("/send /private", 1, "group");
  assert.equal(prepare.mock.callCount(), 0); assert.equal(h.calls.length, 0); assert.equal(h.launches(), 0);
});
