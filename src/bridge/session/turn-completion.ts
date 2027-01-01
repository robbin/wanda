import { parseChatKey } from "../chat-key.js";
import { appendHistoryChecked, type HistoryOrigin, type HistoryReactionMetadata } from "../memory/history.js";
import { parseAgentOutput, resolveTurnReaction, turnReactionContext } from "../agent-output.js";
import { recordSkillUsage } from "../skills/usage.js";
import { RETRY_TTL, type FailedInputs } from "./failed-inputs.js";
import type { InteractionCoordinator } from "./interactions.js";
import type { SessionEnvironment, SessionRuntimes } from "./runtime.js";
import type { SessionTaskQueue } from "./task-queue.js";
import { turnText, type ActiveTurn, type TurnOutcome } from "./turn-tracker.js";
import type { Runtime } from "./types.js";
import type { Watch } from "./watch.js";

interface CompletionPorts {
  runtimes: Pick<SessionRuntimes, "get" | "memoryOptions" | "markInstructionsPending">;
  interactions: Pick<InteractionCoordinator, "invalidateApprovals" | "invalidateQuestions">;
  queue: Pick<SessionTaskQueue, "pause" | "schedule">;
  watch: Pick<Watch, "finish">;
  failedInputs: Pick<FailedInputs, "fail" | "delete">;
  recoveryTarget(): string | undefined;
}

/** Synchronous completion fence: revoke old cards before publishing the end or advancing the queue. */
export class TurnCompletion {
  constructor(private readonly env: Pick<SessionEnvironment, "config" | "controls" | "now" | "emit" | "isStopping">,
    private readonly host: CompletionPorts) {}

  complete(chatKey: string, r: Runtime, turn: ActiveTurn, outcome: TurnOutcome) {
    r.idleMs = 0;
    const origin = r.archiveOrigin;
    const reactionContext = turnReactionContext(turn, origin, outcome);
    const hadToolCalls = reactionContext.toolCount > 0;
    turn.hadToolCalls = hadToolCalls; // Preserve evidence before clearing active tools for turn-end listeners.
    if (turn.activeTools.size > 0) turn.hadUnsettledTools = true;
    const revision = r.inputRevision;
    const eligible = origin === "interactive" && r.interactiveInputRevision === revision && outcome !== "completed" &&
      !turn.cancelSource && !turn.loopAborted && turn.terminationReason !== "authentication_required" && !this.env.isStopping() &&
      !this.env.controls.isDeleting(chatKey);
    const fallback = eligible && turn.failureKind === "rate_limited" && !!this.host.recoveryTarget();
    const expiresAt = Date.now() + RETRY_TTL;
    const retryOffer = eligible && turn.steerCount === 0 ? this.host.failedInputs.fail(chatKey, revision, {
      failureId: turn.turnId, expiresAt, replayRisk: turn.replayRisk || !!turn.activeToolsOverflow,
      reason: turn.terminationReason === "upstream_aborted" ? "upstream_aborted" : turn.failureKind ?? "unknown",
    }, r.session?.options ?? [], fallback && !hadToolCalls) : undefined;
    if (!retryOffer) this.host.failedInputs.delete(chatKey);
    r.retryOffered = !!retryOffer;
    if (fallback) r.rateLimitRevision = revision;
    r.interactiveInputRevision = undefined;
    this.host.watch.finish(turn.sessionId);
    // TurnTracker detaches the turn before this callback. Clear the event
    // snapshot before listeners see the corresponding card-end events.
    turn.pendingApprovals.clear(); turn.pendingQuestions.clear(); turn.activeTools.clear();
    this.host.interactions.invalidateApprovals(chatKey, { code: "ended" });
    this.host.interactions.invalidateQuestions(chatKey, { code: "ended" });

    if (r.compactFlushPending?.turn === turn) r.compactFlushPending.outcome = outcome;
    if (r.session?.compactTurn === turn) {
      r.session.compactTurn = undefined;
      if (outcome === "completed" && !turn.abnormalStop && !turn.loopAborted)
        this.host.runtimes.markInstructionsPending(chatKey, r, { expectedSessionId: turn.sessionId });
    }
    let archiveId: string | undefined;
    if (r.archiveTurn && turn.terminationReason !== "permission_denied") {
      const parsed = parseAgentOutput(turnText(turn, outcome !== "completed"));
      const resolved = outcome === "completed" ? resolveTurnReaction(parsed, reactionContext) : undefined;
      archiveId = this.archive(chatKey, "assistant", resolved ? "message" : "partial", resolved?.displayText ?? parsed.outbound.text,
        turn.sessionId, origin, resolved?.reaction ? {
          reaction: resolved.reaction, reactionOnly: resolved.reactionOnly ? true : undefined, reactionTarget: turn.userArchiveId,
        } : undefined);
    }
    this.env.emit({ kind: "turn-end", chatKey, turn, outcome, origin, retryOffer, rateLimitPending: fallback,
      ...(archiveId && { archiveId }), ...(turn.userArchiveId && { userArchiveId: turn.userArchiveId }) });
    if (fallback) this.env.emit({ kind: "rate-limit-detected", chatKey, hadToolCalls, revision, expiresAt, retryOffer });
    if (origin === "interactive") {
      try { recordSkillUsage(this.host.runtimes.memoryOptions(), { skills: [...turn.usedSkills], explicitSkills: [...turn.explicitSkills],
        channel: this.env.config.channel ?? "telegram", hadFailure: outcome !== "completed" || turn.failedTools > 0 }); } catch { /* Best-effort observation. */ }
    }
    if (outcome === "completed") this.warnContext(chatKey, turn.sessionId);
    if (outcome !== "completed" || turn.loopAborted) this.host.queue.pause(chatKey, r);
    else this.host.queue.schedule(chatKey, r);
  }
  archive(chatKey: string, role: "user" | "assistant", kind: "message" | "async" | "partial", text: string,
    sessionId?: string, origin: HistoryOrigin = "interactive", metadata?: HistoryReactionMetadata): string | undefined {
    const state = this.host.runtimes.get(chatKey)?.state;
    const result = appendHistoryChecked({ ...this.host.runtimes.memoryOptions(), now: new Date(this.env.now()), historyArchiveEnabled: this.env.config.historyArchiveEnabled ?? true }, {
      ...metadata, role, kind, origin, text, chatKey, threadId: parseChatKey(chatKey).threadId,
      sessionId: sessionId ?? state?.activeSessionId, cwd: state?.activeSessionCwd,
    });
    return result.status === "appended" ? result.id : undefined;
  }
  private warnContext(chatKey: string, sessionId: string): void {
    const r = this.host.runtimes.get(chatKey), warn = this.env.config.contextWarnPercent ?? 75;
    if (!warn || !r?.session?.contextUsage || r.session.contextUsage.estimated || r.state.activeSessionId !== sessionId) return;
    const { used, size } = r.session.contextUsage, percent = used / size * 100;
    const tier = warn < 90 && percent >= 90 ? 2 : percent >= warn ? 1 : 0;
    if (tier > r.session.contextWarnTier) {
      r.session.contextWarnTier = tier;
      this.env.emit({ kind: "context-warning", chatKey, sessionId, tier: tier as 1 | 2, usage: { used, size, percent } });
    }
  }
}
