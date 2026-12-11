import { readSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { canonicalPath } from "../config.js";

// One shared set for runtime/coordination files, including reserved future state names.
// Reserving names does not implement proposals, review or a cache.
export function protectedStatePaths(stateFile: string): string[] {
  const files = [resolve(stateFile), ...["wanda.lock", "restart-guard.json", "cron-state.json", "cron-deliveries.json", "cron-kv.json", "cron-outputs.json", "cron-broadcasts.json", "memory.lock", "memory-backups", "review.lock", "review-state.json", "review-proposals.json", "skills.lock", "skill-proposals.json", "skill-ledger.json", "skill-usage.json", "skill-usage.lock", "cache", "gemini-api-profile", "pi-sessions"]
    .map(name => resolve(dirname(stateFile), name))];
  return [...new Set(files.flatMap(path => [path, canonicalPath(path)]))];
}
export function isProtectedStatePath(path: string, states: string[]): boolean {
  // Cover descendants and .tmp/.lock as well as -wal/-shm/-journal/rebuild aliases.
  for (let part = resolve(path);; part = dirname(part)) {
    if (states.some(s => part === s || part.startsWith(s + ".") || part.startsWith(s + "-"))) return true;
    if (dirname(part) === part) return false;
  }
}

export class FileReadLimitError extends Error {
  constructor() { super("file_read_limit"); }
}
export class BinaryFileError extends Error {
  constructor(readonly bytesRead: number) { super("binary_file"); }
}
// Never trust fstat.size: a file can grow in place after it was checked.
export function readFdBounded(fd: number, limit: number, options: { rejectBinary?: boolean } = {}): Buffer {
  if (!Number.isSafeInteger(limit) || limit < 0) throw new FileReadLimitError();
  const chunks: Buffer[] = [];
  let length = 0;
  while (true) {
    const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, limit + 1 - length));
    const count = readSync(fd, chunk, 0, chunk.length, null);
    if (!count) return Buffer.concat(chunks, length);
    length += count;
    if (length > limit) throw new FileReadLimitError();
    if (options.rejectBinary && chunk.subarray(0, count).includes(0)) throw new BinaryFileError(length);
    chunks.push(chunk.subarray(0, count));
  }
}
