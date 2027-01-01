import { dirname, resolve } from "node:path";
import { canonicalPath, pathRuleKey } from "../core/paths.js";

// One shared set for runtime/coordination files, including reserved future state names.
// Reserving names does not implement proposals, review or a cache.
export function protectedStatePaths(stateFile: string): string[] {
  const files = [resolve(stateFile), ...["wanda.lock", "restart-guard.json", "cron-state.json", "cron-deliveries.json", "cron-kv.json", "cron-outputs.json", "cron-broadcasts.json", "memory.lock", "memory-backups", "review.lock", "review-state.json", "review-proposals.json", "skills.lock", "skill-proposals.json", "skill-ledger.json", "skill-history.json", "skill-usage.json", "skill-usage.lock", "cache", "gemini-api-profile", "pi-sessions"]
    .map(name => resolve(dirname(stateFile), name))];
  return [...new Set(files.flatMap(path => [path, canonicalPath(path)]))];
}
export function isProtectedStatePath(path: string, states: string[]): boolean {
  // Cover descendants and .tmp/.lock as well as -wal/-shm/-journal/rebuild aliases.
  const target = pathRuleKey(resolve(path));
  // Shared by all profiles editing the same workspace, not tied to a state directory.
  if (/(?:^|\/)(?:schedules\.json|reactions\.jsonl)\.lock(?:[./-]|$)/.test(target)) return true;
  return states.some(state => {
    const key = pathRuleKey(state);
    return target === key || target.startsWith(key + "/") || target.startsWith(key + ".") || target.startsWith(key + "-");
  });
}
