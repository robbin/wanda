import type { AgentBackendKind } from "./types.js";
import { BackgroundTasks } from "./agy/background-tasks.js";
import { executorFailure, isExecutorRateLimit, isRelayedToolUpdate, relayedSubagentToolCallId } from "./agy/quirks.js";

export { isExecutorRateLimit };
export { BackgroundTasks as BackgroundTaskTracker };

/** Legacy clients/mocks without `capabilities` retain historical `agy` quirk handling; explicit non-`agy` backends opt out. */
const usesAgyQuirks = (kind: AgentBackendKind | undefined): boolean => kind === undefined || kind === "agy";

export function isRelayedToolUpdateForBackend(
  kind: AgentBackendKind | undefined,
  update: Readonly<Record<string, unknown>>,
): boolean {
  return usesAgyQuirks(kind) && isRelayedToolUpdate(update);
}

export function classifyExecutorFailureForBackend(
  kind: AgentBackendKind | undefined,
  text: string,
): "rate_limited" | "unknown" | undefined {
  return usesAgyQuirks(kind) ? executorFailure(text) : undefined;
}

export function createBackgroundTaskTracker(kind: AgentBackendKind | undefined): BackgroundTasks | undefined {
  return usesAgyQuirks(kind) ? new BackgroundTasks() : undefined;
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
