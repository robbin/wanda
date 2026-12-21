import { authenticationRequired, backendErrorKind, hasPaymentStatus, type BackendErrorKind } from "../types.js";

/** agy-specific wire quirks. Callers must gate these at the backend boundary. */
export const relayedSubagentToolCallId =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:.+$/i;
export function isRelayedToolUpdate(update: Readonly<Record<string, unknown>>): boolean {
  return (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") &&
    typeof update.toolCallId === "string" && relayedSubagentToolCallId.test(update.toolCallId);
}

export function isExecutorRateLimit(text: string): boolean {
  const trimmed = text.trim();
  const executor = /agent executor error:?\s*/i.exec(trimmed);
  if (executor) {
    const detail = trimmed.slice(executor.index + executor[0].length);
    return /\b429\b|RESOURCE_EXHAUSTED|quota (?:exceeded|reached)|rate[ _-]?limit|weekly limit/i.test(detail) && !hasPaymentStatus(detail);
  }
  // agy also emits a standalone warning line on end_turn (e.g. "⚠ Individual quota reached. ... Resets in ...").
  return trimmed.length <= 400 && !trimmed.includes("\n") &&
    /^(?:⚠|⚠️)\s*(?:(?:individual|weekly|daily|usage|model|account|subscription)\s+)?(?:quota|weekly limit|rate[ _-]?limit)\s+(?:reached|exceeded)\b/i.test(trimmed);
}

/** Use captured text BEFORE presentation adds truncation markers.
 * Preserve the established rate-limit rules; other executor failures require a
 * standalone message or a terminal warning outside Markdown code fences.
 */
export function executorFailure(text: string): BackendErrorKind | "authentication_required" | undefined {
  if (isExecutorRateLimit(text)) return "rate_limited";
  const lines = text.replace(/\r\n/g, "\n").replace(/\n+$/, "").split("\n");
  let fence: string | undefined;
  let length = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (marker) {
      if (!fence) { fence = marker[1]![0]; length = marker[1]!.length; }
      else if (marker[1]![0] === fence && marker[1]!.length >= length && !marker[2]!.trim()) fence = undefined;
      continue;
    }
    if (fence || i !== lines.length - 1) continue;
    const pattern = lines.length === 1
      ? /^(?:⚠\ufe0f?[ \t]*)?(?:agent executor error|failed to construct executor): [^\r\n]+$/
      : /^⚠\ufe0f?[ \t]*(?:agent executor error|failed to construct executor): [^\r\n]+$/;
    if (pattern.test(line)) {
      if (authenticationRequired(line)) return "authentication_required";
      if (/\b503\b/.test(line)) return "overloaded";
      return backendErrorKind(line.slice(line.indexOf(":") + 1)) === "payment_required" ? "payment_required" : "unknown";
    }
  }
  return undefined;
}
