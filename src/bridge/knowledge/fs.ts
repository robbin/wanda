import { spawnSync } from "node:child_process";
import { accessSync, constants, closeSync, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync, type Stats } from "node:fs";
import { basename, dirname, isAbsolute, posix, relative, resolve, sep, win32 } from "node:path";
import { validateKnowledgeRoot, within } from "../../config.js";
import { isSensitivePath } from "../../sensitive-paths.js";
import { BinaryFileError, isProtectedStatePath, protectedStatePaths, readFdBounded } from "../file-safety.js";
import { redactHistory } from "../memory/history.js";
import { sameMemoryFile } from "../memory/memory.js";

export const KNOWLEDGE_RG_PATHS = ["/opt/homebrew/bin/rg", "/usr/local/bin/rg", "/usr/bin/rg"] as const;
export const KNOWLEDGE_BASE_EXCLUDED = [".git", ".obsidian", ".trash", ".stversions", "node_modules"] as const;
export const KNOWLEDGE_TOOL_EXCLUDED = [...KNOWLEDGE_BASE_EXCLUDED, ".agents", ".claude", ".stfolder", ".wrangler"] as const;
export const KNOWLEDGE_SENSITIVE_GLOBS = [
  ...[".ssh", ".gnupg", ".aws", ".kube", ".docker", ".config/{gh,gcloud,wanda,agy-telegram-bot}", ".wanda/state", ".wanda/bots/*/state", ".wanda/profiles/*/state", ".git/config", ".gemini/config"].flatMap(name => [`!**/${name}`, `!**/${name}/**`]),
  ...[".env", ".env.*", ".npmrc", ".pypirc", ".netrc", ".git-credentials", ".pgpass", "authorized_keys", "known_hosts",
    "auth.json", "mcp-auth.json", "oauth_creds.json", "application_default_credentials.json", "credentials", "credentials.*", "token.json", "secrets.{json,yml,yaml}",
    "id_{rsa,ed25519,ecdsa,dsa}*", "*.{pem,key,p12,pfx,jks,kdbx,ppk,crt,cer,der}", "*service{,-,_}account*.json"].map(name => `!**/${name}`),
  "!**/.gemini/**/{oauth*,auth*}", "!**/.gemini/**/{oauth*,auth*}/**",
] as const;

export interface KnowledgeBaseOptions {
  knowledgeRoot?: string;
  knowledgeInbox?: string;
  allowedRoots: string[];
  stateFile: string;
  rgBinary?: string | null;
}

export interface KnowledgeContext {
  root: string;
  rootStat: Stats;
  clean: (text: string, limit: number) => string;
  blocked: (path: string) => boolean;
  excludedDirectory: (name: string) => boolean;
  verifyRoot: () => void;
  directories: (path: string) => () => void;
}

export interface SafeReadResult {
  raw: string;
  stat: Stats;
  bytesRead: number;
}

export interface ParsedLink {
  line: number;
  raw: string;
  target: string;
  kind: "wikilink" | "embed" | "markdown";
}

export interface FileInventory {
  engine: "rg" | "node";
  files: string[];
  budgetReached: boolean;
}

export interface InboxInfo {
  path: string;
  absPath: string;
  source: "configured" | "detected" | "default";
  exists: boolean;
}

export type InboxChainStatus = "exists" | "missing" | "invalid";

export interface PrefixCheckFs {
  lstatSync: typeof lstatSync;
  realpathSync: typeof realpathSync;
}

export function knowledgeUnsafe(): never {
  throw new Error("knowledge_unavailable");
}

export function isValidRelativeKnowledgePath(raw: unknown, maxLength = 256): raw is string {
  if (typeof raw !== "string" || !raw || raw.length > maxLength || raw.includes("\0")) return false;
  if (isAbsolute(raw) || win32.isAbsolute(raw) || raw.includes("\\")) return false;
  const parts = raw.split("/");
  return !parts.includes("..");
}

export function normalizeRelPosix(rel: string): string {
  return rel.split(sep).join("/").replace(/^\.\//, "");
}

export function textCleaner(root: string): (text: string, limit: number) => string {
  const escaped = root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), tail = String.raw`[^\s"'<>)\]\x60]*`;
  const paths = new RegExp(String.raw`(^|[\s"'(\[=:\x60])(?:~\/${tail}|[A-Za-z]:\\${tail}|(?:${escaped}|\/(?:Users|home|etc|var|tmp|private|opt|root|srv|mnt|Volumes|Applications|Library|System|usr|bin|sbin|proc|dev))(?=\/|$|[\s"'<>)\]\x60])(?:\/${tail})?)`, "g");
  return (text, limit) => Array.from(redactHistory(text).replace(/[\p{Cc}\p{Cf}]/gu, "")
    .replace(paths, "$1[path hidden]")).slice(0, limit).join("");
}

export function rgExecutable(injected: string | null | undefined): string | undefined {
  if (injected === null) return;
  for (const path of injected === undefined ? KNOWLEDGE_RG_PATHS : [injected]) {
    if (!isAbsolute(path)) continue;
    try { accessSync(path, constants.X_OK); return path; } catch { /* Offline Node fallback. */ }
  }
}

export function isValidInboxRelativePath(value: string): boolean {
  const trimmed = value.trim().replace(/\/+$/, "");
  if (!trimmed || trimmed === "." || trimmed.length > 128 || trimmed.includes("\0")) return false;
  if (isAbsolute(trimmed) || win32.isAbsolute(trimmed) || trimmed.includes("\\")) return false;
  const segments = trimmed.split("/");
  const excluded = new Set([...KNOWLEDGE_TOOL_EXCLUDED.map(s => s.toLowerCase()), "archive"]);
  return segments.every(seg => seg.length > 0 && seg !== "." && seg !== ".." && !excluded.has(seg.toLowerCase()));
}

/**
 * Inspects every prefix segment from `knowledgeRoot` through `inboxRel`.
 * Allows a missing suffix (to be created on first capture) while rejecting any
 * existing non-directory, symlink (including dangling symlinks), sensitive path
 * or protected state overlap along the chain.
 */
export function validateInboxPrefixChain(
  knowledgeRoot: string,
  inboxRel: string,
  stateFile: string,
  fsOps: PrefixCheckFs = { lstatSync, realpathSync },
): InboxChainStatus {
  const cleaned = inboxRel.trim().replace(/\/+$/, "");
  if (!isValidInboxRelativePath(cleaned)) return "invalid";
  const root = resolve(knowledgeRoot);
  const abs = resolve(root, cleaned);
  const states = protectedStatePaths(stateFile);
  const blocked = (p: string) => isSensitivePath(p) || isProtectedStatePath(p, states) || states.some(s => within(s, p));
  if (!within(abs, root) || blocked(abs)) return "invalid";

  // Verify the knowledge root itself is a real non-symlink directory when it exists.
  try {
    const rootStat = fsOps.lstatSync(root);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || fsOps.realpathSync(root) !== root) return "invalid";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    return "invalid";
  }

  let current = root;
  let missingSuffix = false;
  for (const segment of cleaned.split("/")) {
    current = resolve(current, segment);
    if (!within(current, root) || blocked(current)) return "invalid";
    if (missingSuffix) continue;
    try {
      const st = fsOps.lstatSync(current);
      if (!st.isDirectory() || st.isSymbolicLink() || fsOps.realpathSync(current) !== current) return "invalid";
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        missingSuffix = true;
      } else {
        return "invalid";
      }
    }
  }
  return missingSuffix ? "missing" : "exists";
}

export function openKnowledgeContext(
  options: KnowledgeBaseOptions,
  excluded: readonly string[] = KNOWLEDGE_TOOL_EXCLUDED,
  includeArchive = false,
): KnowledgeContext {
  if (!options.knowledgeRoot) knowledgeUnsafe();
  const root = validateKnowledgeRoot(options.knowledgeRoot, options.allowedRoots, options.stateFile);
  const rootStat = lstatSync(root), rawRoot = resolve(options.knowledgeRoot), clean = textCleaner(root);
  if (root !== rawRoot || !rootStat.isDirectory() || rootStat.isSymbolicLink()) knowledgeUnsafe();
  const states = protectedStatePaths(options.stateFile);
  const blocked = (path: string) => isSensitivePath(path) || isProtectedStatePath(path, states);
  const excludedSet = new Set(excluded.map(name => name.toLowerCase()));
  const excludedDirectory = (name: string) => excludedSet.has(name.toLowerCase()) || (!includeArchive && name.toLowerCase() === "archive");
  const verifyRoot = () => {
    if (validateKnowledgeRoot(options.knowledgeRoot!, options.allowedRoots, options.stateFile) !== root ||
      !sameMemoryFile(rootStat, lstatSync(root)) || realpathSync(rawRoot) !== root) knowledgeUnsafe();
  };
  const directories = (path: string) => {
    if (!within(path, root)) knowledgeUnsafe();
    const parts = relative(root, path).split(sep).filter(Boolean);
    const chain: Array<{ path: string; stat: Stats }> = [{ path: root, stat: rootStat }];
    let current = root;
    for (const part of parts) {
      current = resolve(current, part);
      if (excludedDirectory(part) || blocked(current)) knowledgeUnsafe();
      const stat = lstatSync(current);
      if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(current) !== current) knowledgeUnsafe();
      chain.push({ path: current, stat });
    }
    const verify = () => {
      verifyRoot();
      for (const d of chain) {
        const now = lstatSync(d.path);
        if (!now.isDirectory() || now.isSymbolicLink() || !sameMemoryFile(d.stat, now) || realpathSync(d.path) !== d.path || blocked(d.path)) knowledgeUnsafe();
      }
    };
    verify();
    return verify;
  };
  return { root, rootStat, clean, blocked, excludedDirectory, verifyRoot, directories };
}

export function runRgFileList(
  binary: string,
  cwd: string,
  verifyCwd: () => void,
  flags: string[],
  exclusions: string[],
  timeoutMs: number,
  maxBuffer: number,
): string[] | undefined {
  if (timeoutMs < 1) return;
  verifyCwd();
  const run = spawnSync(binary, [
    ...flags, "--hidden", "--no-ignore", "--no-follow", "--null", "--glob-case-insensitive",
    ...exclusions.flatMap(g => ["--glob", g]), "--", ".",
  ], {
    cwd, env: {}, shell: false, timeout: Math.max(1, Math.floor(timeoutMs)),
    maxBuffer, killSignal: "SIGKILL", encoding: "utf8",
  });
  verifyCwd();
  if (!run.error && !run.signal && (run.status === 0 || run.status === 1)) {
    return run.status === 1 ? [] : run.stdout.split("\0").filter(Boolean);
  }
}

export function enumerateKnowledgeFiles(
  ctx: KnowledgeContext,
  scope: string,
  verifyScope: () => void,
  options: {
    rgBinary?: string | null;
    excluded: readonly string[];
    includeArchive: boolean;
    maxFiles: number;
    maxEntries: number;
    maxDepth: number;
    rgBytes: number;
    remainingMs: () => number;
  },
): FileInventory {
  const binary = rgExecutable(options.rgBinary);
  if (binary && options.remainingMs() > 0) {
    const globs = options.excluded.map(name => `!**/${name}/**`);
    if (!options.includeArchive) globs.push("!**/[Aa][Rr][Cc][Hh][Ii][Vv][Ee]/**");
    const listed = runRgFileList(binary, scope, verifyScope, ["--files"], globs, options.remainingMs(), options.rgBytes);
    if (listed) {
      const files: string[] = [];
      let budgetReached = false;
      for (const candidate of listed.sort()) {
        if (files.length >= options.maxFiles) { budgetReached = true; break; }
        const cleaned = normalizeRelPosix(candidate);
        if (!cleaned || isAbsolute(cleaned) || cleaned.split("/").includes("..") || cleaned.includes("\0")) continue;
        if (cleaned.split("/").length - 1 > options.maxDepth) { budgetReached = true; continue; }
        const abs = resolve(scope, cleaned);
        if (!within(abs, scope) || ctx.blocked(abs)) continue;
        files.push(cleaned);
      }
      return { engine: "rg", files, budgetReached };
    }
  }
  const files: string[] = [];
  let entries = 0, budgetReached = false;
  const walk = (dir: string, depth: number) => {
    if (options.remainingMs() <= 0 || entries >= options.maxEntries || files.length >= options.maxFiles) { budgetReached = true; return; }
    if (depth > options.maxDepth) { budgetReached = true; return; }
    const verify = ctx.directories(dir), names: string[] = [];
    const handle = opendirSync(dir);
    try {
      for (let entry; (entry = handle.readSync());) {
        if (++entries > options.maxEntries || options.remainingMs() <= 0) { budgetReached = true; break; }
        names.push(entry.name);
      }
    } finally { handle.closeSync(); }
    verify();
    for (const name of names.sort()) {
      if (options.remainingMs() <= 0 || files.length >= options.maxFiles) { budgetReached = true; break; }
      const path = resolve(dir, name);
      if (ctx.blocked(path)) continue;
      try {
        const stat = lstatSync(path);
        if (stat.isSymbolicLink()) continue;
        if (stat.isDirectory()) { if (!ctx.excludedDirectory(name)) walk(path, depth + 1); }
        else if (stat.isFile()) files.push(normalizeRelPosix(relative(scope, path)));
      } catch { /* Skip unreadable or concurrently removed entries. */ }
    }
  };
  walk(scope, 0);
  return { engine: "node", files, budgetReached };
}

export function readSafeUtf8File(
  ctx: KnowledgeContext,
  path: string,
  maxBytes: number,
  remainingBudget?: number,
): { kind: "ok"; value: SafeReadResult } | { kind: "budget" } | { kind: "skip"; chargedBytes: number } {
  let fd: number | undefined;
  let chargedBytes = 0;
  try {
    const verify = ctx.directories(dirname(path)), before = lstatSync(path);
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size > maxBytes || !(before.mode & 0o444)) {
      return { kind: "skip", chargedBytes: 0 };
    }
    const allowance = remainingBudget === undefined ? maxBytes : Math.min(maxBytes, remainingBudget - 1);
    if (allowance < 0 || before.size > allowance) return { kind: "budget" };
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const check = () => {
      verify();
      const stat = fstatSync(fd!), now = lstatSync(path);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > allowance || !now.isFile() || now.nlink !== 1 ||
        !sameMemoryFile(before, stat) || !sameMemoryFile(stat, now) || realpathSync(path) !== path) knowledgeUnsafe();
      return stat;
    };
    const stat = check();
    chargedBytes = allowance + 1;
    let data: Buffer;
    try { data = readFdBounded(fd, allowance, { rejectBinary: true }); }
    catch (error) {
      if (error instanceof BinaryFileError) chargedBytes = error.bytesRead;
      throw error;
    }
    chargedBytes = data.length;
    const after = check();
    if (data.includes(0) || stat.size !== data.length || stat.size !== after.size || stat.mtimeMs !== after.mtimeMs || stat.ctimeMs !== after.ctimeMs) {
      return { kind: "skip", chargedBytes };
    }
    const raw = new TextDecoder("utf-8", { fatal: true }).decode(data);
    return { kind: "ok", value: { raw, stat, bytesRead: data.length } };
  } catch {
    return { kind: "skip", chargedBytes };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * Safely reads at most `maxBytes` from the start of a regular UTF-8 file (regardless of
 * total file size), verifying identity/mtime before and after reading and cleanly
 * trimming only an incomplete trailing multibyte UTF-8 sequence when truncated.
 */
export function readHeadUtf8File(ctx: KnowledgeContext, path: string, maxBytes: number): string | undefined {
  let fd: number | undefined;
  try {
    const verify = ctx.directories(dirname(path)), before = lstatSync(path);
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || !(before.mode & 0o444)) return;
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const check = () => {
      verify();
      const stat = fstatSync(fd!), now = lstatSync(path);
      if (!stat.isFile() || stat.nlink !== 1 || !now.isFile() || now.nlink !== 1 ||
        !sameMemoryFile(before, stat) || !sameMemoryFile(stat, now) || realpathSync(path) !== path) knowledgeUnsafe();
      return stat;
    };
    const stat = check();
    const targetBytes = Math.min(maxBytes, stat.size);
    if (targetBytes <= 0) return "";
    const buf = Buffer.allocUnsafe(targetBytes);
    let total = 0;
    while (total < targetBytes) {
      const n = readSync(fd, buf, total, targetBytes - total, total);
      if (n <= 0) break;
      total += n;
    }
    const after = check();
    if (stat.size !== after.size || stat.mtimeMs !== after.mtimeMs || stat.ctimeMs !== after.ctimeMs) return;
    const slice = buf.subarray(0, total);
    if (slice.includes(0)) return;
    const decoder = new TextDecoder("utf-8", { fatal: true });
    // Streaming fatal decode rejects invalid UTF-8 bytes (e.g. 0x80, 0xFF) while cleanly
    // buffering only a genuinely incomplete valid multibyte sequence at the prefix boundary.
    return decoder.decode(slice, { stream: stat.size > total });
  } catch { return; }
  finally { if (fd !== undefined) closeSync(fd); }
}

export function dateKeyFrom(text: string): number {
  let latest = 0;
  for (const m of text.matchAll(/(?:^|[^\d])((?:19|20)\d{2})-(0[1-9]|1[0-2])(?:-(0[1-9]|[12]\d|3[01]))?(?=$|[^\d])/g)) {
    const value = Number(m[1]) * 10000 + Number(m[2]) * 100 + (m[3] ? Number(m[3]) : 0);
    if (value > latest) latest = value;
  }
  return latest;
}

export function extractNoteMetadata(
  text: string,
  redacted: string,
  clean: (text: string, limit: number) => string,
  relPath: string,
): { title?: string; tags?: string[]; dateKey: number } {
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

export function formatUtcTimestamp(mtimeMs: number): string {
  return new Date(Math.floor(mtimeMs / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function probeInboxDirectory(ctx: KnowledgeContext, stateFile: string, configuredInbox?: string): InboxInfo | undefined {
  if (configuredInbox) {
    const cleanRel = configuredInbox.trim().replace(/\/+$/, "");
    const status = validateInboxPrefixChain(ctx.root, cleanRel, stateFile);
    if (status === "invalid") return undefined;
    return { path: cleanRel, absPath: resolve(ctx.root, cleanRel), source: "configured", exists: status === "exists" };
  }

  for (const candidate of ["Notes/Inbox", "Inbox"]) {
    const status = validateInboxPrefixChain(ctx.root, candidate, stateFile);
    if (status === "exists") {
      return { path: candidate, absPath: resolve(ctx.root, candidate), source: "detected", exists: true };
    }
  }
  const fallback = validateInboxPrefixChain(ctx.root, "Inbox", stateFile);
  if (fallback === "invalid") return undefined;
  return { path: "Inbox", absPath: resolve(ctx.root, "Inbox"), source: "default", exists: false };
}

/**
 * Strict O(n) single-pass Markdown/Obsidian link scanner.
 * Handles fenced code blocks, multiline backtick code spans, wikilinks/embeds,
 * and Markdown links with balanced parentheses, without regex backtracking.
 */
export function extractMarkdownLinks(raw: string, expired?: () => boolean): { links: ParsedLink[]; timedOut: boolean } {
  const links: ParsedLink[] = [];
  const len = raw.length;
  let steps = 0;
  const checkBudget = () => (++steps & 2047) === 0 && Boolean(expired?.());

  // Pre-index backtick runs once in O(n) so multiline code span matching never rescans.
  const tickRunsByLen = new Map<number, number[]>();
  for (let i = 0; i < len;) {
    if (checkBudget()) return { links, timedOut: true };
    if (raw[i] === "`") {
      const start = i;
      while (i < len && raw[i] === "`") i++;
      const runLen = i - start;
      const list = tickRunsByLen.get(runLen);
      if (list) list.push(start);
      else tickRunsByLen.set(runLen, [start]);
    } else {
      i++;
    }
  }
  const tickCursor = new Map<number, number>();
  const findClosingTicks = (runLen: number, afterPos: number, paragraphEnd: number): number => {
    const list = tickRunsByLen.get(runLen);
    if (!list) return -1;
    let idx = tickCursor.get(runLen) ?? 0;
    while (idx < list.length && list[idx]! < afterPos) idx++;
    tickCursor.set(runLen, idx);
    if (idx < list.length && list[idx]! < paragraphEnd) return list[idx]!;
    return -1;
  };

  // Precompute paragraph (blank-line) boundaries in O(n) so unclosed code spans never cross paragraphs.
  const paraEndForLine: number[] = [];
  const lineStarts: number[] = [0];
  for (let i = 0; i < len; i++) {
    if (checkBudget()) return { links, timedOut: true };
    if (raw[i] === "\n") lineStarts.push(i + 1);
  }
  const totalLines = lineStarts.length;
  let nextBlankPos = len;
  for (let ln = totalLines - 1; ln >= 0; ln--) {
    if (checkBudget()) return { links, timedOut: true };
    const start = lineStarts[ln]!;
    const end = ln + 1 < totalLines ? lineStarts[ln + 1]! - 1 : len;
    const text = raw.slice(start, end).replace(/\r$/, "");
    if (text.trim() === "") nextBlankPos = start;
    paraEndForLine[ln] = nextBlankPos;
  }

  let fenceChar: "`" | "~" | undefined;
  let fenceLen = 0;
  let codeSpanTicks = 0;
  let codeSpanClosePos = -1;
  let lineNum = 1;
  let lineIdx = 0;
  let atLineStart = true;
  // Tracks the furthest line end where a destination scan proved no matching `)` exists,
  // preventing repeated scans on pathological `[a]([a]([a](...` lines (strict O(n)).
  let noCloseParenBefore = -1;

  for (let i = 0; i < len;) {
    if (checkBudget()) return { links, timedOut: true };

    if (atLineStart) {
      atLineStart = false;
      const lEnd = lineIdx + 1 < totalLines ? lineStarts[lineIdx + 1]! - 1 : len;
      const lineStr = raw.slice(i, lEnd).replace(/\r$/, "");

      // Blank line resets any stray code-span state defensively.
      if (lineStr.trim() === "" && !fenceChar) {
        codeSpanTicks = 0;
        codeSpanClosePos = -1;
      }

      if (!codeSpanTicks) {
        const fenceMatch = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/.exec(lineStr);
        if (fenceMatch) {
          const marker = fenceMatch[1]!;
          const ch = marker[0] as "`" | "~";
          if (!fenceChar) {
            if (ch === "~" || !fenceMatch[2]!.includes("`")) {
              fenceChar = ch;
              fenceLen = marker.length;
              i = lineIdx + 1 < totalLines ? lineStarts[lineIdx + 1]! : len;
              lineIdx++;
              lineNum++;
              atLineStart = true;
              continue;
            }
          } else if (ch === fenceChar && marker.length >= fenceLen && fenceMatch[2]!.trim() === "") {
            fenceChar = undefined;
            fenceLen = 0;
            i = lineIdx + 1 < totalLines ? lineStarts[lineIdx + 1]! : len;
            lineIdx++;
            lineNum++;
            atLineStart = true;
            continue;
          }
        }
      }

      if (fenceChar) {
        i = lineIdx + 1 < totalLines ? lineStarts[lineIdx + 1]! : len;
        lineIdx++;
        lineNum++;
        atLineStart = true;
        continue;
      }
    }

    const ch = raw[i]!;
    if (ch === "\n") {
      i++;
      lineIdx++;
      lineNum++;
      atLineStart = true;
      continue;
    }

    // Inside multiline/inline code span
    if (codeSpanTicks > 0) {
      if (i === codeSpanClosePos) {
        i += codeSpanTicks;
        codeSpanTicks = 0;
        codeSpanClosePos = -1;
      } else {
        i++;
      }
      continue;
    }

    // Backtick code span opener
    if (ch === "`") {
      const start = i;
      while (i < len && raw[i] === "`") i++;
      const runLen = i - start;
      const closePos = findClosingTicks(runLen, i, paraEndForLine[lineIdx] ?? len);
      if (closePos !== -1) {
        codeSpanTicks = runLen;
        codeSpanClosePos = closePos;
      }
      continue;
    }

    // Backslash escape
    if (ch === "\\" && i + 1 < len && raw[i + 1] !== "\n") {
      i += 2;
      continue;
    }

    // Wikilink / embed: [[...]] or ![[...]]
    const isEmbed = ch === "!" && i + 2 < len && raw[i + 1] === "[" && raw[i + 2] === "[";
    const isWiki = ch === "[" && i + 1 < len && raw[i + 1] === "[";
    if (isEmbed || isWiki) {
      const start = i;
      const innerStart = isEmbed ? i + 3 : i + 2;
      let j = innerStart;
      let foundClose = false;
      while (j < len) {
        const c = raw[j]!;
        if (c === "\n" || c === "\r" || c === "[") break;
        if (c === "]" && j + 1 < len && raw[j + 1] === "]") {
          foundClose = true;
          break;
        }
        j++;
      }
      if (foundClose) {
        const inner = raw.slice(innerStart, j);
        const beforePipe = inner.split(/\\?\|/)[0]!.trim();
        const target = beforePipe.split("#")[0]!.trim();
        if (target) {
          links.push({
            line: lineNum,
            raw: raw.slice(start, j + 2),
            target,
            kind: isEmbed ? "embed" : "wikilink",
          });
        }
        i = j + 2;
        continue;
      }
      i = innerStart;
      continue;
    }

    // Standard Markdown link/image: [label](dest) or ![alt](dest)
    const isMdStart = (ch === "!" && i + 1 < len && raw[i + 1] === "[" && (i + 2 >= len || raw[i + 2] !== "["))
      || (ch === "[" && (i + 1 >= len || raw[i + 1] !== "["));
    if (isMdStart) {
      const start = i;
      const labelStart = ch === "!" ? i + 2 : i + 1;
      let j = labelStart;
      let closedBracket = -1;
      while (j < len) {
        const c = raw[j]!;
        if (c === "\n" || c === "\r" || c === "[") break;
        if (c === "\\" && j + 1 < len && raw[j + 1] !== "\n") { j += 2; continue; }
        if (c === "]") { closedBracket = j; break; }
        j++;
      }
      if (closedBracket === -1) {
        // Advance directly to where we stopped (O(n) guaranteed — never rescan label text).
        i = j > start ? j : start + 1;
        continue;
      }
      if (closedBracket + 1 >= len || raw[closedBracket + 1] !== "(") {
        i = closedBracket + 1;
        continue;
      }
      if (closedBracket + 2 < noCloseParenBefore) {
        i = closedBracket + 2;
        continue;
      }

      // Scan destination with balanced parentheses or angle brackets, skipping quoted link titles.
      let k = closedBracket + 2;
      while (k < len && (raw[k] === " " || raw[k] === "\t")) k++;
      let dest = "";
      let closeParen = -1;
      if (k < len && raw[k] === "<") {
        const angleStart = k + 1;
        k++;
        while (k < len && raw[k] !== ">" && raw[k] !== "\n" && raw[k] !== "\r") {
          if (checkBudget()) return { links, timedOut: true };
          if (raw[k] === "\\" && k + 1 < len && raw[k + 1] !== "\n") { k += 2; continue; }
          k++;
        }
        if (k < len && raw[k] === ">") {
          dest = raw.slice(angleStart, k).trim();
          k++;
          let titleQuote: '"' | "'" | undefined;
          while (k < len && raw[k] !== "\n" && raw[k] !== "\r") {
            if (checkBudget()) return { links, timedOut: true };
            const c = raw[k]!;
            if (titleQuote) {
              if (c === "\\" && k + 1 < len && raw[k + 1] !== "\n") { k += 2; continue; }
              if (c === titleQuote) titleQuote = undefined;
              k++;
              continue;
            }
            if (c === '"' || c === "'") { titleQuote = c; k++; continue; }
            if (c === ")") { closeParen = k; break; }
            k++;
          }
        }
      } else {
        const destStart = k;
        let depth = 0;
        let destEnd = -1;
        let titleQuote: '"' | "'" | undefined;
        while (k < len) {
          if (checkBudget()) return { links, timedOut: true };
          const c = raw[k]!;
          if (c === "\n" || c === "\r") break;
          if (titleQuote) {
            if (c === "\\" && k + 1 < len && raw[k + 1] !== "\n") { k += 2; continue; }
            if (c === titleQuote) titleQuote = undefined;
            k++;
            continue;
          }
          if (c === "\\" && k + 1 < len && raw[k + 1] !== "\n") { k += 2; continue; }
          if (destEnd !== -1 && (c === '"' || c === "'")) { titleQuote = c; k++; continue; }
          if (c === "(" && destEnd === -1) { depth++; k++; continue; }
          if (c === ")") {
            if (depth === 0) {
              if (destEnd === -1) destEnd = k;
              closeParen = k;
              break;
            }
            depth--;
            k++;
            continue;
          }
          if ((c === " " || c === "\t") && depth === 0 && destEnd === -1) {
            destEnd = k;
          }
          k++;
        }
        if (closeParen !== -1 && destEnd !== -1) {
          dest = raw.slice(destStart, destEnd).trim();
        }
      }

      if (closeParen !== -1) {
        if (dest && !dest.startsWith("#") && !/^[a-z][a-z0-9+.-]*:/i.test(dest)) {
          dest = dest.split("#")[0]!.split("?")[0]!.trim();
          if (dest) {
            try { dest = decodeURIComponent(dest); } catch { /* Keep literal if malformed percent-encoding. */ }
            if (dest && !dest.includes("\0")) {
              links.push({
                line: lineNum,
                raw: raw.slice(start, closeParen + 1),
                target: dest,
                kind: "markdown",
              });
            }
          }
        }
        i = closeParen + 1;
        continue;
      }
      // Failed to find a closing `)` before end of line/EOF: no subsequent `(` on this line
      // can close either if we hit line end without any `)` — remember this bound to stay O(n).
      if (k >= len || raw[k] === "\n" || raw[k] === "\r") {
        noCloseParenBefore = Math.max(noCloseParenBefore, k);
      }
      i = closedBracket + 2;
      continue;
    }

    i++;
  }

  return { links, timedOut: false };
}

export interface LinkIndex {
  exact: Set<string>;
  lower: Map<string, string[]>;
  byBasenameExact: Map<string, string[]>;
  byBasenameLower: Map<string, string[]>;
}

export function buildLinkIndex(allRelPaths: readonly string[]): LinkIndex {
  const exact = new Set<string>();
  const lower = new Map<string, string[]>();
  const byBasenameExact = new Map<string, string[]>();
  const byBasenameLower = new Map<string, string[]>();
  const push = (map: Map<string, string[]>, key: string, value: string) => {
    const list = map.get(key);
    if (list) list.push(value);
    else map.set(key, [value]);
  };
  for (const rel of allRelPaths) {
    exact.add(rel);
    push(lower, rel.toLowerCase(), rel);
    const base = basename(rel);
    const baseNoExt = base.toLowerCase().endsWith(".md") ? base.slice(0, -3) : base;
    for (const key of base === baseNoExt ? [base] : [base, baseNoExt]) {
      push(byBasenameExact, key, rel);
      push(byBasenameLower, key.toLowerCase(), rel);
    }
  }
  return { exact, lower, byBasenameExact, byBasenameLower };
}

export function resolveLinkTarget(
  sourceRelPath: string,
  link: ParsedLink,
  index: LinkIndex,
): { resolvedPath?: string; exists: boolean } {
  const matchExactPath = (candidate: string): string | undefined => {
    const clean = candidate.replace(/^\/+/, "");
    if (!clean) return undefined;
    if (index.exact.has(clean)) return clean;
    if (index.exact.has(clean + ".md")) return clean + ".md";
    return undefined;
  };
  const matchLowerPath = (candidate: string): string | undefined => {
    const clean = candidate.replace(/^\/+/, "").toLowerCase();
    if (!clean) return undefined;
    const direct = index.lower.get(clean);
    if (direct?.length === 1) return direct[0]!;
    const withMd = index.lower.get(clean + ".md");
    if (withMd?.length === 1) return withMd[0]!;
    return direct?.[0] ?? withMd?.[0];
  };
  const matchPath = (candidate: string) => matchExactPath(candidate) ?? matchLowerPath(candidate);

  const target = link.target.replace(/\\/g, "/");
  if (link.kind === "markdown") {
    const baseDir = posix.dirname(sourceRelPath);
    const joined = target.startsWith("/") ? target.slice(1) : posix.normalize(baseDir === "." ? target : `${baseDir}/${target}`);
    if (!joined || joined === "." || joined === ".." || joined.startsWith("../")) {
      return { exists: false };
    }
    const found = matchPath(joined);
    return found ? { resolvedPath: found, exists: true } : { resolvedPath: joined, exists: false };
  }

  // Wikilink / embed
  const cleanTarget = target.replace(/^\.\//, "");
  if (cleanTarget.includes("/")) {
    const normalized = posix.normalize(cleanTarget);
    if (!normalized || normalized === ".." || normalized.startsWith("../")) return { exists: false };
    const found = matchPath(normalized);
    return found ? { resolvedPath: found, exists: true } : { resolvedPath: normalized, exists: false };
  }

  // Bare wikilink: prefer same directory first, then root, then unique/shortest path.
  // Always prefer exact-case matches over case-folded matches.
  const sourceDir = posix.dirname(sourceRelPath);
  const pickFrom = (candidates: string[] | undefined): string | undefined => {
    if (!candidates?.length) return undefined;
    if (candidates.length === 1) return candidates[0]!;
    const sameDir = candidates.find(c => posix.dirname(c) === sourceDir);
    if (sameDir) return sameDir;
    const atRoot = candidates.find(c => posix.dirname(c) === ".");
    if (atRoot) return atRoot;
    return [...candidates].sort((a, b) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0))[0];
  };

  const exactPicked = pickFrom(index.byBasenameExact.get(cleanTarget));
  if (exactPicked) return { resolvedPath: exactPicked, exists: true };
  const lowerPicked = pickFrom(index.byBasenameLower.get(cleanTarget.toLowerCase()));
  if (lowerPicked) return { resolvedPath: lowerPicked, exists: true };
  return { exists: false };
}
