import { isAbsolute, win32 } from "node:path";
import { expandPath } from "../../core/paths.js";

// Check before expandPath: resolving a relative executable against the working directory is unsafe.
export function rgBinaryPath(value = "", home?: string): string | undefined {
  const path = value.trim();
  if (!path || /\p{Cc}/u.test(value) || !(isAbsolute(path) || path.startsWith("~/"))) return;
  return expandPath(path, home);
}

export const KNOWLEDGE_BASE_EXCLUDED = [".git", ".obsidian", ".trash", ".stversions", "node_modules", ".telegram-uploads", ".wanda-uploads"] as const;
export const KNOWLEDGE_TOOL_EXCLUDED = [...KNOWLEDGE_BASE_EXCLUDED, ".agents", ".claude", ".stfolder", ".wrangler"] as const;

export function isValidInboxRelativePath(value: string): boolean {
  const trimmed = value.trim().replace(/\/+$/, "");
  if (!trimmed || trimmed === "." || trimmed.length > 128 || trimmed.includes("\0")) return false;
  if (isAbsolute(trimmed) || win32.isAbsolute(trimmed) || trimmed.includes("\\")) return false;
  const segments = trimmed.split("/");
  const excluded = new Set([...KNOWLEDGE_TOOL_EXCLUDED.map(s => s.toLowerCase()), "archive"]);
  return segments.every(seg => seg.length > 0 && seg !== "." && seg !== ".." && !excluded.has(seg.toLowerCase()));
}
