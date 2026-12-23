import { systemLocale } from "../../i18n.js";
import { loadBrainConfig } from "../../config.js";
import { canonicalPath, expandPath } from "../../core/paths.js";
import { redactProfileOutput, rememberSensitive } from "../../profiles.js";
import { log, registerSecret, setLogStream } from "../../logger.js";
import { argumentsFor, brainFlags, value, flag } from "../../core/args.js";
import { type CliContext, loadCliLaunch } from "./context.js";

export function loadCliBrainConfig(ctx: CliContext, explicitEnvFile?: string) {
  const { env } = loadCliLaunch(ctx, explicitEnvFile);
  rememberSensitive(env, ctx.secrets!);
  for (const secret of ctx.secrets!) registerSecret(secret);
  const config = loadBrainConfig(env, ctx.home, { readOnly: true });
  return { env, config, options: { ...config, allowedRoots: config.allowedCwdRoots } };
}

export async function readStdinText(ctx: CliContext, limitBytes = 256 * 1024): Promise<string> {
  if (ctx.stdinText !== undefined) {
    if (Buffer.byteLength(ctx.stdinText, "utf8") > limitBytes) throw new Error("stdin_too_large");
    return ctx.stdinText;
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > limitBytes) throw new Error("stdin_too_large");
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function runBrainContextCommand(args: string[], ctx: CliContext, help: boolean): Promise<number> {
  setLogStream("stderr");
  const usage = "Usage: wanda [-p <name>] brain-context [--cwd <path>] [--env-file <path>] [--json]";
  if (help) { ctx.stdout(usage); return 0; }
  try {
    const { values: { json, cwd, "env-file": envFile } } = argumentsFor(args, { ...brainFlags, cwd: value });
    const sessionCwd = cwd ? expandPath(cwd, ctx.home) : undefined;
    const { config, options } = loadCliBrainConfig(ctx, envFile);
    const { seedSkillManager } = await import("../../bridge/skills/skills.js");
    if (config.autoSeedSkillManager) {
      try { seedSkillManager(options); } catch { log("skill_seed_failed"); }
    }
    const { buildSessionInstructions } = await import("../../bridge/session/instructions.js");
    const { buildBrainMcp } = await import("../../backend/brain-mcp.js");
    const built = buildSessionInstructions({
      ...options,
      sessionCwd: sessionCwd ?? ctx.cwd,
      channel: "acp",
    });
    const rawMcp = buildBrainMcp({ ...config, cronTools: "none" });
    const mcpServer = rawMcp
      ? {
          name: rawMcp.name,
          type: "stdio" as const,
          command: rawMcp.command,
          args: rawMcp.args,
          env: Object.fromEntries(rawMcp.env.map(({ name, value }) => [name, value])),
        }
      : null;
    const redactedInstructions = redactProfileOutput(built.text, ctx.secrets!);
    const payload = {
      profile: ctx.profile?.name ?? "default",
      defaultCwd: canonicalPath(config.defaultCwd),
      historyArchiveEnabled: config.historyArchiveEnabled,
      mcpEnabled: config.mcpEnabled,
      proxySource: config.proxySource,
      instructions: redactedInstructions,
      mcpServer,
    };
    if (json) ctx.jsonOutput!(JSON.stringify(payload));
    else ctx.stdout(redactedInstructions);
    return 0;
  } catch (error) { if (error instanceof Error && error.message === "invalid_arguments") { ctx.stderr(usage); return 1; } ctx.stderr("Brain context configuration/read failed (details omitted)."); return 1; }
}

export async function runHistoryCommand(args: string[], ctx: CliContext, help: boolean): Promise<number> {
  const {
    parseHistoryArgs, parseHistoryAppendArgs, parseHistoryAppendPayload,
    formatHistoryResult, HISTORY_USAGE,
  } = await import("./brain/history.js");
  if (help) { ctx.stdout(HISTORY_USAGE); return 0; }
  if (args[0] === "index") {
    try {
      const { values: v } = argumentsFor(args.slice(1), { rebuild: flag, "env-file": value });
      const force = !!v.rebuild, { options } = loadCliBrainConfig(ctx, v["env-file"]);
      const { syncHistoryIndex } = await import("../../bridge/memory/history-db.js");
      if (!syncHistoryIndex(options, force)) throw new Error();
      ctx.stdout("History index updated.");
      return 0;
    } catch { ctx.stderr("History index maintenance unavailable (details omitted)."); return 1; }
  }
  if (args[0] === "append") {
    setLogStream("stderr");
    let appendArgs;
    try { appendArgs = parseHistoryAppendArgs(args); }
    catch { ctx.stderr(HISTORY_USAGE); return 1; }
    try {
      const raw = await readStdinText(ctx, 512 * 1024);
      const payload = parseHistoryAppendPayload(raw);
      const { config, options } = loadCliBrainConfig(ctx, appendArgs.envFile);
      if (payload.expectedDefaultCwd && canonicalPath(config.defaultCwd) !== payload.expectedDefaultCwd) {
        const out = { kind: "error", status: "target_mismatch" };
        if (appendArgs.json) ctx.jsonOutput!(JSON.stringify(out));
        else ctx.stderr("History append skipped: target brain directory mismatch.");
        return 1;
      }
      const { appendHistoryChecked } = await import("../../bridge/memory/history.js");
      const result = appendHistoryChecked(options, {
        role: payload.role,
        kind: payload.kind,
        origin: payload.origin,
        chatKey: payload.chatKey ?? config.proxySource,
        sessionId: payload.sessionId,
        cwd: payload.cwd,
        text: payload.text,
        idempotencyKey: payload.idempotencyKey,
      });
      const out = { kind: result.status === "failed" ? "error" : "ok", ...result };
      if (appendArgs.json) ctx.jsonOutput!(JSON.stringify(out));
      else ctx.stdout(`History append: ${result.status}`);
      return result.status === "failed" ? 1 : 0;
    } catch { ctx.stderr("History append failed (details omitted)."); return 1; }
  }
  let parsed;
  try { parsed = parseHistoryArgs(args); }
  catch { ctx.stderr(HISTORY_USAGE); return 1; }
  try {
    const { options } = loadCliBrainConfig(ctx, parsed.envFile);
    const { queryHistory } = await import("../../bridge/memory/history-query.js");
    const result = queryHistory(options, parsed.input);
    ctx.stdout(parsed.json ? JSON.stringify(result) : formatHistoryResult(result, parsed.input.query));
    return result.kind === "error" ? 1 : 0;
  } catch { ctx.stderr("History configuration/read failed (details omitted)."); return 1; }
}

function refuseSelfApproval(ctx: CliContext, json = false) {
  const error = "agent_approval_forbidden";
  const message = "Use the Telegram confirmation card or run this command from the host terminal.";
  if (json) ctx.stdout(JSON.stringify({ kind: "error", error, message }));
  else ctx.stderr(error + ": " + message);
  return 1;
}

export async function runMemoryCommand(args: string[], ctx: CliContext, help: boolean): Promise<number> {
  const { parseMemoryArgs, formatMemoryResult, displayBackup, MEMORY_USAGE } = await import("./brain/memory.js");
  if (help) { ctx.stdout(MEMORY_USAGE); return 0; }
  let parsed;
  try { parsed = parseMemoryArgs(args); }
  catch { ctx.stderr(MEMORY_USAGE); return 1; }
  if (parsed.action === "restore" && parsed.yes && ctx.env.WANDA_AGENT_SUBPROCESS === "1") return refuseSelfApproval(ctx, parsed.json);
  try {
    const { options } = loadCliBrainConfig(ctx, parsed.envFile);
    const { memoryRead, memoryWrite, memoryRestore, inspectMemoryBackup } = await import("../../bridge/memory/store.js");
    let result;
    if (parsed.action === "read") result = memoryRead(options, parsed.topic);
    else if (parsed.action === "write") result = memoryWrite(options, parsed.input);
    else if (parsed.action === "topics") {
      const { listTopicMemories } = await import("../../bridge/memory/topics.js");
      const listed = listTopicMemories(options);
      result = { kind: "ok" as const, ...listed };
    } else if (parsed.action === "backups") {
      const { listMemoryBackups } = await import("../../bridge/memory/backups.js");
      result = listMemoryBackups(options, parsed.topic);
    } else if (parsed.action === "backup-read") {
      result = displayBackup(inspectMemoryBackup(options, parsed.backupId));
    } else {
      result = memoryRestore(options, parsed.backupId, parsed.yes);
    }
    ctx.stdout(parsed.json ? JSON.stringify(result) : formatMemoryResult(result));
    return result.kind === "error" ? 1 : 0;
  } catch { ctx.stderr("Memory configuration/read/write failed (details omitted)."); return 1; }
}

export async function runSkillsCommand(args: string[], ctx: CliContext, help: boolean): Promise<number> {
  const { parseSkillsArgs, executeSkillsArgs, formatSkillsCliResult, SKILLS_USAGE } = await import("./brain/skills.js");
  if (help) { ctx.stdout(SKILLS_USAGE); return 0; }
  let parsed;
  try { parsed = parseSkillsArgs(args); } catch { ctx.stderr(SKILLS_USAGE); return 1; }
  if ((parsed.action === "approve" || parsed.action === "rollback") && ctx.env.WANDA_AGENT_SUBPROCESS === "1") return refuseSelfApproval(ctx, parsed.json);
  try {
    const { env, options } = loadCliBrainConfig(ctx, parsed.envFile);
    if (parsed.action === "audit") {
      const { auditBotSkills, formatSkillAuditReport } = await import("../../bridge/skills/audit.js");
      const report = auditBotSkills(options, parsed);
      ctx.stdout(parsed.json ? JSON.stringify(report) : formatSkillAuditReport(report, systemLocale(env), parsed));
      return 0;
    }
    const { SkillProposalService } = await import("../../bridge/skills/store.js");
    const service = new SkillProposalService(options);
    const result = executeSkillsArgs(service, parsed);
    ctx.stdout(parsed.json ? JSON.stringify(result) : formatSkillsCliResult(result, systemLocale(env)));
    return result.kind === "error" ? 1 : 0;
  } catch { ctx.stderr("Skills configuration/read/write failed (details omitted)."); return 1; }
}

const usage = "wanda review [list|run|show <id>|approve <id>|reject <id>|reject-all] [--json] [--env-file <path>]";
export async function runReviewCommand(args: string[], ctx: CliContext, help: boolean): Promise<number> {
  if (help) { ctx.stdout(usage); return 0; }
  const invalid = () => { ctx.stderr(usage); return 1; };
  let parsed;
  try { parsed = argumentsFor(args, brainFlags, true); } catch { return invalid(); }
  const { positionals: rest, values: { json, "env-file": file } } = parsed;
  const [action = "list", id = ""] = rest;
  if (action === "approve" && ctx.env.WANDA_AGENT_SUBPROCESS === "1") return refuseSelfApproval(ctx, json);
  if (["approve", "reject", "show"].includes(action) ? rest.length !== 2 || !/^[a-f0-9]{8}$/.test(id)
    : rest.length > 1 || !["list", "run", "reject-all"].includes(action)) return invalid();
  try {
    const { env, options } = loadCliBrainConfig(ctx, file);
    const { ReviewService } = await import("../../bridge/review/review.js");
    const { formatProposalDetails, formatProposalSummary } = await import("../../bridge/review/format.js");
    const { reviewPrompt } = await import("../../backend/review.js");
    const { defaultCwd, allowedRoots, stateFile, agentBackend, historyArchiveEnabled, wandaHome, sharedContextEnabled,
      rosterEnabled, knowledgeRoot, knowledgeInbox, knowledgeSkills } = options;
    const review = new ReviewService({ defaultCwd, allowedRoots, stateFile, agentBackend, historyArchiveEnabled,
      wandaHome, sharedContextEnabled, rosterEnabled, knowledgeRoot, knowledgeInbox, knowledgeSkills }, reviewPrompt(options, env));
    const result = action === "run" ? await review.run() : action === "show" ? review.show(id)
      : action === "approve" ? review.approve(id) : action === "reject" ? review.reject(id)
      : action === "reject-all" ? review.rejectAll() : review.list();
    ctx.stdout(json ? JSON.stringify(result) : result.kind === "error" ? "Review: " + result.error
      : result.proposal ? formatProposalDetails(result.proposal)
      : result.proposals ? result.proposals.map(formatProposalSummary).join("\n\n") || "No proposals."
      : action === "approve" ? "Approved." : "Rejected: " + result.rejected);
    return result.kind === "error" ? 1 : 0;
  } catch { ctx.stderr("Review configuration/read/write failed (details omitted)."); return 1; }
}
