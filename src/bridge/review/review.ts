import { z } from "zod";
import { memoryLocation, readMemoryFile, scanMemory, MAX_MEMORY_BYTES, type MemoryOptions } from "../memory/memory.js";
import { memoryWrite, validMemoryWrite, previewMemoryWrite, type MemoryOperation } from "../memory/store.js";
import { isTopicLocked, listTopicMemories, topicMemoryLocation, validTopicSlug } from "../memory/topics.js";
import { ReviewFiles, ReviewError, hash, reviewFail } from "./files.js";
import { anchorSchema, emptyReviewState, reviewStateSchema, reviewIncrement, reviewClean, REVIEW_LIMITS, UNSAFE_DISPLAY_CONTROL_RE, type ReviewEvent } from "./history.js";
import { runClaudeReviewModel, runCodexReviewModel, runPiReviewModel, runReviewModel } from "./runner.js";
import {
  canonicalReview, entryCoveredByOperations, findExpiredMemoryEntries, hasUnsafeDisplayControl, hasUnsafeOperationControl,
  operationHasUnsafeControl, preservesTopicFrontmatter, promptFor, proposalId, reviewWarnings,
  type ExpiredMemoryEntry, type ProposalOperation, type ReviewWarningSource, type UnlockedReviewTopic,
} from "./anti-entropy.js";
import { DEFAULT_BACKEND, type AgentBackendKind } from "../../backend/types.js";
import type { BrainConfig } from "../../config.js";

export {
  canonicalReview, findExpiredMemoryEntries, hasUnsafeDisplayControl, hasUnsafeOperationControl,
  operationHasUnsafeControl, proposalId, reviewWarnings, UNSAFE_DISPLAY_CONTROL_RE,
  type ExpiredMemoryEntry, type ProposalOperation, type ReviewWarningSource,
};
const hex = z.string().regex(/^[a-f0-9]{64}$/);
const timestamp = z.string().refine(s => Number.isFinite(Date.parse(s)) && new Date(s).toISOString() === s);
export function proposalHasUnsafeControl(p: ReviewProposal): boolean {
  return hasUnsafeDisplayControl(p.rationale) || hasUnsafeDisplayControl(p.uncertainty) ||
    hasUnsafeDisplayControl(p.contextSummary) || p.sourceAnchors.some(hasUnsafeDisplayControl) ||
    p.inputAnchors.some(hasUnsafeDisplayControl) || (p.ungroundedTokens ?? []).some(hasUnsafeDisplayControl) ||
    (p.assistantOnlyTokens ?? []).some(hasUnsafeDisplayControl) || operationHasUnsafeControl(p.operation);
}
function isStrictMemoryOperation(v: unknown): v is MemoryOperation {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  const keys = Object.keys(o);
  if (o.op === "add") return keys.length === 2 && keys.every(k => k === "op" || k === "text");
  if (o.op === "patch") return keys.length === 3 && keys.every(k => k === "op" || k === "oldText" || k === "text");
  if (o.op === "remove") return keys.length === 2 && keys.every(k => k === "op" || k === "oldText");
  return false;
}
function isStrictProposalOperation(v: unknown): v is ProposalOperation {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  if (Object.hasOwn(o, "expectedVersion") || Object.hasOwn(o, "topic")) return false;
  if (o.op === "batch") {
    const keys = Object.keys(o);
    if (keys.length !== 2 || !keys.every(k => k === "op" || k === "operations")) return false;
    if (!Array.isArray(o.operations) || !o.operations.every(isStrictMemoryOperation)) return false;
  } else if (!isStrictMemoryOperation(o)) {
    return false;
  }
  return validMemoryWrite({ ...o, expectedVersion: "missing" }) && !operationHasUnsafeControl(o as ProposalOperation);
}
function sanitizeMemoryOperation(op: MemoryOperation): MemoryOperation {
  if (op.op === "add") return { op: "add", text: op.text };
  if (op.op === "patch") return { op: "patch", oldText: op.oldText, text: op.text };
  return { op: "remove", oldText: op.oldText };
}
function toMemoryWritePayload(op: ProposalOperation, expectedVersion: string, topic?: string) {
  const base = op.op === "batch"
    ? { op: "batch" as const, operations: op.operations.map(sanitizeMemoryOperation) }
    : sanitizeMemoryOperation(op);
  return { ...base, expectedVersion, ...(topic ? { topic } : {}) };
}
const operation = z.custom<ProposalOperation>(isStrictProposalOperation);
const safeText = (max: number) => z.string().max(max).refine(s => s.isWellFormed() && !s.includes("\0") && !hasUnsafeDisplayControl(s) && !scanMemory(s).length);
const topicSlug = z.string().refine(validTopicSlug);
const candidateSchema = z.object({ operation, topic: topicSlug.optional(), sourceAnchors: z.array(anchorSchema).min(1).max(REVIEW_LIMITS.events),
  rationale: safeText(1000), uncertainty: safeText(1000) }).strict();
const proposalSchema = candidateSchema.extend({ proposalId: hex, status: z.enum(["pending", "approved", "rejected", "expired"]),
  inputAnchors: z.array(anchorSchema).min(1).max(REVIEW_LIMITS.events), contextSummary: safeText(2400), baseMemoryHash: z.union([hex, z.literal("missing")]),
  ungroundedTokens: z.array(safeText(240)).max(6).optional(),
  assistantOnlyTokens: z.array(safeText(240)).max(6).optional(),
  largeDeletion: z.number().int().min(0).max(100).optional(),
  transientDataWarning: z.boolean().optional(),
  digest: hex, createdAt: timestamp, expiresAt: timestamp }).strict();
export type ReviewProposal = z.infer<typeof proposalSchema>;
const storeSchema = z.object({ version: z.literal(1), proposals: z.array(proposalSchema).max(1000),
  receipts: z.array(z.object({ batchId: hex, proposalIds: z.array(hex).max(REVIEW_LIMITS.proposals) }).strict()).max(4000),
  commit: z.object({ beforeHash: hex, after: reviewStateSchema, consumed: z.number().int().min(0).max(REVIEW_LIMITS.events),
    proposalIds: z.array(hex).max(REVIEW_LIMITS.proposals) }).strict().optional(),
}).strict();
type Store = z.infer<typeof storeSchema>;
export interface ReviewOptions extends MemoryOptions, Pick<BrainConfig, "agentBackend" | "piBinary" | "piModel" | "piThinking" | "claudeBinary" | "claudeModel" | "claudeEffort" | "codexBinary" | "codexModel" | "codexEffort"> {
  historyArchiveEnabled?: boolean; agyBinary?: string;
}
export interface ReviewModelInput { prompt: string; events: ReviewEvent[]; context: ReviewEvent[] }
export type ReviewModel = (input: ReviewModelInput, signal: AbortSignal) => Promise<unknown>;
type ReviewRunner = (options: ReviewOptions, env: NodeJS.ProcessEnv | undefined, prompt: string, signal: AbortSignal) => Promise<unknown>;
const reviewRunners: Record<AgentBackendKind, ReviewRunner> = {
  agy: (options, env, prompt, signal) => runReviewModel(options.agyBinary ?? "agy", prompt, signal, { env }),
  claude: (options, env, prompt, signal) => runClaudeReviewModel(options.claudeBinary ?? "claude", prompt, signal, {
    env, model: options.claudeModel, effort: options.claudeEffort,
  }),
  codex: (options, env, prompt, signal) => runCodexReviewModel(options.codexBinary ?? "codex", prompt, signal, {
    env, model: options.codexModel, effort: options.codexEffort,
  }),
  pi: (options, env, prompt, signal) => runPiReviewModel(options.piBinary ?? "pi", prompt, signal, {
    env, model: options.piModel, thinking: options.piThinking,
  }),
};
export type ReviewBatchItem = { proposalId: string; digest: string };
export type ReviewResult = { kind: "error"; error: string; message: string; readOnly?: boolean;
  failedIndex?: number; failedProposalId?: string } | {
  kind: "ok"; proposals?: ReviewProposal[]; proposal?: ReviewProposal; consumed?: number; noNew?: boolean;
  dryRun?: boolean; recovered?: boolean; budgetReached?: boolean; readOnly?: boolean;
};
const errors: Record<string, string> = {
  busy: "Review lock busy. Retry later; leftover locks require operator investigation, never TTL takeover.",
  state_invalid: "Review state is invalid or unreadable; read-only degradation. Nothing was cleared. Inspect protected review files locally.",
  state_budget: "Review state budget reached. Nothing was discarded; operator archival is required.",
  history_changed: "Archive identity/content changed and the committed anchor cannot be safely located. Inspect history and review state locally; no automatic reset.",
  history_invalid: "History could not be read safely. No cursor was advanced.", history_budget: "History scan budget reached without progress. Inspect the archive locally.",
  disabled: "History archive access is disabled.", missing: "Proposal not found (use the full proposal ID).",
  digest_mismatch: "A matching complete 64-character SHA-256 digest is required; review the proposal again.",
  not_pending: "Proposal is no longer pending.", expired: "Proposal expired; it cannot be approved.",
  conflict: "Target memory file changed since proposal generation. Approval refused; review again. No automatic rebase.",
  locked: "Topic memory is locked against writes; unlock it manually on disk before approving.",
  unsafe_proposal: "Proposal format, anchors, safety scan or byte budget rejected. Sensitive text is not echoed.",
  batch_limit: "Batch exceeds the maximum of 32 memory operations.",
  no_match: "A proposal's original text no longer matches.", multiple_matches: "A proposal's original text matches more than once.",
  budget: "A proposal exceeds the 16 KiB memory budget.", unsafe_content: "Memory safety scan rejected a proposal's result.",
  invalid_text: "A proposal would split a Unicode character.",
  memory_unavailable: "Target memory file could not be safely read or written.", timeout: "Manual review timed out; no cursor was advanced.",
  cancelled: "Manual review cancelled; no cursor was advanced.", model_failed: "Manual review model failed; no cursor was advanced.",
  approval_uncertain: "Memory write succeeded but approval status could not be persisted. Do not retry blindly; inspect memory and proposal locally.",
};
function errorResult(error: unknown): Extract<ReviewResult, { kind: "error" }> {
  const code = error instanceof ReviewError && Object.hasOwn(errors, error.code) ? error.code : "state_invalid";
  return { kind: "error", error: code, message: errors[code]! };
}
/** Ordered consent fingerprint; casing of hex identifiers is not consent material. */
export function batchProposalDigest(items: ReviewBatchItem[]): string {
  return hash(canonicalReview(items.map(({ proposalId, digest }) => ({ proposalId: proposalId.toLowerCase(), digest: digest.toLowerCase() }))));
}
/** Status is mutable lifecycle metadata, not consent content; all other fields are bound. */
export function proposalDigest(p: Omit<ReviewProposal, "digest"> | ReviewProposal): string {
  const { status: _status, digest: _digest, ...material } = p as ReviewProposal;
  return hash(canonicalReview(material));
}
function checkedStore(raw: unknown): Store {
  const store = storeSchema.parse(raw ?? { version: 1, proposals: [], receipts: [] });
  const ids = new Set<string>(), batches = new Set<string>();
  for (const p of store.proposals) {
    if (ids.has(p.proposalId) || p.proposalId !== proposalId(p.inputAnchors, p.operation, p.topic) || p.digest !== proposalDigest(p) ||
      Date.parse(p.expiresAt) <= Date.parse(p.createdAt) || p.sourceAnchors.some(a => !p.inputAnchors.includes(a)) ||
      scanMemory(JSON.stringify(p.operation)).length || Buffer.byteLength(JSON.stringify(p.operation)) > REVIEW_LIMITS.outputBytes) reviewFail();
    ids.add(p.proposalId);
  }
  if (store.commit?.proposalIds.some(id => !ids.has(id))) reviewFail();
  for (const r of store.receipts) {
    if (batches.has(r.batchId) || r.proposalIds.some(id => !ids.has(id))) reviewFail();
    batches.add(r.batchId);
  }
  return store;
}
const effective = (p: ReviewProposal, now: number): ReviewProposal => p.status === "pending" && Date.parse(p.expiresAt) <= now ? { ...p, status: "expired" } : p;

const MAX_REVIEW_TOPICS_PROMPT_BYTES = 24 * 1024;

function loadUnlockedReviewTopics(options: MemoryOptions, todayYmd: string): UnlockedReviewTopic[] {
  const { topics } = listTopicMemories(options, todayYmd);
  const out: UnlockedReviewTopic[] = [];
  for (const t of topics) {
    if (t.locked || t.frontmatterInvalid) continue;
    try {
      const raw = readMemoryFile(topicMemoryLocation(options, t.topic, false));
      if (!raw.exists || isTopicLocked(raw) || raw.data.length > MAX_MEMORY_BYTES || scanMemory(raw.text).length) continue;
      out.push({
        topic: t.topic,
        summary: t.summary,
        text: raw.text,
        version: raw.version,
        cwds: t.cwds,
        threads: t.threads,
        ...(t.until ? { until: t.until } : {}),
        expired: t.expired,
      });
    } catch { /* Skip unreadable/unsafe topic files without blocking review. */ }
  }
  return out;
}

function buildExpiredProposals(
  entries: ExpiredMemoryEntry[],
  memory: string,
  memoryVersion: string,
  storeProposals: readonly ReviewProposal[],
  modelOperations: readonly ProposalOperation[],
  nowMs: number,
  createdAt: string,
  expiresAt: string,
  todayYmd: string,
  maxCount: number,
  targetTopic?: string,
): { proposals: ReviewProposal[]; supersededIds: string[] } {
  const out: ReviewProposal[] = [];
  const supersededIds: string[] = [];
  const allExistingIds = new Set(storeProposals.map(p => p.proposalId));
  const targetStore = storeProposals.filter(p => p.topic === targetTopic);
  const versionAnchor = `mem:${memoryVersion.slice(0, 16)}`;

  // Include both current-run model operations AND persisted pending model proposals bound to the current
  // target file version. Rejected, expired, or stale-base model proposals automatically stop covering the entry.
  const pendingModelOps = targetStore
    .filter(p =>
      effective(p, nowMs).status === "pending" &&
      p.baseMemoryHash === memoryVersion &&
      !(p.sourceAnchors.length === 1 && p.sourceAnchors[0]!.startsWith("expiry:")),
    )
    .map(p => p.operation);
  const activeModelOps: readonly ProposalOperation[] = pendingModelOps.length
    ? [...modelOperations, ...pendingModelOps]
    : modelOperations;

  for (const entry of entries) {
    // Track per-entry lifecycle by stable content anchor (independent of trailing/leading newline changes).
    const historyForEntry = targetStore
      .filter(p => p.sourceAnchors.length === 1 && p.sourceAnchors[0] === entry.anchor)
      .map(p => effective(p, nowMs));

    if (entryCoveredByOperations(entry, memory, activeModelOps)) {
      // If a model proposal (current batch or persisted pending) covers this entry, expire any
      // competing pending deterministic delete so contradictory proposals cannot coexist.
      for (const competing of historyForEntry) {
        if (competing.status === "pending") supersededIds.push(competing.proposalId);
      }
      continue;
    }

    if (out.length >= maxCount) continue;
    // Once explicitly rejected by the user, never re-prompt for this expired line.
    if (historyForEntry.some(p => p.status === "rejected")) continue;
    // Already have an actionable pending proposal bound to the current target file version.
    if (historyForEntry.some(p => p.status === "pending" && p.baseMemoryHash === memoryVersion)) continue;

    const op: ProposalOperation = { op: "remove", oldText: entry.removeText };
    const expiredSameVersionCount = historyForEntry.filter(p => p.status === "expired" && p.baseMemoryHash === memoryVersion).length;
    const inputAnchors = expiredSameVersionCount > 0
      ? [entry.anchor, versionAnchor, `retry:${expiredSameVersionCount}`]
      : [entry.anchor, versionAnchor];
    const id = proposalId(inputAnchors, op, targetTopic);
    if (allExistingIds.has(id) || out.some(p => p.proposalId === id)) continue;
    if (scanMemory(JSON.stringify(op)).length) continue;
    const preview = previewMemoryWrite(memory, { ...op, expectedVersion: memoryVersion });
    if (preview.kind !== "ok") continue;
    if (targetTopic && !preservesTopicFrontmatter(memory, preview.text)) continue;

    // Only expire stale-base pending proposals once the replacement proposal is validated and ready.
    for (const stale of historyForEntry) {
      if (stale.status === "pending" && stale.baseMemoryHash !== memoryVersion) supersededIds.push(stale.proposalId);
    }

    const label = targetTopic ? `memory/${targetTopic}.md` : "MEMORY.md";
    const rationale = reviewClean(`Expired memory entry in ${label} (until ${entry.untilDate}, today ${todayYmd}); propose removing stale time-bounded line.`, 1000);
    const uncertainty = reviewClean("Confirm whether this item has concluded or should be extended with a new until date instead of removed.", 1000);
    const contextSummary = reviewClean(`expired (${label}, line ${entry.lineNumber}, until ${entry.untilDate}): ${entry.line}`, 2400);
    const p = {
      operation: op,
      ...(targetTopic ? { topic: targetTopic } : {}),
      sourceAnchors: [entry.anchor],
      rationale,
      uncertainty,
      proposalId: id,
      status: "pending" as const,
      inputAnchors,
      contextSummary,
      baseMemoryHash: memoryVersion,
      createdAt,
      expiresAt,
      ...reviewWarnings(op, memory, [entry.line]),
    };
    out.push({ ...p, digest: proposalDigest(p) });
  }
  return { proposals: out, supersededIds };
}

export class ReviewService {
  private degraded = false;
  constructor(readonly options: ReviewOptions, private dependencies: { model?: ReviewModel; env?: NodeJS.ProcessEnv; now?: () => Date; afterProposalsSaved?: () => void } = {}) {}
  private now(): Date { return this.dependencies.now?.() ?? new Date(); }
  private failure(e: unknown): ReviewResult {
    const r = errorResult(e);
    if (["state_invalid", "state_budget", "approval_uncertain"].includes(r.error)) this.degraded = true;
    return { ...r, ...(this.degraded ? { readOnly: true } : {}) };
  }
  list(all = false): ReviewResult {
    try {
      const files = new ReviewFiles(this.options), rawStore = files.load("review-proposals.json"), store = checkedStore(rawStore);
      try {
        const state = reviewStateSchema.parse(files.load("review-state.json") ?? emptyReviewState());
        if (!rawStore && canonicalReview(state) !== canonicalReview(emptyReviewState())) reviewFail();
        if (store.commit && ![store.commit.beforeHash, hash(canonicalReview(store.commit.after))].includes(hash(canonicalReview(state)))) reviewFail();
      } catch { this.degraded = true; }
      const proposals = store.proposals.map(p => effective(p, this.now().getTime())).filter(p => all || p.status === "pending");
      return { kind: "ok", proposals, readOnly: this.degraded };
    } catch (e) { return this.failure(e); }
  }
  show(id: string): ReviewResult {
    const result = this.list(true); if (result.kind === "error") return result;
    const proposal = result.proposals!.find(p => p.proposalId === id);
    return proposal ? { kind: "ok", proposal, readOnly: result.readOnly } : errorResult(new ReviewError("missing"));
  }
  private open() {
    if (this.degraded) reviewFail();
    const files = new ReviewFiles(this.options, true), lock = files.lock();
    try {
      const state = reviewStateSchema.parse(files.load("review-state.json") ?? emptyReviewState());
      const rawStore = files.load("review-proposals.json"), store = checkedStore(rawStore);
      if (!rawStore && canonicalReview(state) !== canonicalReview(emptyReviewState())) reviewFail();
      if (store.commit && ![store.commit.beforeHash, hash(canonicalReview(store.commit.after))].includes(hash(canonicalReview(state)))) reviewFail();
      return { files, lock, state, store };
    } catch (e) { lock.release(); throw e; }
  }
  async run({ dryRun = false, signal }: { dryRun?: boolean; signal?: AbortSignal } = {}): Promise<ReviewResult> {
    let active: ReturnType<ReviewService["open"]> | undefined;
    try {
      active = this.open(); const { files, lock, state, store } = active;
      // Recover the EXACT saved batch before rescanning. New history appended after a crash
      // must not enlarge that batch and cause another model call or duplicate proposals.
      if (store.commit && canonicalReview(state) !== canonicalReview(store.commit.after)) {
        if (!dryRun) { lock.verify(); files.save("review-state.json", store.commit.after); }
        return { kind: "ok", consumed: store.commit.consumed, proposals: store.proposals.filter(p => store.commit!.proposalIds.includes(p.proposalId))
          .map(p => effective(p, this.now().getTime())), recovered: true, dryRun };
      }
      const increment = reviewIncrement(this.options, state), { events, context, next } = increment;
      const persistCursor = () => { lock.verify(); files.save("review-state.json", next); };
      const now = this.now(), todayYmd = now.toISOString().slice(0, 10);
      const createdAt = now.toISOString(), expiresAt = new Date(now.getTime() + 7 * 86400000).toISOString();

      if (!events.length) {
        // Zero-model deterministic expiry scan across MEMORY.md and unlocked memory/<topic>.md files.
        const expiredProposals: ReviewProposal[] = [];
        const supersededIds: string[] = [];
        let touchedCoreVersion: string | undefined;
        const touchedTopicVersions = new Map<string, string>();
        try {
          const mem = readMemoryFile(memoryLocation(this.options));
          if (mem.exists && mem.data.length <= MAX_MEMORY_BYTES && !scanMemory(mem.text).length) {
            const expiredEntries = findExpiredMemoryEntries(mem.text, todayYmd);
            const built = buildExpiredProposals(
              expiredEntries, mem.text, mem.version, store.proposals, [],
              now.getTime(), createdAt, expiresAt, todayYmd, REVIEW_LIMITS.proposals,
            );
            if (built.proposals.length || built.supersededIds.length) touchedCoreVersion = mem.version;
            for (const p of built.proposals) expiredProposals.push(p);
            for (const id of built.supersededIds) supersededIds.push(id);
          }
        } catch { /* Never block empty-increment completion on unreadable optional memory file. */ }

        const unlockedTopics = loadUnlockedReviewTopics(this.options, todayYmd);
        for (const t of unlockedTopics) {
          const remaining = Math.max(0, REVIEW_LIMITS.proposals - expiredProposals.length);
          const topicExpired = findExpiredMemoryEntries(t.text, todayYmd, { topic: t.topic, skipFrontmatter: true });
          if (!topicExpired.length) continue;
          const built = buildExpiredProposals(
            topicExpired, t.text, t.version, store.proposals, [],
            now.getTime(), createdAt, expiresAt, todayYmd, remaining, t.topic,
          );
          if (built.proposals.length || built.supersededIds.length) touchedTopicVersions.set(t.topic, t.version);
          for (const p of built.proposals) expiredProposals.push(p);
          for (const id of built.supersededIds) supersededIds.push(id);
        }

        if (!dryRun && (expiredProposals.length || supersededIds.length || canonicalReview(state) !== canonicalReview(next))) {
          if (touchedCoreVersion !== undefined) {
            let currentVersion: string;
            try { currentVersion = readMemoryFile(memoryLocation(this.options)).version; }
            catch { reviewFail("memory_unavailable"); }
            if (currentVersion !== touchedCoreVersion) reviewFail("conflict");
          }
          for (const [topicName, expectedVer] of touchedTopicVersions) {
            let cur;
            try { cur = readMemoryFile(topicMemoryLocation(this.options, topicName, false)); }
            catch { reviewFail("memory_unavailable"); }
            if (isTopicLocked(cur)) reviewFail("locked");
            if (cur.version !== expectedVer) reviewFail("conflict");
          }
          if (expiredProposals.length || supersededIds.length) {
            for (const old of store.proposals) if (supersededIds.includes(old.proposalId)) old.status = "expired";
            for (const p of expiredProposals) store.proposals.push(p);
            store.proposals = store.proposals.map(p => effective(p, now.getTime()));
            if (store.proposals.length > 1000) reviewFail("state_budget");
          }
          if (canonicalReview(state) !== canonicalReview(next)) {
            store.commit = { beforeHash: hash(canonicalReview(state)), after: next, consumed: 0, proposalIds: expiredProposals.map(p => p.proposalId) };
          }
          checkedStore(store); lock.verify(); files.save("review-proposals.json", store);
          if (canonicalReview(state) !== canonicalReview(next)) {
            this.dependencies.afterProposalsSaved?.();
            persistCursor();
          }
        }
        return expiredProposals.length
          ? { kind: "ok", consumed: 0, proposals: expiredProposals, dryRun, budgetReached: increment.budgetReached }
          : { kind: "ok", consumed: 0, noNew: true, proposals: [], dryRun, budgetReached: increment.budgetReached };
      }
      const anchors = events.map(e => e.anchor), batchId = hash(canonicalReview(anchors));
      const receipt = store.receipts.find(r => r.batchId === batchId);
      if (receipt) {
        if (!dryRun) {
          store.commit = { beforeHash: hash(canonicalReview(state)), after: next, consumed: events.length, proposalIds: receipt.proposalIds };
          lock.verify(); files.save("review-proposals.json", store); persistCursor();
        }
        return { kind: "ok", consumed: events.length, proposals: store.proposals.filter(p => receipt.proposalIds.includes(p.proposalId)).map(p => effective(p, this.now().getTime())), recovered: true, dryRun };
      }
      let raw;
      try { raw = readMemoryFile(memoryLocation(this.options)); } catch { reviewFail("memory_unavailable"); }
      if (raw.data.length > MAX_MEMORY_BYTES || scanMemory(raw.text).length) reviewFail("memory_unavailable");
      const coreExpiredEntries = raw.exists ? findExpiredMemoryEntries(raw.text, todayYmd) : [];
      const unlockedTopics = loadUnlockedReviewTopics(this.options, todayYmd);
      const topicExpiredMap = new Map<string, ExpiredMemoryEntry[]>();
      for (const t of unlockedTopics) {
        const te = findExpiredMemoryEntries(t.text, todayYmd, { topic: t.topic, skipFrontmatter: true });
        if (te.length) topicExpiredMap.set(t.topic, te);
      }
      // Base prompt contains ONLY core memory + core expired hints (capped at REVIEW_LIMITS.proposals),
      // so optional topic content and topic expired hints can never push a valid core review over REVIEW_LIMITS.inputBytes,
      // and expiredEntries sent to the model never reference topics excluded by budget.
      const baseExpiredEntries = coreExpiredEntries.slice(0, REVIEW_LIMITS.proposals);
      const basePromptBytes = Buffer.byteLength(promptFor(events, context, raw.text, todayYmd, baseExpiredEntries, []), "utf8");
      const maxPromptExpired = REVIEW_LIMITS.proposals * 2;
      const includedTopics: UnlockedReviewTopic[] = [];
      let promptExpiredEntries: ExpiredMemoryEntry[] = [...baseExpiredEntries];
      for (const t of unlockedTopics) {
        const candidateTopics = [...includedTopics, t];
        const topicExpired = topicExpiredMap.get(t.topic) ?? [];
        const withTopicExpired = promptExpiredEntries.length < maxPromptExpired && topicExpired.length
          ? [...promptExpiredEntries, ...topicExpired.slice(0, maxPromptExpired - promptExpiredEntries.length)]
          : promptExpiredEntries;
        let chosenExpired = withTopicExpired;
        let candidateBytes = Buffer.byteLength(promptFor(events, context, raw.text, todayYmd, chosenExpired, candidateTopics), "utf8");
        if ((candidateBytes > REVIEW_LIMITS.inputBytes || candidateBytes - basePromptBytes > MAX_REVIEW_TOPICS_PROMPT_BYTES) && chosenExpired !== promptExpiredEntries) {
          // Retry including the topic without its optional expiredEntries hints (local deterministic scan still runs).
          chosenExpired = promptExpiredEntries;
          candidateBytes = Buffer.byteLength(promptFor(events, context, raw.text, todayYmd, chosenExpired, candidateTopics), "utf8");
        }
        if (candidateBytes > REVIEW_LIMITS.inputBytes || candidateBytes - basePromptBytes > MAX_REVIEW_TOPICS_PROMPT_BYTES) continue;
        includedTopics.push(t);
        promptExpiredEntries = chosenExpired;
      }
      const includedTopicsMap = new Map(includedTopics.map(t => [t.topic, t]));
      const prompt = promptFor(events, context, raw.text, todayYmd, promptExpiredEntries, includedTopics);
      if (Buffer.byteLength(prompt, "utf8") > REVIEW_LIMITS.inputBytes) reviewFail("history_budget");
      const timeout = AbortSignal.timeout(REVIEW_LIMITS.timeoutMs), combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
      if (combined.aborted) reviewFail("cancelled");
      let output: unknown;
      try {
        // The production runner must finish group cleanup before resolving/rejecting.
        const { model, env } = this.dependencies;
        output = model
          ? await model({ prompt, events, context }, combined)
          : await reviewRunners[this.options.agentBackend ?? DEFAULT_BACKEND](this.options, env, prompt, combined);
      } catch { reviewFail(timeout.aborted ? "timeout" : signal?.aborted ? "cancelled" : "model_failed"); }
      if (combined.aborted) reviewFail(timeout.aborted ? "timeout" : "cancelled");
      let candidates: z.infer<typeof candidateSchema>[];
      try {
        if (typeof output === "string") { if (Buffer.byteLength(output) > REVIEW_LIMITS.outputBytes) reviewFail(); output = JSON.parse(output); }
        if (Buffer.byteLength(JSON.stringify(output)) > REVIEW_LIMITS.outputBytes) reviewFail();
        candidates = z.object({ proposals: z.array(candidateSchema).max(REVIEW_LIMITS.proposals) }).strict().parse(output).proposals;
      } catch { reviewFail("unsafe_proposal"); }
      const generated: ReviewProposal[] = [];
      const warningSources: ReviewWarningSource[] = [...events, ...context].map(e => ({ role: e.role, text: e.text }));
      const touchedTopicVersions = new Map<string, string>();
      for (const c of candidates) {
        if (c.sourceAnchors.some(a => !anchors.includes(a)) || new Set(c.sourceAnchors).size !== c.sourceAnchors.length ||
          scanMemory(JSON.stringify(c.operation)).length) reviewFail("unsafe_proposal");
        let targetText = raw.text;
        let targetVersion = raw.version;
        if (c.topic !== undefined) {
          const targetTopic = includedTopicsMap.get(c.topic);
          if (!targetTopic) reviewFail("unsafe_proposal");
          targetText = targetTopic.text;
          targetVersion = targetTopic.version;
          touchedTopicVersions.set(c.topic, targetTopic.version);
        }
        const preview = previewMemoryWrite(targetText, toMemoryWritePayload(c.operation, targetVersion));
        if (preview.kind !== "ok") reviewFail("unsafe_proposal");
        if (c.topic !== undefined && !preservesTopicFrontmatter(targetText, preview.text)) reviewFail("unsafe_proposal");
        const id = proposalId(anchors, c.operation, c.topic);
        if (generated.some(p => p.proposalId === id)) continue;
        const existing = store.proposals.find(p => p.proposalId === id);
        if (existing) { generated.push(existing); continue; }
        // Full redaction before clipping; injection references are omitted rather than propagated.
        const summary = events.filter(e => c.sourceAnchors.includes(e.anchor)).map(e => scanMemory(e.text).includes("injection_pattern")
          ? "[unsafe reference omitted]" : e.role + ": " + reviewClean(e.text, 600)).join("\n");
        const p = { ...c, proposalId: id, status: "pending" as const, inputAnchors: anchors,
          contextSummary: reviewClean(summary, 2400), baseMemoryHash: targetVersion, createdAt, expiresAt,
          ...reviewWarnings(c.operation, targetText, warningSources) };
        generated.push({ ...p, digest: proposalDigest(p) });
      }
      const supersededIds: string[] = [];
      if (coreExpiredEntries.length) {
        const coreModelOps = generated.filter(p => p.topic === undefined).map(p => p.operation);
        const built = buildExpiredProposals(
          coreExpiredEntries, raw.text, raw.version, store.proposals, coreModelOps,
          now.getTime(), createdAt, expiresAt, todayYmd, Math.max(0, REVIEW_LIMITS.proposals - generated.length),
        );
        for (const id of built.supersededIds) supersededIds.push(id);
        for (const p of built.proposals) generated.push(p);
      }
      for (const t of unlockedTopics) {
        const te = topicExpiredMap.get(t.topic);
        if (!te?.length) continue;
        const topicModelOps = generated.filter(p => p.topic === t.topic).map(p => p.operation);
        const built = buildExpiredProposals(
          te, t.text, t.version, store.proposals, topicModelOps,
          now.getTime(), createdAt, expiresAt, todayYmd, Math.max(0, REVIEW_LIMITS.proposals - generated.length), t.topic,
        );
        if (built.proposals.length || built.supersededIds.length) touchedTopicVersions.set(t.topic, t.version);
        for (const id of built.supersededIds) supersededIds.push(id);
        for (const p of built.proposals) generated.push(p);
      }
      if (!dryRun) {
        // Detect native bypass or an external writer during generation; never invent a new base.
        let currentVersion: string;
        try { currentVersion = readMemoryFile(memoryLocation(this.options)).version; }
        catch { reviewFail("memory_unavailable"); }
        if (currentVersion !== raw.version) reviewFail("conflict");
        for (const [topicName, expectedVer] of touchedTopicVersions) {
          let cur;
          try { cur = readMemoryFile(topicMemoryLocation(this.options, topicName, false)); }
          catch { reviewFail("memory_unavailable"); }
          if (isTopicLocked(cur)) reviewFail("locked");
          if (cur.version !== expectedVer) reviewFail("conflict");
        }
        for (const old of store.proposals) if (supersededIds.includes(old.proposalId)) old.status = "expired";
        for (const p of generated) if (!store.proposals.some(old => old.proposalId === p.proposalId)) store.proposals.push(p);
        store.receipts.push({ batchId, proposalIds: generated.map(p => p.proposalId) });
        store.proposals = store.proposals.map(p => effective(p, now.getTime()));
        store.commit = { beforeHash: hash(canonicalReview(state)), after: next, consumed: events.length, proposalIds: generated.map(p => p.proposalId) };
        if (store.proposals.length > 1000 || store.receipts.length > 4000) reviewFail("state_budget");
        checkedStore(store); lock.verify(); files.save("review-proposals.json", store);
        this.dependencies.afterProposalsSaved?.(); // Fault injection seam: receipt and proposals are already durable.
        persistCursor();
      }
      return { kind: "ok", consumed: events.length, proposals: generated, dryRun, budgetReached: increment.budgetReached };
    } catch (e) { return this.failure(e); }
    finally { active?.lock.release(); }
  }
  approve(id: string, digest: string): ReviewResult { return this.decide(id, digest, true); }
  reject(id: string, digest?: string): ReviewResult { return this.decide(id, digest, false); }
  rejectBatch(items: ReviewBatchItem[], expectedBatchDigest: string): ReviewResult {
    let active: ReturnType<ReviewService["open"]> | undefined;
    let failedIndex: number | undefined, failedProposalId: string | undefined;
    try {
      const isHex = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/i.test(value);
      if (!Array.isArray(items) || items.length < 1 || items.length > 20 ||
        items.some(item => !item || !isHex(item.proposalId) || !isHex(item.digest)) ||
        new Set(items.map(item => item.proposalId.toLowerCase())).size !== items.length ||
        !isHex(expectedBatchDigest) || expectedBatchDigest.toLowerCase() !== batchProposalDigest(items)) reviewFail("digest_mismatch");
      active = this.open(); const { files, lock, store } = active;
      const now = this.now().getTime();
      const proposals = items.map((item, index) => {
        failedIndex = index; failedProposalId = item.proposalId.toLowerCase();
        const p = store.proposals.find(p => p.proposalId === failedProposalId);
        if (!p) reviewFail("missing");
        if (p.digest !== item.digest.toLowerCase() || p.digest !== proposalDigest(p)) reviewFail("digest_mismatch");
        if (proposalHasUnsafeControl(p)) reviewFail("unsafe_proposal");
        if (p.status !== "pending") reviewFail(p.status === "expired" ? "expired" : "not_pending");
        if (Date.parse(p.expiresAt) <= now) reviewFail("expired");
        return p;
      });
      failedIndex = undefined; failedProposalId = undefined;
      for (const p of proposals) p.status = "rejected";
      lock.verify(); files.save("review-proposals.json", store);
      return { kind: "ok", proposals };
    } catch (e) {
      return { ...this.failure(e), ...(failedIndex === undefined ? {} : { failedIndex, failedProposalId }) };
    } finally { active?.lock.release(); }
  }
  private decide(id: string, digest: string | undefined, approve: boolean): ReviewResult {
    let active: ReturnType<ReviewService["open"]> | undefined, written = false;
    try {
      if ((approve || digest !== undefined) && (!digest || !/^[a-f0-9]{64}$/i.test(digest))) reviewFail("digest_mismatch");
      active = this.open(); const { files, lock, store } = active;
      const p = store.proposals.find(p => p.proposalId === id); if (!p) reviewFail("missing");
      if (digest !== undefined && p.digest !== digest.toLowerCase() || p.digest !== proposalDigest(p)) reviewFail("digest_mismatch");
      if (p.status !== "pending") reviewFail(p.status === "expired" ? "expired" : "not_pending");
      if (Date.parse(p.expiresAt) <= this.now().getTime()) {
        p.status = "expired"; lock.verify(); files.save("review-proposals.json", store); reviewFail("expired");
      }
      if (approve) {
        lock.verify();
        const result = memoryWrite(this.options, toMemoryWritePayload(p.operation, p.baseMemoryHash, p.topic));
        if (result.kind === "error") {
          reviewFail(
            result.error === "conflict" ? "conflict"
            : result.error === "locked" ? "locked"
            : result.error === "lock_timeout" ? "busy"
            : "memory_unavailable",
          );
        }
        written = true;
      }
      p.status = approve ? "approved" : "rejected";
      lock.verify(); files.save("review-proposals.json", store);
      return { kind: "ok", proposal: p };
    } catch (e) { return this.failure(written ? new ReviewError("approval_uncertain") : e); }
    finally { active?.lock.release(); }
  }
}
