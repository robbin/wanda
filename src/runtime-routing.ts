import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { loadBrainConfig, type BrainConfig } from "./config.js";
import { launchPath, mergeLaunchEnv, readEnvFileSafe, resolveWandaHome } from "./env-file.js";
import { canonicalPath } from "./path-utils.js";
import { ProfileError, readProfileEnv, requireProfile, resolveProfileLayout, validateProfileName } from "./profiles.js";

const MAX_BYTES = 16 * 1024;
const control = /[\x00-\x1f\x7f-\x9f]/;
const path = z.string().refine(p => p.isWellFormed() && !control.test(p) && isAbsolute(p) && resolve(p) === p);
const target = { envFile: path, baseDir: path, targetFingerprint: z.string().regex(/^[a-f0-9]{64}$/) };
const routeSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("unresolved") }),
  z.strictObject({ kind: z.literal("profile"), profile: z.string(), wandaHome: path, ...target }),
  z.strictObject({ kind: z.literal("env-file"), wandaHome: path.optional(), ...target }),
]);
export type RuntimeBotRouting = z.infer<typeof routeSchema>;
export type BoundRouting = Exclude<RuntimeBotRouting, { kind: "unresolved" }>;
const unresolved = { kind: "unresolved" } as const;

function checked(value: unknown): RuntimeBotRouting {
  const parsed = routeSchema.safeParse(value);
  if (!parsed.success) return unresolved;
  const route = parsed.data;
  if (route.kind === "profile") {
    const layout = resolveProfileLayout(route.wandaHome, route.profile);
    if (layout.envFile !== route.envFile) return unresolved;
  }
  return route;
}

/** Never propagate an unchecked object (in particular, a launch snapshot). */
export function encodeRuntimeRouting(route: RuntimeBotRouting): string {
  try {
    const json = JSON.stringify({ v: 1, ...checked(route) });
    if (Buffer.byteLength(json) <= MAX_BYTES) return json;
  } catch { /* Invalid profile. */ }
  return JSON.stringify({ v: 1, ...unresolved });
}
export function decodeRuntimeRouting(raw: string | undefined): RuntimeBotRouting | undefined {
  if (raw === undefined) return undefined;
  try {
    if (Buffer.byteLength(raw) > MAX_BYTES || control.test(raw)) return unresolved;
    const { v, ...route } = JSON.parse(raw);
    return v === 1 ? checked(route) : unresolved;
  } catch { return unresolved; }
}

type BrainTarget = Pick<BrainConfig, "stateFile" | "defaultCwd" | "allowedCwdRoots" | "knowledgeRoot" | "wandaHome">;
export function runtimeTargetFingerprint(config: BrainTarget): string {
  return createHash("sha256").update(JSON.stringify({
    stateFile: canonicalPath(config.stateFile), defaultCwd: canonicalPath(config.defaultCwd),
    allowedCwdRoots: config.allowedCwdRoots.map(canonicalPath),
    knowledgeRoot: config.knowledgeRoot ? canonicalPath(config.knowledgeRoot) : null,
    wandaHome: config.wandaHome ? canonicalPath(config.wandaHome) : null,
  })).digest("hex");
}

export interface LaunchSource {
  envFile: string;
  profile?: string;
  /** Original safely read entries, before environment overrides. Not part of the wire format. */
  fileEnv?: NodeJS.ProcessEnv;
}
export interface LaunchContext {
  env: NodeJS.ProcessEnv;
  baseDir: string;
  home: string;
  source?: LaunchSource;
  execArgv?: readonly string[];
  proxy?: boolean;
}

/** undefined = no source, null = ambiguous/broken source (must not fall through). */
export function resolveNodeEnvFileSource(args: readonly string[], baseDir: string): string | null | undefined {
  let file: string | undefined, optional = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith("--env-file")) continue;
    const match = /^--env-file(-if-exists)?(?:=(.*))?$/s.exec(arg);
    if (!match || file) return null;
    const value = match[2] ?? args[++i];
    if (!value?.trim() || value.startsWith("-") || control.test(value)) return null;
    file = resolve(baseDir, value);
    optional = Boolean(match[1]);
  }
  if (file) {
    try { if (!lstatSync(file).isFile()) return null; }
    catch (error) { return optional && (error as NodeJS.ErrnoException).code === "ENOENT" ? undefined : null; }
  }
  return file;
}

function profileAt(root: string, file: string): string | undefined {
  if (file === resolve(root, ".env")) return "default";
  const dir = dirname(file);
  if (basename(file) !== ".env" || dirname(dir) !== resolve(root, "bots")) return;
  try { return validateProfileName(basename(dir)); }
  catch { return undefined; }
}

function readSource(source: LaunchSource, root: string): NodeJS.ProcessEnv {
  if (!source.profile) return source.fileEnv ?? readEnvFileSafe(source.envFile, false);
  const layout = resolveProfileLayout(root, source.profile);
  if (source.envFile !== layout.envFile) throw new ProfileError("Conflicting runtime selectors.");
  requireProfile(layout);
  return source.fileEnv ?? readProfileEnv(layout);
}

function findSource(config: BrainTarget, launch: LaunchContext, root: string): LaunchSource | undefined {
  if (launch.source) return launch.source;
  const { env, baseDir, home } = launch;
  const node = resolveNodeEnvFileSource(launch.execArgv ?? process.execArgv, baseDir);
  if (node === null) return;
  if (node) return { envFile: node };
  const profile = env.WANDA_PROFILE?.trim() || env.WANDA_BOT?.trim();
  const file = env.WANDA_ENV_FILE?.trim() || (launch.proxy && env.AGY_BOT_ENV_FILE?.trim());
  if (file) return { envFile: launchPath(file, baseDir, home), profile: profile || undefined };
  if (profile) return { profile, envFile: resolveProfileLayout(root, profile).envFile };
  // Never use inferWandaHome(stateFile) as proof of an installation.
  const envFile = resolve(dirname(config.stateFile), "../.env");
  const name = profileAt(root, envFile);
  if (!name) return;
  const layout = resolveProfileLayout(root, name);
  if (config.stateFile === layout.stateFile && config.defaultCwd === layout.workspace) return { profile: name, envFile };
}

export function resolveRuntimeBotRouting(config: BrainTarget, launch: LaunchContext): RuntimeBotRouting {
  try {
    const { env, baseDir, home } = launch;
    // Old services have no WANDA_HOME, but run in the installed app directory.
    const installed = basename(baseDir) === "app" && resolve(baseDir, "dist") === dirname(fileURLToPath(import.meta.url));
    const root = !env.WANDA_HOME?.trim() && installed ? dirname(baseDir) : resolveWandaHome(env, home, baseDir);
    const source = findSource(config, launch, root);
    if (!source) return unresolved;
    const { envFile } = source;
    const profile = source.profile ?? profileAt(root, envFile);
    const fileEnv = readSource({ ...source, profile }, root);
    const wandaHome = env.WANDA_HOME?.trim() ? root : undefined;
    const reloaded = loadBrainConfig(mergeLaunchEnv(fileEnv, { WANDA_HOME: wandaHome }, baseDir, home), home, { readOnly: true });
    const targetFingerprint = runtimeTargetFingerprint(config);
    if (runtimeTargetFingerprint(reloaded) !== targetFingerprint) return unresolved;
    const binding = { envFile, baseDir, targetFingerprint };
    return checked(profile ? { kind: "profile", profile, wandaHome: root, ...binding }
      : { kind: "env-file", ...binding, ...(wandaHome ? { wandaHome } : {}) });
  } catch { return unresolved; }
}

/** Validate both the file alone and the actual merged target before any CLI side effects. */
export function loadRuntimeLaunch(route: BoundRouting, env: NodeJS.ProcessEnv, home = homedir()): LaunchContext {
  try {
    const { baseDir, envFile, wandaHome } = route;
    const profile = route.kind === "profile" ? route.profile : undefined;
    const fileEnv = readSource({ envFile, profile }, wandaHome ?? "");
    const matches = (candidate: NodeJS.ProcessEnv) =>
      runtimeTargetFingerprint(loadBrainConfig(candidate, home, { readOnly: true })) === route.targetFingerprint;
    // A profile's installation root is not necessarily the brain's shared-context root.
    // Old daemons may have had no WANDA_HOME override. In that case the same
    // file must reproduce the exact target without one. Never discard a file setting.
    const defaults = mergeLaunchEnv(fileEnv, { WANDA_HOME: wandaHome }, baseDir, home);
    if (!matches(defaults)) {
      if (!profile || fileEnv.WANDA_HOME !== undefined) throw new Error();
      delete defaults.WANDA_HOME;
      if (!matches(defaults)) throw new Error();
    }
    // A wrapper may set WANDA_HOME even when the launching process did not.
    const merged = mergeLaunchEnv({ ...env, WANDA_HOME: defaults.WANDA_HOME }, defaults, baseDir, home);
    if (!matches(merged)) throw new Error();
    return { env: merged, baseDir, home, source: { envFile, profile, fileEnv } };
  } catch {
    throw new ProfileError("Current Bot configuration missing, unsafe or changed. Check configuration or restart this Bot; specify -p <name> or --env-file <path> to select explicitly.");
  }
}
