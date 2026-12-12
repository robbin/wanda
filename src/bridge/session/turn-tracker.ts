import { SKILL_NAME_PATTERN } from "../skills/skills.js";
import { classifyReplayRisk } from "../../backend/replay-risk.js";
import { unwrapMcpTool, type AgentBackendKind } from "../../backend/types.js";
import { redactSecrets, redactStreamingSecrets } from "../../logger.js";
import { UiError, UiErrorCode } from "../../i18n.js";
import { randomUUID } from "node:crypto";
import type { BackendErrorKind as AcpErrorKind, RpcId, SessionUpdate } from "../../backend/types.js";
export const MAX_TURN_TEXT_CHARS = 512 * 1024;
const MAX_TOOL_IDS = 2048;
function remember(ids: Set<string>, id: string): void {
  ids.add(id);
  if (ids.size > MAX_TOOL_IDS) ids.delete(ids.values().next().value!);
}
export interface ToolSummary { title: string; status: string; category?: "agent" | "tool" }
const collaborationTool = /(?:^|[^a-z0-9_])(?:invoke_subagent|swarm|run_workflow|send_message|manage_subagents|mcp_paseo_create_agent|mcp_paseo_send_agent_prompt)(?=$|[^a-z0-9_])/i;
const collaborationTitle = /^(?:(?:invoke|launch|spawn|run|start|manage|send(?: message)? to)[\s:_-]+)?(?:sub[-_ ]?agents?|swarm|workflows?)\b/i;
function isAgentTool(update: SessionUpdate): boolean {
  const mcp = unwrapMcpTool(update);
  if (mcp?.server === "paseo" && ["create_agent", "send_agent_prompt"].includes(mcp.tool)) return true;
  return [update.name, update.kind, update.title].some(value => typeof value === "string" &&
    (collaborationTool.test(value) || collaborationTitle.test(value.trim())));
}
export type CancelSource = "user" | "recovery" | "loop" | "permission" | "lifecycle";
export interface ActiveTurn {
  cancelSource?: CancelSource; terminationReason?: "upstream_aborted" | "authentication_required";
  replayRisk: boolean; hadToolCalls: boolean;
  turnId: string; sessionId: string; inFlightPrompts: Set<RpcId>; steerCount: number; canceling: boolean;
  loopAborted?: boolean; loopToolName?: string;
  failureKind?: AcpErrorKind; substantiveProgress: boolean; cancelConfirmed?: boolean;
  textTruncated?: boolean; textChars?: number; activeToolsOverflow?: boolean;
  thoughtChars: number; currentSegmentText: string; completedSegments: string[];
  completedTools: number; failedTools: number; cancelledTools: number; launchedAgents: number; lastFinishedTool?: string;
  recentTools?: Array<{ title: string; status: "completed" | "failed" | "cancelled" }>;
  usedSkills: Set<string>; explicitSkills: Set<string>;
  activeTools: Map<string, ToolSummary>; pendingApprovals: Set<string>; pendingQuestions: Set<string>; startedAt: number; lastActivityAt: number;
}
export type TurnOutcome = "completed" | "cancelled" | "failed";
export function rawTurnText(turn: ActiveTurn): string {
  return [...turn.completedSegments, turn.currentSegmentText].filter(s => s.trim().length > 0).join("\n\n");
}
export function turnText(turn: ActiveTurn): string {
  const text = rawTurnText(turn);
  return (turn.textTruncated ? redactStreamingSecrets(text) : redactSecrets(text)) +
    (turn.textTruncated ? "\n\n[output truncated]" : "");
}
export class TurnTracker {
  activeTurn?: ActiveTurn;
  private resolveDone?: () => void;
  done: Promise<void> = Promise.resolve();
  private failed = false;
  private finishedToolIds = new Set<string>();
  private readonly readTools = new Set<string>();
  private agentToolIds = new Set<string>();
  constructor(private changed: (turn: ActiveTurn, start: boolean) => void,
    private completed: (turn: ActiveTurn, outcome: TurnOutcome) => void,
    private options: { backendKind?: AgentBackendKind; maxOutputChars?: number } = {}) {
    if (options.maxOutputChars !== undefined && (!Number.isSafeInteger(options.maxOutputChars) || options.maxOutputChars < 0))
      throw new Error("invalid_output_limit");
  }
  register(sessionId: string, rpcId: RpcId): ActiveTurn {
    const start = !this.activeTurn;
    if (this.activeTurn?.canceling) throw new UiError(UiErrorCode.Canceling);
    if (!this.activeTurn) {
      const now = Date.now();
      this.activeTurn = { turnId: randomUUID(), sessionId, inFlightPrompts: new Set(), steerCount: 0,
        canceling: false, replayRisk: false, hadToolCalls: false, substantiveProgress: false, textChars: 0, textTruncated: false, thoughtChars: 0, currentSegmentText: "", completedSegments: [],
        completedTools: 0, failedTools: 0, cancelledTools: 0, launchedAgents: 0, lastFinishedTool: undefined, recentTools: [],
        usedSkills: new Set(), explicitSkills: new Set(), activeTools: new Map(), pendingApprovals: new Set(), pendingQuestions: new Set(), startedAt: now, lastActivityAt: now };
      this.failed = false; this.readTools.clear(); this.finishedToolIds.clear(); this.agentToolIds.clear();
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
  approvedTool(tool: Readonly<Record<string, unknown>>): void {
    const turn = this.activeTurn;
    if (!turn) return;
    turn.hadToolCalls = true;
    turn.replayRisk ||= classifyReplayRisk(this.options.backendKind ?? "agy", tool) !== "readonly";
  }
  private observeRisk(turn: ActiveTurn, update: SessionUpdate): void {
    turn.hadToolCalls = true;
    if (turn.replayRisk) return;
    const id = update.toolCallId;
    if (!id?.trim() || isAgentTool(update)) { turn.replayRisk = true; return; }
    // Only a continuation may omit its identity. Never evict a known id and then assume safety.
    if (update.sessionUpdate === "tool_call_update" && update.name == null && this.readTools.has(id)) return;
    if ((!this.readTools.has(id) && this.readTools.size >= MAX_TOOL_IDS) ||
      classifyReplayRisk(this.options.backendKind ?? "agy", update) !== "readonly") turn.replayRisk = true;
    else this.readTools.add(id);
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
    if ((update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") && update.toolCallId) {
      const old = t.activeTools.get(update.toolCallId);
      const status = update.status ?? old?.status ?? "pending";
      const mcp = unwrapMcpTool(update);
      const title = (!update.title?.trim() || update.title.trim() === "call_mcp_tool")
        ? (old?.title?.trim() && old.title.trim() !== "call_mcp_tool" ? old.title : mcp?.qualifiedName ?? old?.title ?? update.title ?? "")
        : update.title;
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
          t.lastFinishedTool = title;
          const outcomeStatus: "completed" | "failed" | "cancelled" = status === "completed" ? "completed" : status === "failed" ? "failed" : "cancelled";
          if (title) {
            t.recentTools = [...(t.recentTools ?? []), { title, status: outcomeStatus }].slice(-3);
          }
          t.activeTools.delete(update.toolCallId); t.substantiveProgress = true;
        } else if (old || t.activeTools.size < MAX_TOOL_IDS) t.activeTools.set(update.toolCallId, { title, status, category });
        else t.activeToolsOverflow = true; // Fail closed: untracked tools must not admit automatic recovery.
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
    if (t.cancelConfirmed && !t.cancelSource && !t.loopAborted && !t.terminationReason) t.terminationReason = "upstream_aborted";
    this.readTools.clear();
    this.activeTurn = undefined;
    this.resolveDone?.(); this.resolveDone = undefined;
    this.completed(t, outcome);
  }
}
