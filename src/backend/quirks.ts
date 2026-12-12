import { capabilitiesFor, type AgentBackendKind, type BackendCapabilities } from "./types.js";
import { BackgroundTasks } from "./agy/background-tasks.js";
import { executorFailure, isExecutorRateLimit, isRelayedToolUpdate, relayedSubagentToolCallId } from "./agy/quirks.js";

export { isExecutorRateLimit };
export { BackgroundTasks as BackgroundTaskTracker };

// Kind-only callers retain the historical API; live clients pass the actual matrix.
type QuirkBackend = AgentBackendKind | BackendCapabilities | undefined;

export function isRelayedToolUpdateForBackend(
  backend: QuirkBackend,
  update: Readonly<Record<string, unknown>>,
): boolean {
  return capabilitiesFor(backend).agyQuirks && isRelayedToolUpdate(update);
}

export function classifyExecutorFailureForBackend(
  backend: QuirkBackend,
  text: string,
): "rate_limited" | "unknown" | undefined {
  return capabilitiesFor(backend).agyQuirks ? executorFailure(text) : undefined;
}

export function createBackgroundTaskTracker(backend: QuirkBackend): BackgroundTasks | undefined {
  return capabilitiesFor(backend).backgroundTaskTransport ? new BackgroundTasks() : undefined;
}

export function observeBackgroundUpdate(
  tasks: BackgroundTasks | undefined,
  update: Record<string, unknown>,
  turnId?: string,
): void {
  if (!tasks || typeof update.toolCallId !== "string" || relayedSubagentToolCallId.test(update.toolCallId)) return;
  const name = typeof update.name === "string" ? update.name
    : typeof update.title === "string" && ["run_command", "invoke_subagent", "schedule"].includes(update.title) ? update.title : undefined;
  tasks.observe(update.toolCallId, name, update, turnId, typeof update.kind === "string" ? update.kind : undefined);
}
