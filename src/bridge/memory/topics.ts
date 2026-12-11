import { lstatSync, mkdirSync, readdirSync, realpathSync, type Stats } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { canonicalPath, expandPath, within } from "../../config.js";
import { isProtectedStatePath, protectedStatePaths } from "../file-safety.js";
import { isSensitivePath } from "../outbound-files.js";
import {
  cleanMemoryText, MAX_MEMORY_BYTES, optionalMemoryStat, readMemoryFile, sameMemoryFile, scanMemory,
  type MemoryLocation, type MemoryOptions, type MemoryWarning, type RawMemory,
} from "./memory.js";

export const MEMORY_DIR_NAME = "memory";
export const TOPIC_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
export const MAX_TOPIC_FILES = 32;
export const MAX_TOPIC_SCAN_FILES = 256;
export const MAX_TOPIC_INDEX_BYTES = 2048;
export const MAX_AUTO_LOADED_TOPICS = 2;
export const MAX_AUTO_LOADED_TOPIC_BYTES = 8 * 1024;
export const MAX_TOPIC_FRONTMATTER_LINES = 40;
export const MAX_TOPIC_FRONTMATTER_BYTES = 4096;

const INLINE_UNTIL_RE = /(?:·\s*until\s+(\d{4}-\d{2}-\d{2})|[(\uff08]\s*until\s+(\d{4}-\d{2}-\d{2})\s*[)\uff09])\s*[.。;；!?！？]?\s*$/i;
const EXPLICIT_TOPIC_MENTION_RE = /(?:^|[\s`"'(（\[])memory\/([a-z0-9][a-z0-9_-]{0,47})\.md\b/gi;

export interface TopicMetadata {
  summary?: string;
  cwds: string[];
  threads: number[];
  until?: string;
  locked: boolean;
  frontmatterInvalid: boolean;
}

export interface TopicMemorySummary {
  topic: string;
  bytes: number;
  summary: string;
  cwds: string[];
  threads: number[];
  until?: string;
  expired: boolean;
  locked: boolean;
  frontmatterInvalid?: boolean;
  warnings?: MemoryWarning[];
}

export interface LoadedTopicMemory {
  topic: string;
  text: string;
  bytes: number;
  limit: number;
  truncated: boolean;
  locked: boolean;
  until?: string;
  warnings?: MemoryWarning[];
}

export function validTopicSlug(value: unknown): value is string {
  return typeof value === "string" && TOPIC_NAME_RE.test(value);
}

function isValidCalendarDate(ymd: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  if (!m) return false;
  const year = Number(m[1]), month = Number(m[2]), day = Number(m[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  return dt.getUTCFullYear() === year && dt.getUTCMonth() === month - 1 && dt.getUTCDate() === day;
}

function sanitizeSummary(raw: string): string {
  const cleaned = cleanMemoryText(raw).replace(/\s+/g, " ").trim();
  if (!cleaned) return "";
  if (scanMemory(cleaned).length) return "[summary omitted]";
  return Array.from(cleaned).slice(0, 120).join("");
}

function stripQuotes(value: string): string {
  const t = value.trim();
  if ((t.startsWith("\"") && t.endsWith("\"") && t.length >= 2) || (t.startsWith("'") && t.endsWith("'") && t.length >= 2)) {
    return t.slice(1, -1).trim();
  }
  return t;
}

function stripInlineComment(value: string): string {
  return value.replace(/\s+#.*$/, "").trim();
}

function truncateUtf8(text: string, maxBytes: number): string {
  const data = Buffer.from(text);
  if (data.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (data[end]! & 0xC0) === 0x80) end--;
  const prefix = data.subarray(0, end).toString("utf8");
  const newline = prefix.lastIndexOf("\n");
  return newline > 0 ? prefix.slice(0, newline) : prefix;
}

/** Parse optional lightweight `---` frontmatter (up to 40 lines / 4 KiB) and fallback heading/expiry.
 * Unclosed, oversized, or conflicting-lock frontmatter sets `frontmatterInvalid = true` and fails closed (`locked = true`). */
export function parseTopicFrontmatter(text: string): TopicMetadata {
  const normalized = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  let summary: string | undefined;
  const cwds: string[] = [];
  const threads: number[] = [];
  let until: string | undefined;
  let locked = false;
  let frontmatterInvalid = false;
  let body = normalized;

  if (/^---[ \t]*(?:\n|$)/.test(normalized)) {
    const lines = normalized.split("\n");
    let endIndex = -1;
    let scannedBytes = Buffer.byteLength(lines[0]!, "utf8") + 1;
    for (let i = 1; i < lines.length && i <= MAX_TOPIC_FRONTMATTER_LINES; i++) {
      scannedBytes += Buffer.byteLength(lines[i]!, "utf8") + 1;
      if (scannedBytes > MAX_TOPIC_FRONTMATTER_BYTES) break;
      if (lines[i]!.trim() === "---") { endIndex = i; break; }
    }
    if (endIndex <= 0) {
      // Frontmatter opened on line 1 without a valid closing delimiter within the parse window -> fail closed as locked.
      return {
        summary: "[malformed frontmatter; locked]",
        cwds: [],
        threads: [],
        locked: true,
        frontmatterInvalid: true,
      };
    }
    let seenLocked: boolean | undefined;
    for (let i = 1; i < endIndex; i++) {
      const line = lines[i]!;
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const colon = line.indexOf(":");
      if (colon <= 0) continue;
      const key = line.slice(0, colon).trim().toLowerCase();
      const rawVal = stripQuotes(line.slice(colon + 1));
      if (key === "locked") {
        const cleanedLock = stripQuotes(stripInlineComment(rawVal));
        let parsedLock: boolean | undefined;
        if (/^(?:true|yes|1)$/i.test(cleanedLock)) parsedLock = true;
        else if (/^(?:false|no|0)$/i.test(cleanedLock)) parsedLock = false;
        else {
          // Empty or ambiguous locked value fails closed.
          frontmatterInvalid = true;
          locked = true;
        }
        if (parsedLock !== undefined) {
          if (seenLocked !== undefined && seenLocked !== parsedLock) {
            frontmatterInvalid = true;
            locked = true;
          } else {
            seenLocked = parsedLock;
            locked = locked || parsedLock;
          }
        }
        continue;
      }
      if (!rawVal) continue;
      if (key === "summary" || key === "description") {
        summary = sanitizeSummary(rawVal) || undefined;
      } else if (key === "cwd" || key === "cwds") {
        for (const part of rawVal.split(",")) {
          const cleaned = stripQuotes(part);
          if (cleaned) cwds.push(cleaned);
        }
      } else if (key === "topics" || key === "threads" || key === "thread" || key === "thread_id") {
        for (const part of stripInlineComment(rawVal).split(",")) {
          const n = Number(part.trim());
          if (Number.isSafeInteger(n) && n > 0) threads.push(n);
        }
      } else if (key === "until" || key === "expires") {
        const cleanedDate = stripQuotes(stripInlineComment(rawVal));
        if (isValidCalendarDate(cleanedDate)) until = cleanedDate;
      }
    }
    body = lines.slice(endIndex + 1).join("\n");
  }

  const firstContentLine = body
    .split("\n")
    .map(l => l.trim())
    .find(l => l && !l.startsWith("<!--"));
  if (!until && firstContentLine && /^#+\s/.test(firstContentLine)) {
    const m = INLINE_UNTIL_RE.exec(firstContentLine);
    const candidate = m?.[1] ?? m?.[2];
    if (candidate && isValidCalendarDate(candidate)) until = candidate;
  }
  if (!summary && firstContentLine) {
    const strippedHeading = firstContentLine.replace(/^#+\s*/, "").replace(/^[-*]\s+/, "");
    summary = sanitizeSummary(strippedHeading) || undefined;
  }

  return { summary, cwds: [...new Set(cwds)], threads: [...new Set(threads)], until, locked, frontmatterInvalid };
}

/** True when an existing topic file is locked via frontmatter (`locked: true`), malformed frontmatter, or read-only POSIX mode. */
export function isTopicLocked(raw: RawMemory): boolean {
  if (!raw.exists) return false;
  if (raw.stat && !(raw.stat.mode & 0o200)) return true;
  const meta = parseTopicFrontmatter(raw.text);
  return meta.locked || meta.frontmatterInvalid;
}

function unsafe(): never { throw new Error("memory_unavailable"); }

function verifyMemoryBaseDir(options: MemoryOptions): {
  rawCwd: string; cwd: string; parent: Stats;
  rawMemDir: string; memDir: string; roots: string[]; lexicalRoots: string[];
} {
  const rawCwd = resolve(options.defaultCwd), cwd = realpathSync(rawCwd);
  const parent = lstatSync(rawCwd);
  const rawMemDir = resolve(rawCwd, MEMORY_DIR_NAME), memDir = resolve(cwd, MEMORY_DIR_NAME);
  const roots = options.allowedRoots.map(root => canonicalPath(root));
  const lexicalRoots = [...options.allowedRoots.map(root => resolve(root)), ...roots];
  const states = protectedStatePaths(options.stateFile);
  if (!parent.isDirectory() || parent.isSymbolicLink() ||
    !roots.some(root => within(memDir, root)) || !lexicalRoots.some(root => within(rawMemDir, root)) ||
    [rawCwd, cwd, rawMemDir, memDir].some(p => isSensitivePath(p) || isProtectedStatePath(p, states))) unsafe();
  return { rawCwd, cwd, parent, rawMemDir, memDir, roots, lexicalRoots };
}

/** Verified location for `<defaultCwd>/memory/<topic>.md`, mirroring `memoryLocation` safety checks. */
export function topicMemoryLocation(options: MemoryOptions, topic: string, createDir = false): MemoryLocation {
  if (!validTopicSlug(topic)) unsafe();
  const base = verifyMemoryBaseDir(options);
  const filename = `${topic}.md`;
  const rawPath = resolve(base.rawMemDir, filename);
  const path = resolve(base.memDir, filename);
  const states = protectedStatePaths(options.stateFile);
  if (!base.roots.some(root => within(path, root)) || !base.lexicalRoots.some(root => within(rawPath, root)) ||
    [rawPath, path].some(p => isSensitivePath(p) || isProtectedStatePath(p, states))) unsafe();

  if (createDir) {
    try { mkdirSync(base.memDir, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") unsafe(); }
  }
  const memStat = optionalMemoryStat(base.memDir);
  if (!memStat) {
    if (createDir) unsafe();
    return {
      path,
      verify() {
        const nowCwd = lstatSync(base.rawCwd);
        if (!nowCwd.isDirectory() || nowCwd.isSymbolicLink() || !sameMemoryFile(base.parent, nowCwd) ||
          realpathSync(base.rawCwd) !== base.cwd || !sameMemoryFile(base.parent, lstatSync(base.cwd))) unsafe();
        if (optionalMemoryStat(base.memDir)) unsafe();
        const currentStates = protectedStatePaths(options.stateFile);
        if ([rawPath, path].some(p => isProtectedStatePath(p, currentStates) || isSensitivePath(p))) unsafe();
      },
    };
  }
  if (!memStat.isDirectory() || memStat.isSymbolicLink() || realpathSync(base.memDir) !== base.memDir) unsafe();
  return {
    path,
    verify() {
      const nowCwd = lstatSync(base.rawCwd);
      if (!nowCwd.isDirectory() || nowCwd.isSymbolicLink() || !sameMemoryFile(base.parent, nowCwd) ||
        realpathSync(base.rawCwd) !== base.cwd || !sameMemoryFile(base.parent, lstatSync(base.cwd))) unsafe();
      const nowMem = lstatSync(base.memDir);
      if (!nowMem.isDirectory() || nowMem.isSymbolicLink() || !sameMemoryFile(memStat, nowMem) ||
        realpathSync(base.memDir) !== base.memDir) unsafe();
      const currentStates = protectedStatePaths(options.stateFile);
      if ([rawPath, path].some(p => isProtectedStatePath(p, currentStates) || isSensitivePath(p))) unsafe();
    },
  };
}

function summarizeTopic(options: MemoryOptions, slug: string, todayYmd: string): TopicMemorySummary | undefined {
  const loc = topicMemoryLocation(options, slug, false);
  const raw = readMemoryFile(loc);
  if (!raw.exists) return undefined;
  const meta = parseTopicFrontmatter(raw.text);
  const warnings = scanMemory(raw.text);
  const expired = !!meta.until && isValidCalendarDate(todayYmd) && meta.until < todayYmd;
  return {
    topic: slug,
    bytes: raw.data.length,
    summary: meta.summary ?? "(no summary)",
    cwds: meta.cwds,
    threads: meta.threads,
    ...(meta.until ? { until: meta.until } : {}),
    expired,
    locked: isTopicLocked(raw),
    ...(meta.frontmatterInvalid ? { frontmatterInvalid: true } : {}),
    ...(warnings.length ? { warnings } : {}),
  };
}

/** Read-only enumeration of valid `<defaultCwd>/memory/<topic>.md` files (up to MAX_TOPIC_SCAN_FILES). Never creates directories. */
export function listTopicMemories(
  options: MemoryOptions,
  todayYmd: string = new Date().toISOString().slice(0, 10),
): { topics: TopicMemorySummary[]; skipped: boolean; truncated: boolean } {
  const rawCwd = resolve(options.defaultCwd);
  let cwdStat: Stats | undefined;
  try { cwdStat = optionalMemoryStat(rawCwd); } catch { return { topics: [], skipped: true, truncated: false }; }
  if (!cwdStat) return { topics: [], skipped: false, truncated: false };

  let base: ReturnType<typeof verifyMemoryBaseDir>;
  try { base = verifyMemoryBaseDir(options); } catch { return { topics: [], skipped: true, truncated: false }; }
  let memStat: Stats | undefined;
  try { memStat = optionalMemoryStat(base.memDir); } catch { return { topics: [], skipped: true, truncated: false }; }
  if (!memStat) return { topics: [], skipped: false, truncated: false };
  if (!memStat.isDirectory() || memStat.isSymbolicLink()) return { topics: [], skipped: true, truncated: false };
  try { if (realpathSync(base.memDir) !== base.memDir) return { topics: [], skipped: true, truncated: false }; }
  catch { return { topics: [], skipped: true, truncated: false }; }

  let names: string[];
  try { names = readdirSync(base.memDir).sort(); } catch { return { topics: [], skipped: true, truncated: false }; }

  const topics: TopicMemorySummary[] = [];
  let skipped = false;
  let truncated = false;
  for (const name of names) {
    if (!name.endsWith(".md")) continue;
    const slug = name.slice(0, -3);
    if (!validTopicSlug(slug)) { skipped = true; continue; }
    if (topics.length >= MAX_TOPIC_SCAN_FILES) { truncated = true; break; }
    try {
      const item = summarizeTopic(options, slug, todayYmd);
      if (!item) continue;
      if (item.frontmatterInvalid) skipped = true;
      topics.push(item);
    } catch {
      skipped = true;
    }
  }
  return { topics, skipped, truncated };
}

function matchesBoundCwd(boundCwd: string, sessionCwd: string, options: MemoryOptions): boolean {
  if (!(boundCwd.startsWith("/") || boundCwd === "~" || boundCwd.startsWith("~/"))) return false;
  try {
    const expanded = expandPath(boundCwd, homedir());
    const canonicalBound = canonicalPath(expanded);
    const states = protectedStatePaths(options.stateFile);
    if (isSensitivePath(canonicalBound) || isProtectedStatePath(canonicalBound, states)) return false;
    const canonicalRoots = options.allowedRoots.map(r => canonicalPath(r));
    if (!canonicalRoots.some(root => within(canonicalBound, root))) return false;
    const canonicalSession = canonicalPath(resolve(sessionCwd));
    return within(canonicalSession, canonicalBound);
  } catch {
    return false;
  }
}

function explicitMentionedTopics(firstUserText?: string): string[] {
  const mentioned: string[] = [];
  if (!firstUserText) return mentioned;
  EXPLICIT_TOPIC_MENTION_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = EXPLICIT_TOPIC_MENTION_RE.exec(firstUserText)) !== null) {
    const slug = match[1]!.toLowerCase();
    if (validTopicSlug(slug) && !mentioned.includes(slug)) mentioned.push(slug);
  }
  return mentioned;
}

export interface TopicContextOptions extends MemoryOptions {
  sessionCwd?: string;
  threadId?: number;
  firstUserText?: string;
  todayYmd?: string;
}

/** Build the compact topic memory index (<= 32 entries / <= 2 KiB) and auto-load up to 2 matching non-expired topics (<= 8 KiB each).
 * Auto-load candidate discovery is decoupled from the 32-entry index cap, and explicit `memory/<slug>.md` mentions are resolved directly. */
export function buildTopicMemoryContext(options: TopicContextOptions): {
  index?: string;
  loaded: LoadedTopicMemory[];
  skipped: boolean;
} {
  const todayYmd = options.todayYmd ?? new Date().toISOString().slice(0, 10);
  const { topics, skipped: listSkipped, truncated: scanTruncated } = listTopicMemories(options, todayYmd);
  const mentionedSlugs = explicitMentionedTopics(options.firstUserText);

  let skipped = listSkipped;
  // Resolve explicitly mentioned topics directly even if they fall beyond MAX_TOPIC_SCAN_FILES.
  const allCandidates = new Map<string, TopicMemorySummary>(topics.map(t => [t.topic, t]));
  for (const slug of mentionedSlugs) {
    if (allCandidates.has(slug)) continue;
    try {
      const direct = summarizeTopic(options, slug, todayYmd);
      if (direct) {
        if (direct.frontmatterInvalid) skipped = true;
        allCandidates.set(slug, direct);
      }
    } catch {
      skipped = true;
    }
  }

  if (!topics.length && !allCandidates.size) return { loaded: [], skipped };

  let index: string | undefined;
  if (topics.length) {
    const indexLines: string[] = [];
    let indexBytes = 0;
    let omitted = 0;
    const displayLimit = Math.min(topics.length, MAX_TOPIC_FILES);
    for (let i = 0; i < displayLimit; i++) {
      const t = topics[i]!;
      const tags: string[] = [];
      if (t.cwds.length) tags.push("cwd-bound");
      if (t.threads.length) tags.push("topic-bound");
      if (t.locked) tags.push("locked");
      if (t.until) tags.push(t.expired ? `expired ${t.until}` : `until ${t.until}`);
      const tagStr = tags.length ? ` [${tags.join(", ")}]` : "";
      const line = `- ${t.topic}: ${t.summary}${tagStr}`;
      const lineBytes = Buffer.byteLength(line, "utf8") + (indexLines.length ? 1 : 0);
      const remainingAfterThis = topics.length - i;
      const suffix = scanTruncated ? "+" : "";
      const footerBytes = (remainingAfterThis > 1 || scanTruncated)
        ? Buffer.byteLength(`\n[… ${remainingAfterThis}${suffix} more topics omitted]`, "utf8")
        : 0;
      if (indexBytes + lineBytes + footerBytes > MAX_TOPIC_INDEX_BYTES) {
        omitted = remainingAfterThis;
        break;
      }
      indexLines.push(line);
      indexBytes += lineBytes;
    }
    if (omitted === 0 && (topics.length > displayLimit || scanTruncated)) {
      omitted = topics.length - displayLimit;
    }
    if (omitted > 0 || scanTruncated) {
      indexLines.push(`[… ${omitted}${scanTruncated ? "+" : ""} more topics omitted]`);
    }
    index = indexLines.join("\n");
  }

  // Select up to MAX_AUTO_LOADED_TOPICS non-expired matching topics: explicit mention > threadId > cwd.
  const mentionedSet = new Set(mentionedSlugs);
  const scored: Array<{ topic: TopicMemorySummary; priority: number }> = [];
  for (const t of allCandidates.values()) {
    if (t.expired) continue;
    let priority = 0;
    if (mentionedSet.has(t.topic)) priority = 3;
    else if (options.threadId !== undefined && t.threads.includes(options.threadId)) priority = 2;
    else if (options.sessionCwd && t.cwds.some(bound => matchesBoundCwd(bound, options.sessionCwd!, options))) priority = 1;
    if (priority > 0) scored.push({ topic: t, priority });
  }
  scored.sort((a, b) => b.priority - a.priority || a.topic.topic.localeCompare(b.topic.topic));

  const loaded: LoadedTopicMemory[] = [];
  for (const item of scored) {
    if (loaded.length >= MAX_AUTO_LOADED_TOPICS) break;
    try {
      const loc = topicMemoryLocation(options, item.topic.topic, false);
      const raw = readMemoryFile(loc);
      const cleaned = cleanMemoryText(raw.text);
      if (!cleaned) continue;
      const bytes = Buffer.byteLength(cleaned, "utf8");
      const truncated = bytes > MAX_AUTO_LOADED_TOPIC_BYTES;
      const warnings = scanMemory(raw.text);
      loaded.push({
        topic: item.topic.topic,
        text: truncated ? truncateUtf8(cleaned, MAX_AUTO_LOADED_TOPIC_BYTES) : cleaned,
        bytes,
        limit: MAX_MEMORY_BYTES,
        truncated,
        locked: isTopicLocked(raw),
        ...(item.topic.until ? { until: item.topic.until } : {}),
        ...(warnings.length ? { warnings } : {}),
      });
    } catch {
      skipped = true;
    }
  }

  return { index, loaded, skipped };
}
