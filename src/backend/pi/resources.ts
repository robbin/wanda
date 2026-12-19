import { existsSync, lstatSync, realpathSync } from "node:fs";
import os from "node:os";
import { isAbsolute, join, parse, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isProxy } from "node:util/types";
import { isPlainObject } from "../../core/values.js";
import type { CapabilityPolicy } from "../../policy/capability-policy.js";
import { isSensitivePath } from "../../policy/sensitive-paths.js";
import { isProtectedStatePath, protectedStatePaths } from "../../policy/state-paths.js";
import { FilePolicyError, isMissing, optionalStat, readBoundedFile, writeFileAtomic } from "../../core/safe-fs.js";
import { requiresPiProfileIsolation } from "./capabilities.js";

export function approvedPiExtensions(paths: readonly string[] = []): readonly string[] {
  if (!Array.isArray(paths)) throw new Error("invalid_pi_extension");
  const snapshot = [...paths];
  if (snapshot.some(path => typeof path !== "string" || !isAbsolute(path) || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(path)))
    throw new Error("invalid_pi_extension");
  return snapshot;
}

export type PiProfileFiles = Readonly<Record<string, string>>;

function isAbsolutePiPath(value: unknown): value is string {
  return typeof value === "string" && value.isWellFormed() && isAbsolute(value) &&
    !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value) && !value.split(/[\\/]/).includes("..");
}

export function isPiFileSource(value: unknown): value is string {
  return isAbsolutePiPath(value) && !isSensitivePath(value) && !isSensitivePath(resolve(value));
}

function piAgentDirPath(raw: string, home?: string): string | undefined {
  // Validate before normalization so traversal segments cannot disappear.
  const path = raw === "~" || raw.startsWith("~/") ? (home || os.homedir()) + raw.slice(1) : raw;
  return isAbsolutePiPath(path) ? resolve(path) : undefined;
}

function invalidProfile(): never { throw new Error("invalid_pi_profile_file"); }

/** Snapshot only explicit data properties. Never invoke host accessors while validating. */
export function approvedPiProfileFiles(files: PiProfileFiles | undefined, stateFile: string): PiProfileFiles | undefined {
  if (files === undefined) return;
  if (isProxy(files) || !isPlainObject(files) || ![Object.prototype, null].includes(Object.getPrototypeOf(files))) invalidProfile();
  const keys = Reflect.ownKeys(files);
  if (!keys.length) return;
  if (keys.length > 32) invalidProfile();
  const snapshot: Record<string, string> = Object.create(null);
  const taken = new Set(["mcp.json", "mcp-auth.json", "auth.json", "oauth.json", "models.json", "models-store.json", "trust.json"]);
  const states = protectedStatePaths(stateFile);
  for (const name of keys) {
    if (typeof name !== "string" || !/^[a-z0-9][a-z0-9._-]{0,63}\.json$/i.test(name) ||
      name.includes("..") || taken.has(name.toLowerCase())) invalidProfile();
    const descriptor = Object.getOwnPropertyDescriptor(files, name);
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) invalidProfile();
    const source: unknown = descriptor.value;
    if (!isPiFileSource(source) || isProtectedStatePath(source, states)) invalidProfile();
    taken.add(name.toLowerCase());
    snapshot[name] = source;
  }
  return Object.freeze(snapshot);
}

// Check each parent before descending. Allow only macOS's fixed system aliases,
// not arbitrary links that happen to resolve to an ordinary directory.
function profileTarget(source: string): string {
  const { root, dir, base } = parse(resolve(source));
  let parent = root;
  for (const part of dir.slice(root.length).split(sep)) {
    if (!part) continue;
    parent = join(parent, part);
    const stat = lstatSync(parent);
    if (stat.isDirectory()) continue;
    if (process.platform === "darwin" && stat.isSymbolicLink() && /^\/(tmp|var|etc)$/.test(parent) &&
        realpathSync(parent) === "/private" + parent) parent = "/private" + parent;
    else throw new FilePolicyError("notAllowed");
  }
  return join(parent, base);
}

export function resolvePiReviewAgentDir(raw: string, home?: string): string {
  try {
    const path = piAgentDirPath(raw, home);
    if (!path) throw new FilePolicyError("notAllowed");
    const target = profileTarget(path);
    const stat = lstatSync(target);
    if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o022) !== 0 ||
        (process.getuid !== undefined && stat.uid !== process.getuid())) throw new FilePolicyError("notAllowed");
    return target;
  } catch { throw new Error("pi_unsafe_agent_dir"); }
}

const discoverySettings = new Set(["packages", "extensions", "mcpservers", "skills", "prompts", "themes"]);

export function copyPiProfileFiles(destination: string, files: PiProfileFiles, stateFile: string, policy?: CapabilityPolicy, extraMcp = false) {
  const disallowed = new Error("pi_profile_settings_disallowed");
  try {
    const states = protectedStatePaths(stateFile);
    for (const [name, source] of Object.entries(files)) {
      const expected = profileTarget(source);
      const { data, canonical } = readBoundedFile(source, 1024 * 1024, {
        noFollow: true, singleLink: true, rejectBinary: true, isSensitivePath,
        isProtectedStatePath: path => isProtectedStatePath(path, states),
      });
      if (canonical !== expected) throw new FilePolicyError("notAllowed");
      const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data));
      if (name.toLowerCase() === "settings.json") {
        if (!isPlainObject(value)) throw disallowed;
        for (const field of Object.keys(value)) {
          const key = field.toLowerCase();
          // Pi migrates legacy apiKeys into credential storage during startup.
          if (key === "apikeys" || (key === "defaultprojecttrust" && (extraMcp || requiresPiProfileIsolation(policy))) ||
              (policy?.disableUntrustedExtensions && discoverySettings.has(key)) ||
              ((extraMcp || policy?.allowedMcpServers !== undefined) && key === "mcpservers")) throw disallowed;
        }
      }
      const result = writeFileAtomic(join(destination, name), data, { mode: 0o600, createOnly: true });
      if (result.uncertain) throw new Error("directory_sync_failed");
    }
  } catch (error) {
    // Parser and filesystem errors can contain private configuration or host paths.
    if (error === disallowed) throw error;
    throw new Error("pi_profile_file_unavailable");
  }
}

// Pi can execute leading ! commands in credentials and request headers.
function staticValue(value: unknown): boolean {
  return typeof value === "string" && !value.startsWith("!");
}

function staticHeaders(entry: unknown): entry is Record<string, unknown> {
  return isPlainObject(entry) && (entry.headers === undefined ||
    (isPlainObject(entry.headers) && Object.values(entry.headers).every(staticValue)));
}

function safeReviewModels(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  if (value.providers === undefined) return true;
  if (!isPlainObject(value.providers)) return false;
  for (const provider of Object.values(value.providers)) {
    if (!staticHeaders(provider) || (provider.apiKey !== undefined && !staticValue(provider.apiKey))) return false;
    const { models, modelOverrides } = provider;
    if (models !== undefined && (!Array.isArray(models) || !models.every(staticHeaders))) return false;
    if (modelOverrides !== undefined && (!isPlainObject(modelOverrides) || !Object.values(modelOverrides).every(staticHeaders))) return false;
  }
  return true;
}

export function copyPiReviewModelsFile(source: string, destination: string) {
  const unsafe = new Error("unsafe_pi_models_file");
  try {
    const { data } = readBoundedFile(source, 1024 * 1024, {
      noFollow: "all", singleLink: true, rejectBinary: true, isSensitivePath,
      checkOpened(_path, stat) {
        if ((stat.mode & 0o077) !== 0 || (process.getuid !== undefined && stat.uid !== process.getuid())) throw unsafe;
      },
    });
    try {
      const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data));
      if (!safeReviewModels(value)) throw unsafe;
      const result = writeFileAtomic(resolve(destination, "models.json"), data, { mode: 0o600, createOnly: true });
      if (result.uncertain) throw new Error("directory_sync_failed");
    } finally { data.fill(0); }
  } catch (error) {
    if (error === unsafe) throw error;
    throw new Error("pi_models_file_unavailable");
  }
}

/** Snapshot only provider configuration, never discovery settings or MCP overrides. */
export function copyPiProviderFiles(destination: string, source?: string, home?: string) {
  const dir = piAgentDirPath(source === undefined ? join(home || os.homedir(), ".pi", "agent") : source, home);
  if (!dir) return; // An explicit empty value opts out of home fallback.
  try {
    if (!optionalStat(dir)?.isDirectory()) return;
    for (const name of ["auth.json", "models.json"]) {
      let data: Buffer;
      try {
        ({ data } = readBoundedFile(join(dir, name), 4 * 1024 * 1024,
          { noFollow: true, singleLink: true, rejectBinary: true }));
      } catch (error) {
        if (isMissing(error) || error instanceof FilePolicyError) continue;
        throw error;
      }
      writeFileAtomic(join(destination, name), data, { mode: 0o600, createOnly: true });
    }
  } catch { throw new Error("pi_provider_config_unavailable"); }
}

/** Source tests use TS; installed builds must use their adjacent compiled extension. */
export function piExtensionPath(): string {
  let path = fileURLToPath(new URL("./extension.js", import.meta.url));
  if (!existsSync(path) && import.meta.url.endsWith(".ts")) path = fileURLToPath(new URL("./extension.ts", import.meta.url));
  return realpathSync(path);
}
