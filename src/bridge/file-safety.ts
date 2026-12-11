import { lstatSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { canonicalPath, isValidInboxRelativePath, within } from "../path-utils.js";
import { isSensitivePath } from "../sensitive-paths.js";
export { FileReadLimitError, BinaryFileError, readFdBounded } from "./safe-io.js";

export type InboxChainStatus = "exists" | "missing" | "invalid";
export interface PrefixCheckFs {
  lstatSync: typeof lstatSync;
  realpathSync: typeof realpathSync;
}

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

/**
 * Inspects every prefix segment from `knowledgeRoot` through `inboxRel`.
 * Allows a missing suffix (to be created on first capture) while rejecting any
 * existing non-directory, symlink (including dangling symlinks), sensitive path
 * or protected state overlap along the chain.
 */
export function validateInboxPrefixChain(
  knowledgeRoot: string,
  inboxRel: string,
  stateFile: string,
  fsOps: PrefixCheckFs = { lstatSync, realpathSync },
): InboxChainStatus {
  const cleaned = inboxRel.trim().replace(/\/+$/, "");
  if (!isValidInboxRelativePath(cleaned)) return "invalid";
  const root = resolve(knowledgeRoot);
  const abs = resolve(root, cleaned);
  const states = protectedStatePaths(stateFile);
  const blocked = (p: string) => isSensitivePath(p) || isProtectedStatePath(p, states) || states.some(s => within(s, p));
  if (!within(abs, root) || blocked(abs)) return "invalid";

  // Verify the knowledge root itself is a real non-symlink directory when it exists.
  try {
    const rootStat = fsOps.lstatSync(root);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || fsOps.realpathSync(root) !== root) return "invalid";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    return "invalid";
  }

  let current = root;
  let missingSuffix = false;
  for (const segment of cleaned.split("/")) {
    current = resolve(current, segment);
    if (!within(current, root) || blocked(current)) return "invalid";
    if (missingSuffix) continue;
    try {
      const st = fsOps.lstatSync(current);
      if (!st.isDirectory() || st.isSymbolicLink() || fsOps.realpathSync(current) !== current) return "invalid";
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        missingSuffix = true;
      } else {
        return "invalid";
      }
    }
  }
  return missingSuffix ? "missing" : "exists";
}
