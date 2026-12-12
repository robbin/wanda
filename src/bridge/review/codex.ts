import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { resolve } from "node:path";
import { commandMethod, decision, mcpMethod, patchMethod, policy, sandboxPolicy } from "../../backend/codex/approvals.js";
import { CodexServer, object, startServer, validId, type EventFrame } from "../../backend/codex/transport.js";
import { readSafeUtf8Snapshot, snapshotDirChain, verifyDirChain } from "../safe-io.js";
import { ReviewError } from "./files.js";
import { REVIEW_LIMITS } from "./history.js";
import type { PiReviewRunnerOptions } from "./runner.js";

// OpenAI structured output requires closed objects and every property required. Only
// topic may be null; convert it back to the optional Wanda field before normal validation.
const record = (properties: Record<string, unknown>) => ({ type: "object", properties, required: Object.keys(properties), additionalProperties: false });
const text = { type: "string" };
const operations = [record({ op: { const: "add", type: "string" }, text }), record({ op: { const: "patch", type: "string" }, oldText: text, text }),
  record({ op: { const: "remove", type: "string" }, oldText: text })];
const outputSchema = record({ proposals: { type: "array", items: record({
  operation: { anyOf: [...operations, record({ op: { const: "batch", type: "string" }, operations: { type: "array", items: { anyOf: operations } } })] },
  topic: { type: ["string", "null"] }, sourceAnchors: { type: "array", items: text }, rationale: text, uncertainty: text,
}) } });
const cleanConfig = `cli_auth_credentials_store = "file"
web_search = "disabled"
sandbox_mode = "read-only"
[mcp_servers]
[plugins]
[skills]
config = []
include_instructions = false
[skills.bundled]
enabled = false
[features]
hooks = false
plugins = false
shell_tool = false
shell_snapshot = false
image_generation = false
view_image = false
multi_agent = false
skill_mcp_dependency_install = false
apps = false
`;
function fail(): never { throw new ReviewError("model_failed"); }
function prepareHome(root: string, env: NodeJS.ProcessEnv) {
  const home = resolve(root, "codex"), cwd = resolve(root, "work");
  for (const dir of [home, cwd, resolve(root, "config"), resolve(root, "cache"), resolve(root, "data")]) mkdirSync(dir, { mode: 0o700 });
  writeFileSync(resolve(home, "config.toml"), cleanConfig, { flag: "wx", mode: 0o600 });
  // Never link the live file: an auth refresh must only modify the disposable copy.
  const source = resolve(env.CODEX_HOME || resolve(env.HOME || homedir(), ".codex"));
  const dirs = snapshotDirChain(source, fail);
  const auth = readSafeUtf8Snapshot(resolve(source, "auth.json"), 256 * 1024, () => verifyDirChain(dirs, fail), fail, { rejectEmpty: true });
  if (!auth || (auth.stat.mode & 0o077) || auth.stat.uid !== process.getuid?.()) fail();
  try { writeFileSync(resolve(home, "auth.json"), auth.data, { flag: "wx", mode: 0o600 }); }
  finally { auth.data.fill(0); }
  return { home, cwd };
}

/** Isolated preflight checks are deliberately mandatory, not best-effort discovery. */
export async function runIsolatedCodexReview(binary: string, prompt: string, signal: AbortSignal,
  options: Omit<PiReviewRunnerOptions, "thinking"> & { effort?: string }, childEnv: (env: NodeJS.ProcessEnv, root: string) => NodeJS.ProcessEnv) {
  if (Buffer.byteLength(prompt) > REVIEW_LIMITS.inputBytes) throw new ReviewError("history_budget");
  if (signal.aborted) throw new ReviewError("cancelled");
  const timeoutMs = options.timeoutMs ?? REVIEW_LIMITS.timeoutMs;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > REVIEW_LIMITS.timeoutMs) fail();
  const timeout = AbortSignal.timeout(timeoutMs), violation = new AbortController();
  const combined = AbortSignal.any([signal, timeout, violation.signal]);
  const root = realpathSync(mkdtempSync(resolve(tmpdir(), "wanda-review-codex-")));
  let server: CodexServer | undefined, threadId: string | undefined, turnId: string | undefined;
  let answer = "", streamed = "", bytes = 0, toolCalls = 0, denied = 0, otherDenied = 0, complete = false;
  const done = Promise.withResolvers<void>();
  const reject = () => violation.abort();
  const tool = () => { toolCalls++; reject(); };
  const safeItem = (item: unknown) => object(item) && (item.type === "userMessage" || item.type === "reasoning" || item.type === "agentMessage");
  const observe = (s: CodexServer, { id, method, params: p }: EventFrame) => {
    if (id !== undefined) {
      if ([commandMethod, patchMethod, mcpMethod].includes(method)) {
        denied++; s.send({ id, result: decision(method, false) });
      } else {
        otherDenied++; s.send({ id, error: { code: -32601, message: "Disabled in review" } });
      }
      reject(); return;
    }
    if (method === "error" || method.startsWith("mcpServer/") || method.startsWith("hook/") || method.startsWith("rawResponseItem/")) return reject();
    if (method === "turn/started" || method === "turn/completed") {
      if (!object(p.turn) || p.threadId !== threadId || !validId(p.turn.id) || turnId && p.turn.id !== turnId) return reject();
      if (p.turn.items != null && (!Array.isArray(p.turn.items) || !p.turn.items.every(safeItem))) return tool();
      if (method === "turn/completed") {
        if (!turnId || complete || p.turn.status !== "completed" || p.turn.error != null) return reject();
        complete = true; done.resolve();
      }
      return;
    }
    if (!method.startsWith("item/")) return;
    if (!turnId || complete || p.threadId !== threadId || p.turnId !== turnId) return reject();
    if (method === "item/started" || method === "item/completed") {
      if (!safeItem(p.item) || !object(p.item)) return tool();
      if (method === "item/completed" && p.item.type === "agentMessage") {
        if (typeof p.item.text !== "string" || answer || Buffer.byteLength(p.item.text) > REVIEW_LIMITS.outputBytes) return reject();
        answer = p.item.text;
      }
    } else if (method === "item/agentMessage/delta") {
      if (typeof p.delta !== "string" || (bytes += Buffer.byteLength(p.delta)) > REVIEW_LIMITS.outputBytes) return reject();
      streamed += p.delta;
    } else if (!method.startsWith("item/reasoning/")) tool();
  };
  try {
    chmodSync(root, 0o700);
    const env = options.env ?? process.env, { home, cwd } = prepareHome(root, env);
    server = await startServer({ binary, cwd, env: { ...childEnv(env, root), HOME: root, CODEX_HOME: home }, spawn: options.spawn,
      timeoutMs, signal: combined, maxOutput: REVIEW_LIMITS.scanBytes, onFrame: observe,
      onDisconnect: s => { if (server === s) reject(); },
    }, async (s, ready) => {
      const call = { signal: ready, timeoutMs };
      const opened = await s.call("thread/start", { cwd, ephemeral: true, model: options.model || undefined, ...policy("plan"),
        sandbox: "read-only", environments: [], dynamicTools: [], developerInstructions: "No tools. Return the requested JSON only. Use null for an absent topic." }, call);
      if (!object(opened) || !object(opened.thread) || !validId(opened.thread.id) || opened.thread.ephemeral !== true ||
          !Array.isArray(opened.thread.environments) || opened.thread.environments.length || opened.approvalPolicy !== "untrusted" ||
          opened.approvalsReviewer !== "user" || !object(opened.sandbox) || opened.sandbox.type !== "readOnly" || opened.sandbox.networkAccess !== false) fail();
      threadId = opened.thread.id;
      const mcp = await s.call("mcpServerStatus/list", { threadId }, call);
      if (!object(mcp) || !Array.isArray(mcp.data) || mcp.data.length || mcp.nextCursor != null) fail();
      const hooks = await s.call("hooks/list", { threadId }, call);
      if (!object(hooks) || !Array.isArray(hooks.data) || hooks.data.length !== 1 || !object(hooks.data[0]) ||
          !Array.isArray(hooks.data[0].hooks) || hooks.data[0].hooks.length || !Array.isArray(hooks.data[0].errors) || hooks.data[0].errors.length) fail();
      const result = await s.call("skills/list", { cwds: [cwd] }, call);
      if (!object(result) || !Array.isArray(result.data) || result.data.length !== 1 || !object(result.data[0]) ||
          !Array.isArray(result.data[0].skills) || result.data[0].skills.length || !Array.isArray(result.data[0].errors) || result.data[0].errors.length) fail();
    });
    // No retry beyond this point, even if the write or acknowledgment is ambiguous.
    const call = { signal: combined, timeoutMs };
    await server.call("turn/start", { threadId, input: [{ type: "text", text: prompt, text_elements: [] }], outputSchema,
      model: options.model || undefined, effort: options.effort || undefined, environments: [], ...policy("plan"), sandboxPolicy: sandboxPolicy("plan") }, call, result => {
      if (!object(result) || !object(result.turn) || !validId(result.turn.id) || result.turn.status !== "inProgress" ||
          result.turn.items != null && (!Array.isArray(result.turn.items) || !result.turn.items.every(safeItem))) fail();
      turnId = result.turn.id;
    });
    combined.throwIfAborted();
    await Promise.race([done.promise, new Promise<void>(resolve => combined.addEventListener("abort", () => resolve(), { once: true }))]);
    combined.throwIfAborted();
    await server.call("thread/unsubscribe", { threadId }, call);
    combined.throwIfAborted();
    if (answer && streamed && answer !== streamed) fail();
    const output: unknown = JSON.parse(answer || streamed);
    if (!object(output) || !Array.isArray(output.proposals)) fail();
    for (const p of output.proposals) if (object(p) && p.topic === null) delete p.topic;
    return JSON.stringify(output);
  } catch {
    throw new ReviewError(signal.aborted ? "cancelled" : timeout.aborted ? "timeout" : "model_failed");
  } finally {
    let cleanup = false;
    try { await server?.close(); cleanup = true; }
    catch { fail(); }
    finally {
      rmSync(root, { recursive: true, force: true });
      options.evidence?.({ mode: "no-tools", stage: "close", planAdvertised: false, mcpServers: 0, permissionRequestsDenied: denied,
        otherRequestsDenied: otherDenied, toolCallsObserved: toolCalls, outputBytes: Buffer.byteLength(answer || streamed), stderrBytes: server?.stderrBytes ?? 0,
        exitCode: server?.exitCode ?? null, exitSignal: server?.exitSignal ?? null, cleanup, aborted: combined.aborted, nativeProbeWritten: false });
    }
  }
}
