import { z } from "zod";
import { scanHistory, historyExcerpt, redactHistory, safeRegex, type HistoryOptions, type HistoryRow } from "./history.js";

const identifier = z.string().min(1).max(256).refine(s => !/[\p{Cc}\p{Cf}]/u.test(s));
export const historyQuerySchema = z.object({
  query: z.string().trim().max(512).optional(), sessionId: identifier.optional(),
  anchor: z.string().min(1).max(256).optional(), window: z.number().int().min(0).max(20).optional(),
  limit: z.number().int().min(1).max(20).optional(), after: z.string().max(64).optional(), before: z.string().max(64).optional(),
  includeInternal: z.boolean().optional(), excludeSessionId: identifier.nullable().optional(),
}).strict().refine(q => q.anchor ? !!q.sessionId && !q.query && q.limit === undefined : q.window === undefined && (!q.sessionId || !!q.query));
export type HistoryQuery = z.infer<typeof historyQuerySchema>;
export type QueryError = "invalid_arguments" | "invalid_regex" | "invalid_time" | "disabled" | "anchor_not_found" | "anchor_session_mismatch" | "ambiguous_anchor";
export interface QueryMessage {
  anchor: string; ts: string; sessionId?: string; chatKey: string; cwd?: string;
  role: string; kind: string; origin: string; text: string; truncated: boolean;
}
export interface QuerySession {
  groupId: string; sessionId?: string; chatKey: string; cwd?: string; origin: string;
  firstAt: string; lastAt: string; first: string; last: string; messageCount: number; latestAnchor: string;
}
export type HistoryQueryResult = { kind: "error"; error: QueryError; budgetReached?: boolean; unavailable?: boolean; after?: string; before?: string } | {
  kind: "ok"; mode: "search" | "scroll" | "sessions"; budgetReached: boolean; unavailable: boolean;
  after?: string; before?: string; hasMore: boolean; hasBefore?: boolean; hasAfter?: boolean; relaxed?: boolean;
  messages?: QueryMessage[]; sessions?: QuerySession[];
  scope: "bounded_archive"; // Counts/edges describe the scanned, filtered archive, never a full ACP transcript.
};
const clean = (s: string, limit: number) => Array.from(redactHistory(s).replace(/[\p{Cc}\p{Cf}]/gu, c => c === "\n" || c === "\t" ? c : "")).slice(0, limit).join("");
function bound(raw: string | undefined, now: number): number | undefined {
  if (raw === undefined) return;
  const relative = /^(\d{1,6})(h|d|w)$/i.exec(raw);
  if (relative) return now - Number(relative[1]) * ({ h: 3600000, d: 86400000, w: 604800000 }[relative[2]!.toLowerCase()]!);
  // Require explicit timezone for date-times, and reject JS's normalization of invalid calendar days.
  if (!/^\d{4}-\d\d-\d\d(?:T\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d))?$/.test(raw)) throw new Error();
  const date = raw.slice(0, 10), day = Date.parse(date + "T00:00:00Z");
  if (!Number.isFinite(day) || new Date(day).toISOString().slice(0, 10) !== date) throw new Error();
  const ms = Date.parse(raw.length === 10 ? raw + "T00:00:00Z" : raw);
  if (!Number.isFinite(ms) || /T24:/.test(raw)) throw new Error();
  return ms;
}
function boundedRegex(pattern: string): boolean {
  if (!safeRegex(pattern)) return false;
  // Even one unanchored `.*` can be quadratic over many long nonmatching rows.
  // New APIs allow optional/bounded repetition (<=100 via safeRegex), not unbounded * or +.
  let inClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "\\") { i++; continue; }
    if (c === "[") inClass = true;
    else if (c === "]") inClass = false;
    else if (!inClass && (c === "*" || c === "+")) return false;
  }
  return true;
}
const origin = (row: HistoryRow) => row.origin ?? (row.kind === "scheduled" ? "scheduled" : "legacy");
const scheduled = (row: HistoryRow) => origin(row) === "scheduled" || row.kind === "scheduled";
const newer = (a: HistoryRow, b: HistoryRow) => Date.parse(b.ts) - Date.parse(a.ts) || b.file.localeCompare(a.file) || b.offset - a.offset;
function message(row: HistoryRow, at = 0, size = 800): QueryMessage {
  const text = historyExcerpt(clean(row.text, 16000), at, size);
  return { anchor: row.anchor, ts: new Date(row.ts).toISOString(), ...(row.sessionId ? { sessionId: row.sessionId } : {}),
    chatKey: clean(row.chatKey, 128), ...(typeof row.cwd === "string" ? { cwd: clean(row.cwd, 512) } : {}),
    role: row.role, kind: row.kind, origin: origin(row), text, truncated: row.truncated === true || text !== row.text };
}
/** All callers share bounded safe scanning. No filenames, cwd or SQL accepted from tool arguments. */
export function queryHistory(options: HistoryOptions, input: unknown): HistoryQueryResult {
  const parsed = historyQuerySchema.safeParse(input);
  if (!parsed.success) return { kind: "error", error: "invalid_arguments" };
  if (options.historyArchiveEnabled === false) return { kind: "error", error: "disabled" };
  const q = parsed.data, now = (options.now ?? new Date()).getTime();
  let after: number | undefined, before: number | undefined;
  try {
    if (!Number.isFinite(now)) throw new Error();
    after = bound(q.after, now); before = bound(q.before, now);
    if (after !== undefined && before !== undefined && after > before) throw new Error();
  } catch { return { kind: "error", error: "invalid_time" }; }
  let regex: RegExp | undefined, terms: string[] = [];
  if (q.query?.startsWith("/")) {
    const match = /^\/([\s\S]*)\/(i?)$/.exec(q.query);
    if (!match || !match[1] || Array.from(match[1]).length > 120 || !boundedRegex(match[1])) return { kind: "error", error: "invalid_regex" };
    try { regex = new RegExp(match[1], "iu"); } catch { return { kind: "error", error: "invalid_regex" }; }
  } else if (q.query) {
    terms = [...new Set(q.query.toLowerCase().split(/\s+/u))];
    if (terms.length > 16) return { kind: "error", error: "invalid_arguments" };
  }
  const scanned = scanHistory(options), limit = q.limit ?? 8;
  const eligible = (r: HistoryRow) => redactHistory(r.anchor) === r.anchor &&
    (!r.sessionId || identifier.safeParse(r.sessionId).success && redactHistory(r.sessionId) === r.sessionId) &&
    (!q.excludeSessionId || r.sessionId !== q.excludeSessionId) &&
    (q.includeInternal || !["memory_consolidation", "review"].includes(origin(r))) &&
    (after === undefined || Date.parse(r.ts) >= after) && (before === undefined || Date.parse(r.ts) < before);
  const base = { kind: "ok" as const, budgetReached: scanned.budgetReached, unavailable: scanned.unavailable,
    ...(after !== undefined ? { after: new Date(after).toISOString() } : {}),
    ...(before !== undefined ? { before: new Date(before).toISOString() } : {}), scope: "bounded_archive" as const };
  if (q.anchor) {
    const fail = (error: QueryError): HistoryQueryResult => ({ ...base, kind: "error", error });
    const anchors = scanned.rows.filter((r): r is HistoryRow => !!r && r.anchor === q.anchor);
    if (anchors.length > 1) return fail("ambiguous_anchor");
    const anchor = anchors[0];
    if (!anchor) return fail("anchor_not_found");
    if (!anchor.sessionId || anchor.sessionId !== q.sessionId) return fail("anchor_session_mismatch");
    if (!eligible(anchor)) return fail("anchor_not_found");
    // Physical archive order spans months, skips interleaved sessions, but never crosses a barrier.
    const at = scanned.rows.indexOf(anchor), window = q.window ?? 5;
    const side = (step: number): HistoryRow[] => {
      const found: HistoryRow[] = [];
      for (let i = at + step; i >= 0 && i < scanned.rows.length; i += step) {
        const row = scanned.rows[i]; if (!row) break;
        if (row.sessionId === q.sessionId) {
          if (!eligible(row)) break;
          found.push(row); if (found.length > window) break;
        }
      }
      return found;
    };
    const older = side(1), later = side(-1);
    return { ...base, mode: "scroll" as const, hasMore: older.length > window || later.length > window,
      hasBefore: older.length > window, hasAfter: later.length > window,
      messages: [...older.slice(0, window).reverse(), anchor, ...later.slice(0, window)].map(r => message(r)) };
  }
  const rows = scanned.rows.filter((r): r is HistoryRow => !!r && eligible(r) && (!q.sessionId || r.sessionId === q.sessionId));
  if (q.query) {
    // Fill independent buckets before applying the result quota. A fixed-session query is chronological.
    const interactive: Array<{ row: HistoryRow; at: number; matched: number }> = [], cron: typeof interactive = [];
    for (const row of rows) {
      const lower = row.text.toLowerCase();
      const at = regex ? regex.exec(row.text)?.index ?? -1 : terms.every(term => lower.includes(term)) ? lower.indexOf(terms[0]!) : -1;
      if (at >= 0) (scheduled(row) ? cron : interactive).push({ row, at, matched: terms.length });
    }
    let relaxed = false;
    if (!regex && terms.length >= 2 && interactive.length === 0 && cron.length === 0) {
      for (const row of rows) {
        const lower = row.text.toLowerCase();
        const matchedTerms = terms.filter(term => lower.includes(term));
        if (matchedTerms.length === 0) continue;
        const at = Math.min(...matchedTerms.map(term => lower.indexOf(term)));
        (scheduled(row) ? cron : interactive).push({ row, at, matched: matchedTerms.length });
      }
      relaxed = interactive.length > 0 || cron.length > 0;
    }
    const order = (a: typeof interactive[number], b: typeof interactive[number]) => (relaxed ? b.matched - a.matched : 0) || newer(a.row, b.row);
    const hits = q.sessionId ? [...interactive, ...cron].sort(order) : [...interactive.sort(order), ...cron.sort(order)];
    return { ...base, mode: "search" as const, ...(relaxed ? { relaxed: true } : {}), hasMore: hits.length > limit, messages: hits.slice(0, limit).map(({ row, at }) => message(row, at, 300)) };
  }
  const groups = new Map<string, HistoryRow[]>();
  for (const row of rows) {
    // No session ID means unknown ownership, not a shared "paseo" conversation.
    const key = row.sessionId ? "session:" + row.sessionId : "unknown:" + row.anchor;
    const group = groups.get(key) ?? []; group.push(row); groups.set(key, group);
  }
  const groupsSorted = [...groups.entries()].map(([key, group]) => ({ key, group: group.sort(newer) }))
    .sort((a, b) => newer(a.group[0]!, b.group[0]!));
  return { ...base, mode: "sessions" as const, hasMore: groupsSorted.length > limit,
    sessions: groupsSorted.slice(0, limit).map(({ key, group }) => {
      const last = group[0]!, first = group.at(-1)!, meta = message(last);
      return { groupId: key, sessionId: meta.sessionId, chatKey: meta.chatKey, cwd: meta.cwd, origin: meta.origin,
        firstAt: new Date(first.ts).toISOString(), lastAt: meta.ts, first: historyExcerpt(clean(first.text, 16000), 0, 120),
        last: historyExcerpt(clean(last.text, 16000), 0, 120), messageCount: group.length, latestAnchor: last.anchor };
    }) };
}
