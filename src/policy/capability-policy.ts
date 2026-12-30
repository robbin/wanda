// Portable policy shared with directly loaded extensions. No filesystem or backend imports.
import { normalizeSnapshotPolicy, type PreWriteSnapshotPolicy } from "../core/snapshot-policy.js";
import { normalizeTrashPolicy, type SandboxedTrashPolicy } from "../core/trash-policy.js";

export type CapabilityEnforcement = "enforced" | "bestEffort" | "unsupported";
export type CapabilityBackendKind = "pi" | "claude" | "codex" | "agy";
export interface CapabilityFilesystemPolicy {
  enforceRoots: boolean;
  allowedRoots: readonly string[];
  readOnlyPaths?: readonly string[];
  deniedPaths?: readonly string[];
  preWriteSnapshot?: PreWriteSnapshotPolicy;
  trash?: SandboxedTrashPolicy;
}
export interface CapabilityPolicy {
  disableShell?: boolean;
  disableDynamicToolDiscovery?: boolean;
  disableUntrustedExtensions?: boolean;
  /** Empty or absent disables this list. With a server list, only explicit mcp__ entries narrow MCP access. */
  allowedTools?: readonly string[];
  /** Absent means unrestricted; an empty list denies every MCP server. */
  allowedMcpServers?: readonly string[];
  filesystem?: CapabilityFilesystemPolicy;
  /** Reject unsupported constraints on startup and session open (default true). */
  failClosed?: boolean;
}
export type NormalizedCapabilityPolicy = Readonly<Omit<CapabilityPolicy, "filesystem"> & {
  filesystem?: Readonly<CapabilityFilesystemPolicy>; failClosed: boolean;
}>;
export interface BackendSecurityCapabilities {
  sharedRiskClassification: CapabilityEnforcement;
  outboundSecretRedaction: CapabilityEnforcement;
  sharedSecurityBaseline: CapabilityEnforcement;
  disableShell: CapabilityEnforcement;
  explicitToolAllowlist: CapabilityEnforcement;
  filesystemIsolation: CapabilityEnforcement;
}
function capabilities(risk: CapabilityEnforcement, tools: CapabilityEnforcement): Readonly<BackendSecurityCapabilities> {
  return Object.freeze({ sharedRiskClassification: risk, outboundSecretRedaction: "enforced", sharedSecurityBaseline: "enforced",
    disableShell: tools, explicitToolAllowlist: tools, filesystemIsolation: tools });
}
export type BackendCapabilityMatrix = Readonly<Record<CapabilityBackendKind, Readonly<BackendSecurityCapabilities>>>;
export const BACKEND_CAPABILITY_MATRIX: BackendCapabilityMatrix = Object.freeze({
  pi: capabilities("enforced", "enforced"), claude: capabilities("bestEffort", "enforced"),
  codex: capabilities("bestEffort", "unsupported"), agy: capabilities("bestEffort", "unsupported"),
});

type Unsupported = { capability: keyof BackendSecurityCapabilities; level: CapabilityEnforcement };
export class CapabilityPolicyError extends Error {
  constructor(readonly code: "invalid_policy" | "unsupported_capability", readonly backend?: CapabilityBackendKind,
    readonly unsupported?: readonly Unsupported[]) {
    super(backend ? `${code}: ${backend} (${unsupported?.map(item => item.capability).join(", ")})` : code);
    this.name = "CapabilityPolicyError";
  }
}
function invalid(): never { throw new CapabilityPolicyError("invalid_policy"); }
function fields(value: object, allowed: readonly string[]) {
  if (!value || typeof value !== "object" || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) invalid();
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string" || !allowed.includes(key) || !Object.hasOwn(Object.getOwnPropertyDescriptor(value, key)!, "value")) invalid();
  }
}
function strings(values: readonly string[], paths = false): readonly string[] {
  if (!Array.isArray(values)) invalid();
  const result = new Set<string>();
  for (let i = 0; i < values.length; i++) {
    const value = Object.getOwnPropertyDescriptor(values, i)?.value;
    if (typeof value !== "string" || !value || value !== value.trim() || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)) invalid();
    if (paths ? !value.startsWith("/") || value.split("/").includes("..") : !/^[\w.:-]+$/.test(value)) invalid();
    result.add(value);
  }
  return Object.freeze([...result].sort());
}
const switches = ["disableShell", "disableDynamicToolDiscovery", "disableUntrustedExtensions"] as const;
const normalized = new WeakSet<object>();
export function normalizeCapabilityPolicy(policy?: CapabilityPolicy): NormalizedCapabilityPolicy | undefined {
  if (policy === undefined) return;
  if (normalized.has(policy)) return policy as NormalizedCapabilityPolicy;
  fields(policy, [...switches, "allowedTools", "allowedMcpServers", "filesystem", "failClosed"]);
  const result: CapabilityPolicy = {};
  for (const key of switches) {
    if (policy[key] !== undefined && typeof policy[key] !== "boolean") invalid();
    if (policy[key]) result[key] = true;
  }
  if (policy.failClosed !== undefined && typeof policy.failClosed !== "boolean") invalid();
  if (policy.allowedTools !== undefined) {
    const tools = strings(policy.allowedTools);
    if (tools.length) result.allowedTools = tools;
  }
  if (policy.allowedMcpServers !== undefined) result.allowedMcpServers = strings(policy.allowedMcpServers);
  const fs = policy.filesystem;
  if (fs !== undefined) {
    fields(fs, ["enforceRoots", "allowedRoots", "readOnlyPaths", "deniedPaths", "preWriteSnapshot", "trash"]);
    if (typeof fs.enforceRoots !== "boolean") invalid();
    const allowedRoots = strings(fs.allowedRoots, true);
    if (fs.enforceRoots && !allowedRoots.length) invalid();
    const readOnlyPaths = fs.readOnlyPaths === undefined ? undefined : strings(fs.readOnlyPaths, true);
    const deniedPaths = fs.deniedPaths === undefined ? undefined : strings(fs.deniedPaths, true);
    let preWriteSnapshot;
    if (fs.preWriteSnapshot !== undefined) {
      if (!allowedRoots.length) invalid();
      try { preWriteSnapshot = normalizeSnapshotPolicy(fs.preWriteSnapshot); } catch { invalid(); }
    }
    let trash;
    if (fs.trash !== undefined) {
      if (!allowedRoots.length) invalid();
      try { trash = normalizeTrashPolicy(fs.trash); } catch { invalid(); }
    }
    if (fs.enforceRoots || readOnlyPaths?.length || deniedPaths?.length || preWriteSnapshot || trash)
      result.filesystem = Object.freeze({ enforceRoots: fs.enforceRoots, allowedRoots, readOnlyPaths, deniedPaths,
        ...(preWriteSnapshot ? { preWriteSnapshot } : {}), ...(trash ? { trash } : {}) });
  }
  if (!Object.keys(result).length) return;
  const snapshot = Object.freeze({ ...result, failClosed: policy.failClosed !== false });
  normalized.add(snapshot);
  return snapshot;
}

export function serializeCapabilityPolicy(policy?: CapabilityPolicy): string | undefined {
  return JSON.stringify(normalizeCapabilityPolicy(policy));
}
export function deserializeCapabilityPolicy(value?: string): NormalizedCapabilityPolicy | undefined {
  if (value === undefined) return;
  try { return normalizeCapabilityPolicy(JSON.parse(value)); } catch { return invalid(); }
}
export function requiredSecurityCapabilities(policy?: CapabilityPolicy): (keyof BackendSecurityCapabilities)[] {
  const p = normalizeCapabilityPolicy(policy), required: (keyof BackendSecurityCapabilities)[] = [];
  if (p?.disableShell) required.push("disableShell");
  if (p?.allowedTools || p?.allowedMcpServers || p?.disableDynamicToolDiscovery || p?.disableUntrustedExtensions)
    required.push("explicitToolAllowlist");
  if (p?.filesystem) required.push("filesystemIsolation");
  return required;
}
type BackendDeclaration = { kind: CapabilityBackendKind; security: Readonly<BackendSecurityCapabilities> };
export function validateCapabilityPolicy(target: CapabilityBackendKind | BackendDeclaration,
  policy?: CapabilityPolicy): NormalizedCapabilityPolicy | undefined {
  const p = normalizeCapabilityPolicy(policy);
  if (!p?.failClosed) return p;
  const backend = typeof target === "string" ? target : target.kind;
  const unsupported: Unsupported[] = [];
  for (const capability of requiredSecurityCapabilities(p)) {
    // An injected adapter may offer less than the built-in one, never more.
    const declared = BACKEND_CAPABILITY_MATRIX[backend]?.[capability] ?? "unsupported";
    const level = declared === "enforced" && typeof target !== "string" ? target.security?.[capability] ?? "unsupported" : declared;
    if (level !== "enforced") unsupported.push({ capability, level });
  }
  if (unsupported.length) throw new CapabilityPolicyError("unsupported_capability", backend, unsupported);
  return p;
}

export const SHELL_TOOL_NAMES = Object.freeze(["run_command", "bash", "powershell", "shell", "exec", "terminal"]);
export const DISCOVERY_TOOL_NAMES = Object.freeze(["codemode", "tool_search", "toolsearch", "dynamic_tool_call", "dynamictoolcall"]);
const nativeFiles = new Set(["read", "write", "edit", "grep", "glob", "find", "ls", "notebookedit"]);

/** Adapters must validate identities and flag additional protocol-specific capabilities. */
export interface CapabilityTool {
  name: string;
  shell?: boolean;
  dynamicDiscovery?: boolean;
  nativeFile?: boolean;
  untrustedExtension?: boolean;
  mcpServer?: string;
}
export function mcpServerAllowed(policy: CapabilityPolicy | undefined, server: string): boolean {
  return !policy?.allowedMcpServers || policy.allowedMcpServers.includes(server);
}

/** Called after protocol validation, before any mode or human approval decision. */
export function capabilityDenial(policy: CapabilityPolicy | undefined, tool: CapabilityTool) {
  const p = normalizeCapabilityPolicy(policy);
  if (!p) return;
  const name = tool.name.toLowerCase();
  if (p.disableShell && (tool.shell || SHELL_TOOL_NAMES.includes(name))) return "shell_disabled";
  if (p.disableDynamicToolDiscovery && (tool.dynamicDiscovery || DISCOVERY_TOOL_NAMES.includes(name))) return "discovery_disabled";
  if (p.disableUntrustedExtensions && tool.untrustedExtension && !p.allowedTools?.includes(tool.name) &&
      !(tool.mcpServer && p.allowedMcpServers?.includes(tool.mcpServer))) return "untrusted_extension";
  if (p.filesystem && (tool.nativeFile || nativeFiles.has(name))) return "native_file_disabled";
  if (p.allowedMcpServers && (tool.mcpServer !== undefined || name.startsWith("mcp__"))) {
    if (!tool.mcpServer || !mcpServerAllowed(p, tool.mcpServer)) return "mcp_server_not_allowed";
    if (!p.allowedTools?.some(entry => entry.toLowerCase().startsWith("mcp__"))) return;
  }
  if (p.allowedTools && !p.allowedTools.includes(tool.name)) return "tool_not_allowed";
}
