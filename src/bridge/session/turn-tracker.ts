import { joinOutputSegments, parseAgentOutput } from "../agent-output.js";
import { SKILL_NAME_PATTERN } from "../skills/skills.js";
import { brainWriteCall, type BrainWriteReceipt, type BrainWriteReceiptDraft } from "../../backend/brain-receipt.js";
import { classifyReplayRisk, hasWriteSignal } from "../../backend/replay-risk.js";
import { DEFAULT_BACKEND, unwrapMcpTool, type AgentBackendKind } from "../../backend/types.js";
import { getSecretRegistryRevision, redactSecrets, redactTurnSegments } from "../../core/secrets.js";
import { UiError, UiErrorCode } from "../../i18n.js";
import { randomUUID } from "node:crypto";
import type { BackendErrorKind, RpcId, SessionUpdate } from "../../backend/types.js";
export const MAX_TURN_TEXT_CHARS = 512 * 1024;
const MAX_TOOL_IDS = 2048;
const MAX_WRITE_RECEIPTS = 32;
type PendingWrite = Pick<BrainWriteReceipt, "tool" | "targetKind">;
function remember(ids: Set<string>, id: string): void {
  ids.add(id);
  if (ids.size > MAX_TOOL_IDS) ids.delete(ids.values().next().value!);
}
export interface ToolSummary { title: string; status: string; category?: "agent" | "tool" }
function concreteToolTitle(value: unknown): string | undefined {
  const title = typeof value === "string" ? value.trim() : "";
  return title && title !== "call_mcp_tool" ? title : undefined;
}
const collaborationTool = /(?:^|[^a-z0-9_])(?:invoke_subagent|swarm|run_workflow|send_message|manage_subagents|mcp_paseo_create_agent|mcp_paseo_send_agent_prompt)(?=$|[^a-z0-9_])/i;
const collaborationTitle = /^(?:(?:invoke|launch|spawn|run|start|manage|send(?: message)? to)[\s:_-]+)?(?:sub[-_ ]?agents?|swarm|workflows?)\b/i;
function isAgentTool(update: Readonly<Record<string, unknown>>): boolean {
  const mcp = unwrapMcpTool(update);
  if (mcp?.server === "paseo" && ["create_agent", "send_agent_prompt"].includes(mcp.tool)) return true;
  return [update.name, update.kind, update.title].some(value => typeof value === "string" &&
    (collaborationTool.test(value) || collaborationTitle.test(value.trim())));
}
export type CancelSource = "user" | "loop" | "permission" | "lifecycle";
export interface ActiveTurn {
  cancelSource?: CancelSource; terminationReason?: "upstream_aborted" | "authentication_required" | "permission_denied";
  replayRisk: boolean; hadToolCalls: boolean; hadUnsettledTools?: boolean;
  hadPermissionDenial?: boolean; abnormalStop?: boolean; steerAttempted?: boolean;
  turnId: string; sessionId: string; userArchiveId?: string; inFlightPrompts: Set<RpcId>; steerCount: number; canceling: boolean;
  loopAborted?: boolean; loopToolName?: string;
  failureKind?: BackendErrorKind; substantiveProgress: boolean; cancelConfirmed?: boolean;
  textTruncated?: boolean; textChars?: number; activeToolsOverflow?: boolean;
  thoughtChars: number; currentSegmentText: string; completedSegments: string[];
  completedTools: number; failedTools: number; cancelledTools: number; launchedAgents: number; lastFinishedTool?: string;
  brainWriteReceipts?: readonly BrainWriteReceipt[];
  brainWriteReceiptsOverflow?: boolean;
  recentTools?: Array<{ title: string; status: "completed" | "failed" | "cancelled" }>;
  usedSkills: Set<string>; explicitSkills: Set<string>;
  activeTools: Map<string, ToolSummary>; latestActiveToolId?: string;
  pendingApprovals: Set<string>; pendingQuestions: Set<string>; startedAt: number; lastActivityAt: number;
}
export type TurnOutcome = "completed" | "cancelled" | "failed";
/** Redact across the denial boundary before dropping earlier output. Control
 * directives and invisible characters alone are not an alternative reply. */
export function replyAfterDenial(parts: readonly string[], boundary: number, streaming: boolean) {
  const completedSegments = redactTurnSegments(parts, streaming, boundary).slice(boundary);
  const currentSegmentText = completedSegments.pop() ?? "";
  const text = joinOutputSegments({ completedSegments, currentSegmentText });
  if (/[^\s\p{Cf}\p{Cc}]/u.test(parseAgentOutput(text).outbound.text))
    return { completedSegments, currentSegmentText, text };
}

export function rawTurnText(turn: ActiveTurn): string {
  return joinOutputSegments(turn);
}
export function turnText(turn: ActiveTurn, streaming = false): string {
  return viewTurnText(turn, streaming);
}
type TurnSegments = Parameters<typeof joinOutputSegments>[0] & { readonly textTruncated?: boolean };
function safeTurnSegments(turn: TurnSegments, streaming: boolean) {
  const parts = [...turn.completedSegments];
  if (turn.currentSegmentText) parts.push(turn.currentSegmentText);
  const safe = redactTurnSegments(parts, streaming);
  const currentSegmentText = turn.currentSegmentText ? safe.pop()! : "";
  return { completedSegments: safe.filter(part => part.trim()), currentSegmentText };
}
export function viewTurnText(turn: TurnSegments, streaming = false): string {
  return joinOutputSegments(safeTurnSegments(turn, streaming || !!turn.textTruncated)) +
    (turn.textTruncated ? "\n\n[output truncated]" : "");
}
// A turn is live across callbacks. Keep the tracker's raw accumulator private
// and redact lazily, only when a channel actually reads the cumulative text.
const eventTurns = new WeakMap<ActiveTurn, { view: ActiveTurn; streaming: boolean }>();
export function eventTurn(turn: ActiveTurn, outcome?: TurnOutcome): ActiveTurn {
  const { currentSegmentText, completedSegments, ...metadata } = turn;
  const entry = eventTurns.get(turn);
  if (entry) {
    entry.streaming = outcome !== "completed";
    return Object.assign(entry.view, metadata);
  }

  let cache: { revision: number; streaming: boolean; count: number; current: string;
    currentSegmentText: string; completedSegments: string[] } | undefined;
  function segments() {
    const revision = getSecretRegistryRevision(), streaming = state.streaming || !!turn.textTruncated;
    const count = turn.completedSegments.length, current = turn.currentSegmentText;
    if (!cache || cache.revision !== revision || cache.streaming !== streaming || cache.count !== count || cache.current !== current) {
      cache = { revision, streaming, count, current, ...safeTurnSegments(turn, streaming) };
    }
    return cache;
  }
  const view: ActiveTurn = { ...metadata,
    get currentSegmentText() { return segments().currentSegmentText; },
    get completedSegments() { return segments().completedSegments; },
  };
  const state = { view, streaming: outcome !== "completed" };
  eventTurns.set(turn, state);
  return view;
}

export class TurnTracker {
  activeTurn?: ActiveTurn;
  private resolveDone?: () => void;
  done: Promise<void> = Promise.resolve();
  private failed = false;
  private denialBoundary?: number;
  private finishedToolIds = new Set<string>();
  // Retain settled IDs as tombstones for the entire turn, independently of tool UI eviction.
  private readonly brainWrites = new Map<string, PendingWrite | null>();
  private readonly readTools = new Set<string>();
  private agentToolIds = new Set<string>();
  constructor(private changed: (turn: ActiveTurn, start: boolean) => void,
    private completed: (turn: ActiveTurn, outcome: TurnOutcome) => void,
    private options: { backendKind?: AgentBackendKind; readOnlyTools?: ReadonlySet<string>;
      hasSandboxedFsTool?: (sessionId: string, name: string) => boolean; maxOutputChars?: number } = {}) {
    if (options.maxOutputChars !== undefined && (!Number.isSafeInteger(options.maxOutputChars) || options.maxOutputChars < 0))
      throw new Error("invalid_output_limit");
  }
  register(sessionId: string, rpcId: RpcId, userArchiveId?: string): ActiveTurn {
    const start = !this.activeTurn;
    if (this.activeTurn?.canceling) throw new UiError(UiErrorCode.Canceling);
    if (!this.activeTurn) {
      const now = Date.now();
      this.activeTurn = { turnId: randomUUID(), sessionId, ...(userArchiveId && { userArchiveId }), inFlightPrompts: new Set(), steerCount: 0,
        canceling: false, replayRisk: false, hadToolCalls: false, substantiveProgress: false, textChars: 0, textTruncated: false, thoughtChars: 0, currentSegmentText: "", completedSegments: [],
        completedTools: 0, failedTools: 0, cancelledTools: 0, launchedAgents: 0, lastFinishedTool: undefined, recentTools: [],
        usedSkills: new Set(), explicitSkills: new Set(), activeTools: new Map(), pendingApprovals: new Set(), pendingQuestions: new Set(), startedAt: now, lastActivityAt: now };
      this.failed = false; this.readTools.clear(); this.finishedToolIds.clear(); this.agentToolIds.clear(); this.brainWrites.clear();
      this.done = new Promise(resolve => { this.resolveDone = resolve; });
    } else this.activeTurn.steerCount++;
    this.activeTurn.inFlightPrompts.add(rpcId);
    this.changed(this.activeTurn, start);
    return this.activeTurn;
  }
  registerInternal(sessionId: string, rpcId: RpcId): boolean {
    const turn = this.activeTurn;
    if (!turn || turn.canceling || turn.sessionId !== sessionId) return false;
    turn.inFlightPrompts.add(rpcId);
    return true;
  }
  recordSkills(names: Iterable<string>, explicit = false): void {
    const turn = this.activeTurn;
    if (!turn) return;
    for (const name of names) {
      if (!SKILL_NAME_PATTERN.test(name)) continue;
      if (turn.usedSkills.size < 64 || turn.usedSkills.has(name)) {
        turn.usedSkills.add(name);
        if (explicit && turn.explicitSkills.size < 64) turn.explicitSkills.add(name);
      }
    }
  }
  permissionDenied(): void {
    const t = this.activeTurn;
    if (!t || t.canceling) return;
    t.hadPermissionDenial = true;
    // Make the click a segment boundary even without an intervening usage update.
    // Keep both sides together until final redaction (a credential can straddle it).
    if (t.currentSegmentText) t.completedSegments.push(t.currentSegmentText);
    t.currentSegmentText = "";
    this.denialBoundary = t.completedSegments.length;
  }
  private isReadOnly(turn: ActiveTurn, tool: Readonly<Record<string, unknown>>): boolean {
    const mounted = typeof tool.name === "string" && tool.name.startsWith("mcp__") &&
      this.options.hasSandboxedFsTool?.(turn.sessionId, tool.name);
    return classifyReplayRisk(this.options.backendKind ?? DEFAULT_BACKEND, tool, this.options.readOnlyTools, mounted) === "readonly";
  }
  approvedTool(tool: Readonly<Record<string, unknown>>): void {
    const turn = this.activeTurn;
    if (!turn) return;
    turn.hadToolCalls = true;
    turn.replayRisk ||= isAgentTool(tool) || !this.isReadOnly(turn, tool);
  }
  private observeRisk(turn: ActiveTurn, update: SessionUpdate): void {
    turn.hadToolCalls = true;
    if (turn.replayRisk) return;
    const id = update.toolCallId;
    if (!id?.trim() || isAgentTool(update)) { turn.replayRisk = true; return; }
    // Only a continuation may omit its identity. Never evict a known id and then assume safety.
    if (update.sessionUpdate === "tool_call_update" && update.name == null && this.readTools.has(id)) {
      if (hasWriteSignal(update)) turn.replayRisk = true;
      return;
    }
    if ((!this.readTools.has(id) && this.readTools.size >= MAX_TOOL_IDS) || !this.isReadOnly(turn, update)) turn.replayRisk = true;
    else this.readTools.add(id);
  }
  private appendWrite(turn: ActiveTurn, draft: BrainWriteReceiptDraft): void {
    const receipts = turn.brainWriteReceipts ?? [];
    const { tool, targetKind, outcome, errorCode, stopRetry, budgetState } = draft;
    const receipt: BrainWriteReceipt = { seq: receipts.length + 1, tool, targetKind, outcome };
    if (stopRetry === true) receipt.stopRetry = true;
    if (errorCode && (outcome === "error" || outcome === "uncertain")) receipt.errorCode = errorCode;
    if (budgetState && tool === "memory_write" && outcome === "ok") receipt.budgetState = budgetState;
    turn.brainWriteReceipts = [...receipts, receipt];
  }
  private observeWrite(turn: ActiveTurn, update: SessionUpdate, id: string, status: string, mcp: ReturnType<typeof unwrapMcpTool>): void {
    if (update.sessionUpdate === "tool_call" && !this.brainWrites.has(id)) {
      const call = brainWriteCall(mcp?.qualifiedName ?? update.name, mcp ? mcp.arguments : update.rawInput ?? update.args);
      if (!call) return;
      if (this.brainWrites.size >= MAX_WRITE_RECEIPTS) { turn.brainWriteReceiptsOverflow = true; return; }
      this.brainWrites.set(id, { tool: call.tool, targetKind: call.targetKind });
    }
    const pending = this.brainWrites.get(id);
    if (!pending) return;
    const cancelled = status === "cancelled" || status === "canceled";
    if (!cancelled && status !== "completed" && status !== "failed") return;
    this.brainWrites.set(id, null);
    const draft = update.sessionUpdate === "tool_call_update" ? update.brainWriteReceipt : undefined;
    const verified = draft && draft.tool === pending.tool && draft.targetKind === pending.targetKind &&
      !(status === "failed" && draft.outcome === "ok" || status === "completed" && draft.outcome === "error");
    if (cancelled) {
      const outcome = !draft || (verified && draft.outcome === "cancelled") ? "cancelled" : "uncertain";
      this.appendWrite(turn, verified && draft.outcome === "uncertain" ? draft : { ...pending, outcome });
      return;
    }
    this.appendWrite(turn, verified ? draft : { ...pending, outcome: "uncertain" });
  }
  update(update: SessionUpdate): void {
    const t = this.activeTurn;
    if (!t) return;
    t.lastActivityAt = Date.now();
    const content = update.content && typeof update.content === "object" && !Array.isArray(update.content)
      ? update.content as { type?: unknown; text?: unknown } : undefined;
    if (update.sessionUpdate === "agent_message_chunk" && content?.type === "text" && typeof content.text === "string") {
      // Include paragraph separators in the budget, not only wire chunks.
      const separator = !t.currentSegmentText && t.completedSegments.length ? 2 : 0;
      const remaining = t.textTruncated ? 0 : Math.max(0, (this.options.maxOutputChars ?? MAX_TURN_TEXT_CHARS) - (t.textChars ?? 0) - separator);
      const chunk = content.text.slice(0, remaining);
      t.currentSegmentText += chunk;
      t.textChars = (t.textChars ?? 0) + (chunk.length ? chunk.length + separator : 0);
      if (content.text.length > remaining) t.textTruncated = true;
      if (content.text.trim().length > 0) { t.substantiveProgress = true; t.lastFinishedTool = undefined; t.recentTools = []; }
    }
    if (update.sessionUpdate === "agent_thought_chunk" && typeof content?.text === "string")
      t.thoughtChars += content.text.length;
    if (update.sessionUpdate === "usage_update" && t.currentSegmentText.trim()) {
      t.completedSegments.push(t.currentSegmentText); t.currentSegmentText = "";
    }
    if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") this.observeRisk(t, update);
    if ((update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") && update.toolCallId?.trim()) {
      const old = t.activeTools.get(update.toolCallId);
      const status = update.status ?? old?.status ?? "pending";
      const mcp = unwrapMcpTool(update);
      this.observeWrite(t, update, update.toolCallId, status, mcp);
      const title = redactSecrets(concreteToolTitle(update.title) || concreteToolTitle(old?.title) || mcp?.qualifiedName.trim()
        || concreteToolTitle(update.name) || (typeof update.kind === "string" && update.kind.trim())
        || old?.title.trim() || update.title?.trim() || "");
      if (isAgentTool(update) && !this.agentToolIds.has(update.toolCallId)) {
        remember(this.agentToolIds, update.toolCallId); t.launchedAgents++;
      }
      const category = this.agentToolIds.has(update.toolCallId) ? "agent" : "tool";
      if (!this.finishedToolIds.has(update.toolCallId)) {
        if (["completed", "failed", "cancelled", "canceled"].includes(status)) {
          remember(this.finishedToolIds, update.toolCallId);
          if (status === "completed") t.completedTools++;
          else if (status === "failed") t.failedTools++;
          else t.cancelledTools++;
          t.lastFinishedTool = title || undefined;
          const outcomeStatus: "completed" | "failed" | "cancelled" = status === "completed" ? "completed" : status === "failed" ? "failed" : "cancelled";
          t.recentTools = [...(t.recentTools ?? []), { title, status: outcomeStatus }].slice(-3);
          t.activeTools.delete(update.toolCallId); t.substantiveProgress = true;
          // Only find the previous tail when the latest tool exits, never on streaming text updates.
          if (t.latestActiveToolId === update.toolCallId) {
            t.latestActiveToolId = undefined;
            for (const id of t.activeTools.keys()) t.latestActiveToolId = id;
          }
        } else if (old || t.activeTools.size < MAX_TOOL_IDS) {
          t.activeTools.set(update.toolCallId, { title, status: redactSecrets(status), category });
          if (!old) t.latestActiveToolId = update.toolCallId;
        } else t.activeToolsOverflow = true; // Fail closed: untracked tools must not admit automatic recovery.
      }
    }
    this.changed(t, false);
  }
  settle(rpcId: RpcId, failed = false, cancelled = false): void {
    const t = this.activeTurn;
    if (!t || !t.inFlightPrompts.delete(rpcId)) return;
    this.failed ||= failed;
    t.canceling ||= cancelled;
    t.cancelConfirmed ||= cancelled;
    if (!t.inFlightPrompts.size) this.finish(this.failed ? "failed" : t.canceling ? "cancelled" : "completed");
    else this.changed(t, false);
  }
  cancel(source: CancelSource = "user"): void {
    const t = this.activeTurn;
    if (t) { t.cancelSource ??= source; t.canceling = true; this.changed(t, false); }
  }
  abort(): void { if (this.activeTurn) { this.activeTurn.inFlightPrompts.clear(); this.finish("failed"); } }
  private finish(outcome: TurnOutcome): void {
    const t = this.activeTurn!;
    const boundary = this.denialBoundary;
    this.denialBoundary = undefined;
    // Interrupted RPCs can carry the generic lifecycle marker. Preserve classified
    // backend failures for recovery, explicit cancellations and circuit breakers.
    if (boundary !== undefined && (!t.cancelSource || t.cancelSource === "lifecycle") &&
        !t.loopAborted && !t.terminationReason && !t.failureKind) {
      const reply = replyAfterDenial([...t.completedSegments, t.currentSegmentText], boundary, outcome !== "completed" || !!t.textTruncated);
      t.currentSegmentText = reply?.currentSegmentText ?? "";
      t.completedSegments = reply?.completedSegments ?? [];
      t.textChars = reply?.text.length ?? 0;
      if (!reply) {
        t.terminationReason = "permission_denied";
        t.cancelSource = "permission";
        t.canceling = true;
        t.textTruncated = false;
        outcome = "cancelled";
      }
    }
    if (t.cancelConfirmed && !t.cancelSource && !t.loopAborted && !t.terminationReason) t.terminationReason = "upstream_aborted";
    for (const pending of this.brainWrites.values()) {
      if (pending) this.appendWrite(t, { ...pending, outcome: "cancelled" });
    }
    this.brainWrites.clear();
    this.readTools.clear();
    this.activeTurn = undefined;
    this.resolveDone?.(); this.resolveDone = undefined;
    this.completed(t, outcome);
  }
}
