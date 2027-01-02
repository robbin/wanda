import { agyFixture } from "./agy-fixture.js";
import type { TestContext } from "node:test";
import { workspaceFixture } from "./fixture-helpers.js";
import { SessionManager, type BridgeEvent } from "../src/bridge/session/manager.js";
import { StateStore } from "../src/bridge/state-store.js";
import { capabilitiesFor, type AgentBackendKind, type BackendCapabilities, type AgentBackend } from "../src/backend/types.js";
import type { PermissionRequest, PromptResult, SessionUpdate } from "../src/backend/types.js";
export function busySetup(t: TestContext, backend: AgentBackendKind | BackendCapabilities = "agy",
  options: { readOnlyTools?: readonly string[]; clientPolicy?: AgentBackend["capabilityPolicy"] } = {}) {
  const capabilities = capabilitiesFor(backend);
  const { root, cwd, stateFile } = workspaceFixture(t);
  const events: BridgeEvent[] = [], closed: string[] = [], cancelled: string[] = [], compacts: string[] = [], steers: string[] = [];
  const permissions: unknown[] = [], sessions: Array<{ id: string; options: unknown }> = [];
  const updates: Array<(id: string, u: SessionUpdate) => void> = [], requests: Array<(r: PermissionRequest) => void> = [];
  const disconnects: Array<(reason: string, id?: string) => void> = [];
  const prompts: Array<{ id: string; text: string; resolve(r: PromptResult): void; reject(e: unknown): void }> = [];
  const piModel = { provider: "test", id: "model" };
  const client: AgentBackend = {
    capabilities, capabilityPolicy: options.clientPolicy,
    ensureConnected: async () => {}, newSession: async (_cwd, options) => {
      const id = `s${sessions.length + 1}`; sessions.push({ id, options }); return { sessionId: id,
        configOptions: options?.approvalMode ? [{ id: "mode", name: "Mode", type: "select", currentValue: options.approvalMode,
          options: [ { value: options.approvalMode, name: options.approvalMode } ] }] : [] };
    }, resumeSession: async id => ({ sessionId: id, configOptions: [] }),
    closeSession: async id => { closed.push(id); }, listSessions: async () => [], setConfigOption: async () => [],
    prompt: (id, content, options) => {
      const promise = new Promise<PromptResult>((resolve, reject) => prompts.push({ id, text: String(content), resolve, reject }));
      options?.onSent?.(); return { rpcId: prompts.length, promise };
    }, ...(capabilities?.kind === "pi" ? {
      getModelSnapshot: () => ({ current: piModel, available: [piModel] }),
      steer: async (_id: string, text: unknown) => { steers.push(String(text)); return { status: "delivered" as const, disposition: "queued" as const }; },
      compact: async (_id: string, instructions?: string) => { compacts.push(instructions ?? ""); return { tokensBefore: 100 }; },
    } : {}),
    cancel: async id => { cancelled.push(id); for (const p of prompts.filter(p => p.id === id)) p.resolve({ stopReason: "cancelled" }); },
    respondPermission: async (id, outcome) => { permissions.push({ id, outcome }); }, respondElicitation: async () => {},
    onSessionUpdate: f => { updates.push(f); return () => {}; }, onPermissionRequest: f => { requests.push(f); return () => {}; },
    onElicitationRequest: () => () => {}, onDisconnect: f => { disconnects.push(f); return () => {}; }, forceReset: async () => {}, dispose: async () => {},
  };
  const agy = agyFixture(client);
  const store = new StateStore(stateFile);
  const manager = new SessionManager(client, store, { readOnlyTools: options.readOnlyTools, defaultCwd: cwd, allowedCwdRoots: [root], stateFile, cancelTimeoutMs: 10, quietNoticeMs: 0 });
  manager.onEvent(e => events.push(e));
  const alive = setInterval(() => {}, 1000);
  t.after(async () => { await manager.dispose(); clearInterval(alive); });
  return { manager, client, agy, store, cwd, root, stateFile, events, prompts, closed, cancelled, compacts, steers, sessions, permissions,
    update: (id: string, u: SessionUpdate) => updates.forEach(f => f(id, u)),
    permission: (r: PermissionRequest) => requests.forEach(f => f(r)),
    disconnect: (id?: string, reason = "test") => disconnects.forEach(f => f(reason, id)) };
}
