import test from "node:test";
import assert from "node:assert/strict";
import { NdjsonDecoder, MAX_FRAME_BYTES, StdioTransport } from "../src/backend/agy/transport.js";
import type { JsonRpcMessage } from "../src/backend/types.js";
import { fixture, until } from "./helpers.js";
test("UTF-8 split at every byte, CRLF, multiple frames and EOF tail", () => {
  const frames: JsonRpcMessage[] = [], decoder = new NdjsonDecoder(frame => frames.push(frame));
  const data = Buffer.from('{"jsonrpc":"2.0","id":1,"result":"中文🙂"}\r\n\n{"jsonrpc":"2.0","id":2,"result":"尾"}');
  for (const byte of data) decoder.push(Buffer.from([byte]));
  decoder.end(); assert.deepEqual(frames.map(f => f.result), ["中文🙂", "尾"]);
});
test("frame 16MB cap, invalid JSON and login URL have safe constant errors", () => {
  const decoder = new NdjsonDecoder(() => {});
  assert.throws(() => decoder.push(Buffer.alloc(MAX_FRAME_BYTES + 1, 65)), /frame_too_large/);
  for (const text of ["Open https://accounts.google.com/o/oauth2/auth?secret=NEVER\n", '{"jsonrpc":"2.0","id":1,"error":{"code":-32001,"message":"https://accounts.google.com/o/oauth2/auth?secret=NEVER"}}\n']) {
    assert.throws(() => new NdjsonDecoder(() => {}).push(Buffer.from(text)), error => error instanceof Error && error.message === "authentication_required");
  }
  assert.throws(() => new NdjsonDecoder(() => {}).push(Buffer.from("not-json\n")), /invalid_frame/);
});
test("JSON-RPC errors with escaped authorization URLs are blocked after decoding", () => {
  const frame = JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32001, message: "https://accounts.google.com/o/oauth2/auth?code=never" } });
  for (const encoded of [frame.replaceAll("/", "\\/"), frame.replaceAll("https:", "https\\u003a")]) {
    assert.throws(() => new NdjsonDecoder(() => assert.fail("must not emit")).push(Buffer.from(encoded + "\n")), /authentication_required/);
  }
});
test("OAuth URLs in ordinary updates and results are application content, not authentication failures", () => {
  const url = "https://accounts.google.com/o/oauth2/auth";
  const frames: JsonRpcMessage[] = [], decoder = new NdjsonDecoder(frame => frames.push(frame));
  const expected: JsonRpcMessage[] = ["agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update"].map(sessionUpdate => ({
    jsonrpc: "2.0", method: "session/update", params: { sessionId: "s", update: {
      sessionUpdate, content: { type: "text", text: url }, rawInput: { code: "https://example.invalid/oauth2/ https://example.invalid/login?test" },
    } },
  }));
  expected.push({ jsonrpc: "2.0", id: 1, result: { text: url } });
  expected.push({ jsonrpc: "2.0", id: 2, result: { error: { code: -32000, message: url } } });
  for (const frame of expected) decoder.push(Buffer.from(JSON.stringify(frame).replaceAll("/", "\\/") + "\n"));
  assert.deepEqual(frames, expected);
});
test("RPC error -32000 is an auth failure without a URL, other errors pass through", () => {
  assert.throws(() => new NdjsonDecoder(() => assert.fail("must not emit")).push(Buffer.from(JSON.stringify({
    jsonrpc: "2.0", id: 1, error: { code: -32000, message: "Authentication required" },
  }) + "\n")), /^Error: authentication_required$/);
  const frames: JsonRpcMessage[] = [];
  new NdjsonDecoder(frame => frames.push(frame)).push(Buffer.from(JSON.stringify({
    jsonrpc: "2.0", id: 2, error: { code: -32602, message: "Invalid parameter" },
  }) + "\n"));
  assert.equal(frames[0]?.error?.code, -32602);
});
test("missing rawInput patched to null but existing input is retained", () => {
  const frames: JsonRpcMessage[] = [], decoder = new NdjsonDecoder(frame => frames.push(frame));
  for (const toolCall of [{ title: "tool" }, { rawInput: { path: "/test" } }]) decoder.push(Buffer.from(JSON.stringify({
    jsonrpc: "2.0", id: 1, method: "session/request_permission", params: { toolCall },
  }) + "\n"));
  assert.equal((frames[0]!.params as { toolCall: { rawInput: unknown } }).toolCall.rawInput, null);
  assert.deepEqual((frames[1]!.params as { toolCall: { rawInput: unknown } }).toolCall.rawInput, { path: "/test" });
});
for (const mode of ["utf8-eof", "login", "stderr-login", "oversize", "raw-input"]) test("fixture transport: " + mode, async t => {
  const transport = new StdioTransport({ binary: process.execPath, args: [fixture, mode] });
  t.after(() => transport.close());
  const frames: JsonRpcMessage[] = [], errors: string[] = [];
  transport.onMessage(frame => frames.push(frame)); transport.onError(error => errors.push(error));
  await until(() => errors.length || frames.length);
  if (mode === "utf8-eof") assert.equal(frames[0]?.result, "中文🙂尾帧");
  else if (mode === "raw-input") assert.equal((frames[0]!.params as { toolCall: { rawInput: unknown } }).toolCall.rawInput, null);
  else {
    assert.equal(errors[0], mode === "oversize" ? "frame_too_large" : "authentication_required");
    assert.ok(!errors.join().includes("http")); assert.ok(!errors.join().includes("never-leak"));
  }
});
test("serialized writes honor backpressure and preserve large frames", async t => {
  const transport = new StdioTransport({ binary: process.execPath, args: [fixture] });
  t.after(() => transport.close());
  const frames: JsonRpcMessage[] = [];
  transport.onMessage(frame => frames.push(frame));
  await Promise.all([1, 2, 3].map(id => transport.send({ jsonrpc: "2.0", id, method: "test/echo", params: { text: "中".repeat(600000) } })));
  await until(() => frames.length === 3);
  assert.deepEqual(frames.map(f => f.id), [1, 2, 3]);
  assert.ok(frames.every(f => (f.result as { size: number }).size === 600000));
});
test("synchronous write callback still waits for drain when write returns false", async t => {
  const transport = new StdioTransport({ binary: process.execPath, args: [fixture, "blocked-pipe"] });
  t.after(() => transport.close());
  // White-box injection is needed: real Node streams normally defer write callbacks.
  const stream = transport["child"].stdin;
  t.mock.method(stream, "write", (...args: unknown[]) => {
    const callback = args.at(-1) as (error?: Error) => void;
    callback(); return false;
  });
  let finished = false;
  const write = transport.send({ jsonrpc: "2.0", id: 1, method: "test/echo" }).then(() => { finished = true; });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(finished, false);
  assert.equal(stream.listenerCount("drain"), 1);
  stream.emit("drain");
  await write;
  assert.equal(finished, true); assert.equal(stream.listenerCount("drain"), 0);
});
test("synchronous write callback with no backpressure leaves no drain listener", async t => {
  const transport = new StdioTransport({ binary: process.execPath, args: [fixture, "blocked-pipe"] });
  t.after(() => transport.close());
  const stream = transport["child"].stdin;
  t.mock.method(stream, "write", (...args: unknown[]) => {
    assert.equal(stream.listenerCount("drain"), 0);
    (args.at(-1) as () => void)(); return true;
  });
  await transport.send({ jsonrpc: "2.0", id: 1, method: "test/echo" });
  assert.equal(stream.listenerCount("drain"), 0);
});
test("bridge credentials are removed from child environment", async t => {
  const transport = new StdioTransport({ binary: process.execPath, args: [fixture],
    env: { ...process.env, TELEGRAM_BOT_TOKEN: "offline-placeholder", TELEGRAM_ALLOWED_USER_IDS: "1" } });
  t.after(() => transport.close());
  const frames: JsonRpcMessage[] = []; transport.onMessage(f => frames.push(f));
  await transport.send({ jsonrpc: "2.0", id: 1, method: "test/env" });
  await until(() => frames.length);
  assert.deepEqual(frames[0]!.result, { hasToken: false, hasIds: false });
});
test("closing releases queued writers instead of hanging on a blocked pipe", async () => {
  const transport = new StdioTransport({ binary: process.execPath, args: [fixture, "blocked-pipe"] });
  const pending = transport.send({ jsonrpc: "2.0", id: 1, method: "test", params: { text: "a".repeat(2_000_000) } });
  const rejected = assert.rejects(pending, /backend_/);
  await new Promise(resolve => setTimeout(resolve, 50));
  await transport.close(); await rejected;
});
