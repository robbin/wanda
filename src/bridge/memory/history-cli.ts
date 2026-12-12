import { z } from "zod";
import type { HistoryEntry } from "./history.js";
import type { HistoryQuery, HistoryQueryResult } from "./history-query.js";

export const HISTORY_USAGE = "wanda history search <terms> [--session-id ID] [--sort recent|relevance] | scroll --session-id ID --anchor ANCHOR [--window 0..20] | sessions [--limit 1..20] | append [--stdin] [--json] | index [--rebuild]\nOptions: --after ISO|7d --before ISO|24h --include-internal --exclude-session-id ID --include-current --json --env-file PATH";

const appendInputSchema = z.object({
  role: z.enum(["user", "assistant"]),
  kind: z.enum(["message", "partial"]).default("message"),
  origin: z.enum(["interactive", "scheduled", "memory_consolidation", "review", "background"]).default("interactive"),
  chatKey: z.string().regex(/^[A-Za-z0-9._-]{1,32}$/).optional(),
  sessionId: z.string().trim().min(1).max(256).optional(),
  cwd: z.string().trim().min(1).max(2048).optional(),
  expectedDefaultCwd: z.string().trim().min(1).max(2048).optional(),
  text: z.string().max(256 * 1024),
  idempotencyKey: z.string().trim().min(1).max(256).optional(),
}).strict();

export type ParsedHistoryAppendInput = Omit<HistoryEntry, "chatKey"> & {
  chatKey?: string;
  expectedDefaultCwd?: string;
  idempotencyKey?: string;
};

export function parseHistoryAppendPayload(raw: string): ParsedHistoryAppendInput {
  let decoded: unknown;
  try { decoded = JSON.parse(raw); } catch { throw new Error("invalid_payload"); }
  const parsed = appendInputSchema.safeParse(decoded);
  if (!parsed.success) throw new Error("invalid_payload");
  return parsed.data;
}

export function parseHistoryAppendArgs(args: string[]): { json: boolean; envFile?: string } {
  let json = false, envFile: string | undefined;
  const seen = new Set<string>();
  for (let i = 1; i < args.length; i++) {
    const arg = args[i]!;
    if (seen.has(arg)) throw new Error("invalid_arguments");
    seen.add(arg);
    if (arg === "--json") { json = true; continue; }
    if (arg === "--stdin") continue;
    if (arg === "--env-file") {
      const value = args[++i];
      if (!value || value.startsWith("--")) throw new Error("invalid_arguments");
      envFile = value;
      continue;
    }
    throw new Error("invalid_arguments");
  }
  return { json, envFile };
}

export function parseHistoryArgs(args: string[]): { input: HistoryQuery; json: boolean; envFile?: string } {
  const [mode, ...rest] = args;
  if (!["search", "scroll", "sessions"].includes(mode ?? "")) throw new Error("invalid_arguments");
  const input: HistoryQuery = {}, positional: string[] = [], seen = new Set<string>();
  let json = false, envFile: string | undefined;
  const keys = { "--query": "query", "--session-id": "sessionId", "--anchor": "anchor", "--window": "window",
    "--limit": "limit", "--after": "after", "--before": "before", "--exclude-session-id": "excludeSessionId" } as const;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (arg === "--") { positional.push(...rest.slice(i + 1)); break; }
    if (!arg.startsWith("--")) { positional.push(arg); continue; }
    if (seen.has(arg)) throw new Error("invalid_arguments"); seen.add(arg);
    if (arg === "--json") { json = true; continue; }
    if (arg === "--include-internal") { input.includeInternal = true; continue; }
    if (arg === "--include-current") { input.excludeSessionId = null; continue; }
    if (arg === "--sort") {
      const sort = rest[++i];
      if (sort !== "recent" && sort !== "relevance") throw new Error("invalid_arguments");
      input.sort = sort; continue;
    }
    if (arg !== "--env-file" && !Object.hasOwn(keys, arg)) throw new Error("invalid_arguments");
    const value = rest[++i]; if (!value || value.startsWith("--")) throw new Error("invalid_arguments");
    if (arg === "--env-file") { envFile = value; continue; }
    const key = keys[arg as keyof typeof keys];
    if (key === "window" || key === "limit") {
      if (!/^\d+$/.test(value)) throw new Error("invalid_arguments"); input[key] = Number(value);
    } else input[key] = value;
  }
  if (seen.has("--include-current") && seen.has("--exclude-session-id")) throw new Error("invalid_arguments");
  if (mode === "search") {
    if (input.query && positional.length) throw new Error("invalid_arguments");
    input.query ??= positional.join(" ");
    if (!input.query.trim() || input.anchor || input.window !== undefined) throw new Error("invalid_arguments");
  } else if (mode === "scroll") {
    if (positional.length) {
      if (positional.length !== 2 || input.sessionId || input.anchor) throw new Error("invalid_arguments");
      [input.sessionId, input.anchor] = positional;
    }
    if (!input.sessionId || !input.anchor || input.query || input.limit !== undefined) throw new Error("invalid_arguments");
  } else if (positional.length || input.query || input.sessionId || input.anchor || input.window !== undefined) throw new Error("invalid_arguments");
  if (input.sort === "relevance" && (mode !== "search" || input.query!.trim().startsWith("/"))) throw new Error("invalid_arguments");
  return { input, json, envFile };
}
export function formatHistoryResult(result: HistoryQueryResult): string {
  if (result.kind === "error") return "History: " + result.error + (result.budgetReached ? " (search budget reached; result incomplete)" : "");
  const lines = [`History ${result.mode} · bounded archive${result.after ? " · after " + result.after : ""}${result.before ? " · before " + result.before : ""}`];
  if (result.relaxed) lines.push("Relaxed OR match (no exact all-terms match)");
  for (const row of result.messages ?? []) lines.push(`${row.ts} · ${row.chatKey} · ${row.origin} · ${row.role}/${row.kind}\nSession: ${row.sessionId ?? "unknown"}\nAnchor: ${row.anchor}\n${row.text}`);
  for (const row of result.sessions ?? []) lines.push(`${row.firstAt} → ${row.lastAt} · ${row.chatKey} · ${row.origin}\nSession: ${row.sessionId ?? row.groupId} · ${row.messageCount} observed messages\n${row.cwd ?? ""}\nFirst: ${row.first}\nLast: ${row.last}\nAnchor: ${row.latestAnchor}`);
  if (!(result.messages?.length || result.sessions?.length)) lines.push("No matching archived messages/sessions.");
  if (result.mode === "scroll") lines.push(`hasBefore=${result.hasBefore} hasAfter=${result.hasAfter}`);
  if (result.hasMore) lines.push("More results exist; narrow the query or scroll using an anchor.");
  if (result.budgetReached) lines.push("Search budget reached; results and counts are incomplete.");
  if (result.unavailable) lines.push("Some archive paths are missing or unsafe; results may be incomplete.");
  return lines.join("\n\n");
}
