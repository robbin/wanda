import type { SQLOutputValue, SQLInputValue } from "node:sqlite";
import { redactSecrets } from "../../logger.js";
import { indexIdentifier, type HistoryIndex } from "./history-index.js";
import { cleanHistoryField, type HistoryRow } from "./history.js";

type RecordRow = Record<string, SQLOutputValue>;
function decode(r: RecordRow): HistoryRow {
  const session = r.session_id as string | null;
  return {
    anchor: r.anchor as string, file: r.file as string, offset: Number(r.offset), line: Number(r.line),
    ts: r.source_ts as string, v: Number(r.v) as 1 | 2, id: r.id as string | null ?? undefined,
    origin: r.origin === "legacy" ? undefined : r.origin as HistoryRow["origin"],
    kind: r.kind as HistoryRow["kind"], role: r.role as HistoryRow["role"],
    chatKey: r.chat_key as string, threadId: r.thread_id as number | null ?? undefined,
    sessionId: session ?? undefined, cwd: r.cwd as string | null ?? undefined,
    text: r.text as string, truncated: !!r.truncated,
  };
}
export interface Scope {
  expression?: string; sessionId?: string; excludeSessionId?: string | null; includeInternal?: boolean; after?: number; before?: number;
}
function filter(scope: Scope) {
  const conditions: string[] = [], args: SQLInputValue[] = [];
  if (scope.sessionId) { conditions.push("session_id=?"); args.push(scope.sessionId); }
  if (scope.excludeSessionId) { conditions.push("(session_id IS NULL OR session_id!=?)"); args.push(scope.excludeSessionId); }
  if (!scope.includeInternal) conditions.push("is_internal=0");
  if (scope.after !== undefined) { conditions.push("ts_ms>=?"); args.push(scope.after); }
  if (scope.before !== undefined) { conditions.push("ts_ms<?"); args.push(scope.before); }
  return { conditions, args };
}
const newest = "ts_ms DESC, file DESC, offset DESC";
const physical = "file DESC, offset DESC";
export function* candidates(view: HistoryIndex, terms: string[], scope?: Scope, regex?: RegExp, requireAll = true): Generator<HistoryRow & { score?: number }> {
  const { conditions, args } = filter(scope ?? { includeInternal: true });
  // SQLite lower() is ASCII-only. 'folded' uses the exact same JS lowercasing as the final check.
  // Filter strict matches before hydration. Callers retry with OR only after checking eligibility and redaction.
  if (terms.length && terms.length <= 16 && !terms.some(t => t.includes("\0"))) {
    conditions.push("(" + terms.map(() => "instr(folded,?)>0").join(requireAll ? " AND " : " OR ") + ")");
    args.push(...terms);
  }
  const order = !scope ? physical : scope.sessionId ? newest : "is_scheduled, " + newest;
  const where = conditions.join(" AND ") || "1";
  if (regex) {
    // Avoid materializing two dozen columns for every miss. Only hydrate actual matches.
    const withinBudget = regexBudget();
    const stream = view.db.prepare(`SELECT rowid,text FROM ${view.messages} WHERE ${where} ORDER BY ${order}`);
    const full = view.db.prepare(`SELECT * FROM ${view.messages} WHERE rowid=?`);
    for (const r of stream.iterate(...args)) {
      const text = String(r.text);
      if (!withinBudget(text)) { view.budgetReached = true; break; }
      if (regex.test(redactSecrets(text))) yield decode(full.get(r.rowid!)!);
    }
  } else if (scope?.expression && view.ranking) {
    // BM25 is a tie-breaker for exact matches, never a recall gate (e.g. AI inside OpenAI).
    const fts = view.ranking;
    const sql = `WITH scores AS MATERIALIZED (SELECT rowid AS doc,bm25(${fts}) AS score FROM ${fts} WHERE ${fts} MATCH ?)
      SELECT m.*,s.score FROM ${view.messages} m LEFT JOIN scores s ON m.rowid=s.doc WHERE ${where}`;
    for (const r of view.db.prepare(sql).iterate(scope.expression, ...args)) yield { ...decode(r), score: r.score == null ? undefined : Number(r.score) };
  } else {
    const sql = `SELECT * FROM ${view.messages} WHERE ${where} ORDER BY ${order}`;
    for (const r of view.db.prepare(sql).iterate(...args)) yield decode(r);
  }
}
export function anchors(view: HistoryIndex, anchor: string): HistoryRow[] {
  return view.db.prepare(`SELECT * FROM ${view.messages} WHERE anchor=? LIMIT 2`).all(indexIdentifier(anchor)).map(decode);
}
/** The archive is ordered by source bytes, never SQLite insertion order or message time. */
export function* neighbors(view: HistoryIndex, row: HistoryRow, later: boolean, telegram = false): Generator<HistoryRow> {
  const cmp = later ? ">" : "<", order = later ? "file, offset" : physical;
  const range = `(file,offset) ${cmp} (?,?)`;
  const args: SQLInputValue[] = [row.file, row.offset];
  const edge = view.db.prepare(`SELECT file,offset FROM ${view.barriers} WHERE ${range} ORDER BY ${order} LIMIT 1`).get(...args);
  const conditions = [range];
  if (edge) { conditions.push(`(file,offset) ${later ? "<" : ">"} (?,?)`); args.push(edge.file!, edge.offset!); }
  if (telegram) { conditions.push("file=?"); args.push(row.file); }
  if (row.sessionId) { conditions.push("session_id=?"); args.push(row.sessionId); }
  else { conditions.push("session_id IS NULL AND chat_identity=(SELECT chat_identity FROM " + view.messages + " WHERE file=? AND offset=?)"); args.push(row.file, row.offset); }
  // Ineligible rows of this session must terminate scroll, not disappear in a WHERE clause.
  for (const r of view.db.prepare(`SELECT * FROM ${view.messages} WHERE ${conditions.join(" AND ")} ORDER BY ${order}`).iterate(...args)) {
    yield decode(r);
  }
}

export type Eligibility = Pick<HistoryRow, "ts" | "origin" | "kind" | "anchor" | "sessionId">;
type Position = Pick<HistoryRow, "file" | "offset">;

/** First pass streams just eligibility + position, retaining two keys per requested group.
 * Second pass loads only the two complete previews, including metadata from the actual last row. */
export function sessionEdges(view: HistoryIndex, scope: Scope, limit: number, eligible: (r: Eligibility) => boolean) {
  const { conditions, args } = filter(scope);
  const groups = new Map<string, { first: Position; last: Position; count: number }>();
  const sql = `SELECT anchor,session_id,ts,origin,kind,file,offset FROM ${view.messages} WHERE ${conditions.join(" AND ") || "1"} ORDER BY ${newest}`;
  for (const r of view.db.prepare(sql).iterate(...args)) {
    const row = { anchor: String(r.anchor), sessionId: r.session_id as string | null ?? undefined,
      ts: String(r.ts), origin: r.origin === "legacy" ? undefined : r.origin as HistoryRow["origin"],
      kind: r.kind as HistoryRow["kind"], file: String(r.file), offset: Number(r.offset) };
    if (!eligible(row)) continue;
    const key = row.sessionId ? "session:" + row.sessionId : "unknown:" + row.anchor;
    const group = groups.get(key);
    if (group) { group.first = row; group.count++; }
    else if (groups.size <= limit) groups.set(key, { first: row, last: row, count: 1 });
  }
  const fetch = view.db.prepare(`SELECT * FROM ${view.messages} WHERE file=? AND offset=?`);
  const full = (r: Position) => decode(fetch.get(r.file, r.offset)!);
  return [...groups].map(([key, g]) => ({ key, first: full(g.first), last: full(g.last), count: g.count }));
}

// Independent from both the old scan budget and the read-only overlay budget.
export function regexBudget() {
  let rows = 0, bytes = 0;
  const deadline = performance.now() + 1000;
  return (text: string) => ++rows <= 50_000 && (bytes += Buffer.byteLength(text)) <= 32 * 1024 * 1024 && performance.now() <= deadline;
}
export function telegramField(value: string): string {
  return value.startsWith("\x7f") ? "[credential hidden]" : cleanHistoryField(value);
}
