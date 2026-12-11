import { constants, closeSync, existsSync, fstatSync, lstatSync, openSync, opendirSync, readdirSync, realpathSync, type Stats } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { BrainMcpOptions } from "../brain-mcp.js";
import { canonicalPath, within } from "../../config.js";
import { isProtectedStatePath, protectedStatePaths, readFdBounded } from "../../bridge/file-safety.js";
import { directories, verifyDirectories } from "../../bridge/secure-json-file.js";
import { isSensitivePath } from "../../bridge/outbound-files.js";
import { MAX_SKILL_FILE_BYTES, MAX_SKILLS_LIST, parseSkillFrontmatter, SKILL_FILENAME, SKILL_NAME_PATTERN } from "../../bridge/skills/skills.js";
import { inferWandaHome, resolveSharedDir } from "../../profiles.js";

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

type SkillDirCheck = { kind: "missing" | "unsafe" } | { kind: "ok"; dir: string };

function verifySkillDir(options: BrainMcpOptions, parents: string[], skills: string, ancestors: string[] = []): SkillDirCheck {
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
export function piPrivateSkills(options: BrainMcpOptions): string | undefined {
  const cwd = resolve(options.defaultCwd), skills = resolve(cwd, ".agents/skills");
  const check = verifySkillDir(options, [cwd, resolve(cwd, ".agents"), skills], skills);
  return check.kind === "ok" ? check.dir : undefined;
}

export function piSharedSkills(options: BrainMcpOptions & { wandaHome?: string; sharedContextEnabled?: boolean }): string | undefined {
  if (options.sharedContextEnabled === false) return undefined;
  const home = inferWandaHome(options.stateFile, options.wandaHome, options.defaultCwd);
  if (!home) return undefined;
  const shared = resolveSharedDir(home), skills = resolve(shared, "skills");
  const check = verifySkillDir(options, [shared, skills], skills, [home]);
  return check.kind === "ok" ? check.dir : undefined;
}

function readSafeSkillText(filePath: string): string | undefined {
  let fd: number | undefined;
  try {
    const before = lstatSync(filePath);
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size > MAX_SKILL_FILE_BYTES) return undefined;
    fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.dev !== before.dev || stat.ino !== before.ino || stat.size > MAX_SKILL_FILE_BYTES) return undefined;
    const data = readFdBounded(fd, MAX_SKILL_FILE_BYTES);
    if (data.includes(0) || data.byteLength !== stat.size) return undefined;
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
  } catch { return undefined; }
  finally { if (fd !== undefined) { try { closeSync(fd); } catch { /* ignore */ } } }
}

/**
 * Resolves exact Pi --skill paths honoring bot > shared precedence with strict no-fallthrough:
 * - If the private skill tree exists but is unsafe, fail closed for both private and shared trees so shadowed shared copies never resurface.
 * - Any entry present in the private skills directory (even without SKILL.md) AND any frontmatter `name` declared by a private skill blocks the same-named shared skill.
 * - Shared skills are verified to have valid frontmatter whose `name` matches the directory name (preventing a shared `bar/SKILL.md` with `name: foo` from bypassing a private `foo/` placeholder).
 */
export function piSkillPaths(options: BrainMcpOptions & { wandaHome?: string; sharedContextEnabled?: boolean }): string[] {
  const cwd = resolve(options.defaultCwd), privateRoot = resolve(cwd, ".agents/skills");
  const privateCheck = verifySkillDir(options, [cwd, resolve(cwd, ".agents"), privateRoot], privateRoot);
  if (privateCheck.kind === "unsafe") return [];
  const result: string[] = [];
  const occupied = new Set<string>();
  if (privateCheck.kind === "ok") {
    result.push(privateCheck.dir);
    try {
      for (const entry of readdirSync(privateCheck.dir)) {
        occupied.add(entry);
        const text = readSafeSkillText(resolve(privateCheck.dir, entry, SKILL_FILENAME));
        if (text) {
          const fm = parseSkillFrontmatter(text);
          if (fm.name) occupied.add(fm.name);
        }
      }
    } catch { return []; }
  }
  if (options.sharedContextEnabled === false) return result;
  const home = inferWandaHome(options.stateFile, options.wandaHome, options.defaultCwd);
  if (!home) return result;
  const shared = resolveSharedDir(home), sharedRoot = resolve(shared, "skills");
  const sharedCheck = verifySkillDir(options, [shared, sharedRoot], sharedRoot, [home]);
  if (sharedCheck.kind !== "ok") return result;
  try {
    const names = readdirSync(sharedCheck.dir, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && !entry.isSymbolicLink() && SKILL_NAME_PATTERN.test(entry.name) && !occupied.has(entry.name))
      .map(entry => entry.name)
      .sort()
      .slice(0, MAX_SKILLS_LIST);
    for (const name of names) {
      const skillFile = resolve(sharedCheck.dir, name, SKILL_FILENAME);
      const text = readSafeSkillText(skillFile);
      if (!text) continue;
      const fm = parseSkillFrontmatter(text);
      if (!fm.valid || fm.name !== name || occupied.has(fm.name)) continue;
      result.push(skillFile);
    }
  } catch { /* fail closed for shared entries */ }
  return result;
}
