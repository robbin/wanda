import { randomBytes } from "node:crypto";
import {
  type AgentBackend,
  type ElicitationRequest, type ElicitationResult, type PermissionRequest,
} from "../../backend/types.js";
import { isDeepStrictEqual } from "node:util";
import { scheduleTarget } from "../../backend/approval-safety.js";
import { isPlainObject } from "../../core/values.js";
import { cronDestination } from "./runtime.js";
import { approvalDisplay, approvalLabel, cronApprovalDisplay, isTrashApproval } from "./approval-display.js";
import { allowInIsolated, brainToolEnabled, confirmInDefault, isCronTool } from "../../policy/brain-tools.js";
import { capabilityDenial } from "../../policy/capability-policy.js";
import { acpCapabilityTool, classifyAcpPermissionToolCall, isApprovalMode, acpScheduleWrite } from "../../policy/permission-policy.js";
import type { CardStatus } from "../../i18n.js";
import { redact, redactSecrets } from "../../logger.js";
import { parseQuestionForm, questionTextTarget, type PendingQuestion, type QuestionForm } from "./questions.js";
import type { SessionEnvironment, SessionRuntimes } from "./runtime.js";
import type { PendingApproval } from "./types.js";
import type { Watch } from "./watch.js";
import type { IsolatedRun } from "./isolated-runner.js";
export type { PendingApproval } from "./types.js";

/** Preserve wire indices; even a hidden option can make an id ambiguous. */
export function singleCardOptions(req: PermissionRequest) {
  return cardOptions(req.options);
}
export function cardOptions(options: readonly PermissionRequest["options"][number][]) {
  const counts = new Map<string, number>();
  for (const o of options) counts.set(o.optionId, (counts.get(o.optionId) ?? 0) + 1);
  const choices = options.flatMap((option, index) =>
    (option.kind === "allow_once" || option.kind === "reject_once") && option.optionId.trim() && counts.get(option.optionId) === 1
      ? [{ option, index }] : []);
  return choices.some(({ option }) => option.kind === "allow_once") ? choices : [];
}

// Card payloads are JSON data. Copy only when a field changes; the original
// request and choice values stay private for policy checks and RPC responses.
function cardData<T>(value: T, depth = 0): T {
  if (typeof value === "string") return redactSecrets(value) as T;
  if (!value || typeof value !== "object") return value;
  if (depth >= 64) return null as T;
  let changed = false;
  const entries = Object.entries(value).map(([key, item]) => {
    const identity = !depth && (key === "rpcId" || key === "sessionId");
    const safe = identity ? item : cardData(item, depth + 1);
    if (safe !== item) changed = true;
    return [key, safe] as const;
  });
  if (!changed) return value;
  return (Array.isArray(value) ? entries.map(([, item]) => item) : Object.fromEntries(entries)) as T;
}

interface InteractionHost {
  runtimes: Pick<SessionRuntimes, "get" | "findSession" | "busy" | "resetIdle">;
  isolatedRun(client: AgentBackend, sessionId: string): IsolatedRun | undefined;
  watch: Pick<Watch, "activity" | "setBusy">;
}

export class InteractionCoordinator {
  // Never put a client (and its credentials) onto a Telegram event/card.
  private approvalOwners = new WeakMap<PendingApproval, { client: AgentBackend; request: PermissionRequest }>();
  private questionForms = new WeakMap<PendingQuestion, QuestionForm>();
  readonly approvals = new Map<string, PendingApproval>();
  readonly questions = new Map<string, PendingQuestion>();

  constructor(private readonly env: Pick<SessionEnvironment, "client" | "config" | "emit">, private readonly host: InteractionHost) {}

  hasForegroundPending(chatKey: string): boolean {
    return [...this.approvals.values()].some(a => a.chatId === chatKey && !a.bgTaskId) ||
      [...this.questions.values()].some(q => q.chatId === chatKey);
  }

  /** A native cancellation retires just this card, without replying to the withdrawn request. */
  withdraw(id: string, rpcId: PermissionRequest["rpcId"], client: AgentBackend): void {
    for (const [token, approval] of this.approvals) if (this.approvalOwners.get(approval)?.client === client && approval.sessionId === id && approval.request.rpcId === rpcId) {
      this.approvals.delete(token); approval.status = { code: "cancelled" };
      if (!approval.bgTaskId) this.host.runtimes.get(approval.chatId)?.tracker.activeTurn?.pendingApprovals.delete(token);
      this.env.emit({ kind: "approval-end", chatKey: approval.chatId, approval });
    }
    if (client !== this.env.client()) return;
    for (const [token, question] of this.questions) if (question.sessionId === id && question.request.rpcId === rpcId) {
      this.questions.delete(token); question.status = { code: "cancelled" };
      this.host.runtimes.get(question.chatId)?.tracker.activeTurn?.pendingQuestions.delete(token);
      this.env.emit({ kind: "question-end", chatKey: question.chatId, question });
    }
    const match = this.host.runtimes.findSession(id);
    if (match) this.host.watch.activity(id, this.host.runtimes.busy(match[1]));
  }

  handleQuestion(req: ElicitationRequest): void {
    const match = this.host.runtimes.findSession(req.sessionId);
    const form = req.mode === "form" ? parseQuestionForm(req.requestedSchema) : undefined;
    if (!match || !match[1].tracker.activeTurn || match[1].tracker.activeTurn.canceling || !form) {
      void this.env.client().respondElicitation(req.rpcId, { action: "decline" }).catch(() => {}); return;
    }
    if ([...this.questions.values()].some(q => q.request.rpcId === req.rpcId)) return;
    const [chatKey, r] = match;
    let token: string;
    do { token = randomBytes(4).toString("hex"); } while (this.questions.has(token));
    const question: PendingQuestion = { token, chatId: chatKey, sessionId: req.sessionId, request: cardData(req), form: cardData(form),
      text: redact(req.message).slice(0, 2400), selected: new Set(), seenCallbacks: new Set() };
    this.questionForms.set(question, form);
    this.questions.set(token, question); r.tracker.activeTurn!.pendingQuestions.add(token);
    this.host.watch.setBusy(req.sessionId, true);
    this.env.emit({ kind: "question", chatKey, question });
  }

  async answerQuestion(chatKey: string, token: string, action: string, callbackId?: string): Promise<"submitted" | "updated" | "expired" | "invalid"> {
    const q = this.questions.get(token);
    if (!q || q.chatId !== chatKey) return "expired";
    this.host.runtimes.resetIdle(chatKey);
    if (callbackId && q.seenCallbacks.has(callbackId)) return "updated";
    if (action === "cancel") {
      await this.completeQuestion(q, { action: "cancel" }, { code: "questionCancelled" }); return "submitted";
    }
    const form = this.questionForms.get(q)!;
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
        this.env.emit({ kind: "question-update", chatKey, question: q }); return "updated";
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
    this.host.runtimes.resetIdle(chatKey);
    const target = questionTextTarget(this.questionForms.get(q)!)!;
    const length = [...text].length;
    if (length < target.minLength || length > target.maxLength) {
      this.env.emit({ kind: "notice", chatKey, code: "answerLength" }); return true;
    }
    await this.completeQuestion(q, { action: "accept", content: { [target.field]: text } }, { code: "textSubmitted" });
    return true;
  }

  private async completeQuestion(q: PendingQuestion, result: ElicitationResult, status: CardStatus): Promise<void> {
    this.questions.delete(q.token); // Consume before any await: single choice/submit/cancel are idempotent.
    const r = this.host.runtimes.get(q.chatId);
    if (!r) return;
    r.tracker.activeTurn?.pendingQuestions.delete(q.token);
    q.status = status;
    this.host.watch.activity(q.sessionId, this.host.runtimes.busy(r));
    this.env.emit({ kind: "question-end", chatKey: q.chatId, question: q });
    await this.env.client().respondElicitation(q.request.rpcId, result);
  }

  invalidateQuestions(chatKey: string, status: CardStatus, respond = true): void {
    for (const [token, q] of this.questions) {
      if (q.chatId !== chatKey) continue;
      this.questions.delete(token); this.host.runtimes.get(chatKey)?.tracker.activeTurn?.pendingQuestions.delete(token);
      q.status = status;
      if (respond) void this.env.client().respondElicitation(q.request.rpcId, { action: "cancel" }).catch(() => {});
      this.env.emit({ kind: "question-end", chatKey, question: q });
    }
  }

  private singleAllowOnceOption(req: PermissionRequest): PermissionRequest["options"][number] | undefined {
    // Only ever select a single unambiguous allow_once option whose optionId is unique across all options.
    const allowOnce = req.options.filter(o => o.kind === "allow_once");
    if (allowOnce.length !== 1) return undefined;
    const candidate = allowOnce[0]!;
    return candidate.optionId.trim() && req.options.filter(o => o.optionId === candidate.optionId).length === 1 ? candidate : undefined;
  }

  handlePermission(req: PermissionRequest, client = this.env.client()): void {
    const isolated = this.host.isolatedRun(client, req.sessionId);
    const match = (client === this.env.client()) && !isolated ? this.host.runtimes.findSession(req.sessionId) : undefined;
    const reply = (option?: PermissionRequest["options"][number]) => {
      void client.respondPermission(req.rpcId, option ? { outcome: "selected", optionId: option.optionId } :
        { outcome: "cancelled" }).catch(() => {});
    };
    const r = match?.[1], turn = r?.tracker.activeTurn;
    if (isolated ? !isolated.active || !isolated.modeVerified : !turn || turn.canceling) return reply();
    // Reject malformed or disallowed ACP requests before either foreground
    // auto mode or unattended approval. Cancellation is not a user denial.
    const policy = this.env.config.capabilityPolicy;
    if (policy && (client.trackAcpPermission || client.capabilities.kind === "agy")) {
      const tool = acpCapabilityTool(req.toolCall);
      if (!tool || req.options.some(o => !o.optionId.trim()) ||
          new Set(req.options.map(o => o.optionId)).size !== req.options.length || capabilityDenial(policy, tool)) return reply();
    }
    const option = this.singleAllowOnceOption(req);
    let classification: ReturnType<typeof classifyAcpPermissionToolCall> | undefined;
    const classify = () => classification ??= classifyAcpPermissionToolCall(req.toolCall);
    const allowed = (plan: boolean) => {
      const rule = classify();
      return !rule.sensitive && (plan ? rule.allowInPlan : rule.allowInDefault) &&
        (!rule.brainTool || brainToolEnabled(rule.brainTool, this.env.config));
    };
    const acp = client.trackAcpPermission || client.capabilities.kind === "agy";
    const { name, rawInput, args } = req.toolCall;
    const trash = isTrashApproval(req.toolCall);
    const deletion = trash ? approvalDisplay(req) : undefined;
    if (trash && (!deletion || acp && name !== "call_mcp_tool")) return reply();
    const tool = acp ? classify().brainTool : typeof name === "string" && /^mcp__wanda[-_]brain__(\w+)$/.exec(name)?.[1];
    if (acp && [rawInput, args].some(v => isPlainObject(v) && isCronTool(v.ToolName) && v.ServerName === "wanda-brain")) {
      if (!isCronTool(tool) || !isPlainObject(rawInput) ||
          isPlainObject(args) && args.Arguments !== undefined && !isDeepStrictEqual(args.Arguments, rawInput.Arguments)) return reply();
    }
    if (isCronTool(tool) && (!brainToolEnabled(tool, this.env.config) || !option ||
        isolated && !isolated.bgTaskId && !allowInIsolated(tool))) return reply();
    if (isolated && !isolated.bgTaskId) {
      if (acp && !classify().brainTool && acpScheduleWrite(req.toolCall, path => scheduleTarget(path, isolated.cwd))) return reply();
      if (isolated.autoApprovePermissions) return reply(option ?? req.options.find(o => o.kind === "allow_always" && o.optionId.trim() &&
        req.options.filter(other => other.optionId === o.optionId).length === 1));
      return reply(isolated.readOnly && allowed(true) ? option : undefined);
    }
    const chatKey = isolated?.chatKey ?? match![0];
    const mode = isolated?.approvalMode ?? r?.session?.options.find(o => o.id === "mode")?.currentValue ?? r?.state.preferredMode ?? "default";
    if (!isApprovalMode(mode)) return reply();
    if (confirmInDefault(tool) && mode === "plan") return reply();
    if (client.trackAcpPermission && option && (mode === "auto" || allowed(mode === "plan"))) {
      client.trackAcpPermission(req, true);
      r?.tracker.approvedTool(req.toolCall);
      reply(option);
      if (r) this.host.watch.activity(req.sessionId, this.host.runtimes.busy(r));
      return;
    }
    const choices = singleCardOptions(req);
    if (mode === "plan" || !choices.length) return reply();
    if (isolated?.bgTaskId) {
      const pending = [...this.approvals.values()].filter(a => a.bgTaskId === isolated.bgTaskId);
      if (pending.some(a => a.request.rpcId === req.rpcId)) return;
      if (pending.length >= 64) { void client.respondPermission(req.rpcId, { outcome: "cancelled" }).catch(() => {}); return; }
    }
    const risk = (acp ? classify().risk : req.risk) ?? { category: "tool_approval" };
    const config = this.env.config;
    const display = confirmInDefault(tool) ? cronApprovalDisplay(tool, acp && isPlainObject(rawInput) ? rawInput.Arguments : rawInput,
      { ...config, agentBackend: client.capabilities.kind, allowedRoots: config.allowedCwdRoots, cronDestination: cronDestination(config, chatKey) })
      : deletion ?? approvalDisplay(req, client.capabilities.kind === "pi" ? undefined : risk.line);
    if (!display) return reply();
    client.trackAcpPermission?.(req, false);
    let token: string;
    do { token = randomBytes(4).toString("hex"); } while (this.approvals.has(token));
    // Keep raw targets, hidden fields and wire identifiers private. Preserve indices
    // and only expose choices already proven unique across the original request.
    const options = req.options.map(() => ({ optionId: "", name: "", kind: "" }));
    for (const { option, index } of choices) options[index] = {
      optionId: String(index), name: approvalLabel(option.name, 100), kind: option.kind!,
    };
    const request = { sessionId: req.sessionId, rpcId: req.rpcId, options, risk,
      toolCall: { title: display.text.split("\n", 1)[0], rawInput: {} } };
    const approval: PendingApproval = {
      token, request, risk, ...display, sessionId: req.sessionId, chatId: chatKey, bgTaskId: isolated?.bgTaskId,
      ...(r ? { sessionEpoch: r.sessionEpoch, modeRevision: r.modeRevision, turnId: r.tracker.activeTurn?.turnId } : {}),
    };
    this.approvalOwners.set(approval, { client, request: req });
    this.approvals.set(token, approval);
    if (r) { r.tracker.activeTurn!.pendingApprovals.add(token); this.host.watch.setBusy(req.sessionId, true); }
    this.env.emit({ kind: "approval", chatKey, approval });
  }

  async approve(chatKey: string, token: string, index: number): Promise<boolean> {
    const approval = this.approvals.get(token);
    if (!approval || approval.chatId !== chatKey || !Number.isInteger(index)) return false;
    const owner = this.approvalOwners.get(approval);
    const request = owner?.request ?? approval.request;
    const option = request.options[index];
    if (!option || !singleCardOptions(request).some(o => o.index === index)) return false;
    const r = !approval.bgTaskId ? this.host.runtimes.get(chatKey) : undefined;
    if (!approval.bgTaskId && !r) return false;
    if (r && (approval.sessionEpoch !== r.sessionEpoch || approval.modeRevision !== r.modeRevision ||
        approval.turnId !== r.tracker.activeTurn?.turnId)) return false;
    // A valid foreground click is activity even if its client has retired.
    if (r) this.host.runtimes.resetIdle(chatKey);
    const client = owner?.client;
    if (!client || (!approval.bgTaskId && client !== this.env.client())) return false;
    const isolated = approval.bgTaskId ? this.host.isolatedRun(client, approval.sessionId) : undefined;
    if (approval.bgTaskId && (!isolated?.active || isolated.bgTaskId !== approval.bgTaskId)) return false;
    this.approvals.delete(token); // Delete before first await: duplicate callbacks cannot reenter.
    if (r) r.tracker.activeTurn?.pendingApprovals.delete(token);
    approval.status = { code: "selected", value: approvalLabel(option.name, 100) };
    if (r && option.kind === "allow_once") r.tracker.approvedTool(request.toolCall);
    if (r?.tracker.activeTurn && option.kind === "reject_once") r.tracker.activeTurn.hadPermissionDenial = true;
    this.env.emit({ kind: "approval-end", chatKey, approval });
    const sent = client.respondPermission(request.rpcId, { outcome: "selected", optionId: option.optionId });
    if (r) this.host.watch.activity(approval.sessionId, this.host.runtimes.busy(r));
    await sent;
    return true;
  }

  invalidateApprovals(chatKey: string, status: CardStatus, respond = true, bgTaskId?: string): void {
    for (const [token, approval] of this.approvals) {
      if (approval.chatId !== chatKey || approval.bgTaskId !== bgTaskId) continue;
      this.approvals.delete(token);
      if (!bgTaskId) this.host.runtimes.get(chatKey)?.tracker.activeTurn?.pendingApprovals.delete(token);
      approval.status = status;
      if (respond) void this.approvalOwners.get(approval)?.client.respondPermission(approval.request.rpcId, { outcome: "cancelled" }).catch(() => {});
      this.env.emit({ kind: "approval-end", chatKey, approval });
    }
  }
}
