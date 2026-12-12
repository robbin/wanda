import { constants, closeSync, existsSync, fstatSync, lstatSync, openSync, readdirSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { BrainMcpOptions } from "../brain-mcp.js";
import { readFdBounded } from "../../bridge/file-safety.js";
import { verifySkillDir } from "../skill-tree.js";
export { verifiedSkillRoot as piPrivateSkills } from "../skill-tree.js";
import { MAX_SKILL_FILE_BYTES, MAX_SKILLS_LIST, parseSkillFrontmatter, SKILL_FILENAME, SKILL_NAME_PATTERN } from "../../bridge/skills/skills.js";
import { inferWandaHome, resolveSharedDir } from "../../profiles.js";

/** Source tests use TS; installed builds must use their adjacent compiled extension. */
export function piExtensionPath(): string {
  let path = fileURLToPath(new URL("./extension.js", import.meta.url));
  if (!existsSync(path) && import.meta.url.endsWith(".ts")) path = fileURLToPath(new URL("./extension.ts", import.meta.url));
  return realpathSync(path);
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
