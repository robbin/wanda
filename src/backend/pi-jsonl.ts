export { MAX_FRAME_BYTES } from "../acp/transport.js";
import { MAX_FRAME_BYTES } from "../acp/transport.js";
export type PiFrame = Record<string, unknown> & { type: string };

/** LF is the only delimiter. Decode UTF-8 only after a whole byte frame is present. */
export class PiJsonlDecoder {
  private buffer = Buffer.alloc(0);
  private length = 0;
  constructor(private emit: (frame: PiFrame) => void, private limit = MAX_FRAME_BYTES) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("invalid_frame_limit");
  }
  push(chunk: Buffer): void {
    let offset = 0;
    while (offset < chunk.length) {
      const lf = chunk.indexOf(10, offset), end = lf < 0 ? chunk.length : lf;
      const size = end - offset;
      if (this.length + size > this.limit) throw new Error("frame_too_large");
      if (this.buffer.length < this.length + size) {
        const next = Buffer.allocUnsafe(Math.min(this.limit, Math.max(this.length + size, this.buffer.length * 2, 4096)));
        this.buffer.copy(next, 0, 0, this.length); this.buffer = next;
      }
      chunk.copy(this.buffer, this.length, offset, end); this.length += size;
      if (lf < 0) return;
      this.flush(); offset = lf + 1;
    }
  }
  end(): void { if (this.length) throw new Error("incomplete_frame"); }
  private flush(): void {
    const length = this.length; this.length = 0;
    const bytes = this.buffer.subarray(0, length && this.buffer[length - 1] === 13 ? length - 1 : length);
    if (!bytes.length) return;
    let frame: unknown;
    try { frame = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
    catch { throw new Error("invalid_frame"); }
    if (!frame || typeof frame !== "object" || Array.isArray(frame) || typeof (frame as PiFrame).type !== "string")
      throw new Error("invalid_frame");
    this.emit(frame as PiFrame);
  }
}
