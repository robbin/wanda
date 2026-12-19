import type { Stats } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import type { Config } from "../../config.js";
import { redactDiagnostics, reportLocalDiagnostic } from "../../core/diagnostics.js";
import { log } from "../../logger.js";
import { encodeChatKey } from "../chat-key.js";
import { appendHistory, redactHistory } from "../memory/history.js";
import { parseNonInteractiveOutput } from "../agent-output.js";
import type { IsolatedTaskOptions, IsolatedTaskResult } from "../session/isolated-runner.js";
import { jobHash, ScheduleError, schedules, schedulesStat, toCronExecutionMode, type CronJob } from "./definition.js";
import { cronSlots } from "./expr.js";
import { runCronPreflight, validatePreflightCommand } from "./preflight.js";
import { CronState, CronStateError, modelSchema, type CronJobState, type CronModel, type CronRunStatus } from "./state.js";

export type { CronJob };
type Settings = Pick<Config, "defaultCwd" | "allowedCwdRoots" | "stateFile" | "allowedIds" | "cronEnabled" | "cronMaxConcurrency" | "cronModel" | "cronEffort"> & Partial<Pick<Config, "agentBackend" | "historyArchiveEnabled" | "knowledgeRoot">>;
type Run = { job: CronJob; expected: string; source: "manual" | "scheduled"; sourceChatKey?: string; slot?: string; claimed?: boolean };
function occurrence({ job, slot }: Run, time: string): CronJobState {
  return { lastRunAt: time, lastTriggeredSlot: slot, atCompletedValue: job.at };
}
export type CronDelivery = (job: CronJob, result: IsolatedTaskResult, context: Pick<Run, "source" | "sourceChatKey"> & {
  signal: AbortSignal; messageIds?: number[];
}) => Promise<CronRunStatus>;
const minute = 60_000, grace = 5 * minute, idleCheck = 5 * minute;

function stamp(stat?: Stats) {
  return stat && [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs, stat.mode].join(":");
}
type WakePlan = {
  schedules?: string; state?: string; checked: number; next: number; idle: boolean; due?: boolean;
};

export class CronScheduler {
  private state: CronState;
  private started: number;
  private timer?: NodeJS.Timeout;
  private automatic = false;
  // Timing hints only: a due wake always reads fresh definitions and approval state.
  private plan?: WakePlan;
  private slots = new Map<string, ReturnType<typeof cronSlots>>();
  private pendingCancellations = new Map<string, { expected: string; patch: CronJobState }>();
  private stopped = false;
  private queue: Run[] = [];
  private active = new Map<string, { controller: AbortController; done: Promise<void>; run: Run }>();
  private backoff = 0;
  private strikes = 0;
  private lastProblem?: string;
  constructor(private config: Settings, private manager: {
    runIsolatedTask(options: IsolatedTaskOptions): Promise<IsolatedTaskResult>;
    backendCapabilities?(): { kind: NonNullable<Settings["agentBackend"]> };
  }, private deliver: CronDelivery, private options: { now?: () => Date; delay?: (ms: number, signal: AbortSignal) => Promise<void> } = {}) {
    this.state = new CronState(config.stateFile); this.started = +this.now();
  }
  private now() { return this.options.now?.() ?? new Date(); }
  private definitions() {
    const agentBackend = this.manager.backendCapabilities?.().kind ?? this.config.agentBackend ?? "agy";
    const defs = schedules({ ...this.config, allowedRoots: this.config.allowedCwdRoots, agentBackend });
    const state = this.state.read(), ids = new Set(defs.jobs.map(j => j.id));
    for (const id of this.slots.keys()) if (!ids.has(id)) this.slots.delete(id);
    const removed = Object.keys(state.jobs).filter(id => !ids.has(id));
    if (removed.length) this.state.update(s => { for (const id of removed) delete s.jobs[id]; });
    const identity = (job: CronJob) => {
      const target = this.preflightTarget(job);
      return { target, valid: !job.preflight || !!target, key: jobHash(job, agentBackend, target) };
    };
    return { ...defs, state, agentBackend, identity };
  }
  // The same corrupt file may be observed on every tick and by several queued jobs.
  // Only locally classified failures have a diagnostic; never format a task exception.
  private reportProblem(error: unknown, fallback: "cron_config_invalid" | "cron_state_invalid" = "cron_state_invalid") {
    if (this.stopped) return;
    this.plan = undefined;
    this.slots.clear();
    const event = error instanceof CronStateError ? "cron_state_invalid" : error instanceof ScheduleError ? "cron_config_invalid" : fallback;
    const reason = error instanceof CronStateError || error instanceof ScheduleError ? error.reason : undefined;
    const problem = event + ":" + (reason ?? "");
    if (problem === this.lastProblem) return;
    this.lastProblem = problem;
    log(event);
    if (reason) reportLocalDiagnostic(event === "cron_config_invalid" ? "schedules.json" : "cron-state.json", reason);
  }
  modelSettings() {
    const override = this.state.read().modelOverride;
    const defaults = { model: this.config.cronModel || undefined, effort: this.config.cronEffort || undefined };
    return { effective: override ?? defaults, overridden: !!override, hasDefaults: !!(defaults.model || defaults.effort) };
  }
  model(): CronModel { return this.modelSettings().effective; }
  setModel(value?: CronModel) { this.state.update(s => { s.modelOverride = value && modelSchema.parse(value); }); }
  lookupReply(chatKey: string, messageId: number) {
    try { return this.state.read().recentBroadcasts.findLast(b => b.chatKey === chatKey && b.messageIds.includes(messageId)); }
    catch (error) { this.reportProblem(error); return; }
  }
  clearChat(chatKey: string) {
    try { if (this.state.read().recentBroadcasts.some(b => b.chatKey === chatKey))
      this.state.update(s => { s.recentBroadcasts = s.recentBroadcasts.filter(b => b.chatKey !== chatKey); }); }
    catch (error) { this.reportProblem(error); }
  }
  start() {
    if (this.automatic || this.stopped || !this.config.cronEnabled) return;
    this.automatic = true;
    this.tick();
  }
  private arm() {
    if (!this.automatic || this.stopped) return;
    clearTimeout(this.timer);
    const cap = this.plan?.idle ? idleCheck : minute;
    const delay = Math.min(cap, (this.plan?.next ?? Infinity) - +this.now());
    this.timer = setTimeout(() => this.tick(), Math.max(1, delay)).unref();
  }
  private reschedule() {
    if (this.automatic && !this.stopped) this.poll(true);
    else this.plan = undefined;
  }
  async stop(timeout = 5000) {
    clearTimeout(this.timer); this.timer = undefined; this.stopped = true; this.queue = [];
    const tasks = [...this.active.values()].map(run => { run.controller.abort(); return run.done; });
    if (tasks.length) {
      let timer: NodeJS.Timeout | undefined;
      const deadline = new Promise<void>(resolve => { timer = setTimeout(resolve, timeout).unref(); });
      await Promise.race([Promise.allSettled(tasks), deadline]); clearTimeout(timer);
    }
  }
  private interval(job: CronJob, state: CronJobState) {
    return (state.lastRunAt ? Date.parse(state.lastRunAt) : this.started) + job.everyMinutes! * minute;
  }
  private rule(job: CronJob) {
    let rule = this.slots.get(job.id);
    if (!rule || rule.cron !== job.cron || rule.timezone !== job.timezone) {
      rule = cronSlots(job.cron!, job.timezone);
      this.slots.set(job.id, rule);
    }
    return rule;
  }
  preflightTarget(job: CronJob) {
    if (!job.preflight) return;
    try { return validatePreflightCommand(job.preflight.command, job.cwd, this.config.allowedCwdRoots, this.config.stateFile); }
    catch { return; }
  }
  listJobs() {
    const { jobs, state, identity } = this.definitions(), now = this.now();
    return { enabled: this.config.cronEnabled, jobs: jobs.map(job => {
      const last = state.jobs[job.id] ?? {}, { target, valid, key } = identity(job);
      const approvalKey = valid ? key : undefined, approved = valid && last.approvedHash === key;
      const completed = !!job.at && last.atCompletedValue === job.at, expired = !!job.at && !completed && +now - Date.parse(job.at) > grace;
      const next = job.enabled && approved && this.config.cronEnabled && !completed && !expired ? job.cron
        ? this.rule(job).after(now) : new Date(Math.max(+now, job.at ? Date.parse(job.at) : this.interval(job, last))) : undefined;
      return { ...last, ...job, definition: job, preflightTarget: target, approvalKey, approved, completed, expired, nextRunAt: next?.toISOString(),
        running: this.active.has(job.id), queued: this.queue.some(r => r.job.id === job.id) };
    }) };
  }
  setEnabled(id: string, enabled: boolean, expected?: string) {
    const defs = this.definitions(), job = defs.jobs.find(j => j.id === id);
    if (!job) return false;
    const { target, valid, key } = defs.identity(job);
    if (enabled && !valid || expected !== undefined && expected !== key) return false;
    try {
      defs.enable(job, enabled);
      this.state.patch(id, { approvedHash: enabled ? jobHash(job, defs.agentBackend, target) : undefined });
    } finally { this.reschedule(); }
    return true;
  }
  private busy(id: string) { return this.active.has(id) || this.queue.some(r => r.job.id === id); }
  triggerJob(id: string, sourceChatKey?: string, expected?: string) {
    const { jobs, identity, state } = this.definitions(), job = jobs.find(j => j.id === id);
    if (this.stopped) return "stopped";
    if (!job) return "missing";
    if (this.busy(id)) return "busy";
    const { key, valid } = identity(job);
    if (expected !== undefined && (!valid || key !== expected || !job.enabled || state.jobs[id]?.approvedHash !== key)) return "stale";
    this.queue.push({ job, expected: key, source: "manual", sourceChatKey }); this.pump(); this.reschedule(); return "started";
  }
  cancelJob(id: string) {
    const active = this.active.get(id), run = active?.run ?? this.queue.find(r => r.job.id === id);
    if (!run && !this.pendingCancellations.has(id)) return false;
    if (run && !active?.controller.signal.aborted) {
      this.queue = this.queue.filter(r => r !== run);
      active?.controller.abort();
      // pump() reserves an active slot one microtask before execute() claims the occurrence.
      if (run.source === "scheduled" && !run.claimed) {
        this.pendingCancellations.set(id, { expected: run.expected, patch: {
          ...occurrence(run, this.now().toISOString()), lastStatus: "cancelled", consecutiveFailures: 0, lastErrorNotifiedAt: undefined,
        } });
      }
    }
    if (this.pendingCancellations.has(id)) {
      try { this.flushCancellations(); }
      catch (error) { this.reportProblem(error); this.arm(); throw error; }
    }
    this.reschedule(); return true;
  }
  // Keep failed writes pending, never dispatch from an uncommitted cancellation baseline.
  private flushCancellations() {
    if (!this.pendingCancellations.size) return;
    this.state.update(({ jobs }) => {
      for (const [id, { expected, patch }] of this.pendingCancellations) {
        const last = jobs[id];
        if (last?.approvedHash === expected) Object.assign(last, patch);
      }
    });
    this.pendingCancellations.clear();
  }
  tick() { this.poll(false); }

  private poll(force: boolean) {
    if (!this.config.cronEnabled || this.stopped) return;
    try {
      const now = this.now(), previous = this.plan;
      const schedules = stamp(schedulesStat(this.config.defaultCwd)), state = stamp(this.state.stat());
      const jump = previous && (+now < previous.checked || +now - previous.checked > minute + 5000);
      if (!previous || previous.schedules !== schedules || jump) this.slots.clear();
      if (!force && previous && !previous.due && previous.schedules === schedules && previous.state === state &&
          (previous.idle || !jump && +now < previous.next)) {
        previous.checked = +now;
        return;
      }
      const plan: WakePlan = { schedules, state, checked: +now, next: Infinity, idle: true };
      this.scan(now, plan);
      this.plan = plan;
      this.lastProblem = undefined;
    } catch (error) { this.reportProblem(error, "cron_config_invalid"); }
    finally { this.arm(); }
  }

  private scan(now: Date, plan: WakePlan) {
    this.flushCancellations();
    const { jobs, state, identity } = this.definitions();
    for (const job of jobs) {
      const last = state.jobs[job.id];
      if (!job.enabled || !last?.approvedHash) continue;
      plan.idle = false;
      if (this.busy(job.id)) continue;
      if (!job.preflight?.noAgent && +now < this.backoff) {
        plan.next = Math.min(plan.next, this.backoff);
        continue;
      }
      let slot: string | undefined;
      if (job.cron) {
        // Always match the current wall minute, never replay a cached occurrence.
        const rule = this.rule(job);
        slot = rule.current(now);
        if (!slot || last.lastTriggeredSlot && slot <= last.lastTriggeredSlot) {
          plan.next = Math.min(plan.next, rule.after(now)?.getTime() ?? Infinity);
          continue;
        }
      } else {
        const due = job.at ? Date.parse(job.at) : this.interval(job, last);
        if (job.at && (last.atCompletedValue === job.at || +now - due > grace)) continue;
        if (due > +now) { plan.next = Math.min(plan.next, due); continue; }
      }
      // Even a rejected command must be checked afresh if another wake sees it due.
      plan.due = true;
      const { key, valid } = identity(job);
      if (valid && last.approvedHash === key) this.queue.push({ job, expected: key, source: "scheduled", slot });
    }
    this.pump();
  }
  private pump() {
    while (!this.stopped && this.queue.length && this.active.size < this.config.cronMaxConcurrency) {
      const run = this.queue.shift()!, id = run.job.id, controller = new AbortController();
      const done = Promise.resolve().then(() => this.execute(run, controller.signal)).catch(error => {
        if (!controller.signal.aborted || error instanceof CronStateError) this.reportProblem(error);
      }).finally(() => {
        this.active.delete(id); this.slots.delete(id); this.pump();
        // A failed state write may leave the same slot due. Retry on the bounded error timer.
        if (this.plan) this.reschedule(); else this.arm();
      });
      this.active.set(id, { controller, done, run });
    }
  }
  private async execute(run: Run, signal: AbortSignal) {
    const { job, expected, source, sourceChatKey } = run;
    const { id, cwd, threadId } = job, chatKey = encodeChatKey(job.chatId, threadId), now = this.now(), time = now.toISOString();
    const { jobs, state, identity } = this.definitions(), current = jobs.find(j => j.id === id), last = state.jobs[id] ?? {};
    if (signal.aborted || !current) return;
    const { target, valid, key } = identity(current);
    if (key !== expected) return;
    const approvedFull = valid && last.approvedHash === expected;
    if (source === "scheduled") {
      if (job.at && (+now < Date.parse(job.at) || +now - Date.parse(job.at) > grace)) return;
      if (!approvedFull || !job.enabled || !job.preflight?.noAgent && +now < this.backoff) return;
      this.state.patch(id, occurrence(run, time));
      run.claimed = true;
    }
    const base = { cwd, durationMs: 0, text: "" };
    let result: IsolatedTaskResult;
    try {
      const pre = job.preflight && await runCronPreflight({ config: job.preflight, expectedTarget: target ?? null, cwd, jobId: id, source, time, signal,
        allowedRoots: this.config.allowedCwdRoots, stateFile: this.config.stateFile });
      if (pre && pre.outcome !== "continue") {
        result = { ...base, status: pre.outcome, text: "text" in pre ? pre.text : "stderr" in pre ? pre.stderr ?? "" : "",
          errorKind: "errorKind" in pre ? pre.errorKind : undefined, errorCode: "errorCode" in pre ? pre.errorCode : undefined };
      } else {
        const { model, effort } = this.model();
        result = await this.manager.runIsolatedTask({ ...job, mode: toCronExecutionMode(job.mode), chatKey, approvedFull, cronModel: model, cronEffort: effort,
          source, now, signal, preflightContext: pre?.context });
        const previousBackoff = this.backoff;
        if (result.errorKind === "rate_limited" || result.errorKind === "overloaded") {
          this.backoff = +this.now() + [5, 15, 30, 60][Math.min(3, this.strikes++)]! * minute;
        } else if (result.status === "ok" || result.status === "silent") this.strikes = this.backoff = 0;
        if (previousBackoff !== this.backoff) this.reschedule();
      }
    } catch { result = { ...base, status: "error" }; }
    const { outbound, deliveryText } = parseNonInteractiveOutput(result.text);
    if (deliveryText !== result.text) result = { ...result, text: deliveryText };
    const visible = outbound.text.replace(/(?![\n\t\u200d])[\p{Cc}\p{Cf}]/gu, "");
    const summary = redactHistory(redactDiagnostics(visible)).trim();
    const failed = result.status === "error" || result.status === "timeout";
    const muted = failed && source === "scheduled" && last.lastErrorNotifiedAt && +now - Date.parse(last.lastErrorNotifiedAt) < 360 * minute;
    let status: CronRunStatus = result.status, notified = false;
    const messageIds: number[] = [];
    if (!signal.aborted && status !== "cancelled" && !muted && (status !== "silent" || source === "manual")) {
      let deliveryFailed = true;
      for (const ms of [0, 5000, 20000]) {
        try {
          if (ms) await (this.options.delay?.(ms, signal) ?? sleep(ms, undefined, { signal }));
          if (signal.aborted) break;
          const sent = await this.deliver(job, result, { signal, source, sourceChatKey, messageIds });
          if (sent !== "error") {
            deliveryFailed = false;
            notified = sent === "ok"; status = notified ? result.status : sent; break;
          }
        } catch { if (signal.aborted) break; }
        status = "error";
      }
      if (deliveryFailed && !signal.aborted) log("cron_delivery_failed");
    }
    if (signal.aborted) status = "cancelled";
    if (status !== "cancelled" && status !== "silent" && summary) appendHistory({ ...this.config, allowedRoots: this.config.allowedCwdRoots }, {
      role: "assistant", kind: "scheduled", origin: "scheduled", chatKey, threadId, sessionId: result.sessionId, cwd, text: `[cron: ${id}]\n${summary}` });
    const error = ["error", "timeout", "topic_not_found"].includes(status);
    this.state.update(s => {
      const lastRunAt = source === "manual" && status === "cancelled" ? s.jobs[id]?.lastRunAt : time;
      s.jobs[id] = { ...s.jobs[id], lastRunAt, lastStatus: status, consecutiveFailures: error ? (last.consecutiveFailures ?? 0) + 1 : 0,
        lastErrorNotifiedAt: error ? failed && notified ? this.now().toISOString() : last.lastErrorNotifiedAt : undefined };
      if (messageIds.length && summary && status === "ok") {
        s.recentBroadcasts.push({ jobId: id, jobName: redactHistory(job.name), chatKey, deliveredAt: this.now().toISOString(),
          summary: Buffer.from(summary).subarray(0, 2048).toString().replace(/\uFFFD$/, ""), messageIds: messageIds.slice(-100) });
        s.recentBroadcasts = s.recentBroadcasts.slice(-30);
      }
    });
  }
}
