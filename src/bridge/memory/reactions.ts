import { isUtf8 } from "node:buffer";
import { constants as C, fchmodSync, fstatSync, lstatSync, openSync, readSync, realpathSync, writeSync, type Stats } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import { normalizeStandardEmoji } from "../../core/emoji.js";
import { LockError, withFileLock } from "../../core/file-lock.js";
import { closeQuietly, optionalStat, readFdBounded, sameNode } from "../../core/safe-fs.js";
import { cleanHistoryField } from "../../core/text-redaction.js";
import { log } from "../../logger.js";
import { isReactionTarget } from "./history-db.js";
import { EmptyArchive, historyLocation, unsafeHistoryPath, type HistoryOptions } from "./history-path.js";

export const REACTIONS_FILENAME = "reactions.jsonl";
export const MAX_REACTION_LINE_BYTES = 64 * 1024;
export const MAX_REACTIONS_READ_BYTES = 8 * 1024 * 1024;

export type ReactionActor = "user";
export interface SetHistoryReactionInput {
  target: string; actor?: ReactionActor; emoji: string | null; chatKey?: string;
}
export interface HistoryReactionRecord extends SetHistoryReactionInput {
  v: 1; ts: string; actor: ReactionActor;
}
export interface SetHistoryReactionResult { status: "saved" | "disabled" | "invalid" | "locked" | "failed" }
export interface ReadHistoryReactionsResult {
  reactions: Record<string, { user?: string }>; unavailable: boolean;
}

const timestamp = z.iso.datetime({ offset: true });
function record(input: SetHistoryReactionInput, ts: string): HistoryReactionRecord | undefined {
  if (!input || !isReactionTarget(input.target) || (input.actor !== undefined && input.actor !== "user") ||
      (input.chatKey !== undefined && typeof input.chatKey !== "string")) return;
  const emoji = input.emoji === null ? null : typeof input.emoji === "string" ? normalizeStandardEmoji(input.emoji) : undefined;
  if (emoji === undefined) return;
  return { v: 1, ts, target: input.target, actor: "user", emoji,
    ...(input.chatKey !== undefined && { chatKey: cleanHistoryField(input.chatKey).slice(0, 128) }) };
}

export function parseReactionRecord(line: string): HistoryReactionRecord | undefined {
  if (!line || Buffer.byteLength(line) > MAX_REACTION_LINE_BYTES) return;
  try {
    const row = JSON.parse(line);
    if (row?.v !== 1 || row.actor !== "user" || !timestamp.safeParse(row.ts).success) return;
    return record(row, row.ts);
  } catch { return; }
}

export function setHistoryReaction(options: HistoryOptions, input: SetHistoryReactionInput): SetHistoryReactionResult {
  if (options.historyArchiveEnabled === false) return { status: "disabled" };
  try {
    const row = record(input, (options.now ?? new Date()).toISOString());
    if (!row) return { status: "invalid" };
    const path = resolve(historyLocation(options, true), REACTIONS_FILENAME);
    withFileLock(path + ".lock", () => {
      const fd = openSync(path, C.O_RDWR | C.O_CREAT | C.O_APPEND | C.O_NOFOLLOW | C.O_NONBLOCK, 0o600);
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.nlink !== 1 || realpathSync(path) !== path || !sameNode(stat, lstatSync(path))) unsafeHistoryPath();
        if ((stat.mode & 0o7777) !== 0o600) fchmodSync(fd, 0o600);
        const last = Buffer.alloc(1);
        if (stat.size && readSync(fd, last, 0, 1, stat.size - 1) !== 1) throw new Error("short reaction read");
        const prefix = stat.size && last[0] !== 10 ? "\n" : "";
        const bytes = Buffer.from(prefix + JSON.stringify(row) + "\n");
        if (writeSync(fd, bytes) !== bytes.length) throw new Error("short reaction write");
      } finally { closeQuietly(fd); }
    });
    return { status: "saved" };
  } catch (error) {
    if (error instanceof LockError) return { status: "locked" };
    try { log("history_write_failed", { code: (error as NodeJS.ErrnoException)?.code }); } catch { /* Best effort. */ }
    return { status: "failed" };
  }
}

function unchanged(before: Stats, after: Stats): boolean {
  return sameNode(before, after) && after.nlink === 1 && before.size === after.size &&
    before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs;
}

/** Physical append order is authoritative, even across clock changes. Never repair files on read. */
export function readHistoryReactions(options: HistoryOptions, targets?: Iterable<string>): ReadHistoryReactionsResult {
  const reactions: ReadHistoryReactionsResult["reactions"] = Object.create(null);
  if (options.historyArchiveEnabled === false) return { reactions, unavailable: false };
  try {
    const path = resolve(historyLocation(options, false), REACTIONS_FILENAME);
    const before = optionalStat(path);
    if (!before) return { reactions, unavailable: false };
    if (!before.isFile() || before.nlink !== 1 || !(before.mode & 0o444) || before.size > MAX_REACTIONS_READ_BYTES) unsafeHistoryPath();
    const wanted = targets === undefined ? undefined : new Set(targets);
    const fd = openSync(path, C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || !unchanged(before, stat) || realpathSync(path) !== path) unsafeHistoryPath();
      const data = readFdBounded(fd, MAX_REACTIONS_READ_BYTES);
      for (let start = 0; start < data.length;) {
        const end = data.indexOf(10, start);
        if (end < 0) break;
        const line = data.subarray(start, end);
        start = end + 1;
        if (!line.length || line.length > MAX_REACTION_LINE_BYTES || !isUtf8(line)) continue;
        const row = parseReactionRecord(line.toString("utf8"));
        if (!row || (wanted && !wanted.has(row.target))) continue;
        if (row.emoji === null) delete reactions[row.target];
        else reactions[row.target] = { user: row.emoji };
      }
      if (data.length !== stat.size || !unchanged(stat, fstatSync(fd)) || !unchanged(stat, lstatSync(path))) unsafeHistoryPath();
      return { reactions, unavailable: false };
    } finally { closeQuietly(fd); }
  } catch (error) {
    return { reactions: Object.create(null), unavailable: !(error instanceof EmptyArchive) };
  }
}
