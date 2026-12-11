import { dirname, resolve } from "node:path";
import { canonicalPath } from "../config.js";
export { FileReadLimitError, BinaryFileError, readFdBounded } from "./safe-io.js";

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
