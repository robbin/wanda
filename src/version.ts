import * as fs from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const MIN_PASEO_VERSION = "0.20.2";

export interface VersionsRequirements {
  node: string;
  backends: Record<string, string>;
  paseo?: string;
  optionalTools?: string[];
  network?: string[];
}

export interface VersionsManifest {
  current: string;
  versions: string[];
  requirements?: VersionsRequirements;
}

export interface VersionReadResult {
  version: string;
  source: "versions.json" | "package.json" | "fallback";
  manifestInvalid?: boolean;
}

type VersionFs = Pick<typeof fs, "existsSync" | "readFileSync">;

export const STRICT_SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)\.\d+)?$/;
const PROBE_SEMVER_PATTERN = /(?:^|[\s:(/])v?(\d+)\.(\d+)\.(\d+)(-[\w.-]+)?(?=$|[\s),;])/;

export function defaultAppRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..");
}

export function isValidVersionString(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  return trimmed.length <= 32 && STRICT_SEMVER_PATTERN.test(trimmed);
}

export function parseVersionsManifest(raw: string): VersionsManifest | undefined {
  try {
    const parsed = JSON.parse(raw) as { current?: unknown; versions?: unknown; requirements?: unknown };
    if (!isValidVersionString(parsed?.current) || !Array.isArray(parsed.versions)) return undefined;
    const current = parsed.current.trim();
    const versions: string[] = [];
    for (const entry of parsed.versions) {
      if (!isValidVersionString(entry)) return undefined;
      versions.push(entry.trim());
    }
    if (!versions.includes(current)) return undefined;
    const requirements = parsed.requirements as VersionsRequirements | undefined;
    return { current, versions, ...(requirements && typeof requirements === "object" ? { requirements } : {}) };
  } catch {
    return undefined;
  }
}

export function extractSafeSemver(output: string): string | undefined {
  const match = PROBE_SEMVER_PATTERN.exec(output);
  return match ? `${match[1]}.${match[2]}.${match[3]}` : undefined;
}

export function isSemverStrictlyLess(detected: string, minimum: string): boolean {
  const detParts = detected.split(".").map(Number);
  const minParts = minimum.split(".").map(Number);
  if (detParts.length !== 3 || minParts.length !== 3) return false;
  if (detParts.some(n => !Number.isInteger(n) || n < 0) || minParts.some(n => !Number.isInteger(n) || n < 0)) return false;
  for (let i = 0; i < 3; i++) {
    if (detParts[i]! < minParts[i]!) return true;
    if (detParts[i]! > minParts[i]!) return false;
  }
  return false;
}

export function parseSemverAtLeast(output: string, minimum: string): string | undefined {
  const match = PROBE_SEMVER_PATTERN.exec(output);
  const minParts = minimum.split(".").map(Number);
  if (!match || minParts.length !== 3 || minParts.some(n => !Number.isInteger(n) || n < 0)) return undefined;
  const parts = [Number(match[1]), Number(match[2]), Number(match[3])];
  const core = `${match[1]}.${match[2]}.${match[3]}`;
  for (let i = 0; i < 3; i++) {
    if (parts[i]! > minParts[i]!) return core;
    if (parts[i]! < minParts[i]!) return undefined;
  }
  if (match[4]) return undefined;
  return core;
}

export function readWandaVersionInfo(appRoot = defaultAppRoot(), fsImpl: VersionFs = fs): VersionReadResult {
  const versionsPath = resolve(appRoot, "versions.json");
  let manifestInvalid = false;
  if (fsImpl.existsSync(versionsPath)) {
    try {
      const manifest = parseVersionsManifest(fsImpl.readFileSync(versionsPath, "utf8"));
      if (manifest) return { version: manifest.current, source: "versions.json" };
    } catch { /* fall through to fallback */ }
    manifestInvalid = true;
  }
  try {
    const pkg = JSON.parse(fsImpl.readFileSync(resolve(appRoot, "package.json"), "utf8")) as { version?: unknown };
    if (isValidVersionString(pkg?.version)) {
      return { version: pkg.version.trim(), source: "package.json", ...(manifestInvalid ? { manifestInvalid } : {}) };
    }
  } catch { /* fall through to fallback */ }
  return { version: "0.0.0", source: "fallback", ...(manifestInvalid ? { manifestInvalid } : {}) };
}

export function readWandaVersion(appRoot = defaultAppRoot(), fsImpl: VersionFs = fs): string {
  return readWandaVersionInfo(appRoot, fsImpl).version;
}
