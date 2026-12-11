import { t as translate } from "../src/i18n.js";
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync, symlinkSync } from "node:fs";
import { basename, resolve } from "node:path";
import { downloadAttachment, imagePrompt, MAX_ATTACHMENT_BYTES, ATTACHMENT_TOO_LARGE, ATTACHMENT_DOWNLOAD_FAILED } from "../src/telegram/attachments.js";
import { sanitizeFilename, UPLOAD_FAILED } from "../src/bridge/uploads.js";
import type { PromptContentBlock } from "../src/backend/types.js";
import { mockTelegram, TEST_TOKEN } from "./telegram-helpers.js";
import { until } from "./helpers.js";

const promptBlocks = (h: ReturnType<typeof mockTelegram>) => h.sent.filter(f => f.method === "session/prompt")
  .map(f => (f.params as { prompt: PromptContentBlock[] }).prompt);
test("photo selects highest resolution, downloads safely and sends base64 image plus caption", async t => {
  const bytes = Buffer.from([0xff, 0xd8, 0xff, 0x01]);
  let requested = "", options: RequestInit | undefined;
  const h = mockTelegram(t, { fetch: async (url, init) => { requested = String(url); options = init; return new Response(new Uint8Array(bytes)); } });
  h.files.set("large", { file_path: "photos/large.jpg", file_size: bytes.length });
  await h.media({ photo: [
    { file_id: "large", file_unique_id: "l", width: 1024, height: 1024, file_size: 4 },
    { file_id: "small", file_unique_id: "s", width: 64, height: 64, file_size: 2 },
  ], caption: "识别这张图" });
  assert.ok(requested.endsWith("/photos/large.jpg")); assert.equal(options?.redirect, "error"); assert.ok(options?.signal);
  assert.deepEqual(promptBlocks(h)[0], [{ type: "image", data: bytes.toString("base64"), mimeType: "image/jpeg" }, { type: "text", text: "识别这张图" }]);
  assert.ok(!JSON.stringify(h.calls).includes(TEST_TOKEN));
  assert.equal(h.calls.find(c => c.method === "getFile")?.payload.file_id, "large");
});
for (const mimeType of ["image/png", "image/jpeg", "image/webp", "image/gif"]) test("image document is forwarded as image: " + mimeType, async t => {
  const h = mockTelegram(t, { fetch: async () => new Response(new Uint8Array([1, 2, 3])) });
  h.files.set("img", { file_path: "documents/image.bin" });
  await h.media({ document: { file_id: "img", file_unique_id: "i", mime_type: mimeType, file_name: "image.bin" } });
  assert.deepEqual(promptBlocks(h)[0], imagePrompt(Buffer.from([1, 2, 3]), mimeType, undefined, "zh"));
  assert.ok(!readdirSync(h.cwd).includes(".telegram-uploads"));
});
test("document uses active session cwd, sanitizes traversal names, saves 0600, and prompts with path metadata", async t => {
  const bytes = Buffer.from("private CSV content\n1,2,3");
  const h = mockTelegram(t, { fetch: async () => new Response(new Uint8Array(bytes)) });
  await h.manager.ensureSession("1"); await h.manager.setCwd("1", h.other);
  h.files.set("doc", { file_path: "documents/source.csv", file_size: bytes.length });
  for (let i = 0; i < 2; i++) await h.media({ document: {
    file_id: "doc", file_unique_id: "d", mime_type: "text/csv", file_name: "../../..\\evil..csv\u0000",
  }, caption: "分析数据" });
  const directory = resolve(h.cwd, ".telegram-uploads"), names = readdirSync(directory);
  assert.equal(names.length, 2);
  assert.ok(names.every(name => !name.includes("..") && /^\d+-/.test(name) && basename(name) === name));
  for (const name of names) {
    const file = resolve(directory, name);
    assert.equal(statSync(file).mode & 0o777, 0o600); assert.deepEqual(readFileSync(file), bytes);
  }
  assert.equal(statSync(directory).mode & 0o777, 0o700);
  assert.ok(!readdirSync(h.other).includes(".telegram-uploads"));
  const blocks = promptBlocks(h);
  assert.equal(blocks.length, 2);
  for (const content of blocks) {
    assert.equal(content[0]?.type, "text");
    const text = (content[0] as { text: string }).text;
    assert.ok(text.includes("分析数据")); assert.ok(text.includes("MIME：text/csv")); assert.ok(text.includes("字节数：" + bytes.length));
    assert.ok(text.includes(directory)); assert.ok(!text.includes("private CSV content"));
  }
  await until(() => !h.manager.snapshot("1").turn);
});
test("metadata >10MB is rejected before getFile, download or session creation", async t => {
  let fetched = false;
  const h = mockTelegram(t, { fetch: async () => { fetched = true; return new Response(""); } });
  await h.media({ document: { file_id: "large", file_unique_id: "l", file_size: MAX_ATTACHMENT_BYTES + 1 } });
  assert.equal(fetched, false); assert.equal(h.launches(), 0);
  assert.ok(!h.calls.some(c => c.method === "getFile"));
  assert.ok(h.calls.some(c => c.payload.text === translate("zh", ATTACHMENT_TOO_LARGE)));
});
test("download limit is enforced on getFile metadata, Content-Length and actual streamed bytes", async () => {
  const source = { fileId: "id", image: true, mimeType: "image/png" };
  await assert.rejects(downloadAttachment(TEST_TOKEN, source, {
    getFile: async () => ({ file_path: "file", file_size: MAX_ATTACHMENT_BYTES + 1 }),
    fetch: async () => { assert.fail("must not download"); },
  }), { name: "AttachmentError", code: ATTACHMENT_TOO_LARGE });
  await assert.rejects(downloadAttachment(TEST_TOKEN, source, {
    getFile: async () => ({ file_path: "file" }), fetch: async () => new Response("", { headers: { "content-length": String(MAX_ATTACHMENT_BYTES + 1) } }),
  }), { name: "AttachmentError", code: ATTACHMENT_TOO_LARGE });
  let cancelled = false;
  await assert.rejects(downloadAttachment(TEST_TOKEN, source, {
    getFile: async () => ({ file_path: "file" }), fetch: async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new Uint8Array(MAX_ATTACHMENT_BYTES)); controller.enqueue(new Uint8Array([1])); },
      cancel() { cancelled = true; },
    })),
  }), { name: "AttachmentError", code: ATTACHMENT_TOO_LARGE });
  assert.equal(cancelled, true);
});
test("download errors never disclose token-bearing URLs in chat or logs", async t => {
  const lines: string[] = [];
  t.mock.method(console, "log", (...args: unknown[]) => { lines.push(args.join(" ")); });
  const h = mockTelegram(t, { fetch: async url => { throw new Error("fetch failed: " + String(url)); } });
  h.files.set("doc", { file_path: "documents/private.json" });
  await h.media({ document: { file_id: "doc", file_unique_id: "d" } });
  await h.media({ document: { file_id: "missing", file_unique_id: "missing" } }); // getFile failure is also sanitized.
  assert.ok(h.calls.some(c => c.payload.text === translate("zh", ATTACHMENT_DOWNLOAD_FAILED)));
  assert.ok(!JSON.stringify(h.calls).includes(TEST_TOKEN)); assert.ok(!lines.join().includes(TEST_TOKEN));
  assert.equal(h.launches(), 0);
});
test("unsafe Telegram file paths and upload-directory symlinks cannot redirect storage", async t => {
  await assert.rejects(downloadAttachment(TEST_TOKEN, { fileId: "id", image: false, mimeType: "text/plain" }, {
    getFile: async () => ({ file_path: "../private" }), fetch: async () => { assert.fail("unsafe path must not fetch"); },
  }), { name: "AttachmentError", code: ATTACHMENT_DOWNLOAD_FAILED });
  const h = mockTelegram(t, { fetch: async () => new Response("content") });
  symlinkSync(h.other, resolve(h.cwd, ".telegram-uploads"));
  h.files.set("doc", { file_path: "documents/source.txt" });
  await h.media({ document: { file_id: "doc", file_unique_id: "d", file_name: "../escape.txt" } });
  assert.equal(readdirSync(h.other).length, 0); assert.equal(promptBlocks(h).length, 0);
  assert.ok(h.calls.some(c => c.payload.text === translate("zh", UPLOAD_FAILED)));
  for (const name of ["..", "../../secret", "C:\\Windows\\file", "a".repeat(500), "\u0000", "你好.json"]) {
    const clean = sanitizeFilename(name);
    assert.ok(clean.length > 0 && clean.length <= 100); assert.ok(!clean.includes("..")); assert.match(clean, /^[A-Za-z0-9._-]+$/);
  }
});
test("download abort sanitizes errors and exactly 10MB image data fits a 16MB RPC frame", async () => {
  const blocks = imagePrompt(Buffer.alloc(MAX_ATTACHMENT_BYTES), "image/png");
  assert.ok(Buffer.byteLength(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/prompt", params: { sessionId: "s", prompt: blocks } })) < 16 * 1024 * 1024);
  const controller = new AbortController();
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const downloading = downloadAttachment(TEST_TOKEN, { fileId: "id", image: false, mimeType: "text/plain" }, {
    signal: controller.signal, getFile: async () => ({ file_path: "documents/file" }),
    fetch: async (url, init) => new Promise<Response>((_resolve, reject) => {
      init!.signal!.addEventListener("abort", () => reject(new Error(String(url))), { once: true }); started();
    }),
  });
  const rejected = assert.rejects(downloading, { name: "AttachmentError", code: ATTACHMENT_DOWNLOAD_FAILED });
  await ready; controller.abort(); await rejected;
});
test("unauthorized attachments are blocked before any file API or download", async t => {
  let fetched = false;
  const h = mockTelegram(t, { fetch: async () => { fetched = true; return new Response(""); } });
  await h.media({ document: { file_id: "doc", file_unique_id: "d" } }, 2);
  await h.media({ photo: [{ file_id: "p", file_unique_id: "p", width: 10, height: 10 }] }, 1, "group");
  assert.equal(fetched, false); assert.equal(h.calls.length, 0); assert.equal(h.launches(), 0);
});
