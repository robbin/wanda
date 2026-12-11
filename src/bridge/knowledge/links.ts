import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, posix, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { within } from "../../config.js";
import { redactHistory } from "../memory/history.js";
import {
  buildLinkIndex, enumerateKnowledgeFiles, extractMarkdownLinks, isValidRelativeKnowledgePath,
  KNOWLEDGE_SENSITIVE_GLOBS, KNOWLEDGE_TOOL_EXCLUDED, normalizeRelPosix, openKnowledgeContext,
  readSafeUtf8File, resolveLinkTarget, rgExecutable, runRgFileList, type KnowledgeBaseOptions, type ParsedLink,
} from "./fs.js";

export type KnowledgeLinksOptions = KnowledgeBaseOptions;
export type KnowledgeLinksDirection = "backlinks" | "outlinks" | "both";

export interface KnowledgeLinksInput {
  path: string;
  direction?: KnowledgeLinksDirection;
  includeArchive?: boolean;
  limit?: number;
}

export interface KnowledgeOutlink {
  line: number;
  raw: string;
  resolvedPath?: string;
  exists: boolean;
  kind: ParsedLink["kind"];
}

export interface KnowledgeBacklink {
  path: string;
  line: number;
  raw: string;
  kind: ParsedLink["kind"];
  snippet: string;
}

export type KnowledgeLinksResult = { kind: "error"; error: string; message: string } | {
  kind: "ok";
  engine: "rg" | "node";
  target: { path: string; exists: boolean };
  outlinks: KnowledgeOutlink[];
  backlinks: KnowledgeBacklink[];
  counts: { outlinks: number; brokenOutlinks: number; backlinks: number };
  truncated: boolean;
  budgetReached: boolean;
};

export const KNOWLEDGE_LINKS_LIMITS = {
  files: 2000,
  entries: 6000,
  depth: 12,
  fileBytes: 512 * 1024,
  readBytes: 8 * 1024 * 1024,
  milliseconds: 4000,
  rgBytes: 2 * 1024 * 1024,
  responseBytes: 8 * 1024,
  snippetChars: 140,
} as const;

const failure = (error: string, message: string): KnowledgeLinksResult => ({ kind: "error", error, message });

function parseInput(input: unknown): KnowledgeLinksInput | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return;
  const v = input as Record<string, unknown>;
  if (Object.keys(v).some(k => !["path", "direction", "includeArchive", "limit"].includes(k))) return;
  if (!isValidRelativeKnowledgePath(v.path)) return;
  const trimmedPath = v.path.trim().replace(/^\.\//, "");
  if (!trimmedPath || trimmedPath === "." || trimmedPath.endsWith("/")) return;
  if (v.direction !== undefined && v.direction !== "backlinks" && v.direction !== "outlinks" && v.direction !== "both") return;
  if (v.includeArchive !== undefined && typeof v.includeArchive !== "boolean") return;
  if (v.limit !== undefined && (typeof v.limit !== "number" || !Number.isInteger(v.limit) || v.limit < 1 || v.limit > 50)) return;
  return {
    path: trimmedPath,
    direction: v.direction as KnowledgeLinksDirection | undefined,
    includeArchive: v.includeArchive as boolean | undefined,
    limit: v.limit as number | undefined,
  };
}

function linkTargetsTarget(
  link: ParsedLink,
  resolved: { resolvedPath?: string; exists: boolean },
  targetRel: string,
  targetExists: boolean,
  hasExactCaseSibling: boolean,
): boolean {
  const targetNoExt = targetRel.toLowerCase().endsWith(".md") ? targetRel.slice(0, -3) : targetRel;
  if (resolved.resolvedPath) {
    if (resolved.resolvedPath === targetRel || `${resolved.resolvedPath}.md` === targetRel || resolved.resolvedPath === targetNoExt) return true;
    // Only fall back to case-insensitive match when no exact-case sibling distinguishes them.
    if (!hasExactCaseSibling) {
      const resLower = resolved.resolvedPath.toLowerCase();
      const targetLower = targetRel.toLowerCase();
      if (resLower === targetLower || `${resLower}.md` === targetLower || resLower === targetNoExt.toLowerCase()) return true;
    }
    return false;
  }
  // When checking dangling backlinks to a deleted/moved note, match bare wikilinks by basename as well.
  if (!targetExists && !resolved.exists && (link.kind === "wikilink" || link.kind === "embed")) {
    const rawTarget = link.target.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
    const targetLower = targetRel.toLowerCase();
    const targetNoExtLower = targetNoExt.toLowerCase();
    const targetBaseLower = posix.basename(targetLower);
    const targetBaseNoExtLower = targetBaseLower.endsWith(".md") ? targetBaseLower.slice(0, -3) : targetBaseLower;
    if (rawTarget === targetLower || rawTarget === targetNoExtLower) return true;
    if (!rawTarget.includes("/") && (rawTarget === targetBaseLower || rawTarget === targetBaseNoExtLower)) return true;
  }
  return false;
}

export function knowledgeLinks(options: KnowledgeLinksOptions, input: unknown): KnowledgeLinksResult {
  try {
    if (!options.knowledgeRoot) return failure("unavailable", "Knowledge links unavailable or disabled.");
    const args = parseInput(input);
    if (!args) return failure("invalid_input", "Invalid knowledge links arguments.");
    const start = performance.now(), limits = KNOWLEDGE_LINKS_LIMITS;
    const direction = args.direction ?? "both";
    const limit = args.limit ?? 25;
    const includeArchive = Boolean(args.includeArchive);
    const ctx = openKnowledgeContext(options, KNOWLEDGE_TOOL_EXCLUDED, includeArchive);
    const { root, clean, blocked, excludedDirectory, directories } = ctx;
    const remainingMs = () => limits.milliseconds - (performance.now() - start);
    const expired = () => remainingMs() <= 0;

    const targetRel = normalizeRelPosix(args.path);
    const targetAbs = resolve(root, targetRel);
    if (!within(targetAbs, root) || blocked(targetAbs) || clean(targetRel, targetRel.length) !== targetRel) {
      return failure("unavailable", "Knowledge links target is outside allowed scope.");
    }
    if (targetRel.split("/").some(seg => excludedDirectory(seg))) {
      return failure("unavailable", "Knowledge links target is in an excluded directory.");
    }

    let targetExists = false;
    try {
      const verifyParent = directories(dirname(targetAbs));
      verifyParent();
      const st = lstatSync(targetAbs);
      if (st.isSymbolicLink()) return failure("unavailable", "Knowledge links target is unsafe.");
      targetExists = st.isFile() && st.nlink === 1 && realpathSync(targetAbs) === targetAbs;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        return failure("unavailable", "Knowledge links target is unavailable or unsafe.");
      }
    }

    const verifyRootScope = directories(root);
    const inventory = enumerateKnowledgeFiles(ctx, root, verifyRootScope, {
      rgBinary: options.rgBinary,
      excluded: KNOWLEDGE_TOOL_EXCLUDED,
      includeArchive,
      maxFiles: limits.files,
      maxEntries: limits.entries,
      maxDepth: limits.depth,
      rgBytes: limits.rgBytes,
      remainingMs,
    });
    let budgetReached = inventory.budgetReached;
    let engine: "rg" | "node" = inventory.engine;
    const linkIndex = buildLinkIndex(inventory.files);

    let readBytes = 0;
    const allOutlinks: KnowledgeOutlink[] = [];
    let brokenOutlinks = 0;

    if ((direction === "outlinks" || direction === "both") && targetExists && !expired()) {
      const loaded = readSafeUtf8File(ctx, targetAbs, limits.fileBytes, limits.readBytes - readBytes);
      if (loaded.kind === "ok") {
        readBytes += loaded.value.bytesRead;
        const safe = redactHistory(loaded.value.raw);
        const safeLines = new Set(safe.split(/\r?\n/));
        const rawLines = loaded.value.raw.split(/\r?\n/);
        const parsed = extractMarkdownLinks(loaded.value.raw, expired);
        if (parsed.timedOut) budgetReached = true;
        for (const link of parsed.links) {
          const lineText = rawLines[link.line - 1] ?? "";
          if (!safeLines.has(redactHistory(lineText))) continue;
          const resolved = resolveLinkTarget(targetRel, link, linkIndex);
          if (!resolved.exists) brokenOutlinks++;
          allOutlinks.push({
            line: link.line,
            raw: clean(link.raw, 180),
            ...(resolved.resolvedPath ? { resolvedPath: clean(resolved.resolvedPath, 256) } : {}),
            exists: resolved.exists,
            kind: link.kind,
          });
        }
      } else if (loaded.kind === "budget") {
        budgetReached = true;
      }
    }

    const allBacklinks: KnowledgeBacklink[] = [];
    if ((direction === "backlinks" || direction === "both") && !expired()) {
      const base = basename(targetRel);
      const baseNoExt = base.toLowerCase().endsWith(".md") ? base.slice(0, -3) : base;
      const encodedNoExt = encodeURIComponent(baseNoExt);
      const searchTerms = [...new Set([
        baseNoExt,
        ...(base !== baseNoExt ? [base] : []),
        ...(encodedNoExt !== baseNoExt ? [encodedNoExt] : []),
        ...(/[i\u0307]/iu.test(baseNoExt) ? ["\u0130"] : []),
      ].filter(Boolean))];

      let candidates: string[] | undefined;
      const binary = rgExecutable(options.rgBinary);
      if (binary && searchTerms.length && !expired()) {
        const globs = KNOWLEDGE_TOOL_EXCLUDED.map(name => `!**/${name}/**`);
        if (!includeArchive) globs.push("!**/[Aa][Rr][Cc][Hh][Ii][Vv][Ee]/**");
        const exclusions = [...globs, ...KNOWLEDGE_SENSITIVE_GLOBS];
        const literalMatched = runRgFileList(
          binary,
          root,
          verifyRootScope,
          ["--files-with-matches", "--fixed-strings", "--ignore-case", "--max-filesize", "512K",
            ...searchTerms.flatMap(term => ["-e", term])],
          exclusions,
          remainingMs(),
          limits.rgBytes,
        );
        // Conservative superset: include any file containing a percent-encoded sequence on a line
        // with a Markdown link (`](` ... `%XX`), including destinations with nested parentheses.
        const encodedLinkMatched = literalMatched ? runRgFileList(
          binary,
          root,
          verifyRootScope,
          ["--files-with-matches", "--max-filesize", "512K", "-e", String.raw`\]\([^\n]*%[0-9a-fA-F]{2}`],
          exclusions,
          remainingMs(),
          limits.rgBytes,
        ) : undefined;
        if (literalMatched && encodedLinkMatched) {
          engine = "rg";
          candidates = [...new Set([...literalMatched, ...encodedLinkMatched].map(normalizeRelPosix))]
            .filter(p => p.toLowerCase().endsWith(".md"))
            .sort();
        } else {
          budgetReached = true;
        }
      }
      if (!candidates) {
        engine = "node";
        candidates = inventory.files.filter(p => p.toLowerCase().endsWith(".md"));
      }

      const hasExactCaseSibling = (linkIndex.lower.get(targetRel.toLowerCase())?.length ?? 0) > 1;
      let visited = 0;
      for (const candidateRel of candidates) {
        if (expired() || visited >= limits.files || readBytes >= limits.readBytes) { budgetReached = true; break; }
        if (!candidateRel || candidateRel === targetRel || (!hasExactCaseSibling && candidateRel.toLowerCase() === targetRel.toLowerCase())) continue;
        if (candidateRel.split("/").includes("..") || candidateRel.includes("\0")) continue;
        const abs = resolve(root, candidateRel);
        if (!within(abs, root) || blocked(abs) || clean(candidateRel, candidateRel.length) !== candidateRel) continue;
        visited++;
        const loaded = readSafeUtf8File(ctx, abs, limits.fileBytes, limits.readBytes - readBytes);
        if (loaded.kind === "budget") { budgetReached = true; break; }
        if (loaded.kind === "skip") { readBytes += loaded.chargedBytes; continue; }
        const { raw, bytesRead } = loaded.value;
        readBytes += bytesRead;
        const safe = redactHistory(raw);
        const safeLines = new Set(safe.split(/\r?\n/));
        const rawLines = raw.split(/\r?\n/);

        const parsed = extractMarkdownLinks(raw, expired);
        if (parsed.timedOut) { budgetReached = true; }
        for (const link of parsed.links) {
          const resolved = resolveLinkTarget(candidateRel, link, linkIndex);
          if (!linkTargetsTarget(link, resolved, targetRel, targetExists, hasExactCaseSibling)) continue;
          const rawLine = rawLines[link.line - 1] ?? "";
          const redactedLine = redactHistory(rawLine);
          if (!safeLines.has(redactedLine)) continue;
          const sanitizedLine = clean(redactedLine, redactedLine.length);
          const pos = sanitizedLine.indexOf(link.raw);
          const startAt = pos >= 0 ? Math.max(0, pos - 40) : 0;
          const snippet = sanitizedLine.slice(startAt, startAt + limits.snippetChars);
          allBacklinks.push({
            path: candidateRel,
            line: link.line,
            raw: clean(link.raw, 180),
            kind: link.kind,
            snippet,
          });
        }
      }
    }

    verifyRootScope();
    allBacklinks.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line));
    const outlinks = allOutlinks.slice(0, limit);
    const backlinks = allBacklinks.slice(0, limit);
    const response: KnowledgeLinksResult = {
      kind: "ok",
      engine,
      target: { path: targetRel, exists: targetExists },
      outlinks,
      backlinks,
      counts: { outlinks: allOutlinks.length, brokenOutlinks, backlinks: allBacklinks.length },
      truncated: outlinks.length < allOutlinks.length || backlinks.length < allBacklinks.length,
      budgetReached: budgetReached || expired(),
    };

    while (Buffer.byteLength(JSON.stringify(response)) > limits.responseBytes) {
      if (response.backlinks.length >= response.outlinks.length && response.backlinks.length) {
        response.backlinks.pop();
        response.truncated = true;
      } else if (response.outlinks.length) {
        response.outlinks.pop();
        response.truncated = true;
      } else break;
    }
    return response;
  } catch {
    return failure("unavailable", "Knowledge links unavailable or unsafe path.");
  }
}
