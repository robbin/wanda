import { brainMcpOptions } from "../../backend/brain-mcp.js";
import type { AgentBackend, SessionUpdate } from "../../backend/types.js";
import { reservedCommands } from "../../i18n.js";
import { log, redact } from "../../logger.js";
import { extractSkillNamesFromToolUpdate } from "../skills/usage.js";
import type { AsyncOutputBuffer } from "./async-output.js";
import type { InteractionCoordinator } from "./interactions.js";
import type { IsolatedRunner } from "./isolated-runner.js";
import type { SessionEnvironment, SessionRuntimes } from "./runtime.js";
import type { SessionTaskQueue } from "./task-queue.js";
import { toolLoopHint } from "./tool-loop-guard.js";
import { detachSession, type AvailableCommand, type LiveSession, type Runtime } from "./types.js";
import type { Watch } from "./watch.js";

interface EventPorts {
  runtimes: Pick<SessionRuntimes, "all" | "findSession" | "busy" | "resetIdle" | "markInstructionsPending">;
  watch: Pick<Watch, "activity">;
  asyncOutput: Pick<AsyncOutputBuffer, "recordTurnUpdate" | "hasPending" | "observe" | "flush" | "resetSession">;
  interactions: Pick<InteractionCoordinator, "handlePermission" | "handleQuestion" | "withdraw" | "invalidateApprovals" | "invalidateQuestions">;
  queue: Pick<SessionTaskQueue, "pause">;
  isWarming(key: string): boolean;
  isolated(): Pick<IsolatedRunner, "getRun" | "abortForClient" | "observe">;
  cancelRuntime(key: string, r: Runtime, source: "loop"): Promise<boolean>;
}

export class BackendEvents {
  private openingSessions = 0;
  private earlyMetadata = new Map<string, Map<string, SessionUpdate>>();
  private clients = new WeakMap<AgentBackend, { retain(): void; release(): Promise<void> }>();

  constructor(private readonly env: SessionEnvironment, private readonly host: EventPorts) {}

  retain(client: AgentBackend) {
    const owner = this.clients.get(client)!;
    owner.retain();
    return owner.release;
  }
  release(client: AgentBackend) { return this.clients.get(client)!.release(); }
  beginOpen() { this.openingSessions++; }
  finishOpen() { if (!--this.openingSessions) this.earlyMetadata.clear(); }
  forget(id?: string) { if (id === undefined) this.earlyMetadata.clear(); else this.earlyMetadata.delete(id); }
  replayMetadata(id: string, live: LiveSession) {
    for (const update of this.earlyMetadata.get(id)?.values() ?? []) this.metadata(live, update);
  }
  private observeToolLoop(chatKey: string, r: Runtime, update: SessionUpdate): void {
    const turn = r.tracker.activeTurn;
    if (!turn || turn.canceling || this.env.config.toolLoopGuardEnabled === false) return;
    const action = r.guard.observe(update);
    if (!action) return;
    if (action.action === "abort") {
      turn.loopAborted = true; turn.loopToolName = action.tool;
      void this.host.cancelRuntime(chatKey, r, "loop").catch(() => {});
      this.env.emit({ kind: "notice", chatKey, code: "toolLoopAborted", values: { tool: action.tool, count: action.count } });
      return;
    }
    if (!this.env.client().capabilities.steer) return;
    const client = this.env.client(), epoch = r.sessionEpoch;
    this.env.checkedClient(client);
    try {
      if (client.steer) {
        void client.steer(turn.sessionId, toolLoopHint(action)).then(result => {
          if (result.status !== "delivered") { log("tool_loop_hint_skipped"); return; }
          if (result.disposition === "started") {
            void result.promise?.catch(() => {});
            // Never resurrect an ended turn. Only cancel the orphan if no newer turn owns it.
            if (r.tracker.activeTurn === turn && r.sessionEpoch === epoch && result.rpcId !== undefined && result.promise &&
              r.tracker.registerInternal(turn.sessionId, result.rpcId))
              void result.promise.then(() => r.tracker.settle(result.rpcId!), () => r.tracker.settle(result.rpcId!));
            else if ((!r.tracker.activeTurn || r.tracker.activeTurn === turn) && r.session && r.sessionEpoch === epoch)
              void client.cancel(turn.sessionId).catch(() => {});
          }
        }).catch(() => log("tool_loop_hint_skipped"));
      } else {
        const request = client.prompt(turn.sessionId, toolLoopHint(action));
        if (r.tracker.activeTurn === turn) r.tracker.registerInternal(turn.sessionId, request.rpcId);
        else if (!r.tracker.activeTurn && r.session && r.sessionEpoch === epoch) void client.cancel(turn.sessionId).catch(() => {});
        void request.promise.then(() => r.tracker.settle(request.rpcId), () => {
          log("tool_loop_hint_skipped"); r.tracker.settle(request.rpcId);
        });
      }
    } catch { log("tool_loop_hint_skipped"); }
  }
  attachClient(client: AgentBackend) {
    // A provider switch may retire the API client before its last /bg finishes.
    let references = 1;
    const subscriptions: Array<() => void> = [];
    const lease = { client, retain: () => { references++; }, release: async () => {
      if (--references) return;
      for (const unsubscribe of subscriptions) {
        try { unsubscribe(); } catch { /* continue cleanup */ }
      }
      await client.dispose();
    } };
    this.clients.set(client, lease);
    try {
      client.configureBrain?.(brainMcpOptions(this.env.config));
      if (client.onNotice) subscriptions.push(client.onNotice((id, code, values) => {
        if (this.env.isStopping()) return;
        const run = this.host.isolated().getRun(client, id);
        if (run) return;
        const match = client === this.env.client() && this.host.runtimes.findSession(id);
        if (match) this.env.emit({ kind: "notice", chatKey: match[0], code, values });
      }));
      subscriptions.push(client.onSessionUpdate((id, update) => {
        if (this.env.isStopping()) return;
        const isolated = this.host.isolated().getRun(client, id);
        if (isolated) return this.host.isolated().observe(isolated, update);
        if (client !== this.env.client()) return;
        const match = this.host.runtimes.findSession(id);
        if (!match) {
          // session/new may send metadata before its response (and before we know its id).
          if (this.openingSessions && ["usage_update", "available_commands_update"].includes(update.sessionUpdate) &&
            (this.earlyMetadata.has(id) || this.earlyMetadata.size < 32)) {
            const pending = this.earlyMetadata.get(id) ?? new Map<string, SessionUpdate>();
            pending.set(update.sessionUpdate, update); this.earlyMetadata.set(id, pending);
          }
          return;
        }
        const [chatKey, runtime] = match;
        this.metadata(runtime.session!, update);
        if (update.sessionUpdate === "usage_update" && update.compacted === true)
          this.host.runtimes.markInstructionsPending(chatKey, runtime, { expectedSessionId: id });
        if (update.sessionUpdate === "config_option_update" && update.configOptions) {
          const before = runtime.session!.options.find(o => o.id === "mode")?.currentValue;
          const after = update.configOptions.find(o => o.id === "mode")?.currentValue;
          runtime.session!.options = update.configOptions; runtime.version++;
          if (before !== after) {
            runtime.modeRevision++;
            this.host.interactions.invalidateApprovals(chatKey, { code: "cancelled" });
          }
        }
        if (runtime.tracker.activeTurn) {
          this.host.asyncOutput.recordTurnUpdate(chatKey, id, update);
          if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update")
            runtime.tracker.recordSkills(extractSkillNamesFromToolUpdate(this.env.config.defaultCwd, update, this.env.config.allowedCwdRoots, this.env.config.knowledgeRoot));
          runtime.tracker.update(update);
          this.observeToolLoop(chatKey, runtime, update);
          this.host.watch.activity(id, this.host.runtimes.busy(runtime));
        } else {
          // Session /usage can also emit usage metadata. Only treat it as background activity
          // when there is actual async output/tool work to settle.
          if (["agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update"].includes(update.sessionUpdate) ||
            (update.sessionUpdate === "usage_update" && this.host.asyncOutput.hasPending(chatKey, id))) this.host.runtimes.resetIdle(chatKey);
          this.host.asyncOutput.observe(chatKey, id, update);
        }
      }));
      subscriptions.push(client.onPermissionRequest(req => this.host.interactions.handlePermission(req, client)));
      subscriptions.push(client.onElicitationRequest(req => {
        if (client !== this.env.client() || this.host.isolated().getRun(client, req.sessionId))
          void client.respondElicitation(req.rpcId, { action: "decline" }).catch(() => {});
        else this.host.interactions.handleQuestion(req);
      }));
      if (client.onRequestCancelled) subscriptions.push(client.onRequestCancelled((id, rpcId) => {
        this.host.interactions.withdraw(id, rpcId, client);
      }));
      subscriptions.push(client.onDisconnect((reason, sessionId) => this.backendDisconnected(client, reason, sessionId)));
      return lease;
    } catch (error) {
      void lease.release().catch(() => {});
      throw error;
    }
  }
  backendDisconnected(client: AgentBackend, reason: string, sessionId?: string): void {
    log("backend_reset");
    this.host.isolated().abortForClient(client, sessionId, reason);
    if (!(client === this.env.client())) return;
    if (sessionId) this.earlyMetadata.delete(sessionId); else this.earlyMetadata.clear();
    for (const [chatKey, r] of this.host.runtimes.all) {
      // An intentional per-session close can emit a disconnect after we fenced it.
      // A speculative connection failure must not notify a dormant chat.
      const warming = !r.session && this.host.isWarming(chatKey);
      if (sessionId && (!r.session || r.state.activeSessionId !== sessionId)) continue;
      if (!this.env.isStopping()) this.host.asyncOutput.flush(chatKey);
      this.host.asyncOutput.resetSession(chatKey);
      if (reason === "authentication_required" && r.tracker.activeTurn) r.tracker.activeTurn.terminationReason = reason;
      detachSession(r); r.version++;
      this.host.interactions.invalidateQuestions(chatKey, { code: "reset" }, false);
      this.host.interactions.invalidateApprovals(chatKey, { code: "reset" }, false);
      r.tracker.abort(); this.host.queue.pause(chatKey, r);
      if (!warming && !this.env.isStopping()) this.env.emit({ kind: "notice", chatKey, code: reason === "authentication_required"
        ? "authNotice" : reason === "cancel_timeout" ? "cancelTimeoutNotice" : "resetNotice" });
    }
  }
  private metadata(r: LiveSession, update: SessionUpdate): void {
    if (update.sessionUpdate === "usage_update") {
      if (update.contextReset === true) {
        r.contextUsage = undefined;
        r.contextWarnTier = 0;
      }
      const { used, size } = update;
      if (typeof used === "number" && Number.isFinite(used) && used >= 0 &&
        typeof size === "number" && Number.isFinite(size) && size > 0) {
        r.contextUsage = { used, size, ...(update.estimated === true ? { estimated: true } : {}) };
        if (used / size * 100 <= Math.max(0, (this.env.config.contextWarnPercent ?? 75) - 10)) r.contextWarnTier = 0;
      }
    }
    if (update.sessionUpdate === "available_commands_update" && Array.isArray(update.availableCommands)) {
      const commands = new Map<string, AvailableCommand>();
      for (const command of update.availableCommands) {
        if (!command || typeof command !== "object") continue;
        const { name, description } = command as { name?: unknown; description?: unknown };
        if (typeof name !== "string" || !/^[A-Za-z][A-Za-z0-9_-]*$/.test(name) || reservedCommands.has(name.toLowerCase()) || commands.has(name.toLowerCase())) continue;
        // Redact before truncation too: cutting a quoted credential could otherwise expose its prefix.
        const clean = typeof description === "string"
          ? redact(description.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").trim()).slice(0, 120) : "";
        commands.set(name.toLowerCase(), { name, ...(clean ? { description: clean } : {}) });
      }
      r.availableCommands = commands;
      r.commandsReady = true;
      for (const done of [...r.commandsWaiters]) done();
    }
  }

}
