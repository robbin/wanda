import type { ReviewProposal, ReviewResult, ReviewService } from "./review.js";

export interface ReviewAutoConfig {
  enabled: boolean;
  intervalMinutes: number;
  maxRunsPerDay: number;
  historyArchiveEnabled?: boolean;
}

export type ReviewAutoEvent = "started" | "completed" | "failed" | "skipped_limit" | "skipped_busy" | "state_invalid";

export interface ReviewAutoDelivery {
  proposals: ReviewProposal[];
  consumed: number;
  budgetReached: boolean;
  readOnly: boolean;
}

export type ReviewAutoTickOutcome = "disabled" | "busy" | "limit" | "no_new" | "empty" | "delivered" | "failed";

export interface ReviewAutoDependencies {
  review: Pick<ReviewService, "run">;
  isBusy?: () => boolean;
  deliver: (payload: ReviewAutoDelivery, signal: AbortSignal) => Promise<void>;
  onEvent?: (event: ReviewAutoEvent, fields?: { count?: number }) => void;
  now?: () => Date;
  setInterval?: typeof setInterval;
  clearInterval?: typeof clearInterval;
}

const HALT_ERRORS = new Set(["disabled", "state_invalid", "state_budget"]);

/** Read-only periodic memory review runner: generates pending proposals only, never auto-approves. */
export class ReviewAutoScheduler {
  private timer: ReturnType<typeof setInterval> | undefined;
  private stopping = false;
  private halted = false;
  private inFlight: Promise<ReviewAutoTickOutcome> | undefined;
  private activeAbort: AbortController | undefined;
  private currentDay = "";
  private runsToday = 0;
  private limitLoggedDay: string | undefined;

  constructor(private readonly config: ReviewAutoConfig, private readonly deps: ReviewAutoDependencies) {}

  private emit(event: ReviewAutoEvent, fields?: { count?: number }): void {
    try { this.deps.onEvent?.(event, fields); } catch { /* Observer errors must not break scheduling. */ }
  }

  private clearTimer(): void {
    if (this.timer !== undefined) {
      (this.deps.clearInterval ?? clearInterval)(this.timer);
      this.timer = undefined;
    }
  }

  start(): void {
    if (!this.config.enabled || this.config.historyArchiveEnabled === false || this.timer !== undefined || this.stopping || this.halted) return;
    if (!Number.isFinite(this.config.intervalMinutes) || this.config.intervalMinutes <= 0) return;
    const schedule = this.deps.setInterval ?? setInterval;
    const timer = schedule(() => { void this.tick(); }, this.config.intervalMinutes * 60_000);
    if (timer && typeof (timer as { unref?: () => void }).unref === "function") (timer as { unref: () => void }).unref();
    this.timer = timer;
  }

  async tick(): Promise<ReviewAutoTickOutcome> {
    if (!this.config.enabled || this.stopping || this.halted || this.config.historyArchiveEnabled === false) return "disabled";
    if (this.inFlight) return "busy";
    if (this.deps.isBusy?.()) {
      this.emit("skipped_busy");
      return "busy";
    }
    const today = (this.deps.now?.() ?? new Date()).toISOString().slice(0, 10);
    if (today !== this.currentDay) {
      this.currentDay = today;
      this.runsToday = 0;
      this.limitLoggedDay = undefined;
    }
    if (this.runsToday >= this.config.maxRunsPerDay) {
      if (this.limitLoggedDay !== today) {
        this.limitLoggedDay = today;
        this.emit("skipped_limit");
      }
      return "limit";
    }
    const controller = new AbortController();
    this.activeAbort = controller;
    const run = this.execute(controller.signal).finally(() => {
      if (this.activeAbort === controller) this.activeAbort = undefined;
      if (this.inFlight === run) this.inFlight = undefined;
    });
    this.inFlight = run;
    return run;
  }

  private async execute(signal: AbortSignal): Promise<ReviewAutoTickOutcome> {
    this.emit("started");
    let result: ReviewResult;
    try {
      result = await this.deps.review.run({ signal });
    } catch {
      if (!signal.aborted) this.runsToday++;
      this.emit("failed");
      return "failed";
    }
    if (result.kind === "error") {
      if (result.error === "busy") {
        this.emit("skipped_busy");
        return "busy";
      }
      if (HALT_ERRORS.has(result.error)) {
        this.halted = true;
        this.clearTimer();
        this.emit("state_invalid");
        return "failed";
      }
      if (result.error !== "cancelled") this.runsToday++;
      this.emit("failed");
      return "failed";
    }
    if (result.noNew) return "no_new";
    if (!result.recovered && (result.consumed ?? 0) > 0) this.runsToday++;
    const pending = (result.proposals ?? []).filter(proposal => proposal.status === "pending");
    this.emit("completed", { count: pending.length });
    if (pending.length === 0) return "empty";
    if (signal.aborted) return "failed";
    try {
      await this.deps.deliver(
        {
          proposals: pending,
          consumed: result.consumed ?? 0,
          budgetReached: !!result.budgetReached,
          readOnly: !!result.readOnly,
        },
        signal,
      );
      return "delivered";
    } catch {
      this.emit("failed");
      return "failed";
    }
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.clearTimer();
    this.activeAbort?.abort();
    const pending = this.inFlight;
    if (pending) {
      try { await pending; } catch { /* Already handled inside execute. */ }
    }
  }
}
