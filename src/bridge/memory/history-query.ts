import { z } from "zod";
import { cleanHistoryField } from "../../core/text-redaction.js";
import { cjkFallbackMinimum, expandCjkFallbackTerms, tokenizeForFts } from "../../core/search-terms.js";
import { EmptyArchive, withHistory, monthName, type HistoryOptions, type HistoryReactionMetadata, type HistoryRow } from "./history-db.js";

const identifier = z.string().min(1).max(256).refine(s => !/[\p{Cc}\p{Cf}]/u.test(s));
export const historyQuerySchema = z.object({
  chatKey: identifier.optional(), month: z.string().regex(monthName).optional(), context: z.boolean().optional(),
  view: z.enum(["sessions", "messages"]).optional(), sort: z.enum(["recent", "relevance"]).optional(),
  query: z.string().trim().max(512).optional(), sessionId: identifier.optional(),
  anchor: z.string().min(1).max(256).optional(), window: z.number().int().min(0).max(20).optional(),
  limit: z.number().int().min(1).max(20).optional(), after: z.string().max(64).optional(), before: z.string().max(64).optional(),
  includeInternal: z.boolean().optional(), excludeSessionId: identifier.nullable().optional(),
}).strict().refine(q => q.sort !== "relevance" || (!!q.query && !q.query.startsWith("/") && !q.anchor))
  .refine(q => {
    if (q.view !== undefined) return q.query === undefined && !q.anchor && q.window === undefined && (q.view === "messages" || !q.sessionId);
    return q.anchor ? !!q.sessionId && !q.query && q.limit === undefined : q.window === undefined && (!q.sessionId || !!q.query);
  });
export type HistoryQuery = z.infer<typeof historyQuerySchema>;
export type QueryError = "invalid_arguments" | "invalid_regex" | "invalid_time" | "disabled" | "anchor_not_found" | "anchor_session_mismatch" | "ambiguous_anchor";
export interface QueryMessage extends HistoryReactionMetadata {
  anchor: string; threadId?: number; neighbor?: QueryMessage; ts: string; sessionId?: string; chatKey: string; cwd?: string;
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
  oversizedGroupTs?: string;
  scope: "bounded_archive"; // Counts/edges describe the scanned, filtered archive, never a full ACP transcript.
};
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

function safeRegex(pattern: string): boolean {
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
      if (ch === "*" || ch === "+" || previous === ")" || previous === "quantifier") return false;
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

export { expandCjkFallbackTerms };

export function historyExcerpt(text: string, offset: number, length: number): string {
  const chars = Array.from(text), at = Array.from(text.slice(0, offset)).length;
  const start = Math.max(0, Math.min(at - Math.floor(length / 3), chars.length - length));
  return (start ? "…" : "") + chars.slice(start, start + length).join("") + (start + length < chars.length ? "…" : "");
}

function message(row: HistoryRow, at = 0, size = 800): QueryMessage {
  const text = row.reactionOnly && row.reaction ? row.reaction : historyExcerpt(cleanHistoryField(row.text), at, size);
  return { anchor: row.anchor, ts: row.ts, sessionId: row.sessionId, chatKey: row.chatKey, threadId: row.threadId,
    cwd: row.cwd, role: row.role, kind: row.kind, origin: row.origin ?? (row.kind === "scheduled" ? "scheduled" : "legacy"),
    text, truncated: !!row.truncated || text !== row.text,
    ...(row.reaction && { reaction: row.reaction }), ...(row.reactionOnly && { reactionOnly: true }),
    ...(row.reactionTarget && { reactionTarget: row.reactionTarget }) };
}
const decode = (r: { [key: string]: unknown }) => JSON.parse(String(r.body)) as HistoryRow;
const newest = "ts DESC,filename DESC,line DESC";
const oldest = "ts,filename,line";

/** The third argument is a local-only review window, never supplied by an MCP caller. */
export function queryHistory(options: HistoryOptions, input: unknown, review?: {
  since?: string; excludeKinds?: ("partial" | "async")[];
  minEvents?: number; minUserMessages?: number; waitBefore?: string;
}): HistoryQueryResult {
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
    if (!match || !match[1] || Array.from(match[1]).length > 120 || !safeRegex(match[1])) return { kind: "error", error: "invalid_regex" };
    try { regex = new RegExp(match[1], "iu"); } catch { return { kind: "error", error: "invalid_regex" }; }
  } else if (q.query) {
    terms = [...new Set(q.query.normalize("NFKC").toLowerCase().split(/\s+/u))];
    if (terms.length > 16) return { kind: "error", error: "invalid_arguments" };
  }

  const limit = q.limit ?? 8, where: string[] = ["1"], args: string[] = [];
  const filter = (condition: string, value?: string) => { if (value !== undefined) { where.push(condition); args.push(value); } };
  filter("sessionId=?", q.sessionId); filter("chatKey=?", q.chatKey);
  filter("sessionId IS NOT ?", q.excludeSessionId ?? undefined);
  filter("filename=?", q.month && q.month + ".jsonl");
  if (!q.includeInternal) where.push("origin NOT IN ('memory_consolidation','review')");
  const base = { kind: "ok" as const, budgetReached: false, unavailable: false, scope: "bounded_archive" as const,
    after: after === undefined ? undefined : new Date(after).toISOString(),
    before: before === undefined ? undefined : new Date(before).toISOString() };
  filter("ts>=?", base.after); filter("ts<?", base.before);
  const scope = where.join(" AND ");
  try {
    return withHistory<HistoryQueryResult>(options, (db, unavailable): HistoryQueryResult => {
      base.unavailable = unavailable;
      if (review) {
        const excluded = ["scheduled", ...(review.excludeKinds ?? [])];
        const condition = `origin='interactive' AND ts>? AND kind NOT IN (${excluded.map(() => "?")})`;
        const params = [review.since ?? "", ...excluded];
        // Probe the indexed backlog, not just the first prompt-sized page. Never count the entire archive.
        const enough = (minimum = 0, user = false) => minimum <= 0 || !!db.prepare(
          `SELECT 1 FROM messages WHERE ${condition}${user ? " AND role='user'" : ""} LIMIT 1 OFFSET ?`
        ).get(...params, minimum - 1);
        if ((!enough(review.minEvents) || !enough(review.minUserMessages, true)) &&
            !(review.waitBefore && db.prepare(`SELECT 1 FROM messages WHERE ${condition} AND role='user' AND ts<=? LIMIT 1`)
              .get(...params, review.waitBefore))) {
          return { ...base, mode: "search" as const, messages: [], hasMore: false };
        }
        const rows = db.prepare(`SELECT body FROM messages WHERE ${condition} ORDER BY ${oldest} LIMIT 81`).all(...params).map(decode);
        // Never advance a timestamp-only cursor halfway through a group of simultaneous messages.
        const next = rows[80]?.ts;
        if (next) while (rows.at(-1)?.ts === next) rows.pop();
        return { ...base, mode: "search" as const, messages: rows.map(r => message(r, 0, 16000)), hasMore: !!next,
          ...(next && !rows.length ? { oversizedGroupTs: next } : {}) };
      }
      if (q.anchor) {
        const found = db.prepare("SELECT body FROM messages WHERE anchor=? LIMIT 2").all(q.anchor);
        if (found.length > 1) return { kind: "error", error: "ambiguous_anchor" };
        if (found.length && decode(found[0]!).sessionId !== q.sessionId) return { kind: "error", error: "anchor_session_mismatch" };
        const hit = db.prepare(`SELECT body FROM messages WHERE anchor=? AND ${scope}`).get(q.anchor, ...args);
        if (!hit) return { kind: "error", error: "anchor_not_found" };
        const row = decode(hit), width = q.window ?? 5;
        const side = (later: boolean) => db.prepare(`SELECT body FROM messages WHERE ${scope} AND chatKey=?
          AND (ts,filename,line) ${later ? ">" : "<"} (?,?,?) ORDER BY ${later ? oldest : newest} LIMIT ?`)
          .all(...args, row.chatKey, row.ts, row.file, row.line, width + 1).map(decode);
        const prev = side(false), next = side(true);
        return { ...base, mode: "scroll" as const, hasBefore: prev.length > width, hasAfter: next.length > width,
          hasMore: prev.length > width || next.length > width,
          messages: [...prev.slice(0, width).reverse(), row, ...next.slice(0, width)].map(r => message(r)) };
      }
      if (!q.query && q.view !== "messages") {
        const rows = db.prepare(`WITH edges AS (
          SELECT COALESCE('session:'||sessionId,'unknown:'||anchor) AS key,
            first_value(id) OVER w AS first, last_value(id) OVER w AS last, count(*) OVER w AS n
          FROM messages WHERE ${scope} WINDOW w AS (PARTITION BY sessionId,chatKey,CASE WHEN sessionId IS NULL THEN anchor END
            ORDER BY ${oldest} ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING))
          SELECT a.body,b.body AS latest,key,n FROM (SELECT DISTINCT * FROM edges)
            JOIN messages a ON a.id=first JOIN messages b ON b.id=last
          ORDER BY b.ts DESC,b.filename DESC,b.line DESC LIMIT ?`).all(...args, limit + 1);
        return { ...base, mode: "sessions" as const, hasMore: rows.length > limit, sessions: rows.slice(0, limit).map(r => {
          const first = message(decode(r), 0, 120), last = message(decode({ body: r.latest }), 0, 120);
          return { groupId: String(r.key), sessionId: last.sessionId, chatKey: last.chatKey, cwd: last.cwd, origin: last.origin,
            firstAt: first.ts, lastAt: last.ts, first: first.text, last: last.text, messageCount: Number(r.n), latestAnchor: last.anchor };
        }) };
      }
      function resultMessage(row: HistoryRow, at = 0, size = 800) {
        const hit = message(row, at, size);
        if (q.context && row.kind === "message") {
          const user = row.role === "user";
          const adjacent = db.prepare(`SELECT body FROM messages WHERE ${scope} AND sessionId IS ? AND chatKey=?
            AND (ts,filename,line) ${user ? ">" : "<"} (?,?,?) ORDER BY ${user ? oldest : newest} LIMIT 1`)
            .get(...args, row.sessionId ?? null, row.chatKey, row.ts, row.file, row.line);
          const pair = adjacent && decode(adjacent);
          if (pair && pair.threadId === row.threadId && pair.kind === "message" && pair.role !== row.role && pair.origin === row.origin)
            hit.neighbor = message(pair, 0, 240);
        }
        return hit;
      }
      if (!q.query) {
        const rows = db.prepare(`SELECT body FROM messages WHERE ${scope} ORDER BY ${newest} LIMIT ?`).all(...args, limit + 1);
        return { ...base, mode: "search" as const, hasMore: rows.length > limit,
          messages: rows.slice(0, limit).map(r => resultMessage(decode(r))) };
      }
      const tokens = q.sort === "relevance" ? [...new Set(tokenizeForFts(q.query))] : [];
      const priority = q.sessionId ? "" : "(origin='scheduled' OR kind='scheduled'),";
      const hits: QueryMessage[] = [];
      function collect(words: string[], minimum: number, relaxed: boolean, rankTerms = tokens) {
        // FTS ranks token matches, but token boundaries must not decide membership.
        // Literal substrings (including inside words) share one predicate for both sorts.
        const ranked = q.sort === "relevance" && rankTerms.length > 0;
        // Flattening this join makes SQLite run MATCH once per candidate. Compute
        // scores once, still keeping every literal substring hit via the LEFT JOIN.
        const ranks = ranked ? "WITH scores AS MATERIALIZED (SELECT rowid AS mid,rank AS score FROM messages_fts WHERE messages_fts MATCH ?)" : "";
        const source = ranked ? "messages LEFT JOIN scores ON mid=messages.id" : "messages";
        const score = words.map(() => "(instr(normalized,?)>0)").join("+") || "0";
        const order = priority + (relaxed ? "coverage DESC," : "") + (ranked ? "coalesce(score,0)," : "") + newest;
        const values = [...words, ...args];
        if (ranked) values.unshift(rankTerms.map(t => '"' + t.replaceAll('"', '""') + '"*').join(" OR "));
        const statement = db.prepare(`${ranks} SELECT body, ${score} AS coverage FROM ${source}
          WHERE ${scope} AND coverage>=${minimum} ORDER BY ${order}${regex ? "" : " LIMIT " + (limit + 1)}`);
        let remaining = 8 * 1024 * 1024;
        for (const item of statement.iterate(...values)) {
          const row = decode(item);
          if (regex && (remaining -= row.text.length) < 0) { base.budgetReached = true; break; }
          const lower = row.text.normalize("NFKC").toLowerCase();
          const positions = words.map(t => lower.indexOf(t)).filter(n => n >= 0);
          if (regex ? !regex.test(row.text) : positions.length < minimum) continue;
          hits.push(resultMessage(row, regex ? row.text.search(regex) : Math.min(...positions), 300));
          if (hits.length > limit) break;
        }
      }
      collect(terms, terms.length, false);
      let relaxed = false;
      if (!hits.length && !regex) {
        if (terms.length > 1) collect(terms, 1, true);
        // A repeated space-separated term may have collapsed to one. Keep paths and identifiers literal too.
        else if (!/[\s/\\_]/u.test(q.query)) {
          const fallback = expandCjkFallbackTerms(q.query);
          if (fallback.length) collect(fallback, cjkFallbackMinimum(fallback.length), true, fallback);
        }
        relaxed = hits.length > 0;
      }
      return { ...base, mode: "search" as const, ...(relaxed ? { relaxed: true } : {}),
        hasMore: hits.length > limit, messages: hits.slice(0, limit) };
    });
  } catch (e) {
    if (e instanceof EmptyArchive && q.anchor) return { kind: "error", error: "anchor_not_found" };
    return { ...base, unavailable: !(e instanceof EmptyArchive), hasMore: false, ...(review || q.query || q.anchor || q.view === "messages"
      ? { mode: q.anchor ? "scroll" as const : "search" as const, messages: [] } : { mode: "sessions" as const, sessions: [] }) };
  }
}
