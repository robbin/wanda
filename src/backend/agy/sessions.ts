import { BackendRpcError, type AgentBackend, type BackendNotice, type PermissionRequest,
  type PermissionOutcome, type RpcId, type SessionUpdate } from "../types.js";
import { DenyCircuitBreaker } from "../rpc-channel.js";
import { BackgroundTasks } from "./background-tasks.js";
import { executorFailure, isRelayedToolUpdate } from "./quirks.js";
import { Recovery, type RecoveryOptions } from "./recovery.js";

const MAX_EXECUTOR_TEXT = 512 * 1024;
interface Turn {
  id: string; text: string; count: number; failed?: boolean; cancelled?: "user" | "internal";
  active: Set<string>; overflow?: boolean; recovery?: Recovery;
  denies: DenyCircuitBreaker; abort?: () => void; denied?: () => void; deniedAt?: number;
}
type Prompt = AgentBackend["prompt"];

/** State is transport-local: provider changes and isolated clients may reuse session and RPC ids. */
export class AgySessions {
  readonly tasks = new Map<string, BackgroundTasks>();
  readonly turns = new Map<string, Turn>();
  private pending = new Map<RpcId, { id: string; request?: PermissionRequest; automatic?: boolean; turn?: Turn }>();
  constructor(private backend: AgentBackend, private notice: BackendNotice, private config: RecoveryOptions = {}, private cancelWire = (id: string) => backend.cancel(id)) {}
  hasBackgroundWork = (id: string, persistent = false) => {
    const t = this.tasks.get(id);
    return !!(persistent ? t?.counts().transport : t?.size);
  };
  clear(id?: string) {
    if (id === undefined) {
      for (const turn of this.turns.values()) turn.recovery?.stop();
      this.turns.clear(); this.tasks.clear(); this.pending.clear();
    } else {
      this.turns.get(id)?.recovery?.stop();
      this.turns.delete(id); this.tasks.delete(id);
      for (const [rpc, item] of this.pending) if (item.id === id) this.pending.delete(rpc);
    }
  }
  modeChanged(id: string) {
    this.turns.get(id)?.denies.reset();
    for (const item of this.pending.values()) if (item.id === id) item.turn = undefined;
  }
  update(id: string, update: SessionUpdate) {
    if (isRelayedToolUpdate(update)) return false;
    const turn = this.turns.get(id);
    turn?.recovery?.touch();
    if (update.sessionUpdate === "agent_message_chunk" && turn) {
      const content = update.content as { text?: unknown; type?: unknown } | undefined;
      if (content?.type === "text" && typeof content.text === "string") {
        // Keep the diagnostic buffer bounded without letting an earlier preview
        // crowd out a standalone executor warning after a rejection.
        if (turn.deniedAt && turn.text.length + content.text.length > MAX_EXECUTOR_TEXT) {
          turn.text = turn.text.slice(turn.deniedAt);
          turn.deniedAt = 0;
        }
        turn.text += content.text.slice(0, MAX_EXECUTOR_TEXT - turn.text.length);
      }
    }
    if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
      this.tasks.get(id)?.update(update, turn?.id);
      if (turn && update.toolCallId) {
        if (["completed", "failed", "cancelled", "canceled"].includes(String(update.status))) turn.active.delete(update.toolCallId);
        else if (turn.active.size < 2048) turn.active.add(update.toolCallId);
        else turn.overflow = true;
      }
    }
    return true;
  }
  question(id: string, rpc: RpcId) { this.pending.set(rpc, { id }); this.turns.get(id)?.recovery?.touch(); }
  answered(rpc: RpcId) {
    const p = this.pending.get(rpc); this.pending.delete(rpc);
    if (p) this.turns.get(p.id)?.recovery?.touch();
    return p;
  }
  trackAcpPermission = (request: PermissionRequest, automatic: boolean) => {
    const id = request.sessionId, turn = this.turns.get(id);
    this.pending.set(request.rpcId, { id, turn, request, automatic });
    turn?.recovery?.touch();
  };
  decision(rpc: RpcId, outcome: PermissionOutcome) {
    const p = this.answered(rpc);
    if (!p?.request || outcome.outcome !== "selected" || !p.turn || p.turn !== this.turns.get(p.id) || p.turn.cancelled) return;
    const { id, turn, request } = p;
    const option = request.options.find(o => o.optionId === outcome.optionId);
    if (option?.kind === "allow_once") {
      if (!p.automatic) turn.denies.reset();
      this.tasks.get(id)?.update(request.toolCall, turn.id);
    } else if (!p.automatic && option?.kind === "reject_once") {
      turn.deniedAt = turn.text.length;
      turn.denied?.();
      if (!turn.denies.deny()) return;
      turn.abort?.();
      return () => {
        if (this.turns.get(id) === turn && !turn.cancelled)
          void this.backend.cancel(id).catch(() => this.backend.forceReset("cancel_failed")).catch(() => {});
      };
    }
  }
  cancel(id: string, user = false) {
    const turn = this.turns.get(id);
    if (turn) { turn.cancelled ??= user ? "user" : "internal"; turn.recovery?.stop(); }
  }
  prompt(send: Prompt, ...args: Parameters<Prompt>): ReturnType<Prompt> {
    const [id, content, options] = args, first = send(...args);
    const turn: Turn = this.turns.get(id) ?? { id: String(first.rpcId), text: "", count: 0,
      active: new Set(), denies: new DenyCircuitBreaker() };
    turn.abort = options?.onPermissionAbort ?? turn.abort;
    turn.denied = options?.onPermissionDenied ?? turn.denied;
    // Follow-ups reset the streak but do not revoke this turn's pending cards.
    if (turn.count) turn.denies.reset();
    const tasks = this.tasks.get(id) ?? new BackgroundTasks();
    if (!turn.count++) { this.turns.set(id, turn); this.tasks.set(id, tasks); tasks.startTurn(turn.id); }
    else turn.recovery?.stop();
    let pending = first.promise;
    const input = options?.superseded;
    if (this.config.stallRecoveryEnabled && turn.count === 1 && !options?.signal && !input?.aborted) {
      // Keep the stall watchdog, but a continuation cannot complete a cancelled slash command.
      const compact = typeof content === "string" && /^\s*\/compact(?:\s|$)/i.test(content);
      const recovery = turn.recovery = new Recovery({
        sessionId: id, notice: this.notice,
        busy: () => !!(turn.active.size || turn.overflow || tasks.size || [...this.pending.values()].some(p => p.id === id)),
        cancel: () => this.cancelWire(id),
        reset: reason => { void this.backend.forceReset(reason).catch(() => {}); },
      }, compact ? { ...this.config, stallMaxRetries: 0 } : this.config);
      input?.addEventListener("abort", recovery.stop, { once: true });
      pending = recovery.run(pending, content => send(id, content).promise)
        .finally(() => input?.removeEventListener("abort", recovery.stop));
    }
    const promise = pending.then(result => {
      const failure = result.stopReason === "end_turn" && (executorFailure(turn.text) ??
        (turn.deniedAt ? executorFailure(turn.text.slice(turn.deniedAt)) : undefined));
      if (failure) throw new BackendRpcError(-32000, failure === "authentication_required" ? "unknown" : failure, failure === "authentication_required");
      if (result.interrupted || (turn.cancelled ? turn.cancelled !== "user" || result.stopReason !== "cancelled" : result.stopReason !== "end_turn"))
        turn.failed = true;
      return result;
    }).catch(error => { turn.failed = true; throw error; }).finally(() => {
      if (--turn.count || this.turns.get(id) !== turn) return;
      if (!turn.failed) tasks.endTurn(turn.id);
      this.turns.delete(id);
    });
    return { rpcId: first.rpcId, promise };
  }
}
