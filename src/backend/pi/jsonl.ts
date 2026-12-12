import { JsonlDecoder } from "../jsonl.js";
export { MAX_FRAME_BYTES } from "../agy/transport.js";
import { MAX_FRAME_BYTES } from "../agy/transport.js";
export type PiFrame = Record<string, unknown> & { type: string };

export class PiJsonlDecoder extends JsonlDecoder {
  constructor(emit: (frame: PiFrame) => void, limit = MAX_FRAME_BYTES) {
    super(frame => {
      if (typeof frame.type !== "string") throw new Error("invalid_frame");
      emit(frame as PiFrame);
    }, limit);
  }
}
