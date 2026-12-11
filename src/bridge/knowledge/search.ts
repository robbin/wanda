import { lstatSync, opendirSync } from "node:fs";
import { isAbsolute, relative, resolve, sep, win32 } from "node:path";
import { performance } from "node:perf_hooks";
import { within } from "../../config.js";
import { redactHistory } from "../memory/history.js";
import {
  extractNoteMetadata, formatUtcTimestamp, KNOWLEDGE_BASE_EXCLUDED, KNOWLEDGE_RG_PATHS, KNOWLEDGE_SENSITIVE_GLOBS,
  openKnowledgeContext, readSafeUtf8File, rgExecutable, runRgFileList, type KnowledgeBaseOptions,
} from "./fs.js";

export { KNOWLEDGE_RG_PATHS };
export type KnowledgeSearchSort = "relevance" | "recent";
export type KnowledgeSearchOptions = KnowledgeBaseOptions;
export interface KnowledgeSearchInput { query: string; scope?: string; includeArchive?: boolean; limit?: number; sort?: KnowledgeSearchSort }
export interface KnowledgeSearchHit {
  path: string; updatedAt: string; title?: string; tags?: string[]; pathMatched: boolean; matches: Array<{ line: number; snippet: string }>;
}
export type KnowledgeSearchResult = { kind: "error"; error: string; message: string } | {
  kind: "ok"; engine: "rg" | "node"; scope: string; query: string; totalMatched: number;
  truncated: boolean; budgetReached: boolean; results: KnowledgeSearchHit[];
};
export const KNOWLEDGE_SEARCH_LIMITS = { fileBytes: 512 * 1024, files: 2000, entries: 6000, depth: 12,
  readBytes: 8 * 1024 * 1024, milliseconds: 4000, rgBytes: 2 * 1024 * 1024, responseBytes: 7 * 1024, maxMatches: 2, snippetChars: 140 } as const;

const failure = (error: string, message: string): KnowledgeSearchResult => ({ kind: "error", error, message });

function parseInput(input: unknown): KnowledgeSearchInput | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return;
  const v = input as Record<string, unknown>;
  if (Object.keys(v).some(k => !["query", "scope", "includeArchive", "limit", "sort"].includes(k)) ||
    typeof v.query !== "string" || !v.query.trim() || v.query.trim().length > 256 || v.query.includes("\0") ||
    v.query.trim().split(/\s+/u).length > 8 ||
    (v.scope !== undefined && (typeof v.scope !== "string" || v.scope.length > 256 || v.scope.includes("\0") ||
      isAbsolute(v.scope) || win32.isAbsolute(v.scope) || v.scope.includes("\\") || v.scope.split("/").includes(".."))) ||
    (v.includeArchive !== undefined && typeof v.includeArchive !== "boolean") ||
    (v.limit !== undefined && (typeof v.limit !== "number" || !Number.isInteger(v.limit) || v.limit < 1 || v.limit > 20)) ||
    (v.sort !== undefined && v.sort !== "relevance" && v.sort !== "recent")) return;
  return { query: v.query.trim(), scope: v.scope as string | undefined, includeArchive: v.includeArchive as boolean | undefined,
    limit: v.limit as number | undefined, sort: v.sort as KnowledgeSearchSort | undefined };
}

/** Any AND match must contain the anchor in its root-relative path or content. rg
 * returns only that union's filenames, never content. All returned reference data still
 * comes from the shared guarded Node reader, AND matcher, redactor and ranker. */
export function knowledgeSearch(options: KnowledgeSearchOptions, input: unknown): KnowledgeSearchResult {
  try {
    if (!options.knowledgeRoot) return failure("unavailable", "Knowledge search unavailable or disabled.");
    const args = parseInput(input);
    if (!args) return failure("invalid_input", "Invalid knowledge search arguments.");
    const start = performance.now(), limits = KNOWLEDGE_SEARCH_LIMITS;
    const ctx = openKnowledgeContext(options, KNOWLEDGE_BASE_EXCLUDED, Boolean(args.includeArchive));
    const { root, clean, blocked, excludedDirectory, directories } = ctx;
    const terms = [...new Set(args.query.toLowerCase().split(/\s+/u))];
    const anchor = terms.reduce((best, term) => term.length > best.length ? term : best);
    const scope = resolve(root, args.scope ?? "");
    const verifyScope = directories(scope);
    let budgetReached = false, engine: "rg" | "node" = "node", visited = 0, readBytes = 0;
    const expired = () => performance.now() - start >= limits.milliseconds;
    let candidates: string[] | undefined;
    const binary = rgExecutable(options.rgBinary);
    if (binary && !expired()) {
      const globs = KNOWLEDGE_BASE_EXCLUDED.map(name => `!**/${name}/**`);
      if (!args.includeArchive) globs.push("!**/[Aa][Rr][Cc][Hh][Ii][Vv][Ee]/**");
      const names = (flags: string[], exclusions: string[]) =>
        runRgFileList(binary, scope, verifyScope, flags, exclusions, limits.milliseconds - (performance.now() - start), limits.rgBytes);
      const all = names(["--files"], globs);
      if (all) {
        // JS lowercasing expands U+0130 to i + combining dot; rg's simple case folding
        // does not. Conservatively include these files and let the final matcher decide.
        const patterns = [anchor, ...(/[i\u0307]/u.test(anchor) ? ["\u0130"] : [])];
        const body = names(["--files-with-matches", "--fixed-strings", "--ignore-case", "--max-filesize", "512K",
          ...patterns.flatMap(term => ["-e", term])], [...globs, ...KNOWLEDGE_SENSITIVE_GLOBS]);
        if (body) {
          const pathHits = all.filter(candidate => {
            const path = resolve(scope, candidate), rel = relative(root, path).toLowerCase();
            // Keep safe exceptions (also directory names) to broad sensitive globs.
            // Enumeration returns names only; the final reader still checks every parent.
            const exception = !blocked(path) && rel.split(sep).some(name =>
              /^\.env\./.test(name) && /\.(example|sample|template)$/.test(name) ||
              /^id_(rsa|ed25519|ecdsa|dsa)/.test(name) && name.endsWith(".pub"));
            return exception || rel.includes(anchor);
          });
          engine = "rg"; candidates = [...new Set([...pathHits, ...body])].sort();
        }
      }
      if (!candidates) budgetReached = true; // Never use either partial set as a complete inventory.
    }
    if (!candidates) {
      candidates = [];
      let entries = 0;
      const walk = (dir: string, depth: number) => {
        if (expired() || entries >= limits.entries || candidates!.length >= limits.files) { budgetReached = true; return; }
        if (depth > limits.depth) { budgetReached = true; return; }
        const verify = directories(dir), names: string[] = [];
        const handle = opendirSync(dir);
        try {
          for (let entry; (entry = handle.readSync());) {
            if (++entries > limits.entries || expired()) { budgetReached = true; break; }
            names.push(entry.name);
          }
        } finally { handle.closeSync(); }
        verify();
        for (const name of names.sort()) {
          if (expired() || candidates!.length >= limits.files) { budgetReached = true; break; }
          const path = resolve(dir, name);
          if (blocked(path)) continue;
          try {
            const stat = lstatSync(path);
            if (stat.isSymbolicLink()) continue;
            if (stat.isDirectory()) { if (!excludedDirectory(name)) walk(path, depth + 1); }
            else if (stat.isFile()) candidates!.push(relative(scope, path));
          } catch { /* Unreadable or concurrently removed entries are never opened. */ }
        }
      };
      walk(scope, 0);
    }
    const hits: Array<{ hit: KnowledgeSearchHit; priority: number; score: number; mtimeSec: number; dateKey: number }> = [];
    for (const candidate of candidates.sort()) {
      if (expired() || visited >= limits.files || readBytes >= limits.readBytes) { budgetReached = true; break; }
      visited++;
      if (isAbsolute(candidate) || candidate.split(/[\\/]/).includes("..") || candidate.includes("\0")) continue;
      if (candidate.replace(/^\.\//, "").split("/").length - 1 > limits.depth) { budgetReached = true; continue; }
      const path = resolve(scope, candidate), rel = relative(root, path).split(sep).join("/");
      if (!within(path, scope) || blocked(path) || clean(rel, rel.length) !== rel) continue;
      const loaded = readSafeUtf8File(ctx, path, limits.fileBytes, limits.readBytes - readBytes);
      if (loaded.kind === "budget") { budgetReached = true; break; }
      if (loaded.kind === "skip") { readBytes += loaded.chargedBytes; continue; }
      const { raw, stat, bytesRead } = loaded.value;
      readBytes += bytesRead;
      const lower = raw.toLowerCase(), lowerPath = rel.toLowerCase();
      if (!terms.every(term => lowerPath.includes(term) || lower.includes(term))) continue;
      const safe = redactHistory(raw), { dateKey, ...meta } = extractNoteMetadata(raw, safe, clean, rel);
      const pathTerms = terms.filter(term => lowerPath.includes(term)).length;
      const titleTerms = terms.filter(term => meta.title?.toLowerCase().includes(term)).length;
      const matches: KnowledgeSearchHit["matches"] = [];
      let score = 0;
      const safeLines = new Set(safe.split(/\r?\n/));
      for (const [index, line] of raw.split(/\r?\n/).entries()) {
        if (!terms.some(term => line.toLowerCase().includes(term))) continue;
        const redacted = redactHistory(line);
        // Whole-document redaction can hide multiline keys and reused secret values.
        // Only emit lines surviving that pass; retain ORIGINAL file line numbers.
        if (!safeLines.has(redacted)) continue;
        const sanitized = clean(redacted, redacted.length);
        const positions = terms.map(term => sanitized.toLowerCase().indexOf(term)).filter(n => n >= 0);
        if (!positions.length) continue;
        score += positions.length;
        if (matches.length < limits.maxMatches) {
          const at = Math.max(0, Math.min(...positions) - 40);
          matches.push({ line: index + 1, snippet: sanitized.slice(at, at + limits.snippetChars) });
        }
      }
      const mtimeSec = Math.floor(stat.mtimeMs / 1000);
      hits.push({ hit: { path: rel, updatedAt: formatUtcTimestamp(stat.mtimeMs), ...meta, pathMatched: pathTerms > 0, matches }, priority: pathTerms + titleTerms, score, mtimeSec, dateKey });
    }
    verifyScope();
    const byPath = (a: { hit: KnowledgeSearchHit }, b: { hit: KnowledgeSearchHit }) => a.hit.path < b.hit.path ? -1 : a.hit.path > b.hit.path ? 1 : 0;
    hits.sort(args.sort === "recent"
      ? (a, b) => b.mtimeSec - a.mtimeSec || b.dateKey - a.dateKey || b.priority - a.priority || b.score - a.score || byPath(a, b)
      : (a, b) => b.priority - a.priority || b.score - a.score || b.mtimeSec - a.mtimeSec || b.dateKey - a.dateKey || byPath(a, b));
    const results = hits.slice(0, args.limit ?? 8).map(h => h.hit);
    const response: KnowledgeSearchResult = { kind: "ok", engine, scope: clean(relative(root, scope).split(sep).join("/") || ".", 256),
      query: clean(args.query, 256), totalMatched: hits.length, truncated: hits.length > results.length,
      budgetReached: budgetReached || expired(), results };
    while (Buffer.byteLength(JSON.stringify(response)) > limits.responseBytes && results.length) { results.pop(); response.truncated = true; }
    return response;
  } catch { return failure("unavailable", "Knowledge search unavailable or unsafe scope."); }
}
