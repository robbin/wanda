import { lstatSync, readdirSync, realpathSync, type Stats } from "node:fs";
import { resolve } from "node:path";
import { canonicalPath, within } from "../../config.js";
import { isProtectedStatePath, protectedStatePaths } from "../file-safety.js";
import { scanMemory, sameMemoryFile, type MemoryOptions } from "../memory/memory.js";
import { isSensitivePath } from "../outbound-files.js";
import { hasUnsafeDisplayControl } from "../review/review.js";
import { hash } from "../review/files.js";
import { readSafe, optionalStat } from "../secure-json-file.js";

export const SKILL_SUPPORTING_FILE_PATTERN = /^(?:scripts|references)\/[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*){0,2}$/;
export const MAX_SKILL_PROPOSAL_FILES = 8;
export const MAX_SKILL_PROPOSAL_TOTAL_BYTES = 128 * 1024;
export const MAX_SKILL_SUPPORTING_FILES = 32;

export function isValidSkillSupportingPath(path: string): boolean {
  return SKILL_SUPPORTING_FILE_PATTERN.test(path) && !isSensitivePath(path);
}
export function supportingTextSafe(text: string): boolean {
  return text.isWellFormed() && !text.includes("\0") && !hasUnsafeDisplayControl(text) && !scanMemory(text).length;
}
export type SkillScriptWarning = "pipe_to_shell" | "destructive_rm" | "privilege_escalation" | "dynamic_eval" | "network_access" | "sensitive_path" | "core_config_write";
export function scanSkillScriptWarnings(content: string): SkillScriptWarning[] {
  const rules: Array<[SkillScriptWarning, RegExp]> = [
    ["pipe_to_shell", /\|\s*(?:(?:sudo|env)\s+)?(?:ba|z|da|k)?sh\b/i],
    ["destructive_rm", /\brm\s+(?:-[^\s]*[rf][^\s]*\s*)+/i],
    ["privilege_escalation", /\b(?:sudo|su|doas)\b/],
    ["dynamic_eval", /\b(?:eval|exec)\s*(?:\(|\s)|\b(?:ba|z)?sh\s+-c\b/],
    ["network_access", /\b(?:curl|wget|ssh|scp|rsync|fetch|requests|urllib|socket)\b|https?:\/\//i],
  ];
  const warnings = rules.filter(([, re]) => re.test(content)).map(([code]) => code);
  if (/(?:^|[^\w.-])(?:\.env(?:\.[\w.-]+)?|\.ssh|\.aws|\.gnupg|id_rsa|id_ed25519)(?=$|[^\w.-])|\/etc\/shadow\b/im.test(content)) warnings.push("sensitive_path");
  // Heuristic, not a shell/parser sandbox: write syntax and a core target on the same line.
  const core = /(?:^|[^\w.-])(?:BOT\.md|MEMORY\.md|AGENTS\.md|CLAUDE\.md|schedules\.json|\.env)(?=$|[^\w.-])/i;
  const write = /(?:>{1,2}|\.write(?:File(?:Sync)?|_text|_bytes)?\s*\(|\b(?:writeFile(?:Sync)?|appendFile(?:Sync)?)\s*\(|\bopen\s*\([^;\n]*["'][wax][+b]?["']|\b(?:sed|perl)\b[^;\n]*\s-[^\s]*i|\b(?:cp|mv|install|tee)\s)/;
  if (content.split("\n").some(line => core.test(line) && write.test(line))) warnings.push("core_config_write");
  return warnings;
}

function unsafe(): never { throw new Error("unsafe_supporting_file"); }
export function checkSupportingScope(options: MemoryOptions, path: string): void {
  const real = canonicalPath(path), roots = options.allowedRoots.map(canonicalPath), states = protectedStatePaths(options.stateFile);
  if (![...options.allowedRoots.map(p => resolve(p)), ...roots].some(root => within(path, root)) ||
    !roots.some(root => within(real, root)) || [path, real].some(p => isSensitivePath(p) ||
      isProtectedStatePath(p, states) || states.some(state => within(state, p)))) unsafe();
}
export interface SupportingSkillsBase { root: string; parents: string[] }
function defaultSupportingBase(options: MemoryOptions): SupportingSkillsBase {
  const cwd = resolve(options.defaultCwd), root = resolve(cwd, ".agents/skills");
  return { root, parents: [cwd, resolve(cwd, ".agents"), root] };
}
/** Pins the managed chain, including missing parents. Never follows a managed symlink. */
export function supportingDirectories(options: MemoryOptions, name: string, relativePath: string, base?: SupportingSkillsBase) {
  if (!/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/.test(name) ||
    (relativePath !== "SKILL.md" && !isValidSkillSupportingPath(relativePath))) unsafe();
  const resolved = base ?? defaultSupportingBase(options), skill = resolve(resolved.root, name);
  const paths = [...resolved.parents, skill];
  const parts = relativePath.split("/").slice(0, -1);
  for (let i = 0; i < parts.length; i++) paths.push(resolve(skill, ...parts.slice(0, i + 1)));
  const dirs: Array<{ path: string; stat?: Stats; real: string }> = [];
  const verify = () => {
    for (const d of dirs) {
      checkSupportingScope(options, d.path);
      const now = optionalStat(d.path);
      if (d.stat ? !now || !now.isDirectory() || now.isSymbolicLink() || !sameMemoryFile(now, d.stat) || realpathSync(d.path) !== d.real : now !== undefined) unsafe();
    }
  };
  for (const path of paths) {
    verify(); checkSupportingScope(options, path);
    const stat = optionalStat(path);
    if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) unsafe();
    dirs.push({ path, stat, real: canonicalPath(path) });
  }
  verify();
  return { verify, complete: dirs.every(d => d.stat !== undefined) };
}
export interface SupportingFileSnapshot { path: string; text: string; hash: string; executable: boolean; stat: Stats }
export function readSupportingFile(options: MemoryOptions, name: string, path: string, base?: SupportingSkillsBase): SupportingFileSnapshot | undefined {
  const resolved = base ?? defaultSupportingBase(options);
  const dirs = supportingDirectories(options, name, path, resolved);
  const target = resolve(resolved.root, name, path);
  checkSupportingScope(options, target);
  if (!dirs.complete || !optionalStat(target)) { dirs.verify(); return; }
  const { data, stat } = readSafe(target, 128 * 1024);
  dirs.verify();
  const current = lstatSync(target);
  if (!sameMemoryFile(current, stat) || current.nlink !== 1 || current.size !== data.length ||
    current.size !== stat.size || current.mtimeMs !== stat.mtimeMs || current.ctimeMs !== stat.ctimeMs) unsafe();
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
  if (!(stat.mode & 0o444) || !supportingTextSafe(text)) unsafe();
  return { path, text, hash: hash(data), executable: !!(stat.mode & 0o111), stat };
}
/** Bounded complete inventory; strict mode also refuses all unowned top-level data. */
export function enumerateSkillSupportingFiles(options: MemoryOptions, name: string, strict = false, base?: SupportingSkillsBase): SupportingFileSnapshot[] {
  const resolved = base ?? defaultSupportingBase(options);
  const dirs = supportingDirectories(options, name, "SKILL.md", resolved);
  if (!dirs.complete) return [];
  const root = resolve(resolved.root, name), result: SupportingFileSnapshot[] = [];
  const seen = new Set<string>();
  let visited = 0;
  const walk = (relative: string) => {
    if (++visited > 128) unsafe();
    const path = resolve(root, relative); checkSupportingScope(options, path);
    const before = lstatSync(path);
    if (!before.isDirectory() || before.isSymbolicLink()) unsafe();
    const entries = readdirSync(path).sort();
    for (const leaf of entries) {
      const child = relative + "/" + leaf;
      const stat = lstatSync(resolve(root, child));
      if (stat.isSymbolicLink()) unsafe();
      // Non-strict scans (snapshots, read-only audits, updates) ignore OS/runtime caches,
      // while strict mode (delete) still fails closed so unmanaged caches are never silently removed.
      if (!strict && ((leaf === "__pycache__" && stat.isDirectory()) || (leaf === ".DS_Store" && stat.isFile()))) continue;
      if (!isValidSkillSupportingPath(child) || seen.has(child.toLowerCase())) unsafe();
      seen.add(child.toLowerCase());
      if (stat.isDirectory()) {
        if (child.split("/").length >= 4) unsafe();
        walk(child);
      } else {
        if (result.length >= MAX_SKILL_SUPPORTING_FILES) unsafe();
        const file = readSupportingFile(options, name, child, resolved);
        if (!file) unsafe();
        result.push(file);
      }
    }
    const after = lstatSync(path);
    if (!sameMemoryFile(before, after) || !after.isDirectory() || after.isSymbolicLink() ||
      before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) unsafe();
  };
  const before = lstatSync(root), entries = readdirSync(root);
  if (strict && entries.some(p => !["SKILL.md", "scripts", "references"].includes(p))) unsafe();
  for (const dir of ["scripts", "references"]) if (entries.includes(dir)) walk(dir);
  dirs.verify();
  const after = lstatSync(root);
  if (before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) unsafe();
  return result.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}

/** Reject full-path and ancestor case aliases (scripts/A/x vs scripts/a/y), on every OS. */
export function supportingPathsUnique(paths: string[]): boolean {
  const seen = new Map<string, string>(), leaves = new Set<string>();
  for (const path of paths) {
    if (!isValidSkillSupportingPath(path) || leaves.has(path.toLowerCase())) return false;
    leaves.add(path.toLowerCase());
    const parts = path.split("/");
    for (let i = 1; i <= parts.length; i++) {
      const prefix = parts.slice(0, i).join("/"), folded = prefix.toLowerCase();
      if (seen.has(folded) && seen.get(folded) !== prefix) return false;
      seen.set(folded, prefix);
    }
  }
  return paths.every(p => !paths.some(other => other !== p && other.toLowerCase().startsWith(p.toLowerCase() + "/")));
}
