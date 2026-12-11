import { createHash } from "node:crypto";
import { dirname, resolve } from "node:path";
import { canonicalPath, within } from "../../config.js";
import { getOwnProcessFingerprint } from "../../ops/process-fingerprint.js";
import { PrivateStateFiles } from "../safe-io.js";
import type { MemoryOptions } from "../memory/memory.js";

export const MAX_REVIEW_STATE_BYTES = 8 * 1024 * 1024;
export const hash = (value: string | Buffer): string => createHash("sha256").update(value).digest("hex");
export class ReviewError extends Error {
  constructor(readonly code: string) { super(code); }
}
export function reviewFail(code = "state_invalid"): never { throw new ReviewError(code); }

/** Private, bounded, optimistic atomic state I/O. This is a cooperative lock, not a sandbox.
 * No TTL takeover: a leftover lock requires explicit operator investigation/removal. */
export class ReviewFiles {
  private files: PrivateStateFiles;
  readonly directory: string;
  constructor(options: MemoryOptions, create = false) {
    this.directory = resolve(dirname(options.stateFile));
    const stateCanonical = canonicalPath(options.stateFile);
    const reserved = ["review.lock", "review-state.json", "review-proposals.json"];
    this.files = new PrivateStateFiles({
      directory: this.directory,
      create,
      fail: reviewFail,
      assertDirectorySafe: dir => {
        if (within(canonicalPath(dir), canonicalPath(options.defaultCwd)) ||
          reserved.some(n => canonicalPath(resolve(this.directory, n)) === stateCanonical)) reviewFail();
      },
    });
  }
  verify(): void { this.files.verify(); }
  load(name: "review-state.json" | "review-proposals.json"): unknown | undefined {
    return this.files.load(name, MAX_REVIEW_STATE_BYTES);
  }
  save(name: "review-state.json" | "review-proposals.json", value: unknown): void {
    this.files.save(name, value, { maxBytes: MAX_REVIEW_STATE_BYTES, budgetCode: "state_budget" });
  }
  lock(): { verify(): void; release(): void } {
    return this.files.lock("review.lock", "busy", () =>
      JSON.stringify({ pid: process.pid, startTime: getOwnProcessFingerprint()?.startTime, createdAt: new Date().toISOString() }) + "\n");
  }
}
