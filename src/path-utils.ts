import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, relative, resolve, win32 } from "node:path";

export const SKILL_NAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
export const KNOWLEDGE_BASE_EXCLUDED = [".git", ".obsidian", ".trash", ".stversions", "node_modules"] as const;
export const KNOWLEDGE_TOOL_EXCLUDED = [...KNOWLEDGE_BASE_EXCLUDED, ".agents", ".claude", ".stfolder", ".wrangler"] as const;

export function expandPath(path: string, home = homedir()): string {
  return resolve(path === "~" ? home : path.startsWith("~/") ? resolve(home, path.slice(2)) : path);
}

export function canonicalPath(path: string): string {
  const absolute = resolve(path);
  if (existsSync(absolute)) return realpathSync(absolute);
  const parent = dirname(absolute);
  if (parent === absolute) return absolute;
  return resolve(canonicalPath(parent), basename(absolute));
}

export function within(path: string, root: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (!rel.startsWith(".." + "/") && rel !== ".." && !isAbsolute(rel));
}

export function isValidInboxRelativePath(value: string): boolean {
  const trimmed = value.trim().replace(/\/+$/, "");
  if (!trimmed || trimmed === "." || trimmed.length > 128 || trimmed.includes("\0")) return false;
  if (isAbsolute(trimmed) || win32.isAbsolute(trimmed) || trimmed.includes("\\")) return false;
  const segments = trimmed.split("/");
  const excluded = new Set([...KNOWLEDGE_TOOL_EXCLUDED.map(s => s.toLowerCase()), "archive"]);
  return segments.every(seg => seg.length > 0 && seg !== "." && seg !== ".." && !excluded.has(seg.toLowerCase()));
}
