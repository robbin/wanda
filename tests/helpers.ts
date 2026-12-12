import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { TestContext } from "node:test";
import { StdioTransport } from "../src/backend/agy/transport.js";
import { RpcAcpClient } from "../src/backend/agy/client.js";
import { StateStore } from "../src/bridge/state-store.js";
import { SessionManager, type BridgeEvent } from "../src/bridge/session/manager.js";
import type { AsyncOutputOptions } from "../src/bridge/session/async-output.js";
import type { RecoveryOptions } from "../src/bridge/session/recovery.js";
import type { JsonRpcMessage } from "../src/backend/types.js";
import type { PermissionPolicy } from "../src/backend/permission-policy.js";
export const fixture = fileURLToPath(new URL("./fixture-acp.mjs", import.meta.url));
export const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
export async function until(predicate: () => unknown, timeout = 4000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!predicate()) { if (Date.now() > deadline) throw new Error("test wait timed out"); await sleep(5); }
}
const trackedTempDirs = new Set<string>();
let exitCleanupRegistered = false;
function trackTempDir(path: string): void {
  trackedTempDirs.add(path);
  if (!exitCleanupRegistered) {
    exitCleanupRegistered = true;
    process.once("exit", () => {
      for (const dir of trackedTempDirs) {
        try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    });
  }
}
export function temp(t: TestContext): string {
  const path = mkdtempSync(resolve("tests", ".tmp-"));
  trackTempDir(path);
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}
export function setup(t: TestContext, options: { geminiFallbackApiKey?: string; knowledgeWorkspace?: boolean; knowledgeSkills?: string[]; skillNudgeMinTools?: number; historyArchiveEnabled?: boolean; mcpEnabled?: boolean; contextWarnPercent?: number; sessionInstructions?: boolean; cancelTimeoutMs?: number; quietNoticeMs?: number; mode?: string; permissionPolicy?: PermissionPolicy; asyncOutput?: AsyncOutputOptions } & RecoveryOptions = {}) {
  const root = mkdtempSync(resolve("tests", ".tmp-")), cwd = resolve(root, "work"), other = resolve(cwd, "other"), stateFile = resolve(root, "state", "state.json");
  trackTempDir(root);
  mkdirSync(other, { recursive: true });
  const knowledgeRoot = options.knowledgeWorkspace ? resolve(root, "knowledge") : undefined;
  if (knowledgeRoot) mkdirSync(knowledgeRoot);
  const sent: JsonRpcMessage[] = [], received: JsonRpcMessage[] = [], events: BridgeEvent[] = [];
  let launches = 0;
  const transports: StdioTransport[] = [];
  const client = new RpcAcpClient(() => {
    launches++;
    const transport = new StdioTransport({ binary: process.execPath, args: [fixture, options.mode ?? "normal"], cwd });
    transports.push(transport);
    const send = transport.send.bind(transport);
    transport.send = frame => { sent.push(frame); return send(frame); };
    transport.onMessage(frame => received.push(frame));
    return transport;
  }, 2000);
  const store = new StateStore(stateFile);
  // fixture-acp.mjs relies on exact magic words such as "hold", "silent-hold" and "permission".
  const config = { geminiFallbackApiKey: options.geminiFallbackApiKey, knowledgeRoot, knowledgeSkills: options.knowledgeSkills, skillNudgeMinTools: options.skillNudgeMinTools, historyArchiveEnabled: options.historyArchiveEnabled, mcpEnabled: options.mcpEnabled, contextWarnPercent: options.contextWarnPercent, sessionInstructions: options.sessionInstructions ?? false, defaultCwd: cwd, stateFile, allowedCwdRoots: [root], cancelTimeoutMs: options.cancelTimeoutMs ?? 5000, quietNoticeMs: options.quietNoticeMs ?? 0,
    permissionPolicy: options.permissionPolicy,
    stallRecoveryEnabled: options.stallRecoveryEnabled, stallTimeoutMs: options.stallTimeoutMs,
    stallMaxRetries: options.stallMaxRetries, stallBackoffBaseMs: options.stallBackoffBaseMs, asyncOutput: options.asyncOutput };
  const manager = new SessionManager(client, store, config);
  manager.onEvent(event => events.push(event));
  t.after(async () => { try { await manager.dispose(); } finally { rmSync(root, { recursive: true, force: true }); } });
  return { root, cwd, other, stateFile, config, store, client, manager, sent, received, events, transports, launches: () => launches };
}
