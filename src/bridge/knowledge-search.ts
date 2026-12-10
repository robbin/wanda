import { spawnSync } from "node:child_process";
import { accessSync, constants, closeSync, fstatSync, lstatSync, openSync, opendirSync, realpathSync, type Stats } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep, win32 } from "node:path";
import { performance } from "node:perf_hooks";
import { validateKnowledgeRoot, within } from "../config.js";
import { BinaryFileError, isProtectedStatePath, protectedStatePaths, readFdBounded } from "./file-safety.js";
import { redactHistory } from "./history.js";
import { sameMemoryFile } from "./memory.js";
import { isSensitivePath } from "../sensitive-paths.js";

export type KnowledgeSearchSort = "relevance" | "recent";
export interface KnowledgeSearchOptions { knowledgeRoot?: string; allowedRoots: string[]; stateFile: string; rgBinary?: string | null }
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
export const KNOWLEDGE_RG_PATHS = ["/opt/homebrew/bin/rg", "/usr/local/bin/rg", "/usr/bin/rg"] as const;
const excluded = [".git", ".obsidian", ".trash", ".stversions", "node_modules"];
const failure = (error: string, message: string): KnowledgeSearchResult => ({ kind: "error", error, message });
function unsafe(): never { throw new Error("knowledge_unavailable"); }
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
// Redact before clipping (including whole-document secrets reused on another line).
// Absolute local paths are not useful references in this relative-path-only tool.
function textCleaner(root: string): (text: string, limit: number) => string {
  const escaped = root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), tail = String.raw`[^\s"'<>)\]\x60]*`;
  const paths = new RegExp(String.raw`(^|[\s"'(\[=:\x60])(?:~\/${tail}|[A-Za-z]:\\${tail}|(?:${escaped}|\/(?:Users|home|etc|var|tmp|private|opt|root|srv|mnt|Volumes|Applications|Library|System|usr|bin|sbin|proc|dev))(?=\/|$|[\s"'<>)\]\x60])(?:\/${tail})?)`, "g");
  return (text, limit) => Array.from(redactHistory(text).replace(/[\p{Cc}\p{Cf}]/gu, "")
    .replace(paths, "$1[path hidden]")).slice(0, limit).join("");
}
function dateKeyFrom(text: string): number {
  let latest = 0;
  for (const m of text.matchAll(/(?:^|[^\d])((?:19|20)\d{2})-(0[1-9]|1[0-2])(?:-(0[1-9]|[12]\d|3[01]))?(?=$|[^\d])/g)) {
    const value = Number(m[1]) * 10000 + Number(m[2]) * 100 + (m[3] ? Number(m[3]) : 0);
    if (value > latest) latest = value;
  }
  return latest;
}
function metadata(text: string, redacted: string, clean: ReturnType<typeof textCleaner>, relPath: string): { title?: string; tags?: string[]; dateKey: number } {
  const front = /^---\r?\n([\s\S]{0,16384}?)\r?\n---(?:\r?\n|$)/.exec(text)?.[1];
  const scalar = (s: string) => s.trim().replace(/^(["'])([\s\S]*)\1$/, "$2");
  const rawTitle = front?.match(/^title:[ \t]*(.+)$/m)?.[1] ?? text.match(/^# +(.+?)\s*#*$/m)?.[1];
  // Parse structure before redaction: credential masking may consume YAML quotes or
  // brackets. Only retain values also surviving whole-document secret redaction.
  const surviving = (s: string) => redacted.includes(redactHistory(s));
  const title = rawTitle && surviving(scalar(rawTitle)) ? clean(scalar(rawTitle), 120) : undefined;
  let tags: string[] = [];
  const rawTags = front?.match(/^tags:[ \t]*(.*)$/m)?.[1]?.trim();
  if (rawTags) tags = rawTags.replace(/^\[|\]$/g, "").split(",").map(scalar);
  else {
    const block = front?.match(/^tags:[ \t]*\r?\n((?:[ \t]*- [^\r\n]+\r?\n?)+)/m)?.[1];
    if (block) tags = block.split(/\r?\n/).filter(Boolean).map(s => scalar(s.replace(/^[ \t]*- /, "")));
  }
  tags = tags.filter(s => s && surviving(s)).slice(0, 8).map(s => clean(s, 64));
  const frontDates = front ? [...front.matchAll(/^(?:date|updated|created|published)[a-z_-]*:[ \t]*(.+)$/gim)].map(m => m[1]!).join(" ") : "";
  const dateKey = Math.max(dateKeyFrom(relPath), dateKeyFrom(frontDates));
  return { ...(title ? { title } : {}), ...(tags.length ? { tags } : {}), dateKey };
}
function rgExecutable(injected: string | null | undefined): string | undefined {
  if (injected === null) return;
  for (const path of injected === undefined ? KNOWLEDGE_RG_PATHS : [injected]) {
    if (!isAbsolute(path)) continue;
    try { accessSync(path, constants.X_OK); return path; } catch { /* Offline Node fallback. */ }
  }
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
    const root = validateKnowledgeRoot(options.knowledgeRoot, options.allowedRoots, options.stateFile);
    const rootStat = lstatSync(root), rawRoot = resolve(options.knowledgeRoot), clean = textCleaner(root);
    const terms = [...new Set(args.query.toLowerCase().split(/\s+/u))];
    const anchor = terms.reduce((best, term) => term.length > best.length ? term : best);
    if (root !== rawRoot || !rootStat.isDirectory() || rootStat.isSymbolicLink()) unsafe();
    const scope = resolve(root, args.scope ?? ""), states = protectedStatePaths(options.stateFile);
    const blocked = (path: string) => isSensitivePath(path) || isProtectedStatePath(path, states);
    const excludedDirectory = (name: string) => excluded.includes(name.toLowerCase()) || (!args.includeArchive && name.toLowerCase() === "archive");
    const verifyRoot = () => {
      if (validateKnowledgeRoot(options.knowledgeRoot!, options.allowedRoots, options.stateFile) !== root ||
        !sameMemoryFile(rootStat, lstatSync(root)) || realpathSync(rawRoot) !== root) unsafe();
    };
    // Pin each parent and check again around every open/read; intermediate symlinks are
    // just as unsafe as leaf symlinks. Never return data from a changed directory chain.
    const directories = (path: string) => {
      if (!within(path, root)) unsafe();
      const parts = relative(root, path).split(sep).filter(Boolean);
      const chain: Array<{ path: string; stat: Stats }> = [{ path: root, stat: rootStat }];
      let current = root;
      for (const part of parts) {
        current = resolve(current, part);
        if (excludedDirectory(part) || blocked(current)) unsafe();
        const stat = lstatSync(current);
        if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(current) !== current) unsafe();
        chain.push({ path: current, stat });
      }
      const verify = () => {
        verifyRoot();
        for (const d of chain) {
          const now = lstatSync(d.path);
          if (!now.isDirectory() || now.isSymbolicLink() || !sameMemoryFile(d.stat, now) || realpathSync(d.path) !== d.path || blocked(d.path)) unsafe();
        }
      };
      verify(); return verify;
    };
    const verifyScope = directories(scope);
    let budgetReached = false, engine: "rg" | "node" = "node", visited = 0, readBytes = 0;
    const expired = () => performance.now() - start >= limits.milliseconds;
    let candidates: string[] | undefined;
    const binary = rgExecutable(options.rgBinary);
    if (binary && !expired()) {
      const globs = excluded.map(name => `!**/${name}/**`);
      if (!args.includeArchive) globs.push("!**/[Aa][Rr][Cc][Hh][Ii][Vv][Ee]/**");
      const sensitiveGlobs = [
        ...[".ssh", ".gnupg", ".aws", ".kube", ".docker", ".config/{gh,gcloud,wanda,agy-telegram-bot}", ".wanda/state", ".wanda/profiles/*/state", ".git/config", ".gemini/config"].flatMap(name => [`!**/${name}`, `!**/${name}/**`]),
        ...[".env", ".env.*", ".npmrc", ".pypirc", ".netrc", ".git-credentials", ".pgpass", "authorized_keys", "known_hosts",
          "auth.json", "mcp-auth.json", "oauth_creds.json", "application_default_credentials.json", "credentials", "credentials.*", "token.json", "secrets.{json,yml,yaml}",
          "id_{rsa,ed25519,ecdsa,dsa}*", "*.{pem,key,p12,pfx,jks,kdbx,ppk,crt,cer,der}", "*service{,-,_}account*.json"].map(name => `!**/${name}`),
        "!**/.gemini/**/{oauth*,auth*}", "!**/.gemini/**/{oauth*,auth*}/**",
      ];
      const names = (flags: string[], exclusions: string[]): string[] | undefined => {
        if (expired()) return;
        verifyScope();
        const run = spawnSync(binary, [...flags, "--hidden", "--no-ignore", "--no-follow", "--null", "--glob-case-insensitive",
          ...exclusions.flatMap(g => ["--glob", g]), "--", "."], {
          cwd: scope, env: {}, shell: false, timeout: Math.max(1, Math.floor(limits.milliseconds - (performance.now() - start))),
          maxBuffer: limits.rgBytes, killSignal: "SIGKILL", encoding: "utf8",
        });
        verifyScope();
        if (!run.error && !run.signal && (run.status === 0 || run.status === 1))
          return run.status === 1 ? [] : run.stdout.split("\0").filter(Boolean);
      };
      const all = names(["--files"], globs);
      if (all) {
        // JS lowercasing expands U+0130 to i + combining dot; rg's simple case folding
        // does not. Conservatively include these files and let the final matcher decide.
        const patterns = [anchor, ...(/[i\u0307]/u.test(anchor) ? ["\u0130"] : [])];
        const body = names(["--files-with-matches", "--fixed-strings", "--ignore-case", "--max-filesize", "512K",
          ...patterns.flatMap(term => ["-e", term])], [...globs, ...sensitiveGlobs]);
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
      let fd: number | undefined;
      try {
        const verify = directories(dirname(path)), before = lstatSync(path);
        if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size > limits.fileBytes || !(before.mode & 0o444)) continue;
        const allowance = Math.min(limits.fileBytes, limits.readBytes - readBytes - 1);
        if (before.size > allowance) { budgetReached = true; break; }
        fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        const check = () => {
          verify();
          const stat = fstatSync(fd!), now = lstatSync(path);
          if (!stat.isFile() || stat.nlink !== 1 || stat.size > allowance || !now.isFile() || now.nlink !== 1 ||
            !sameMemoryFile(before, stat) || !sameMemoryFile(stat, now) || realpathSync(path) !== path) unsafe();
          return stat;
        };
        const stat = check();
        // Charge the maximum possible read on failure, so racing/growing files cannot
        // turn retries/skips into an unbounded amount of I/O.
        readBytes += allowance + 1;
        let data: Buffer;
        try { data = readFdBounded(fd, allowance, { rejectBinary: true }); }
        catch (error) {
          if (error instanceof BinaryFileError) readBytes -= allowance + 1 - error.bytesRead;
          throw error;
        }
        readBytes -= allowance + 1 - data.length;
        const after = check();
        if (data.includes(0) || stat.size !== data.length || stat.size !== after.size || stat.mtimeMs !== after.mtimeMs || stat.ctimeMs !== after.ctimeMs) continue;
        const raw = new TextDecoder("utf-8", { fatal: true }).decode(data), lower = raw.toLowerCase(), lowerPath = rel.toLowerCase();
        if (!terms.every(term => lowerPath.includes(term) || lower.includes(term))) continue;
        const safe = redactHistory(raw), { dateKey, ...meta } = metadata(raw, safe, clean, rel), pathTerms = terms.filter(term => lowerPath.includes(term)).length;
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
        const updatedAt = new Date(mtimeSec * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
        hits.push({ hit: { path: rel, updatedAt, ...meta, pathMatched: pathTerms > 0, matches }, priority: pathTerms + titleTerms, score, mtimeSec, dateKey });
      } catch { /* Skip unsafe/unreadable/binary files without exposing native error paths. */ }
      finally { if (fd !== undefined) closeSync(fd); }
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
