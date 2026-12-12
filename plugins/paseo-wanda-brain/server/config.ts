import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  type Stats,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, resolve } from "node:path";

const BOT_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
// Keep in sync with src/profiles.ts (default is handled explicitly before validation).
const RESERVED_PROFILES = new Set([
  "all",
  "app",
  "bin",
  "bots",
  "profiles",
  "shared",
  "state",
  "workspace",
]);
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
const PROXY_SOURCE_RE = /^[A-Za-z0-9._-]{1,32}$/;
const MAX_CONFIG_BYTES = 64 * 1024;

export interface ProviderBindingEntry {
  profile?: string;
  envFile?: string;
  archiveHistory?: boolean;
  mcpEnabled?: boolean;
  proxySource?: string;
}

export interface ResolvedProviderBinding {
  providerId: string;
  bindingKey: string;
  wandaHome: string;
  wandaBinary: string;
  profile?: string;
  envFile?: string;
  archiveHistory?: boolean;
  mcpEnabled?: boolean;
  proxySource?: string;
}

export interface LoadBindingOptions {
  home?: string;
  env?: NodeJS.ProcessEnv;
  configPath?: string;
}

export type LoadBindingResult =
  | { kind: "unbound" }
  | { kind: "bound"; binding: ResolvedProviderBinding }
  | { kind: "config_error"; reason: string }
  | { kind: "invalid_binding"; reason: string };

interface DirChainEntry {
  path: string;
  canonical: string;
  stat: Stats;
}

function sameNode(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

function snapshotDirChain(directory: string): DirChainEntry[] | undefined {
  const chain: DirChainEntry[] = [];
  for (let current = directory; ; current = dirname(current)) {
    let stat: Stats;
    try {
      stat = lstatSync(current);
    } catch {
      return undefined;
    }
    const ok = current === directory
      ? stat.isDirectory() && !stat.isSymbolicLink()
      : stat.isDirectory() || stat.isSymbolicLink();
    if (!ok) return undefined;
    let canonical: string;
    try {
      canonical = realpathSync(current);
    } catch {
      return undefined;
    }
    chain.push({ path: current, canonical, stat });
    if (dirname(current) === current) break;
  }
  return chain;
}

function verifyDirChain(chain: readonly DirChainEntry[]): boolean {
  for (const entry of chain) {
    try {
      if (!sameNode(lstatSync(entry.path), entry.stat) || realpathSync(entry.path) !== entry.canonical) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

export function expandPath(input: string, home = homedir()): string {
  const trimmed = input.trim();
  if (trimmed === "~") return home;
  if (trimmed.startsWith("~/")) return resolve(home, trimmed.slice(2));
  return resolve(trimmed);
}

function defaultWandaHome(home: string, env: NodeJS.ProcessEnv): string {
  const raw = env.WANDA_HOME?.trim();
  return raw ? expandPath(raw, home) : resolve(home, ".wanda");
}

function defaultWandaBinary(home: string, wandaHome: string): string {
  const localBin = resolve(home, ".local/bin/wanda");
  if (existsSync(localBin)) return localBin;
  const homeBin = resolve(wandaHome, "bin/wanda");
  if (existsSync(homeBin)) return homeBin;
  return "wanda";
}

export function resolveProvidersFilePath(options: LoadBindingOptions = {}): string {
  const home = options.home ?? homedir();
  const env = options.env ?? process.env;
  if (options.configPath) return expandPath(options.configPath, home);
  if (env.WANDA_PASEO_PROVIDERS_FILE?.trim()) {
    return expandPath(env.WANDA_PASEO_PROVIDERS_FILE, home);
  }
  return resolve(defaultWandaHome(home, env), "paseo-providers.json");
}

function isWritableByOthers(stat: Stats): boolean {
  if (process.platform === "win32") return false;
  if ((stat.mode & 0o022) !== 0) return true;
  if (typeof process.getuid === "function" && stat.uid !== process.getuid()) return true;
  return false;
}

function isParentDirUntrusted(stat: Stats): boolean {
  if (process.platform === "win32") return false;
  if ((stat.mode & 0o002) !== 0) return true;
  if (typeof process.getuid === "function" && stat.uid !== process.getuid()) return true;
  return false;
}

function readSafeConfigFile(filePath: string): { kind: "missing" } | { kind: "ok"; text: string } | { kind: "error"; reason: string } {
  const parent = dirname(filePath);
  if (!existsSync(parent)) return { kind: "missing" };

  const chain = snapshotDirChain(parent);
  if (!chain) return { kind: "error", reason: "unsafe_parent_dir" };
  if (isParentDirUntrusted(chain[0]!.stat)) return { kind: "error", reason: "unsafe_parent_permissions" };

  let fd: number | undefined;
  try {
    let before: Stats;
    try {
      before = lstatSync(filePath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return code === "ENOENT" || code === "ENOTDIR"
        ? { kind: "missing" }
        : { kind: "error", reason: "config_stat_failed" };
    }
    if (before.isSymbolicLink() || !before.isFile() || before.nlink !== 1) {
      return { kind: "error", reason: "unsafe_config_file" };
    }
    if (isWritableByOthers(before)) {
      return { kind: "error", reason: "unsafe_config_permissions" };
    }
    const canonical = realpathSync(filePath);
    if (!verifyDirChain(chain)) return { kind: "error", reason: "unsafe_parent_dir" };

    fd = openSync(canonical, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || !sameNode(stat, before) || isWritableByOthers(stat)) {
      return { kind: "error", reason: "unsafe_config_file" };
    }
    if (stat.size > MAX_CONFIG_BYTES) {
      return { kind: "error", reason: "config_too_large" };
    }

    const chunks: Buffer[] = [];
    let total = 0;
    while (true) {
      const chunk = Buffer.allocUnsafe(Math.min(16 * 1024, MAX_CONFIG_BYTES + 1 - total));
      const read = readSync(fd, chunk, 0, chunk.length, null);
      if (read <= 0) break;
      total += read;
      if (total > MAX_CONFIG_BYTES) return { kind: "error", reason: "config_too_large" };
      const slice = chunk.subarray(0, read);
      if (slice.includes(0)) return { kind: "error", reason: "unsafe_config_file" };
      chunks.push(slice);
    }

    if (!verifyDirChain(chain)) return { kind: "error", reason: "unsafe_parent_dir" };
    const after = lstatSync(filePath);
    if (
      after.isSymbolicLink() ||
      !after.isFile() ||
      after.nlink !== 1 ||
      !sameNode(after, stat) ||
      after.size !== stat.size ||
      after.mtimeMs !== stat.mtimeMs ||
      realpathSync(filePath) !== canonical
    ) {
      return { kind: "error", reason: "unsafe_config_file" };
    }

    return { kind: "ok", text: Buffer.concat(chunks, total).toString("utf8") };
  } catch {
    return { kind: "error", reason: "config_read_failed" };
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseEntry(raw: unknown): ProviderBindingEntry | undefined {
  if (typeof raw === "string") {
    const profile = raw.trim();
    return profile ? { profile } : undefined;
  }
  if (!isPlainObject(raw)) return undefined;
  const entry: ProviderBindingEntry = {};
  if (raw.profile !== undefined) {
    if (typeof raw.profile !== "string" || !raw.profile.trim()) return undefined;
    entry.profile = raw.profile.trim();
  }
  if (raw.envFile !== undefined) {
    if (typeof raw.envFile !== "string" || !raw.envFile.trim()) return undefined;
    entry.envFile = raw.envFile.trim();
  }
  if (raw.archiveHistory !== undefined) {
    if (typeof raw.archiveHistory !== "boolean") return undefined;
    entry.archiveHistory = raw.archiveHistory;
  }
  if (raw.mcpEnabled !== undefined) {
    if (typeof raw.mcpEnabled !== "boolean") return undefined;
    entry.mcpEnabled = raw.mcpEnabled;
  }
  if (raw.proxySource !== undefined) {
    if (typeof raw.proxySource !== "string" || !PROXY_SOURCE_RE.test(raw.proxySource.trim())) return undefined;
    entry.proxySource = raw.proxySource.trim();
  }
  return entry;
}

export function loadProviderBinding(
  providerId: string,
  options: LoadBindingOptions = {},
): LoadBindingResult {
  if (RESERVED_PROVIDER_IDS.has(providerId)) return { kind: "unbound" };
  const home = options.home ?? homedir();
  const env = options.env ?? process.env;
  const configPath = resolveProvidersFilePath(options);
  const file = readSafeConfigFile(configPath);
  if (file.kind === "missing") return { kind: "unbound" };
  if (file.kind === "error") {
    console.error(`[paseo-wanda-brain] Refused paseo-providers.json (${file.reason}).`);
    return { kind: "config_error", reason: file.reason };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(file.text.replace(/^\uFEFF/, ""));
  } catch {
    console.error("[paseo-wanda-brain] Failed to parse paseo-providers.json (invalid_json).");
    return { kind: "config_error", reason: "invalid_json" };
  }
  if (!isPlainObject(parsed)) {
    return { kind: "config_error", reason: "invalid_config_shape" };
  }

  const providersMap = parsed.providers;
  if (providersMap === undefined) return { kind: "unbound" };
  if (!isPlainObject(providersMap)) {
    return { kind: "config_error", reason: "invalid_providers_map" };
  }
  if (!(providerId in providersMap)) return { kind: "unbound" };

  const entry = parseEntry(providersMap[providerId]);
  if (!entry) {
    return { kind: "invalid_binding", reason: "invalid_provider_binding" };
  }
  if (entry.profile && entry.envFile) {
    return { kind: "invalid_binding", reason: "conflicting_profile_and_env_file" };
  }

  const profile = entry.envFile ? undefined : (entry.profile ?? "default");
  if (profile !== undefined && profile !== "default") {
    if (!BOT_NAME_RE.test(profile) || RESERVED_PROFILES.has(profile)) {
      return { kind: "invalid_binding", reason: "invalid_profile_name" };
    }
  }

  const wandaHome = typeof parsed.wandaHome === "string" && parsed.wandaHome.trim()
    ? expandPath(parsed.wandaHome, home)
    : defaultWandaHome(home, env);

  const rawBinary = typeof parsed.wandaBinary === "string" ? parsed.wandaBinary.trim() : "";
  const wandaBinary = rawBinary
    ? (isAbsolute(rawBinary) || rawBinary.startsWith("~") ? expandPath(rawBinary, home) : rawBinary)
    : defaultWandaBinary(home, wandaHome);

  const envFile = entry.envFile ? expandPath(entry.envFile, home) : undefined;
  const bindingKey = envFile ? `env:${envFile}` : `profile:${profile}`;

  return {
    kind: "bound",
    binding: {
      providerId,
      bindingKey,
      wandaHome,
      wandaBinary,
      profile,
      envFile,
      archiveHistory: entry.archiveHistory,
      mcpEnabled: entry.mcpEnabled,
      proxySource: entry.proxySource,
    },
  };
}
