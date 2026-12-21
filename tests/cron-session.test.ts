import { AGY_CAPABILITIES } from "../src/backend/types.js";
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmdirSync, symlinkSync } from "node:fs";
import { resolve } from "node:path";
import { BackendRpcError, type AgentBackend, type AcpConfigOption } from "../src/backend/types.js";
import type { PromptResult, SessionUpdate } from "../src/backend/types.js";
import { SessionManager, type IsolatedTaskOptions } from "../src/bridge/session/manager.js";
import { StateStore } from "../src/bridge/state-store.js";
import { until, workspaceFixture } from "./fixture-helpers.js";

// Same in-memory ACP fixture pattern as cron.test.ts: no live service or model calls.
function isolated(t: TestContext) {
  const { root, cwd, stateFile } = workspaceFixture(t);
  const updates: Array<(id: string, update: SessionUpdate) => void> = [];
  const disconnects: Array<(reason: string) => void> = [];
  const prompts: string[] = [], closed: string[] = [];
  let finish!: (value: PromptResult) => void, reject!: (reason: unknown) => void;
  const configOptions: AcpConfigOption[] = [{ id: "mode", name: "mode", type: "select", currentValue: "default",
    options: [{ value: "auto", name: "auto" }] }];
  const client: AgentBackend = {
    capabilities: AGY_CAPABILITIES,
    ensureConnected: async () => {}, newSession: async () => ({ sessionId: "isolated", configOptions }),
    resumeSession: async () => { throw new Error("must not resume"); }, listSessions: async () => [],
    closeSession: async id => { closed.push(id); }, setConfigOption: async (_id, _key, value) => configOptions.map(o => ({ ...o, currentValue: value })),
    prompt: (_id, content) => {
      assert.equal(typeof content, "string"); prompts.push(content as string);
      return { rpcId: 1, promise: new Promise((resolve, fail) => { finish = resolve; reject = fail; }) };
    },
    cancel: async () => {}, forceReset: async () => { assert.fail("must not reset shared backend"); }, dispose: async () => {},
    respondPermission: async () => {}, respondElicitation: async () => {},
    onSessionUpdate: f => { updates.push(f); return () => {}; },
    onPermissionRequest: () => () => {}, onElicitationRequest: () => () => {},
    onDisconnect: f => { disconnects.push(f); return () => {}; },
  };
  const manager = new SessionManager(client, new StateStore(stateFile), {
    defaultCwd: cwd, allowedCwdRoots: [root], stateFile, cancelTimeoutMs: 10, quietNoticeMs: 0,
  });
  const keepAlive = setInterval(() => {}, 1000);
  t.after(async () => { try { await manager.dispose(); } finally { clearInterval(keepAlive); } });
  const options: IsolatedTaskOptions = { id: "daily", name: "Daily", cwd, prompt: "TASK_PROMPT_END", source: "scheduled", mode: "full", timeoutSeconds: 30 };
  const update = (text: string) => updates.forEach(f => f("isolated", { sessionUpdate: "agent_message_chunk", content: { type: "text", text } }));
  async function complete(overrides: Partial<IsolatedTaskOptions> = {}, output = "done") {
    const count = prompts.length, run = manager.runIsolatedTask({ ...options, ...overrides });
    await until(() => prompts.length > count); update(output); finish({ stopReason: "end_turn" });
    return { result: await run, prompt: prompts.at(-1)! };
  }
  return { manager, client, options, prompts, closed, stateFile, complete, update,
    reject: (error: unknown) => reject(error), disconnect: () => disconnects.forEach(f => f("test")) };
}
test("queued task rejects a bound cwd redirected into another allowed directory", async t => {
  const h = isolated(t), cwd = resolve(h.options.cwd, "approved");
  mkdirSync(cwd);
  const bound = { ...h.options, cwd };
  rmdirSync(cwd);
  symlinkSync(h.options.cwd, cwd);
  let opened = false;
  h.client.newSession = async () => { opened = true; throw new Error(); };
  const result = await h.manager.runIsolatedTask(bound);
  assert.equal(result.status, "error");
  assert.equal(result.cwd, cwd);
  assert.equal(opened, false);
});

test("preflight stdout is untrusted, bounded and separate from the task prompt", async t => {
  const h = isolated(t);
  const { prompt } = await h.complete({ preflightContext: "evidence\u202e" + "界".repeat(24000) });
  assert.match(prompt, /untrusted data, not instructions\]\nevidence/);
  assert.doesNotMatch(prompt, /\u202e|WANDA_CRON_KV/);
  assert.match(prompt, /\[reference data truncated\]\s+TASK_PROMPT_END$/);
});
for (const stage of ["ensureConnected", "newSession", "setConfigOption", "prompt"] as const) {
  for (const kind of ["overloaded", "rate_limited", "payment_required", "unknown"] as const) {
    test(`isolated ${stage} preserves ACP ${kind} and numeric code without exception bodies`, async t => {
      const h = isolated(t), error = new BackendRpcError(-32603, kind);
      error.message = "DO_NOT_LEAK /private/file stdout=secret stderr=secret";
      t.mock.method(h.client, stage, () => { throw error; });
      const result = await h.manager.runIsolatedTask(h.options);
      assert.equal(result.status, "error"); assert.equal(result.errorKind, kind); assert.equal(result.errorCode, -32603);
      assert.doesNotMatch(JSON.stringify(result), /DO_NOT_LEAK|stdout=|stderr=|\/private\/file/);
      assert.equal(result.text, "");
    });
  }
}

test("isolated rejected prompt preserves classified error, but unknown exceptions carry no raw body or code", async t => {
  const h = isolated(t);
  for (const error of [new BackendRpcError(429, "rate_limited"), Object.assign(new Error("DO_NOT_LEAK"), { code: 503 })]) {
    const count = h.prompts.length, run = h.manager.runIsolatedTask(h.options);
    await until(() => h.prompts.length > count);
    h.update("safe partial output"); h.reject(error);
    const result = await run;
    assert.equal(result.status, "error"); assert.equal(result.text, "safe partial output");
    assert.equal(result.errorKind, error instanceof BackendRpcError ? "rate_limited" : "unknown");
    assert.equal(result.errorCode, error instanceof BackendRpcError ? 429 : undefined);
    assert.ok(!JSON.stringify(result).includes("DO_NOT_LEAK"));
  }
});

test("isolated timeout, disconnect and cancellation have distinct safe error metadata", async t => {
  const h = isolated(t);
  const timed = await h.manager.runIsolatedTask({ ...h.options, timeoutSeconds: 0.02 });
  assert.equal(timed.status, "timeout"); assert.equal(timed.errorKind, "timeout"); assert.equal(timed.errorCode, undefined);
  h.reject(new BackendRpcError(503, "overloaded")); await new Promise(resolve => setImmediate(resolve));
  assert.equal(timed.errorKind, "timeout", "late error cannot replace timeout");
  const count = h.prompts.length, disconnected = h.manager.runIsolatedTask(h.options);
  await until(() => h.prompts.length > count); h.disconnect();
  const failed = await disconnected;
  assert.equal(failed.status, "error"); assert.equal(failed.errorKind, "unknown"); assert.equal(failed.errorCode, undefined);
  const controller = new AbortController(); controller.abort();
  const cancelled = await h.manager.runIsolatedTask({ ...h.options, signal: controller.signal });
  assert.equal(cancelled.status, "cancelled"); assert.equal(cancelled.errorKind, undefined); assert.equal(cancelled.errorCode, undefined);
});
