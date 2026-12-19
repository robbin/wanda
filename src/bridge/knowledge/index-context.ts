import { basename } from "node:path";
import { cleanMemoryText, scanMemory } from "../../core/reference-text.js";
import { containsHighRiskSecret, redactHistory } from "../../core/text-redaction.js";
import type { InstructionsOptions } from "../instruction-options.js";
import { extractNoteTitle, openKnowledgeContext, walkVault } from "./fs.js";

const FOLDED = new Set(["inbox", "bookmarks", "assets", "attachments", "archive", "clips", "clippings"]);
const LIMITS = { depth: 2, files: 256, entries: 1024, milliseconds: 500, rgBytes: 0, visibleOnly: true, deferRootDirs: FOLDED };
const MAX_INDEX_BYTES = 1536, MAX_NOTES = 15, HEAD_BYTES = 2048;

function unsafe(value: string) {
  return scanMemory(value).length > 0 || containsHighRiskSecret(value);
}

function indexTitle(raw: string, filename: string) {
  const title = extractNoteTitle(raw.replace(/^\uFEFF/, ""));
  // A credential assignment elsewhere in the prefix can identify an otherwise innocuous title.
  if (title && !redactHistory(raw).includes(title)) return;
  const value = title || filename.slice(0, -3);
  if (unsafe(value)) return;
  const clean = cleanMemoryText(value).replace(/[\p{Cc}\p{Cf}\[\]<>|]+/gu, " ").replace(/\s+/g, " ").trim();
  if (!clean || (clean !== value && unsafe(clean))) return;
  const clipped = Array.from(clean).slice(0, 48).join("").trimEnd();
  return clipped !== clean && unsafe(clipped) ? undefined : clipped;
}

export function buildKnowledgeIndexContext(options: InstructionsOptions) {
  const empty = { index: "", skipped: false };
  if (!options.knowledgeRoot) return empty;
  let ctx;
  try { ctx = openKnowledgeContext({ ...options, singleLink: true, rgBinary: null }, undefined, true); }
  catch { return empty; }
  try {
    const vault = walkVault(ctx, ctx.root, LIMITS);
    // Group case variants so the reserved footer has at most one entry per folded name.
    const counts = new Map<string, { name: string; count: number }>();
    const notes: { path: string; mtimeMs: number }[] = [];
    let skipped = vault.walkError;
    for (const path of vault.files) {
      const stat = vault.stats.get(path)!;
      const top = path.split("/", 1)[0]!, key = top.toLowerCase();
      // Never open a folded file, even to determine whether it is Markdown.
      if (top !== path && FOLDED.has(key)) {
        if (!(stat.mode & 0o444)) { skipped = true; continue; }
        const group = counts.get(key);
        if (group) group.count++;
        else counts.set(key, { name: top, count: 1 });
        continue;
      }
      if (!/\.md$/i.test(path) || /^(?:agents|readme|claude)\.md$/i.test(basename(path))) continue;
      if (!(stat.mode & 0o444)) { skipped = true; continue; }
      notes.push({ path, mtimeMs: stat.mtimeMs });
    }
    const dirs = counts.size ? "dirs: " + [...counts.values()].map(({ name, count }) => `${name}/ (${count})`).join(", ") : "";
    let remaining = MAX_INDEX_BYTES - Buffer.byteLength(dirs);
    const lines: string[] = [];
    notes.sort((a, b) => b.mtimeMs - a.mtimeMs || (a.path < b.path ? -1 : 1));
    for (const { path, mtimeMs } of notes) {
      if (lines.length === MAX_NOTES) break;
      if (vault.expired()) { skipped = true; break; }
      // Paths must be addressable verbatim: omit unsafe names rather than rewriting them.
      if (cleanMemoryText(path) !== path || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\[\]<>|]/u.test(path) || unsafe(path)) {
        skipped = true; continue;
      }
      const head = vault.read(path, HEAD_BYTES, Infinity, true);
      if (head.kind !== "ok") { skipped = true; continue; }
      const title = indexTitle(head.value.raw, basename(path));
      if (!title) skipped = true;
      const line = path + (title ? " | " + title : "") + " (" + new Date(mtimeMs).toISOString().slice(0, 10) + ")";
      // The prefix can identify a credential repeated in the path or reconstructed by title cleaning.
      const suffix = "\n" + line;
      if (!redactHistory(head.value.raw + suffix).endsWith(suffix)) { skipped = true; continue; }
      const bytes = Buffer.byteLength(line) + (lines.length || dirs ? 1 : 0);
      if (bytes > remaining) break;
      lines.push(line);
      remaining -= bytes;
    }
    if (dirs) lines.push(dirs);
    return { index: lines.join("\n"), skipped: skipped || vault.expired() };
  } catch { return { index: "", skipped: true }; }
}
