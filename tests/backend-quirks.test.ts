import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  classifyExecutorFailureForBackend,
  createBackgroundTaskTracker,
  isRelayedToolUpdateForBackend,
  observeBackgroundUpdate,
} from "../src/backend/quirks.js";
import { PiRpcClient } from "../src/backend/pi/rpc-client.js";
import { temp } from "./helpers.js";

const piFixture = fileURLToPath(new URL("./fixture-pi.mjs", import.meta.url));

test("backend quirks: agy and undefined enable quirks while pi opts out", () => {
  const relayed = {
    sessionUpdate: "tool_call",
    toolCallId: "12345678-1234-1234-1234-1234567890ab:sub-1",
    title: "run_command",
  };
  const rateLimit = "⚠ Individual quota reached. Resets in 2h.";
  const execErr = "agent executor error: boom";

  for (const kind of ["agy", undefined] as const) {
    assert.equal(isRelayedToolUpdateForBackend(kind, relayed), true);
    assert.equal(classifyExecutorFailureForBackend(kind, rateLimit), "rate_limited");
    assert.equal(classifyExecutorFailureForBackend(kind, execErr), "unknown");
    const tracker = createBackgroundTaskTracker(kind);
    assert.ok(tracker, `tracker should exist for ${String(kind)}`);
    observeBackgroundUpdate(tracker, { ...relayed, rawOutput: "Tool is running as a background task" }, "turn-1");
    assert.equal(tracker.size, 0, "relayed subagent tool calls must not be tracked");
    observeBackgroundUpdate(tracker, { toolCallId: "cmd-1", title: "run_command", rawOutput: "Tool is running as a background task" }, "turn-1");
    assert.equal(tracker.size, 1, "direct background launcher must be tracked");
  }

  assert.equal(isRelayedToolUpdateForBackend("pi", relayed), false);
  assert.equal(classifyExecutorFailureForBackend("pi", rateLimit), undefined);
  assert.equal(classifyExecutorFailureForBackend("pi", execErr), undefined);
  assert.equal(createBackgroundTaskTracker("pi"), undefined);
  assert.doesNotThrow(() => observeBackgroundUpdate(undefined, { toolCallId: "t-1", title: "run_command" }));
});

test("PiRpcClient env contract: ignores ambient process.env policy/approvalMode, honors options.env, and lets explicit options override", async t => {
  const prevPolicy = process.env.PERMISSION_POLICY;
  const prevMode = process.env.PI_APPROVAL_MODE;
  const prevInternalPolicy = process.env.WANDA_PI_PERMISSION_POLICY;
  const prevInternalMode = process.env.WANDA_PI_APPROVAL_MODE;
  process.env.PERMISSION_POLICY = "strict";
  process.env.PI_APPROVAL_MODE = "plan";
  process.env.WANDA_PI_PERMISSION_POLICY = "strict";
  process.env.WANDA_PI_APPROVAL_MODE = "plan";
  t.after(() => {
    if (prevPolicy === undefined) delete process.env.PERMISSION_POLICY; else process.env.PERMISSION_POLICY = prevPolicy;
    if (prevMode === undefined) delete process.env.PI_APPROVAL_MODE; else process.env.PI_APPROVAL_MODE = prevMode;
    if (prevInternalPolicy === undefined) delete process.env.WANDA_PI_PERMISSION_POLICY; else process.env.WANDA_PI_PERMISSION_POLICY = prevInternalPolicy;
    if (prevInternalMode === undefined) delete process.env.WANDA_PI_APPROVAL_MODE; else process.env.WANDA_PI_APPROVAL_MODE = prevInternalMode;
  });

  const launchEnv = async (opts: { runtimeRouting?: { kind: "unresolved" }; permissionPolicy?: "relaxed" | "strict"; approvalMode?: string; env?: NodeJS.ProcessEnv }) => {
    const root = temp(t);
    const cwd = resolve(root, "work");
    mkdirSync(cwd);
    const stateFile = resolve(root, "state/state.json");
    const captured: NodeJS.ProcessEnv[] = [];
    const client = new PiRpcClient({
      stateFile,
      startupTimeoutMs: 2000,
      gracefulExitMs: 10,
      ...opts,
      spawn: ((_binary: string, args: string[], spawnOpts: Parameters<typeof spawn>[2]) => {
        captured.push(spawnOpts!.env!);
        return spawn(process.execPath, [piFixture, ...args], spawnOpts);
      }) as typeof spawn,
    });
    t.after(() => client.dispose());
    await client.newSession(cwd);
    return captured[0]!;
  };

  // 1. No options.env and no explicit options: must NOT inherit ambient strict/plan or WANDA_PI_* vars.
  const ambientOnly = await launchEnv({});
  assert.equal(ambientOnly.WANDA_PI_PERMISSION_POLICY, "relaxed");
  assert.equal(ambientOnly.WANDA_PI_APPROVAL_MODE, "default");

  // 2. Explicit options.env takes effect.
  const explicitEnv = await launchEnv({
    env: { ...process.env, PERMISSION_POLICY: "strict", PI_APPROVAL_MODE: "plan" },
  });
  assert.equal(explicitEnv.WANDA_PI_PERMISSION_POLICY, "strict");
  assert.equal(explicitEnv.WANDA_PI_APPROVAL_MODE, "plan");

  // 3. Explicit constructor options override options.env.
  const explicitOverride = await launchEnv({
    permissionPolicy: "relaxed",
    approvalMode: "auto",
    env: { ...process.env, PERMISSION_POLICY: "strict", PI_APPROVAL_MODE: "plan" },
  });
  assert.equal(explicitOverride.WANDA_PI_PERMISSION_POLICY, "relaxed");
  assert.equal(explicitOverride.WANDA_PI_APPROVAL_MODE, "auto");

  const routed = await launchEnv({ runtimeRouting: { kind: "unresolved" },
    env: { PERMISSION_POLICY: "strict", PI_APPROVAL_MODE: "plan", WANDA_PI_BRAIN_MCP: "old", WANDA_PI_ISOLATED: "1",
      WANDA_RUNTIME_ROUTE: "stale", WANDA_PROFILE: "old", ACP_PROXY_SOURCE: "old", STATE_FILE: "old" } });
  assert.equal(routed.WANDA_PI_PERMISSION_POLICY, "strict");
  assert.equal(routed.WANDA_PI_APPROVAL_MODE, "plan");
  assert.equal(routed.WANDA_RUNTIME_ROUTE, '{"v":1,"kind":"unresolved"}');
  for (const key of ["WANDA_PI_BRAIN_MCP", "WANDA_PI_ISOLATED", "WANDA_PROFILE", "PERMISSION_POLICY", "PI_APPROVAL_MODE", "ACP_PROXY_SOURCE", "STATE_FILE"])
    assert.equal(routed[key], undefined);
});
