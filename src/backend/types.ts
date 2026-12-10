import type { BrainMcpOptions } from "../acp/brain-mcp.js";
import type { AcpConfigOption, ElicitationRequest, ElicitationResult, PermissionOutcome, PermissionRequest,
  PromptContentBlock, PromptResult, RpcId, SessionInfo, SessionUpdate } from "../acp/types.js";

export type AgentBackendKind = "agy" | "pi";
export interface BackendCapabilities {
  kind: AgentBackendKind;
  steer: boolean; followUp: boolean; permissionApproval: boolean; elicitation: boolean;
  compact: boolean; imageInput: boolean; sessionResume: boolean; sessionList: boolean;
  usageQuery: "quota" | "session_stats" | "none"; providerFallback: boolean;
}
export const AGY_CAPABILITIES: Readonly<BackendCapabilities> = Object.freeze({
  kind: "agy", steer: true, followUp: false, permissionApproval: true, elicitation: true,
  compact: true, imageInput: true, sessionResume: true, sessionList: true, usageQuery: "quota", providerFallback: true,
});
export const PI_CAPABILITIES: Readonly<BackendCapabilities> = Object.freeze({
  kind: "pi", steer: true, followUp: true, permissionApproval: true, elicitation: true,
  compact: true, imageInput: true, sessionResume: true, sessionList: true, usageQuery: "session_stats", providerFallback: false,
});
export type BackendErrorKind = "overloaded" | "rate_limited" | "unknown";
export class BackendRpcError extends Error {
  constructor(readonly code: number, readonly kind: BackendErrorKind = "unknown") {
    // Preserve the ACP public error surface, including instanceof through its alias.
    super("ACP 请求失败（错误代码 " + code + "）"); this.name = "AcpRpcError";
  }
}
export function backendErrorKind(message: string, data?: unknown): BackendErrorKind {
  let serialized = "";
  try { serialized = JSON.stringify(data) ?? ""; } catch { /* Classification only. */ }
  const text = message + "\n" + serialized;
  if (/\b503\b|\bUNAVAILABLE\b|no capacity available|overloaded|service unavailable/i.test(text)) return "overloaded";
  if (/\b429\b|\bRESOURCE_EXHAUSTED\b|rate.?limit|quota (?:exceeded|reached)|too many requests/i.test(text)) return "rate_limited";
  return "unknown";
}
export interface AcpCallOptions {
  signal?: AbortSignal; timeoutMs?: number; resetOnTimeout?: boolean;
  onLateResult?: (result: unknown) => void; onSent?: () => void;
}
export type SteerResult =
  | { status: "delivered"; disposition: "queued" | "handled" | "started"; rpcId?: RpcId; promise?: Promise<PromptResult> }
  | { status: "not_delivered"; reason: string }
  | { status: "possibly_delivered"; reason: string };
export interface CompactResult { summary?: string; tokensBefore?: number; estimatedTokensAfter?: number; skippedReason?: "nothing_to_compact" | "already_compacted" }
export interface SessionUsageStats {
  sessionFile?: string; sessionId: string;
  userMessages: number; assistantMessages: number; toolCalls: number; toolResults: number; totalMessages: number;
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
  cost: number;
  contextUsage?: { tokens: number | null; contextWindow: number; percent: number | null };
}
export interface AgentBackend {
  readonly capabilities: BackendCapabilities;
  readonly pid?: number; readonly connected?: boolean;
  ensureConnected(): Promise<void>;
  configureBrain?(options: BrainMcpOptions): void;
  newSession(cwd: string, options?: AcpCallOptions & { ephemeral?: boolean; approvalMode?: string; interactive?: boolean }): Promise<{ sessionId: string; configOptions: AcpConfigOption[] }>;
  resumeSession(sessionId: string, cwd: string): Promise<{ sessionId: string; configOptions: AcpConfigOption[] }>;
  loadSession?(sessionId: string, cwd: string): Promise<{ sessionId: string; configOptions: AcpConfigOption[] }>;
  closeSession(sessionId: string, options?: AcpCallOptions): Promise<void>;
  listSessions(cwd?: string): Promise<SessionInfo[]>;
  setConfigOption(sessionId: string, configId: string, value: string, options?: AcpCallOptions): Promise<AcpConfigOption[]>;
  prompt(sessionId: string, content: string | PromptContentBlock[], options?: AcpCallOptions): { rpcId: number; promise: Promise<PromptResult> };
  steer?(sessionId: string, content: string | PromptContentBlock[], options?: AcpCallOptions): Promise<SteerResult>;
  compact?(sessionId: string, instructions?: string, options?: AcpCallOptions): Promise<CompactResult>;
  getSessionStats?(sessionId: string, options?: AcpCallOptions): Promise<SessionUsageStats>;
  cancel(sessionId: string): Promise<void>;
  respondPermission(rpcId: RpcId, outcome: PermissionOutcome): Promise<void>;
  onSessionUpdate(handler: (sessionId: string, update: SessionUpdate) => void): () => void;
  onPermissionRequest(handler: (req: PermissionRequest) => void): () => void;
  onElicitationRequest(handler: (req: ElicitationRequest) => void): () => void;
  respondElicitation(rpcId: RpcId, result: ElicitationResult): Promise<void>;
  onDisconnect(handler: (reason: string, sessionId?: string) => void): () => void;
  forceReset(reason: string): Promise<void>;
  dispose(): Promise<void>;
}
/** Legacy clients/mocks without a matrix retain the historical agy behavior. */
export type CompatibleAgentBackend = Omit<AgentBackend, "capabilities"> & { readonly capabilities?: BackendCapabilities };
