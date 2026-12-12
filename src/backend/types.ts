import { z } from "zod";
import type { BrainMcpOptions } from "./brain-mcp.js";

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
export interface ContextUsage { used: number; size: number }
export interface PromptResult { stopReason: string; usage?: unknown }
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
}).passthrough();
export type SessionUpdate = z.infer<typeof updateSchema>;
export const permissionSchema = z.object({
  sessionId: z.string(),
  toolCall: z.object({ title: z.string().nullish(), kind: z.string().nullish(), rawInput: z.unknown() }).passthrough(),
  options: z.array(z.object({ optionId: z.string(), name: z.string(), kind: z.string().nullish() })).max(1000),
});
export type PermissionRequest = z.infer<typeof permissionSchema> & { rpcId: RpcId };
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

export const AGENT_BACKENDS = ["agy", "pi", "codex", "claude"] as const;
export type AgentBackendKind = typeof AGENT_BACKENDS[number];
export const DEFAULT_BACKEND = "agy" satisfies AgentBackendKind;
export function isAgentBackendKind(value: unknown): value is AgentBackendKind {
  return AGENT_BACKENDS.some(kind => kind === value);
}
export interface BackendCapabilities {
  kind: AgentBackendKind;
  steer: boolean; followUp: boolean; permissionApproval: boolean; elicitation: boolean;
  compact: boolean; imageInput: boolean; sessionResume: boolean; sessionList: boolean;
  usageQuery: "quota" | "session_stats" | "rate_limits" | "none"; providerFallback: boolean;
  // Recovery boundary, not process topology: even --process-per-session shares one ACP transport.
  cancelResetScope: "transport" | "session";
  listSessionsScope: "cwd" | "all";
  backgroundTaskTransport: boolean;
  acpPermissionPolicy: boolean;
  autoApproveIsolatedAutoMode: boolean;
  agyQuirks: boolean;
  requiresApprovedFull: boolean;
  scopedApprovalMode: boolean;
}
export const AGY_CAPABILITIES = Object.freeze({
  kind: "agy", steer: true, followUp: false, permissionApproval: true, elicitation: true,
  compact: true, imageInput: true, sessionResume: true, sessionList: true, usageQuery: "quota", providerFallback: true,
  cancelResetScope: "transport", listSessionsScope: "cwd", backgroundTaskTransport: true,
  acpPermissionPolicy: true, autoApproveIsolatedAutoMode: false, agyQuirks: true,
  requiresApprovedFull: false, scopedApprovalMode: false,
} satisfies BackendCapabilities);
export const PI_CAPABILITIES = Object.freeze({
  kind: "pi", steer: true, followUp: true, permissionApproval: true, elicitation: true,
  compact: true, imageInput: true, sessionResume: true, sessionList: true, usageQuery: "session_stats", providerFallback: false,
  cancelResetScope: "session", listSessionsScope: "all", backgroundTaskTransport: false,
  acpPermissionPolicy: false, autoApproveIsolatedAutoMode: true, agyQuirks: false,
  requiresApprovedFull: false, scopedApprovalMode: false,
} satisfies BackendCapabilities);

export const CODEX_CAPABILITIES = Object.freeze({
  kind: "codex", steer: true, followUp: false, permissionApproval: true, elicitation: true,
  compact: true, imageInput: true, sessionResume: true, sessionList: true, usageQuery: "rate_limits", providerFallback: false,
  cancelResetScope: "transport", listSessionsScope: "all", backgroundTaskTransport: false,
  acpPermissionPolicy: false, autoApproveIsolatedAutoMode: true, agyQuirks: false,
  requiresApprovedFull: true, scopedApprovalMode: true,
} satisfies BackendCapabilities);

export const CLAUDE_CAPABILITIES = Object.freeze({
  kind: "claude", steer: false, followUp: false, permissionApproval: true, elicitation: true,
  compact: true, imageInput: true, sessionResume: true, sessionList: true, usageQuery: "session_stats", providerFallback: false,
  cancelResetScope: "session", listSessionsScope: "cwd", backgroundTaskTransport: false,
  acpPermissionPolicy: false, autoApproveIsolatedAutoMode: true, agyQuirks: false,
  requiresApprovedFull: true, scopedApprovalMode: true,
} satisfies BackendCapabilities);

const capabilitiesByKind = {
  claude: CLAUDE_CAPABILITIES,
  codex: CODEX_CAPABILITIES,
  agy: AGY_CAPABILITIES,
  pi: PI_CAPABILITIES,
} satisfies { [K in AgentBackendKind]: BackendCapabilities & { kind: K } };

/** Honor explicit client capabilities, including overrides; untagged legacy clients are always agy. */
export function capabilitiesFor(backend?: AgentBackendKind | BackendCapabilities): Readonly<BackendCapabilities> {
  return typeof backend === "string" ? capabilitiesByKind[backend] : backend ?? AGY_CAPABILITIES;
}
export type BackendErrorKind = "overloaded" | "rate_limited" | "unknown";
function errorText(message: string, data?: unknown): string {
  if (data === undefined) return message;
  try { return message + "\n" + JSON.stringify(data); } catch { return message; }
}
export function authenticationRequired(text: string): boolean {
  return /\b(?:401|unauthenticated|unauthorized|authentication[ _-](?:required|error|failed)|invalid[ _-]api[ _-]key|not logged in|expired[ _-]token|token[ _-]expired)\b/i.test(text);
}
export class BackendRpcError extends Error {
  static from(code: number, message: string, data?: unknown): BackendRpcError {
    const text = errorText(message, data), kind = backendErrorKind(text);
    // Do not retain the remote message or data: either may contain user input or secrets.
    const auth = code === 401 || authenticationRequired(text);
    return new BackendRpcError(code, kind === "unknown" ? backendErrorKind(String(code)) : kind, auth);
  }
  constructor(readonly code: number, readonly kind: BackendErrorKind = "unknown", readonly authenticationRequired = code === 401) {
    // Preserve the ACP public error surface, including instanceof through its alias.
    super("ACP 请求失败（错误代码 " + code + "）"); this.name = "AcpRpcError";
  }
}
export function backendErrorKind(message: string, data?: unknown): BackendErrorKind {
  const text = errorText(message, data);
  if (/\b503\b|\bUNAVAILABLE\b|no capacity available|overloaded|service unavailable/i.test(text)) return "overloaded";
  if (/\b429\b|\bRESOURCE_EXHAUSTED\b|rate.?limit|quota (?:exceeded|reached)|too many requests/i.test(text)) return "rate_limited";
  return "unknown";
}
export interface AcpCallOptions {
  signal?: AbortSignal; timeoutMs?: number; resetOnTimeout?: boolean;
  onLateResult?: (result: unknown) => void; onSent?: () => void;
  /** Local safety circuit: notify before responding/interrupting, even if the transport fails. */
  onPermissionAbort?: () => void;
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
  requireExisting?: boolean; ephemeral?: boolean; approvalMode?: string; interactive?: boolean; approvedFull?: boolean;
}
export interface AgentBackend {
  readonly capabilities: BackendCapabilities;
  readonly pid?: number; readonly connected?: boolean;
  ensureConnected(): Promise<void>;
  configureBrain?(options: BrainMcpOptions): void;
  newSession(cwd: string, options?: SessionOpenOptions): Promise<{ sessionId: string; configOptions: AcpConfigOption[] }>;
  resumeSession(sessionId: string, cwd: string, options?: Pick<SessionOpenOptions, "approvalMode" | "requireExisting">): Promise<{ sessionId: string; configOptions: AcpConfigOption[] }>;
  loadSession?(sessionId: string, cwd: string): Promise<{ sessionId: string; configOptions: AcpConfigOption[] }>;
  closeSession(sessionId: string, options?: AcpCallOptions): Promise<void>;
  listSessions(cwd?: string): Promise<SessionInfo[]>;
  setConfigOption(sessionId: string, configId: string, value: string, options?: AcpCallOptions): Promise<AcpConfigOption[]>;
  prompt(sessionId: string, content: string | PromptContentBlock[], options?: AcpCallOptions): { rpcId: number; promise: Promise<PromptResult> };
  steer?(sessionId: string, content: string | PromptContentBlock[], options?: AcpCallOptions): Promise<SteerResult>;
  compact?(sessionId: string, instructions?: string, options?: AcpCallOptions): Promise<CompactResult>;
  getRateLimits?(options?: AcpCallOptions): Promise<AccountRateLimits>;
  getSessionStats?(sessionId: string, options?: AcpCallOptions): Promise<SessionUsageStats>;
  cancel(sessionId: string): Promise<void>;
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
/** Legacy clients/mocks without a matrix retain the historical agy behavior. */
export type CompatibleAgentBackend = Omit<AgentBackend, "capabilities"> & { readonly capabilities?: BackendCapabilities };
