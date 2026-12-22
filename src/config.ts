import { mkdirSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename } from "node:path";
import { z } from "zod";
import { reportLocalDiagnostic } from "./core/diagnostics.js";
import { canonicalPath, expandPath, within } from "./core/paths.js";
import { isValidInboxRelativePath, rgBinaryPath } from "./bridge/knowledge/paths.js";
import { SKILL_NAME_PATTERN } from "./bridge/skills/paths.js";
import { validateBookmarkCwd, validateCwd, validateCwdStateIsolation, validateInboxPrefixChain, validateKnowledgeRoot } from "./workspace-paths.js";
import { systemLocale, t } from "./i18n.js";
import { log, registerSecret } from "./logger.js";
import { inferWandaHome } from "./profiles.js";
import type { CapabilityPolicy } from "./policy/capability-policy.js";
import { APPROVAL_MODES, migrateApprovalMode } from "./policy/permission-policy.js";
import { AGENT_BACKENDS, DEFAULT_BACKEND } from "./backend/kind.js";

export interface CwdBookmark { label: string; rawPath: string; path: string }
export const MAX_CWD_BOOKMARKS = 20;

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
export const DEFAULT_GEMINI_MODEL = "gemini-4-neon", DEFAULT_GEMINI_EFFORT = "medium";
const approvalMode = z.enum([...APPROVAL_MODES, "accept-edits"]).default("default").transform(value => migrateApprovalMode(value)!.mode);
const coreRuntimeEnvSchema = z.object({
  TOOL_LOOP_GUARD_ENABLED: z.enum(["true", "false"]).default("true"),
  BG_TIMEOUT_SECONDS: z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(1).max(86400)).default(1200),
  MESSAGE_BATCH_MS: z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(0).max(10000)).default(300),
  ALBUM_DEBOUNCE_MS: z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(100).max(5000)).default(800),
  AUTO_SEED_SKILL_MANAGER: z.enum(["true", "false"]).default("true"),
  CRON_MODEL: z.string().trim().max(120).regex(/^\S*$/).default(""),
  CRON_EFFORT: z.string().trim().max(64).regex(/^\S*$/).default(""),
  CRON_ENABLED: z.enum(["true", "false"]).default("true"),
  CRON_MAX_CONCURRENCY: z.string().regex(/^[1-3]$/).transform(Number).default(1),
  HISTORY_ARCHIVE_ENABLED: z.enum(["true", "false"]).default("true"),
  WANDA_MCP_ENABLED: z.enum(["true", "false"]).default("true"),
  SHARED_CONTEXT_ENABLED: z.enum(["true", "false"]).default("true"),
  ROSTER_ENABLED: z.enum(["true", "false"]).default("true"),
  CONTEXT_WARN_PERCENT: z.string().regex(/^\d+$/).transform(Number)
    .pipe(z.number().int().refine(value => value === 0 || (value >= 50 && value <= 95))).default(75),
  REPLY_FOOTER_ENABLED: z.enum(["true", "false"]).default("true"),
  BOT_LOCALE: z.enum(["auto", "en", "zh", "zh-CN", "zh-TW"]).default("auto").transform(value => value === "zh-CN" ? "zh" : value),
  CWD_BOOKMARKS: z.string().trim().default(""),
  DEFAULT_CWD: z.string().default("~/.wanda/workspace"),
  KNOWLEDGE_ROOT: z.string().trim().default(""),
  KNOWLEDGE_SKILLS: z.string().trim().default(""),
  KNOWLEDGE_INBOX: z.string().trim().default(""),
  RG_BINARY: z.string().trim().default(""),
  STATE_FILE: z.string().default("~/.wanda/state/state.json"),
  ALLOWED_CWD_ROOTS: z.string().default(""),
  AGENT_BACKEND: z.enum(AGENT_BACKENDS).default(DEFAULT_BACKEND),
  WANDA_DISABLE_SHELL: z.enum(["true", "false"]).default("false"),
  CLAUDE_BINARY: z.string().trim().min(1).default("claude"),
  CLAUDE_MODEL: z.string().trim().max(200).default(""),
  CLAUDE_EFFORT: z.string().trim().max(64).default(""),
  CLAUDE_APPROVAL_MODE: approvalMode,
  CODEX_BINARY: z.string().trim().min(1).default("codex"),
  CODEX_MODEL: z.string().trim().max(200).default(""),
  CODEX_EFFORT: z.enum(["", "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"]).default(""),
  CODEX_SERVICE_TIER: z.enum(["", "default", "fast", "priority", "flex"]).default(""),
  CODEX_APPROVAL_MODE: approvalMode,
  PI_BINARY: z.string().trim().min(1).default("pi"),
  PI_MODEL: z.string().trim().default(""),
  PI_THINKING: z.enum(["", "off", "minimal", "low", "medium", "high", "xhigh", "max"]).default(""),
  PI_APPROVAL_MODE: approvalMode,
  AGY_BINARY: z.string().min(1).default("agy"),
  AGY_PROCESS_PER_SESSION: z.enum(["true", "false"]).default("true"),
  GEMINI_FALLBACK_API_KEY: z.string().trim().default(""),
  GEMINI_FALLBACK_MODEL: z.string().trim().min(1).default(DEFAULT_GEMINI_MODEL),
  GEMINI_FALLBACK_EFFORT: z.string().trim().min(1).default(DEFAULT_GEMINI_EFFORT),
  SESSION_IDLE_TIMEOUT_MINUTES: z.string().regex(/^\d+$/).transform(Number)
    .pipe(z.number().int().refine(value => value === 0 || (value >= 5 && value <= 10080))).default(120),
  SESSION_AUTO_RESET_IDLE_MINUTES: z.string().regex(/^\d+$/).transform(Number)
    .pipe(z.number().int().refine(value => value === 0 || (value >= 15 && value <= 10080))).default(0),
  SESSION_ROLLOVER_HANDOFF: z.enum(["true", "false"]).default("true"),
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
const envSchema = coreRuntimeEnvSchema.extend({
  TELEGRAM_BOT_TOKEN: z.string().trim().min(1),
  TELEGRAM_ALLOWED_USER_IDS: z.string().trim().regex(/^[1-9]\d*(\s*,\s*[1-9]\d*)*$/),
});
const brainEnvSchema = envSchema.pick({
  DEFAULT_CWD: true, KNOWLEDGE_ROOT: true, KNOWLEDGE_SKILLS: true, KNOWLEDGE_INBOX: true, RG_BINARY: true, STATE_FILE: true, ALLOWED_CWD_ROOTS: true, AGY_BINARY: true,
  HISTORY_ARCHIVE_ENABLED: true, AUTO_SEED_SKILL_MANAGER: true, WANDA_MCP_ENABLED: true,
  SHARED_CONTEXT_ENABLED: true, ROSTER_ENABLED: true,
  CLAUDE_BINARY: true, CLAUDE_MODEL: true, CLAUDE_EFFORT: true, CLAUDE_APPROVAL_MODE: true,
  CODEX_BINARY: true, CODEX_MODEL: true, CODEX_EFFORT: true,
  AGENT_BACKEND: true, PI_BINARY: true, PI_MODEL: true, PI_THINKING: true,
}).extend({ ACP_PROXY_SOURCE: z.string().regex(/^[a-zA-Z0-9._-]{1,32}$/).default("paseo") });

const LEGACY_WANDA_CONFIG_KEYS = ["PERMISSION_POLICY"];
export const BRAIN_CONFIG_KEYS = Object.freeze(Object.keys(brainEnvSchema.shape));
export const WANDA_CONFIG_KEYS: ReadonlySet<string> = new Set([...LEGACY_WANDA_CONFIG_KEYS, ...Object.keys(envSchema.shape), ...BRAIN_CONFIG_KEYS]);

type BrainEnv = z.infer<typeof brainEnvSchema>;
type CoreRuntimeEnv = z.infer<typeof coreRuntimeEnvSchema>;
type Shared = ReturnType<typeof sharedConfig>;
type RequiredShared = "defaultCwd" | "stateFile" | "allowedCwdRoots" | "agyBinary" | "historyArchiveEnabled" | "autoSeedSkillManager" | "mcpEnabled";
type CommonConfig = Pick<Shared, RequiredShared> & Partial<Omit<Shared, RequiredShared>>;
export type BrainConfig = CommonConfig & { proxySource: BrainEnv["ACP_PROXY_SOURCE"] };
export function loadBrainConfig(env: NodeJS.ProcessEnv = process.env, home = homedir(), options: { readOnly?: boolean } = {}): BrainConfig {
  const parsed = brainEnvSchema.safeParse(env);
  if (!parsed.success) throw new Error("Invalid brain configuration (values omitted)");
  return { ...sharedConfig(parsed.data, env, home, options), proxySource: parsed.data.ACP_PROXY_SOURCE };
}
function sharedConfig(e: Omit<BrainEnv, "ACP_PROXY_SOURCE">, env: NodeJS.ProcessEnv, home: string, options: { readOnly?: boolean }) {
  if (!options.readOnly) {
    const policy = env.PERMISSION_POLICY?.trim();
    if (policy === "strict") {
      const locale = systemLocale(env);
      log("deprecated_permission_policy_strict", { locale });
    } else if (policy) log("deprecated_permission_policy");
    if ([env.CLAUDE_APPROVAL_MODE, env.CODEX_APPROVAL_MODE, env.PI_APPROVAL_MODE].includes("accept-edits")) log("deprecated_approval_mode");
  }
  const stateFile = expandPath(e.STATE_FILE, home), defaultCwd = expandPath(e.DEFAULT_CWD, home);
  const wandaHome = inferWandaHome(stateFile, env.WANDA_HOME?.trim() ? expandPath(env.WANDA_HOME.trim(), home) : undefined, defaultCwd);
  const rgBinary = rgBinaryPath(env.RG_BINARY, home);
  if (e.RG_BINARY && !rgBinary) throw new Error("Invalid RG_BINARY (expected an absolute path; value omitted)");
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
    ...(rgBinary ? { rgBinary } : {}),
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
    autoSeedSkillManager: e.AUTO_SEED_SKILL_MANAGER === "true",
  };
}
type CoreBotSettings = ReturnType<typeof coreBotConfig>;
type OptionalSettings = "sessionAutoResetIdleMs" | "sessionRolloverHandoff" | "cwdBookmarks" | "replyFooterEnabled" | "toolLoopGuardEnabled" | "bgTimeoutSeconds" |
  "codexServiceTier" | "codexApprovalMode" | "piApprovalMode" |
  "geminiFallbackApiKey" | "geminiFallbackModel" | "geminiFallbackEffort" | "cronModel" | "cronEffort";
export type CoreRuntimeConfig = CommonConfig & Omit<CoreBotSettings, OptionalSettings> & Partial<Pick<CoreBotSettings, OptionalSettings>>;
export function configuredApprovalMode(config: Pick<CoreRuntimeConfig, "claudeApprovalMode" | "codexApprovalMode" | "piApprovalMode">,
  backend: typeof AGENT_BACKENDS[number]) {
  return (backend === "agy" ? undefined : config[`${backend}ApprovalMode`]) ?? "default";
}
// Retain these optional fields on the public SessionManagerOptions input for existing callers.
export type ProviderSettings = Pick<CoreRuntimeConfig, "geminiFallbackApiKey" | "geminiFallbackModel" | "geminiFallbackEffort">;
export function providerFallback(settings: Omit<ProviderSettings, "geminiFallbackApiKey">) {
  return { model: settings.geminiFallbackModel ?? DEFAULT_GEMINI_MODEL, effort: settings.geminiFallbackEffort ?? DEFAULT_GEMINI_EFFORT };
}
export type Config = CoreRuntimeConfig & { token: string; allowedIds: Set<number> };
export function loadCoreRuntimeConfig(env: NodeJS.ProcessEnv = process.env, home = homedir(), options: { readOnly?: boolean } = {}): CoreRuntimeConfig {
  const locale = systemLocale(env);
  const parsed = coreRuntimeEnvSchema.safeParse(env);
  if (!parsed.success) throw new Error(t(locale, "invalidEnvConfig"));
  const e = parsed.data;
  registerSecret(e.GEMINI_FALLBACK_API_KEY);
  registerSecret(env.GEMINI_API_KEY);
  const shared = sharedConfig(e, env, home, options);
  return { ...shared, ...coreBotConfig(e, shared, home) };
}
export function loadConfig(env: NodeJS.ProcessEnv = process.env, home = homedir(), options: { readOnly?: boolean } = {}): Config {
  const locale = systemLocale(env);
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    // Only a schema-owned name, never a rejected value, unknown key or Zod message.
    const field = Object.keys(envSchema.shape).find(key => key === parsed.error.issues[0]?.path[0]);
    if (!options.readOnly) reportLocalDiagnostic("configuration", "invalid setting", field);
    throw new Error(t(locale, "invalidEnvConfig"));
  }
  const e = parsed.data;
  registerSecret(e.GEMINI_FALLBACK_API_KEY);
  registerSecret(env.GEMINI_API_KEY);
  const ids = e.TELEGRAM_ALLOWED_USER_IDS.split(",").map(Number);
  if (!ids.every(Number.isSafeInteger)) throw new Error(t(locale, "invalidAllowedUserIds"));
  const shared = sharedConfig(e, env, home, options);
  return { ...shared, ...coreBotConfig(e, shared, home), token: e.TELEGRAM_BOT_TOKEN, allowedIds: new Set(ids) };
}
function coreBotConfig(e: CoreRuntimeEnv, { allowedCwdRoots, stateFile }: Shared, home: string) {
  return {
    ...(e.WANDA_DISABLE_SHELL === "true" ? { capabilityPolicy: { disableShell: true } as CapabilityPolicy } : {}),
    ...(e.CWD_BOOKMARKS ? { cwdBookmarks: configuredBookmarks(e.CWD_BOOKMARKS, allowedCwdRoots, stateFile, home) } : {}),
    cronEnabled: e.CRON_ENABLED === "true", cronMaxConcurrency: e.CRON_MAX_CONCURRENCY,
    cronModel: e.CRON_MODEL, cronEffort: e.CRON_EFFORT, contextWarnPercent: e.CONTEXT_WARN_PERCENT,
    messageBatchMs: e.MESSAGE_BATCH_MS, albumDebounceMs: e.ALBUM_DEBOUNCE_MS, locale: e.BOT_LOCALE,
    codexServiceTier: e.CODEX_SERVICE_TIER, codexApprovalMode: e.CODEX_APPROVAL_MODE,
    piApprovalMode: e.PI_APPROVAL_MODE,
    geminiFallbackApiKey: e.GEMINI_FALLBACK_API_KEY || undefined,
    geminiFallbackModel: e.GEMINI_FALLBACK_MODEL, geminiFallbackEffort: e.GEMINI_FALLBACK_EFFORT,
    processPerSession: e.AGY_PROCESS_PER_SESSION === "true", cancelTimeoutMs: e.CANCEL_TIMEOUT_MS,
    sessionIdleTimeoutMs: e.SESSION_IDLE_TIMEOUT_MINUTES * 60_000,
    sessionAutoResetIdleMs: e.SESSION_AUTO_RESET_IDLE_MINUTES * 60_000,
    sessionRolloverHandoff: e.SESSION_ROLLOVER_HANDOFF === "true",
    startupTimeoutMs: e.STARTUP_TIMEOUT_MS, quietNoticeMs: e.QUIET_NOTICE_MS,
    stallRecoveryEnabled: e.STALL_RECOVERY_ENABLED === "true", stallTimeoutMs: e.STALL_TIMEOUT_SECONDS * 1000,
    stallMaxRetries: e.STALL_MAX_RETRIES,
    replyFooterEnabled: e.REPLY_FOOTER_ENABLED === "true",
    toolLoopGuardEnabled: e.TOOL_LOOP_GUARD_ENABLED === "true", bgTimeoutSeconds: e.BG_TIMEOUT_SECONDS,
    reviewAutoEnabled: e.REVIEW_AUTO_ENABLED === "true",
    reviewAutoIntervalMinutes: e.REVIEW_AUTO_INTERVAL_MINUTES,
    reviewAutoMaxRunsPerDay: e.REVIEW_AUTO_MAX_RUNS_PER_DAY };
}
