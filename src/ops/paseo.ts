import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, resolve } from "node:path";
import { canonicalPath, expandPath } from "../config.js";
import {
  acquireExclusiveLock,
  closeQuietly,
  isMissing,
  optionalStat,
  readSafeUtf8Snapshot,
  sameNode,
  snapshotDirChain,
  verifyDirChain,
  type DirChainEntry,
  type ExclusiveLockHandle,
} from "../bridge/safe-io.js";
import {
  discoverProfiles,
  ProfileError,
  readProfileEnv,
  resolveProfileLayout,
  validateProfileName,
  type ProfileLayout,
} from "../profiles.js";
import { DEFAULT_BACKEND, isAgentBackendKind, type AgentBackendKind } from "../backend/types.js";

const PASEO_CONFIG_MAX_BYTES = 2 * 1024 * 1024;
const PROVIDERS_MAP_MAX_BYTES = 64 * 1024;
const PROVIDER_ID_RE = /^[a-z][a-z0-9-]*$/;
// Must match better-paseo-antigravity/server/provider-config.ts suffix validation.
const BPA_SUFFIX_RE = /^[a-z0-9][a-z0-9-]*$/;
const PROXY_SOURCE_RE = /^[A-Za-z0-9._-]{1,32}$/;
const BPA_PLUGIN_ID = "better-paseo-antigravity";
const BPA_PREFIX = `${BPA_PLUGIN_ID}-`;
const BRAIN_PLUGIN_ID = "paseo-wanda-brain";

const RESERVED_PROVIDER_IDS = new Set([
  "acp",
  "antigravity",
  "better-paseo-antigravity",
  "claude",
  "codex",
  "copilot",
  "muse",
  "omp",
  "opencode",
  "pi",
]);

type ProxyMode = "plugin" | "acp";
export type PaseoAgyMode = "auto" | ProxyMode;

// Proxy slots share a backend. Hook slots must match the exact built-in provider they extend.
type PaseoBackend = { type: "proxy" } | {
  type: "hooks";
  name: string;
  models(current: Record<string, unknown> | undefined, providers: Record<string, unknown>, bot: BotMetadata): unknown[] | undefined;
};
const paseoBackends = {
  agy: { type: "proxy" },
  claude: { type: "hooks", name: "Claude", models: () => undefined },
  codex: { type: "hooks", name: "Codex", models: () => undefined },
  pi: {
    type: "hooks", name: "Pi",
    models: (current, providers, bot) => buildPiModels(current, isPlainObject(providers.pi) ? providers.pi : undefined, bot.piModel),
  },
} satisfies Record<AgentBackendKind, PaseoBackend>;

type HookMode = { [K in AgentBackendKind]: typeof paseoBackends[K]["type"] extends "hooks" ? K : never }[AgentBackendKind];
type ProviderMode = ProxyMode | HookMode;

function isHookMode(value: unknown): value is HookMode {
  return isAgentBackendKind(value) && paseoBackends[value].type === "hooks";
}

function providerMode(backend: AgentBackendKind, proxyMode: ProxyMode): ProviderMode {
  return isHookMode(backend) ? backend : proxyMode;
}

function sameBackend(mode: ProviderMode, expected: ProviderMode): boolean {
  return isHookMode(expected) ? mode === expected : !isHookMode(mode);
}

export type PaseoSubcommand = "status" | "sync" | "unlink";

export interface ParsedPaseoArgs {
  action: PaseoSubcommand;
  all: boolean;
  dryRun: boolean;
  json: boolean;
  mode: PaseoAgyMode;
  providerId?: string;
  label?: string;
  installPlugin: boolean;
  reload: boolean;
  paseoHome?: string;
}

export interface PaseoExecResult {
  status: number;
  stdout: string;
  stderr: string;
}

export interface PaseoCommandDeps {
  home?: string;
  appRoot?: string;
  env?: NodeJS.ProcessEnv;
  platform?: string;
  wandaHome: string;
  selectedProfile?: ProfileLayout;
  wandaBinary?: string;
  execPaseo?: (binary: string, args: string[]) => PaseoExecResult;
}

export interface PaseoBotStatusItem {
  profile: string;
  backend: AgentBackendKind;
  expectedProviderId: string;
  expectedMode: ProviderMode;
  configuredProviderId?: string;
  configuredMode?: ProviderMode;
  status: "synced" | "drift" | "unlinked" | "backend_mismatch";
  brainMapped?: boolean;
  note?: string;
}

export interface PaseoPlanChange {
  profile: string;
  backend: AgentBackendKind;
  providerId: string;
  mode: ProviderMode;
  action: "create" | "update" | "unchanged" | "remove" | "unmap" | "skip";
  label?: string;
  reason?: string;
}

export interface PaseoCommandResult {
  kind: "ok" | "error";
  action: PaseoSubcommand;
  exitCode: number;
  dryRun?: boolean;
  paseoHome: string;
  configPath: string;
  providersMapPath: string;
  pluginsEnabled: boolean;
  bpaPluginEnabled: boolean;
  brainPluginEnabled: boolean;
  bots?: PaseoBotStatusItem[];
  changes?: PaseoPlanChange[];
  warnings: string[];
  nextSteps: string[];
  error?: string;
}

export const PASEO_USAGE = `Usage:
  wanda [-p <name>] paseo status [--all] [--json] [--paseo-home <dir>]
  wanda [-p <name>] paseo sync [--all] [--dry-run] [--mode auto|plugin|acp] [--provider-id <id>] [--label <text>] [--install-plugin] [--reload] [--json] [--paseo-home <dir>]
  wanda [-p <name>] paseo unlink [--all] [--dry-run] [--provider-id <id>] [--reload] [--json] [--paseo-home <dir>]

Options:
  --all               Operate on all discovered Wanda bots (default + ~/.wanda/bots/*)
  --dry-run           Show planned changes without modifying Paseo or Wanda config files
  --mode <mode>       For agy bots: auto (default: use better-paseo-antigravity when enabled, else generic ACP), plugin, or acp
  --provider-id <id>  Override target Paseo provider ID (single-bot only)
  --label <text>      Override Paseo display label (single-bot only)
  --install-plugin    Install bundled paseo-wanda-brain plugin when Pi, Claude or Codex bots need it (requires pluginsEnabled: true in Paseo)
  --reload            Reload affected Paseo plugin(s) and Paseo config after writing
  --paseo-home <dir>  Override Paseo home directory (default: PASEO_HOME or ~/.paseo)
  --json              Output machine-readable JSON`;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function shellQuote(value: string): string {
  return /^[A-Za-z0-9._/@:~-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

function sameJsonValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function safeFail(): never {
  throw new Error("unsafe_config_file");
}

function isPrivateFileUntrusted(stat: fs.Stats, platform: string): boolean {
  if (platform === "win32") return false;
  if ((stat.mode & 0o022) !== 0) return true;
  if (typeof process.getuid === "function" && stat.uid !== process.getuid()) return true;
  return false;
}

function isParentDirUntrusted(stat: fs.Stats, platform: string): boolean {
  if (platform === "win32") return false;
  if ((stat.mode & 0o002) !== 0) return true;
  if (typeof process.getuid === "function" && stat.uid !== process.getuid()) return true;
  return false;
}

export function parsePaseoArgs(args: string[]): ParsedPaseoArgs {
  const action = args[0];
  if (action !== "status" && action !== "sync" && action !== "unlink") throw new Error("usage");
  const parsed: ParsedPaseoArgs = {
    action,
    all: false,
    dryRun: false,
    json: false,
    mode: "auto",
    installPlugin: false,
    reload: false,
  };
  const seen = new Set<string>();
  for (let i = 1; i < args.length; i++) {
    const arg = args[i]!;
    if (seen.has(arg)) throw new Error("usage");
    seen.add(arg);
    if (arg === "--all") { parsed.all = true; continue; }
    if (arg === "--json") { parsed.json = true; continue; }
    if (arg === "--dry-run" && action !== "status") { parsed.dryRun = true; continue; }
    if (arg === "--install-plugin" && action === "sync") { parsed.installPlugin = true; continue; }
    if (arg === "--reload" && action !== "status") { parsed.reload = true; continue; }
    const nextValue = () => {
      const value = args[++i];
      if (!value || value.startsWith("--")) throw new Error("usage");
      return value;
    };
    if (arg === "--paseo-home") { parsed.paseoHome = nextValue(); continue; }
    if (arg === "--mode" && action === "sync") {
      const value = nextValue();
      if (value !== "auto" && value !== "plugin" && value !== "acp") throw new Error("usage");
      parsed.mode = value;
      continue;
    }
    if (arg === "--provider-id" && action !== "status") { parsed.providerId = nextValue(); continue; }
    if (arg === "--label" && action === "sync") { parsed.label = nextValue(); continue; }
    throw new Error("usage");
  }
  if (parsed.all && (parsed.providerId || parsed.label)) throw new Error("usage");
  return parsed;
}

function resolvePaseoHome(override: string | undefined, env: NodeJS.ProcessEnv, home: string): string {
  return expandPath(override?.trim() || env.PASEO_HOME?.trim() || "~/.paseo", home);
}

function resolveProvidersMapPath(wandaHome: string, env: NodeJS.ProcessEnv, home: string): string {
  return env.WANDA_PASEO_PROVIDERS_FILE?.trim()
    ? expandPath(env.WANDA_PASEO_PROVIDERS_FILE, home)
    : resolve(wandaHome, "paseo-providers.json");
}

function resolveWandaBinary(wandaHome: string, home: string, override?: string): string {
  if (override?.trim()) return override.trim();
  for (const candidate of [resolve(home, ".local/bin/wanda"), resolve(wandaHome, "bin/wanda")]) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return "wanda";
}

function resolvePaseoBinary(env: NodeJS.ProcessEnv, platform: string): string | undefined {
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const candidate = resolve(dir, "paseo");
    try { fs.accessSync(candidate, fs.constants.X_OK); return candidate; } catch { /* continue */ }
  }
  if (platform === "darwin") {
    const bundled = "/Applications/Paseo.app/Contents/Resources/bin/paseo";
    try { fs.accessSync(bundled, fs.constants.X_OK); return bundled; } catch { /* continue */ }
  }
  return undefined;
}

interface SafeJsonRead {
  exists: boolean;
  data: Record<string, unknown>;
  stat?: fs.Stats;
  dirs?: DirChainEntry[];
}

function readJsonFileSafe(
  filePath: string,
  maxBytes: number,
  options: { requirePrivate?: boolean; platform: string },
): SafeJsonRead {
  const parent = dirname(filePath);
  if (!fs.existsSync(parent)) return { exists: false, data: {} };
  const dirs = snapshotDirChain(parent, safeFail);
  if (options.requirePrivate && isParentDirUntrusted(dirs[0]!.stat, options.platform)) {
    throw new Error("unsafe_parent_permissions");
  }
  const snap = readSafeUtf8Snapshot(filePath, maxBytes, () => verifyDirChain(dirs, safeFail), safeFail, {
    allowMissing: true,
  });
  if (!snap) return { exists: false, data: {}, dirs };
  if (options.requirePrivate && isPrivateFileUntrusted(snap.stat, options.platform)) {
    throw new Error("unsafe_config_permissions");
  }
  let parsed: unknown;
  try { parsed = JSON.parse(snap.text.replace(/^\uFEFF/, "")); }
  catch { throw new Error("invalid_json"); }
  if (!isPlainObject(parsed)) throw new Error("invalid_json_shape");
  return { exists: true, data: parsed, stat: snap.stat, dirs };
}

function writeJsonAtomic(
  filePath: string,
  content: string,
  options: {
    expectedStat?: fs.Stats;
    dirs?: DirChainEntry[];
    mode?: number;
    tightenParentTo0700?: boolean;
    requirePrivate?: boolean;
    platform: string;
  },
): void {
  const parent = dirname(filePath);
  if (!fs.existsSync(parent)) {
    fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  }
  const dirs = options.dirs ?? snapshotDirChain(parent, safeFail);
  verifyDirChain(dirs, safeFail);
  if (options.requirePrivate && isParentDirUntrusted(dirs[0]!.stat, options.platform)) {
    throw new Error("unsafe_parent_permissions");
  }

  const before = optionalStat(filePath);
  if (before && (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1)) safeFail();
  if (before && options.requirePrivate && isPrivateFileUntrusted(before, options.platform)) {
    throw new Error("unsafe_config_permissions");
  }
  if (options.expectedStat) {
    if (
      !before || !sameNode(before, options.expectedStat) ||
      before.size !== options.expectedStat.size ||
      before.mtimeMs !== options.expectedStat.mtimeMs ||
      before.ctimeMs !== options.expectedStat.ctimeMs
    ) {
      throw new Error("concurrent_modification");
    }
  } else if (before !== undefined) {
    throw new Error("concurrent_modification");
  }

  const fileMode = options.mode ?? (before ? (before.mode & 0o777) : 0o600);
  const temp = `${filePath}.tmp.${randomBytes(8).toString("hex")}`;
  let fd: number | undefined;
  let dirFd: number | undefined;
  let created = false;
  const verifyTarget = () => {
    verifyDirChain(dirs, safeFail);
    const current = optionalStat(filePath);
    if (before) {
      if (
        !current || !sameNode(current, before) || !current.isFile() || current.isSymbolicLink() ||
        current.nlink !== 1 || current.size !== before.size ||
        current.mtimeMs !== before.mtimeMs || current.ctimeMs !== before.ctimeMs
      ) {
        throw new Error("concurrent_modification");
      }
    } else if (current !== undefined) {
      throw new Error("concurrent_modification");
    }
  };

  try {
    verifyTarget();
    dirFd = fs.openSync(parent, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    if (!sameNode(fs.fstatSync(dirFd), dirs[0]!.stat)) safeFail();
    if (options.tightenParentTo0700) {
      fs.fchmodSync(dirFd, 0o700);
    }
    fd = fs.openSync(temp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, fileMode);
    created = true;
    try { fs.fchmodSync(fd, fileMode); } catch { /* best-effort */ }
    verifyTarget();
    fs.writeFileSync(fd, content, "utf8");
    fs.fsyncSync(fd);
    const tempStat = fs.lstatSync(temp);
    if (!sameNode(tempStat, fs.fstatSync(fd)) || !tempStat.isFile() || tempStat.nlink !== 1) safeFail();
    verifyTarget();
    fs.renameSync(temp, filePath);
    created = false;
    try { fs.fsyncSync(dirFd); } catch { /* best-effort dir fsync after atomic rename */ }
  } finally {
    closeQuietly(fd);
    closeQuietly(dirFd);
    if (created) {
      try { verifyDirChain(dirs, safeFail); fs.unlinkSync(temp); } catch { /* ignore */ }
    }
  }
}

interface BotMetadata {
  profile: ProfileLayout;
  backend: AgentBackendKind;
  piModel?: string;
  historyArchiveEnabled: boolean;
  mcpEnabled: boolean;
}

function inspectBot(profile: ProfileLayout): BotMetadata {
  let env: NodeJS.ProcessEnv = {};
  try { env = readProfileEnv(profile); }
  catch (error) { if (!isMissing(error)) throw error; }
  const backend = env.AGENT_BACKEND?.trim() || DEFAULT_BACKEND;
  if (!isAgentBackendKind(backend)) {
    throw new ProfileError(`Unsupported AGENT_BACKEND "${backend}" for bot "${profile.name}".`);
  }
  const parseBool = (raw: string | undefined, fallback: boolean) => {
    const low = raw?.trim().toLowerCase();
    return low === "true" || low === "1" ? true : (low === "false" || low === "0" ? false : fallback);
  };
  return {
    profile,
    backend,
    piModel: env.PI_MODEL?.trim() || undefined,
    historyArchiveEnabled: parseBool(env.HISTORY_ARCHIVE_ENABLED, true),
    mcpEnabled: parseBool(env.WANDA_MCP_ENABLED, true),
  };
}

function profileSlug(profileName: string): string {
  const raw = profileName === "default" ? "wanda" : profileName;
  return raw.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "wanda";
}

function defaultLabel(profileName: string): string {
  const base = profileName === "default" ? "Wanda" : profileName.charAt(0).toUpperCase() + profileName.slice(1);
  return `${base} · 共享大脑`;
}

function expectedProviderIdFor(profileName: string, mode: ProviderMode): string {
  const slug = profileSlug(profileName);
  if (mode === "plugin") return `${BPA_PREFIX}${slug}`;
  return profileName === "default" ? "wanda" : `wanda-${slug}`;
}

function validateTargetProviderId(id: string, mode: ProviderMode): void {
  if (!PROVIDER_ID_RE.test(id)) {
    throw new ProfileError(`Invalid Paseo provider ID "${id}". Use lowercase letters, digits, and hyphens starting with a letter.`);
  }
  if (RESERVED_PROVIDER_IDS.has(id)) {
    throw new ProfileError(`Refusing to modify reserved Paseo provider ID "${id}".`);
  }
  if (mode === "plugin") {
    if (!id.startsWith(BPA_PREFIX)) {
      throw new ProfileError(`Plugin-mode agy provider IDs must start with "${BPA_PREFIX}" (received "${id}").`);
    }
    const suffix = id.slice(BPA_PREFIX.length);
    if (!BPA_SUFFIX_RE.test(suffix)) {
      throw new ProfileError(`Plugin-mode agy provider ID suffix "${suffix}" must start with a letter or digit.`);
    }
  } else if (id.startsWith(BPA_PREFIX)) {
    throw new ProfileError(`Provider ID "${id}" uses the "${BPA_PREFIX}" prefix reserved for better-paseo-antigravity plugin mode.`);
  }
}

interface AgyDetectContext {
  wandaHome: string;
  home: string;
  knownAcpProxyScripts: Set<string>;
}

function isWandaExecutable(cmd0: string): boolean {
  const base = basename(cmd0).toLowerCase();
  return base === "wanda" || base === "wanda.cmd" || base === "wanda.exe";
}

function isKnownWandaAcpProxyScript(cmd: string[], knownScripts: Set<string>): boolean {
  if (cmd.length < 2) return false;
  const base = basename(cmd[0]!).toLowerCase();
  if (base !== "node" && base !== "node.exe") return false;
  const script = cmd[1]!;
  return knownScripts.has(resolve(script)) || knownScripts.has(canonicalPath(script));
}

/** Strictly identifies a Wanda `acp-proxy` launch command matching parseProxyArgs() rules. */
function detectWandaAgyProfileFromEntry(entry: Record<string, unknown>, ctx: AgyDetectContext): string | undefined {
  const cmd = entry.command;
  if (!Array.isArray(cmd) || cmd.length < 2 || !cmd.every((item): item is string => typeof item === "string")) {
    return undefined;
  }

  let argsBeforeProxy: string[];
  let argsAfterProxy: string[];
  if (isWandaExecutable(cmd[0]!)) {
    const acpProxyIdx = cmd.indexOf("acp-proxy");
    if (acpProxyIdx < 1) return undefined;
    argsBeforeProxy = cmd.slice(1, acpProxyIdx);
    argsAfterProxy = cmd.slice(acpProxyIdx + 1);
  } else if (isKnownWandaAcpProxyScript(cmd, ctx.knownAcpProxyScripts)) {
    argsBeforeProxy = [];
    argsAfterProxy = cmd.slice(2);
  } else {
    return undefined;
  }

  // Match parseProxyArgs(): any --env-file before `--` (even after `acp`) indicates an independent env file.
  const endOfOptions = argsAfterProxy.indexOf("--");
  const proxyOptions = endOfOptions < 0 ? argsAfterProxy : argsAfterProxy.slice(0, endOfOptions);
  if (!argsAfterProxy.includes("acp")) return undefined;
  if (proxyOptions.some((arg) => arg === "--env-file" || arg.startsWith("--env-file="))) {
    return undefined;
  }

  let selected: string | undefined;
  for (let i = 0; i < argsBeforeProxy.length; i++) {
    const arg = argsBeforeProxy[i]!;
    if (arg === "-p" || arg === "--profile" || arg === "-b" || arg === "--bot") {
      const value = argsBeforeProxy[++i];
      if (!value || value.startsWith("-") || selected !== undefined) return undefined;
      selected = value.trim();
      continue;
    }
    if (arg.startsWith("--profile=") || arg.startsWith("--bot=")) {
      if (selected !== undefined) return undefined;
      const value = arg.slice(arg.indexOf("=") + 1).trim();
      if (!value) return undefined;
      selected = value;
      continue;
    }
    return undefined;
  }

  if (entry.env !== undefined && !isPlainObject(entry.env)) return undefined;
  const envObj = isPlainObject(entry.env) ? entry.env : undefined;
  if (envObj) {
    if (typeof envObj.WANDA_ENV_FILE === "string" && envObj.WANDA_ENV_FILE.trim()) return undefined;
    if (typeof envObj.AGY_BOT_ENV_FILE === "string" && envObj.AGY_BOT_ENV_FILE.trim()) return undefined;
    if (typeof envObj.WANDA_HOME === "string" && envObj.WANDA_HOME.trim()) {
      if (canonicalPath(expandPath(envObj.WANDA_HOME, ctx.home)) !== canonicalPath(ctx.wandaHome)) {
        return undefined;
      }
    }
  }

  if (selected) return selected;
  const envProfile = typeof envObj?.WANDA_PROFILE === "string"
    ? envObj.WANDA_PROFILE.trim()
    : (typeof envObj?.WANDA_BOT === "string" ? envObj.WANDA_BOT.trim() : "");
  return envProfile || "default";
}

function detectAgyEntryMode(providerId: string, entry: Record<string, unknown>): "plugin" | "acp" | undefined {
  if (providerId.startsWith(BPA_PREFIX) && BPA_SUFFIX_RE.test(providerId.slice(BPA_PREFIX.length)) && !Object.hasOwn(entry, "extends")) {
    return "plugin";
  }
  return entry.extends === "acp" ? "acp" : undefined;
}

type BrainBindingInspection =
  | { kind: "absent" }
  | { kind: "profile"; profile: string }
  | { kind: "external_or_invalid" };

function isValidProfileOrDefault(name: string): boolean {
  if (name === "default") return true;
  try { validateProfileName(name); return true; } catch { return false; }
}

function inspectBrainBinding(brainProviders: Record<string, unknown>, providerId: string): BrainBindingInspection {
  if (!(providerId in brainProviders)) return { kind: "absent" };
  const raw = brainProviders[providerId];
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return trimmed && isValidProfileOrDefault(trimmed) ? { kind: "profile", profile: trimmed } : { kind: "external_or_invalid" };
  }
  if (!isPlainObject(raw)) return { kind: "external_or_invalid" };
  if (raw.envFile !== undefined) return { kind: "external_or_invalid" };
  if (raw.archiveHistory !== undefined && typeof raw.archiveHistory !== "boolean") return { kind: "external_or_invalid" };
  if (raw.mcpEnabled !== undefined && typeof raw.mcpEnabled !== "boolean") return { kind: "external_or_invalid" };
  if (raw.proxySource !== undefined && (typeof raw.proxySource !== "string" || !PROXY_SOURCE_RE.test(raw.proxySource.trim()))) {
    return { kind: "external_or_invalid" };
  }
  if (raw.profile === undefined) return { kind: "profile", profile: "default" };
  if (typeof raw.profile === "string" && raw.profile.trim() && isValidProfileOrDefault(raw.profile.trim())) {
    return { kind: "profile", profile: raw.profile.trim() };
  }
  return { kind: "external_or_invalid" };
}

interface ManagedProviderRecord {
  profile: string;
  mode: ProviderMode;
  paseoHome?: string;
}

function validateAndExtractObjects(paseoConfig: Record<string, unknown>, brainMap: Record<string, unknown>) {
  if (paseoConfig.agents !== undefined && !isPlainObject(paseoConfig.agents)) throw new Error("invalid_paseo_agents_shape");
  const agents: Record<string, unknown> = isPlainObject(paseoConfig.agents) ? paseoConfig.agents : {};
  if (agents.providers !== undefined && !isPlainObject(agents.providers)) throw new Error("invalid_paseo_providers_shape");
  const paseoProviders: Record<string, unknown> = isPlainObject(agents.providers) ? agents.providers : {};

  if (brainMap.providers !== undefined && !isPlainObject(brainMap.providers)) throw new Error("invalid_brain_providers_shape");
  if (brainMap.wandaBinary !== undefined && (typeof brainMap.wandaBinary !== "string" || !brainMap.wandaBinary.trim())) {
    throw new Error("invalid_brain_config_shape");
  }
  if (brainMap.wandaHome !== undefined && (typeof brainMap.wandaHome !== "string" || !brainMap.wandaHome.trim())) {
    throw new Error("invalid_brain_config_shape");
  }
  const brainProviders: Record<string, unknown> = isPlainObject(brainMap.providers) ? brainMap.providers : {};

  const managedProviders: Record<string, ManagedProviderRecord> = {};
  if (brainMap.managedProviders !== undefined) {
    if (!isPlainObject(brainMap.managedProviders)) throw new Error("invalid_managed_providers_shape");
    for (const [id, entry] of Object.entries(brainMap.managedProviders)) {
      if (
        !isPlainObject(entry) ||
        typeof entry.profile !== "string" ||
        !entry.profile.trim() ||
        !isValidProfileOrDefault(entry.profile.trim()) ||
        (entry.mode !== "plugin" && entry.mode !== "acp" && !isHookMode(entry.mode)) ||
        (entry.paseoHome !== undefined && (typeof entry.paseoHome !== "string" || !entry.paseoHome.trim()))
      ) {
        throw new Error("invalid_managed_providers_shape");
      }
      managedProviders[id] = {
        profile: entry.profile.trim(),
        mode: entry.mode,
        ...(typeof entry.paseoHome === "string" ? { paseoHome: entry.paseoHome.trim() } : {}),
      };
    }
  }
  return { agents, paseoProviders, brainProviders, managedProviders };
}

interface MatchedBotProvider {
  providerId: string;
  mode: ProviderMode;
  ownedByWanda: boolean;
}

function findExistingBotProviders(
  profileName: string,
  paseoProviders: Record<string, unknown>,
  brainProviders: Record<string, unknown>,
  managedProviders: Record<string, ManagedProviderRecord>,
  detectCtx: AgyDetectContext,
  canonicalPaseoHome: string,
): MatchedBotProvider[] {
  const matches: MatchedBotProvider[] = [];
  for (const [id, rawEntry] of Object.entries(paseoProviders)) {
    if (RESERVED_PROVIDER_IDS.has(id) || !isPlainObject(rawEntry)) continue;
    const managed = managedProviders[id];
    const agyProfile = detectWandaAgyProfileFromEntry(rawEntry, detectCtx);
    const agyMode = detectAgyEntryMode(id, rawEntry);
    if (agyProfile === profileName && agyMode) {
      matches.push({
        providerId: id,
        mode: agyMode,
        ownedByWanda: managed?.profile === profileName && managed.mode === agyMode && managed.paseoHome === canonicalPaseoHome,
      });
      continue;
    }
    if (isHookMode(rawEntry.extends)) {
      const binding = inspectBrainBinding(brainProviders, id);
      if (binding.kind === "profile" && binding.profile === profileName) {
        matches.push({
          providerId: id,
          mode: rawEntry.extends,
          ownedByWanda: managed?.profile === profileName && managed.mode === rawEntry.extends && managed.paseoHome === canonicalPaseoHome,
        });
      }
    }
  }
  return matches.sort((a, b) => a.providerId.localeCompare(b.providerId));
}

function buildAgyCommand(wandaBinary: string, profileName: string): string[] {
  // Always pass explicit -p <profile> (including "default") to prevent ambient selector drift.
  return [wandaBinary, "-p", profileName, "acp-proxy", "acp", "--disable-telemetry", "--process-per-session"];
}

function buildPiModels(
  existingEntry: Record<string, unknown> | undefined,
  basePiEntry: Record<string, unknown> | undefined,
  preferredModel: string | undefined,
): unknown[] | undefined {
  if (existingEntry && Array.isArray(existingEntry.models) && existingEntry.models.length > 0) return existingEntry.models;
  if (!basePiEntry || !Array.isArray(basePiEntry.models) || basePiEntry.models.length === 0) return undefined;
  const cloned = structuredClone(basePiEntry.models) as unknown[];
  if (preferredModel && cloned.some((m) => isPlainObject(m) && m.id === preferredModel)) {
    for (const item of cloned) {
      if (!isPlainObject(item)) continue;
      if (item.id === preferredModel) item.isDefault = true;
      else delete item.isDefault;
    }
  }
  return cloned;
}

function detectPluginEnabled(config: Record<string, unknown>, pluginId: string): boolean {
  if (config.pluginsEnabled !== true) return false;
  const plugins = isPlainObject(config.plugins) ? config.plugins : undefined;
  const entry = plugins && isPlainObject(plugins[pluginId]) ? plugins[pluginId] : undefined;
  return Boolean(entry && entry.enabled !== false);
}

function resolveTargetBots(args: ParsedPaseoArgs, deps: PaseoCommandDeps): { bots: BotMetadata[]; warnings: string[] } {
  const home = deps.home ?? homedir();
  const platform = deps.platform ?? process.platform;
  if (args.all) {
    const discovery = discoverProfiles(deps.wandaHome, { home, platform });
    return { bots: discovery.profiles.map(inspectBot), warnings: [...discovery.warnings] };
  }
  const layout = deps.selectedProfile ?? resolveProfileLayout(deps.wandaHome, "default", platform, home);
  return { bots: [inspectBot(layout)], warnings: [] };
}

function defaultExecPaseo(binary: string, args: string[]): PaseoExecResult {
  const result = spawnSync(binary, args, { encoding: "utf8", shell: false, timeout: 30_000 });
  return { status: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

export function runPaseoCommand(args: ParsedPaseoArgs, deps: PaseoCommandDeps): PaseoCommandResult {
  const home = deps.home ?? homedir();
  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const defaultPaseoHome = expandPath(env.PASEO_HOME?.trim() || "~/.paseo", home);
  const paseoHome = resolvePaseoHome(args.paseoHome, env, home);
  const canonicalPaseoHome = canonicalPath(paseoHome);
  const targetIsDefaultDaemon = !args.paseoHome && !env.PASEO_HOST?.trim() && paseoHome === defaultPaseoHome;
  const configPath = resolve(paseoHome, "config.json");
  const providersMapPath = resolveProvidersMapPath(deps.wandaHome, env, home);
  const wandaBinary = resolveWandaBinary(deps.wandaHome, home, deps.wandaBinary);
  const warnings: string[] = [];
  const nextSteps: string[] = [];

  let pluginsEnabled = false;
  let bpaPluginEnabled = false;
  let brainPluginEnabled = false;
  let changes: PaseoPlanChange[] | undefined;

  const failResult = (error: string, customNextSteps?: string[]): PaseoCommandResult => ({
    kind: "error",
    action: args.action,
    exitCode: 1,
    dryRun: args.dryRun,
    paseoHome,
    configPath,
    providersMapPath,
    pluginsEnabled,
    bpaPluginEnabled,
    brainPluginEnabled,
    ...(changes ? { changes } : {}),
    warnings,
    nextSteps: customNextSteps ?? nextSteps,
    error,
  });

  const knownAcpProxyScripts = new Set<string>();
  for (const root of [deps.appRoot, resolve(deps.wandaHome, "app")]) {
    if (!root) continue;
    const script = resolve(root, "dist", "acp-proxy.js");
    knownAcpProxyScripts.add(script);
    knownAcpProxyScripts.add(canonicalPath(script));
  }
  const detectCtx: AgyDetectContext = { wandaHome: deps.wandaHome, home, knownAcpProxyScripts };

  // Cooperative lock protects read-modify-write across concurrent wanda paseo invocations.
  let syncLock: ExclusiveLockHandle | undefined;
  if (args.action !== "status" && !args.dryRun) {
    try {
      if (!fs.existsSync(deps.wandaHome)) fs.mkdirSync(deps.wandaHome, { recursive: true, mode: 0o700 });
      const wandaHomeDirs = snapshotDirChain(deps.wandaHome, safeFail);
      syncLock = acquireExclusiveLock(
        resolve(deps.wandaHome, "paseo-sync.lock"),
        () => verifyDirChain(wandaHomeDirs, safeFail),
        { waitMs: 5000, busy: () => { throw new Error("paseo_sync_busy"); }, fail: safeFail },
      );
    } catch (error) {
      return failResult(`Failed to acquire Wanda Paseo lock (${(error as Error).message}).`);
    }
  }

  try {
    let paseoConfigSnap: SafeJsonRead;
    try { paseoConfigSnap = readJsonFileSafe(configPath, PASEO_CONFIG_MAX_BYTES, { platform }); }
    catch (error) { return failResult(`Failed to safely read Paseo config (${(error as Error).message}).`); }

    let brainMapSnap: SafeJsonRead;
    try { brainMapSnap = readJsonFileSafe(providersMapPath, PROVIDERS_MAP_MAX_BYTES, { requirePrivate: true, platform }); }
    catch (error) { return failResult(`Failed to safely read ${providersMapPath} (${(error as Error).message}).`); }

    const paseoConfig = structuredClone(paseoConfigSnap.data);
    const brainMap = structuredClone(brainMapSnap.data);

    let agents: Record<string, unknown>;
    let paseoProviders: Record<string, unknown>;
    let brainProviders: Record<string, unknown>;
    let managedProviders: Record<string, ManagedProviderRecord>;
    try {
      ({ agents, paseoProviders, brainProviders, managedProviders } = validateAndExtractObjects(paseoConfig, brainMap));
    } catch (error) {
      return failResult(`Refusing to modify malformed config structure (${(error as Error).message}).`);
    }

    pluginsEnabled = paseoConfig.pluginsEnabled === true;
    bpaPluginEnabled = detectPluginEnabled(paseoConfig, BPA_PLUGIN_ID);
    brainPluginEnabled = detectPluginEnabled(paseoConfig, BRAIN_PLUGIN_ID);

    const { bots, warnings: discoveryWarnings } = resolveTargetBots(args, deps);
    warnings.push(...discoveryWarnings);

    const proxyModeForSync: ProxyMode =
      args.mode === "plugin" ? "plugin"
      : args.mode === "acp" ? "acp"
      : (bpaPluginEnabled ? "plugin" : "acp");

    if (args.action === "status") {
      const items: PaseoBotStatusItem[] = bots.map((bot) => {
        const expectedMode = providerMode(bot.backend, bpaPluginEnabled ? "plugin" : "acp");
        const existing = findExistingBotProviders(bot.profile.name, paseoProviders, brainProviders, managedProviders, detectCtx, canonicalPaseoHome);
        const preferred = existing.find((e) => sameBackend(e.mode, expectedMode)) ?? existing[0];
        const expectedId = preferred?.providerId ?? expectedProviderIdFor(bot.profile.name, expectedMode);

        if (!preferred) {
          return { profile: bot.profile.name, backend: bot.backend, expectedProviderId: expectedId, expectedMode, status: "unlinked", brainMapped: false };
        }
        if (!sameBackend(preferred.mode, expectedMode)) {
          return {
            profile: bot.profile.name,
            backend: bot.backend,
            expectedProviderId: expectedProviderIdFor(bot.profile.name, expectedMode),
            expectedMode,
            configuredProviderId: preferred.providerId,
            configuredMode: preferred.mode,
            status: "backend_mismatch",
            brainMapped: inspectBrainBinding(brainProviders, preferred.providerId).kind === "profile",
            note: `Configured as ${preferred.mode}, but bot backend is ${bot.backend}.`,
          };
        }

        let status: PaseoBotStatusItem["status"] = "synced";
        let note: string | undefined;
        const entry = paseoProviders[preferred.providerId] as Record<string, unknown>;
        if (entry.enabled === false) {
          status = "drift";
          note = "Provider is disabled (enabled: false) in Paseo config.";
        } else if (!isHookMode(expectedMode)) {
          if (!sameJsonValue(entry.command, buildAgyCommand(wandaBinary, bot.profile.name))) {
            status = "drift";
            note = "Launch command differs from current wanda binary/flags.";
          } else if (preferred.mode === "plugin" && !bpaPluginEnabled) {
            status = "drift";
            note = "better-paseo-antigravity plugin is not enabled in Paseo.";
          }
        } else if (!brainPluginEnabled) {
          status = "drift";
          note = "paseo-wanda-brain plugin is not enabled in Paseo.";
        }

        const brainState = inspectBrainBinding(brainProviders, preferred.providerId);
        return {
          profile: bot.profile.name,
          backend: bot.backend,
          expectedProviderId: expectedId,
          expectedMode: preferred.mode,
          configuredProviderId: preferred.providerId,
          configuredMode: preferred.mode,
          status,
          brainMapped: isHookMode(expectedMode) ? brainState.kind === "profile" && brainState.profile === bot.profile.name : undefined,
          ...(note ? { note } : {}),
        };
      });

      if (!brainPluginEnabled) {
        const hooks = new Set(items.map(i => i.backend).filter(isHookMode));
        for (const kind of hooks) {
          nextSteps.push(`Install and enable ${BRAIN_PLUGIN_ID} in Paseo so ${paseoBackends[kind].name} bots receive shared-brain hooks.`);
        }
      }
      return {
        kind: "ok", action: "status", exitCode: 0, paseoHome, configPath, providersMapPath,
        pluginsEnabled, bpaPluginEnabled, brainPluginEnabled, bots: items, warnings, nextSteps,
      };
    }

    changes = [];
    let paseoConfigDirty = false;
    let brainMapDirty = false;
    let bpaSlotStructureChanged = false;
    let needsBrainPlugin = false;

    if (args.action === "sync") {
      if (args.mode === "plugin" && !bpaPluginEnabled) {
        warnings.push(`[WARN] ${BPA_PLUGIN_ID} is not enabled in ${configPath}; plugin-mode slots require >= 0.12.0.`);
      }

      for (const bot of bots) {
        const targetMode = providerMode(bot.backend, proxyModeForSync);
        if (isHookMode(targetMode)) needsBrainPlugin = true;

        const existing = findExistingBotProviders(bot.profile.name, paseoProviders, brainProviders, managedProviders, detectCtx, canonicalPaseoHome);
        const existingSameMode = existing.find((e) => e.mode === targetMode);
        for (const other of existing.filter((e) => e.mode !== targetMode)) {
          warnings.push(
            `[WARN] Bot "${bot.profile.name}" also has an existing ${other.mode} provider "${other.providerId}" in Paseo; kept untouched to preserve old sessions.`,
          );
        }

        const targetId = args.providerId ?? existingSameMode?.providerId ?? expectedProviderIdFor(bot.profile.name, targetMode);
        validateTargetProviderId(targetId, targetMode);

        const brainInspect = inspectBrainBinding(brainProviders, targetId);
        const managedOwner = managedProviders[targetId];
        if (managedOwner && managedOwner.profile !== bot.profile.name) {
          throw new ProfileError(`Refusing to overwrite provider "${targetId}" already managed for bot "${managedOwner.profile}".`);
        }

        if (!isHookMode(targetMode)) {
          if (brainInspect.kind !== "absent") {
            throw new ProfileError(
              `Refusing to sync agy provider "${targetId}" because "${targetId}" already has a mapping in ${providersMapPath}. Remove the conflicting mapping or choose another --provider-id.`,
            );
          }
        } else if (brainInspect.kind === "external_or_invalid") {
          throw new ProfileError(
            `Refusing to overwrite independent envFile or unrecognized mapping for "${targetId}" in ${providersMapPath}.`,
          );
        } else if (brainInspect.kind === "profile" && brainInspect.profile !== bot.profile.name) {
          throw new ProfileError(
            `Refusing to overwrite existing ${providersMapPath} binding "${targetId}" owned by bot "${brainInspect.profile}".`,
          );
        }

        const currentEntry = isPlainObject(paseoProviders[targetId]) ? paseoProviders[targetId] : undefined;
        if (currentEntry) {
          const ownedByThisBot = isHookMode(targetMode)
            ? currentEntry.extends === targetMode && brainInspect.kind === "profile" && brainInspect.profile === bot.profile.name
            : detectAgyEntryMode(targetId, currentEntry) === targetMode && detectWandaAgyProfileFromEntry(currentEntry, detectCtx) === bot.profile.name;
          if (!ownedByThisBot) {
            throw new ProfileError(
              `Refusing to overwrite existing non-Wanda or differently bound Paseo provider "${targetId}". Choose another --provider-id or remove it manually first.`,
            );
          }
        }

        const label = args.label ?? (typeof currentEntry?.label === "string" && currentEntry.label.trim() ? currentEntry.label : defaultLabel(bot.profile.name));
        let nextEntry: Record<string, unknown>;
        let botBrainChanged = false;

        if (isHookMode(targetMode)) {
          const models = paseoBackends[targetMode].models(currentEntry, paseoProviders, bot);
          nextEntry = { ...(currentEntry ?? {}), extends: targetMode, label, ...(models ? { models } : {}) };
          const currentBinding = isPlainObject(brainProviders[targetId]) ? brainProviders[targetId] : undefined;
          const nextBinding: Record<string, unknown> = {
            ...(currentBinding ?? {}),
            profile: bot.profile.name,
            archiveHistory: currentBinding && typeof currentBinding.archiveHistory === "boolean"
              ? currentBinding.archiveHistory
              : bot.historyArchiveEnabled,
          };
          if (typeof brainMap.wandaBinary !== "string" || !brainMap.wandaBinary.trim()) {
            brainMap.wandaBinary = wandaBinary;
            brainMapDirty = true;
            botBrainChanged = true;
          }
          if (!sameJsonValue(brainProviders[targetId], nextBinding)) {
            brainProviders[targetId] = nextBinding;
            brainMapDirty = true;
            botBrainChanged = true;
          }
          if (!currentEntry && !managedProviders[targetId]) {
            managedProviders[targetId] = { profile: bot.profile.name, mode: targetMode, paseoHome: canonicalPaseoHome };
            brainMapDirty = true;
            botBrainChanged = true;
          }
        } else {
          nextEntry = {
            ...(currentEntry ?? {}),
            ...(targetMode === "acp" ? { extends: "acp" } : {}),
            label,
            command: buildAgyCommand(wandaBinary, bot.profile.name),
          };
          if (targetMode === "plugin") delete nextEntry.extends;
          if (!currentEntry && !managedProviders[targetId]) {
            managedProviders[targetId] = { profile: bot.profile.name, mode: targetMode, paseoHome: canonicalPaseoHome };
            brainMapDirty = true;
          }
        }

        const entryChanged = !currentEntry || !sameJsonValue(currentEntry, nextEntry);
        if (entryChanged) {
          if (!currentEntry && targetMode === "plugin") bpaSlotStructureChanged = true;
          paseoProviders[targetId] = nextEntry;
          paseoConfigDirty = true;
        }

        changes.push({
          profile: bot.profile.name,
          backend: bot.backend,
          providerId: targetId,
          mode: targetMode,
          action: !currentEntry ? "create" : (entryChanged || botBrainChanged ? "update" : "unchanged"),
          label,
        });
      }
    } else {
      // unlink
      if (args.providerId && RESERVED_PROVIDER_IDS.has(args.providerId)) {
        throw new ProfileError(`Refusing to modify reserved Paseo provider ID "${args.providerId}".`);
      }
      for (const bot of bots) {
        const existing = findExistingBotProviders(bot.profile.name, paseoProviders, brainProviders, managedProviders, detectCtx, canonicalPaseoHome);
        const targets = args.providerId ? existing.filter((e) => e.providerId === args.providerId) : existing;

        // Also clean up orphaned mappings/ownership left behind if an earlier unlink removed config.json
        // before paseo-providers.json finished writing (ensures retry convergence).
        const handledIds = new Set(targets.map((t) => t.providerId));
        const orphanIds = new Set<string>();
        for (const id of Object.keys(brainProviders)) {
          if (handledIds.has(id) || id in paseoProviders || RESERVED_PROVIDER_IDS.has(id)) continue;
          if (args.providerId && id !== args.providerId) continue;
          if (managedProviders[id]?.paseoHome && managedProviders[id]!.paseoHome !== canonicalPaseoHome) continue;
          const binding = inspectBrainBinding(brainProviders, id);
          if (binding.kind === "profile" && binding.profile === bot.profile.name) orphanIds.add(id);
        }
        for (const [id, managed] of Object.entries(managedProviders)) {
          if (handledIds.has(id) || id in paseoProviders || RESERVED_PROVIDER_IDS.has(id)) continue;
          if (args.providerId && id !== args.providerId) continue;
          if (managed.profile === bot.profile.name && (!managed.paseoHome || managed.paseoHome === canonicalPaseoHome)) {
            orphanIds.add(id);
          }
        }

        if (targets.length === 0 && orphanIds.size === 0) {
          if (args.providerId && args.providerId in paseoProviders) {
            throw new ProfileError(`Provider "${args.providerId}" is not managed for bot "${bot.profile.name}"; refusing to remove.`);
          }
          const mode = providerMode(bot.backend, proxyModeForSync);
          changes.push({
            profile: bot.profile.name,
            backend: bot.backend,
            providerId: args.providerId ?? expectedProviderIdFor(bot.profile.name, mode),
            mode,
            action: "skip",
            reason: "not_configured",
          });
          continue;
        }

        for (const target of targets) {
          if (RESERVED_PROVIDER_IDS.has(target.providerId)) {
            throw new ProfileError(`Refusing to modify reserved Paseo provider ID "${target.providerId}".`);
          }
          if (target.ownedByWanda && target.providerId in paseoProviders) {
            delete paseoProviders[target.providerId];
            paseoConfigDirty = true;
            if (target.mode === "plugin") bpaSlotStructureChanged = true;
          }
          let unmappedBrain = false;
          const brainInspect = inspectBrainBinding(brainProviders, target.providerId);
          if (brainInspect.kind === "profile" && brainInspect.profile === bot.profile.name) {
            delete brainProviders[target.providerId];
            brainMapDirty = true;
            unmappedBrain = true;
          }
          const managedRec = managedProviders[target.providerId];
          if (managedRec?.profile === bot.profile.name && (!managedRec.paseoHome || managedRec.paseoHome === canonicalPaseoHome)) {
            delete managedProviders[target.providerId];
            brainMapDirty = true;
          }
          changes.push({
            profile: bot.profile.name,
            backend: bot.backend,
            providerId: target.providerId,
            mode: target.mode,
            action: target.ownedByWanda ? "remove" : (unmappedBrain ? "unmap" : "skip"),
            ...(target.ownedByWanda ? {} : { reason: "manual_paseo_provider_preserved" }),
          });
        }

        for (const orphanId of [...orphanIds].sort()) {
          const managedRec = managedProviders[orphanId];
          const brainInspect = inspectBrainBinding(brainProviders, orphanId);
          if (brainInspect.kind === "profile" && brainInspect.profile === bot.profile.name) {
            delete brainProviders[orphanId];
            brainMapDirty = true;
          }
          if (managedRec?.profile === bot.profile.name && (!managedRec.paseoHome || managedRec.paseoHome === canonicalPaseoHome)) {
            delete managedProviders[orphanId];
            brainMapDirty = true;
          }
          changes.push({
            profile: bot.profile.name,
            backend: bot.backend,
            providerId: orphanId,
            // Legacy mappings without ownership metadata predate other hook providers.
            mode: managedRec?.mode ?? "pi",
            action: "unmap",
            reason: "orphan_mapping_cleaned",
          });
        }
      }
    }

    const execPaseo = deps.execPaseo ?? defaultExecPaseo;
    const pluginDir = deps.appRoot
      ? resolve(deps.appRoot, "plugins", BRAIN_PLUGIN_ID)
      : resolve(deps.wandaHome, "app", "plugins", BRAIN_PLUGIN_ID);
    const shouldInstallPlugin = args.action === "sync" && needsBrainPlugin && !brainPluginEnabled && args.installPlugin && !args.dryRun;
    const shouldReloadBpaPlugin = bpaPluginEnabled && (bpaSlotStructureChanged || changes.some((c) => c.mode === "plugin"));
    let paseoBinForActions: string | undefined;

    // Preflight ALL external gates BEFORE persisting any config file.
    if (shouldInstallPlugin) {
      if (!targetIsDefaultDaemon) {
        return failResult(
          "Refusing to run --install-plugin when targeting a non-default Paseo home or remote PASEO_HOST; install the plugin on that daemon manually.",
          [`paseo plugin install ${shellQuote(pluginDir)}`],
        );
      }
      if (!pluginsEnabled) {
        return failResult(
          "Paseo plugins are disabled (pluginsEnabled is not true); refusing to enable plugins automatically.",
          ["Enable plugins in Paseo (Settings -> Plugins -> Enable plugins), then re-run with --install-plugin."],
        );
      }
      paseoBinForActions = deps.execPaseo ? "paseo" : resolvePaseoBinary(env, platform);
      if (!paseoBinForActions) return failResult("paseo CLI not found in PATH.", [`paseo plugin install ${shellQuote(pluginDir)}`]);
      if (!fs.existsSync(resolve(pluginDir, "paseo-plugin.json"))) {
        return failResult(`Bundled plugin directory not found at ${pluginDir}.`);
      }
    }

    if (args.reload && !args.dryRun) {
      if (!targetIsDefaultDaemon) {
        return failResult(
          "Refusing to run --reload against default daemon when --paseo-home or PASEO_HOST targets another daemon.",
          [shouldReloadBpaPlugin ? `paseo plugin reload ${BPA_PLUGIN_ID} && paseo reload` : "paseo reload"],
        );
      }
      paseoBinForActions ??= deps.execPaseo ? "paseo" : resolvePaseoBinary(env, platform);
      if (!paseoBinForActions) return failResult("paseo CLI not found in PATH; cannot reload Paseo.", ["paseo reload"]);
    }

    // Serialize and enforce byte budgets BEFORE writing either file.
    let nextPaseoText: string | undefined;
    let nextBrainText: string | undefined;
    if (paseoConfigDirty) {
      agents.providers = paseoProviders;
      paseoConfig.agents = agents;
      nextPaseoText = JSON.stringify(paseoConfig, null, 2) + "\n";
      if (Buffer.byteLength(nextPaseoText, "utf8") > PASEO_CONFIG_MAX_BYTES) {
        return failResult(`Serialized ${configPath} exceeds ${PASEO_CONFIG_MAX_BYTES} byte safety limit.`);
      }
    }
    if (brainMapDirty) {
      brainMap.providers = brainProviders;
      if (Object.keys(managedProviders).length > 0) brainMap.managedProviders = managedProviders;
      else delete brainMap.managedProviders;
      nextBrainText = JSON.stringify(brainMap, null, 2) + "\n";
      if (Buffer.byteLength(nextBrainText, "utf8") > PROVIDERS_MAP_MAX_BYTES) {
        return failResult(`Serialized ${providersMapPath} exceeds ${PROVIDERS_MAP_MAX_BYTES} byte safety limit.`);
      }
    }

    // Persist in safe convergence order (no cross-file rollback that could overwrite external edits):
    // - sync: write paseo-providers.json first, then Paseo config.json
    // - unlink: write Paseo config.json first, then paseo-providers.json
    if (!args.dryRun) {
      const tightenBrainParent = canonicalPath(dirname(providersMapPath)) === canonicalPath(deps.wandaHome);
      const writePaseo = () => {
        if (nextPaseoText !== undefined) {
          writeJsonAtomic(configPath, nextPaseoText, {
            expectedStat: paseoConfigSnap.stat,
            dirs: paseoConfigSnap.dirs,
            platform,
          });
        }
      };
      const writeBrain = () => {
        if (nextBrainText !== undefined) {
          writeJsonAtomic(providersMapPath, nextBrainText, {
            expectedStat: brainMapSnap.stat,
            dirs: brainMapSnap.dirs,
            mode: 0o600,
            tightenParentTo0700: tightenBrainParent,
            requirePrivate: true,
            platform,
          });
        }
      };
      try {
        if (args.action === "sync") { writeBrain(); writePaseo(); }
        else { writePaseo(); writeBrain(); }
      } catch (error) {
        return failResult(`Failed to persist configuration (${(error as Error).message}); re-run the command to converge.`);
      }
    }

    if (shouldInstallPlugin && paseoBinForActions) {
      const installRes = execPaseo(paseoBinForActions, ["plugin", "install", pluginDir]);
      if (installRes.status !== 0) {
        return failResult(
          `Failed to install ${BRAIN_PLUGIN_ID} via paseo CLI (exit ${installRes.status}).`,
          [`paseo plugin install ${shellQuote(pluginDir)}`],
        );
      }
    } else if (args.action === "sync" && needsBrainPlugin && !brainPluginEnabled) {
      nextSteps.push(`paseo plugin install ${shellQuote(pluginDir)}`);
    }

    if (args.reload && !args.dryRun && paseoBinForActions) {
      if (shouldReloadBpaPlugin) {
        const plugReload = execPaseo(paseoBinForActions, ["plugin", "reload", BPA_PLUGIN_ID]);
        if (plugReload.status !== 0) {
          return failResult(
            `paseo plugin reload ${BPA_PLUGIN_ID} failed (exit ${plugReload.status}).`,
            [`paseo plugin reload ${BPA_PLUGIN_ID} && paseo reload`],
          );
        }
      }
      const cfgReload = execPaseo(paseoBinForActions, ["reload"]);
      if (cfgReload.status !== 0) {
        return failResult(`paseo reload failed (exit ${cfgReload.status}).`, ["paseo reload"]);
      }
    } else if (paseoConfigDirty) {
      nextSteps.push(
        bpaSlotStructureChanged && bpaPluginEnabled
          ? `paseo plugin reload ${BPA_PLUGIN_ID} && paseo reload`
          : "paseo reload",
      );
    }

    return {
      kind: "ok", action: args.action, exitCode: 0, dryRun: args.dryRun,
      paseoHome, configPath, providersMapPath, pluginsEnabled, bpaPluginEnabled, brainPluginEnabled,
      changes, warnings, nextSteps,
    };
  } finally {
    syncLock?.release();
  }
}

export function formatPaseoResult(result: PaseoCommandResult): string {
  const lines: string[] = [];
  if (result.kind === "error") {
    lines.push(`[FAIL] ${result.error ?? "Paseo operation failed."}`);
  } else if (result.action === "status") {
    lines.push(`Paseo Home: ${result.paseoHome}`);
    lines.push(
      `Plugins: enabled=${result.pluginsEnabled ? "yes" : "no"} · ${BPA_PLUGIN_ID}=${result.bpaPluginEnabled ? "on" : "off"} · ${BRAIN_PLUGIN_ID}=${result.brainPluginEnabled ? "on" : "off"}`,
    );
    if (!result.bots?.length) lines.push("No Wanda bots discovered.");
    else {
      for (const bot of result.bots) {
        const target = bot.configuredProviderId ?? bot.expectedProviderId;
        lines.push(`- ${bot.profile} (${bot.backend}) -> ${target} [${bot.status}]${bot.note ? ` — ${bot.note}` : ""}`);
      }
    }
  } else {
    lines.push(`Paseo ${result.action}${result.dryRun ? " (dry-run)" : ""}: ${result.configPath}`);
    for (const change of result.changes ?? []) {
      const extra = change.reason ? ` (${change.reason})` : (change.label ? ` — ${change.label}` : "");
      lines.push(`- [${change.action}] ${change.profile} (${change.backend}/${change.mode}) -> ${change.providerId}${extra}`);
    }
  }
  for (const warning of result.warnings) lines.push(warning);
  if (result.nextSteps.length) {
    lines.push("Next:");
    for (const step of result.nextSteps) lines.push(`  ${step}`);
  }
  return lines.join("\n");
}
