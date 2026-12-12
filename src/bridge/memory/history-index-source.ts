import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, readdirSync, type BigIntStats } from "node:fs";
import { resolve } from "node:path";
import { historyLocation, parseHistoryRow, verifyHistoryFile, type HistoryRow } from "./history.js";

export type Archive = ReturnType<typeof historyLocation>;
export interface Checkpoint {
  file: string; dev: string; ino: string; size: number; mtime_ns: string; ctime_ns: string;
  synced_offset: number; line_count: number; head_hash: string; tail_hash: string; has_partial_tail: number;
}
export interface Entry {
  offset: number; end: number; line: number; row?: HistoryRow;
  reason?: "partial_tail" | "oversized" | "invalid_utf8" | "malformed";
}
export const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
export function months(loc: Archive, month?: string): string[] {
  return readdirSync(loc.directory).filter(name => /^\d{4}-(?:0[1-9]|1[0-2])\.jsonl$/.test(name) &&
    (!month || name === month + ".jsonl")).sort();
}
function requireStable(ok: boolean): void { if (!ok) throw new Error("history changed"); }
function fingerprint(fd: number, offset: number) {
  const block = Buffer.alloc(Math.min(4096, offset));
  const hash = (at: number) => {
    requireStable(readSync(fd, block, 0, block.length, at) === block.length);
    return digest(block);
  };
  return { head_hash: hash(0), tail_hash: hash(offset - block.length) };
}
function identity(s: BigIntStats) {
  return { dev: String(s.dev), ino: String(s.ino), size: Number(s.size), mtime_ns: String(s.mtimeNs), ctime_ns: String(s.ctimeNs) };
}

/** Open the authority, never a cached filename. Pin byte offsets to a checked fd and snapshot. */
export function openMonth(loc: Archive, file: string, previous?: Checkpoint) {
  const path = resolve(loc.directory, file);
  loc.check(path);
  const before = lstatSync(path, { bigint: true });
  requireStable(before.isFile() && before.nlink === 1n && before.size <= BigInt(Number.MAX_SAFE_INTEGER));
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const verify = () => {
      verifyHistoryFile(loc, path, fd);
      for (const current of [fstatSync(fd, { bigint: true }), lstatSync(path, { bigint: true })]) {
        requireStable(current.dev === before.dev && current.ino === before.ino && current.size === before.size &&
          current.ctimeNs === before.ctimeNs && current.mtimeNs === before.mtimeNs);
      }
    };
    verify();
    const stat = identity(before);
    const same = previous && previous.dev === stat.dev && previous.ino === stat.ino;
    const unchanged = same && previous.size === stat.size && previous.mtime_ns === stat.mtime_ns && previous.ctime_ns === stat.ctime_ns;
    let resume: Checkpoint | undefined;
    if (same && stat.size > previous.size && previous.synced_offset <= previous.size) {
      const hashes = fingerprint(fd, previous.synced_offset);
      if (hashes.head_hash === previous.head_hash && hashes.tail_hash === previous.tail_hash) resume = previous;
    }
    const start = resume?.synced_offset ?? 0;
    return {
      unchanged, resume, bytes: stat.size - start, verify, close: () => closeSync(fd),
      entries: () => lines(fd, file, start, stat.size, resume?.line_count ?? 0),
      checkpoint(offset: number, count: number, partial: boolean): Checkpoint {
        // A committed intermediate batch is a prefix, never a claim to have parsed the entire file.
        return { file, ...stat, size: partial ? stat.size : offset, synced_offset: offset, line_count: count,
          ...fingerprint(fd, offset), has_partial_tail: Number(partial) };
      },
    };
  } catch (error) { closeSync(fd); throw error; }
}

// Even an arbitrarily long damaged line retains at most 256 KiB, independent of the batch budget.
function* lines(fd: number, file: string, start: number, size: number, count: number): Generator<Entry> {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const chunk = Buffer.allocUnsafe(64 * 1024), line = Buffer.allocUnsafe(256 * 1024);
  let offset = start;
  for (let pos = start; pos < size;) {
    const n = readSync(fd, chunk, 0, Math.min(size - pos, chunk.length), pos);
    requireStable(n > 0);
    const block = chunk.subarray(0, n);
    for (let i = 0; i < n;) {
      const lf = block.indexOf(10, i), end = lf < 0 ? n : lf;
      const length = pos + end - offset;
      if (length <= line.length) block.copy(line, pos + i - offset, i, end);
      if (lf < 0) break;
      const entry: Entry = { offset, end: pos + lf + 1, line: ++count };
      if (length > line.length) entry.reason = "oversized";
      else {
        try {
          entry.row = parseHistoryRow(decoder.decode(line.subarray(0, length)), file, count, offset);
          if (!entry.row) entry.reason = "malformed";
        } catch { entry.reason = "invalid_utf8"; }
      }
      yield entry;
      offset = entry.end;
      i = lf + 1;
    }
    pos += n;
  }
  if (offset < size) yield { offset, end: size, line: count, reason: "partial_tail" };
}
