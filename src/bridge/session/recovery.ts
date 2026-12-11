import type { ActiveTurn, TurnOutcome } from "./turn-tracker.js";
import type { NoticeCode } from "../../i18n.js";
import { log } from "../../logger.js";

export interface RecoveryOptions {
  stallRecoveryEnabled?: boolean; stallTimeoutMs?: number; stallMaxRetries?: number; stallBackoffBaseMs?: number;
}
interface Chain {
  sessionId: string; turnId: string; attempts: number;
  waitingCancel: boolean; continueAfterCancel: boolean; timer?: ReturnType<typeof setTimeout>;
}
interface Ports {
  // Both gates include loaded session, stopping, busy and pending control work checks.
  stalledTurn(chatKey: string, sessionId: string): ActiveTurn | undefined;
  canContinue(chatKey: string, sessionId: string): boolean;
  cancel(chatKey: string): Promise<unknown>;
  start(chatKey: string, prompt: string): ActiveTurn;
  suspend(sessionId: string): void;
  clear(sessionId: string): void;
  notice(chatKey: string, code: NoticeCode, values: Record<string, number>): void;
}
export function continuationPrompt(seconds: number): string {
  return `[System Auto-Recovery] The previous upstream streaming response was silent for over ${seconds}s, so the stalled connection was automatically canceled. Strictly continue remaining steps based on existing tool outputs and current disk state—do not repeat completed writes, commands, or external actions. Verify any uncertain side effects first, ask the user if unsure, and do not retry blindly; if the task is already complete, report the result directly. Continue in the same language as the conversation. Before continuing or if context is getting long, first persist any important settled facts, user preferences, or durable decisions via memory_write (or note a brief proposal if approval is needed) so they are not lost if context compacts.`;
}
/** One in-memory chain per chat. Object identity fences every delayed continuation. */
export class Recovery {
  private chains = new Map<string, Chain>();
  private enabled: boolean;
  private seconds: number;
  private max: number;
  private base: number;
  constructor(private ports: Ports, options: RecoveryOptions = {}) {
    this.enabled = options.stallRecoveryEnabled === true;
    this.seconds = (options.stallTimeoutMs ?? 300_000) / 1000;
    this.max = options.stallMaxRetries ?? 3;
    this.base = options.stallBackoffBaseMs ?? 2000;
    if (!Number.isFinite(this.seconds) || this.seconds <= 0 || !Number.isInteger(this.max) || this.max < 0 || this.max > 10 ||
      !Number.isFinite(this.base) || this.base < 0) throw new Error("invalid_recovery_config");
  }
  isActive(chatKey: string): boolean { return this.chains.has(chatKey); }
  invalidate(chatKey: string, sessionId?: string, abnormal = false): void {
    const chain = this.chains.get(chatKey);
    if (chain?.timer) clearTimeout(chain.timer);
    this.chains.delete(chatKey);
    if (sessionId ?? chain?.sessionId) this.ports.suspend((sessionId ?? chain?.sessionId)!);
    if (chain && abnormal) this.notice(chatKey, "stallAborted", chain.attempts);
  }
  private notice(chatKey: string, code: NoticeCode, attempt: number): void {
    this.ports.notice(chatKey, code, { seconds: this.seconds, attempt, max: this.max });
  }
  private current(chatKey: string, chain: Chain): boolean { return this.chains.get(chatKey) === chain; }
  stall(chatKey: string, sessionId: string): void {
    if (!this.enabled) return;
    const turn = this.ports.stalledTurn(chatKey, sessionId);
    if (!turn) { this.ports.clear(sessionId); return; }
    let chain = this.chains.get(chatKey);
    if (chain && (chain.turnId !== turn.turnId || chain.waitingCancel || chain.timer)) return;
    if (!chain) {
      chain = { sessionId, turnId: turn.turnId, attempts: 0, waitingCancel: false, continueAfterCancel: false };
      this.chains.set(chatKey, chain);
    }
    const code = this.max === 0 ? "stallCancelOnly" : chain.attempts >= this.max ? "stallExhausted" : "stallRecovering";
    chain.waitingCancel = true;
    chain.continueAfterCancel = code === "stallRecovering";
    log("stall_detected", { attempt: chain.attempts });
    this.notice(chatKey, code, chain.continueAfterCancel ? chain.attempts + 1 : chain.attempts);
    // Notice listeners may synchronously submit user input or change session state.
    if (!this.current(chatKey, chain)) return;
    if (this.ports.stalledTurn(chatKey, sessionId) !== turn) { this.invalidate(chatKey, sessionId, true); return; }
    const owner = chain;
    void this.ports.cancel(chatKey).catch(() => {
      if (this.current(chatKey, owner)) this.invalidate(chatKey, sessionId, true);
    });
  }
  settled(chatKey: string, turn: ActiveTurn, outcome: TurnOutcome): void {
    const chain = this.chains.get(chatKey);
    if (!chain || chain.turnId !== turn.turnId) return;
    if (!chain.waitingCancel) {
      this.invalidate(chatKey, chain.sessionId, outcome !== "completed"); return;
    }
    // TurnTracker also labels local cancellation intent as cancelled. Require the wire acknowledgement.
    if (outcome !== "cancelled" || !turn.cancelConfirmed) {
      this.invalidate(chatKey, chain.sessionId, true); return;
    }
    if (!chain.continueAfterCancel) { this.invalidate(chatKey, chain.sessionId); return; }
    const nextAttempt = chain.attempts + 1;
    chain.timer = setTimeout(() => {
      chain.timer = undefined;
      if (!this.current(chatKey, chain)) return;
      if (!this.enabled || !this.ports.canContinue(chatKey, chain.sessionId)) {
        this.invalidate(chatKey, chain.sessionId, true); return;
      }
      chain.attempts = nextAttempt; // Consume before admission, never refund.
      chain.waitingCancel = false;
      log("stall_recovery", { attempt: chain.attempts });
      this.notice(chatKey, "stallContinuing", chain.attempts);
      if (!this.current(chatKey, chain)) return;
      if (!this.ports.canContinue(chatKey, chain.sessionId)) { this.invalidate(chatKey, chain.sessionId, true); return; }
      try {
        const next = this.ports.start(chatKey, continuationPrompt(this.seconds));
        chain.turnId = next.turnId;
        // A turn-start listener can invalidate the chain during registration.
        if (!this.current(chatKey, chain)) this.ports.suspend(chain.sessionId);
      } catch { if (this.current(chatKey, chain)) this.invalidate(chatKey, chain.sessionId, true); }
    }, Math.min(60_000, this.base * 2 ** (nextAttempt - 1)));
    chain.timer.unref();
  }
  dispose(): void { for (const chatKey of this.chains.keys()) this.invalidate(chatKey); }
}
