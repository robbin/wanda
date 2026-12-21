import { fenceScanner } from "../core/fences.js";
import { extractReactionDirectives, parseAgentOutput, resolveTurnReaction, turnReactionContext } from "../bridge/agent-output.js";
import type { HistoryOrigin } from "../bridge/memory/history.js";
import type { ActiveTurnView as ActiveTurn } from "../bridge/session/types.js";
import { viewTurnText as turnText, type ToolSummary, type TurnOutcome } from "../bridge/session/turn-tracker.js";
import { t, type Locale } from "../i18n.js";
import { redact } from "../logger.js";
import { replyChunks } from "./formatter.js";
import { displayWidth } from "./markdown.js";

// Hide an unfinished trailing control line while streaming, but never execute it.
// Keep fenced examples untouched, including longer backtick and tilde fences.
function hidePartialControlDirectives(text: string): string {
  const lines = text.split("\n");
  const fenced = fenceScanner();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (fenced(line) || i !== lines.length - 1) continue;
    // A provisional credential marker may replace the last letter of a directive prefix.
    const value = line.trim().toLowerCase().replace(/\[credential hidden\]$/, "");
    if (value.length >= 2 && ("[[skill-proposal:".startsWith(value) ||
      ["[[send-file:", "[[react:"].some(prefix => prefix.startsWith(value) || (value.startsWith(prefix) && !value.endsWith("]]"))) ||
      /^\[\[skill-proposal:\s*[a-f0-9]{0,8}\s*\]?$/.test(value)))
      lines[i] = "";
  }
  return lines.join("\n");
}
const PROGRESS_TITLE_MAX_COLS = 30;
export function truncateProgressTitle(raw: string, maxCols = PROGRESS_TITLE_MAX_COLS): string {
  const text = raw.replace(/\s+/g, " ").trim();
  if (!text) return "";
  if (displayWidth(text) <= maxCols) return text;
  const budget = Math.max(1, maxCols - 1);
  let out = "", cols = 0, lastSpaceOut = "", nextCh = "";
  for (const ch of text) {
    const w = displayWidth(ch);
    if (cols + w > budget) { nextCh = ch; break; }
    if (ch === " " && cols >= Math.floor(budget * 0.6)) lastSpaceOut = out;
    out += ch;
    cols += w;
  }
  return (nextCh === " " ? out : lastSpaceOut || out).trimEnd() + "…";
}
function latestActiveTool(turn: ActiveTurn): Readonly<ToolSummary> | undefined {
  if (!turn.activeTools.size) return;
  if (turn.latestActiveToolId !== undefined) return turn.activeTools.get(turn.latestActiveToolId);
  // Also support externally constructed turns without the tracker’s tail index.
  let latest: Readonly<ToolSummary> | undefined;
  for (const tool of turn.activeTools.values()) latest = tool;
  return latest;
}

export function transitionKey(turn: ActiveTurn): string {
  const latest = latestActiveTool(turn);
  return [turn.canceling, !!turn.pendingQuestions.size, !!turn.pendingApprovals.size, turn.activeTools.size,
    turn.completedTools + turn.failedTools + turn.cancelledTools + turn.launchedAgents, turn.steerCount,
    !!turn.thoughtChars, !!(turn.textChars || turn.completedSegments.length || turn.currentSegmentText.length),
    !!(turn.recentTools?.length || turn.lastFinishedTool), latest?.category ?? "", latest?.title.slice(0, 64) ?? ""].join(":");
}

export function formatPreview(turn: ActiveTurn): string {
  // Redact the complete stream before removing directives or slicing its tail.
  const clean = hidePartialControlDirectives(turnText(turn, true));
  return parseAgentOutput(clean).outbound.text.slice(-3200);
}

export function formatProgress(turn: ActiveTurn, locale: Locale, elapsedMs: number, delay = 2000) {
  const latestTool = latestActiveTool(turn);
  const extraCount = Math.max(0, turn.activeTools.size - 1);
  const extraSuffix = extraCount > 0 ? " " + t(locale, "moreToolsProgress", { count: extraCount }) : "";
  const activeLine = latestTool ? t(locale, latestTool.category === "agent" ? "agentProgress" : "toolProgress", {
    title: truncateProgressTitle(redact(latestTool.title, locale), Math.max(12, PROGRESS_TITLE_MAX_COLS - displayWidth(extraSuffix))) || t(locale, "tool"),
  }) + extraSuffix : undefined;
  const step = elapsedMs < 30000 ? 5 : 10;
  const elapsed = Math.floor(elapsedMs / (step * 1000)) * step;
  let nextHeartbeatMs = (elapsed + step) * 1000;
  const hasCurrent = !!turn.currentSegmentText.trim();
  const silent = !latestTool && !hasCurrent && !turn.completedSegments.length;
  const thinking = silent && (turn.thoughtChars > 0 || elapsedMs >= delay);
  if (silent && !thinking) nextHeartbeatMs = Math.min(nextHeartbeatMs, delay);
  let status = turn.canceling ? t(locale, "cancellingProgress") : turn.pendingQuestions.size ? t(locale, "waitingQuestion") :
    turn.pendingApprovals.size ? t(locale, "waitingApproval") : activeLine ?? t(locale, thinking ? "thinking" : "processing");
  if (!turn.canceling && !turn.pendingApprovals.size && !turn.pendingQuestions.size &&
    (turn.launchedAgents > 0 || turn.completedTools + turn.failedTools + turn.cancelledTools > 0 || turn.activeTools.size > 1 || elapsed >= 5)) {
    const lastStep = turn.recentTools?.at(-1) ?? (turn.lastFinishedTool ? { title: turn.lastFinishedTool, status: "completed" as const } : undefined);
    if (lastStep) {
      const title = truncateProgressTitle(redact(lastStep.title, locale)) || t(locale, "tool");
      status += "\n" + (lastStep.status === "completed"
        ? t(locale, "lastFinishedProgress", { title })
        : `${lastStep.status === "failed" ? "✗" : "⊘"} ${title}`);
    }
    const summary: string[] = [];
    if (turn.launchedAgents) summary.push(t(locale, "agentsSummary", { count: turn.launchedAgents }));
    if (turn.completedTools) summary.push(t(locale, "completedToolsSummary", { done: turn.completedTools }));
    if (turn.failedTools) summary.push(t(locale, "failedToolsSummary", { failed: turn.failedTools }));
    if (turn.cancelledTools) summary.push(t(locale, "cancelledToolsSummary", { count: turn.cancelledTools }));
    if (elapsed >= 5) summary.push(t(locale, "elapsedProgress", { seconds: elapsed }));
    if (summary.length) status += "\n" + summary.join(" · ");
  }
  const steer = turn.steerCount ? t(locale, "steerProgress", { count: turn.steerCount }) : "";
  return { status: status + steer, nextHeartbeatMs };
}

export function formatFinalReply(turn: ActiveTurn, outcome: TurnOutcome, locale: Locale, footer?: string, origin: HistoryOrigin = "interactive") {
  const denied = turn.terminationReason === "permission_denied";
  const body = denied ? "" : turnText(turn, outcome !== "completed");
  const parsed = parseAgentOutput(body);
  const { proposals } = parsed;
  const { reaction, reactionOnly, displayText } = resolveTurnReaction(parsed, turnReactionContext(turn, origin, outcome));
  // Failed replies keep file directives as inert text. Never offer files or proposal cards.
  const outbound = outcome === "completed" ? parsed.outbound : undefined;
  const text = outbound ? displayText : extractReactionDirectives(proposals.text).text;
  const status = t(locale, denied ? "permissionDeniedStop" : turn.terminationReason === "upstream_aborted" ? "upstreamAborted" :
    outcome === "failed" && turn.failureKind === "overloaded" ? "failedOverloaded" :
    outcome === "failed" && turn.failureKind === "rate_limited" ? "failedRateLimited" :
    outcome === "failed" && turn.failureKind === "payment_required" ? "failedPaymentRequired" : outcome);
  const result = outbound ? text || (outbound.requests.length
    ? t(locale, "outboundCompleted", { count: outbound.requests.length }) : status) : status + (text ? "\n\n" + text : "");
  const chunks = replyChunks(result, outcome === "completed" && !reactionOnly ? footer : undefined);
  const summary = (elapsedMs: number) => t(locale, "progressSummary", {
    status, seconds: Math.max(0, Math.round(elapsedMs / 1000)), chunks: chunks.length,
  });
  const single = chunks.length === 1 ? chunks[0] : undefined;
  return { proposals, outbound, reaction, reactionOnly, chunks, single, summary };
}
