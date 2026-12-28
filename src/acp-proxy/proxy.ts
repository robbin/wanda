import { spawn } from "node:child_process";
import { parseProxyOptions, ProxyArgumentError } from "./args.js";
import { executorFailure, isRelayedToolUpdate } from "../backend/agy/quirks.js";
import { PromptCommandRegistry, PromptCommandSnapshot } from "../backend/agy/prompt-sanitize.js";
import { attachBrainMcp, buildBrainMcp, type StdioMcpServer } from "../backend/brain-mcp.js";
import { homedir } from "node:os";
import { dirname } from "node:path";
import { readProfileEnv, rememberSensitive, resolveProfileLayout } from "../profiles.js";
import { launchPath, mergeEnv, mergeLaunchEnv, readEnvFileSafe, resolveWandaHome } from "../env-file.js";
import { decodeRuntimeRouting, loadRuntimeLaunch, resolveRuntimeBotRouting, type LaunchContext } from "../runtime-routing.js";
import { buildBackendChildEnv, sanitizeChildEnv } from "../backend/child-environment.js";
import type { Readable, Writable } from "node:stream";
import { loadBrainConfig, type BrainConfig } from "../config.js";
import { log, registerSecret, setLogStream } from "../logger.js";
import { extractSkillNamesFromToolUpdate, recordSkillUsage } from "../bridge/skills/usage.js";
import { appendHistory, MAX_HISTORY_TEXT_CHARS, type HistoryKind } from "../bridge/memory/history.js";
import { applySessionInstructions, buildSessionInstructions } from "../bridge/session/instructions.js";
import { seedSkillManager, snapshotBotSkills, formatSkillDeltaNotice, type SkillSnapshot } from "../bridge/skills/skills.js";
import { stopProcessGroup } from "../backend/process-group.js";
import { captureProcessFingerprint } from "../core/process-fingerprint.js";
import { MAX_FRAME_BYTES, ndjsonFrames, writeSerial } from "../core/ndjson.js";
import type { PromptContentBlock, RpcId } from "../backend/types.js";

export { MAX_FRAME_BYTES, ndjsonFrames, writeSerial };
export const MAX_TRACKED_SESSIONS = 512;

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
// Bound retained strings as well as map sizes. Never truncate a correlation key.
function sessionKey(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256;
}
function rpcId(value: unknown): value is RpcId {
  return typeof value === "string" ? value.length <= 256 : Number.isSafeInteger(value);
}
function parse(frame: string): ObjectValue | undefined { try { return object(JSON.parse(frame)); } catch { return; } }
function boundedSet<K, V>(map: Map<K, V>, key: K, value: V): void {
  map.delete(key); map.set(key, value);
  if (map.size > MAX_TRACKED_SESSIONS) map.delete(map.keys().next().value!);
}
interface Session { cwd: string; instructionsPending: boolean; instructionsRevision: number; skillSnapshot?: SkillSnapshot }
interface PendingSession { cwd: string; sessionId?: string; restore: boolean; commands?: PromptCommandSnapshot }
interface ActivePrompt { sessionId: string; cwd: string; text: string; usedSkills: Set<string>; hadToolFailure: boolean }

/** Pure protocol interception apart from best-effort shared-brain file operations.
 * Never creates an ACP client, handles permissions, or opens Telegram state. */
export class AcpProxy {
  private readonly sessions = new Map<string, Session>();
  private readonly pending = new Map<RpcId, PendingSession>();
  private readonly prompts = new Map<RpcId, ActivePrompt>();
  private readonly compacts = new Map<RpcId, { sessionId: string; session: Session; forwarded: boolean; responseOk?: boolean }>();
  private readonly current = new Map<string, RpcId>();
  private readonly brain;
  private readonly brainMcp?: StdioMcpServer;
  private readonly generic: boolean;
  private readonly promptCommands?: PromptCommandRegistry;
  constructor(private readonly config: BrainConfig, options?: { target?: "agy" | "generic" }) {
    this.generic = options?.target === "generic";
    if (!this.generic) this.promptCommands = new PromptCommandRegistry();
    this.brain = { knowledgeRoot: config.knowledgeRoot, knowledgeSkills: config.knowledgeSkills, wandaHome: config.wandaHome,
      sharedContextEnabled: config.sharedContextEnabled, rosterEnabled: config.rosterEnabled, defaultCwd: config.defaultCwd,
      allowedRoots: config.allowedCwdRoots, stateFile: config.stateFile, historyArchiveEnabled: config.historyArchiveEnabled };
    this.brainMcp = buildBrainMcp({ ...config, cronTools: "none" });
  }
  private archive(sessionId: string, cwd: string, role: "user" | "assistant", text: string, kind: HistoryKind): void {
    appendHistory(this.brain, { sessionId, cwd, role, text, kind, origin: "interactive", chatKey: this.config.proxySource });
  }
  private finish(id: RpcId, partial: boolean): void {
    const prompt = this.prompts.get(id);
    if (!prompt) return;
    this.prompts.delete(id);
    if (this.current.get(prompt.sessionId) === id) {
      // A steer can finish before its parent. Scan the bounded map in insertion order only on completion.
      let previous: RpcId | undefined;
      for (const [key, active] of this.prompts) if (active.sessionId === prompt.sessionId) previous = key;
      if (previous === undefined) this.current.delete(prompt.sessionId);
      else this.current.set(prompt.sessionId, previous);
    }
    try { recordSkillUsage(this.brain, { skills: [...prompt.usedSkills], channel: "acp", hadFailure: partial || prompt.hadToolFailure }); }
    catch { /* Never interfere with protocol forwarding. */ }
    if (this.config.historyArchiveEnabled && prompt.text.trim()) this.archive(prompt.sessionId, prompt.cwd, "assistant", prompt.text, partial ? "partial" : "message");
  }
  private finishSessionPrompts(sessionId: string): void {
    for (const [id, prompt] of this.prompts) if (prompt.sessionId === sessionId) this.finish(id, true);
  }
  private clearRpcId(id: RpcId): void {
    this.pending.delete(id);
    this.compacts.delete(id);
    this.finish(id, true);
  }
  private clearSessionCompacts(sessionId: string): void {
    for (const [id, entry] of this.compacts) if (entry.sessionId === sessionId) this.compacts.delete(id);
  }
  // The downstream response can arrive before the upstream write drains.
  private tryCommitCompact(id: RpcId): void {
    const entry = this.compacts.get(id);
    if (!entry) return;
    if (entry.responseOk === false) { this.compacts.delete(id); return; }
    if (!entry.forwarded || !entry.responseOk) return;
    this.compacts.delete(id);
    if (this.sessions.get(entry.sessionId) === entry.session) {
      entry.session.instructionsPending = true;
      entry.session.instructionsRevision++;
    }
  }
  // The stdio pump defers commit until write+drain succeed; pure interception callers
  // treat the returned frame as forwarded. No per-request snapshot queue is retained.
  upstream = (frame: string, onForward: (commit: () => void) => void = commit => commit()): string => {
    const message = parse(frame), params = object(message?.params);
    if (!message || message.jsonrpc !== "2.0" || typeof message.method !== "string" || "result" in message || "error" in message) return frame;
    const id = message.id, sessionId = params?.sessionId;
    if (message.method === "session/new" || message.method === "session/load" || message.method === "session/resume") {
      if (rpcId(id) && params && typeof params.cwd === "string" && params.cwd.length > 0 && params.cwd.length <= 2048 &&
          (message.method === "session/new" && sessionId === undefined || sessionKey(sessionId))) {
        this.clearRpcId(id);
        // Only resume permits omission. Never repair malformed arrays or rewrite a failed mount.
        const candidate = this.generic && message.method === "session/resume" && this.brainMcp && params.mcpServers === undefined
          ? { ...params, mcpServers: [] } : params;
        const mounted = attachBrainMcp(candidate, this.brainMcp);
        if (mounted !== candidate) {
          const next = JSON.stringify({ ...message, params: mounted }) + (frame.endsWith("\r\n") ? "\r\n" : frame.endsWith("\n") ? "\n" : "");
          if (Buffer.byteLength(next) <= MAX_FRAME_BYTES) frame = next;
          else log("mcp_mount_unavailable"); // Keep normal session setup, never retry/replay it.
        }
        boundedSet(this.pending, id, { cwd: params.cwd, restore: message.method !== "session/new",
          sessionId: typeof sessionId === "string" ? sessionId : undefined });
      }
      return frame;
    }
    if (message.method !== "session/prompt" && message.method !== "session/close") {
      // Even an untracked request takes ownership of its response ID.
      if (rpcId(id) && (message.params === undefined || params || Array.isArray(message.params))) this.clearRpcId(id);
      return frame;
    }
    if (!params || !sessionKey(sessionId)) return frame;
    if (message.method === "session/close") {
      if (rpcId(id)) this.clearRpcId(id);
      this.clearSessionCompacts(sessionId);
      this.sessions.delete(sessionId);
      this.promptCommands?.delete(sessionId);
      for (const [key, pending] of this.pending) if (pending.sessionId === sessionId) this.pending.delete(key);
      this.finishSessionPrompts(sessionId);
      return frame;
    }
    if (!rpcId(id)) return frame;
    const content = params.prompt;
    if (!(typeof content === "string" || Array.isArray(content))) return frame;
    // Malformed content is left to the upstream implementation, not repaired here.
    if (Array.isArray(content) && (!content.length || !content.every(block => object(block) &&
      typeof block.type === "string" && (block.type !== "text" || typeof block.text === "string")))) return frame;
    this.clearRpcId(id);
    const session = this.sessions.get(sessionId);
    if (!session) return frame;
    const text = typeof content === "string" ? content : content.filter(b => b.type === "text").map(b => b.text).join("\n");
    const trimmed = text.trim();
    if (/^\/compact(?:\s|$)/i.test(trimmed)) {
      const entry = { sessionId, session, forwarded: false };
      boundedSet(this.compacts, id, entry);
      onForward(() => {
        if (this.compacts.get(id) !== entry) return;
        entry.forwarded = true;
        this.tryCommitCompact(id);
      });
      return frame;
    }
    if (trimmed.startsWith("/") || (!this.generic && trimmed.startsWith("[System Auto-Recovery]"))) return frame;
    // Only the first text block can carry a host history prefix. Archive the unmodified content.
    const commands = this.promptCommands;
    const first = Array.isArray(content) ? content.findIndex(block => block.type === "text") : -1;
    const firstText = first < 0 ? undefined : content[first];
    let prompt = content;
    if (commands && typeof content === "string") prompt = commands.sanitizeChatHistory(sessionId, content);
    else if (commands && firstText && Array.isArray(content)) {
      const sanitized = commands.sanitizeChatHistory(sessionId, firstText.text);
      if (sanitized !== firstText.text) {
        const blocks = content.slice();
        blocks[first] = { ...firstText, text: sanitized };
        prompt = blocks;
      }
    }
    const rawUserText = typeof content === "string" ? content : content.map(b =>
      b.type === "text" ? b.text : b.type === "image" ? "[image]" : "[attachment]").join("\n");
    const injectFull = session.instructionsPending, injectRevision = session.instructionsRevision;
    const previousSkills = session.skillSnapshot;
    let currentSkills: SkillSnapshot | undefined;
    let instructionText: string | undefined;
    if (injectFull) {
      const instructions = buildSessionInstructions({ ...this.brain, sessionCwd: session.cwd, firstUserText: text, channel: "acp", indexLocalSkills: this.generic, captureSkillSnapshot: true });
      currentSkills = instructions.skillSnapshot;
      if (instructions.customSkipped) log("bot_instructions_skipped");
      if (instructions.sharedUserSkipped) log("shared_user_skipped");
      if (instructions.sharedUserTruncated) log("shared_user_truncated");
      if (instructions.memorySkipped) log("memory_skipped");
      if (instructions.memoryTruncated) log("memory_truncated");
      if (instructions.topicMemorySkipped) log("topic_memory_skipped");
      if (instructions.knowledgeIndexSkipped) log("knowledge_index_skipped");
      instructionText = instructions.text;
    } else currentSkills = snapshotBotSkills(this.brain);
    const delta = previousSkills && currentSkills && formatSkillDeltaNotice(previousSkills, currentSkills);
    if (delta) instructionText = instructionText ? instructionText + "\n\n" + delta : delta;
    if (instructionText) {
      instructionText = commands?.sanitize(sessionId, instructionText) ?? instructionText;
      prompt = firstText && ("annotations" in firstText || "_meta" in firstText)
        ? [{ type: "text", text: instructionText }, ...prompt]
        : applySessionInstructions(prompt as string | PromptContentBlock[], instructionText);
    }
    let forwarded = frame;
    if (prompt !== content) {
      forwarded = JSON.stringify({ ...message, params: { ...params, prompt } }) + (frame.endsWith("\r\n") ? "\r\n" : frame.endsWith("\n") ? "\n" : "");
      if (Buffer.byteLength(forwarded) > MAX_FRAME_BYTES) throw new Error("frame_too_large");
    }
    onForward(() => {
      if (this.sessions.get(sessionId) !== session) return;
      const sameRevision = session.instructionsRevision === injectRevision;
      if (injectFull && sameRevision) session.instructionsPending = false;
      if (currentSkills && session.skillSnapshot === previousSkills && (!injectFull || sameRevision)) session.skillSnapshot = currentSkills;
    });
    if (this.config.historyArchiveEnabled) this.archive(sessionId, session.cwd, "user", rawUserText, "message");
    if (this.prompts.size >= MAX_TRACKED_SESSIONS) this.finish(this.prompts.keys().next().value!, true);
    this.prompts.set(id, { sessionId, cwd: session.cwd, text: "", usedSkills: new Set(), hadToolFailure: false });
    boundedSet(this.current, sessionId, id);
    return forwarded;
  };
  downstream = (frame: string): string => {
    const message = parse(frame);
    if (message?.jsonrpc !== "2.0") return frame;
    const params = object(message.params);
    if (message.method === "session/update" && sessionKey(params?.sessionId)) {
      const update = object(params.update);
      // A failed restore must leave the live command table intact. Stage only bounded names, never replay payloads.
      const advertisement = this.promptCommands && update?.sessionUpdate === "available_commands_update" ? update.availableCommands : undefined;
      if (this.pending.size) for (const pending of this.pending.values()) {
        if (!pending.restore || pending.sessionId !== params.sessionId) continue;
        if (Array.isArray(advertisement)) pending.commands = new PromptCommandSnapshot(advertisement);
        return frame;
      }
      if (advertisement !== undefined) this.promptCommands?.observe(params.sessionId, advertisement);
      const id = this.current.get(params.sessionId), content = object(update?.content);
      const prompt = id === undefined ? undefined : this.prompts.get(id);
      if (prompt && update && (this.generic || !isRelayedToolUpdate(update)) && (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update")) {
        for (const name of extractSkillNamesFromToolUpdate(this.config.defaultCwd, update, this.config.allowedCwdRoots, this.config.knowledgeRoot,
          this.generic ? prompt.cwd : undefined))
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
      const compact = this.compacts.get(message.id);
      if (compact) {
        compact.responseOk = !("error" in message) && result?.stopReason === "end_turn";
        this.tryCommitCompact(message.id);
        return frame;
      }
      if (pending) {
        this.pending.delete(message.id);
        // load/resume may return {}; the requested id remains authoritative.
        const sessionId = pending.restore ? pending.sessionId : result?.sessionId;
        if (!("error" in message) && result && sessionKey(sessionId)) {
          if (pending.restore) {
            this.clearSessionCompacts(sessionId);
            this.finishSessionPrompts(sessionId);
            if (pending.commands) this.promptCommands?.observe(sessionId, pending.commands);
          }
          boundedSet(this.sessions, sessionId, { cwd: pending.cwd, instructionsPending: !pending.restore, instructionsRevision: 0,
            skillSnapshot: pending.restore ? snapshotBotSkills(this.brain) : undefined });
        }
      }
      const prompt = this.prompts.get(message.id);
      this.finish(message.id, "error" in message || result?.stopReason === "cancelled" ||
        (this.generic ? result?.stopReason === "max_tokens" || result?.stopReason === "max_turn_requests"
          : result?.stopReason === "end_turn" && !!prompt && executorFailure(prompt.text) !== undefined));
    }
    return frame;
  };
}

function resolveProxyInvocation(args: string[], env: NodeJS.ProcessEnv, runtimeLaunch?: LaunchContext) {
  const options = parseProxyOptions(args), { acp } = options;
  const profile = env.WANDA_PROFILE?.trim() || env.WANDA_BOT?.trim() || undefined;
  if (options.mode === "generic" && profile && options.envFile)
    throw new ProxyArgumentError("Profile selection cannot be combined with --env-file.");
  let envFile = options.envFile || env.WANDA_ENV_FILE?.trim() || env.AGY_BOT_ENV_FILE?.trim();
  const baseDir = process.cwd(), home = homedir();
  if (acp && runtimeLaunch) return { ...options, launch: runtimeLaunch };
  if (acp && !profile && !envFile) {
    const route = decodeRuntimeRouting(env.WANDA_RUNTIME_ROUTE);
    if (route?.kind === "unresolved") throw new Error("Runtime Bot unbound; specify -p <name> or --env-file <path>.");
    if (route) return { ...options, launch: loadRuntimeLaunch(route, env, home) };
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
  return { ...options, launch };
}

export function parseProxyArgs(args: string[], env: NodeJS.ProcessEnv = process.env): { forwardArgs: string[]; mergedEnv: NodeJS.ProcessEnv } {
  const { forwardArgs, launch } = resolveProxyInvocation(args, env);
  return { forwardArgs, mergedEnv: launch.env };
}
export interface ProxyExit { code: number | null; signal: NodeJS.Signals | null }

function reportSpawnFailure(error: unknown): ProxyExit {
  const code = (error as NodeJS.ErrnoException)?.code;
  const reason = code && /^(ENOENT|EACCES|EPERM|ENOEXEC|E2BIG|EMFILE|ENFILE|ENOMEM|EAGAIN|ENOTDIR)$/.test(code) ? code : "unknown";
  process.stderr.write("acp-proxy: spawn failed (" + reason + ")\n");
  return { code: 1, signal: null };
}

/** CLI lifecycle kept injectable through args/env; all protocol logic is above. */
export async function runProxy(args: string[], env: NodeJS.ProcessEnv = process.env, runtimeLaunch?: LaunchContext): Promise<ProxyExit> {
  // Before config loading, seeding or any operation capable of logging.
  setLogStream("stderr");
  const invocation = resolveProxyInvocation(args, env, runtimeLaunch);
  const { forwardArgs, acp, launch, mode } = invocation;
  const mergedEnv = launch.env;
  if (acp) {
    const secrets = new Set<string>();
    rememberSensitive(mergedEnv, secrets);
    for (const secret of secrets) registerSecret(secret);
  }
  const config = acp ? loadBrainConfig(mergedEnv, launch.home) : undefined;
  if (config && mode === "generic" && mergedEnv.ACP_PROXY_SOURCE === undefined) config.proxySource = "acp";
  const binary = invocation.mode === "generic" ? invocation.command : config?.agyBinary ?? mergedEnv.AGY_BINARY ?? "agy";
  if (!binary) throw new Error("Invalid AGY_BINARY");
  if (config?.autoSeedSkillManager) {
    try { seedSkillManager({ ...config, allowedRoots: config.allowedCwdRoots }); }
    catch { log("skill_seed_failed"); }
  }
  // A profile selects the brain, not the external adapter's credentials or PATH.
  const childEnv = config ? buildBackendChildEnv(mode === "generic" ? env : mergedEnv, resolveRuntimeBotRouting(config, launch))
    : sanitizeChildEnv(mergedEnv);
  let child;
  try {
    child = spawn(binary, forwardArgs, { shell: false, detached: acp, stdio: acp ? ["pipe", "pipe", "pipe"] : "inherit", env: childEnv });
  } catch (error) { return reportSpawnFailure(error); }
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
    child.once("error", error => { failed = true; resolve(reportSpawnFailure(error)); });
    child.once("exit", (code, sig) => resolve({ code, signal: sig }));
  });
  // Permanent error handlers also cover EPIPE between writes and during shutdown.
  const pipeError = () => { if (!stopping) { failed = true; void stop(); } };
  if (!acp) {
    try { const result = await exited; return requestedSignal ? { code: null, signal: requestedSignal } : result; }
    finally { process.off("SIGINT", interrupt); process.off("SIGTERM", terminate); }
  }
  const proxy = new AcpProxy(config!, { target: mode });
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
