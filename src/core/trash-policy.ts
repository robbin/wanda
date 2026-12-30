// Shared by the portable policy extension and the filesystem runtime. No Node imports.
export interface SandboxedTrashPolicy {
  dir: string;
  relativeTo: string;
  lockPath: string;
  includePaths: readonly string[];
  excludePaths?: readonly string[];
  maxFileBytes?: number;
  maxTotalBytes?: number;
  maxEntries?: number;
  retentionDays?: number;
  maxDepth?: number;
  maxSegmentBytes?: number;
  rejectDotNames?: boolean;
  rejectDoubleDot?: boolean;
  deniedSegmentNames?: readonly string[];
  deniedSegmentPrefixes?: readonly string[];
  deniedSegmentSuffixes?: readonly string[];
  deniedSegmentSubstrings?: readonly string[];
}
const defaults = { maxFileBytes: 50 * 1024 * 1024, maxTotalBytes: 200 * 1024 * 1024, maxEntries: 500, retentionDays: 30 };
export type TrashPolicy = Readonly<SandboxedTrashPolicy & typeof defaults>;
const limits = ["maxFileBytes", "maxTotalBytes", "maxEntries", "retentionDays", "maxDepth", "maxSegmentBytes"] as const;
const switches = ["rejectDotNames", "rejectDoubleDot"] as const;
const lists = ["deniedSegmentNames", "deniedSegmentPrefixes", "deniedSegmentSuffixes", "deniedSegmentSubstrings"] as const;
const allowed = new Set(["dir", "relativeTo", "lockPath", "includePaths", "excludePaths", ...limits, ...switches, ...lists]);
const unsafe = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\\]/u;
const encoder = new TextEncoder();
function invalid(): never { throw new Error("invalid_trash_policy"); }
function absolute(path: string) {
  if (typeof path !== "string" || !path.startsWith("/") || !path.isWellFormed() || path.trim() !== path ||
      unsafe.test(path) || path.split("/").includes("..")) invalid();
  return "/" + path.split("/").filter(part => part && part !== ".").join("/");
}
function strings(input: readonly string[], normalize: (value: string) => string) {
  if (!Array.isArray(input) || Object.getPrototypeOf(input) !== Array.prototype || Reflect.ownKeys(input).length !== input.length + 1) invalid();
  const result = new Set<string>();
  for (let i = 0; i < input.length; i++) {
    const value = Object.getOwnPropertyDescriptor(input, i)?.value;
    if (typeof value !== "string" || !value || !value.isWellFormed() || unsafe.test(value)) invalid();
    result.add(normalize(value));
  }
  return Object.freeze([...result].sort());
}
function fold(value: string) { return value.normalize("NFC").toLowerCase(); }

export function normalizeTrashPolicy(input: SandboxedTrashPolicy): TrashPolicy {
  if (!input || typeof input !== "object" || ![Object.prototype, null].includes(Object.getPrototypeOf(input))) invalid();
  for (const key of Reflect.ownKeys(input)) {
    if (typeof key !== "string" || !allowed.has(key) || !Object.hasOwn(Object.getOwnPropertyDescriptor(input, key)!, "value")) invalid();
  }
  const dir = absolute(input.dir), lockPath = absolute(input.lockPath), relativeTo = absolute(input.relativeTo);
  const paths = (values: readonly string[]) => strings(values, value => {
    const path = absolute(value);
    if (relativeTo !== "/" && path !== relativeTo && !path.startsWith(relativeTo + "/")) invalid();
    return path;
  });
  const includePaths = paths(input.includePaths);
  if (dir === "/" || lockPath === "/" || lockPath === dir || !includePaths.length) invalid();
  const result: SandboxedTrashPolicy & typeof defaults = { dir, relativeTo, lockPath, includePaths, ...defaults };
  if (input.excludePaths !== undefined) result.excludePaths = paths(input.excludePaths);
  for (const key of limits) {
    const value = input[key];
    if (value === undefined) continue;
    if (!Number.isSafeInteger(value) || value < 1 || (key === "retentionDays" && value > 99_000_000)) invalid();
    result[key] = value;
  }
  for (const key of switches) {
    if (input[key] === undefined) continue;
    if (typeof input[key] !== "boolean") invalid();
    result[key] = input[key];
  }
  for (const key of lists) {
    if (input[key] !== undefined) result[key] = strings(input[key], value => value.includes("/") ? invalid() : fold(value));
  }
  return Object.freeze(result);
}

function deniedSegment(name: string, policy: TrashPolicy) {
  return policy.deniedSegmentNames?.includes(name) || policy.deniedSegmentPrefixes?.some(s => name.startsWith(s)) ||
    policy.deniedSegmentSuffixes?.some(s => name.endsWith(s)) || policy.deniedSegmentSubstrings?.some(s => name.includes(s));
}

/** Check a POSIX suffix relative to an included root, never the root itself. */
export function isTrashPathAllowed(relativePath: string, policy: TrashPolicy): boolean {
  if (!relativePath.isWellFormed() || unsafe.test(relativePath)) return false;
  const parts = relativePath.split("/");
  if (policy.maxDepth !== undefined && parts.length > policy.maxDepth) return false;
  return parts.every(part => {
    if (!part || part === "." || part === ".." || (policy.rejectDotNames && part.startsWith(".")) ||
        (policy.rejectDoubleDot && part.includes("..")) ||
        (policy.maxSegmentBytes !== undefined && encoder.encode(part).length > policy.maxSegmentBytes)) return false;
    // NFC can hide a raw match (e.g. .sqlite\u0301) that the restore host still rejects.
    if (deniedSegment(part.toLowerCase(), policy)) return false;
    const nfc = part.normalize("NFC");
    return nfc === part || !deniedSegment(nfc.toLowerCase(), policy);
  });
}
