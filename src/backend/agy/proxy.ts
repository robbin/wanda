import { spawn } from "node:child_process";
import { executorFailure, isRelayedToolUpdate } from "./quirks.js";
import { attachBrainMcp, buildBrainMcp, type StdioMcpServer } from "../brain-mcp.js";
import { homedir } from "node:os";
import { dirname } from "node:path";
import { readProfileEnv, resolveProfileLayout } from "../../profiles.js";
import { launchPath, mergeEnv, mergeLaunchEnv, readEnvFileSafe, resolveWandaHome } from "../../env-file.js";
import { decodeRuntimeRouting, loadRuntimeLaunch, resolveRuntimeBotRouting, type LaunchContext } from "../../runtime-routing.js";
import { buildBackendChildEnv } from "../child-environment.js";
import { StringDecoder } from "node:string_decoder";
import type { Readable, Writable } from "node:stream";
import { loadBrainConfig, sanitizeChildEnv, type BrainConfig } from "../../config.js";
import { log, setLogStream } from "../../logger.js";
import { extractSkillNamesFromToolUpdate, recordSkillUsage } from "../../bridge/skills/usage.js";
import { appendHistory, MAX_HISTORY_TEXT_CHARS, type HistoryKind } from "../../bridge/memory/history.js";
import { applySessionInstructions, buildSessionInstructions } from "../../bridge/session/instructions.js";
import { seedSkillManager, snapshotBotSkills, formatSkillDeltaNotice, type SkillSnapshot } from "../../bridge/skills/skills.js";
import { stopProcessGroup } from "../process-group.js";
import { captureProcessFingerprint } from "../../ops/process-fingerprint.js";
import { MAX_FRAME_BYTES } from "./transport.js";
import type { PromptContentBlock, RpcId } from "../types.js";

export { MAX_FRAME_BYTES };
export const MAX_TRACKED_SESSIONS = 512;

/** Keep original whitespace, CRLF and an unterminated final frame. Count wire bytes,
 * including UTF-8 sequences split between chunks, before decoding. */
export async function* ndjsonFrames(input: Readable, limit = MAX_FRAME_BYTES): AsyncGenerator<string> {
  let decoder = new StringDecoder("utf8"), pieces: string[] = [], bytes = 0;
  for await (const chunk of input) {
    const data: Buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    let start = 0;
    while (start < data.length) {
      const newline = data.indexOf(10, start), end = newline < 0 ? data.length : newline + 1;
      bytes += end - start;
      if (bytes > limit) throw new Error("frame_too_large");
      pieces.push(decoder.write(data.subarray(start, end)));
      if (newline >= 0) {
        pieces.push(decoder.end());
        yield pieces.join("");
        decoder = new StringDecoder("utf8"); pieces = []; bytes = 0;
      }
      start = end;
    }
  }
  if (bytes) { pieces.push(decoder.end()); yield pieces.join(""); }
}

/** Single-consumer serial queue: the pump never reads the next frame until this
 * write AND any drain complete. Thus pending output cannot grow without bound. */
export async function writeSerial(output: Writable, data: string | Buffer): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    let written = false, drained = false;
    const cleanup = () => { output.off("error", failed); output.off("close", closed); output.off("drain", drain); };
    const failed = (error: Error) => { cleanup(); reject(error); };
    const closed = () => failed(new Error("pipe_closed"));
    const done = () => { if (written && drained) { cleanup(); resolve(); } };
    const drain = () => { drained = true; done(); };
    output.once("error", failed); output.once("close", closed); output.once("drain", drain);
    if (output.destroyed || output.writableEnded) { closed(); return; }
    try {
      drained = output.write(data, error => {
        // Node emits 'error' after the failed write callback. Keep its listener
        // until that event, even though the caller can already observe rejection.
        if (error) { reject(error); return; }
        written = true; done();
      });
      done();
    } catch (error) { failed(error as Error); }
  });
}
export async function forwardNdjson(input: Readable, output: Writable, transform: (frame: string) => string, onForward?: () => void): Promise<void> {
  for await (const frame of ndjsonFrames(input)) {
    const next = transform(frame);
    if (Buffer.byteLength(next) > MAX_FRAME_BYTES) throw new Error("frame_too_large");
    await writeSerial(output, next);
    onForward?.();
  }
}
async function forwardRaw(input: Readable, output: Writable): Promise<void> {
  for await (const chunk of input) await writeSerial(output, chunk);
}

type ObjectValue = Record<string, unknown>;
function object(value: unknown): ObjectValue | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as ObjectValue : undefined;
}
function rpcId(value: unknown): value is RpcId {
  return typeof value === "string" || typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER;
}
function parse(frame: string): ObjectValue | undefined { try { return object(JSON.parse(frame)); } catch { return; } }
function boundedSet<K, V>(map: Map<K, V>, key: K, value: V): void {
  map.delete(key); map.set(key, value);
  if (map.size > MAX_TRACKED_SESSIONS) map.delete(map.keys().next().value!);
}
interface Session { cwd: string; instructionsPending: boolean; skillSnapshot?: SkillSnapshot }
interface PendingSession { cwd: string; sessionId?: string; restore: boolean }
interface ActivePrompt { sessionId: string; cwd: string; text: string; usedSkills: Set<string>; hadToolFailure: boolean }

/** Pure protocol interception apart from best-effort shared-brain file operations.
 * Never creates an ACP client, handles permissions, or opens Telegram state. */
export class AcpProxy {
  private readonly sessions = new Map<string, Session>();
  private readonly pending = new Map<RpcId, PendingSession>();
  private readonly prompts = new Map<RpcId, ActivePrompt>();
  private readonly current = new Map<string, RpcId>();
  private readonly brain;
  private readonly brainMcp?: StdioMcpServer;
  constructor(private readonly config: BrainConfig) {
    this.brain = { knowledgeRoot: config.knowledgeRoot, knowledgeSkills: config.knowledgeSkills, wandaHome: config.wandaHome,
      sharedContextEnabled: config.sharedContextEnabled, rosterEnabled: config.rosterEnabled, defaultCwd: config.defaultCwd,
      allowedRoots: config.allowedCwdRoots, stateFile: config.stateFile, historyArchiveEnabled: config.historyArchiveEnabled };
    this.brainMcp = buildBrainMcp(config);
  }
  private archive(sessionId: string, cwd: string, role: "user" | "assistant", text: string, kind: HistoryKind): void {
    appendHistory(this.brain, { sessionId, cwd, role, text, kind, origin: "interactive", chatKey: this.config.proxySource });
  }
  private finish(id: RpcId, partial: boolean): void {
    const prompt = this.prompts.get(id);
    if (!prompt) return;
    this.prompts.delete(id);
    if (this.current.get(prompt.sessionId) === id) this.current.delete(prompt.sessionId);
    try { recordSkillUsage(this.brain, { skills: [...prompt.usedSkills], channel: "acp", waitForLock: false, hadFailure: partial || prompt.hadToolFailure }); }
    catch { /* Never interfere with protocol forwarding. */ }
    if (this.config.historyArchiveEnabled && prompt.text.trim()) this.archive(prompt.sessionId, prompt.cwd, "assistant", prompt.text, partial ? "partial" : "message");
  }
  // The stdio pump defers commit until write+drain succeed; pure interception callers
  // treat the returned frame as forwarded. No per-request snapshot queue is retained.
  upstream = (frame: string, onForward: (commit: () => void) => void = commit => commit()): string => {
    const message = parse(frame), params = object(message?.params);
    if (!message || message.jsonrpc !== "2.0" || !params || "result" in message || "error" in message) return frame;
    const id = message.id, sessionId = params.sessionId;
    if ((message.method === "session/new" || message.method === "session/load" || message.method === "session/resume") && rpcId(id)) {
      if (typeof params.cwd === "string" && (message.method === "session/new" || typeof sessionId === "string")) {
        const mounted = attachBrainMcp(params, this.brainMcp);
        if (mounted !== params) {
          const next = JSON.stringify({ ...message, params: mounted }) + (frame.endsWith("\r\n") ? "\r\n" : frame.endsWith("\n") ? "\n" : "");
          if (Buffer.byteLength(next) <= MAX_FRAME_BYTES) frame = next;
          else log("mcp_mount_unavailable"); // Keep normal session setup, never retry/replay it.
        }
        boundedSet(this.pending, id, { cwd: params.cwd, restore: message.method !== "session/new",
          sessionId: typeof sessionId === "string" ? sessionId : undefined });
      }
    }
    if (typeof sessionId !== "string") return frame;
    if (message.method === "session/close") {
      this.sessions.delete(sessionId);
      for (const [key, pending] of this.pending) if (pending.sessionId === sessionId) this.pending.delete(key);
      for (const [key, prompt] of this.prompts) if (prompt.sessionId === sessionId) this.finish(key, true);
      return frame;
    }
    if (message.method !== "session/prompt") return frame;
    const session = this.sessions.get(sessionId), content = params.prompt;
    if (!session || !(typeof content === "string" || Array.isArray(content))) return frame;
    // Malformed content is left to the upstream implementation, not repaired here.
    if (Array.isArray(content) && !content.every(block => object(block) &&
      (block.type !== "text" || typeof block.text === "string"))) return frame;
    const text = typeof content === "string" ? content : content.filter(b => b.type === "text").map(b => b.text).join("\n");
    if (text.trim().startsWith("/") || text.trim().startsWith("[System Auto-Recovery]")) return frame;
    const rawUserText = typeof content === "string" ? content : content.map(b =>
      b.type === "text" ? b.text : b.type === "image" ? "[image]" : "[attachment]").join("\n");
    let forwarded = frame;
    const currentSkills = snapshotBotSkills(this.brain), previousSkills = session.skillSnapshot;
    let instructionText: string | undefined;
    if (session.instructionsPending) {
      const instructions = buildSessionInstructions({ ...this.brain, sessionCwd: session.cwd, firstUserText: text, channel: "acp" });
      if (instructions.customSkipped) log("bot_instructions_skipped");
      if (instructions.sharedUserSkipped) log("shared_user_skipped");
      if (instructions.sharedUserTruncated) log("shared_user_truncated");
      if (instructions.memorySkipped) log("memory_skipped");
      if (instructions.memoryTruncated) log("memory_truncated");
      if (instructions.topicMemorySkipped) log("topic_memory_skipped");
      instructionText = instructions.text;
    } else if (previousSkills && currentSkills) instructionText = formatSkillDeltaNotice(previousSkills, currentSkills);
    if (instructionText) {
      const prompt = applySessionInstructions(content as string | PromptContentBlock[], instructionText);
      forwarded = JSON.stringify({ ...message, params: { ...params, prompt } }) + (frame.endsWith("\r\n") ? "\r\n" : frame.endsWith("\n") ? "\n" : "");
      if (Buffer.byteLength(forwarded) > MAX_FRAME_BYTES) throw new Error("frame_too_large");
    }
    onForward(() => {
      if (this.sessions.get(sessionId) !== session) return;
      session.instructionsPending = false;
      if (currentSkills && session.skillSnapshot === previousSkills) session.skillSnapshot = currentSkills;
    });
    if (this.config.historyArchiveEnabled) this.archive(sessionId, session.cwd, "user", rawUserText, "message");
    if (rpcId(id)) {
      if (this.prompts.has(id)) this.finish(id, true);
      if (this.prompts.size >= MAX_TRACKED_SESSIONS) this.finish(this.prompts.keys().next().value!, true);
      this.prompts.set(id, { sessionId, cwd: session.cwd, text: "", usedSkills: new Set(), hadToolFailure: false });
      boundedSet(this.current, sessionId, id);
    }
    return forwarded;
  };
  downstream = (frame: string): string => {
    const message = parse(frame);
    if (!message) return frame;
    const params = object(message.params);
    if (message.method === "session/update" && typeof params?.sessionId === "string") {
      const id = this.current.get(params.sessionId), update = object(params.update), content = object(update?.content);
      const prompt = id === undefined ? undefined : this.prompts.get(id);
      if (prompt && update && !isRelayedToolUpdate(update) && (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update")) {
        for (const name of extractSkillNamesFromToolUpdate(this.config.defaultCwd, update, this.config.allowedCwdRoots, this.config.knowledgeRoot))
          if (prompt.usedSkills.size < 64) prompt.usedSkills.add(name);
        prompt.hadToolFailure ||= update.status === "failed";
      }
      // Preserve the history-disabled privacy boundary: do not capture assistant text.
      if (this.config.historyArchiveEnabled && prompt && update?.sessionUpdate === "agent_message_chunk" && content?.type === "text" && typeof content.text === "string") {
        // Two UTF-16 code units per Unicode character, plus a small truncation margin.
        const remaining = MAX_HISTORY_TEXT_CHARS * 2 + 128 - prompt.text.length;
        if (remaining > 0) prompt.text += content.text.slice(0, remaining);
      }
    }
    if (message.method === undefined && rpcId(message.id) && ("result" in message || "error" in message)) {
      const result = object(message.result), pending = this.pending.get(message.id);
      if (pending) {
        this.pending.delete(message.id);
        // load/resume may return {}; the requested id remains authoritative.
        const sessionId = pending.restore ? pending.sessionId : result?.sessionId;
        if (!("error" in message) && result && typeof sessionId === "string") {
          boundedSet(this.sessions, sessionId, { cwd: pending.cwd, instructionsPending: !pending.restore,
            skillSnapshot: pending.restore ? snapshotBotSkills(this.brain) : undefined });
        }
      }
      const prompt = this.prompts.get(message.id);
      this.finish(message.id, "error" in message || result?.stopReason === "cancelled" ||
        (result?.stopReason === "end_turn" && !!prompt && executorFailure(prompt.text) !== undefined));
    }
    return frame;
  };
}

function resolveProxyInvocation(args: string[], env: NodeJS.ProcessEnv, runtimeLaunch?: LaunchContext) {
  let envFile = env.WANDA_ENV_FILE?.trim() || env.AGY_BOT_ENV_FILE?.trim();
  const profile = env.WANDA_PROFILE?.trim() || env.WANDA_BOT?.trim() || undefined;
  const forwardArgs: string[] = [];
  let acp = false;
  for (let i = 0; i < args.length; i++) {
    // End of Wanda options: preserve the delimiter and all following literal agy arguments.
    if (args[i] === "--") { forwardArgs.push(...args.slice(i)); break; }
    const arg = args[i]!;
    if (arg === "acp") acp = true;
    if (arg !== "--env-file" && !arg.startsWith("--env-file=")) { forwardArgs.push(arg); continue; }
    const path = arg === "--env-file" ? args[++i] : arg.slice("--env-file=".length);
    if (!path || path.startsWith("--")) throw new Error("Missing --env-file path");
    envFile = path;
  }
  const baseDir = process.cwd(), home = homedir();
  if (acp && runtimeLaunch) return { acp, forwardArgs, launch: runtimeLaunch };
  if (acp && !profile && !envFile) {
    const route = decodeRuntimeRouting(env.WANDA_RUNTIME_ROUTE);
    if (route?.kind === "unresolved") throw new Error("Runtime Bot unbound; specify -p <name> or --env-file <path>.");
    if (route) return { acp, forwardArgs, launch: loadRuntimeLaunch(route, env, home) };
  }
  if (acp && profile && !envFile) envFile = resolveProfileLayout(resolveWandaHome(env), profile).envFile;
  const resolvedEnvFile = envFile ? launchPath(envFile, baseDir, home) : undefined;
  const fileEnv = resolvedEnvFile && (profile
    ? readProfileEnv({ profileDir: dirname(resolvedEnvFile), envFile: resolvedEnvFile })
    : readEnvFileSafe(resolvedEnvFile, false));
  const launch: LaunchContext = {
    env: acp ? mergeLaunchEnv(env, fileEnv || {}, baseDir, home) : mergeEnv(env, fileEnv || {}),
    baseDir, home, proxy: true,
    source: resolvedEnvFile && fileEnv ? { profile, envFile: resolvedEnvFile, fileEnv } : undefined,
  };
  return { acp, forwardArgs, launch };
}

export function parseProxyArgs(args: string[], env: NodeJS.ProcessEnv = process.env): { forwardArgs: string[]; mergedEnv: NodeJS.ProcessEnv } {
  const { forwardArgs, launch } = resolveProxyInvocation(args, env);
  return { forwardArgs, mergedEnv: launch.env };
}
export interface ProxyExit { code: number | null; signal: NodeJS.Signals | null }

/** CLI lifecycle kept injectable through args/env; all protocol logic is above. */
export async function runProxy(args: string[], env: NodeJS.ProcessEnv = process.env, runtimeLaunch?: LaunchContext): Promise<ProxyExit> {
  // Before config loading, seeding or any operation capable of logging.
  setLogStream("stderr");
  const { forwardArgs, acp, launch } = resolveProxyInvocation(args, env, runtimeLaunch);
  const mergedEnv = launch.env;
  const config = acp ? loadBrainConfig(mergedEnv, launch.home) : undefined;
  const binary = config?.agyBinary ?? mergedEnv.AGY_BINARY ?? "agy";
  if (!binary) throw new Error("Invalid AGY_BINARY");
  if (config?.autoSeedSkillManager) {
    try { seedSkillManager({ ...config, allowedRoots: config.allowedCwdRoots }); }
    catch { log("skill_seed_failed"); }
  }
  const childEnv = config ? buildBackendChildEnv(mergedEnv, resolveRuntimeBotRouting(config, launch)) : sanitizeChildEnv(mergedEnv);
  const child = spawn(binary, forwardArgs, { detached: acp, stdio: acp ? ["pipe", "pipe", "pipe"] : "inherit", env: childEnv });
  const expectedStartTime = captureProcessFingerprint(child.pid)?.startTime;
  let stopping = false, failed = false, requestedSignal: NodeJS.Signals | null = null;
  let cleanup: Promise<void> | undefined;
  const stop = () => {
    if (cleanup) return cleanup;
    stopping = true;
    child.stdin?.end();
    cleanup = stopProcessGroup(child.pid, { expectedStartTime }).catch(() => { failed = true; log("backend_reset"); });
    return cleanup;
  };
  const signal = (sig: NodeJS.Signals) => {
    requestedSignal = sig;
    if (acp) void stop();
    else child.kill(sig);
  };
  const interrupt = () => signal("SIGINT"), terminate = () => signal("SIGTERM");
  process.on("SIGINT", interrupt); process.on("SIGTERM", terminate);
  const exited = new Promise<ProxyExit>(resolve => {
    child.once("error", () => { failed = true; resolve({ code: 1, signal: null }); });
    child.once("exit", (code, sig) => resolve({ code, signal: sig }));
  });
  // Permanent error handlers also cover EPIPE between writes and during shutdown.
  const pipeError = () => { if (!stopping) { failed = true; void stop(); } };
  if (!acp) {
    try { const result = await exited; return requestedSignal ? { code: null, signal: requestedSignal } : result; }
    finally { process.off("SIGINT", interrupt); process.off("SIGTERM", terminate); }
  }
  const proxy = new AcpProxy(config!);
  child.stdin!.on("error", pipeError);
  process.stdout.on("error", pipeError); process.stderr.on("error", pipeError);
  const guard = async (task: Promise<void>, ignoreDuringStop = false) => {
    try { await task; }
    catch { if (!ignoreDuringStop || !stopping) { failed = true; void stop(); } }
  };
  // Observe EOF independently of the input writer: a blocked child stdin must
  // not prevent shutdown while the final parent frame is waiting for drain.
  const inputEnded = () => { void stop(); };
  process.stdin.once("end", inputEnded); process.stdin.once("close", inputEnded);
  let commitUpstream: (() => void) | undefined;
  const input = guard(forwardNdjson(process.stdin, child.stdin!, frame => {
    commitUpstream = undefined;
    return proxy.upstream(frame, commit => { commitUpstream = commit; });
  }, () => { commitUpstream?.(); commitUpstream = undefined; }).then(() => stop()), true);
  const output = guard(forwardNdjson(child.stdout!, process.stdout, proxy.downstream));
  const errors = guard(forwardRaw(child.stderr!, process.stderr));
  try {
    const result = await exited;
    // Also reap orphan workers when the leader exits on its own; they may hold pipes open.
    await stop();
    process.stdin.destroy();
    await Promise.all([input, output, errors]);
    return failed ? { code: 1, signal: null } : requestedSignal ? { code: null, signal: requestedSignal } : result;
  } finally {
    process.off("SIGINT", interrupt); process.off("SIGTERM", terminate);
    process.stdin.off("end", inputEnded); process.stdin.off("close", inputEnded);
    process.stdout.off("error", pipeError); process.stderr.off("error", pipeError);
  }
}
