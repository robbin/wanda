import { getSecretRegistryRevision } from "../core/secrets.js";
import type { HistoryOrigin } from "../bridge/memory/history.js";
import type { OutboundFileRequest } from "../bridge/agent-output.js";
import { log, logTelegramError } from "../logger.js";
import type { ActiveTurnView as ActiveTurn } from "../bridge/session/types.js";
import type { TurnOutcome } from "../bridge/session/turn-tracker.js";
import { abortable, sendFormatted, telegramError, type FormattedChunk } from "./formatter.js";
import { formatFinalReply, formatPreview, formatProgress, transitionKey } from "./progress-format.js";
import { t, type Locale } from "../i18n.js";
import { isThreadNotFoundError } from "./topics.js";
import { DeletedTopicError } from "./ui-host.js";
export type AckResult =
  | { status: "ok"; messageId: number; anchorSeq: number }
  | { status: "failed" }
  | { status: "terminal"; error: unknown };
export interface InitialAckHandle {
  readonly startedAt: number;
  readonly initialText: string;
  readonly ready: Promise<AckResult>;
  abort(): void;
}
export interface ProgressRendererOptions {
  initialAck?: InitialAckHandle;
  minTransitionMs?: number;
  thinkingDelayMs?: number;
  autoSchedule?: boolean;
}
export interface ProgressPort {
  adoptAnchor?(anchorSeq: number): void;
  send(text: string, parseMode?: "HTML", signal?: AbortSignal): Promise<number>;
  edit(messageId: number, text: string, parseMode?: "HTML", signal?: AbortSignal, bestEffort?: boolean): Promise<void>;
  delete?: (messageId: number, signal?: AbortSignal) => Promise<boolean>;
  react?: (emoji: string, signal: AbortSignal) => Promise<boolean>;
  isDisplaced?: () => boolean;
  withOutputLock?: <T>(action: () => Promise<T>, signal?: AbortSignal) => Promise<T>;
  typing?(signal?: AbortSignal): Promise<void>;
  sendSkillProposals?: (proposalIds: string[], signal?: AbortSignal, truncated?: number) => Promise<void>;
  sendFiles?: (requests: OutboundFileRequest[], truncated: number, signal?: AbortSignal) => Promise<void>;
}

export { truncateProgressTitle } from "./progress-format.js";

interface StreamingPreviewCache {
  secretRevision: number;
  completedCount: number;
  lastCompletedSegment?: string;
  currentSegmentText: string;
  textTruncated: boolean;
  previewBody: string;
}
export class ProgressRenderer {
  private abort = new AbortController();
  private signal: AbortSignal;
  private messageId?: number;
  private previous = "";
  private timer?: ReturnType<typeof setTimeout>;
  private scheduledAt = Infinity;
  private readonly startedAt: number;
  private lastRenderAt: number;
  private heartbeatAt: number;
  private rateLimitUntil = 0;
  private initialized = false;
  private transition: string;
  private dirtyTransition = false;
  private dirtyText = false;
  private preview?: StreamingPreviewCache;
  private typingTimer?: ReturnType<typeof setInterval>;
  private work: Promise<void> = Promise.resolve();
  private flushing = false;
  private typingInFlight = false;
  private ended = false;
  private terminated = false;
  private isTerminalError(error: unknown): boolean {
    return this.terminated || this.signal.aborted || isThreadNotFoundError(error) || error instanceof DeletedTopicError ||
      (error instanceof Error && error.name === "AbortError");
  }
  private handleError(error: unknown): void {
    if (this.terminated) return;
    if (this.isTerminalError(error)) {
      if (isThreadNotFoundError(error)) log("topic_not_found");
      this.terminated = true; this.ended = true;
      this.stopTimers();
    } else logTelegramError(error);
  }
  constructor(private port: ProgressPort, private turn: ActiveTurn, private intervalMs = 1500,
    private language: Locale | (() => Locale) = "en", private typingIntervalMs = 4000,
    private now: () => number = Date.now, shutdownSignal?: AbortSignal, private options: ProgressRendererOptions = {}) {
    this.signal = shutdownSignal ? AbortSignal.any([shutdownSignal, this.abort.signal]) : this.abort.signal;
    this.startedAt = Math.min(options.initialAck?.startedAt ?? turn.startedAt, turn.startedAt);
    this.lastRenderAt = this.startedAt;
    this.heartbeatAt = this.startedAt + Math.min(options.thinkingDelayMs ?? 2000, 5000);
    this.transition = transitionKey(turn);
    this.work = this.initialize(options.initialAck).catch(error => this.handleError(error)).finally(() => {
      this.initialized = true;
      this.syncTyping();
      this.scheduleNext();
    });
  }
  private async initialize(ack?: InitialAckHandle): Promise<void> {
    if (ack) {
      // Never wait on a queued send from inside the output lock.
      const result = await abortable(ack.ready, this.signal);
      if (this.terminated || this.signal.aborted) return;
      if (result.status === "terminal") {
        this.handleError(result.error);
        this.terminated = this.ended = true;
        return;
      }
      if (result.status === "ok") {
        this.port.adoptAnchor?.(result.anchorSeq);
        this.messageId = result.messageId;
        this.previous = ack.initialText;
      } else if (this.ended || this.waitingForUser()) return;
    }
    if (this.messageId === undefined) await this.render(t(this.locale(), "processing"));
    this.lastRenderAt = this.now();
    if (this.messageId !== undefined) this.sendTyping();
  }
  private stopTimers(): void {
    clearTimeout(this.timer);
    clearInterval(this.typingTimer);
    this.timer = this.typingTimer = undefined;
  }
  private syncTyping(): void {
    if (!this.initialized || !this.port.typing || this.typingIntervalMs <= 0) return;
    if (this.ended || this.signal.aborted || this.turn.canceling || this.waitingForUser()) {
      clearInterval(this.typingTimer);
      this.typingTimer = undefined;
    } else if (!this.typingTimer) {
      this.typingTimer = setInterval(() => this.sendTyping(), this.typingIntervalMs);
      this.typingTimer.unref();
    }
  }
  private locale(): Locale { return typeof this.language === "function" ? this.language() : this.language; }
  private sendTyping(): void {
    if (!this.port.typing || this.ended || this.signal.aborted || this.turn.canceling || this.typingInFlight || this.waitingForUser()) return;
    this.typingInFlight = true;
    void abortable(this.port.typing(this.signal), this.signal).catch(error => {
      if (isThreadNotFoundError(error) || error instanceof DeletedTopicError) this.handleError(error);
    }).finally(() => { this.typingInFlight = false; });
  }
  private waitingForUser(): boolean {
    return this.turn.pendingApprovals.size > 0 || this.turn.pendingQuestions.size > 0;
  }
  private runLocked<T>(action: () => Promise<T>): Promise<T> {
    return this.port.withOutputLock ? abortable(this.port.withOutputLock(action, this.signal), this.signal) : action();
  }
  private async tryReact(emoji: string): Promise<boolean> {
    if (!this.port.react || this.terminated || this.signal.aborted) return false;
    try { return await abortable(this.port.react(emoji, this.signal), this.signal); }
    catch (error) {
      if (this.isTerminalError(error)) throw error;
      return false;
    }
  }
  private async tryDelete(messageId: number): Promise<boolean> {
    if (!this.port.delete) return false;
    try {
      return await abortable(this.port.delete(messageId, this.signal), this.signal);
    } catch (error) {
      if (this.isTerminalError(error)) throw error;
      return false;
    }
  }
  private async retirePlaceholder(summary: string): Promise<void> {
    if (this.messageId === undefined) return;
    const deleted = await this.tryDelete(this.messageId);
    if (this.terminated) return;
    if (!deleted) {
      try { await abortable(this.port.edit(this.messageId, summary, undefined, this.signal, false), this.signal); }
      catch (error) { if (this.isTerminalError(error)) throw error; }
    }
    this.messageId = undefined;
    this.previous = "";
  }
  private previewBody(turn: ActiveTurn): string {
    const secretRevision = getSecretRegistryRevision(), completedCount = turn.completedSegments.length;
    const lastCompletedSegment = turn.completedSegments.at(-1), currentSegmentText = turn.currentSegmentText;
    const textTruncated = !!turn.textTruncated, cached = this.preview;
    if (cached && cached.secretRevision === secretRevision && cached.completedCount === completedCount &&
      cached.lastCompletedSegment === lastCompletedSegment && cached.currentSegmentText === currentSegmentText &&
      cached.textTruncated === textTruncated) return cached.previewBody;
    const previewBody = formatPreview(turn);
    this.preview = { secretRevision, completedCount, lastCompletedSegment, currentSegmentText, textTruncated, previewBody };
    return previewBody;
  }
  private formatFlushText(turn: ActiveTurn): string {
    const { status, nextHeartbeatMs } = formatProgress(turn, this.locale(),
      Math.max(0, this.now() - this.startedAt), this.options.thinkingDelayMs);
    this.heartbeatAt = this.startedAt + nextHeartbeatMs;
    return status + "\n\n" + this.previewBody(turn);
  }
  update(turn: ActiveTurn): void {
    if (this.ended) return;
    this.turn = turn;
    const key = transitionKey(turn);
    if (key !== this.transition) this.syncInteractionState();
    else { this.dirtyText = true; this.scheduleNext(); }
  }
  syncInteractionState(): void {
    if (this.ended) return;
    this.transition = transitionKey(this.turn);
    this.dirtyTransition = true;
    this.syncTyping();
    this.scheduleNext();
  }
  private scheduleNext(): void {
    if (this.options.autoSchedule === false || !this.initialized || this.ended || this.signal.aborted || this.flushing) return;
    const paused = this.waitingForUser() || this.turn.canceling;
    const desired = this.dirtyTransition ? this.lastRenderAt + (this.options.minTransitionMs ?? 900)
      : this.dirtyText ? this.lastRenderAt + this.intervalMs : Infinity;
    const target = Math.max(this.rateLimitUntil, Math.min(desired, paused ? Infinity : this.heartbeatAt));
    if (target >= this.scheduledAt) return;
    clearTimeout(this.timer);
    this.scheduledAt = target;
    this.timer = setTimeout(() => this.flush(), Math.max(0, target - this.now()));
    this.timer.unref();
  }
  flush(): void {
    if (this.ended || this.flushing || this.signal.aborted) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.scheduledAt = Infinity;
    if (this.now() < this.rateLimitUntil) { this.scheduleNext(); return; }
    this.flushing = true;
    this.dirtyText = this.dirtyTransition = false;
    this.work = this.work.then(async () => {
      if (this.terminated || this.ended) return;
      this.lastRenderAt = this.now();
      if (this.messageId === undefined && this.waitingForUser()) return;
      if (this.messageId !== undefined && this.port.isDisplaced?.() && !this.waitingForUser()) {
        const deleted = await this.tryDelete(this.messageId);
        if (this.terminated) return;
        if (this.ended) {
          if (deleted) { this.messageId = undefined; this.previous = ""; }
          return;
        }
        if (this.waitingForUser()) {
          if (deleted) { this.messageId = undefined; this.previous = ""; }
          else await this.render(this.formatFlushText(this.turn));
          return;
        }
        this.messageId = undefined;
        this.previous = "";
      }
      if (this.terminated || this.ended) return;
      await this.render(this.formatFlushText(this.turn));
    }).catch(error => {
      this.handleError(error);
      // Waiting and cancelling have no heartbeat to repair a missed transition.
      if (!this.ended) this.deferPreview(1000);
    }).finally(() => { this.flushing = false; this.scheduleNext(); });
  }
  private deferPreview(delayMs: number): void {
    this.rateLimitUntil = Math.max(this.rateLimitUntil, this.now() + delayMs);
    this.dirtyTransition = true;
  }
  // Only final chunks are formatted and retried; previews must never sleep on a 429.
  private async render(text: string | FormattedChunk): Promise<void> {
    const streaming = typeof text === "string";
    const plain = streaming ? text : text.plain;
    if (this.terminated || (plain === this.previous && this.messageId !== undefined)) return;
    let skipped = false;
    const send = async (body: string, mode?: "HTML") => {
      if (this.terminated || (streaming && this.ended)) { skipped = true; return; }
      if (this.messageId === undefined) {
        if (streaming && this.waitingForUser()) { skipped = true; return; }
        this.messageId = await abortable(this.port.send(body, mode, this.signal), this.signal);
      } else {
        try { await abortable(this.port.edit(this.messageId, body, mode, this.signal, streaming && !this.ended), this.signal); }
        catch (error) {
          const e = telegramError(error);
          if (e.error_code === 400 && /message is not modified/i.test(e.description ?? "")) return;
          if (e.error_code === 400 && /message to edit not found|message can't be edited/i.test(e.description ?? "")) {
            if (streaming && (this.ended || this.waitingForUser())) {
              this.messageId = undefined;
              this.previous = "";
              skipped = true;
              return;
            }
            this.messageId = await abortable(this.port.send(body, mode, this.signal), this.signal); return;
          }
          throw error;
        }
      }
    };
    if (!streaming) await sendFormatted(text, send, undefined, this.signal);
    else {
      try { await send(text); }
      catch (error) {
        const e = telegramError(error);
        if (e.error_code !== 429) throw error;
        const seconds = e.parameters?.retry_after;
        const delay = typeof seconds === "number" && Number.isFinite(seconds) ? Math.max(0.5, Math.min(60, seconds)) : 1;
        this.deferPreview(delay * 1000);
        return;
      }
    }
    if (!skipped) this.previous = plain;
  }
  finish(turn: ActiveTurn, outcome: TurnOutcome, footer?: string, origin?: HistoryOrigin): Promise<void> {
    if (this.ended) return this.work;
    this.ended = true; this.turn = turn;
    this.stopTimers();
    this.work = this.work.then(async () => {
      if (this.terminated || this.signal.aborted) return;
      const { proposals, outbound, reaction, reactionOnly, chunks, single, summary } = formatFinalReply(turn, outcome, this.locale(), footer, origin);
      if (single && single.plain.length <= 3800 && (!footer || (single.html?.length ?? 0) <= 3800)) {
        const deliverAtBottom = async () => {
          await this.retirePlaceholder(summary(this.now() - this.startedAt));
          if (this.terminated) return;
          await sendFormatted(single, (body, mode) => this.port.send(body, mode, this.signal), undefined, this.signal);
        };
        await this.runLocked(async () => {
          if (this.terminated || this.signal.aborted) return;
          if (reactionOnly && reaction) {
            const reacted = await this.tryReact(reaction);
            if (this.terminated || this.signal.aborted) return;
            if (this.messageId !== undefined && (reacted || this.port.isDisplaced?.())) {
              if (await this.tryDelete(this.messageId)) this.messageId = undefined;
            }
            // If deletion failed, replace the placeholder even when the native reaction succeeded.
            if (!this.signal.aborted && (!reacted || this.messageId !== undefined)) await this.render(single);
            return;
          }
          if (this.messageId !== undefined && this.port.isDisplaced?.()) {
            await deliverAtBottom();
          } else {
            await this.render(single);
            if (!this.terminated && this.messageId !== undefined && this.port.isDisplaced?.()) {
              await deliverAtBottom();
            }
          }
        });
      } else {
        // Keep the preview until part one lands. Each attempt acquires its own
        // output slot, so retries cannot lock out cards or other chat traffic.
        for (const [index, chunk] of chunks.entries()) {
          if (this.terminated) return;
          await sendFormatted(chunk, (body, mode) => this.port.send(body, mode, this.signal), undefined, this.signal);
          if (!index && !this.terminated) await this.retirePlaceholder(summary(this.now() - this.startedAt));
        }
      }
      if (reaction && !reactionOnly) await this.tryReact(reaction);
      if (!this.terminated && outcome === "completed" && (proposals.proposalIds.length || proposals.truncated))
        await abortable(this.port.sendSkillProposals?.(proposals.proposalIds, this.signal, proposals.truncated) ?? Promise.resolve(), this.signal);
      if (!this.terminated && outbound && (outbound.requests.length || outbound.truncated)) await abortable(this.port.sendFiles?.(outbound.requests, outbound.truncated, this.signal) ?? Promise.resolve(), this.signal);
    }).catch(error => this.handleError(error));
    return this.work;
  }
  async dispose(_discard = false): Promise<void> {
    // Disposal cancels in-flight ports and discards queued renders/final output.
    this.terminated = true;
    this.options.initialAck?.abort();
    this.abort.abort();
    this.ended = true;
    this.stopTimers();
    await abortable(this.work, this.signal).catch(() => {});
  }
}
