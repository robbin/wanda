import { z } from "zod";
import type { ApprovalRiskReason } from "../policy/permission-policy.js";
import type { BrainWriteReceiptDraft } from "./brain-receipt.js";
import { BACKEND_CAPABILITY_MATRIX, type BackendSecurityCapabilities, type CapabilityPolicy, type NormalizedCapabilityPolicy } from "../policy/capability-policy.js";
import type { CronTools } from "../policy/brain-tools.js";
import type { AgentBackendKind } from "./kind.js";
import type { NoticeCode } from "../notice-code.js";
export { AGENT_BACKENDS, DEFAULT_BACKEND, isAgentBackendKind, type AgentBackendKind } from "./kind.js";

export interface CronDestination { chatId: number; threadId?: number }
export interface CronToolOptions {
  cronTools?: CronTools;
  agentBackend?: AgentBackendKind;
  allowedIds?: Set<number>;
  cronEnabled?: boolean;
  cronDestination?: CronDestination;
}
export interface BrainMcpOptions extends CronToolOptions {
  defaultCwd: string;
  stateFile: string;
  allowedCwdRoots: string[];
  mcpEnabled?: boolean;
  historyArchiveEnabled?: boolean;
  knowledgeRoot?: string;
  knowledgeInbox?: string;
  rgBinary?: string;
  knowledgeSkills?: string[];
  wandaHome?: string;
  sharedContextEnabled?: boolean;
  rosterEnabled?: boolean;
}

export type RpcId = number | string;
export type JsonRpcMessage = {
  jsonrpc: "2.0"; id?: RpcId; method?: string; params?: unknown;
  result?: unknown; error?: { code: number; message: string; data?: unknown };
};
export const rpcSchema = z.object({
  jsonrpc: z.literal("2.0"), id: z.union([z.number(), z.string()]).optional(),
  method: z.string().optional(), params: z.unknown().optional(), result: z.unknown().optional(),
  error: z.object({ code: z.number(), message: z.string(), data: z.unknown().optional() }).optional(),
}).refine(v => v.method !== undefined || (v.id !== undefined && ("result" in v || v.error !== undefined)));
export const configOptionSchema = z.object({
  id: z.string(), name: z.string(), category: z.string().nullish(), type: z.string(),
  currentValue: z.string(), options: z.array(z.object({
    value: z.string(), name: z.string(), description: z.string().nullish(),
  })),
});
export type AcpConfigOption = z.infer<typeof configOptionSchema>;
export const sessionSchema = z.object({
  sessionId: z.string(), configOptions: z.array(configOptionSchema),
});
export const sessionInfoSchema = z.object({
  sessionId: z.string(), cwd: z.string().nullish(), title: z.string().nullish(), updatedAt: z.string().nullish(),
});
export type SessionInfo = z.infer<typeof sessionInfoSchema>;
export type PromptContentBlock = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
export interface ContextUsage { used: number; size: number; estimated?: boolean }
export type BackendNotice = (sessionId: string, code: NoticeCode, values?: Record<string, number>) => void;
export interface PromptResult { stopReason: string; interrupted?: boolean; usage?: unknown }
export const elicitationSchema = z.object({
  sessionId: z.string(), mode: z.string(), message: z.string(), requestedSchema: z.unknown(),
});
export type ElicitationRequest = z.infer<typeof elicitationSchema> & { rpcId: RpcId };
export type ElicitationResult =
  | { action: "accept"; content: Record<string, string | string[]> }
  | { action: "decline" | "cancel" };
export const updateSchema = z.object({
  sessionUpdate: z.string(), content: z.unknown().optional(),
  toolCallId: z.string().nullish(), title: z.string().nullish(), status: z.string().nullish(),
  configOptions: z.array(configOptionSchema).nullish(),
}).passthrough().transform(update => {
  // Only local backend adapters can attest to a write receipt or confirmed compaction.
  delete update.brainWriteReceipt;
  delete update.compacted;
  return update;
});
export type SessionUpdate = z.infer<typeof updateSchema> & {
  brainWriteReceipt?: BrainWriteReceiptDraft;
  contextReset?: boolean; // Invalidate usage and warning tiers, even when usage is simply unknown.
  compacted?: boolean; // Confirmed compaction, independent of when usage was invalidated.
};
export const permissionSchema = z.object({
  sessionId: z.string(),
  toolCall: z.object({ title: z.string().nullish(), kind: z.string().nullish(), rawInput: z.unknown() }).passthrough(),
  options: z.array(z.object({ optionId: z.string(), name: z.string(), kind: z.string().nullish() })).max(1000),
});
export type PermissionRequest = z.infer<typeof permissionSchema> & {
  rpcId: RpcId; summary?: string; risk?: ApprovalRiskReason;
  /** Original line count before a native adapter redacted the command. */
  commandLineCount?: number;
};
export type PermissionOutcome = { outcome: "cancelled" } | { outcome: "selected"; optionId: string };

/** Observation only: never normalize protocol frames used for permission checks. */
export function unwrapMcpTool(update: Readonly<Record<string, unknown>>): {
  server: string; tool: string; qualifiedName: string; arguments: unknown;
} | undefined {
  if (update.name !== "call_mcp_tool") return;
  const input = update.rawInput ?? update.args;
  if (!input || typeof input !== "object" || Array.isArray(input)) return;
  const { ServerName, ToolName, Arguments } = input as Record<string, unknown>;
  if (typeof ServerName !== "string" || !ServerName.trim() ||
      typeof ToolName !== "string" || !ToolName.trim()) return;
  return { server: ServerName, tool: ToolName, qualifiedName: `${ServerName}.${ToolName}`, arguments: Arguments ?? {} };
}

export interface BackendCapabilities {
  security: Readonly<BackendSecurityCapabilities>;
  kind: AgentBackendKind;
  steer: boolean;
  indexLocalSkills?: boolean;
  usageQuery: "quota" | "session_stats" | "rate_limits" | "none";
  // Recovery boundary, not process topology: even --process-per-session shares one ACP transport.
  cancelResetScope: "transport" | "session";
  listSessionsScope: "cwd" | "all";
  /** Guarded backends default to read-only for unattended jobs. */
  approval: "explicit" | "guarded";
}
export const AGY_CAPABILITIES = Object.freeze({
  kind: "agy", security: BACKEND_CAPABILITY_MATRIX.agy, steer: true, usageQuery: "quota",
  cancelResetScope: "transport", listSessionsScope: "cwd",
  approval: "explicit",
} satisfies BackendCapabilities);
export const PI_CAPABILITIES = Object.freeze({
  kind: "pi", security: BACKEND_CAPABILITY_MATRIX.pi, steer: true, usageQuery: "session_stats",
  cancelResetScope: "session", listSessionsScope: "all",
  approval: "explicit",
} satisfies BackendCapabilities);

export const CODEX_CAPABILITIES = Object.freeze({
  kind: "codex", security: BACKEND_CAPABILITY_MATRIX.codex, steer: true, usageQuery: "rate_limits",
  cancelResetScope: "transport", listSessionsScope: "all",
  approval: "guarded",
} satisfies BackendCapabilities);

export const CLAUDE_CAPABILITIES = Object.freeze({
  kind: "claude", security: BACKEND_CAPABILITY_MATRIX.claude, steer: false, indexLocalSkills: true, usageQuery: "session_stats",
  cancelResetScope: "session", listSessionsScope: "cwd",
  approval: "guarded",
} satisfies BackendCapabilities);

const capabilitiesByKind = {
  claude: CLAUDE_CAPABILITIES,
  codex: CODEX_CAPABILITIES,
  agy: AGY_CAPABILITIES,
  pi: PI_CAPABILITIES,
} satisfies { [K in AgentBackendKind]: BackendCapabilities & { kind: K } };

export function capabilitiesFor(backend: AgentBackendKind | BackendCapabilities): Readonly<BackendCapabilities> {
  return typeof backend === "string" ? capabilitiesByKind[backend] : backend;
}

export function indexesLocalSkills(backend: AgentBackendKind | BackendCapabilities): boolean {
  const caps = capabilitiesFor(backend);
  try {
    const value = caps.indexLocalSkills;
    if (typeof value === "boolean") return value;
  } catch { /* Older injected clients may expose an unreadable optional capability. */ }
  return caps.kind === "claude";
}

// Injected capabilities may be inherited or accessor-backed. Only an explicit
// opt-in allows the legacy unattended full mode without separate approval.
export function isGuardedApproval(backend: AgentBackendKind | BackendCapabilities): boolean {
  try { return capabilitiesFor(backend).approval !== "explicit"; }
  catch { return true; }
}
export type BackendErrorKind = "overloaded" | "rate_limited" | "payment_required" | "unknown";
function errorText(message: string, data?: unknown): string {
  if (data === undefined) return message;
  try { return message + "\n" + JSON.stringify(data); } catch { return message; }
}
export function authenticationRequired(text: string): boolean {
  return /\b(?:401|unauthenticated|unauthorized|authentication[ _-](?:required|error|failed)|invalid[ _-]api[ _-]key|not logged in|expired[ _-]token|token[ _-]expired)\b/i.test(text);
}
export class BackendRpcError extends Error {
  interrupted = false;
  static from(code: number, message: string, data?: unknown): BackendRpcError {
    const text = errorText(message, data), kind = backendErrorKind(String(code));
    // Do not retain the remote message or data: either may contain user input or secrets.
    const auth = code === 401 || authenticationRequired(text);
    return new BackendRpcError(code, kind === "unknown" ? backendErrorKind(text) : kind, auth);
  }
  constructor(readonly code: number, readonly kind: BackendErrorKind = "unknown", readonly authenticationRequired = code === 401) {
    super("Backend RPC failed (" + code + ")"); this.name = "BackendRpcError";
  }
}
export function hasPaymentStatus(text: string): boolean {
  if (/\b(?:http(?:\/\d(?:\.\d)?)?\s+|status(?:[ _-]?code)?"?(?:\s*[:=])?\s*"?)402\b(?![.:]\d)/i.test(text)) return true;
  // Require status context after a leading 402 to exclude measurements like "402 ms elapsed".
  return /(?:^|"(?:message|detail)":")\s*402\b(?!:\d)\s*(?:$|\\?"|[{:-]|(?:status|error|payment|quota exceeded|rate limit)\b)/i.test(text);
}
export function backendErrorKind(message: string, data?: unknown): BackendErrorKind {
  const text = errorText(message, data);
  if (hasPaymentStatus(text)) return "payment_required";
  if (/\b503\b|\bUNAVAILABLE\b|no capacity available|overloaded|service unavailable/i.test(text)) return "overloaded";
  if (/\b429\b|\bRESOURCE_EXHAUSTED\b|rate.?limit|quota (?:exceeded|reached)|too many requests/i.test(text)) return "rate_limited";
  if (/\b(?:payment[\s_-]*required|insufficient[\s_-]*(?:credits?|balance|funds?))\b/i.test(text)) return "payment_required";
  return "unknown";
}
export interface AcpCallOptions {
  signal?: AbortSignal; timeoutMs?: number; resetOnTimeout?: boolean;
  onLateResult?: (result: unknown) => void; onSent?: () => void;
  /** Local safety circuit: notify before responding/interrupting, even if the transport fails. */
  onPermissionAbort?: () => void;
  /** ACP only: an explicit human rejection, before any further assistant output. */
  onPermissionDenied?: () => void;
  /** Superseding input invalidates autonomous follow-ups, not the in-flight reply. */
  superseded?: AbortSignal;
}
export type SteerResult =
  | { status: "delivered"; disposition: "queued" | "handled" | "started"; rpcId?: RpcId; promise?: Promise<PromptResult> }
  | { status: "not_delivered"; reason: string }
  | { status: "possibly_delivered"; reason: string };
export interface CompactResult { summary?: string; tokensBefore?: number; estimatedTokensAfter?: number; skippedReason?: "nothing_to_compact" | "already_compacted" }
export interface SessionUsageStats {
  sessionFile?: string; sessionId: string;
  subscriptionType?: string; rateLimits?: AccountRateLimits;
  userMessages?: number; assistantMessages?: number; toolCalls?: number; toolResults?: number; totalMessages?: number;
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
  cost: number;
  contextUsage?: { tokens: number | null; contextWindow: number; percent: number | null };
}
export interface RateLimitWindow { usedPercent: number; windowDurationMins?: number; resetsAt?: number }
export interface AccountRateLimits {
  primary?: RateLimitWindow; secondary?: RateLimitWindow;
  credits?: { unlimited: boolean; balance?: string; hasCredits: boolean };
}
export interface SessionOpenOptions extends AcpCallOptions {
  /** Unattended configuration will replay effort against the selected model, not the startup model. */
  deferEffort?: boolean;
  cronDestination?: CronDestination;
  cronTools?: "readonly" | "none";
  requireExisting?: boolean; ephemeral?: boolean; approvalMode?: string; interactive?: boolean; approvedFull?: boolean;
}
export type NativeModel = Readonly<{ provider: string; id: string }>;
export interface ModelSelection {
  provider: string;
  currentModel?: string;
  selectedModel?: string;
  sameProvider: boolean;
  /** Qualified menu value to native ID, restricted to the inherited provider. */
  models: ReadonlyMap<string, string>;
}
export interface ModelSelectionInput { inheritedModel?: string; inheritedProvider?: string; requestedModel?: string }
export type BackendProvider = "subscription" | "gemini_api";
export interface ProviderLease { client: AgentBackend; release(): Promise<void> }
export interface ProviderControl {
  readonly current: AgentBackend; readonly active: BackendProvider; readonly available: boolean;
  defaults?(provider: BackendProvider): { model?: string; effort?: string };
  recoveryTarget?(): BackendProvider | undefined;
  bind(saved: BackendProvider, attach: (backend: AgentBackend) => ProviderLease): void;
  switchTo(provider: BackendProvider, commit: () => Promise<void>[]): Promise<void>;
  dispose(): Promise<void>;
}
/** v2.4 provider controls relied on the host for API model and effort defaults. */
export function providerDefaultsFor(client: AgentBackend, fallback: { model: string; effort: string }): ProviderControl["defaults"] {
  const control = client.providerControl;
  if (control?.defaults) return control.defaults.bind(control);
  if (control && client.capabilities.kind === "agy") return provider => provider === "gemini_api" ? fallback : {};
}

export interface AgentBackend {
  readonly capabilityPolicy?: NormalizedCapabilityPolicy;
  configureCapabilityPolicy?(policy: CapabilityPolicy): void;
  /** Reports Wanda's own filesystem registration on the live session, not a matching wire name. */
  hasSandboxedFs?(sessionId: string): boolean;
  hasBackgroundWork?(sessionId: string, persistentOnly?: boolean): boolean;
  onNotice?(handler: BackendNotice): () => void;
  /** ACP delegates classification to the bridge; native adapters only emit human requests. */
  trackAcpPermission?(request: PermissionRequest, automatic: boolean): void;
  readonly providerControl?: ProviderControl;
  readonly capabilities: BackendCapabilities;
  readonly pid?: number; readonly connected?: boolean;
  ensureConnected(): Promise<void>;
  configureBrain?(options: BrainMcpOptions): void;
  newSession(cwd: string, options?: SessionOpenOptions): Promise<{ sessionId: string; configOptions: AcpConfigOption[] }>;
  resumeSession(sessionId: string, cwd: string, options?: Pick<SessionOpenOptions, "approvalMode" | "requireExisting" | "cronDestination">): Promise<{ sessionId: string; configOptions: AcpConfigOption[] }>;
  closeSession(sessionId: string, options?: AcpCallOptions): Promise<void>;
  listSessions(cwd?: string): Promise<SessionInfo[]>;
  /** Latest native state and menu; select labels need not uniquely identify a model. */
  getModelSnapshot?(sessionId: string): { current?: NativeModel; available: readonly NativeModel[] };
  resolveModelSelection?(sessionId: string, input: ModelSelectionInput): ModelSelection | undefined;
  setConfigOption(sessionId: string, configId: string, value: string, options?: AcpCallOptions): Promise<AcpConfigOption[]>;
  /** For generated reference context only, never the user's prompt or native commands. */
  sanitizeInjectedContext?(sessionId: string, text: string, options?: { format?: "text" | "json" }): string;
  prompt(sessionId: string, content: string | PromptContentBlock[], options?: AcpCallOptions): { rpcId: number; promise: Promise<PromptResult> };
  steer?(sessionId: string, content: string | PromptContentBlock[], options?: AcpCallOptions): Promise<SteerResult>;
  compact?(sessionId: string, instructions?: string, options?: AcpCallOptions): Promise<CompactResult>;
  getRateLimits?(options?: AcpCallOptions): Promise<AccountRateLimits>;
  getSessionStats?(sessionId: string, options?: AcpCallOptions): Promise<SessionUsageStats>;
  cancel(sessionId: string, user?: boolean): Promise<void>;
  respondPermission(rpcId: RpcId, outcome: PermissionOutcome): Promise<void>;
  onSessionUpdate(handler: (sessionId: string, update: SessionUpdate) => void): () => void;
  onPermissionRequest(handler: (req: PermissionRequest) => void): () => void;
  onElicitationRequest(handler: (req: ElicitationRequest) => void): () => void;
  respondElicitation(rpcId: RpcId, result: ElicitationResult): Promise<void>;
  onRequestCancelled?(handler: (sessionId: string, rpcId: RpcId) => void): () => void;
  onDisconnect(handler: (reason: string, sessionId?: string) => void): () => void;
  forceReset(reason: string): Promise<void>;
  dispose(): Promise<void>;
}
