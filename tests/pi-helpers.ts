import { spawn } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { TestContext } from "node:test";
import { PiRpcClient, type PiRpcClientOptions } from "../src/backend/pi/rpc-client.js";
import { captureProcessFingerprint } from "../src/core/process-fingerprint.js";
import { stopProcessGroup, type GroupStopOptions } from "../src/backend/process-group.js";
import type { SessionUpdate } from "../src/backend/types.js";
import { StateStore } from "../src/bridge/state-store.js";
import { SessionManager, type BridgeEvent } from "../src/bridge/session/manager.js";
import { temp } from "./fixture-helpers.js";
const fixture = fileURLToPath(new URL("./fixture-pi.mjs", import.meta.url));
export function piSetup(t: TestContext, { sessionInstructions = false, ...options }: Partial<PiRpcClientOptions> & { sessionInstructions?: boolean } = {}, root = temp(t)) {
  const cwd = resolve(root, "work"), stateFile = resolve(root, "state/state.json"), trace = resolve(root, "trace.jsonl");
  mkdirSync(cwd, { recursive: true });
  const launches: Array<{ pid?: number; args: string[]; detached: boolean; cwd?: string; env: NodeJS.ProcessEnv }> = [];
  const captures: Array<{ pid?: number; startTime?: string }> = [], stops: Array<{ pid?: number; options: GroupStopOptions }> = [];
  const client = new PiRpcClient({ stateFile, startupTimeoutMs: 2000, ...options,
    env: { ...process.env, PI_CODING_AGENT_DIR: "", PI_FIXTURE_TRACE: trace, ...options.env },
    spawn: ((_binary: string, args: string[], opts: Parameters<typeof spawn>[2]) => {
      const child = spawn(process.execPath, [fixture, ...args], opts);
      launches.push({ pid: child.pid, args, env: Object.fromEntries(Object.entries(opts!.env!).filter(([key]) =>
        key.startsWith("WANDA_PI_") || key === "WANDA_FS_POLICY" || key === "PI_CODING_AGENT_DIR")), detached: opts?.detached === true, cwd: String(opts?.cwd) }); return child;
    }) as typeof spawn,
    captureFingerprint: pid => { const fp = captureProcessFingerprint(pid); captures.push({ pid, startTime: fp?.startTime }); return fp; },
    stopGroup: (pid, opts) => { stops.push({ pid, options: opts }); return stopProcessGroup(pid, { ...opts, graceMs: 30 }); },
  });
  const updates: Array<{ id: string; update: SessionUpdate }> = [], disconnects: Array<{ reason: string; id?: string }> = [];
  client.onSessionUpdate((id, update) => updates.push({ id, update }));
  client.onDisconnect((reason, id) => disconnects.push({ reason, id }));
  const config = { defaultCwd: cwd, stateFile, allowedCwdRoots: [root], cancelTimeoutMs: 250, quietNoticeMs: 0, sessionInstructions,
    historyArchiveEnabled: false, geminiFallbackApiKey: "pi-must-not-fallback" };
  const store = new StateStore(stateFile), manager = new SessionManager(client, store, config), events: BridgeEvent[] = [];
  manager.onEvent(event => events.push(event));
  t.after(() => manager.dispose());
  const sent = (): Array<Record<string, unknown>> => {
    try { return readFileSync(trace, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)); } catch { return []; }
  };
  return { root, cwd, stateFile, trace, config, client, store, manager, events, launches, captures, stops, updates, disconnects, sent };
}
