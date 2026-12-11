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
