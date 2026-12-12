import { mkdirSync, statSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute } from "node:path";
import { z } from "zod";
import { canonicalPath, expandPath, isValidInboxRelativePath, SKILL_NAME_PATTERN, within } from "./path-utils.js";
import { isSensitivePath } from "./sensitive-paths.js";
import { isProtectedStatePath, protectedStatePaths, validateInboxPrefixChain } from "./bridge/file-safety.js";
import { UiError, UiErrorCode, type LocalePreference } from "./i18n.js";
import { log, registerSecret } from "./logger.js";
import { inferWandaHome } from "./profiles.js";
import { AGENT_BACKENDS, DEFAULT_BACKEND, type AgentBackendKind } from "./backend/types.js";
import type { PermissionPolicy } from "./backend/permission-policy.js";

export { expandPath, canonicalPath, within };
function validateCwdStateIsolation(raw: string, stateFile: string): void {
  const cwd = canonicalPath(raw), states = protectedStatePaths(stateFile);
  if (states.some(state => within(state, cwd))) throw new UiError(UiErrorCode.CwdContainsState);
  if (isProtectedStatePath(cwd, states) || isProtectedStatePath(raw, states)) throw new UiError(UiErrorCode.CwdNotAllowed);
}
export function validateCwd(path: string, roots: string[], stateFile: string, home = homedir()): string {
  const cwd = canonicalPath(expandPath(path, home));
  if (!existsSync(cwd) || !statSync(cwd).isDirectory()) throw new UiError(UiErrorCode.CwdNotDirectory);
  if (!roots.some(root => within(cwd, canonicalPath(root)))) throw new UiError(UiErrorCode.CwdNotAllowed);
  const states = protectedStatePaths(stateFile);
  if (states.some(state => within(state, cwd))) throw new UiError(UiErrorCode.CwdContainsState);
  if (isProtectedStatePath(cwd, states) || isProtectedStatePath(expandPath(path, home), states))
    throw new UiError(UiErrorCode.CwdNotAllowed);
  return cwd;
}
/** Strict workspace policy checks both the lexical alias and its target without creating either. */
function validateWorkspace(raw: string, roots: string[], stateFile: string, allowMissing = false): string {
  const canonical = canonicalPath(raw);
  if (!roots.some(root => within(canonical, canonicalPath(root)))) throw new UiError(UiErrorCode.CwdNotAllowed);
  const states = protectedStatePaths(stateFile);
  if (states.some(state => within(state, canonical) || within(state, raw))) throw new UiError(UiErrorCode.CwdContainsState);
  if ([raw, canonical].some(p => isSensitivePath(p) || isProtectedStatePath(p, states)))
    throw new UiError(UiErrorCode.CwdNotAllowed);
  if ((!allowMissing || existsSync(canonical)) && (!existsSync(canonical) || !statSync(canonical).isDirectory()))
    throw new UiError(UiErrorCode.CwdNotDirectory);
  return canonical;
}
export function validateKnowledgeRoot(path: string, roots: string[], stateFile: string, home = homedir(), readOnly = false): string {
  return validateWorkspace(expandPath(path.trim(), home), roots, stateFile, readOnly);
}

export interface CwdBookmark { label: string; rawPath: string; path: string }
export const MAX_CWD_BOOKMARKS = 20;

export function validateBookmarkCwd(path: string, roots: string[], stateFile: string, home = homedir()): string {
  if (!isAbsolute(path) && path !== "~" && !path.startsWith("~/")) throw new UiError(UiErrorCode.CwdNotAllowed);
  return validateWorkspace(expandPath(path, home), roots, stateFile);
}

function configuredBookmarks(value: string, roots: string[], stateFile: string, home: string): CwdBookmark[] {
  const bookmarks = new Map<string, CwdBookmark>();
  let invalid = 0, excess = 0;
  for (const entry of value.split(",")) {
    if (bookmarks.size >= MAX_CWD_BOOKMARKS) { excess++; continue; }
    const separator = entry.indexOf("=");
    const label = separator > 0 ? entry.slice(0, separator).trim() : "";
    const input = entry.slice(separator + 1).trim();
    try {
      const path = validateBookmarkCwd(input, roots, stateFile, home);
      const rawPath = expandPath(input, home);
      if (!bookmarks.has(path)) bookmarks.set(path, { label: label || basename(rawPath), rawPath, path });
    } catch { invalid++; } // Never log filesystem errors, paths or labels.
  }
  if (invalid) log("cwd_bookmark_invalid", { count: invalid });
  if (excess) log("cwd_bookmark_limit", { count: excess });
  return [...bookmarks.values()];
}

function configuredKnowledgeRoot(path: string, defaultCwd: string, roots: string[], stateFile: string, home: string, readOnly = false): string | undefined {
  if (!path) return undefined;
  const root = validateKnowledgeRoot(path, roots, stateFile, home, readOnly);
  return root === canonicalPath(defaultCwd) ? undefined : root;
}
function configuredKnowledgeSkills(value: string, configuredRoot: string): string[] | undefined {
  if (!value) return undefined;
  // Check the raw binding: same-directory roots normalize away, but all their skills remain private.
  if (!configuredRoot) throw new Error("KNOWLEDGE_SKILLS requires KNOWLEDGE_ROOT (values omitted)");
  if (value === "NONE") return [];
  const names = value.split(",").map(name => name.trim());
  if (names.length > 50 || names.some(name => !SKILL_NAME_PATTERN.test(name)))
    throw new Error("Invalid KNOWLEDGE_SKILLS (values omitted)");
  return [...new Set(names)];
}
function configuredKnowledgeInbox(value: string, configuredRoot: string, knowledgeRoot?: string, stateFile?: string): string | undefined {
  if (!value) return undefined;
  if (!configuredRoot) throw new Error("KNOWLEDGE_INBOX requires KNOWLEDGE_ROOT (values omitted)");
  const cleaned = value.trim().replace(/\/+$/, "");
  if (!isValidInboxRelativePath(cleaned)) throw new Error("Invalid KNOWLEDGE_INBOX (values omitted)");
  // When KNOWLEDGE_ROOT normalizes away (same directory as DEFAULT_CWD), drop knowledgeInbox as well
  // so child MCP processes never receive KNOWLEDGE_INBOX without KNOWLEDGE_ROOT.
  if (!knowledgeRoot) return undefined;
  if (stateFile && validateInboxPrefixChain(knowledgeRoot, cleaned, stateFile) === "invalid") {
    throw new Error("Invalid KNOWLEDGE_INBOX (values omitted)");
  }
  return cleaned;
}
const envSchema = z.object({
  TOOL_LOOP_GUARD_ENABLED: z.enum(["true", "false"]).default("true"),
  BG_TIMEOUT_SECONDS: z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(1).max(86400)).default(1200),
  MESSAGE_BATCH_MS: z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(0).max(10000)).default(1200),
  ALBUM_DEBOUNCE_MS: z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(100).max(5000)).default(800),
  AUTO_SEED_SKILL_MANAGER: z.enum(["true", "false"]).default("true"),
  CRON_ENABLED: z.enum(["true", "false"]).default("true"),
  CRON_MAX_CONCURRENCY: z.string().regex(/^[1-3]$/).transform(Number).default(1),
  HISTORY_ARCHIVE_ENABLED: z.enum(["true", "false"]).default("true"),
  WANDA_MCP_ENABLED: z.enum(["true", "false"]).default("true"),
  SHARED_CONTEXT_ENABLED: z.enum(["true", "false"]).default("true"),
  ROSTER_ENABLED: z.enum(["true", "false"]).default("true"),
  SKILL_NUDGE_MIN_TOOLS: z.string().regex(/^\d+$/).transform(Number)
    .pipe(z.number().int().refine(value => value === 0 || (value >= 3 && value <= 50))).default(6),
  CONTEXT_WARN_PERCENT: z.string().regex(/^\d+$/).transform(Number)
    .pipe(z.number().int().refine(value => value === 0 || (value >= 50 && value <= 95))).default(75),
  REPLY_FOOTER_ENABLED: z.enum(["true", "false"]).default("false"),
  BOT_LOCALE: z.enum(["auto", "en", "zh"]).default("auto"),
  TELEGRAM_BOT_TOKEN: z.string().trim().min(1),
  TELEGRAM_ALLOWED_USER_IDS: z.string().trim().regex(/^[1-9]\d*(\s*,\s*[1-9]\d*)*$/),
  CWD_BOOKMARKS: z.string().trim().default(""),
  DEFAULT_CWD: z.string().default("~/.wanda/workspace"),
  KNOWLEDGE_ROOT: z.string().trim().default(""),
  KNOWLEDGE_SKILLS: z.string().trim().default(""),
  KNOWLEDGE_INBOX: z.string().trim().default(""),
  STATE_FILE: z.string().default("~/.wanda/state/state.json"),
  ALLOWED_CWD_ROOTS: z.string().default(""),
  AGENT_BACKEND: z.enum(AGENT_BACKENDS).default(DEFAULT_BACKEND),
  CLAUDE_BINARY: z.string().trim().min(1).default("claude"),
  CLAUDE_MODEL: z.string().trim().max(200).default(""),
  CLAUDE_EFFORT: z.string().trim().max(64).default(""),
  CLAUDE_APPROVAL_MODE: z.enum(["default", "accept-edits", "auto", "plan"]).default("default"),
  CODEX_BINARY: z.string().trim().min(1).default("codex"),
  CODEX_MODEL: z.string().trim().max(200).default(""),
  CODEX_EFFORT: z.enum(["", "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"]).default(""),
  CODEX_SERVICE_TIER: z.enum(["", "default", "fast", "priority", "flex"]).default(""),
  CODEX_APPROVAL_MODE: z.enum(["default", "accept-edits", "auto", "plan"]).default("default"),
  PI_BINARY: z.string().trim().min(1).default("pi"),
  PI_MODEL: z.string().trim().default(""),
  PI_THINKING: z.enum(["", "off", "minimal", "low", "medium", "high", "xhigh", "max"]).default(""),
  PI_APPROVAL_MODE: z.enum(["default", "accept-edits", "auto", "plan"]).default("default"),
  PERMISSION_POLICY: z.enum(["relaxed", "strict"]).default("relaxed"),
  AGY_BINARY: z.string().min(1).default("agy"),
  AGY_PROCESS_PER_SESSION: z.enum(["true", "false"]).default("true"),
  GEMINI_FALLBACK_API_KEY: z.string().trim().default(""),
  GEMINI_FALLBACK_MODEL: z.string().trim().min(1).default("gemini-4-neon"),
  GEMINI_FALLBACK_EFFORT: z.string().trim().min(1).default("medium"),
  SESSION_IDLE_TIMEOUT_MINUTES: z.string().regex(/^\d+$/).transform(Number)
    .pipe(z.number().int().refine(value => value === 0 || (value >= 5 && value <= 10080))).default(120),
  CANCEL_TIMEOUT_MS: z.coerce.number().int().positive().default(5000),
  STARTUP_TIMEOUT_MS: z.coerce.number().int().positive().default(90000),
  QUIET_NOTICE_MS: z.coerce.number().int().nonnegative().default(0),
  STALL_RECOVERY_ENABLED: z.enum(["true", "false"]).default("false"),
  STALL_TIMEOUT_SECONDS: z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(10).max(3600)).default(300),
  STALL_MAX_RETRIES: z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(0).max(10)).default(3),
  REVIEW_AUTO_ENABLED: z.enum(["true", "false"]).default("false"),
  REVIEW_AUTO_INTERVAL_MINUTES: z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(15).max(10080)).default(360),
  REVIEW_AUTO_MAX_RUNS_PER_DAY: z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(1).max(24)).default(4),
});
const brainEnvSchema = envSchema.pick({
  DEFAULT_CWD: true, KNOWLEDGE_ROOT: true, KNOWLEDGE_SKILLS: true, KNOWLEDGE_INBOX: true, STATE_FILE: true, ALLOWED_CWD_ROOTS: true, AGY_BINARY: true,
  HISTORY_ARCHIVE_ENABLED: true, AUTO_SEED_SKILL_MANAGER: true, WANDA_MCP_ENABLED: true,
  SHARED_CONTEXT_ENABLED: true, ROSTER_ENABLED: true,
  CLAUDE_BINARY: true, CLAUDE_MODEL: true, CLAUDE_EFFORT: true, CLAUDE_APPROVAL_MODE: true,
  CODEX_BINARY: true, CODEX_MODEL: true, CODEX_EFFORT: true,
  AGENT_BACKEND: true, PI_BINARY: true, PI_MODEL: true, PI_THINKING: true,
}).extend({ ACP_PROXY_SOURCE: z.string().regex(/^[a-zA-Z0-9._-]{1,32}$/).default("paseo") });

export const WANDA_CONFIG_KEYS: ReadonlySet<string> = new Set([...Object.keys(envSchema.shape), ...Object.keys(brainEnvSchema.shape)]);

export interface ClaudeConfig {
  claudeBinary?: string; claudeModel?: string; claudeEffort?: string;
  claudeApprovalMode?: z.infer<typeof envSchema>["CLAUDE_APPROVAL_MODE"];
}
export interface CodexConfig {
  codexBinary?: string; codexModel?: string; codexEffort?: z.infer<typeof envSchema>["CODEX_EFFORT"];
}
export interface BrainConfig extends CodexConfig, ClaudeConfig {
  agentBackend?: AgentBackendKind; piBinary?: string; piModel?: string; piThinking?: Config["piThinking"];
  knowledgeRoot?: string;
  knowledgeSkills?: string[];
  knowledgeInbox?: string;
  wandaHome?: string;
  sharedContextEnabled?: boolean;
  rosterEnabled?: boolean;
  defaultCwd: string; stateFile: string; allowedCwdRoots: string[]; agyBinary: string;
  historyArchiveEnabled: boolean; autoSeedSkillManager: boolean; proxySource: string; mcpEnabled: boolean;
}
export function loadBrainConfig(env: NodeJS.ProcessEnv = process.env, home = homedir(), options: { readOnly?: boolean } = {}): BrainConfig {
  const parsed = brainEnvSchema.safeParse(env);
  if (!parsed.success) throw new Error("Invalid brain configuration (values omitted)");
  const e = parsed.data, stateFile = expandPath(e.STATE_FILE, home), defaultCwd = expandPath(e.DEFAULT_CWD, home);
  const wandaHome = inferWandaHome(stateFile, env.WANDA_HOME?.trim() ? expandPath(env.WANDA_HOME.trim(), home) : undefined, defaultCwd);
  const knowledgeSkills = configuredKnowledgeSkills(e.KNOWLEDGE_SKILLS, e.KNOWLEDGE_ROOT);
  const roots = e.ALLOWED_CWD_ROOTS.trim()
    ? e.ALLOWED_CWD_ROOTS.split(",").map(p => canonicalPath(expandPath(p.trim(), home))) : [canonicalPath(home)];
  validateCwdStateIsolation(defaultCwd, stateFile);
  if (!roots.some(root => within(canonicalPath(defaultCwd), root))) throw new Error("Default cwd is outside allowed roots");
  const knowledgeRoot = configuredKnowledgeRoot(e.KNOWLEDGE_ROOT, defaultCwd, roots, stateFile, home, options.readOnly);
  const knowledgeInbox = configuredKnowledgeInbox(e.KNOWLEDGE_INBOX, e.KNOWLEDGE_ROOT, knowledgeRoot, stateFile);
  if (!options.readOnly) mkdirSync(defaultCwd, { recursive: true, mode: 0o700 });
  return {
    ...(knowledgeRoot ? { knowledgeRoot } : {}),
    ...(knowledgeSkills !== undefined ? { knowledgeSkills } : {}),
    ...(knowledgeInbox ? { knowledgeInbox } : {}),
    ...(wandaHome ? { wandaHome } : {}),
    sharedContextEnabled: e.SHARED_CONTEXT_ENABLED === "true",
    rosterEnabled: e.ROSTER_ENABLED === "true",
    defaultCwd: options.readOnly && !existsSync(defaultCwd)
      ? canonicalPath(defaultCwd) : validateCwd(defaultCwd, roots, stateFile, home),
    stateFile, allowedCwdRoots: roots, agyBinary: e.AGY_BINARY,
    codexBinary: e.CODEX_BINARY, codexModel: e.CODEX_MODEL, codexEffort: e.CODEX_EFFORT,
    claudeBinary: e.CLAUDE_BINARY, claudeModel: e.CLAUDE_MODEL, claudeEffort: e.CLAUDE_EFFORT, claudeApprovalMode: e.CLAUDE_APPROVAL_MODE,
    agentBackend: e.AGENT_BACKEND, piBinary: e.PI_BINARY, piModel: e.PI_MODEL, piThinking: e.PI_THINKING,
    historyArchiveEnabled: e.HISTORY_ARCHIVE_ENABLED === "true", mcpEnabled: e.WANDA_MCP_ENABLED === "true",
    autoSeedSkillManager: e.AUTO_SEED_SKILL_MANAGER === "true", proxySource: e.ACP_PROXY_SOURCE,
  };
}
export function sanitizeChildEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const clean = { ...env };
  delete clean.TELEGRAM_BOT_TOKEN;
  delete clean.TELEGRAM_ALLOWED_USER_IDS;
  delete clean.CWD_BOOKMARKS;
  delete clean.GEMINI_FALLBACK_API_KEY;
  delete clean.GEMINI_API_KEY;
  return clean;
}

export interface Config extends CodexConfig, ClaudeConfig {
  cwdBookmarks?: CwdBookmark[];
  codexServiceTier?: z.infer<typeof envSchema>["CODEX_SERVICE_TIER"];
  codexApprovalMode?: z.infer<typeof envSchema>["CODEX_APPROVAL_MODE"];
  replyFooterEnabled?: boolean;
  toolLoopGuardEnabled?: boolean; bgTimeoutSeconds?: number;
  agentBackend?: AgentBackendKind; piBinary?: string; piModel?: string;
  piThinking?: "" | "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
  piApprovalMode?: "default" | "accept-edits" | "auto" | "plan";
  permissionPolicy?: PermissionPolicy;
  geminiFallbackApiKey?: string; geminiFallbackModel?: string; geminiFallbackEffort?: string;
  knowledgeRoot?: string;
  knowledgeSkills?: string[];
  knowledgeInbox?: string;
  wandaHome?: string;
  sharedContextEnabled?: boolean;
  rosterEnabled?: boolean;
  cronEnabled: boolean; cronMaxConcurrency: number;
  locale: LocalePreference;
  autoSeedSkillManager: boolean;
  historyArchiveEnabled: boolean; contextWarnPercent: number; mcpEnabled: boolean; skillNudgeMinTools: number;
  messageBatchMs: number; albumDebounceMs: number;
  token: string; allowedIds: Set<number>; defaultCwd: string; stateFile: string;
  allowedCwdRoots: string[]; agyBinary: string; processPerSession: boolean;
  sessionIdleTimeoutMs: number;
  cancelTimeoutMs: number; startupTimeoutMs: number; quietNoticeMs: number;
  stallRecoveryEnabled: boolean; stallTimeoutMs: number; stallMaxRetries: number;
  reviewAutoEnabled: boolean; reviewAutoIntervalMinutes: number; reviewAutoMaxRunsPerDay: number;
}
export function loadConfig(env: NodeJS.ProcessEnv = process.env, home = homedir(), options: { readOnly?: boolean } = {}): Config {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) throw new Error("环境配置无效，请检查必填项及数值（不输出配置值）");
  const e = parsed.data;
  const knowledgeSkills = configuredKnowledgeSkills(e.KNOWLEDGE_SKILLS, e.KNOWLEDGE_ROOT);
  registerSecret(e.GEMINI_FALLBACK_API_KEY);
  registerSecret(env.GEMINI_API_KEY);
  const ids = e.TELEGRAM_ALLOWED_USER_IDS.split(",").map(Number);
  if (!ids.every(Number.isSafeInteger)) throw new Error("白名单 ID 无效");
  const stateFile = expandPath(e.STATE_FILE, home);
  const defaultCwd = expandPath(e.DEFAULT_CWD, home);
  const wandaHome = inferWandaHome(stateFile, env.WANDA_HOME?.trim() ? expandPath(env.WANDA_HOME.trim(), home) : undefined, defaultCwd);
  const roots = e.ALLOWED_CWD_ROOTS.trim()
    ? e.ALLOWED_CWD_ROOTS.split(",").map(p => canonicalPath(expandPath(p.trim(), home))) : [canonicalPath(home)];
  // Check isolation before any mkdir, including a state-file symlink.
  validateCwdStateIsolation(defaultCwd, stateFile);
  if (!roots.some(r => within(canonicalPath(defaultCwd), r))) throw new Error("默认目录不在允许范围内");
  const knowledgeRoot = configuredKnowledgeRoot(e.KNOWLEDGE_ROOT, defaultCwd, roots, stateFile, home, options.readOnly);
  const knowledgeInbox = configuredKnowledgeInbox(e.KNOWLEDGE_INBOX, e.KNOWLEDGE_ROOT, knowledgeRoot, stateFile);
  if (!options.readOnly) mkdirSync(defaultCwd, { recursive: true, mode: 0o700 });
  return {
    ...(e.CWD_BOOKMARKS ? { cwdBookmarks: configuredBookmarks(e.CWD_BOOKMARKS, roots, stateFile, home) } : {}),
    ...(knowledgeRoot ? { knowledgeRoot } : {}), ...(knowledgeSkills !== undefined ? { knowledgeSkills } : {}), ...(knowledgeInbox ? { knowledgeInbox } : {}), ...(wandaHome ? { wandaHome } : {}), sharedContextEnabled: e.SHARED_CONTEXT_ENABLED === "true", rosterEnabled: e.ROSTER_ENABLED === "true", skillNudgeMinTools: e.SKILL_NUDGE_MIN_TOOLS, mcpEnabled: e.WANDA_MCP_ENABLED === "true", cronEnabled: e.CRON_ENABLED === "true", cronMaxConcurrency: e.CRON_MAX_CONCURRENCY, autoSeedSkillManager: e.AUTO_SEED_SKILL_MANAGER === "true", historyArchiveEnabled: e.HISTORY_ARCHIVE_ENABLED === "true", contextWarnPercent: e.CONTEXT_WARN_PERCENT, messageBatchMs: e.MESSAGE_BATCH_MS, albumDebounceMs: e.ALBUM_DEBOUNCE_MS, locale: e.BOT_LOCALE, token: e.TELEGRAM_BOT_TOKEN, allowedIds: new Set(ids),
    defaultCwd: options.readOnly && !existsSync(defaultCwd)
      ? canonicalPath(defaultCwd) : validateCwd(defaultCwd, roots, stateFile, home), stateFile,
    allowedCwdRoots: roots, agyBinary: e.AGY_BINARY,
    claudeBinary: e.CLAUDE_BINARY, claudeModel: e.CLAUDE_MODEL, claudeEffort: e.CLAUDE_EFFORT, claudeApprovalMode: e.CLAUDE_APPROVAL_MODE,
    agentBackend: e.AGENT_BACKEND, piBinary: e.PI_BINARY, piModel: e.PI_MODEL,
    codexBinary: e.CODEX_BINARY, codexModel: e.CODEX_MODEL, codexEffort: e.CODEX_EFFORT,
    codexServiceTier: e.CODEX_SERVICE_TIER, codexApprovalMode: e.CODEX_APPROVAL_MODE,
    piThinking: e.PI_THINKING, piApprovalMode: e.PI_APPROVAL_MODE, permissionPolicy: e.PERMISSION_POLICY,
    geminiFallbackApiKey: e.GEMINI_FALLBACK_API_KEY || undefined,
    geminiFallbackModel: e.GEMINI_FALLBACK_MODEL, geminiFallbackEffort: e.GEMINI_FALLBACK_EFFORT,
    processPerSession: e.AGY_PROCESS_PER_SESSION === "true", cancelTimeoutMs: e.CANCEL_TIMEOUT_MS,
    sessionIdleTimeoutMs: e.SESSION_IDLE_TIMEOUT_MINUTES * 60_000,
    startupTimeoutMs: e.STARTUP_TIMEOUT_MS, quietNoticeMs: e.QUIET_NOTICE_MS,
    stallRecoveryEnabled: e.STALL_RECOVERY_ENABLED === "true", stallTimeoutMs: e.STALL_TIMEOUT_SECONDS * 1000,
    stallMaxRetries: e.STALL_MAX_RETRIES,
    replyFooterEnabled: e.REPLY_FOOTER_ENABLED === "true",
    toolLoopGuardEnabled: e.TOOL_LOOP_GUARD_ENABLED === "true", bgTimeoutSeconds: e.BG_TIMEOUT_SECONDS,
    reviewAutoEnabled: e.REVIEW_AUTO_ENABLED === "true",
    reviewAutoIntervalMinutes: e.REVIEW_AUTO_INTERVAL_MINUTES,
    reviewAutoMaxRunsPerDay: e.REVIEW_AUTO_MAX_RUNS_PER_DAY };
}
