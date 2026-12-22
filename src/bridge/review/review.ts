import { createHash, randomBytes } from "node:crypto";
import { dirname, resolve } from "node:path";
import { z } from "zod";
import { authenticationRequired, BackendRpcError, type AgentBackendKind } from "../../backend/types.js";
import { acquireLock, LockError } from "../../core/file-lock.js";
import { PrivateJsonStore } from "../../core/safe-fs.js";
import { canonicalPath, within } from "../../core/paths.js";
import { queryHistory, type QueryMessage } from "../memory/history-query.js";
import type { MemoryOptions } from "../memory/memory.js";
import { listTopicMemories } from "../memory/topics.js";
import { matchesLockedMemory, memoryRead, memoryWrite, type MemoryReadResult } from "../memory/store.js";
import { findExpiredMemoryEntries, promptFor } from "./anti-entropy.js";
import { candidate, stateSchema, fitEvents, parseResponse, dropDuplicateAdds, previewProposals,
  type Candidate, type State, type ReviewResult } from "./planner.js";
import { scheduleReview, type AutoConfig, type AutoReviewOptions, type Schedule } from "./scheduler.js";

export type { ReviewProposal, ReviewResult } from "./planner.js";
export type { AutoReviewOptions } from "./scheduler.js";

export interface ReviewServiceOptions extends MemoryOptions {
  historyArchiveEnabled?: boolean;
  agentBackend?: AgentBackendKind;
  includeTopics?: boolean;
  includeExpired?: boolean;
  maxPromptBytes?: number;
  maxProposals?: number;
  extraRules?: string;
  proposalTtlDays?: number;
  maxPending?: number;
  replaceStaleSameTarget?: boolean;
  excludeHistoryKinds?: ("partial" | "async")[];
  /** Automatic runs default to 3. Set explicitly to manage manual retries too. */
  maxFailureAttempts?: number;
}
/** referenceStart is the string offset of quoted JSON, not a byte count or part of the review rules. */
export type RunPrompt = (prompt: string, signal: AbortSignal, referenceStart?: number) => Promise<string>;
const error = (error: string): ReviewResult => ({ kind: "error", error });
const failed = (e: unknown) => error(e instanceof LockError && e.reason === "occupied" ? "busy" : "state_invalid");
// On the first write after upgrade, retain the last interactive timestamp and still-live
// proposals. The old companion file is never rewritten or consulted once state is current.
function schemaFor(dir: string, now: Date) {
  const legacy = z.strictObject({ version: z.literal(1), files: z.record(z.string(), z.unknown()),
    context: z.array(z.object({ ts: z.string().datetime({ offset: true }) })).max(2) });
  return z.union([stateSchema, legacy.transform(old => {
    const rows = z.object({ version: z.literal(1), proposals: z.array(z.object({
      status: z.string(), expiresAt: z.string(), proposalId: z.string(), baseMemoryHash: z.string(),
    }).passthrough()) });
    const previous = new PrivateJsonStore(resolve(dir, "review-proposals.json"), rows, 8 * 1024 * 1024).read();
    const ts = old.context.at(-1)?.ts;
    return stateSchema.parse({ version: 1, lastReviewedTs: ts && new Date(ts).toISOString(),
      pending: previous?.proposals.filter(p => p.status === "pending" && Date.parse(p.expiresAt) > now.getTime())
        .map(p => ({ ...candidate.strip().parse(p), proposalId: p.proposalId.slice(0, 8), expectedVersion: p.baseMemoryHash })) ?? [] });
  })]);
}

const DAY = 86_400_000;
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
// Zod canonicalizes property order. Never retain rejected content or evidence in the ledger.
const fingerprint = ({ topic, operation }: Candidate) =>
  hash([topic ?? "", operation.op === "batch" ? operation.operations : [operation]]);

export class ReviewService {
  private readonly dir: string;
  readonly options: ReviewServiceOptions;
  constructor(options: ReviewServiceOptions, private readonly runPrompt?: RunPrompt, private readonly now = () => new Date()) {
    const { defaultCwd, allowedRoots, stateFile, agentBackend, historyArchiveEnabled, wandaHome, sharedContextEnabled,
      rosterEnabled, knowledgeRoot, knowledgeInbox, knowledgeSkills, includeTopics, includeExpired, maxPromptBytes, maxProposals, extraRules,
      proposalTtlDays, maxPending, replaceStaleSameTarget, excludeHistoryKinds, maxFailureAttempts } = options;
    this.options = { defaultCwd, allowedRoots, stateFile, agentBackend, historyArchiveEnabled, wandaHome, sharedContextEnabled,
      rosterEnabled, knowledgeRoot, knowledgeInbox, knowledgeSkills, includeTopics, includeExpired, maxPromptBytes, maxProposals, extraRules,
      proposalTtlDays, maxPending, replaceStaleSameTarget, excludeHistoryKinds, maxFailureAttempts };
    this.dir = dirname(resolve(options.stateFile));
    for (const [value, max] of [[options.maxPending, 500], [options.maxProposals, 8], [options.maxPromptBytes, 128 * 1024],
      [options.maxFailureAttempts, Number.MAX_SAFE_INTEGER]] as const) {
      if (value !== undefined && (!Number.isSafeInteger(value) || value < 1 || value > max)) throw new RangeError("invalid_review_limit");
    }
    if (options.proposalTtlDays !== undefined && !(options.proposalTtlDays > 0 && options.proposalTtlDays <= 36500))
      throw new RangeError("invalid_review_ttl");
  }

  private open() {
    const path = resolve(this.dir, "review-state.json");
    if (within(canonicalPath(this.dir), canonicalPath(this.options.defaultCwd)) ||
        [path, resolve(this.dir, "review.lock")].includes(canonicalPath(this.options.stateFile))) throw new Error();
    const store = new PrivateJsonStore<State>(path, schemaFor(this.dir, this.now()), 4 * 1024 * 1024);
    const state = store.read() ?? { version: 1, pending: [] } as State;
    return { store, state };
  }

  private filter(state: State, validOnly = false) {
    const now = this.now().getTime(), versions = new Map<string, string | undefined>();
    const pending = state.pending.filter(p => {
      if (p.expiresAt && Date.parse(p.expiresAt) <= now) return false;
      if (!validOnly && !this.options.replaceStaleSameTarget) return true;
      const key = p.topic ?? "";
      if (!versions.has(key)) {
        const current = memoryRead(this.options, p.topic);
        versions.set(key, current.kind === "ok" ? current.version : undefined);
      }
      // A temporary read failure is not evidence of a stale version.
      const version = versions.get(key);
      return version === undefined ? !validOnly : version === p.expectedVersion;
    });
    const rejected = state.rejected?.filter(r => Date.parse(r.expiresAt) > now);
    const dirty = pending.length !== state.pending.length || rejected?.length !== state.rejected?.length;
    return { pending, rejected, dirty };
  }

  // Only callers holding review.lock may persist maintenance, including on early returns.
  private openLocked() {
    const { store, state } = this.open();
    const { pending, rejected, dirty } = this.filter(state);
    if (dirty) {
      state.pending = pending;
      state.rejected = rejected;
      if (store.write(state).uncertain) throw new Error("state_invalid");
    }
    return { store, state };
  }

  list(): ReviewResult {
    let lock;
    try {
      const { state } = this.open();
      const { pending, dirty } = this.filter(state);
      if (!dirty) return { kind: "ok", proposals: pending };
      // Keep lists available during model I/O. Never write back an unlocked snapshot.
      try { lock = acquireLock(resolve(this.dir, "review.lock")); }
      catch (e) {
        if (e instanceof LockError && e.reason === "occupied") return { kind: "ok", proposals: pending };
        throw e;
      }
      return { kind: "ok", proposals: this.openLocked().state.pending };
    } catch (e) { return failed(e); }
    finally { lock?.release(); }
  }
  listValid(): ReviewResult {
    const result = this.list();
    if (result.kind === "error") return result;
    return { kind: "ok", proposals: this.filter({ version: 1, pending: result.proposals! }, true).pending };
  }
  show(id: string): ReviewResult {
    const result = this.list();
    if (result.kind === "error") return result;
    const proposal = result.proposals?.find(p => p.proposalId === id);
    return proposal ? { kind: "ok", proposal } : error("missing");
  }
  approve(id: string) { return id ? this.decide(id, true) : error("missing"); }
  reject(id: string) { return id ? this.decide(id, false) : error("missing"); }
  rejectAll(ids?: string[]) { return this.decide(undefined, false, ids); }
  private decide(id: string | undefined, approve: boolean, ids?: string[]): ReviewResult {
    let lock, applied = false;
    try {
      lock = acquireLock(resolve(this.dir, "review.lock"));
      const { store, state } = this.openLocked();
      const selected = state.pending.filter(p => id !== undefined ? p.proposalId === id : !ids || ids.includes(p.proposalId));
      if (!selected.length && (id !== undefined || ids)) return error("missing");
      if (approve) {
        const p = selected[0]!;
        const result = memoryWrite(this.options, { ...p.operation, expectedVersion: p.expectedVersion, topic: p.topic });
        if (result.kind === "error") return error(result.error);
        applied = true;
        if (this.options.replaceStaleSameTarget)
          state.pending = state.pending.filter(other => other.topic !== p.topic || other.expectedVersion !== p.expectedVersion);
      } else if (selected.length) {
        const expiresAt = new Date(this.now().getTime() + 30 * DAY).toISOString();
        const hashes = new Set(selected.map(fingerprint));
        state.rejected = [...(state.rejected ?? []).filter(r => !hashes.has(r.fingerprint)),
          ...Array.from(hashes, fingerprint => ({ fingerprint, expiresAt }))].slice(-500);
      }
      state.pending = state.pending.filter(p => !selected.includes(p));
      if (store.write(state).uncertain) return error("approval_uncertain");
      return { kind: "ok", rejected: approve ? 0 : selected.length };
    } catch (e) { return applied ? error("approval_uncertain") : failed(e); }
    finally { lock?.release(); }
  }

  async run({ signal, onProgress, auto }: {
    signal?: AbortSignal;
    onProgress?: (info: { stage: "analyzing"; events: number; expired: number }) => void;
    auto?: Schedule;
  } = {}): Promise<ReviewResult> {
    if (this.options.historyArchiveEnabled === false) return error("disabled");
    let lock: ReturnType<typeof acquireLock> | undefined, memoryLock;
    try {
      const held = acquireLock(resolve(this.dir, "review.lock"));
      lock = held;
      const { state, store } = this.openLocked(), now = this.now(), today = now.toISOString().slice(0, 10);
      const save = () => {
        held.verify();
        if (store.write(state).uncertain) throw new Error("state_invalid");
      };
      const managed = !!auto || this.options.maxFailureAttempts !== undefined;
      const limit = this.options.maxPending ?? 500;
      if (state.pending.length >= limit) return error("pending_full");
      const count = state.auto?.lastAttemptAt.startsWith(today) ? state.auto.count : 0;
      if (auto) {
        const interval = auto.reviewAutoIntervalMinutes * 60000;
        const attempts = state.failure?.transient ? state.failure.attempts : 0;
        const delay = Math.max(interval, Math.min(DAY, interval * 2 ** Math.max(0, attempts - 1)));
        if (count >= auto.reviewAutoMaxRunsPerDay || (state.auto && now.getTime() - Date.parse(state.auto.lastAttemptAt) < delay))
          return { kind: "ok", noNew: true };
      }

      // Quarantine moves only the unattended scan boundary. A manual retry can still
      // inspect the failed window until a successful later run commits a newer cursor.
      const since = managed && state.quarantined && state.quarantined.through > (state.lastReviewedTs ?? "")
        ? state.quarantined.through : state.lastReviewedTs;
      const history = queryHistory(this.options, {}, {
        since, excludeKinds: this.options.excludeHistoryKinds,
        minEvents: auto?.minEvents, minUserMessages: auto?.minUserMessages,
        waitBefore: auto?.maxWaitDays === undefined ? undefined : new Date(now.getTime() - auto.maxWaitDays * DAY).toISOString(),
      });
      if (history.kind === "error" || history.unavailable) return error("history_invalid");
      const events = history.messages!;
      const core = memoryRead(this.options);
      if (core.kind === "error" || core.warnings?.length || core.truncated)
        return { kind: "error", error: "memory_invalid",
          reason: core.kind === "error" ? "unreadable" : core.warnings?.length ? "unsafe_content" : "oversized" };
      const targets = new Map<string, MemoryReadResult>([["", core]]);
      let remaining = 32 * 1024;
      for (const { topic } of this.options.includeTopics === false ? [] : listTopicMemories(this.options).topics) {
        const value = memoryRead(this.options, topic);
        if (value.kind === "ok" && value.exists && !value.truncated && !value.warnings?.length && value.bytes <= remaining) {
          targets.set(topic, value); remaining -= value.bytes;
        }
      }
      const expired = this.options.includeExpired === false ? [] : [...targets].flatMap(([topic, value]) => findExpiredMemoryEntries(value.text, today, !!topic)
        .map(oldText => ({ topic, oldText })));
      const timeout = AbortSignal.timeout(120000), stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
      if (stop.aborted) return error("cancelled");
      const maxProposals = Math.min(this.options.maxProposals ?? 8, limit - state.pending.length);
      const rejected = new Set(state.rejected?.map(r => r.fingerprint));
      const allowed = (p: Candidate) => !rejected.has(fingerprint(p));
      let changes: Candidate[] = [];
      const previous = managed ? state.failure : undefined;
      const failWindow = (code: string, transient = false): ReviewResult => {
        const through = history.oversizedGroupTs ?? events.at(-1)?.ts;
        if (!managed || !through) return error(code);
        const fingerprint = hash(history.oversizedGroupTs ?? events.map(e => [e.anchor, e.ts, e.role, e.text]));
        const attempts = previous?.fingerprint === fingerprint && !!previous.transient === transient ? previous.attempts + 1 : 1;
        const record = { fingerprint, attempts, through, error: code, transient, lastFailedAt: this.now().toISOString() };
        if (!transient && attempts >= (this.options.maxFailureAttempts ?? 3)) {
          state.quarantined = record;
          delete state.failure;
          save();
          return { kind: "error", error: "window_quarantined", reason: code };
        }
        state.failure = record;
        save();
        return error(code);
      };
      if (history.oversizedGroupTs) return managed ? failWindow("history_budget") : error("history_invalid");
      if (events.length) {
        if (!this.runPrompt) return error("model_failed");
        // A growing archive must not reset the retry counter by changing the window tail.
        if (previous && events[0]!.ts <= previous.through) {
          while (events.at(-1)!.ts > previous.through) { events.pop(); history.hasMore = true; }
        }
        const topics = Object.fromEntries([...targets].filter(([key]) => key).map(([key, value]) => [key, value.text]));
        const entries = this.options.includeExpired === false ? undefined : expired.map(e => e.oldText);
        const build = (rows: QueryMessage[]) => promptFor(rows, core.text, today, topics, entries, maxProposals, this.options.extraRules);
        const budget = this.options.maxPromptBytes ?? 128 * 1024;
        const available = budget - Buffer.byteLength(build([]).text);
        if (available <= 0) return error("history_budget"); // Configuration, not an offending window.
        const fit = fitEvents(events, available);
        if (fit === "oversized") return failWindow("history_budget");
        if (fit === "trimmed") history.hasMore = true;
        const prompt = build(events);
        if (auto) {
          // Reserve before dispatch, even if the process crashes or foreground work preempts us.
          state.auto = { lastAttemptAt: now.toISOString(), count: count + 1 };
          save();
        }
        let raw: string;
        try {
          onProgress?.({ stage: "analyzing", events: events.length, expired: expired.length });
          raw = await this.runPrompt(prompt.text, stop, prompt.referenceStart);
        } catch (e) {
          if (signal?.aborted) return error("cancelled");
          if (e instanceof Error && e.message === "review_output_too_large") return failWindow("invalid_response");
          if (timeout.aborted || e instanceof Error && e.name === "TimeoutError") return failWindow("timeout", true);
          if (e instanceof BackendRpcError && e.authenticationRequired || e instanceof Error && authenticationRequired(e.message))
            return failWindow("authentication_required", true);
          return failWindow("model_failed", true);
        }
        if (stop.aborted) return signal?.aborted ? error("cancelled") : failWindow("timeout", true);
        const parsed = parseResponse(raw, events, maxProposals);
        if (typeof parsed === "string") {
          // Preserve the legacy manual failure for non-JSON model output.
          if (!managed && parsed === "invalid_json" && !/[{\[`]/.test(raw))
            return { kind: "error", error: "model_failed", reason: parsed };
          return failWindow(parsed);
        }
        changes = dropDuplicateAdds(parsed, targets).filter(allowed);
      }
      for (const { topic, oldText } of expired) {
        if (changes.length >= maxProposals) break;
        const covered = [...changes, ...state.pending.filter(p => p.expectedVersion === targets.get(topic)?.version)]
          .some(p => (p.topic ?? "") === topic &&
          (p.operation.op === "batch" ? p.operation.operations : [p.operation]).some(op => op.op !== "add" && op.oldText.includes(oldText.trimEnd())));
        const removal: Candidate = { operation: { op: "remove", oldText }, topic: topic || undefined,
          rationale: "Expired · until", uncertainty: "", sourceAnchors: [] };
        if (!covered && allowed(removal)) changes.push(removal);
      }
      const preview = previewProposals(changes, targets, () => randomBytes(4).toString("hex"));
      if (typeof preview === "string") return failWindow(preview);
      const proposals = preview.filter(p => {
        const key = fingerprint(p);
        return !rejected.has(key) && !state.pending.some(other => (other.topic ?? "") === (p.topic ?? "") &&
          other.expectedVersion === p.expectedVersion && fingerprint(other) === key);
      });
      if (!events.length && !proposals.length) return { kind: "ok", noNew: true, proposals: [] };
      // Do not hold the writer lock across model I/O. Revalidate the model's
      // entire input snapshot (even a no-op response can consume history).
      memoryLock = acquireLock(resolve(this.dir, "memory.lock"));
      for (const [topic, original] of targets) {
        if (!matchesLockedMemory(this.options, topic || undefined, original.version)) return error("conflict");
      }
      state.lastReviewedTs = events.at(-1)?.ts ?? state.lastReviewedTs;
      if (events.length) delete state.failure;
      if (this.options.proposalTtlDays) {
        const created = this.now();
        const expiresAt = new Date(created.getTime() + this.options.proposalTtlDays * DAY).toISOString();
        for (const p of proposals) { p.createdAt = created.toISOString(); p.expiresAt = expiresAt; }
      }
      state.pending.push(...proposals);
      save();
      return { kind: "ok", consumed: events.length, proposals, budgetReached: history.hasMore };
    } catch (e) { return failed(e); }
    finally { memoryLock?.release(); lock?.release(); }
  }
}

export function autoReview(config: AutoConfig, service: Pick<ReviewService, "run">,
  deliver: (result: ReviewResult, signal: AbortSignal) => Promise<void>, busy: () => boolean, options: AutoReviewOptions = {}) {
  return scheduleReview(config, service, deliver, busy, options, () => service instanceof ReviewService);
}
