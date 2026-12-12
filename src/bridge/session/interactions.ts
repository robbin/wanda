import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  type AcpConfigOption, type BackendCapabilities, type CompatibleAgentBackend,
  type ElicitationRequest, type ElicitationResult, type PermissionRequest,
} from "../../backend/types.js";
import { classifyAcpPermissionToolCall, CONSECUTIVE_DENY_LIMIT, type PermissionPolicy } from "../../backend/permission-policy.js";
import type { CardStatus, NoticeCode } from "../../i18n.js";
import { redact } from "../../logger.js";
import { containsHighRiskSecret } from "../knowledge/capture.js";
import { parseQuestionForm, questionTextTarget, type PendingQuestion } from "./questions.js";
import type { ActiveTurn, TurnTracker } from "./turn-tracker.js";
import type { ChatState } from "../state-store.js";
import type { IsolatedRun } from "./isolated-runner.js";

const BRAIN_MCP_SERVER_NAME = "wanda-brain";
const BRAIN_READ_ONLY_TOOLS = new Set(["memory_read", "session_search", "knowledge_search", "knowledge_overview", "knowledge_links", "knowledge_health"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function matchReadOnlyBrainTool(toolCall: PermissionRequest["toolCall"]): "memory_read" | "session_search" | "knowledge_search" | "knowledge_overview" | "knowledge_links" | "knowledge_health" | undefined {
  const { name, kind, title, rawInput, args } = toolCall as Record<string, unknown>;
  if (name !== "call_mcp_tool" || kind !== "execute" || !isRecord(rawInput)) return undefined;
  const { ServerName, ToolName, Arguments } = rawInput;
  if (ServerName !== BRAIN_MCP_SERVER_NAME || typeof ToolName !== "string" || !BRAIN_READ_ONLY_TOOLS.has(ToolName)) return undefined;
  if (title !== `MCP Tool ${ToolName}`) return undefined;
  if (Arguments !== undefined && !isRecord(Arguments)) return undefined;
  if (args !== undefined) {
    if (!isRecord(args) || args.ServerName !== BRAIN_MCP_SERVER_NAME || args.ToolName !== ToolName) return undefined;
    if (args.Arguments !== undefined && !isRecord(args.Arguments)) return undefined;
    if (!isDeepStrictEqual(args.Arguments, Arguments)) return undefined;
  }
  return ToolName as "memory_read" | "session_search" | "knowledge_search" | "knowledge_overview" | "knowledge_links" | "knowledge_health";
}

export interface PendingApproval {
  token: string; request: PermissionRequest; sessionId: string; chatId: string; messageId?: number;
  text: string; status?: CardStatus; bgTaskId?: string; onceOnly?: boolean; sessionGrantKey?: string;
  modeRevision?: number; sessionEpoch?: number; turnId?: string; inputRevision?: number;
}

export interface InteractionRuntimeView {
  state: ChatState;
  options: AcpConfigOption[];
  tracker: TurnTracker;
  modeRevision: number;
  sessionEpoch: number;
  inputRevision: number;
  sessionAllowedPermissions: Set<string>;
  consecutivePermissionDenies: number;
}

export interface InteractionHost {
  client(): CompatibleAgentBackend;
  backendCapabilities(): Readonly<BackendCapabilities>;
  permissionPolicy(): PermissionPolicy;
  config(): { mcpEnabled?: boolean; historyArchiveEnabled?: boolean; knowledgeRoot?: string };
  runtime(chatKey: string): InteractionRuntimeView;
  findSession(sessionId: string): [string, InteractionRuntimeView] | undefined;
  isolatedRun(client: CompatibleAgentBackend, sessionId: string): IsolatedRun | undefined;
  busy(r: InteractionRuntimeView): boolean;
  resetIdle(chatKey: string): void;
  watchActivity(sessionId: string, busy: boolean): void;
  watchSetBusy(sessionId: string, busy: boolean): void;
  observeBackground(sessionId: string, toolCall: Record<string, unknown>, turnId?: string): void;
  invalidateRecovery(chatKey: string, sessionId?: string): void;
  pauseQueue(chatKey: string, r: InteractionRuntimeView): void;
  cancelRuntime(chatKey: string, r: InteractionRuntimeView): Promise<unknown>;
  cancelBackgroundTask(chatKey: string, id: string): number;
  emit(event:
    | { kind: "approval"; chatKey: string; approval: PendingApproval }
    | { kind: "approval-end"; chatKey: string; approval: PendingApproval }
    | { kind: "question"; chatKey: string; question: PendingQuestion }
    | { kind: "question-update"; chatKey: string; question: PendingQuestion }
    | { kind: "question-end"; chatKey: string; question: PendingQuestion }
    | { kind: "notice"; chatKey: string; code: NoticeCode; values?: Record<string, string | number> }
  ): void;
}

export class InteractionCoordinator {
  readonly approvals = new Map<string, PendingApproval>();
  readonly questions = new Map<string, PendingQuestion>();

  constructor(private host: InteractionHost) {}

  hasForegroundPending(chatKey: string): boolean {
    return [...this.approvals.values()].some(a => a.chatId === chatKey && !a.bgTaskId) ||
      [...this.questions.values()].some(q => q.chatId === chatKey);
  }

  /** A native cancellation retires just this card, without replying to the withdrawn request. */
  withdraw(id: string, rpcId: PermissionRequest["rpcId"]): void {
    for (const [token, approval] of this.approvals) if (approval.sessionId === id && approval.request.rpcId === rpcId) {
      this.approvals.delete(token); approval.status = { code: "cancelled" };
      if (!approval.bgTaskId) this.host.runtime(approval.chatId).tracker.activeTurn?.pendingApprovals.delete(token);
      this.host.emit({ kind: "approval-end", chatKey: approval.chatId, approval });
    }
    for (const [token, question] of this.questions) if (question.sessionId === id && question.request.rpcId === rpcId) {
      this.questions.delete(token); question.status = { code: "cancelled" };
      this.host.runtime(question.chatId).tracker.activeTurn?.pendingQuestions.delete(token);
      this.host.emit({ kind: "question-end", chatKey: question.chatId, question });
    }
    const match = this.host.findSession(id);
    if (match) this.host.watchActivity(id, this.host.busy(match[1]));
  }

  handleQuestion(req: ElicitationRequest): void {
    const match = this.host.findSession(req.sessionId);
    const form = req.mode === "form" ? parseQuestionForm(req.requestedSchema) : undefined;
    if (!match || !match[1].tracker.activeTurn || match[1].tracker.activeTurn.canceling || !form) {
      void this.host.client().respondElicitation(req.rpcId, { action: "decline" }).catch(() => {}); return;
    }
    if ([...this.questions.values()].some(q => q.request.rpcId === req.rpcId)) return;
    const [chatKey, r] = match;
    let token: string;
    do { token = randomBytes(4).toString("hex"); } while (this.questions.has(token));
    const question: PendingQuestion = { token, chatId: chatKey, sessionId: req.sessionId, request: req, form,
      text: redact(req.message).slice(0, 2400), selected: new Set(), seenCallbacks: new Set() };
    this.questions.set(token, question); r.tracker.activeTurn!.pendingQuestions.add(token);
    this.host.watchSetBusy(req.sessionId, true);
    this.host.emit({ kind: "question", chatKey, question });
  }

  async answerQuestion(chatKey: string, token: string, action: string, callbackId?: string): Promise<"submitted" | "updated" | "expired" | "invalid"> {
    const q = this.questions.get(token);
    if (!q || q.chatId !== chatKey) return "expired";
    this.host.resetIdle(chatKey);
    if (callbackId && q.seenCallbacks.has(callbackId)) return "updated";
    if (action === "cancel") {
      await this.completeQuestion(q, { action: "cancel" }, { code: "questionCancelled" }); return "submitted";
    }
    const form = q.form;
    if (form.kind === "multiple") {
      const toggle = /^t:(\d{1,2})$/.exec(action);
      if (toggle) {
        const index = Number(toggle[1]);
        if (!form.options[index]) return "invalid";
        if (callbackId) {
          if (q.seenCallbacks.size >= 1000) return "invalid";
          q.seenCallbacks.add(callbackId);
        }
        if (q.selected.has(index)) q.selected.delete(index); else q.selected.add(index);
        this.host.emit({ kind: "question-update", chatKey, question: q }); return "updated";
      }
      if (action === "submit" && q.selected.size >= form.minItems && q.selected.size <= form.maxItems) {
        const values = [...q.selected].sort((a, b) => a - b).map(index => form.options[index]!.value);
        await this.completeQuestion(q, { action: "accept", content: { [form.field]: values } }, { code: "submitted" });
        return "submitted";
      }
    }
    if (form.kind === "single" && /^\d{1,2}$/.test(action)) {
      const option = form.options[Number(action)];
      if (option) {
        await this.completeQuestion(q, { action: "accept", content: { [form.field]: option.value } }, { code: "selected", value: redact(option.label).slice(0, 100) });
        return "submitted";
      }
    }
    return "invalid";
  }

  hasPendingTextQuestion(chatKey: string): boolean {
    return [...this.questions.values()].some(q => q.chatId === chatKey && !!questionTextTarget(q.form));
  }

  async answerQuestionText(chatKey: string, text: string): Promise<boolean> {
    const q = [...this.questions.values()].find(q => q.chatId === chatKey && questionTextTarget(q.form));
    if (!q) return false;
    this.host.resetIdle(chatKey);
    const target = questionTextTarget(q.form)!;
    const length = [...text].length;
    if (length < target.minLength || length > target.maxLength) {
      this.host.emit({ kind: "notice", chatKey, code: "answerLength" }); return true;
    }
    await this.completeQuestion(q, { action: "accept", content: { [target.field]: text } }, { code: "textSubmitted" });
    return true;
  }

  private async completeQuestion(q: PendingQuestion, result: ElicitationResult, status: CardStatus): Promise<void> {
    this.questions.delete(q.token); // Consume before any await: single choice/submit/cancel are idempotent.
    const r = this.host.runtime(q.chatId);
    r.tracker.activeTurn?.pendingQuestions.delete(q.token);
    q.status = status;
    this.host.watchActivity(q.sessionId, this.host.busy(r));
    this.host.emit({ kind: "question-end", chatKey: q.chatId, question: q });
    await this.host.client().respondElicitation(q.request.rpcId, result);
  }

  invalidateQuestions(chatKey: string, status: CardStatus, respond = true): void {
    for (const [token, q] of this.questions) {
      if (q.chatId !== chatKey) continue;
      this.questions.delete(token); this.host.runtime(chatKey).tracker.activeTurn?.pendingQuestions.delete(token);
      q.status = status;
      if (respond) void this.host.client().respondElicitation(q.request.rpcId, { action: "cancel" }).catch(() => {});
      this.host.emit({ kind: "question-end", chatKey, question: q });
    }
  }

  private singleAllowOnceOption(req: PermissionRequest): PermissionRequest["options"][number] | undefined {
    // Only ever select a single unambiguous allow_once option whose optionId is unique across all options.
    const allowOnce = req.options.filter(o => o.kind === "allow_once");
    if (allowOnce.length !== 1) return undefined;
    const candidate = allowOnce[0]!;
    return req.options.filter(o => o.optionId === candidate.optionId).length === 1 ? candidate : undefined;
  }

  private autoApproveReadOnlyBrainOption(req: PermissionRequest): PermissionRequest["options"][number] | undefined {
    const cfg = this.host.config();
    if (cfg.mcpEnabled === false) return undefined;
    const toolName = matchReadOnlyBrainTool(req.toolCall);
    if (!toolName) return undefined;
    if (toolName === "session_search" && cfg.historyArchiveEnabled === false) return undefined;
    if ((toolName === "knowledge_search" || toolName === "knowledge_overview" || toolName === "knowledge_links" || toolName === "knowledge_health") && !cfg.knowledgeRoot) return undefined;
    return this.singleAllowOnceOption(req);
  }

  handlePermission(req: PermissionRequest, client = this.host.client()): void {
    const isolated = this.host.isolatedRun(client, req.sessionId);
    const match = client === this.host.client() && !isolated ? this.host.findSession(req.sessionId) : undefined;
    if (isolated && !isolated.active) { void client.respondPermission(req.rpcId, { outcome: "cancelled" }).catch(() => {}); return; }
    if (isolated && !isolated.bgTaskId) {
      const option = isolated.readOnly ? this.autoApproveReadOnlyBrainOption(req) : isolated.autoApprovePermissions
        ? req.options.find(o => o.kind === "allow_once") ?? req.options.find(o => o.kind === "allow_always") : undefined;
      void client.respondPermission(req.rpcId, option ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" }).catch(() => {});
      return;
    }
    if ((!isolated?.bgTaskId && (!match || !match[1].tracker.activeTurn || match[1].tracker.activeTurn.canceling)) || !req.options.length) {
      void client.respondPermission(req.rpcId, { outcome: "cancelled" }).catch(() => {}); return;
    }
    const chatKey = isolated?.chatKey ?? match![0], r = match?.[1];
    const autoApproveOption = this.autoApproveReadOnlyBrainOption(req);
    if (autoApproveOption) {
      if (r) { r.tracker.approvedTool(req.toolCall); this.host.watchActivity(req.sessionId, this.host.busy(r)); }
      void client.respondPermission(req.rpcId, { outcome: "selected", optionId: autoApproveOption.optionId }).catch(() => {});
      return;
    }
    let onceOnly = false;
    let sessionGrantKey: string | undefined;
    if (this.host.backendCapabilities().acpPermissionPolicy) {
      const cfg = this.host.config();
      const classification = classifyAcpPermissionToolCall(req.toolCall as Record<string, unknown>);
      const currentMode = isolated?.bgTaskId ? isolated.approvalMode : (r?.options.find(o => o.id === "mode")?.currentValue ?? r?.state.preferredMode);
      const inPlanMode = currentMode === "plan";
      const rawIn = isRecord(req.toolCall.rawInput) ? req.toolCall.rawInput : undefined;
      const targetsBrainCapture = classification.reason === "brain_knowledge_capture"
        || (rawIn?.ServerName === BRAIN_MCP_SERVER_NAME && rawIn?.ToolName === "knowledge_capture");
      if (inPlanMode && targetsBrainCapture) {
        void client.respondPermission(req.rpcId, { outcome: "cancelled" }).catch(() => {});
        return;
      }
      const allowOnce = this.singleAllowOnceOption(req);
      const relaxedAllowed = this.host.permissionPolicy() === "relaxed" && !classification.sensitive && classification.relaxedAutoApprove
        && (classification.reason !== "brain_memory_write" || cfg.mcpEnabled !== false)
        && (classification.reason !== "brain_knowledge_capture" || (cfg.mcpEnabled !== false && !!cfg.knowledgeRoot))
        && (!inPlanMode || classification.readOnlySafe);
      const sessionAllowed = !isolated?.bgTaskId && !!r && !inPlanMode && !classification.sensitive
        && !!classification.sessionKey && r.sessionAllowedPermissions.has(classification.sessionKey);
      if (allowOnce && (relaxedAllowed || sessionAllowed)) {
        if (r) {
          r.tracker.approvedTool(req.toolCall);
          this.host.observeBackground(req.sessionId, req.toolCall, r.tracker.activeTurn?.turnId);
          this.host.watchActivity(req.sessionId, this.host.busy(r));
        }
        void client.respondPermission(req.rpcId, { outcome: "selected", optionId: allowOnce.optionId }).catch(() => {});
        return;
      }
      onceOnly = classification.sensitive || classification.reason === "brain_memory_write" || classification.reason === "brain_knowledge_capture";
      if (!isolated?.bgTaskId && !inPlanMode && !onceOnly && classification.sessionKey && allowOnce) {
        sessionGrantKey = classification.sessionKey;
      }
    }
    if (isolated?.bgTaskId) {
      const pending = [...this.approvals.values()].filter(a => a.bgTaskId === isolated.bgTaskId);
      if (pending.some(a => a.request.rpcId === req.rpcId)) return;
      if (pending.length >= 64) { void client.respondPermission(req.rpcId, { outcome: "cancelled" }).catch(() => {}); return; }
    }
    let token: string;
    do { token = randomBytes(4).toString("hex"); } while (this.approvals.has(token));
    const approval: PendingApproval = {
      token, request: req, sessionId: req.sessionId, chatId: chatKey, bgTaskId: isolated?.bgTaskId,
      onceOnly, sessionGrantKey,
      ...(r ? { modeRevision: r.modeRevision, sessionEpoch: r.sessionEpoch, turnId: r.tracker.activeTurn?.turnId, inputRevision: r.inputRevision } : {}),
      text: formatApprovalText(req.toolCall),
    };
    this.approvals.set(token, approval);
    if (r) { r.tracker.activeTurn!.pendingApprovals.add(token); this.host.watchSetBusy(req.sessionId, true); }
    this.host.emit({ kind: "approval", chatKey, approval });
  }

  async approve(chatKey: string, token: string, index: number): Promise<boolean> {
    const approval = this.approvals.get(token);
    const option = approval?.request.options[index];
    if (!approval || approval.chatId !== chatKey || !Number.isInteger(index) || !option) return false;
    if (approval.onceOnly && option.kind === "allow_always") return false;
    // Reject ambiguous optionIds shared across multiple options (e.g. colliding allow_once + allow_always).
    if (approval.request.options.filter(o => o.optionId === option.optionId).length !== 1) return false;
    const client = this.host.client();
    const isolated = approval.bgTaskId ? this.host.isolatedRun(client, approval.sessionId) : undefined;
    if (approval.bgTaskId && (!isolated?.active || isolated.bgTaskId !== approval.bgTaskId)) return false;
    const r = !approval.bgTaskId ? this.host.runtime(chatKey) : undefined;
    if (r && ((approval.modeRevision !== undefined && approval.modeRevision !== r.modeRevision)
      || (approval.sessionEpoch !== undefined && approval.sessionEpoch !== r.sessionEpoch))) return false;
    if (!approval.bgTaskId) this.host.resetIdle(chatKey);
    this.approvals.delete(token); // Delete before first await: duplicate callbacks cannot reenter.
    if (r) r.tracker.activeTurn?.pendingApprovals.delete(token);
    approval.status = { code: "selected", value: redact(option.name).slice(0, 100) };
    const rejected = option.kind === "reject_once" || option.kind === "reject_always";
    if (r) {
      // Waiting approvals already block recovery. Only an allowed launcher is
      // evidence of background work; denied/cancelled tools may never emit exit.
      if (!rejected) {
        r.tracker.approvedTool(approval.request.toolCall);
        this.host.observeBackground(approval.sessionId, approval.request.toolCall, r.tracker.activeTurn?.turnId);
      }
      this.host.watchActivity(approval.sessionId, this.host.busy(r));
    }
    let triggerCircuitBreak = false;
    let triggerBgCircuitBreak = false;
    if (this.host.backendCapabilities().acpPermissionPolicy) {
      if (r) {
        if (!rejected) r.consecutivePermissionDenies = 0;
        else if (++r.consecutivePermissionDenies >= CONSECUTIVE_DENY_LIMIT) {
          r.consecutivePermissionDenies = 0;
          triggerCircuitBreak = true;
          const turn = r.tracker.activeTurn;
          if (turn && turn.turnId === approval.turnId && r.inputRevision === approval.inputRevision) turn.cancelSource ??= "permission";
        }
      } else if (isolated && approval.bgTaskId) {
        if (!rejected) isolated.consecutivePermissionDenies = 0;
        else if (++isolated.consecutivePermissionDenies >= CONSECUTIVE_DENY_LIMIT) {
          isolated.consecutivePermissionDenies = 0;
          triggerBgCircuitBreak = true;
        }
      }
    }
    // Pi's extension blocks on the third explicit denial, without issuing a manager cancel RPC.
    if (r && this.host.backendCapabilities().kind === "pi") {
      if (!rejected) r.consecutivePermissionDenies = 0;
      else if (++r.consecutivePermissionDenies >= CONSECUTIVE_DENY_LIMIT && r.tracker.activeTurn)
        r.tracker.activeTurn.cancelSource ??= "permission";
    }
    this.host.emit({ kind: "approval-end", chatKey, approval });
    await (isolated?.client ?? client).respondPermission(approval.request.rpcId, { outcome: "selected", optionId: option.optionId });
    if (triggerCircuitBreak && r) {
      const turn: ActiveTurn | undefined = r.tracker.activeTurn;
      if (turn && !turn.canceling && turn.sessionId === approval.sessionId
        && turn.turnId === approval.turnId && r.inputRevision === approval.inputRevision
        && r.sessionEpoch === approval.sessionEpoch && r.modeRevision === approval.modeRevision) {
        this.host.invalidateRecovery(chatKey, turn.sessionId);
        this.host.pauseQueue(chatKey, r);
        void this.host.cancelRuntime(chatKey, r).catch(() => {});
        this.host.emit({ kind: "notice", chatKey, code: "permissionCircuitBreak", values: { count: CONSECUTIVE_DENY_LIMIT } });
      }
    }
    if (triggerBgCircuitBreak && isolated?.active && approval.bgTaskId) {
      this.host.cancelBackgroundTask(chatKey, approval.bgTaskId);
      this.host.emit({ kind: "notice", chatKey, code: "bgPermissionCircuitBreak", values: { id: approval.bgTaskId, count: CONSECUTIVE_DENY_LIMIT } });
    }
    return true;
  }

  async approveSession(chatKey: string, token: string): Promise<boolean> {
    const approval = this.approvals.get(token);
    if (!approval || approval.chatId !== chatKey || approval.bgTaskId || !approval.sessionGrantKey) return false;
    const r = this.host.runtime(chatKey);
    if (approval.modeRevision !== r.modeRevision || approval.sessionEpoch !== r.sessionEpoch) return false;
    const option = this.singleAllowOnceOption(approval.request);
    if (!option) return false;
    this.host.resetIdle(chatKey);
    this.approvals.delete(token); // Delete before first await: duplicate callbacks cannot reenter.
    r.tracker.activeTurn?.pendingApprovals.delete(token);
    if (r.state.activeSessionId === approval.sessionId) {
      r.sessionAllowedPermissions.add(approval.sessionGrantKey);
    }
    r.consecutivePermissionDenies = 0;
    approval.status = { code: "selected", value: redact(option.name + " (session)").slice(0, 100) };
    r.tracker.approvedTool(approval.request.toolCall);
    this.host.observeBackground(approval.sessionId, approval.request.toolCall, r.tracker.activeTurn?.turnId);
    this.host.watchActivity(approval.sessionId, this.host.busy(r));
    this.host.emit({ kind: "approval-end", chatKey, approval });
    await this.host.client().respondPermission(approval.request.rpcId, { outcome: "selected", optionId: option.optionId });
    return true;
  }

  invalidateApprovals(chatKey: string, status: CardStatus, respond = true, bgTaskId?: string): void {
    for (const [token, approval] of this.approvals) {
      if (approval.chatId !== chatKey || approval.bgTaskId !== bgTaskId) continue;
      this.approvals.delete(token);
      if (!bgTaskId) this.host.runtime(chatKey).tracker.activeTurn?.pendingApprovals.delete(token);
      approval.status = status;
      if (respond) void this.host.client().respondPermission(approval.request.rpcId, { outcome: "cancelled" }).catch(() => {});
      this.host.emit({ kind: "approval-end", chatKey, approval });
    }
  }
}

function formatApprovalText(toolCall: PermissionRequest["toolCall"]): string {
  // Only show selected, useful fields. Unknown/nested values may contain credentials.
  const input = toolCall.rawInput;
  const isPiCapture = toolCall.title === "mcp__wanda_brain__knowledge_capture";
  const allowedSummaryKeys = isPiCapture
    ? ["command", "commandline", "cmd", "path", "file_path", "filepath", "cwd", "url", "mode", "title", "contentlength"]
    : ["command", "commandline", "cmd", "path", "file_path", "filepath", "cwd", "url"];
  if (toolCall.title === "Claude: WebSearch") allowedSummaryKeys.push("query");
  let summary = input && typeof input === "object" ? Object.entries(input)
    .filter(([key, value]) => allowedSummaryKeys.includes(key.toLowerCase()) && typeof value === "string")
    .map(([key, value]) => key + ": " + (key.toLowerCase() === "title" && containsHighRiskSecret(String(value)) ? "[REDACTED]" : redact(String(value)))).join("\n") : "";
  if (!summary && isRecord(input) && input.ServerName === BRAIN_MCP_SERVER_NAME && input.ToolName === "knowledge_capture" && isRecord(input.Arguments)) {
    const capArgs = input.Arguments;
    const lines: string[] = [];
    lines.push("mode: " + (capArgs.mode === "append" ? "append" : "note"));
    if (typeof capArgs.title === "string" && capArgs.title.trim()) {
      const cleanTitle = capArgs.title.replace(/[\r\n]+/g, " ").trim();
      lines.push("title: " + (containsHighRiskSecret(cleanTitle) ? "[REDACTED]" : redact(cleanTitle).slice(0, 80)));
    }
    if (typeof capArgs.content === "string") {
      lines.push(`contentLength: ${Buffer.byteLength(capArgs.content)} bytes`);
    }
    if (Array.isArray(capArgs.tags) && capArgs.tags.length) {
      lines.push(`tags: ${capArgs.tags.length}`);
    }
    summary = lines.join("\n");
  }
  return (redact(toolCall.title ?? toolCall.kind ?? "") + "\n" + summary).slice(0, 500);
}
