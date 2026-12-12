import { z } from "zod";
import { redactSecrets } from "../../logger.js";
import { ftsExpression, readHistoryIndex, type HistoryIndex } from "./history-index.js";
import { anchors, candidates, neighbors, regexBudget, sessionEdges, type Eligibility } from "./history-index-query.js";
import { cleanHistoryField, scanHistory, historyExcerpt, redactHistory, safeRegex, type HistoryOptions, type HistoryRow } from "./history.js";

const identifier = z.string().min(1).max(256).refine(s => !/[\p{Cc}\p{Cf}]/u.test(s));
export const historyQuerySchema = z.object({
  sort: z.enum(["recent", "relevance"]).optional(),
  query: z.string().trim().max(512).optional(), sessionId: identifier.optional(),
  anchor: z.string().min(1).max(256).optional(), window: z.number().int().min(0).max(20).optional(),
  limit: z.number().int().min(1).max(20).optional(), after: z.string().max(64).optional(), before: z.string().max(64).optional(),
  includeInternal: z.boolean().optional(), excludeSessionId: identifier.nullable().optional(),
}).strict().refine(q => q.sort !== "relevance" || (!!q.query && !q.query.startsWith("/") && !q.anchor))
  .refine(q => q.anchor ? !!q.sessionId && !q.query && q.limit === undefined : q.window === undefined && (!q.sessionId || !!q.query));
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
const clean = (s: string, limit: number) => Array.from(cleanHistoryField(s)).slice(0, limit).join("");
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
const origin = (row: Eligibility) => row.origin ?? (row.kind === "scheduled" ? "scheduled" : "legacy");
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
  const expression = q.sort === "relevance" ? ftsExpression(q.query!) : undefined;
  const limit = q.limit ?? 8, scope = { ...q, after, before, expression };
  const eligible = (r: Eligibility) => !r.anchor.startsWith("\x7f") && redactHistory(r.anchor) === r.anchor &&
    (!r.sessionId || identifier.safeParse(r.sessionId).success && redactHistory(r.sessionId) === r.sessionId) &&
    (!q.excludeSessionId || r.sessionId !== q.excludeSessionId) &&
    (q.includeInternal || !["memory_consolidation", "review"].includes(origin(r))) &&
    (after === undefined || Date.parse(r.ts) >= after) && (before === undefined || Date.parse(r.ts) < before);
  function run(view?: HistoryIndex): HistoryQueryResult {
    const scan = view ? undefined : scanHistory(options);
    const base = { kind: "ok" as const, budgetReached: scan?.budgetReached ?? false, unavailable: view?.unavailable ?? scan!.unavailable,
      ...(after !== undefined ? { after: new Date(after).toISOString() } : {}),
      ...(before !== undefined ? { before: new Date(before).toISOString() } : {}), scope: "bounded_archive" as const };
    if (q.anchor) {
      const fail = (error: QueryError): HistoryQueryResult => ({ ...base, kind: "error", error });
      const found = view ? anchors(view, q.anchor) : scan!.rows.filter((r): r is HistoryRow => !!r && r.anchor === q.anchor);
      if (found.length > 1) return fail("ambiguous_anchor");
      const anchor = found[0];
      if (!anchor) return fail("anchor_not_found");
      if (!anchor.sessionId || anchor.sessionId !== q.sessionId) return fail("anchor_session_mismatch");
      if (!eligible(anchor)) return fail("anchor_not_found");
      const window = q.window ?? 5;
      function* fromScan(step: number) {
        const rows = scan!.rows;
        for (let i = rows.indexOf(anchor!) + step; i >= 0 && i < rows.length; i += step) {
          const row = rows[i]; if (!row) break;
          if (row.sessionId === q.sessionId) yield row;
        }
      }
      const side = (later: boolean) => {
        const rows: HistoryRow[] = [];
        for (const row of view ? neighbors(view, anchor, later) : fromScan(later ? -1 : 1)) {
          if (!eligible(row)) break;
          rows.push(row); if (rows.length > window) break;
        }
        return rows;
      };
      const older = side(false), later = side(true);
      return { ...base, mode: "scroll" as const, hasMore: older.length > window || later.length > window,
        hasBefore: older.length > window, hasAfter: later.length > window,
        messages: [...older.slice(0, window).reverse(), anchor, ...later.slice(0, window)].map(r => message(r)) };
    }
    if (q.query) {
      const ranked = !!(expression && view?.ranking);
      type Hit = { row: HistoryRow & { score?: number }; at: number; matched: number };
      const strict: Hit[] = [], partial: Hit[] = [];
      const order = (a: Hit, b: Hit) => (q.sessionId ? 0 : Number(scheduled(a.row)) - Number(scheduled(b.row))) ||
        b.matched - a.matched || (a.row.score ?? 0) - (b.row.score ?? 0) || newer(a.row, b.row);
      const keep = (bucket: Hit[], hit: Hit) => {
        bucket.push(hit);
        if (!view || ranked || bucket === partial) bucket.sort(order);
        if (bucket.length > limit + 1) bucket.pop();
      };
      const withinBudget = regexBudget();
      const collect = (requireAll: boolean) => {
        for (const row of view ? candidates(view, terms, scope, regex, requireAll) : scan!.rows) {
          if (!row || (q.sessionId && row.sessionId !== q.sessionId)) continue;
          if (!view && regex && !withinBudget(row.text)) { base.budgetReached = true; break; }
          const text = view ? redactSecrets(row.text) : row.text;
          const lower = regex ? "" : text.toLowerCase();
          const matched = terms.filter(term => lower.includes(term));
          const at = regex ? regex.exec(text)?.index ?? -1 : matched.length === terms.length ? lower.indexOf(terms[0]!) :
            matched.length ? Math.min(...matched.map(term => lower.indexOf(term))) : -1;
          if (at < 0 || !eligible(row)) continue;
          const hit = { row, at, matched: matched.length };
          if (matched.length === terms.length) {
            keep(strict, hit);
            // Indexed stream already visits the entire ordinary bucket before scheduled.
            if (view && !ranked && strict.length > limit) break;
          } else if ((!view || !requireAll) && !strict.length) keep(partial, hit);
        }
      };
      collect(true);
      if (view && terms.length >= 2 && !strict.length) collect(false);
      if (view?.budgetReached) base.budgetReached = true;
      const hits = strict.length ? strict : partial;
      return { ...base, mode: "search" as const, ...(!strict.length && hits.length ? { relaxed: true } : {}),
        hasMore: hits.length > limit, messages: hits.slice(0, limit).map(({ row, at }) => message(row, at, 300)) };
    }
    const groups = view ? sessionEdges(view, scope, limit, eligible) : scanEdges(scan!.rows, eligible);
    return { ...base, mode: "sessions" as const, hasMore: groups.length > limit,
      sessions: groups.slice(0, limit).map(({ key, first, last, count }) => {
        const meta = message(last);
        return { groupId: key, sessionId: meta.sessionId, chatKey: meta.chatKey, cwd: meta.cwd, origin: meta.origin,
          firstAt: new Date(first.ts).toISOString(), lastAt: meta.ts, first: historyExcerpt(clean(first.text, 16000), 0, 120),
          last: historyExcerpt(clean(last.text, 16000), 0, 120), messageCount: count, latestAnchor: last.anchor };
      }) };
  }
  return readHistoryIndex(options, run, undefined, !!expression) ?? run();
}

function scanEdges(rows: Array<HistoryRow | undefined>, eligible: (r: HistoryRow) => boolean) {
  const groups = new Map<string, HistoryRow[]>();
  for (const row of rows) {
    if (!row || !eligible(row)) continue;
    const key = row.sessionId ? "session:" + row.sessionId : "unknown:" + row.anchor;
    const group = groups.get(key) ?? []; group.push(row); groups.set(key, group);
  }
  return [...groups].map(([key, group]) => {
    group.sort(newer);
    return { key, last: group[0]!, first: group.at(-1)!, count: group.length };
  }).sort((a, b) => newer(a.last, b.last));
}
