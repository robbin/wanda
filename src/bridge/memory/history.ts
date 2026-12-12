import { constants, closeSync, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readSync,
  readdirSync, realpathSync, writeSync, type Stats } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { dirname, resolve } from "node:path";
import { canonicalPath, within } from "../../config.js";
import { log, redactSecrets } from "../../logger.js";
import { isSensitivePath } from "../outbound-files.js";
import { protectedStatePaths, isProtectedStatePath } from "../file-safety.js";
import { acquireExclusiveLock, readSafeUtf8Snapshot, snapshotDirChain, verifyDirChain } from "../safe-io.js";
import { readHistoryIndex, type HistoryIndex } from "./history-index.js";
import { candidates, neighbors, regexBudget, telegramField } from "./history-index-query.js";
import { atomicWrite } from "../secure-json-file.js";

export interface HistoryOptions {
  defaultCwd: string; allowedRoots: string[]; stateFile: string; historyArchiveEnabled?: boolean; now?: Date;
}
export type HistoryKind = "message" | "async" | "partial" | "scheduled";
const historyOrigins = ["interactive", "scheduled", "memory_consolidation", "review", "background"] as const;
export type HistoryOrigin = typeof historyOrigins[number];
export interface HistoryEntry {
  role: "user" | "assistant"; chatKey: string; threadId?: number; sessionId?: string; cwd?: string;
  kind: HistoryKind; text: string;
  origin: HistoryOrigin; // Selected by the caller, never inferred from agent/user text.
}
export interface HistoryHit {
  ts: string; role: HistoryEntry["role"]; chatKey: string; threadId?: number; sessionId?: string;
  kind: HistoryEntry["kind"]; excerpt: string; contextRole?: HistoryEntry["role"]; contextExcerpt?: string;
  contextDirection?: "before" | "after"; contextOffset?: number; contextLine?: number;
  contextChatKey?: string; contextThreadId?: number;
  file?: string; line?: number; offset?: number;
  v?: 2; id?: string; origin?: HistoryOrigin; // Absent for legacy records; do not invent provenance.
}
export type HistorySearchResult = { kind: "usage" | "invalid-regex" } |
  { kind: "ok"; matches: HistoryHit[]; hasMore: boolean; budgetReached: boolean; relaxed?: boolean };
export const MAX_HISTORY_TEXT_CHARS = 16_000;
export const MAX_HISTORY_TEXT_CHARACTERS = MAX_HISTORY_TEXT_CHARS;
export const MAX_HISTORY_FILES = 24;
export const MAX_HISTORY_BYTES = 20 * 1024 * 1024;
export const MAX_HISTORY_MATCHES = 8;
const monthName = /^\d{4}-(?:0[1-9]|1[0-2])$/;
const archiveName = /^\d{4}-(?:0[1-9]|1[0-2])\.jsonl$/;
const sensitiveName = String.raw`(?:[\w-]*(?:token|secret|password|passwd|api[_-]?key|authorization|credential)[\w-]*|key|auth|sig|signature|session|cookie)`;
const secretValue = String.raw`(?:\[(?:sensitive field|credential|sensitive argument) hidden\]|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|` +
  "`(?:\\\\[\\s\\S]|[^`\\\\])*`" + String.raw`|[^\s,;}&#]+)`;
const assignment = new RegExp(String.raw`(^|[^\w])(["']?)(${sensitiveName})\2(\s*[:=]\s*)${secretValue}`, "gim");
const cliArgument = new RegExp(String.raw`(--${sensitiveName})([ \t]+)${secretValue}`, "gi");
const queryNames = new Set("token access_token refresh_token id_token api_key apikey key secret password passwd auth authorization sig signature credential session cookie".split(" "));
const hiddenField = "[sensitive field hidden]";

/** Unlike log redaction, ordinary web links remain useful in the archive. */
export function redactHistory(text: string): string {
  text = redactSecrets(text);
  let secrets: Set<string> | undefined;
  const learn = (raw: string): string => {
    const value = /^(["'`])[\s\S]*\1$/.test(raw) ? raw.slice(1, -1) : raw;
    if (value.length >= 8 && !/^\[(?:sensitive field|credential|sensitive argument) hidden\]$/.test(value) &&
      !/^(?:true|false|null|undefined|password|localhost)$/i.test(value)) (secrets ??= new Set()).add(value);
    return "[credential hidden]";
  };
  const redacted = text
    .replace(/-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----|$)/g, learn)
    .replace(/\b[^\s/:@<>"']+:[^\s/@<>"']*@/g, all => {
      learn(all.slice(all.indexOf(":") + 1, -1)); return "[credential hidden]@";
    })
    .replace(/([?&])([^\s=&#<>"']+)=(\[sensitive field hidden\]|[^\s&#<>"']*)/g, (all, separator: string, key: string, value: string) => {
      let decoded = key;
      try { decoded = decodeURIComponent(key); } catch { /* Leave malformed keys alone. */ }
      if (!queryNames.has(decoded.toLowerCase())) return all;
      learn(value); return `${separator}${key}=${hiddenField}`;
    })
    .replace(/\bBearer\s+([^\s,;"'<>]+)/gi, (_all, value: string) => learn(value))
    .replace(assignment, (all: string, prefix: string, quote: string, name: string, separator: string) => {
      learn(all.slice(prefix.length + quote.length * 2 + name.length + separator.length));
      return `${prefix}${quote}${name}${quote}${separator}${hiddenField}`;
    })
    .replace(cliArgument, (all: string, flag: string, space: string) => {
      learn(all.slice(flag.length + space.length)); return `${flag}${space}[sensitive argument hidden]`;
    })
    .replace(/\b\d{6,}:[A-Za-z0-9_-]{20,}\b/g, learn)
    .replace(/\b(?:AIza[\w-]{20,}|sk-[\w-]{12,}|ghp_[\w]{12,}|github_pat_[\w]{12,}|xox[baprs]-[\w-]{10,}|AKIA[A-Z0-9]{16})\b/g, learn);
  if (!secrets?.size) return redacted;
  const pattern = [...secrets].sort((a, b) => b.length - a.length).map(value => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  return redacted.replace(new RegExp(pattern, "g"), "[credential hidden]");
}

export function cleanHistoryField(value: string): string {
  return redactHistory(value.replace(/[\p{Cc}\p{Cf}]/gu, c => c === "\n" || c === "\t" ? c : ""));
}

function fail(): never { throw new Error("unsafe history path"); }
function same(a: Stats, b: Stats): boolean { return a.dev === b.dev && a.ino === b.ino; }
function close(fd: number | undefined): void { if (fd !== undefined) { try { closeSync(fd); } catch { /* No native paths in logs. */ } } }
function optionalStat(path: string): Stats | undefined {
  try { return lstatSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
}
interface Location { cwd: string; directory: string; cwdStat: Stats; directoryStat: Stats; check(path: string): void }
export function historyLocation(options: HistoryOptions, create: boolean): Location {
  const rawCwd = resolve(options.defaultCwd), cwd = realpathSync(rawCwd);
  const roots = options.allowedRoots.map(root => canonicalPath(root));
  const lexicalRoots = [...options.allowedRoots.map(root => resolve(root)), ...roots];
  const states = protectedStatePaths(options.stateFile);
  const check = (path: string) => {
    const canonical = canonicalPath(path);
    if (!roots.some(root => within(canonical, root)) || !lexicalRoots.some(root => within(resolve(path), root))) fail();
    // Check every lexical and canonical ancestor: a sensitive directory can have an innocuous child name.
    for (const name of [resolve(path), canonical]) {
      for (let part = name;; part = dirname(part)) {
        if (isSensitivePath(part) || isProtectedStatePath(part, states)) fail();
        if (dirname(part) === part) break;
      }
    }
  };
  check(rawCwd); check(cwd);
  if (states.some(state => within(state, rawCwd) || within(state, cwd))) fail();
  const cwdStat = lstatSync(cwd);
  if (!cwdStat.isDirectory() || cwdStat.isSymbolicLink()) fail();
  const directory = resolve(cwd, "history");
  check(resolve(rawCwd, "history")); check(directory);
  if (!optionalStat(directory) && create) {
    try { mkdirSync(directory, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    // Another Wanda writer may have created it; still verify its identity/type below.
  }
  const directoryStat = lstatSync(directory);
  if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink() || realpathSync(directory) !== directory) fail();
  return { cwd, directory, cwdStat, directoryStat, check };
}
function verifyLocation(loc: Location): void {
  if (realpathSync(loc.cwd) !== loc.cwd || !same(lstatSync(loc.cwd), loc.cwdStat) ||
    realpathSync(loc.directory) !== loc.directory || !same(lstatSync(loc.directory), loc.directoryStat) ||
    lstatSync(loc.directory).isSymbolicLink()) fail();
  loc.check(loc.directory);
}
export function verifyHistoryFile(loc: Location, path: string, fd: number, before?: Stats): Stats {
  verifyLocation(loc); loc.check(path);
  const stat = fstatSync(fd), after = lstatSync(path);
  if (!stat.isFile() || stat.nlink !== 1 || !after.isFile() || after.isSymbolicLink() ||
    (before && !same(stat, before)) || !same(stat, after) || realpathSync(path) !== path) fail();
  return stat;
}
function limitText(text: string, maximum: number): string {
  let end = 0, count = 0;
  for (const char of text) { if (count++ >= maximum) break; end += char.length; }
  return text.slice(0, end);
}

export type AppendHistoryStatus = "appended" | "duplicate" | "disabled" | "empty" | "failed";
export interface AppendHistoryResult { status: AppendHistoryStatus; id?: string }

const IDEMPOTENCY_TAIL_BYTES = 64 * 1024;
const IDEMPOTENCY_MAX_IDS = 2048;
const IDEMPOTENCY_FILE_LIMIT = 128 * 1024;

function deterministicId(key: string): string {
  return "idem-" + createHash("sha256").update(key).digest("hex").slice(0, 32);
}

function tailContainsRecordId(fd: number, fileSize: number, id: string): boolean {
  if (fileSize <= 0) return false;
  const start = Math.max(0, fileSize - IDEMPOTENCY_TAIL_BYTES);
  const length = fileSize - start;
  const buffer = Buffer.allocUnsafe(length);
  let offset = 0;
  while (offset < length) {
    const read = readSync(fd, buffer, offset, length - offset, start + offset);
    if (read <= 0) break;
    offset += read;
  }
  return buffer.subarray(0, offset).toString("utf8").includes(`"id":"${id}"`);
}

function readIdempotencyIndex(indexPath: string, verifyParent: () => void): { ids: string[]; stat?: Stats } {
  const snap = readSafeUtf8Snapshot(indexPath, IDEMPOTENCY_FILE_LIMIT, verifyParent, fail, { allowMissing: true });
  if (!snap) return { ids: [] };
  try {
    const parsed = JSON.parse(snap.text) as { ids?: unknown };
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.ids)) return { ids: [], stat: snap.stat };
    return {
      ids: parsed.ids.filter((item): item is string => typeof item === "string" && /^idem-[a-f0-9]{32}$/.test(item)).slice(-IDEMPOTENCY_MAX_IDS),
      stat: snap.stat,
    };
  } catch {
    try { log("history_write_failed"); } catch { /* ignore */ }
    return { ids: [], stat: snap.stat };
  }
}

/** Shared append entry point for all Wanda channels. This is an observed, redacted,
 * 16,000-character-capped conversation archive, not a complete transcript or transaction log.
 * Cooperating local writers use one O_APPEND write: no lock wait, retry loop or fsync.
 * When `idempotencyKey` is provided, cooperating callers acquire an exclusive directory lock
 * and record the deterministic ID in a bounded sidecar index for cross-month deduplication.
 * Never uses entry.cwd as an output destination. */
export function appendHistoryChecked(
  options: HistoryOptions,
  entry: HistoryEntry & { idempotencyKey?: string },
): AppendHistoryResult {
  if (options.historyArchiveEnabled === false) return { status: "disabled" };
  let fd: number | undefined, directoryFd: number | undefined;
  let lock: ReturnType<typeof acquireExclusiveLock> | undefined;
  try {
    if (!entry.text.trim()) return { status: "empty" };
    if (!historyOrigins.includes(entry.origin)) fail();
    const redacted = redactHistory(entry.text), text = limitText(redacted, MAX_HISTORY_TEXT_CHARACTERS);
    if (!text.trim()) return { status: "empty" };
    const now = options.now ?? new Date(), ts = now.toISOString();
    const month = `${String(now.getFullYear()).padStart(4, "0")}-${String(now.getMonth() + 1).padStart(2, "0")}`;
    if (!monthName.test(month)) fail();
    const loc = historyLocation(options, true), path = resolve(loc.directory, month + ".jsonl");
    loc.check(path); verifyLocation(loc);
    directoryFd = openSync(loc.directory, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!same(fstatSync(directoryFd), loc.directoryStat) || !fstatSync(directoryFd).isDirectory()) fail();
    verifyLocation(loc); fchmodSync(directoryFd, 0o700);

    const id = entry.idempotencyKey ? deterministicId(entry.idempotencyKey) : randomUUID();
    const dirs = entry.idempotencyKey ? snapshotDirChain(loc.directory, fail) : undefined;
    const verifyParent = () => { verifyLocation(loc); if (dirs) verifyDirChain(dirs, fail); };
    const indexPath = resolve(loc.directory, ".idempotency.json");
    let indexData: { ids: string[]; stat?: Stats } | undefined;

    if (entry.idempotencyKey) {
      lock = acquireExclusiveLock(resolve(loc.directory, ".append.lock"), verifyParent, {
        waitMs: 3000,
        busy: fail,
        fail,
      });
      indexData = readIdempotencyIndex(indexPath, verifyParent);
      if (indexData.ids.includes(id)) {
        return { status: "duplicate", id };
      }
    }

    const before = optionalStat(path);
    if (before && (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1)) fail();
    const openMode = entry.idempotencyKey ? constants.O_RDWR : constants.O_WRONLY;
    fd = openSync(path, openMode | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    verifyHistoryFile(loc, path, fd, before); fchmodSync(fd, 0o600);
    const verifiedStat = verifyHistoryFile(loc, path, fd, before);
    if (entry.idempotencyKey && tailContainsRecordId(fd, verifiedStat.size, id)) {
      if (dirs && indexData && !indexData.ids.includes(id)) {
        try {
          atomicWrite(indexPath, JSON.stringify({ ids: [...indexData.ids, id].slice(-IDEMPOTENCY_MAX_IDS) }) + "\n", dirs, indexData.stat);
        } catch {
          try { log("history_write_failed"); } catch { /* ignore */ }
        }
      }
      return { status: "duplicate", id };
    }
    // Generate once at append time; neither caller fields nor quoted JSON can override metadata.
    const record = { v: 2, id, origin: entry.origin, ts, role: entry.role, chatKey: redactSecrets(entry.chatKey),
      ...(entry.threadId !== undefined ? { threadId: entry.threadId } : {}),
      ...(entry.sessionId ? { sessionId: redactSecrets(entry.sessionId) } : {}), ...(entry.cwd ? { cwd: redactSecrets(entry.cwd) } : {}), kind: entry.kind, text,
      ...(text !== redacted ? { truncated: true } : {}) };
    const data = Buffer.from(JSON.stringify(record) + "\n", "utf8");
    if (writeSync(fd, data, 0, data.length) !== data.length) fail();
    if (entry.idempotencyKey && dirs && indexData) {
      const nextIds = [...indexData.ids, id].slice(-IDEMPOTENCY_MAX_IDS);
      try {
        atomicWrite(indexPath, JSON.stringify({ ids: nextIds }) + "\n", dirs, indexData.stat);
      } catch {
        try { log("history_write_failed"); } catch { /* Best-effort index update after O_APPEND write (no fsync by design). */ }
      }
    }
    return { status: "appended", id };
  } catch {
    try { log("history_write_failed"); } catch { /* Logging cannot break the chat either. */ }
    return { status: "failed" };
  } finally { close(fd); close(directoryFd); lock?.release(); }
}

export function appendHistory(options: HistoryOptions, entry: HistoryEntry): void {
  appendHistoryChecked(options, entry);
}

interface Query { month?: string; regex?: RegExp; keyword?: string }
function parseQuery(raw: string): Query | HistorySearchResult {
  let query = raw.trim(), month: string | undefined;
  if (!query) return { kind: "usage" };
  const prefix = /^(\d{4}-\d{2})(?:\s+|$)/.exec(query);
  if (prefix) {
    if (!monthName.test(prefix[1]!)) return { kind: "usage" };
    month = prefix[1]; query = query.slice(prefix[0].length).trim();
  }
  if (!query) return { kind: "usage" };
  if (!query.startsWith("/")) return { month, keyword: query.toLowerCase() };
  const match = /^\/([\s\S]*)\/(i?)$/.exec(query);
  if (!match || Array.from(match[1]!).length > 120 || !safeRegex(match[1]!)) return { kind: "invalid-regex" };
  try { return { month, regex: new RegExp(match[1]!, "iu") }; } catch { return { kind: "invalid-regex" }; }
}
// Intentionally conservative: no quantified groups, lookaround/backreferences, or repeated variable quantifiers.
// This rejects nested/ambiguous repetition rather than trying to prove arbitrary JavaScript regexes safe.
export function safeRegex(pattern: string): boolean {
  let inClass = false, variable = 0, quantifiers = 0, previous = "";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "\\") {
      const next = pattern[++i];
      if (!inClass && next && /[1-9k]/.test(next)) return false;
      previous = "atom"; continue;
    }
    if (ch === "[" && !inClass) { inClass = true; continue; }
    if (ch === "]" && inClass) { inClass = false; previous = "atom"; continue; }
    if (inClass) continue;
    if (ch === "(" && pattern[i + 1] === "?" && pattern[i + 2] !== ":") return false;
    if (ch === "?" && pattern[i - 1] === "(" && pattern[i + 1] === ":") continue;
    if ("*+?{".includes(ch)) {
      if (previous === ")" || previous === "quantifier") return false;
      if (++quantifiers > 8) return false;
      if (ch === "{") {
        const bound = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(i));
        if (!bound || Number(bound[1]) > 100 || (bound[2] !== undefined && (!bound[2] || Number(bound[2]) > 100))) return false;
        if (bound[2] !== undefined && ++variable > 1) return false;
        i += bound[0].length - 1;
      } else if (++variable > 1) return false;
      previous = "quantifier";
    } else previous = ch;
  }
  return true;
}
export interface HistoryRow extends Omit<HistoryEntry, "origin"> {
  ts: string; file: string; line: number; offset: number; anchor: string; truncated?: boolean; v?: 1 | 2; id?: string; origin?: HistoryOrigin;
}
type Row = HistoryRow;
export function parseHistoryRow(line: string, file: string, number: number, offset: number): Row | undefined {
  try {
    const row = JSON.parse(line) as Partial<Row> | null;
    if (!row || typeof row !== "object" || Array.isArray(row)) return;
    // v1 (including the original unversioned schema) carries no trusted source metadata.
    // Malformed/unknown versions are barriers, not silently downgraded to interactive rows.
    if (row.v === 2) {
      if (typeof row.id !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(row.id) ||
        !historyOrigins.includes(row.origin as HistoryOrigin)) return;
    } else if ((row.v !== undefined && row.v !== 1) || row.id !== undefined || row.origin !== undefined) return;
    if (typeof row.ts !== "string" || !Number.isFinite(Date.parse(row.ts)) ||
      !["user", "assistant"].includes(row.role ?? "") || typeof row.chatKey !== "string" ||
      !["message", "async", "partial", "scheduled"].includes(row.kind ?? "") || typeof row.text !== "string" || !row.text.trim() ||
      (row.sessionId !== undefined && typeof row.sessionId !== "string") ||
      (row.threadId !== undefined && (!Number.isSafeInteger(row.threadId) || row.threadId <= 0))) return;
    const anchor = row.v === 2 ? row.id! : `v1:${file.slice(0, -6)}:${offset}:${createHash("sha256").update(line).digest("hex").slice(0, 16)}`;
    const text = limitText(cleanHistoryField(row.text), MAX_HISTORY_TEXT_CHARACTERS);
    return { ...row, text, file, line: number, offset, anchor } as Row;
  } catch { return; }
}
export function historyExcerpt(text: string, offset: number, length: number): string {
  const chars = Array.from(text), at = Array.from(text.slice(0, offset)).length;
  const start = Math.max(0, Math.min(at - Math.floor(length / 3), chars.length - length));
  return (start ? "…" : "") + chars.slice(start, start + length).join("") + (start + length < chars.length ? "…" : "");
}
function sameConversation(a: Row, b: Row): boolean {
  return a.sessionId ? a.sessionId === b.sessionId : !b.sessionId && a.chatKey === b.chatKey;
}

/** Bounded read-only fallback for legacy Telegram search, CLI and MCP. Undefined rows
 * are adjacency barriers. No mkdir, repair, index, state writes or implicit whole-file reads. */
export function scanHistory(options: HistoryOptions, month?: string): { rows: Array<Row | undefined>; budgetReached: boolean; unavailable: boolean } {
  const result = { rows: [] as Array<Row | undefined>, budgetReached: false, unavailable: false };
  try {
    const loc = historyLocation(options, false);
    const names = readdirSync(loc.directory).filter(name => archiveName.test(name) && (!month || name === month + ".jsonl")).sort().reverse();
    const rows = result.rows;
    let files = 0, bytes = 0;
    for (const name of names) {
      let fd: number | undefined;
      try {
        verifyLocation(loc);
        const path = resolve(loc.directory, name); loc.check(path);
        const before = lstatSync(path);
        if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1) { rows.push(undefined); result.unavailable = true; continue; }
        if (files >= MAX_HISTORY_FILES || bytes >= MAX_HISTORY_BYTES) { result.budgetReached = true; break; }
        fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        const stat = verifyHistoryFile(loc, path, fd, before);
        files++;
        const size = Math.min(stat.size, MAX_HISTORY_BYTES - bytes), start = stat.size - size;
        if (start > 0) result.budgetReached = true;
        const buffer = Buffer.alloc(size);
        let read = 0;
        while (read < size) {
          const count = readSync(fd, buffer, read, size - read, start + read);
          if (!count) break;
          read += count; bytes += count;
        }
        verifyHistoryFile(loc, path, fd, before);
        // Byte offsets are measured in the original file, not UTF-16 characters or redacted text.
        const fileRows: Array<Row | undefined> = [];
        let at = 0, number = 1;
        while (at < read) {
          const end = buffer.indexOf(10, at);
          if (end < 0 || end >= read) { fileRows.push(undefined); break; }
          let row: Row | undefined;
          if (!(start > 0 && at === 0)) {
            try { row = parseHistoryRow(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer.subarray(at, end)), name,
              start > 0 ? 0 : number, start + at); } catch { /* Invalid UTF-8 is also a barrier. */ }
          }
          if (row || fileRows.length === 0 || fileRows.at(-1) !== undefined) fileRows.push(row);
          at = end + 1; number++;
        }
        for (let i = fileRows.length - 1; i >= 0; i--) rows.push(fileRows[i]);
      } catch { rows.push(undefined); result.unavailable = true; }
      finally { close(fd); }
    }
  } catch { result.unavailable = true; }
  return result;
}

/** Legacy Telegram syntax/order/context and archive-disabled local reads remain unchanged. */
export function searchHistory(options: HistoryOptions, rawQuery: string): HistorySearchResult {
  const query = parseQuery(rawQuery);
  if ("kind" in query) return query;
  const run = (view?: HistoryIndex): HistorySearchResult => {
    const scan = view ? undefined : scanHistory(options, query.month);
    const result: Extract<HistorySearchResult, { kind: "ok" }> = {
      kind: "ok", matches: [], hasMore: false, budgetReached: scan?.budgetReached ?? false,
    };
    const terms = query.regex ? [] : [...new Set(query.keyword!.split(/\s+/u).filter(Boolean))];
    type Match = { row: Row; index: number; at: number; matched: number };
    const strict: Match[] = [], partial: Match[] = [];
    const withinBudget = regexBudget();
    const collect = (requireAll: boolean) => {
      let index = -1;
      for (const row of view ? candidates(view, terms, undefined, query.regex, requireAll) : scan!.rows) {
        index++;
        if (!row) continue;
        if (!view && query.regex && !withinBudget(row.text)) { result.budgetReached = true; break; }
        const text = view ? redactSecrets(row.text) : row.text;
        let at = -1, matched = 0;
        if (query.regex) at = query.regex.exec(text)?.index ?? -1;
        else {
          const lower = text.toLowerCase();
          for (const term of terms) {
            const pos = lower.indexOf(term);
            if (pos < 0) continue;
            matched++;
            if (at < 0 || pos < at) at = pos;
          }
        }
        if (at < 0) continue;
        const hit = { row, index, at, matched };
        if (matched === terms.length) {
          strict.push(hit);
          if (strict.length > MAX_HISTORY_MATCHES) break;
        } else if ((!view || !requireAll) && !strict.length) {
          partial.push(hit);
          partial.sort((a, b) => b.matched - a.matched || a.index - b.index);
          if (partial.length > MAX_HISTORY_MATCHES + 1) partial.pop();
        }
      }
    };
    collect(true);
    if (view && terms.length >= 2 && !strict.length) collect(false);
    const hits = strict.length ? strict : partial;
    if (view?.budgetReached) result.budgetReached = true;
    if (!strict.length && partial.length) result.relaxed = true;
    result.hasMore = hits.length > MAX_HISTORY_MATCHES;
    result.matches = hits.slice(0, MAX_HISTORY_MATCHES).map(({ index, row, at }) => {
      const neighbor = (step: number): Row | undefined => {
        if (view) {
          for (const other of neighbors(view, row, step < 0, true)) return other.role !== row.role ? other : undefined;
          return;
        }
        for (let cursor = index + step; cursor >= 0 && cursor < scan!.rows.length; cursor += step) {
          const other = scan!.rows[cursor];
          if (!other || other.file !== row.file) return;
          if (sameConversation(row, other)) return other.role !== row.role ? other : undefined;
        }
      };
      const preferred = row.role === "user" ? -1 : 1;
      const preferredNeighbor = neighbor(preferred);
      const context = preferredNeighbor ?? neighbor(-preferred);
      const contextDirection = context
        ? ((preferredNeighbor ? preferred : -preferred) < 0 ? "after" as const : "before" as const)
        : undefined;
      return { ts: row.ts, role: row.role, chatKey: telegramField(row.chatKey), threadId: row.threadId,
        sessionId: row.sessionId ? telegramField(row.sessionId) : undefined, kind: row.kind,
        excerpt: historyExcerpt(cleanHistoryField(row.text), at, 200),
        ...(row.v === 2 ? { v: 2 as const, id: telegramField(row.id!), origin: row.origin } : {}),
        ...(context ? {
          contextRole: context.role,
          contextExcerpt: historyExcerpt(cleanHistoryField(context.text), 0, 100),
          contextDirection,
          contextOffset: context.offset,
          ...(context.line ? { contextLine: context.line } : {}),
          contextChatKey: telegramField(context.chatKey),
          ...(context.threadId !== undefined ? { contextThreadId: context.threadId } : {}),
        } : {}),
        file: row.file, ...(row.line ? { line: row.line } : {}), offset: row.offset };
    });
    return result;
  };
  return readHistoryIndex(options, run, query.month) ?? run();
}
