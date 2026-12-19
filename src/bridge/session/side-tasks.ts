import { randomBytes } from "node:crypto";
import type { AgentBackend } from "../../backend/types.js";
import { configuredApprovalMode } from "../../config.js";
import { UiError, UiErrorCode } from "../../i18n.js";
import { log, redactSecrets } from "../../logger.js";
import { CONSECUTIVE_DENY_LIMIT, migrateApprovalMode } from "../../policy/permission-policy.js";
import { parseChatKey } from "../chat-key.js";
import { appendHistory } from "../memory/history.js";
import { parseAgentOutput } from "../agent-output.js";
import { buildSideContext } from "./handoff.js";
import type { IsolatedRunner } from "./isolated-runner.js";
import type { SessionEnvironment, SessionRuntimes } from "./runtime.js";
import { turnText } from "./turn-tracker.js";
import { MAX_TASK_TEXT_CHARS, type BackgroundTaskInfo, type IsolatedTaskResult } from "./types.js";

interface SideRun {
  kind: "btw" | "bg";
  info: BackgroundTaskInfo;
  controller: AbortController;
  done?: Promise<IsolatedTaskResult>;
}

export class SideTasks {
  private readonly sideRuns = new Map<string, SideRun>();
  constructor(private readonly env: SessionEnvironment,
    private readonly runtimes: Pick<SessionRuntimes, "acquire" | "cwd" | "outboundBaseCwd" | "ownsSession" | "memoryOptions">,
    private readonly subscription: Pick<AgentBackend, "capabilities">,
    private readonly runner: Pick<IsolatedRunner, "runSide">) {}

  abortChatSideRuns(chatKey: string): Array<Promise<IsolatedTaskResult>> {
    const sides = [...this.sideRuns.values()].filter(run => run.info.chatKey === chatKey);
    for (const run of sides) run.controller.abort();
    return sides.flatMap(run => run.done ? [run.done] : []);
  }

  private startSideTask(chatKey: string, prompt: string, kind: "btw" | "bg"): SideRun {
    if (this.env.controls.isDeleting(chatKey)) throw new UiError(UiErrorCode.TaskRunning);
    if (this.env.isStopping()) throw new UiError(UiErrorCode.Stopping);
    if (this.env.isSwitching()) throw new UiError(UiErrorCode.ProviderSwitching);
    if (!prompt.trim() || prompt.length > MAX_TASK_TEXT_CHARS) throw new UiError(UiErrorCode.TaskTextInvalid);
    const runs = [...this.sideRuns.values()].filter(run => run.kind === kind);
    if (runs.length >= (kind === "btw" ? 4 : 6) || runs.filter(run => run.info.chatKey === chatKey).length >= (kind === "btw" ? 2 : 3))
      throw new UiError(UiErrorCode.SideTaskLimitReached);
    const backend = this.env.checkedClient().capabilities.kind;
    const r = this.runtimes.acquire(chatKey), state = r.state, cwd = this.runtimes.cwd(this.runtimes.outboundBaseCwd(chatKey));
    const gen = this.env.controls.generation(chatKey);
    const cfg = this.env.config;
    let id: string; do { id = randomBytes(2).toString("hex"); } while (this.sideRuns.has(id));
    const info: BackgroundTaskInfo = { id, chatKey, cwd, startedAt: Date.now(), promptPreview: redactSecrets(prompt).replace(/\s+/g, " ").slice(0, 80) };
    const run: SideRun = { kind, info, controller: new AbortController() };
    // Reserve capacity before the first await (including session/new).
    this.sideRuns.set(id, run);
    const liveMode = r.session?.options.find(o => o.id === "mode")?.currentValue;
    const inherited = liveMode ?? state.preferredMode ?? configuredApprovalMode(cfg, backend);
    const mode = kind === "btw" || backend !== this.subscription.capabilities.kind
      ? "plan" : migrateApprovalMode(inherited)?.mode ?? "plan";
    const sideSessionId = this.runtimes.ownsSession(r) ? state.activeSessionId : undefined;
    const activeAssistantText = kind === "btw" && r.tracker.activeTurn
      ? parseAgentOutput(turnText(r.tracker.activeTurn, true)).outbound.text : undefined;
    const sideContext = kind === "btw" && (sideSessionId || activeAssistantText)
      ? buildSideContext({ ...this.runtimes.memoryOptions(), historyArchiveEnabled: cfg.historyArchiveEnabled }, {
        chatKey, sessionId: sideSessionId, activeAssistantText,
      }) : undefined;
    const archive = (role: "user" | "assistant", text: string, result?: IsolatedTaskResult) => appendHistory({ ...this.runtimes.memoryOptions(), historyArchiveEnabled: cfg.historyArchiveEnabled ?? true }, {
      role, kind: result && result.status !== "ok" ? "partial" : "message", origin: "background", text, chatKey,
      threadId: parseChatKey(chatKey).threadId, cwd, sessionId: info.sessionId,
    });
    if (kind === "bg") archive("user", `[bg #${id}] ${prompt}`);
    const context = kind === "btw" ?
      "[Side-Channel Quick Ask] Give a direct, concise answer. This is a standalone read-only session: do not modify files, execute commands, or start long tasks. No interactive approvals are available. Use any attached main-chat reference context only to understand the user's question; this reply will not be added back to the main session." +
        (sideContext ? "\n\n" + sideContext : "") :
      `[Background Task #${id}] Work independently on the user task. Interactive tool approvals are available. Report final results and deliver any requested artifacts.`;
    run.done = this.runner.runSide({ id, name: id, chatKey, prompt, cwd, mode,
      source: "manual", timeoutSeconds: kind === "btw" ? 120 : cfg.bgTimeoutSeconds ?? 1200,
      signal: run.controller.signal }, {
      info, context, readOnly: kind === "btw",
      onPermissionAbort: kind === "bg" ? () => this.env.emit({ kind: "notice", chatKey, code: "bgPermissionCircuitBreak",
        values: { id, count: CONSECUTIVE_DENY_LIMIT } }) : undefined,
    }).then(result => {
      if (!this.env.isStopping() && this.env.controls.generation(chatKey) === gen && kind === "bg") {
        archive("assistant", `[bg #${id}] ${result.terminationReason ?? result.status}${result.errorKind ? " (" + result.errorKind + ")" : ""}\n` + parseAgentOutput(result.text).outbound.text, result);
        this.env.emit({ kind: "bg-done", chatKey, task: { ...info }, result });
      }
      return result;
    }).finally(() => { this.sideRuns.delete(id); });
    return run;
  }

  runSideQuestion(chatKey: string, question: string): Promise<IsolatedTaskResult> {
    return this.startSideTask(chatKey, question, "btw").done!;
  }

  startBackgroundTask(chatKey: string, task: string): BackgroundTaskInfo {
    const run = this.startSideTask(chatKey, task, "bg");
    void run.done!.catch(() => log("background_task_failed"));
    return { ...run.info };
  }

  listBackgroundTasks(chatKey: string): BackgroundTaskInfo[] {
    return [...this.sideRuns.values()].filter(run => run.kind === "bg" && run.info.chatKey === chatKey).map(run => ({ ...run.info }));
  }

  cancelBackgroundTask(chatKey: string, id: string): number {
    let count = 0;
    for (const run of this.sideRuns.values()) if (run.kind === "bg" && run.info.chatKey === chatKey && (id === "all" || run.info.id === id.replace(/^#/, ""))) {
      run.controller.abort(); count++;
    }
    return count;
  }
}
