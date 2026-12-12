import { lstatSync, opendirSync, realpathSync, type Stats } from "node:fs";
import { resolve } from "node:path";
import type { BrainMcpOptions } from "./brain-mcp.js";
import { canonicalPath, within } from "../path-utils.js";
import { isProtectedStatePath, protectedStatePaths } from "../bridge/file-safety.js";
import { directories, verifyDirectories } from "../bridge/secure-json-file.js";
import { isSensitivePath } from "../sensitive-paths.js";

const MAX_SKILL_ENTRIES = 4096;
const MAX_SKILL_DEPTH = 16;
/** Native skill loaders may follow links inside skill directories. Reject the entire optional tree if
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

type SkillDirCheck = { kind: "missing" | "unsafe" } | { kind: "ok"; dir: string };

export function verifySkillDir(options: BrainMcpOptions, parents: string[], skills: string, ancestors: string[] = []): SkillDirCheck {
  try {
    const roots = options.allowedCwdRoots.map(canonicalPath), states = protectedStatePaths(options.stateFile);
    const lexicalRoots = [...options.allowedCwdRoots.map(p => resolve(p)), ...roots];
    const safe = (path: string) => {
      const canonical = realpathSync(path);
      return lexicalRoots.some(root => within(path, root)) && roots.some(root => within(canonical, root)) &&
        ![path, canonical].some(p => isSensitivePath(p) || isProtectedStatePath(p, states) || states.some(state => within(state, p)));
    };
    const ancestorSnapshots: Array<{ path: string; stat: Stats; canonical: string }> = [];
    for (const ancestor of ancestors) {
      let stat: Stats;
      try { stat = lstatSync(ancestor); } catch (error) {
        return { kind: (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unsafe" };
      }
      if (!stat.isDirectory() || stat.isSymbolicLink()) return { kind: "unsafe" };
      const canonical = realpathSync(ancestor);
      if ([ancestor, canonical].some(p => isSensitivePath(p) || isProtectedStatePath(p, states))) return { kind: "unsafe" };
      ancestorSnapshots.push({ path: ancestor, stat, canonical });
    }
    for (const path of parents) {
      let stat: Stats;
      try { stat = lstatSync(path); } catch (error) {
        return { kind: (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unsafe" };
      }
      if (!stat.isDirectory() || stat.isSymbolicLink() || !safe(path)) return { kind: "unsafe" };
    }
    const snapshots = directories(resolve(skills, ".probe"));
    verifySkillTree(skills, safe);
    verifyDirectories(snapshots);
    for (const item of ancestorSnapshots) {
      const now = lstatSync(item.path);
      if (!now.isDirectory() || now.isSymbolicLink() || now.dev !== item.stat.dev || now.ino !== item.stat.ino || realpathSync(item.path) !== item.canonical) {
        return { kind: "unsafe" };
      }
    }
    return { kind: "ok", dir: skills };
  } catch { return { kind: "unsafe" }; }
}

/** Discovery only. Do not create directories or grant project extension trust. */
export function verifiedSkillRoot(options: BrainMcpOptions): string | undefined {
  const cwd = resolve(options.defaultCwd), skills = resolve(cwd, ".agents/skills");
  const check = verifySkillDir(options, [cwd, resolve(cwd, ".agents"), skills], skills);
  return check.kind === "ok" ? check.dir : undefined;
}
