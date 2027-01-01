import { chmodSync, mkdirSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { canonicalPath, within } from "../../core/paths.js";
import { optionalStat } from "../../core/safe-fs.js";
import { isSensitivePath } from "../../policy/sensitive-paths.js";
import { protectedStatePaths, isProtectedStatePath } from "../../policy/state-paths.js";

export interface HistoryOptions {
  defaultCwd: string; allowedRoots: string[]; stateFile: string; historyArchiveEnabled?: boolean; now?: Date;
}

export class EmptyArchive extends Error {}

export function unsafeHistoryPath(): never { throw new Error("unsafe history path"); }

export function historyLocation(options: HistoryOptions, create: boolean): string {
  const raw = resolve(options.defaultCwd), cwd = realpathSync(raw), directory = resolve(cwd, "history");
  const states = protectedStatePaths(options.stateFile);
  if (!options.allowedRoots.some(root => within(cwd, canonicalPath(root)) &&
      (within(raw, resolve(root)) || within(raw, canonicalPath(root)))) || states.some(s => within(s, cwd))) unsafeHistoryPath();
  for (const name of [raw, cwd]) {
    for (let p = name;; p = dirname(p)) {
      if (isSensitivePath(p) || isProtectedStatePath(p, states)) unsafeHistoryPath();
      if (p === dirname(p)) break;
    }
  }
  if (create) mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = optionalStat(directory);
  if (!create && !stat) throw new EmptyArchive();
  if (!stat?.isDirectory() || realpathSync(directory) !== directory) unsafeHistoryPath();
  if (create && (stat.mode & 0o7777) !== 0o700) chmodSync(directory, 0o700);
  return directory;
}
