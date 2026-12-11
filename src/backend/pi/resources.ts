import { existsSync, lstatSync, opendirSync, realpathSync, type Stats } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { BrainMcpOptions } from "../brain-mcp.js";
import { canonicalPath, within } from "../../config.js";
import { isProtectedStatePath, protectedStatePaths } from "../../bridge/file-safety.js";
import { directories, verifyDirectories } from "../../bridge/secure-json-file.js";
import { isSensitivePath } from "../../bridge/outbound-files.js";

/** Source tests use TS; installed builds must use their adjacent compiled extension. */
export function piExtensionPath(): string {
  let path = fileURLToPath(new URL("./extension.js", import.meta.url));
  if (!existsSync(path) && import.meta.url.endsWith(".ts")) path = fileURLToPath(new URL("./extension.ts", import.meta.url));
  return realpathSync(path);
}

const MAX_SKILL_ENTRIES = 4096;
const MAX_SKILL_DEPTH = 16;
/** Pi follows links inside --skill directories. Reject the entire optional tree if
 * any descendant is unsafe; never implicitly extend the caller's allowed roots.
 * This is a bounded preflight, not cross-process atomic protection against a same-user attacker. */
function verifySkillTree(root: string, safe: (path: string) => boolean): void {
  const snapshots: Array<{ path: string; stat: Stats }> = [];
  const visit = (path: string, depth: number) => {
    if (snapshots.length >= MAX_SKILL_ENTRIES || depth > MAX_SKILL_DEPTH || !safe(path)) throw new Error("unsafe_pi_skills");
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() || !(stat.isDirectory() || stat.isFile()) || stat.isFile() && stat.nlink !== 1) throw new Error("unsafe_pi_skills");
    if (path.endsWith("/SKILL.md") && (!stat.isFile() || stat.size > 128 * 1024)) throw new Error("unsafe_pi_skills");
    snapshots.push({ path, stat });
    if (!stat.isDirectory()) return;
    const dir = opendirSync(path);
    try { for (let entry = dir.readSync(); entry; entry = dir.readSync()) visit(resolve(path, entry.name), depth + 1); }
    finally { dir.closeSync(); }
  };
  visit(root, 0);
  for (const { path, stat } of snapshots) {
    const current = lstatSync(path);
    if (current.isSymbolicLink() || current.dev !== stat.dev || current.ino !== stat.ino || current.mode !== stat.mode ||
      current.nlink !== stat.nlink || current.size !== stat.size || current.mtimeMs !== stat.mtimeMs || current.ctimeMs !== stat.ctimeMs || !safe(path))
      throw new Error("unsafe_pi_skills");
  }
}

/** Discovery only. Do not create directories or grant project extension trust. */
export function piPrivateSkills(options: BrainMcpOptions): string | undefined {
  try {
    const cwd = resolve(options.defaultCwd), skills = resolve(cwd, ".agents/skills");
    const roots = options.allowedCwdRoots.map(canonicalPath), states = protectedStatePaths(options.stateFile);
    const lexicalRoots = [...options.allowedCwdRoots.map(p => resolve(p)), ...roots];
    const snapshots = directories(resolve(skills, ".probe"));
    const safe = (path: string) => {
      const canonical = realpathSync(path);
      return lexicalRoots.some(root => within(path, root)) && roots.some(root => within(canonical, root)) &&
        ![path, canonical].some(p => isSensitivePath(p) || isProtectedStatePath(p, states) || states.some(state => within(state, p)));
    };
    for (const path of [cwd, resolve(cwd, ".agents"), skills]) {
      const stat = lstatSync(path);
      if (!stat.isDirectory() || stat.isSymbolicLink() || !safe(path)) return;
    }
    verifySkillTree(skills, safe);
    verifyDirectories(snapshots);
    return skills;
  } catch { return undefined; }
}
