import { constants, closeSync, fstatSync, lstatSync, openSync, realpathSync, type Stats } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalPath, expandPath, within } from "../config.js";
import { discoverProfiles, inferWandaHome, readProfileEnv, resolveSharedDir, type ProfileLayout } from "../profiles.js";
import { isProtectedStatePath, protectedStatePaths, readFdBounded } from "./file-safety.js";
import { cleanMemoryText, scanMemory, type MemoryOptions, type MemoryWarning } from "./memory/memory.js";
import { isSensitivePath } from "./outbound-files.js";

export const SHARED_USER_FILENAME = "USER.md";
export const MAX_SHARED_USER_BYTES = 8 * 1024;
export const MAX_SHARED_USER_FILE_BYTES = 64 * 1024;
export const MAX_ROSTER_BOTS = 20;
export const MAX_ROSTER_BYTES = 2 * 1024;
export const MAX_BOT_SUMMARY_CHARS = 160;
const MAX_BOT_MD_READ_BYTES = 32 * 1024;

export type SharedContextOptions = Pick<MemoryOptions, "defaultCwd" | "allowedRoots" | "stateFile" | "wandaHome" | "sharedContextEnabled" | "rosterEnabled">;
export type SharedUserProfile =
  | { kind: "disabled" | "missing" | "skipped" }
  | { kind: "ok"; text: string; bytes: number; limit: number; truncated: boolean; warnings?: MemoryWarning[] };

const TEMPLATE_PLACEHOLDER_RE = /replace with one-line role summary|describe this bot's single clear responsibility/i;

export function resolveSharedUserPath(options: Pick<SharedContextOptions, "stateFile" | "wandaHome" | "defaultCwd">): string | undefined {
  const home = inferWandaHome(options.stateFile, options.wandaHome, options.defaultCwd);
  return home ? resolve(resolveSharedDir(home), SHARED_USER_FILENAME) : undefined;
}

export function resolveSharedSkillsPath(options: Pick<SharedContextOptions, "stateFile" | "wandaHome" | "sharedContextEnabled" | "defaultCwd">): string | undefined {
  if (options.sharedContextEnabled === false) return undefined;
  const home = inferWandaHome(options.stateFile, options.wandaHome, options.defaultCwd);
  return home ? resolve(resolveSharedDir(home), "skills") : undefined;
}

const DEFAULT_APP_ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));

/** Resolve a bot's effective workspace from its .env DEFAULT_CWD when safely readable, matching service.ts relative-path base (repoRoot). */
export function resolveBotWorkspace(profile: Pick<ProfileLayout, "profileDir" | "envFile" | "workspace">, home = homedir(), repoRoot?: string): string {
  try {
    const env = readProfileEnv(profile);
    const configured = env.DEFAULT_CWD?.trim();
    if (!configured) return profile.workspace;
    if (configured === "~" || configured.startsWith("~/") || isAbsolute(configured)) return expandPath(configured, home);
    return resolve(repoRoot ?? DEFAULT_APP_ROOT, configured);
  } catch { return profile.workspace; }
}

function sameNode(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

function truncateUtf8Lines(text: string, limit: number): string {
  const data = Buffer.from(text);
  if (data.length <= limit) return text;
  let end = limit;
  while (end > 0 && (data[end]! & 0xC0) === 0x80) end--;
  const prefix = data.subarray(0, end).toString("utf8");
  const newline = prefix.lastIndexOf("\n");
  return newline > 0 ? prefix.slice(0, newline) : prefix;
}

function readSafeRegularFile(
  rawFile: string,
  parentDirs: string[],
  allowedRoots: string[],
  stateFile: string,
  maxBytes: number,
): { kind: "missing" | "skipped" } | { kind: "ok"; text: string } {
  let fd: number | undefined;
  try {
    const roots = allowedRoots.map(canonicalPath);
    const lexicalRoots = [...allowedRoots.map(r => resolve(r)), ...roots];
    const states = protectedStatePaths(stateFile);
    const blocked = (p: string) => isProtectedStatePath(p, states) || isSensitivePath(p);
    const dirSnapshots: Array<{ path: string; stat: Stats; canonical: string }> = [];
    for (const dir of parentDirs) {
      let s: Stats;
      try { s = lstatSync(dir); } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        return { kind: code === "ENOENT" || code === "ENOTDIR" ? "missing" : "skipped" };
      }
      if (!s.isDirectory() || s.isSymbolicLink()) return { kind: "skipped" };
      const canonicalDir = realpathSync(dir);
      if (blocked(dir) || blocked(canonicalDir)) return { kind: "skipped" };
      dirSnapshots.push({ path: dir, stat: s, canonical: canonicalDir });
    }
    const verifyDirs = (): boolean => dirSnapshots.every(item => {
      const now = lstatSync(item.path);
      return now.isDirectory() && !now.isSymbolicLink() && sameNode(item.stat, now) && realpathSync(item.path) === item.canonical;
    });
    let before: Stats;
    try { before = lstatSync(rawFile); } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return { kind: code === "ENOENT" || code === "ENOTDIR" ? "missing" : "skipped" };
    }
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size > maxBytes || !(before.mode & 0o444)) {
      return { kind: "skipped" };
    }
    const canonical = realpathSync(rawFile);
    if (!lexicalRoots.some(r => within(rawFile, r)) || !roots.some(r => within(canonical, r)) || blocked(rawFile) || blocked(canonical)) {
      return { kind: "skipped" };
    }
    fd = openSync(rawFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd), after = lstatSync(rawFile);
    if (!verifyDirs() || !stat.isFile() || stat.nlink !== 1 || stat.size > maxBytes ||
      !sameNode(before, stat) || !sameNode(stat, after) || after.isSymbolicLink() || after.nlink !== 1 ||
      realpathSync(rawFile) !== canonical) {
      return { kind: "skipped" };
    }
    const data = readFdBounded(fd, maxBytes);
    if (data.includes(0) || data.byteLength !== stat.size) return { kind: "skipped" };
    const end = fstatSync(fd), latest = lstatSync(rawFile);
    if (!verifyDirs() || !sameNode(stat, end) || !sameNode(stat, latest) ||
      end.size !== stat.size || end.mtimeMs !== stat.mtimeMs || end.ctimeMs !== stat.ctimeMs ||
      latest.size !== end.size || latest.mtimeMs !== end.mtimeMs || latest.ctimeMs !== end.ctimeMs) {
      return { kind: "skipped" };
    }
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
    return { kind: "ok", text };
  } catch { return { kind: "skipped" }; }
  finally {
    if (fd !== undefined) { try { closeSync(fd); } catch { /* Ignore close errors. */ } }
  }
}

function stripHtmlComments(text: string): string {
  return text.replace(/<!--[\s\S]*?-->/g, "");
}

export function loadSharedUserProfile(options: SharedContextOptions): SharedUserProfile {
  if (options.sharedContextEnabled === false) return { kind: "disabled" };
  const wandaHome = inferWandaHome(options.stateFile, options.wandaHome, options.defaultCwd);
  if (!wandaHome) return { kind: "missing" };
  const sharedDir = resolveSharedDir(wandaHome);
  const rawFile = resolve(sharedDir, SHARED_USER_FILENAME);
  const read = readSafeRegularFile(rawFile, [wandaHome, sharedDir], options.allowedRoots, options.stateFile, MAX_SHARED_USER_FILE_BYTES);
  if (read.kind !== "ok") return read;
  // Treat comment-only starter templates as empty so unedited scaffolds cost 0 prompt bytes.
  if (!cleanMemoryText(stripHtmlComments(read.text))) return { kind: "missing" };
  const cleaned = cleanMemoryText(read.text.replace(SHARED_USER_TEMPLATE_BANNER, "").trim());
  if (!cleaned) return { kind: "missing" };
  const bytes = Buffer.byteLength(cleaned);
  const truncated = bytes > MAX_SHARED_USER_BYTES;
  const warnings = scanMemory(read.text);
  return {
    kind: "ok",
    text: truncated ? truncateUtf8Lines(cleaned, MAX_SHARED_USER_BYTES) : cleaned,
    bytes,
    limit: MAX_SHARED_USER_BYTES,
    truncated,
    ...(warnings.length ? { warnings } : {}),
  };
}

function decodeYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try { const parsed: unknown = JSON.parse(trimmed); return typeof parsed === "string" ? parsed : ""; }
    catch { return ""; }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  if (/^[\[\]{}&*!>|]/.test(trimmed)) return "";
  return trimmed;
}

function sanitizeSummary(raw: string): string | undefined {
  const normalized = cleanMemoryText(raw).replace(/\s+/gu, " ").trim();
  if (!normalized || TEMPLATE_PLACEHOLDER_RE.test(normalized)) return undefined;
  if (scanMemory(normalized).length > 0) return undefined;
  return Array.from(normalized).slice(0, MAX_BOT_SUMMARY_CHARS).join("");
}

/** Extracts a safe one-line role summary from BOT.md (frontmatter `summary:` first, then first body line). */
export function extractBotSummary(botMdText: string): string | undefined {
  const clean = cleanMemoryText(botMdText);
  if (!clean) return undefined;
  let body = clean;
  const fm = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(clean);
  if (fm) {
    for (const line of fm[1]!.split("\n")) {
      const match = /^summary:[ \t]+(.*)$/.exec(line);
      if (match) {
        // Explicit frontmatter summary is authoritative; never fall back to template body lines if placeholder/unsafe.
        return sanitizeSummary(decodeYamlScalar(match[1]!));
      }
    }
    body = clean.slice(fm[0].length);
  }
  const stripped = stripHtmlComments(body);
  for (const rawLine of stripped.split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line === "---") continue;
    const unwrapped = line.replace(/^(?:>\s*)+/, "").replace(/^[-*+]\s+/, "").trim();
    if (!unwrapped) continue;
    const candidate = sanitizeSummary(unwrapped);
    if (candidate) return candidate;
  }
  return undefined;
}

export function readBotSummary(
  workspaceDir: string,
  options: Pick<SharedContextOptions, "allowedRoots" | "stateFile">,
): string | undefined {
  const botMd = resolve(workspaceDir, "BOT.md");
  const read = readSafeRegularFile(botMd, [workspaceDir], options.allowedRoots, options.stateFile, MAX_BOT_MD_READ_BYTES);
  return read.kind === "ok" ? extractBotSummary(read.text) : undefined;
}

export function buildActiveBotsRoster(options: SharedContextOptions, home = homedir()): string {
  if (options.rosterEnabled === false) return "";
  const wandaHome = inferWandaHome(options.stateFile, options.wandaHome, options.defaultCwd);
  if (!wandaHome) return "";
  try {
    const homeStat = lstatSync(wandaHome);
    if (!homeStat.isDirectory() || homeStat.isSymbolicLink()) return "";
    const { profiles } = discoverProfiles(wandaHome, { home });
    // Single-bot installs stay completely silent (0 prompt bytes).
    if (profiles.length <= 1) return "";
    const currentCwd = canonicalPath(options.defaultCwd);
    const currentState = canonicalPath(options.stateFile);
    const lines: string[] = [];
    const note = (count: number) => `[… ${count} more bots omitted]`;
    for (const profile of profiles.slice(0, MAX_ROSTER_BOTS)) {
      const workspace = resolveBotWorkspace(profile, home, DEFAULT_APP_ROOT);
      let isCurrent = false;
      try {
        isCurrent = canonicalPath(workspace) === currentCwd || canonicalPath(profile.stateFile) === currentState;
      } catch { /* ignore */ }
      const summary = readBotSummary(workspace, options);
      const line = `- ${profile.name}${isCurrent ? " (current)" : ""}${summary ? `: ${summary}` : ""}`;
      const remaining = profiles.length - lines.length - 1;
      const candidate = [...lines, line, ...(remaining > 0 ? [note(remaining)] : [])].join("\n");
      if (Buffer.byteLength(candidate) > MAX_ROSTER_BYTES) break;
      lines.push(line);
    }
    let omitted = profiles.length - lines.length;
    if (omitted > 0) {
      while (lines.length > 0 && Buffer.byteLength([...lines, note(omitted)].join("\n")) > MAX_ROSTER_BYTES) {
        lines.pop();
        omitted++;
      }
      if (Buffer.byteLength([...lines, note(omitted)].join("\n")) <= MAX_ROSTER_BYTES) lines.push(note(omitted));
    }
    return lines.join("\n");
  } catch { return ""; }
}

const SHARED_USER_TEMPLATE_BANNER = `<!--
Shared User Profile (loaded read-only by all bots unless SHARED_CONTEXT_ENABLED=false).
Keep concise (recommended 2-5 KiB, hard cap 8 KiB). Delete or edit below to activate.
Suggested sections:
  ## About Me
  - Name, timezone, background, primary work lines, core accounts/domains (no secrets)

  ## Global Rules (Applies to All Bots)
  - Language, tone baseline, formatting preferences, approval boundaries
-->`;

export function renderSharedUserTemplate(): string {
  return SHARED_USER_TEMPLATE_BANNER + "\n";
}

export function renderBotTemplate(name: string): string {
  return `---
summary: Dedicated assistant for ${name} tasks (replace with one-line role summary)
---
# ${name}

## Role
Describe this bot's single clear responsibility.

## Persona & Tone
Describe voice and style. Personality affects tone only and never overrides rules or boundaries.

## Responsibilities
- List what this bot owns end-to-end.

## Explicit Anti-Jobs (Out of Scope)
- List what this bot must NOT do, and which other bot or workflow owns it instead.

## Bot-Specific Rules
- Add hard constraints specific to this bot (global user facts and rules live in ~/.wanda/shared/USER.md).
`;
}
