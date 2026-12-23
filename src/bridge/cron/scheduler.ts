import fs, { type FSWatcher, type Stats } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Config } from "../../config.js";
import { redactDiagnostics, reportLocalDiagnostic } from "../../core/diagnostics.js";
import { log } from "../../logger.js";
import { encodeChatKey } from "../chat-key.js";
import { appendHistory, redactHistory } from "../memory/history.js";
import { parseNonInteractiveOutput } from "../agent-output.js";
import type { IsolatedTaskOptions, IsolatedTaskResult } from "../session/isolated-runner.js";
import { isFullCronMode, ScheduleError, schedulePath, schedulesStat, SCHEDULES_FILENAME, toCronExecutionMode, type CronJob } from "./definition.js";
import { ScheduleStore } from "./store.js";
import { cronSlots, slotKeyAt, type CronSlot } from "./expr.js";
import { runCronPreflight } from "./preflight.js";
import { CronState, CronStateError, modelSchema, type CronJobState, type CronModel, type CronRunStatus } from "./state.js";

export type { CronJob };
type Settings = Pick<Config, "defaultCwd" | "allowedCwdRoots" | "stateFile" | "allowedIds" | "cronEnabled" | "cronMaxConcurrency" | "cronModel" | "cronEffort"> & Partial<Pick<Config, "agentBackend" | "historyArchiveEnabled" | "knowledgeRoot">>;
type Run = {
  job: CronJob; runId: string; expected: string; source: "manual" | "scheduled"; sourceChatKey?: string;
  slot?: CronSlot; started?: boolean; obsolete?: boolean; delivery?: AbortController;
};
function sameDestination(job: CronJob, current: CronJob) {
  return current.chatId === job.chatId && current.threadId === job.threadId;
}
function occurrence({ job, slot }: Run, time: string): CronJobState {
  return { lastRunAt: time, atCompletedValue: job.at,
    lastTriggeredSlot: slot?.wall, lastTriggeredZone: slot?.zone, lastTriggeredMinute: slot?.minute };
}
function alreadyTriggered(slot: CronSlot, last: CronJobState) {
  if (!last.lastTriggeredSlot) return false;
  // A queued start or a later manual run may have changed lastRunAt. Use it only
  // for legacy state, where it is our only evidence of the original instant.
  const legacy = last.lastTriggeredMinute === undefined && last.lastRunAt ? new Date(last.lastRunAt) : undefined;
  const previousMinute = legacy ? Math.floor(+legacy / minute) : last.lastTriggeredMinute;
  if (slot.minute === previousMinute) return true;
  const sameZone = last.lastTriggeredZone ? slot.zone === last.lastTriggeredZone
    : !legacy || slotKeyAt(legacy, slot.zone) === last.lastTriggeredSlot;
  return sameZone && slot.wall <= last.lastTriggeredSlot;
}
export type CronDelivery = (job: CronJob, result: IsolatedTaskResult, context: Pick<Run, "source" | "sourceChatKey"> & {
  signal: AbortSignal; messageIds?: number[]; canDeliver?: () => boolean;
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
  private watcher?: FSWatcher;
  private debounce?: NodeJS.Timeout;
  private automatic = false;
  // Timing hints only: a due wake always reads fresh definitions and state.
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
  private get scheduleOptions() {
    const agentBackend = this.manager.backendCapabilities?.().kind ?? this.config.agentBackend ?? "agy";
    return { ...this.config, allowedRoots: this.config.allowedCwdRoots, agentBackend };
  }
  private snapshot() {
    const store = new ScheduleStore(this.scheduleOptions), { jobs, stat } = store.read();
    const byId = new Map(jobs.map(job => [job.id, job]));
    // Remember observed removals in memory even if an identical job returns before the next scan.
    for (const { run } of this.active.values()) {
      const current = byId.get(run.job.id);
      if (!current) run.obsolete = true;
      // Interrupt queue waits and retry sleeps, not the agent or its accounting.
      if (!current || !sameDestination(run.job, current)) run.delivery?.abort();
    }
    for (const run of this.queue) if (!byId.has(run.job.id)) run.obsolete = true;
    return { store, jobs, byId, stat };
  }
  private definitions() {
    const snapshot = this.snapshot();
    // Free stale IDs before checking busy(), including reads before the watcher fires.
    this.queue = this.queue.filter(run => !run.obsolete &&
      snapshot.store.identity(snapshot.byId.get(run.job.id)!).revision === run.expected);
    return { ...snapshot, state: this.state.read() };
  }
  private current(run: Run, requireRevision = !run.started) {
    if (run.obsolete) return;
    const { store, byId } = this.snapshot(), job = byId.get(run.job.id);
    if (job && (!requireRevision || store.identity(job).revision === run.expected)) return job;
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
    // Watch the directory: atomic publication replaces the file's inode.
    try {
      const dir = dirname(schedulePath(this.scheduleOptions));
      this.watcher = fs.watch(dir, { persistent: false }, (_, name) => {
        if (this.stopped || name && name !== SCHEDULES_FILENAME) return;
        clearTimeout(this.debounce);
        this.debounce = setTimeout(() => {
          this.debounce = undefined;
          this.reschedule();
        }, 75).unref();
      });
      this.watcher.on("error", () => this.closeWatcher());
    } catch { /* The stat deadline remains armed even without native notifications. */ }
    this.tick();
  }
  private closeWatcher() {
    clearTimeout(this.debounce); this.debounce = undefined;
    this.watcher?.close(); this.watcher = undefined;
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
    this.closeWatcher();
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
  listJobs() {
    const { jobs, state, store } = this.definitions(), now = this.now();
    return { enabled: this.config.cronEnabled, jobs: jobs.map(job => {
      const last = state.jobs[job.id] ?? {}, { target, valid, revision } = store.identity(job);
      const active = this.active.get(job.id), run = active?.run ?? this.queue.find(r => r.job.id === job.id);
      const runId = run && !run.obsolete && (run.started || run.expected === revision) ? run.runId : undefined;
      const completed = !!job.at && last.atCompletedValue === job.at, expired = !!job.at && !completed && +now - Date.parse(job.at) > grace;
      const next = job.enabled && valid && this.config.cronEnabled && !completed && !expired ? job.cron
        ? this.rule(job).after(now) : new Date(Math.max(+now, job.at ? Date.parse(job.at) : this.interval(job, last))) : undefined;
      return { ...last, ...job, definition: job, preflightTarget: target, valid, revision, completed, expired, nextRunAt: next?.toISOString(),
        runId, running: !!active && !!runId, queued: !active && !!runId };
    }) };
  }
  setEnabled(id: string, enabled: boolean, expected?: string) {
    const applied = new ScheduleStore(this.scheduleOptions).setEnabled(id, enabled, expected);
    if (applied) this.reschedule();
    return applied;
  }
  private busy(id: string) { return this.active.has(id) || this.queue.some(r => r.job.id === id); }
  triggerJob(id: string, sourceChatKey?: string, expected?: string) {
    const { jobs, store } = this.definitions(), job = jobs.find(j => j.id === id);
    if (this.stopped) return "stopped";
    if (!job) return "missing";
    if (this.busy(id)) return "busy";
    const { revision, valid } = store.identity(job);
    if (expected !== undefined && (!valid || revision !== expected || !job.enabled)) return "stale";
    this.queue.push({ job, runId: randomUUID(), expected: revision, source: "manual", sourceChatKey }); this.pump(); this.reschedule(); return "started";
  }
  cancelJob(id: string, expectedRunId?: string) {
    const active = this.active.get(id), run = active?.run ?? this.queue.find(r => r.job.id === id);
    if (expectedRunId !== undefined && (!run || run.runId !== expectedRunId || !this.current(run))) return false;
    if (!run && !this.pendingCancellations.has(id)) return false;
    if (run && !active?.controller.signal.aborted) {
      this.queue = this.queue.filter(r => r !== run);
      active?.controller.abort();
      // pump() reserves an active slot one microtask before execute() claims the occurrence.
      if (run.source === "scheduled" && !run.started && !run.obsolete) {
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
    const store = new ScheduleStore(this.scheduleOptions), definitions = store.read().jobs;
    const current = [...this.pendingCancellations].filter(([id, { expected }]) => {
      const job = definitions.find(j => j.id === id);
      return job && store.identity(job).revision === expected;
    });
    if (current.length) this.state.update(({ jobs }) => {
      for (const [id, { patch }] of current) jobs[id] = { ...jobs[id], ...patch };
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
    const { jobs, state, store, stat, byId } = this.definitions();
    // pump() may already have reserved a slot one microtask before execution.
    for (const { run } of this.active.values()) {
      if (!run.started && !run.obsolete && store.identity(byId.get(run.job.id)!).revision !== run.expected) run.obsolete = true;
    }
    // Missing or partially saved files are not evidence that persisted slots can be forgotten.
    if (stat) {
      const removed = Object.keys(state.jobs).filter(id => !byId.has(id));
      if (removed.length) this.state.update(s => { for (const id of removed) delete s.jobs[id]; });
    }
    for (const job of jobs) {
      const last = state.jobs[job.id] ?? {};
      if (!job.enabled) continue;
      plan.idle = false;
      if (this.busy(job.id)) continue;
      if (!job.preflight?.noAgent && +now < this.backoff) {
        plan.next = Math.min(plan.next, this.backoff);
        continue;
      }
      let slot: CronSlot | undefined;
      if (job.cron) {
        // Always match the current wall minute, never replay a cached occurrence.
        const rule = this.rule(job);
        slot = rule.current(now);
        if (!slot || alreadyTriggered(slot, last)) {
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
      const { revision, valid } = store.identity(job);
      if (valid) this.queue.push({ job, runId: randomUUID(), expected: revision, source: "scheduled", slot });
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
    const { byId, store } = this.snapshot(), current = byId.get(id), last = this.state.read().jobs[id] ?? {};
    if (signal.aborted || run.obsolete || !current) return;
    const { target, valid, revision } = store.identity(current);
    if (revision !== expected) return;
    if (source === "scheduled") {
      if (job.at && (+now < Date.parse(job.at) || +now - Date.parse(job.at) > grace)) return;
      if (!valid || !job.enabled || !job.preflight?.noAgent && +now < this.backoff) return;
      this.state.patch(id, occurrence(run, time));
    }
    run.started = true;
    const delivery = new AbortController();
    run.delivery = delivery;
    const base = { cwd, durationMs: 0, text: "" };
    let result: IsolatedTaskResult;
    try {
      const pre = job.preflight && await runCronPreflight({ config: job.preflight, expectedTarget: target ?? null, cwd, jobId: id, source, time, signal,
        allowedRoots: this.config.allowedCwdRoots, stateFile: this.config.stateFile });
      if (pre && pre.outcome !== "continue") {
        result = { ...base, status: pre.outcome, text: "text" in pre ? pre.text : "stderr" in pre ? pre.stderr ?? "" : "",
          errorKind: "errorKind" in pre ? pre.errorKind : undefined, errorCode: "errorCode" in pre ? pre.errorCode : undefined };
      } else if (pre && (signal.aborted || !this.current(run, true))) {
        // Preflight completion is not permission to launch an agent for an edited definition.
        result = { ...base, status: "cancelled" };
      } else {
        const { model, effort } = this.model();
        result = await this.manager.runIsolatedTask({ ...job, mode: toCronExecutionMode(job.mode), chatKey, approvedFull: isFullCronMode(current.mode), cronModel: model, cronEffort: effort,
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
    const deliverySignal = AbortSignal.any([signal, delivery.signal]);
    const canDeliver = () => {
      if (deliverySignal.aborted) return false;
      const current = this.current(run);
      return !!current && sameDestination(job, current);
    };
    let deliveryFailed = false;
    if (status !== "cancelled" && !muted && (status !== "silent" || source === "manual")) {
      for (const ms of [0, 5000, 20000]) {
        if (ms) {
          if (!canDeliver()) break;
          try { await (this.options.delay?.(ms, deliverySignal) ?? sleep(ms, undefined, { signal: deliverySignal })); }
          catch (error) { if (deliverySignal.aborted) break; throw error; }
        }
        if (!canDeliver()) break;
        let sent: CronRunStatus;
        try { sent = await this.deliver(job, result, { signal: deliverySignal, source, sourceChatKey, messageIds, canDeliver }); }
        catch { sent = "error"; }
        deliveryFailed = sent === "error";
        if (!deliveryFailed) {
          notified = sent === "ok"; status = notified ? result.status : sent; break;
        }
      }
    }
    const latest = this.current(run);
    if (!latest) return;
    if (signal.aborted) status = "cancelled";
    else if (delivery.signal.aborted) { status = result.status; notified = false; }
    else if (deliveryFailed) { status = "error"; log("cron_delivery_failed"); }
    if (status !== "cancelled" && status !== "silent" && summary) appendHistory({ ...this.config, allowedRoots: this.config.allowedCwdRoots }, {
      role: "assistant", kind: "scheduled", origin: "scheduled", chatKey, threadId, sessionId: result.sessionId, cwd, text: `[cron: ${id}]\n${summary}` });
    const error = ["error", "timeout", "topic_not_found"].includes(status);
    this.state.update(s => {
      // A replacement may have claimed its own occurrence while this run was awaiting delivery.
      if (s.jobs[id]?.lastRunAt !== (source === "scheduled" ? time : last.lastRunAt)) return;
      const lastRunAt = source === "manual" && status === "cancelled" ? last.lastRunAt : time;
      s.jobs[id] = { ...s.jobs[id], lastRunAt, lastStatus: status, consecutiveFailures: error ? (last.consecutiveFailures ?? 0) + 1 : 0,
        lastErrorNotifiedAt: error ? failed && notified ? this.now().toISOString() : last.lastErrorNotifiedAt : undefined };
      if (messageIds.length && summary && status === "ok" && !delivery.signal.aborted && sameDestination(job, latest)) {
        s.recentBroadcasts.push({ jobId: id, jobName: redactHistory(job.name), chatKey, deliveredAt: this.now().toISOString(),
          summary: Buffer.from(summary).subarray(0, 2048).toString().replace(/\uFFFD$/, ""), messageIds: messageIds.slice(-100) });
        s.recentBroadcasts = s.recentBroadcasts.slice(-30);
      }
    });
  }
}
