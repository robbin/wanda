import * as fs from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, relative, resolve } from "node:path";

export function expandPath(path: string, home = homedir()): string {
  return resolve(path === "~" ? home : path.startsWith("~/") ? resolve(home, path.slice(2)) : path);
}

export function isExecutableFile(path: string, io: Pick<typeof fs, "statSync"> & Partial<Pick<typeof fs, "accessSync">> = fs): boolean {
  if (!isAbsolute(path)) return false;
  try {
    const stat = io.statSync(path);
    if (!stat.isFile()) return false;
    if (io.accessSync) { io.accessSync(path, fs.constants.X_OK); return true; }
    return (stat.mode & 0o111) !== 0;
  } catch { return false; }
}

export function canonicalPath(path: string): string {
  const absolute = resolve(path);
  if (fs.existsSync(absolute)) return fs.realpathSync(absolute);
  const parent = dirname(absolute);
  if (parent === absolute) return absolute;
  return resolve(canonicalPath(parent), basename(absolute));
}

interface PrivateStore { dir: string; lockPath: string }

/** Private recovery data must be inaccessible to file tools and outbound attachments alike. */
export function privateStorePaths(policy: { trash?: PrivateStore; preWriteSnapshot?: PrivateStore }) {
  return [policy.trash, policy.preWriteSnapshot].flatMap(store => store ? [store.dir, store.lockPath] : []);
}

// Fold aliases for deny rules and cooperative lock identities, never to broaden an allowed root.
export function pathRuleKey(path: string): string {
  return process.platform === "darwin" ? path.normalize("NFC").toLowerCase() : path;
}

export function within(path: string, root: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (!rel.startsWith(".." + "/") && rel !== ".." && !isAbsolute(rel));
}
