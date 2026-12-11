import { dirname, resolve } from "node:path";
import { z } from "zod";
import { canonicalPath } from "../../config.js";
import { log, redact } from "../../logger.js";
import { redactHistory } from "../memory/history.js";
import { optionalStat, readSafe, writePrivateJson } from "../secure-json-file.js";

export const CRON_BROADCASTS_FILENAME = "cron-broadcasts.json";
export const MAX_CRON_BROADCASTS_BYTES = 256 * 1024;
export const MAX_CRON_BROADCAST_MESSAGES = 200;
export const CRON_BROADCAST_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_CRON_BROADCAST_SUMMARY_BYTES = 2048;
export const MAX_CRON_MIRROR_SUMMARY_BYTES = 1500;
export const MAX_CRON_MIRRORS_PER_CHAT = 3;
export const MAX_CRON_MIRROR_CHATS = 100;
export const CRON_MIRROR_TTL_MS = 24 * 60 * 60 * 1000;
export interface CronMirrorEntry { jobId: string; jobName: string; runId: string; cwd: string; deliveredAt: string; summary: string }
export interface CronBroadcastMessage extends CronMirrorEntry { chatKey: string; messageId: number }
export type CronBroadcastInput = CronMirrorEntry & { chatKey: string; messageId?: number; messageIds?: number[] };
type State = { version: 1; messages: CronBroadcastMessage[]; mirrors: Record<string, CronMirrorEntry[]> };
const empty = (): State => ({ version: 1, messages: [], mirrors: {} });
const safeKey = (value: string) => !/\s/.test(value);
const id = z.string().regex(/^[a-z0-9](?:[a-z0-9_-]{0,46}[a-z0-9])?$/).refine(safeKey);
const chat = z.string().regex(/^-?\d+(?::\d+)?$/).max(64).refine(safeKey);
const controls = (value: string) => value.toWellFormed().replace(/(?![\n\t])[\p{Cc}\p{Cf}\u034f\u2028\u2029]/gu, "");
function summary(value: string, limit: number): string {
  // Clean and redact the full source before clipping, including obfuscated credentials.
  const sanitized = controls(redact(redactHistory(controls(value))))
    .replace(/(^|[\s"'(\[=:])(?:~\/|\/|[A-Za-z]:\\)[^\s"'<>)\]]+/g, "$1[path hidden]");
  let result = "", bytes = 0;
  for (const char of sanitized) { const size = Buffer.byteLength(char); if (bytes + size > limit) break; result += char; bytes += size; }
  return result;
}
const fields = {
  jobId: id, jobName: z.string().min(1).max(80).refine(value => controls(value) === value),
  runId: z.string().length(16).regex(/^[a-f0-9]{16}$/), cwd: z.string().min(1).max(4096).refine(value => controls(value) === value),
  deliveredAt: z.string().datetime({ offset: true }),
};
const summarySchema = (limit: number) => z.string().refine(value => Buffer.byteLength(value) <= limit && summary(value, limit) === value);
const mirrorSchema = z.object({ ...fields, summary: summarySchema(MAX_CRON_MIRROR_SUMMARY_BYTES) }).strict();
const messageSchema = z.object({ ...fields, summary: summarySchema(MAX_CRON_BROADCAST_SUMMARY_BYTES),
  chatKey: chat, messageId: z.number().int().positive().safe() }).strict();
const schema = z.object({ version: z.literal(1), messages: z.array(messageSchema).max(MAX_CRON_BROADCAST_MESSAGES),
  mirrors: z.record(chat, z.array(mirrorSchema).min(1).max(MAX_CRON_MIRRORS_PER_CHAT)),
}).strict().refine(value => Object.keys(value.mirrors).length <= MAX_CRON_MIRROR_CHATS &&
  new Set(value.messages.map(m => `${m.chatKey}/${m.messageId}`)).size === value.messages.length &&
  Object.values(value.mirrors).every(entries => new Set(entries.map(e => e.runId)).size === entries.length));

export class CronBroadcastStore {
  readonly file: string;
  private state: State = empty();
  private writable = true;
  private activeIds?: Set<string>;
  constructor(stateFile: string, private now: () => number = Date.now) {
    this.file = resolve(dirname(stateFile), CRON_BROADCASTS_FILENAME);
    try { if (canonicalPath(this.file) === canonicalPath(stateFile)) throw new Error("state_collision"); this.refresh(); }
    catch { this.invalid(); }
  }
  private invalid(): void { if (this.writable) log("cron_broadcast_state_invalid"); this.writable = false; this.state = empty(); }
  private refresh(): boolean {
    if (!this.writable) return false;
    try { this.state = optionalStat(this.file) ? schema.parse(JSON.parse(readSafe(this.file, MAX_CRON_BROADCASTS_BYTES).data.toString("utf8"))) : empty(); return true; }
    catch { this.invalid(); return false; }
  }
  isWritable(): boolean { return this.refresh(); }
  private live(entry: CronMirrorEntry, ttl: number): boolean {
    return Date.parse(entry.deliveredAt) > this.now() - ttl && (!this.activeIds || this.activeIds.has(entry.jobId));
  }
  private clean(state: State): State {
    const order = (a: CronMirrorEntry, b: CronMirrorEntry) => Date.parse(a.deliveredAt) - Date.parse(b.deliveredAt);
    const messages = state.messages.filter(e => this.live(e, CRON_BROADCAST_TTL_MS)).sort(order).slice(-MAX_CRON_BROADCAST_MESSAGES);
    const chats = Object.entries(state.mirrors).map(([key, entries]) => [key,
      entries.filter(e => this.live(e, CRON_MIRROR_TTL_MS)).sort(order).slice(-MAX_CRON_MIRRORS_PER_CHAT)] as const)
      .filter(([, entries]) => entries.length).sort((a, b) => order(a[1].at(-1)!, b[1].at(-1)!)).slice(-MAX_CRON_MIRROR_CHATS);
    const next: State = { version: 1, messages, mirrors: Object.fromEntries(chats) };
    // A shared byte ceiling: evict the oldest entry across both queues, not arbitrary chats.
    while (Buffer.byteLength(JSON.stringify(next) + "\n") > MAX_CRON_BROADCASTS_BYTES) {
      let oldestChat: string | undefined;
      for (const key of Object.keys(next.mirrors)) if (oldestChat === undefined || order(next.mirrors[key]![0]!, next.mirrors[oldestChat]![0]!) < 0) oldestChat = key;
      if (next.messages.length && (oldestChat === undefined || order(next.messages[0]!, next.mirrors[oldestChat]![0]!) <= 0)) next.messages.shift();
      else if (oldestChat !== undefined) {
        next.mirrors[oldestChat]!.shift(); if (!next.mirrors[oldestChat]!.length) delete next.mirrors[oldestChat];
      } else break;
    }
    return next;
  }
  recordBroadcast(entry: CronBroadcastInput): boolean {
    if (!this.refresh() || !entry || !chat.safeParse(entry.chatKey).success || typeof entry.summary !== "string") return false;
    if (entry.messageIds !== undefined && !Array.isArray(entry.messageIds)) return false;
    const ids = [...(entry.messageId === undefined ? [] : [entry.messageId]), ...(entry.messageIds ?? [])];
    if (!ids.length || !ids.every(id => Number.isSafeInteger(id) && id > 0)) return false;
    const { messageId: _one, messageIds: _many, ...base } = entry;
    const parsed = messageSchema.safeParse({ ...base, messageId: ids[0], summary: summary(entry.summary, MAX_CRON_BROADCAST_SUMMARY_BYTES) });
    if (!parsed.success || !this.live(parsed.data, CRON_BROADCAST_TTL_MS)) return false;
    const next = this.clean(structuredClone(this.state)), unique = new Set(ids);
    next.messages = next.messages.filter(m => m.chatKey !== entry.chatKey || !unique.has(m.messageId));
    for (const messageId of unique) next.messages.push({ ...parsed.data, messageId });
    return this.persist(this.clean(next));
  }
  lookupReply(chatKey: string, messageId: number): CronBroadcastMessage | undefined {
    this.prune();
    const message = this.state.messages.find(m => m.chatKey === chatKey && m.messageId === messageId);
    return message ? { ...message } : undefined;
  }
  enqueueMirror(chatKey: string, entry: CronMirrorEntry): boolean {
    if (!this.refresh() || !chat.safeParse(chatKey).success || !entry || typeof entry.summary !== "string") return false;
    const parsed = mirrorSchema.safeParse({ ...entry, summary: summary(entry.summary, MAX_CRON_MIRROR_SUMMARY_BYTES) });
    if (!parsed.success || !this.live(parsed.data, CRON_MIRROR_TTL_MS)) return false;
    const next = this.clean(structuredClone(this.state));
    const entries = Object.hasOwn(next.mirrors, chatKey) ? next.mirrors[chatKey]! : [];
    // A repeated delivery of the same run does not create another unread item or extend its TTL.
    if (!entries.some(e => e.runId === entry.runId)) entries.push(parsed.data);
    next.mirrors[chatKey] = entries;
    return this.persist(this.clean(next));
  }
  consumeMirrors(chatKey: string, excludeRunId?: string): CronMirrorEntry[] {
    if (!this.refresh() || !chat.safeParse(chatKey).success) return [];
    const next = this.clean(structuredClone(this.state));
    const entries = Object.hasOwn(next.mirrors, chatKey) ? next.mirrors[chatKey]! : [];
    delete next.mirrors[chatKey];
    // Empty ordinary input must not create/rewrite a state file. Still persist TTL pruning.
    if (JSON.stringify(next) === JSON.stringify(this.state)) return [];
    // Deliver only after deletion is durable; persistence failure must not replay unread context.
    if (!this.persist(next)) return [];
    return entries.filter(e => e.runId !== excludeRunId).map(e => ({ ...e }));
  }
  clearChat(chatKey: string): boolean {
    if (!this.refresh() || !chat.safeParse(chatKey).success) return false;
    const next = this.clean(structuredClone(this.state));
    next.messages = next.messages.filter(m => m.chatKey !== chatKey); delete next.mirrors[chatKey];
    return JSON.stringify(next) === JSON.stringify(this.state) || this.persist(next);
  }
  prune(activeIds?: Set<string>): void {
    if (activeIds) this.activeIds = new Set(activeIds);
    if (!this.refresh()) return;
    const next = this.clean(structuredClone(this.state));
    if (JSON.stringify(next) !== JSON.stringify(this.state)) this.persist(next);
  }
  private persist(next: State): boolean {
    if (!this.writable) return false;
    try {
      schema.parse(next);
      const data = JSON.stringify(next) + "\n";
      if (Buffer.byteLength(data) > MAX_CRON_BROADCASTS_BYTES) return false;
      const current = optionalStat(this.file) ? readSafe(this.file, MAX_CRON_BROADCASTS_BYTES) : undefined;
      if (current) schema.parse(JSON.parse(current.data.toString("utf8")));
      writePrivateJson(this.file, data, { stat: current?.stat }); this.state = next; return true;
    } catch { this.invalid(); return false; }
  }
}
