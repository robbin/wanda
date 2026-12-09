import test from "node:test";
import assert from "node:assert/strict";
import { PiJsonlDecoder, MAX_FRAME_BYTES, type PiFrame } from "../src/backend/pi-jsonl.js";

test("Pi JSONL uses only LF, retains U+2028/U+2029 and multibyte UTF-8 at every split", () => {
  const frame = { type: "test", text: "你好😀\u2028middle\u2029end" }, data = Buffer.from(JSON.stringify(frame) + "\r\n");
  for (let i = 0; i <= data.length; i++) {
    const received: PiFrame[] = [], decoder = new PiJsonlDecoder(f => received.push(f));
    decoder.push(data.subarray(0, i)); decoder.push(data.subarray(i)); decoder.end();
    assert.deepEqual(received, [frame]);
  }
  const received: PiFrame[] = [], decoder = new PiJsonlDecoder(f => received.push(f));
  for (const byte of data) decoder.push(Buffer.from([byte]));
  decoder.push(Buffer.from("\n\r\n")); decoder.end(); assert.deepEqual(received, [frame]);
});
test("Pi JSONL byte limits are enforced before decode, including chunked frames", () => {
  const data = Buffer.from('{"type":"test"}'), decoder = new PiJsonlDecoder(() => {}, data.length);
  decoder.push(data); decoder.push(Buffer.from("\n")); decoder.end();
  const tooBig = new PiJsonlDecoder(() => {}, data.length - 1);
  tooBig.push(data.subarray(0, 3)); assert.throws(() => tooBig.push(data.subarray(3)), /frame_too_large/);
  assert.throws(() => new PiJsonlDecoder(() => {}).push(Buffer.alloc(MAX_FRAME_BYTES + 1, 32)), /frame_too_large/);
});
test("Pi JSONL rejects incomplete LF frames, malformed UTF-8/JSON and non-object frames", () => {
  for (const line of ['[]\n', 'null\n', '{}\n', '{bad}\n', '{"type":2}\n'])
    assert.throws(() => new PiJsonlDecoder(() => {}).push(Buffer.from(line)), /invalid_frame/);
  const decoder = new PiJsonlDecoder(() => {}); decoder.push(Buffer.from('{"type":"test"}'));
  assert.throws(() => decoder.end(), /incomplete_frame/);
  assert.throws(() => new PiJsonlDecoder(() => {}).push(Buffer.concat([Buffer.from('{"type":"'), Buffer.from([0xff]), Buffer.from('"}\n')])), /invalid_frame/);
});
