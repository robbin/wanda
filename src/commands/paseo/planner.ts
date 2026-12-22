import { isDeepStrictEqual as equal } from "node:util";
import { BRAIN_CONFIG_KEYS } from "../../config.js";
import { isPlainObject } from "../../core/values.js";
import { ProfileError, validateProfileName, type ProfileLayout } from "../../profiles.js";
import { isAgentBackendKind, type AgentBackendKind } from "../../backend/kind.js";

export type Json = Record<string, unknown>;
type HookMode = Exclude<AgentBackendKind, "agy">;
type ProviderMode = HookMode | "plugin" | "acp";
const isHookMode = (value: unknown): value is HookMode => isAgentBackendKind(value) && value !== "agy";
const RESERVED_PROVIDER_IDS = new Set(["acp", "antigravity", "better-paseo-antigravity", "claude", "codex", "copilot", "muse", "omp", "opencode", "pi"]);
export const PROVIDER_ID_RE = /^[a-z][a-z0-9-]*$/;
// Must match better-paseo-antigravity/server/provider-config.ts suffix validation.
export const BPA_SUFFIX_RE = /^[a-z0-9][a-z0-9-]*$/;
export const PROXY_SOURCE_RE = /^[A-Za-z0-9._-]{1,32}$/;
export const BPA_PLUGIN_ID = "better-paseo-antigravity";
export const BPA_PREFIX = `${BPA_PLUGIN_ID}-`;
export const BRAIN_PLUGIN_ID = "paseo-wanda-brain";

export interface ParsedPaseoArgs {
  action: "status" | "sync" | "unlink"; all: boolean; dryRun: boolean; json: boolean;
  mode: "auto" | "acp" | "plugin"; providerId?: string; label?: string; installPlugin: boolean; reload: boolean; paseoHome?: string;
}

interface PaseoPlanChange {
  profile: string; backend: AgentBackendKind; providerId: string; mode: ProviderMode;
  action: "create" | "update" | "unchanged" | "remove" | "unmap" | "skip"; label?: string; reason?: string;
}
interface BotStatus {
  profile: string; backend: AgentBackendKind; expectedProviderId: string; expectedMode: ProviderMode;
  configuredProviderId?: string; configuredMode?: ProviderMode; status: "synced" | "drift" | "unlinked" | "backend_mismatch";
  brainMapped?: boolean; note?: string;
}
export interface PaseoCommandResult {
  kind: "ok" | "error"; action: ParsedPaseoArgs["action"]; exitCode: number; dryRun?: boolean;
  paseoHome: string; configPath: string; providersMapPath: string;
  pluginsEnabled: boolean; bpaPluginEnabled: boolean; brainPluginEnabled: boolean;
  bots?: BotStatus[]; changes?: PaseoPlanChange[]; warnings: string[]; nextSteps: string[]; error?: string;
}
export interface BotMetadata {
  profile: ProfileLayout;
  backend: AgentBackendKind;
  piModel?: string;
  historyArchiveEnabled: boolean;
  mcpEnabled: boolean;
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

type BrainBindingInspection =
  | { kind: "absent" }
  | { kind: "profile"; profile: string }
  | { kind: "external_or_invalid" };

function isValidProfileOrDefault(name: string): boolean {
  if (name === "default") return true;
  try { validateProfileName(name); return true; } catch { return false; }
}

export function inspectBrainBinding(brainProviders: Record<string, unknown>, providerId: string): BrainBindingInspection {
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

type Owner = { profile: string; mode: ProviderMode; paseoHome?: string };
function object(value: unknown, name: string): Json {
  if (value === undefined) return {};
  if (!isPlainObject(value)) throw new Error("invalid_" + name + "_shape");
  return value;
}
export function validateAndExtractObjects(config: Json, brainMap: Json) {
  const agents = object(config.agents, "paseo_agents"), paseoProviders = object(agents.providers, "paseo_providers");
  const brainProviders = object(brainMap.providers, "brain_providers"), managed = object(brainMap.managedProviders, "managed_providers");
  for (const value of [brainMap.wandaBinary, brainMap.wandaHome])
    if (value !== undefined && (typeof value !== "string" || !value.trim())) throw new Error("invalid_brain_config_shape");
  for (const [id, row] of Object.entries(managed)) {
    if (!PROVIDER_ID_RE.test(id) || RESERVED_PROVIDER_IDS.has(id) || !isPlainObject(row) ||
        typeof row.profile !== "string" || !isValidProfileOrDefault(row.profile) ||
        (!isHookMode(row.mode) && row.mode !== "acp" && row.mode !== "plugin") ||
        (row.paseoHome !== undefined && (typeof row.paseoHome !== "string" || !row.paseoHome.trim())))
      throw new Error("invalid_managed_providers_shape");
  }
  return { agents, paseoProviders, brainProviders, managedProviders: managed as Record<string, Owner> };
}
export function detectPluginEnabled(config: Record<string, unknown>, pluginId: string): boolean {
  if (config.pluginsEnabled !== true) return false;
  const plugins = isPlainObject(config.plugins) ? config.plugins : undefined;
  const entry = plugins && isPlainObject(plugins[pluginId]) ? plugins[pluginId] : undefined;
  return Boolean(entry && entry.enabled !== false);
}

function profileSlug(profileName: string): string {
  const raw = profileName === "default" ? "wanda" : profileName;
  return raw.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "wanda";
}

function defaultLabel(profileName: string): string {
  const base = profileName === "default" ? "Wanda" : profileName.charAt(0).toUpperCase() + profileName.slice(1);
  return `${base} · Shared Brain`;
}

function expectedProviderIdFor(profileName: string, mode: ProviderMode): string {
  const slug = profileSlug(profileName);
  if (mode === "plugin") return `${BPA_PREFIX}${slug}`;
  return profileName === "default" ? "wanda" : `wanda-${slug}`;
}

function targetProviderIdError(id: string, mode: ProviderMode): string | undefined {
  if (!PROVIDER_ID_RE.test(id) || RESERVED_PROVIDER_IDS.has(id) || id in Object.prototype)
    return "Invalid or reserved Paseo provider ID.";
  if (id.startsWith(BPA_PREFIX) !== (mode === "plugin")) return "Invalid provider prefix for this mode.";
  if (mode === "plugin" && !BPA_SUFFIX_RE.test(id.slice(BPA_PREFIX.length)))
    return "Plugin suffix must start with a letter or digit.";
}

export function shellQuote(value: string): string {
  return /^[A-Za-z0-9._/@:-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

const AGY_LAUNCH_OVERRIDES = [...BRAIN_CONFIG_KEYS, "HOME", "PATH", "NODE_OPTIONS", "WANDA_RUNTIME_ROUTE"];
function matchesAgyEnv(env: unknown, profile: string, wandaHome?: string): boolean {
  if (env === undefined) return true;
  if (!isPlainObject(env) || Object.getPrototypeOf(env) !== Object.prototype) return false;
  // mergeEnv prefers process values over the profile, even when an override clears a setting.
  if (AGY_LAUNCH_OVERRIDES.some(key => env[key] !== undefined)) return false;
  // The installed wrapper uses ${WANDA_HOME:-...} verbatim, before Node loads the profile.
  const compatible = (value: unknown, expected?: string) => value === undefined || value === "" || value === expected;
  return compatible(env.WANDA_HOME, wandaHome) && compatible(env.WANDA_PROFILE, profile) && compatible(env.WANDA_BOT, profile) &&
    compatible(env.WANDA_ENV_FILE) && compatible(env.AGY_BOT_ENV_FILE);
}

function buildAgyCommand(wandaBinary: string, profileName: string): string[] {
  // Always pass explicit -p <profile> (including "default") to prevent ambient selector drift.
  return [wandaBinary, "-p", profileName, "acp-proxy", "acp", "--disable-telemetry", "--process-per-session"];
}

interface PlanInput {
  args: ParsedPaseoArgs;
  bots: readonly BotMetadata[];
  documents: ReturnType<typeof validateAndExtractObjects> & { brainMap: Record<string, unknown> };
  canonicalPaseoHome: string;
  nonDefaultPaseoHome: boolean;
  canonicalWandaHome?: string;
  wandaBinary: string;
  configPath: string;
  providersMapPath: string;
  bpaPluginEnabled: boolean;
  brainPluginEnabled: boolean;
}

export function planPaseo(input: PlanInput) {
  const { args, bots, canonicalPaseoHome: home, wandaBinary, bpaPluginEnabled: bpa, brainPluginEnabled: brain } = input;
  const docs = structuredClone(input.documents);
  const { paseoProviders: providers, brainMap, brainProviders: bindings, managedProviders: owners } = docs;
  const changes: PaseoPlanChange[] = [], items: BotStatus[] = [], warnings: string[] = [], steps = new Set<string>();
  const bound = (id: string, profile: string) => {
    const b = inspectBrainBinding(bindings, id);
    return b.kind === "profile" && b.profile === profile;
  };
  for (const bot of bots) {
    const { backend, profile: { name: profile } } = bot;
    const mode = backend !== "agy" ? backend : args.mode === "auto" ? bpa ? "plugin" : "acp" : args.mode;
    const managed = Object.keys(owners).filter(id => owners[id]!.profile === profile && owners[id]!.paseoHome === home);
    const managedId = managed.find(id => owners[id]!.mode === mode);
    const canonical = expectedProviderIdFor(profile, mode), expected = args.providerId ?? managedId ?? canonical;
    const hook = isHookMode(mode);
    const command = buildAgyCommand(wandaBinary, profile);
    // Never infer ownership from arbitrary argv, names or another daemon's records.
    const matches = (entry: unknown, kind: ProviderMode) => isPlainObject(entry) && (isHookMode(kind)
      ? entry.extends === kind && entry.command === undefined
      : entry.extends === (kind === "acp" ? "acp" : undefined) && equal(entry.command, command) &&
        matchesAgyEnv(entry.env, profile, input.canonicalWandaHome));
    // Native extends alone never identifies a bot. Only suggest unowned, unbound proxy launches.
    const occupied = expected in providers || expected in owners || expected in bindings;
    if (!hook && args.action !== "unlink" && args.providerId === undefined && !managedId && !occupied) {
      const candidates = Object.keys(providers).filter(id => !(id in owners) && !(id in bindings) &&
        !targetProviderIdError(id, mode) && matches(providers[id], mode));
      if (candidates.length) {
        const single = candidates.length === 1 ? candidates[0] : undefined;
        const modeFlag = args.mode === "auto" ? "" : " --mode " + mode;
        const homeFlag = args.paseoHome !== undefined || input.nonDefaultPaseoHome ? " --paseo-home " + shellQuote(home) : "";
        const sync = `wanda -p ${profile} paseo sync${modeFlag}${homeFlag} --provider-id`;
        const note = `Found unmanaged matching provider${single ? "" : "s"} ${candidates.join(", ")}; run ${sync} ${single ?? "<id>"} to adopt.`;
        if (args.action === "status") {
          items.push({ profile, backend, expectedProviderId: expected, expectedMode: mode, status: "unlinked", note });
        } else {
          changes.push({ profile, backend, mode, providerId: single ?? expected, action: "skip",
            reason: `${note} To create the canonical provider instead, run ${sync} ${expected}.` });
        }
        continue;
      }
    }
    // v2.2 had no owner row. A noncanonical proxy requires explicit opt-in even on an exact match.
    const legacy = (id: string) => !(id in owners) && matches(providers[id], mode) && (hook
      ? bound(id, profile) : !(id in bindings) && (id === canonical || args.action === "sync" && args.providerId === id));
    if (args.action === "status") {
      // An older mode can explain a backend switch, but must not hide an occupied target.
      const id = occupied ? expected : managed[0] ?? expected;
      const entry = providers[id], mapped = bound(id, profile), owner = owners[id];
      const actual = owner?.mode ?? (isPlainObject(entry) && isHookMode(entry.extends) ? entry.extends : mode);
      const disabled = isPlainObject(entry) && entry.enabled === false, exactLegacy = legacy(id);
      let status: BotStatus["status"] = "drift", note: string | undefined;
      if (!isHookMode(actual) && id in bindings) {
        note = (disabled ? "Provider is disabled in Paseo. " : "") + "Proxy provider has a conflicting brain mapping.";
      } else if (disabled) note = "Provider is disabled in Paseo.";
      else if (!entry) status = owner || mapped ? "drift" : "unlinked";
      else if (actual !== mode) {
        if (isHookMode(actual) || hook) status = "backend_mismatch";
        else if (occupied) note = `Provider ID is already managed in ${actual} mode, not ${mode} mode.`;
        else note = `Configured in ${actual} mode; default sync will create a ${mode} provider (or pass --mode ${actual}).`;
      } else if (exactLegacy || managed.includes(id)) {
        if (exactLegacy) note = "Exact legacy configuration; run sync to record ownership.";
        if (matches(entry, actual) && (hook ? mapped && brain : mode !== "plugin" || bpa)) status = "synced";
      }
      items.push({ profile, backend, expectedProviderId: expected, expectedMode: mode, status, note,
        ...(entry ? { configuredProviderId: id, configuredMode: actual } : {}), brainMapped: hook ? mapped : undefined });
      if (hook && !brain) steps.add("Install and enable " + BRAIN_PLUGIN_ID + " in Paseo so " +
        ({ pi: "Pi", claude: "Claude", codex: "Codex" })[mode] + " bots receive shared-brain hooks.");
      continue;
    }
    if (args.action === "unlink") {
      const ids = args.providerId ? [args.providerId] : new Set([...managed, ...Object.keys(bindings).filter(id => bound(id, profile))]);
      for (const id of ids) {
        if (!PROVIDER_ID_RE.test(id) || RESERVED_PROVIDER_IDS.has(id) || id in Object.prototype) continue;
        const owner = owners[id], entry = providers[id], mapped = bound(id, profile);
        if (owner && !managed.includes(id) || !owner && !mapped) continue;
        const kind = owner?.mode ?? mode;
        if (owner && (entry !== undefined && !matches(entry, kind) || id in bindings && (!mapped || !isHookMode(kind)))) {
          warnings.push("Changed provider kept: " + id); continue;
        }
        if (mapped) delete bindings[id];
        if (owner) { delete owners[id]; delete providers[id]; }
        changes.push({ profile, backend, mode: kind, providerId: id, action: owner && entry ? "remove" : "unmap" });
      }
      continue;
    }
    const invalid = targetProviderIdError(expected, mode);
    if (invalid) throw new ProfileError(invalid);
    const id = expected, owner = owners[id], current = providers[id];
    const b = inspectBrainBinding(bindings, id);
    if (!hook && b.kind !== "absent") throw new ProfileError("Provider already has a mapping: " + id);
    if (b.kind === "external_or_invalid") throw new ProfileError("Refusing to overwrite independent envFile or unrecognized mapping.");
    if ((owner && (!managed.includes(id) || owner.mode !== mode)) || (b.kind === "profile" && b.profile !== profile) ||
        (current !== undefined && (owner ? !matches(current, mode) || hook && !bound(id, profile) : !legacy(id))))
      throw new ProfileError("Refusing to overwrite existing non-Wanda or differently bound Paseo provider " + id);
    const before = object(current, "provider"), label = args.label ?? (typeof before.label === "string" ? before.label : defaultLabel(profile));
    const models = mode === "pi" ? buildPiModels(before, isPlainObject(providers.pi) ? providers.pi : undefined, bot.piModel) : undefined;
    const next = hook ? { ...before, extends: mode, label, ...(models ? { models } : {}) } :
      { ...before, ...(mode === "acp" ? { extends: mode } : {}), label, command };
    let changed = !equal(current, next) || !owner;
    if (hook) {
      const old = bindings[id], base = isPlainObject(old) ? old : {};
      bindings[id] = { ...base, profile, archiveHistory: base.archiveHistory ?? bot.historyArchiveEnabled };
      changed ||= !equal(old, bindings[id]) || !brainMap.wandaBinary;
      brainMap.wandaBinary ??= wandaBinary;
    }
    if (mode === "plugin" && !bpa) warnings.push(BPA_PLUGIN_ID + " is not enabled.");
    owners[id] = { profile, mode, paseoHome: home };
    providers[id] = next;
    changes.push({ profile, backend, providerId: id, mode, label, action: !current ? "create" : changed ? "update" : "unchanged",
      ...(!hook && current && !owner && args.providerId === id ? { reason: "adopted existing provider" } : {}) });
  }
  if (args.action === "status") return { kind: "status" as const, items, nextSteps: [...steps] };
  return { kind: "changes" as const, ...docs, changes, warnings,
    paseoConfigDirty: !equal(providers, input.documents.paseoProviders), brainMapDirty: !equal(brainMap, input.documents.brainMap) ||
      !equal(bindings, input.documents.brainProviders) || !equal(owners, input.documents.managedProviders),
    needsBrainPlugin: changes.some(c => isHookMode(c.mode)) };
}
