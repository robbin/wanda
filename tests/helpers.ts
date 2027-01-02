import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { TestContext } from "node:test";
import { StdioTransport } from "../src/backend/agy/transport.js";
import { AgyBackend } from "../src/backend/agy/client.js";
import { StateStore } from "../src/bridge/state-store.js";
import { SessionManager, type BridgeEvent } from "../src/bridge/session/manager.js";
import type { AsyncOutputOptions } from "../src/bridge/session/async-output.js";
import type { RecoveryOptions } from "../src/backend/agy/recovery.js";
import type { JsonRpcMessage } from "../src/backend/types.js";
import { temp } from "./fixture-helpers.js";

export { sleep, temp, until } from "./fixture-helpers.js";

export const fixture = fileURLToPath(new URL("./fixture-acp.mjs", import.meta.url));
export function setup(t: TestContext, options: { readOnlyTools?: readonly string[]; cron?: import("../src/backend/types.js").CronToolOptions; geminiFallbackApiKey?: string; geminiFallbackModel?: string; replyFooterEnabled?: boolean; cwdOnly?: boolean; knowledgeWorkspace?: boolean; knowledgeSkills?: string[]; historyArchiveEnabled?: boolean; mcpEnabled?: boolean; contextWarnPercent?: number; sessionInstructions?: boolean; cancelTimeoutMs?: number; quietNoticeMs?: number; mode?: string; asyncOutput?: AsyncOutputOptions } & RecoveryOptions = {}) {
  const root = temp(t, () => manager.dispose()), cwd = resolve(root, "work"), other = resolve(cwd, "other"), stateFile = resolve(root, "state", "state.json");
  mkdirSync(other, { recursive: true });
  const knowledgeRoot = options.knowledgeWorkspace ? resolve(root, "knowledge") : undefined;
  if (knowledgeRoot) mkdirSync(knowledgeRoot);
  const sent: JsonRpcMessage[] = [], received: JsonRpcMessage[] = [], events: BridgeEvent[] = [];
  let launches = 0;
  const transports: StdioTransport[] = [];
  const client = new AgyBackend(() => {
    launches++;
    const transport = new StdioTransport({ binary: process.execPath, args: [fixture, options.mode ?? "normal"], cwd });
    transports.push(transport);
    const send = transport.send.bind(transport);
    transport.send = (frame, ...delivery) => { sent.push(frame); return send(frame, ...delivery); };
    transport.onMessage(frame => received.push(frame));
    return transport;
  }, 2000, options.geminiFallbackApiKey ? () => { throw new Error("unexpected_api_launch"); } : undefined, options);
  const store = new StateStore(stateFile);
  // fixture-acp.mjs relies on exact magic words such as "hold", "silent-hold" and "permission".
  const config = { ...options.cron, readOnlyTools: options.readOnlyTools, replyFooterEnabled: options.replyFooterEnabled, knowledgeRoot, knowledgeSkills: options.knowledgeSkills, historyArchiveEnabled: options.historyArchiveEnabled, mcpEnabled: options.mcpEnabled, contextWarnPercent: options.contextWarnPercent, sessionInstructions: options.sessionInstructions ?? false, defaultCwd: cwd, stateFile, allowedCwdRoots: [options.cwdOnly ? cwd : root], cancelTimeoutMs: options.cancelTimeoutMs ?? 5000, quietNoticeMs: options.quietNoticeMs ?? 0,

    stallRecoveryEnabled: options.stallRecoveryEnabled, stallTimeoutMs: options.stallTimeoutMs,
    stallMaxRetries: options.stallMaxRetries, stallBackoffBaseMs: options.stallBackoffBaseMs, asyncOutput: options.asyncOutput };
  const manager = new SessionManager(client, store, config);
  manager.onEvent(event => events.push(event));
  return { root, cwd, other, stateFile, config, store, client, manager, sent, received, events, transports, launches: () => launches };
}
