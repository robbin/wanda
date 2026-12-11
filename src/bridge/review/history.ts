import { constants, closeSync, lstatSync, openSync, readdirSync, readSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import { historyLocation, parseHistoryRow, redactHistory, verifyHistoryFile, type HistoryOptions, type HistoryRow } from "../memory/history.js";
import { memoryLocation, optionalMemoryStat } from "../memory/memory.js";
import { hash, reviewFail } from "./files.js";

export const REVIEW_LIMITS = Object.freeze({ events: 80, inputBytes: 128 * 1024, proposals: 8, timeoutMs: 120_000,
  scanBytes: 4 * 1024 * 1024, files: 240, outputBytes: 64 * 1024, contextBytes: 2048 });
const hex = z.string().regex(/^[a-f0-9]{64}$/);
export const UNSAFE_DISPLAY_CONTROL_RE = /(?![\n\t\u200D])[\p{Cc}\p{Cf}\u034F\u2028\u2029]/u;
export const anchorSchema = z.string().min(1).max(256).refine(s => !/[\p{Cc}\p{Cf}\u034F\u2028\u2029]/u.test(s) && redactHistory(s) === s);
export const referenceSchema = z.object({ anchor: anchorSchema, ts: z.string().max(64), role: z.enum(["user", "assistant"]),
  chatKey: z.string().max(128), sessionId: z.string().max(256).optional(), text: z.string().max(16000) }).strict();
export type ReviewEvent = z.infer<typeof referenceSchema>;
const cursorSchema = z.object({ dev: z.number().int().nonnegative(), ino: z.number().int().nonnegative(), offset: z.number().int().nonnegative().safe(),
  anchor: anchorSchema.optional(), checkpoint: hex }).strict();
export const reviewStateSchema = z.object({ version: z.literal(1), files: z.record(z.string().regex(/^\d{4}-(?:0[1-9]|1[0-2])\.jsonl$/), cursorSchema),
  context: z.array(referenceSchema).max(2) }).strict().refine(s => Object.keys(s.files).length <= REVIEW_LIMITS.files &&
    s.context.every(e => Buffer.byteLength(e.text) <= REVIEW_LIMITS.contextBytes && redactHistory(e.text) === e.text));
export type ReviewState = z.infer<typeof reviewStateSchema>;
export const emptyReviewState = (): ReviewState => ({ version: 1, files: {}, context: [] });
export function reviewClean(text: string, bytes: number): string {
  const clean = redactHistory(text).replace(/(?![\n\t\u200D])[\p{Cc}\p{Cf}\u034F\u2028\u2029]/gu, c => c === "\u2028" || c === "\u2029" ? "\n" : "");
  let result = "", length = 0;
  for (const c of clean) { length += Buffer.byteLength(c); if (length > bytes) break; result += c; }
  return result;
}
function event(row: HistoryRow): ReviewEvent {
  if (!anchorSchema.safeParse(row.anchor).success) reviewFail("history_invalid");
  return { anchor: row.anchor, ts: row.ts, role: row.role, chatKey: reviewClean(row.chatKey, 128),
    ...(row.sessionId ? { sessionId: reviewClean(row.sessionId, 256) } : {}), text: reviewClean(row.text, 64 * 1024) };
}
const eligible = (r: HistoryRow) => r.kind === "message" && (r.v === 2 ? r.origin === "interactive" : r.origin === undefined);
function read(fd: number, offset: number, size: number): Buffer {
  const buffer = Buffer.alloc(size); let count = 0;
  while (count < size) { const n = readSync(fd, buffer, count, size - count, offset + count); if (!n) break; count += n; }
  if (count !== size) reviewFail("history_changed");
  return buffer;
}
function checkpoint(fd: number, offset: number): string {
  return hash(Buffer.concat([read(fd, 0, Math.min(offset, 128)), read(fd, Math.max(0, offset - 256), Math.min(offset, 256))]));
}
/** Oldest first, including late appends to older months. Never reads a search cache, repairs
 * an archive or consumes an incomplete tail. Changed files require an exact committed anchor. */
export function reviewIncrement(options: HistoryOptions, state: ReviewState): { events: ReviewEvent[]; context: ReviewEvent[]; next: ReviewState; budgetReached: boolean } {
  if (options.historyArchiveEnabled === false) reviewFail("disabled");
  const next = structuredClone(state), events: ReviewEvent[] = [], context = structuredClone(state.context);
  const result = { events, context, next, budgetReached: false };
  memoryLocation(options).verify();
  if (!optionalMemoryStat(resolve(options.defaultCwd, "history"))) {
    if (Object.keys(state.files).length) reviewFail("history_changed");
    return result;
  }
  const loc = historyLocation(options, false), names = readdirSync(loc.directory).filter(n => /^\d{4}-(?:0[1-9]|1[0-2])\.jsonl$/.test(n)).sort();
  if (names.length > REVIEW_LIMITS.files || Object.keys(state.files).some(n => !names.includes(n))) reviewFail("history_changed");
  let scanned = 0, bytes = Buffer.byteLength(JSON.stringify(context));
  const eventBudget = REVIEW_LIMITS.inputBytes - 24 * 1024; // Reserve memory + instructions; final prompt is checked again.
  for (const name of names) {
    const path = resolve(loc.directory, name), before = lstatSync(path); let fd: number | undefined;
    try {
      loc.check(path);
      if (!before.isFile() || before.nlink !== 1 || before.isSymbolicLink() || !(before.mode & 0o444)) reviewFail("history_invalid");
      fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const stat = verifyHistoryFile(loc, path, fd, before), old = state.files[name];
      let offset = old?.offset ?? 0, anchor = old?.anchor;
      const changed = old && (old.dev !== stat.dev || old.ino !== stat.ino || stat.size < offset || checkpoint(fd, offset) !== old.checkpoint);
      if (changed) {
        // Reposition, never guess that a new inode is entirely new history (rejected proposals must not return).
        if (!anchor || stat.size > REVIEW_LIMITS.scanBytes - scanned) reviewFail("history_changed");
        const all = read(fd, 0, stat.size); scanned += all.length;
        let at = 0, found: number | undefined;
        while (at < all.length) {
          const end = all.indexOf(10, at); if (end < 0) break;
          const row = parseHistoryRow(all.subarray(at, end).toString("utf8"), name, 0, at);
          if (row?.anchor === anchor) { if (found !== undefined) reviewFail("history_changed"); found = end + 1; }
          at = end + 1;
        }
        if (found === undefined) reviewFail("history_changed");
        offset = found;
      }
      const size = Math.min(stat.size - offset, REVIEW_LIMITS.scanBytes - scanned);
      if (size < stat.size - offset) result.budgetReached = true;
      const buffer = read(fd, offset, size); scanned += size;
      let at = 0;
      while (at < buffer.length) {
        const end = buffer.indexOf(10, at); if (end < 0) break;
        let row: HistoryRow | undefined;
        try { row = parseHistoryRow(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer.subarray(at, end)), name, 0, offset + at); }
        catch { /* Malformed UTF-8 is a barrier; never repaired. */ }
        if (row && eligible(row)) {
          const e = event(row), length = Buffer.byteLength(JSON.stringify(e));
          if (events.length >= REVIEW_LIMITS.events || bytes + length > eventBudget) { result.budgetReached = true; break; }
          events.push(e); bytes += length;
          next.context = [...next.context, { ...e, text: reviewClean(e.text, REVIEW_LIMITS.contextBytes) }].slice(-2);
        }
        if (row && anchorSchema.safeParse(row.anchor).success) anchor = row.anchor;
        at = end + 1;
      }
      const after = verifyHistoryFile(loc, path, fd, before);
      if (after.size < stat.size || after.size === stat.size && (after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs)) reviewFail("history_changed");
      next.files[name] = { dev: stat.dev, ino: stat.ino, offset: offset + at, ...(anchor ? { anchor } : {}), checkpoint: checkpoint(fd, offset + at) };
      // An overlong line must not silently advance; an operator can inspect it without us changing history.
      if (size && !at && size < stat.size - offset) reviewFail("history_budget");
      if (result.budgetReached) break;
    } finally { if (fd !== undefined) closeSync(fd); }
  }
  return result;
}
