import { extractSkillProposalDirectives } from "../bridge/skill-proposals.js";
import { log, redact, redactSecrets, redactStreamingSecrets } from "../logger.js";
import { extractOutboundFiles, type OutboundFileRequest } from "../bridge/outbound-files.js";
import { turnText, type ActiveTurn, type TurnOutcome } from "../bridge/turn-tracker.js";
import { abortable, sendFormatted, splitText, renderTables, telegramError, telegramRetry } from "./formatter.js";
import { t, type Locale } from "../i18n.js";
import { isThreadNotFoundError } from "./topics.js";
export interface ProgressPort {
  send(text: string, parseMode?: "HTML", signal?: AbortSignal): Promise<number>;
  edit(messageId: number, text: string, parseMode?: "HTML", signal?: AbortSignal, bestEffort?: boolean): Promise<void>;
  typing?(signal?: AbortSignal): Promise<void>;
  sendSkillProposals?: (proposalIds: string[], signal?: AbortSignal, truncated?: number) => Promise<void>;
  sendFiles?: (requests: OutboundFileRequest[], truncated: number, signal?: AbortSignal) => Promise<void>;
}
// Hide an unfinished trailing control line while streaming, but never execute it.
// Keep fenced examples untouched, including longer backtick and tilde fences.
function hidePartialSkillDirective(text: string): string {
  const lines = text.split("\n");
  let fence: { char: string; length: number } | undefined;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!, marker = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && marker[1]![0] === fence.char && marker[1]!.length >= fence.length && !marker[2]!.trim()) fence = undefined;
      continue;
    }
    if (marker) { fence = { char: marker[1]![0]!, length: marker[1]!.length }; continue; }
    if (i !== lines.length - 1) continue;
    const value = line.trim().toLowerCase(), prefix = "[[skill-proposal:";
    if (value.length >= 2 && (prefix.startsWith(value) || /^\[\[skill-proposal:\s*[a-f0-9]{0,64}\s*\]?$/.test(value)))
      lines[i] = "";
  }
  return lines.join("\n");
}
// Redact the whole payload before extraction, trimming, table conversion or Telegram splitting.
// Keep the truncation marker outside the scanner so it cannot conceal a cut-off key prefix.
function safeTurnText(turn: ActiveTurn, streaming: boolean): string {
  const text = turnText({ ...turn, textTruncated: false });
  return (streaming || turn.textTruncated ? redactStreamingSecrets(text) : redactSecrets(text)) +
    (turn.textTruncated ? "\n\n[output truncated]" : "");
}
export class ProgressRenderer {
  private abort = new AbortController();
  private signal: AbortSignal;
  private messageId?: number;
  private previous = "";
  private timer?: ReturnType<typeof setInterval>;
  private typingTimer?: ReturnType<typeof setInterval>;
  private work: Promise<void> = Promise.resolve();
  private flushing = false;
  private typingInFlight = false;
  private ended = false;
  private terminated = false;
  private handleError(error: unknown): void {
    if (this.terminated || this.signal.aborted) return;
    if (isThreadNotFoundError(error)) {
      if (!this.terminated) log("topic_not_found");
      this.terminated = true; this.ended = true;
      if (this.timer) clearInterval(this.timer);
      if (this.typingTimer) clearInterval(this.typingTimer);
    } else log("telegram_error");
  }
  constructor(private port: ProgressPort, private turn: ActiveTurn, intervalMs = 1500,
    private language: Locale | (() => Locale) = "en", typingIntervalMs = 4000, private now: () => number = Date.now, shutdownSignal?: AbortSignal) {
    this.signal = shutdownSignal ? AbortSignal.any([shutdownSignal, this.abort.signal]) : this.abort.signal;
    this.work = this.render(t(this.locale(), "processing"), false)
      .then(() => { this.sendTyping(); })
      .catch(error => this.handleError(error));
    this.timer = setInterval(() => this.flush(), intervalMs);
    this.timer.unref();
    if (this.port.typing && typingIntervalMs > 0) {
      this.typingTimer = setInterval(() => this.sendTyping(), typingIntervalMs);
      this.typingTimer.unref();
    }
  }
  private locale(): Locale { return typeof this.language === "function" ? this.language() : this.language; }
  private sendTyping(): void {
    if (!this.port.typing || this.ended || this.typingInFlight || this.turn.pendingQuestions.size || this.turn.pendingApprovals.size) return;
    this.typingInFlight = true;
    void abortable(this.port.typing(this.signal), this.signal).catch(error => { if (isThreadNotFoundError(error)) this.handleError(error); })
      .finally(() => { this.typingInFlight = false; });
  }
  update(turn: ActiveTurn): void { this.turn = turn; }
  flush(): void {
    if (this.ended || this.flushing) return;
    this.flushing = true;
    this.work = this.work.then(async () => {
      if (this.terminated) return;
      const turn = this.turn, locale = this.locale();
      const tools = [...turn.activeTools.values()].slice(-3).map(tool => t(locale, tool.category === "agent" ? "agentProgress" : "toolProgress", {
        title: redact(tool.title, locale).slice(0, 100) || t(locale, "tool"),
        status: t(locale, tool.status === "pending" ? "toolPending" : "toolRunning"),
      }));
      if (turn.activeTools.size > 3) tools.push(t(locale, "moreToolsProgress", { count: turn.activeTools.size - 3 }));
      let status = turn.canceling ? t(locale, "cancellingProgress") : turn.pendingQuestions.size ? t(locale, "waitingQuestion") :
        turn.pendingApprovals.size ? t(locale, "waitingApproval") : tools.length ? tools.join("\n") : t(locale, turn.thoughtChars ? "thinking" : "processing");
      const elapsed = Math.max(0, Math.floor((this.now() - turn.startedAt) / 15_000) * 15);
      if (!turn.canceling && !turn.pendingApprovals.size && !turn.pendingQuestions.size &&
        (turn.launchedAgents > 0 || turn.completedTools + turn.failedTools + turn.cancelledTools > 0 || turn.activeTools.size > 1 || elapsed >= 15)) {
        if (!turn.currentSegmentText.trim()) {
          const recent = turn.recentTools ?? [];
          if (!turn.activeTools.size && turn.lastFinishedTool) {
            const earlier = recent.slice(0, -1).slice(-2);
            for (const step of earlier) {
              const mark = step.status === "completed" ? "✓" : step.status === "failed" ? "✗" : "⊘";
              status += `\n${mark} ${redact(step.title, locale).slice(0, 60)}`;
            }
            status += "\n" + t(locale, "lastFinishedProgress", { title: redact(turn.lastFinishedTool, locale).slice(0, 60) });
          } else if (turn.activeTools.size && recent.length) {
            for (const step of recent.slice(-2)) {
              const mark = step.status === "completed" ? "✓" : step.status === "failed" ? "✗" : "⊘";
              status += `\n${mark} ${redact(step.title, locale).slice(0, 60)}`;
            }
          }
        }
        const summary: string[] = [];
        if (turn.launchedAgents) summary.push(t(locale, "agentsSummary", { count: turn.launchedAgents }));
        if (turn.completedTools) summary.push(t(locale, "completedToolsSummary", { done: turn.completedTools }));
        if (turn.failedTools) summary.push(t(locale, "failedToolsSummary", { failed: turn.failedTools }));
        if (turn.cancelledTools) summary.push(t(locale, "cancelledToolsSummary", { count: turn.cancelledTools }));
        if (elapsed >= 15) summary.push(t(locale, "elapsedProgress", { seconds: elapsed }));
        if (summary.length) status += "\n" + summary.join(" · ");
      }
      const steer = turn.steerCount ? t(locale, "steerProgress", { count: turn.steerCount }) : "";
      // Partial Markdown is deliberately rendered as plain text.
      await this.render(status + steer + "\n\n" + extractOutboundFiles(extractSkillProposalDirectives(hidePartialSkillDirective(safeTurnText(turn, true))).text).text.slice(-3200), false);
    }).catch(error => this.handleError(error)).finally(() => { this.flushing = false; });
  }
  private async render(text: string, formatted: boolean): Promise<void> {
    if (this.terminated || (text === this.previous && this.messageId !== undefined)) return;
    const send = async (body: string, mode?: "HTML") => {
      if (this.messageId === undefined) this.messageId = await abortable(this.port.send(body, mode, this.signal), this.signal);
      else {
        try { await abortable(this.port.edit(this.messageId, body, mode, this.signal, !formatted && !this.ended), this.signal); }
        catch (error) {
          const e = telegramError(error);
          if (e.error_code === 400 && /message is not modified/i.test(e.description ?? "")) return;
          if (e.error_code === 400 && /message to edit not found|message can't be edited/i.test(e.description ?? "")) {
            this.messageId = await abortable(this.port.send(body, mode, this.signal), this.signal); return;
          }
          throw error;
        }
      }
    };
    if (formatted) await sendFormatted(text, send, undefined, this.signal);
    else await telegramRetry(() => send(text), undefined, this.signal);
    this.previous = text;
  }
  finish(turn: ActiveTurn, outcome: TurnOutcome): Promise<void> {
    if (this.ended) return this.work;
    this.ended = true; this.turn = turn;
    if (this.timer) clearInterval(this.timer);
    if (this.typingTimer) clearInterval(this.typingTimer);
    this.work = this.work.then(async () => {
      if (this.terminated) return;
      const proposals = extractSkillProposalDirectives(safeTurnText(turn, outcome !== "completed"));
      const text = proposals.text;
      const outbound = outcome === "completed" ? extractOutboundFiles(text) : undefined;
      const locale = this.locale(), status = t(locale, outcome === "failed" && turn.failureKind === "overloaded" ? "failedOverloaded" :
        outcome === "failed" && turn.failureKind === "rate_limited" ? "failedRateLimited" : outcome);
      const result = outbound ? (outbound.text.trim() ? outbound.text : outbound.requests.length
        ? t(locale, "outboundCompleted", { count: outbound.requests.length }) : status) : status + (text ? "\n\n" + text : "");
      const chunks = splitText(renderTables(result));
      if (chunks.length === 1 && chunks[0]!.length <= 3800) await this.render(chunks[0]!, true);
      else {
        await this.render(t(locale, "progressSummary", { status, seconds: Math.max(0, Math.round((this.now() - turn.startedAt) / 1000)), chunks: chunks.length }), false);
        for (const chunk of chunks) {
          if (this.terminated) return;
          await sendFormatted(chunk, (body, mode) => this.port.send(body, mode, this.signal), undefined, this.signal);
        }
      }
      if (!this.terminated && outcome === "completed" && (proposals.proposalIds.length || proposals.truncated))
        await abortable(this.port.sendSkillProposals?.(proposals.proposalIds, this.signal, proposals.truncated) ?? Promise.resolve(), this.signal);
      if (!this.terminated && outbound && (outbound.requests.length || outbound.truncated)) await abortable(this.port.sendFiles?.(outbound.requests, outbound.truncated, this.signal) ?? Promise.resolve(), this.signal);
    }).catch(error => this.handleError(error));
    return this.work;
  }
  async dispose(_discard = false): Promise<void> {
    // Disposal cancels in-flight ports and discards queued renders/final output.
    this.terminated = true;
    this.abort.abort();
    this.ended = true;
    if (this.timer) clearInterval(this.timer);
    if (this.typingTimer) clearInterval(this.typingTimer);
    await abortable(this.work, this.signal).catch(() => {});
  }
}
