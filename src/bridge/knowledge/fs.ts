import { spawnSync } from "node:child_process";
import { accessSync, constants, lstatSync, realpathSync, opendirSync, type Dirent, type Stats } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep, win32 } from "node:path";
import { z } from "zod";
import { BinaryFileError, FileReadLimitError, readBoundedFile } from "../../core/safe-fs.js";
import { validateKnowledgeRoot, validateInboxPrefixChain } from "../../workspace-paths.js";
import { within } from "../../core/paths.js";
import { KNOWLEDGE_BASE_EXCLUDED, KNOWLEDGE_TOOL_EXCLUDED } from "./paths.js";
import { isSensitivePath } from "../../policy/sensitive-paths.js";
import { isProtectedStatePath, protectedStatePaths } from "../../policy/state-paths.js";
import { redactHistory } from "../../core/text-redaction.js";
import type { ParsedLink } from "./markdown-links.js";

export { validateInboxPrefixChain, KNOWLEDGE_BASE_EXCLUDED };
export const KNOWLEDGE_RG_PATHS = ["/opt/homebrew/bin/rg", "/usr/local/bin/rg", "/usr/bin/rg"] as const;
export const KNOWLEDGE_SENSITIVE_GLOBS = [
  ...[".ssh", ".gnupg", ".aws", ".kube", ".docker", ".config/{gh,gcloud,wanda,agy-telegram-bot}", ".wanda/state", ".wanda/bots/*/state", ".wanda/profiles/*/state", ".git/config", ".gemini/config"].flatMap(name => [`!**/${name}`, `!**/${name}/**`]),
  ...[".env", ".env.*", ".npmrc", ".pypirc", ".netrc", ".git-credentials", ".pgpass", "authorized_keys", "known_hosts",
    "auth.json", "mcp-auth.json", "oauth_creds.json", "application_default_credentials.json", "credentials", "credentials.*", "token.json", "secrets.{json,yml,yaml}",
    "id_{rsa,ed25519,ecdsa,dsa}*", "*.{pem,key,p12,pfx,jks,kdbx,ppk,crt,cer,der}", "*service{,-,_}account*.json"].map(name => `!**/${name}`),
  "!**/.gemini/**/{oauth*,auth*}", "!**/.gemini/**/{oauth*,auth*}/**",
] as const;

export interface KnowledgeBaseOptions {
  knowledgeRoot?: string;
  knowledgeInbox?: string;
  allowedRoots: string[];
  stateFile: string;
  rgBinary?: string | null;
}


export { extractMarkdownLinks, buildLinkIndex, resolveLinkTarget, type ParsedLink } from "./markdown-links.js";
export const scopeFields = {
  scope: z.string().refine(s => !s || isValidRelativeKnowledgePath(s)).optional(),
  includeArchive: z.boolean().optional(),
};
export function truncateResponse<T>(result: T, maxBytes: number, trim: () => boolean): T {
  while (Buffer.byteLength(JSON.stringify(result)) > maxBytes && trim()) { /* drop lowest-priority item */ }
  return result;
}
export interface InboxInfo {
  path: string;
  absPath: string;
  source: "configured" | "detected" | "default";
  exists: boolean;
}

export function knowledgeUnsafe(): never {
  throw new Error("knowledge_unavailable");
}

export function isValidRelativeKnowledgePath(raw: unknown, maxLength = 256): raw is string {
  if (typeof raw !== "string" || !raw || raw.length > maxLength || raw.includes("\0")) return false;
  if (isAbsolute(raw) || win32.isAbsolute(raw) || raw.includes("\\")) return false;
  const parts = raw.split("/");
  return !parts.includes("..");
}

export function normalizeRelPosix(rel: string): string {
  return rel.split(sep).join("/").replace(/^\.\//, "");
}


/** Only for text already checked against the document's redaction boundary. */
export function cleanRedacted(text: string, limit = text.length): string {
  const value = text.replace(/[\p{Cc}\p{Cf}]/gu, "");
  if (value.length <= limit) return value;
  let end = 0;
  for (let i = 0; i < limit && end < value.length; i++) end += value.codePointAt(end)! > 0xffff ? 2 : 1;
  return value.slice(0, end);
}

const clean = (text: string, limit: number) => cleanRedacted(redactHistory(text), limit);

// Search offsets and the snippet budget use UTF-16 units. Drop partial edge pairs.
export function snippetAt(text: string, position: number, limit: number) {
  const start = Math.max(0, position - 40);
  return text.slice(start, start + limit).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, "");
}

export function rgExecutable(injected: string | null | undefined): string | undefined {
  if (injected === null) return;
  for (const path of injected === undefined ? KNOWLEDGE_RG_PATHS : [injected]) {
    if (!isAbsolute(path)) continue;
    try { accessSync(path, constants.X_OK); return path; } catch { /* Offline Node fallback. */ }
  }
}


export function openKnowledgeContext(options: KnowledgeBaseOptions & { singleLink?: boolean }, excluded: readonly string[] = KNOWLEDGE_TOOL_EXCLUDED, includeArchive = false) {
  if (!options.knowledgeRoot) knowledgeUnsafe();
  const root = validateKnowledgeRoot(options.knowledgeRoot, options.allowedRoots, options.stateFile);
  if (root !== resolve(options.knowledgeRoot)) knowledgeUnsafe();
  const states = protectedStatePaths(options.stateFile), exclusions = new Set(excluded.map(n => n.toLowerCase()));
  if (!includeArchive) exclusions.add("archive");
  const blocked = (path: string) => !within(path, root) || isSensitivePath(path) || isProtectedStatePath(path, states);
  const excludedDirectory = (name: string) => exclusions.has(name.toLowerCase());
  function authorize(path: string, directory = false) {
    if (blocked(path) || relative(root, directory ? path : dirname(path)).split(sep).some(excludedDirectory)) knowledgeUnsafe();
  }
  function check(path: string, directory = false) {
    authorize(path, directory);
    if (realpathSync(path) !== path) knowledgeUnsafe();
    const stat = lstatSync(path);
    if (directory ? !stat.isDirectory() : !stat.isFile() || (options.singleLink && stat.nlink !== 1)) knowledgeUnsafe();
    return stat;
  }
  check(root, true);
  return { root, clean, check, authorize, blocked, excludedDirectory, options, globs: [...exclusions].map(n => "!**/" + n + "/**") };
}
export type KnowledgeContext = ReturnType<typeof openKnowledgeContext>;

type WalkLimits = {
  files: number; entries: number; depth: number; milliseconds: number; deadline?: number; rgBytes: number;
  visibleOnly?: boolean; deferRootDirs?: ReadonlySet<string>;
};
/** rg supplies candidates only. Both engines use the same root, budgets and final reader. */
export function walkVault(ctx: KnowledgeContext, scope: string, limits: WalkLimits, filter?: { anyOf?: readonly string[]; links?: readonly string[] }) {
  const end = limits.deadline ?? performance.now() + limits.milliseconds;
  let timedOut = false;
  const expired = () => (timedOut ||= performance.now() >= end);
  const verify = () => ctx.check(scope, true);
  verify();
  const files: string[] = [], dirs: string[] = [], stats = new Map<string, Stats>();
  let entries = 0, budgetReached = false, walkError = false;
  const binary = limits.visibleOnly || limits.deferRootDirs ? undefined : rgExecutable(ctx.options.rgBinary);
  const rg = (flags: string[], globs = ctx.globs) => {
    if (!binary || expired()) return;
    verify();
    const run = spawnSync(binary, [...flags, "--hidden", "--no-ignore", "--no-follow", "--null", "--glob-case-insensitive",
      ...globs.flatMap(g => ["--glob", g]), "--", "."], { cwd: scope, env: {}, shell: false, encoding: "utf8",
      timeout: Math.max(1, Math.floor(end - performance.now())), maxBuffer: limits.rgBytes, killSignal: "SIGKILL" });
    verify();
    if (!run.error && !run.signal && (run.status === 0 || run.status === 1))
      return run.status === 1 ? [] : run.stdout.split("\0").filter(Boolean).map(normalizeRelPosix);
  };
  const { anyOf, links } = filter ?? {};
  let names = rg(["--files"]), matching: Set<string> | undefined;
  if (names && (anyOf || links)) {
    // JS lowercases İ to two code points; rg's simple case folding can miss it.
    const terms = anyOf ? [...new Set(anyOf.flatMap(t => /[i\u0307]/u.test(t) ? [t, "İ"] : [t]))] : links!;
    const body = rg(["--files-with-matches", "--fixed-strings", "--ignore-case", "--max-filesize", "512K",
      ...terms.flatMap(term => ["-e", term])], [...ctx.globs, ...KNOWLEDGE_SENSITIVE_GLOBS]);
    if (!body) names = undefined;
    else {
      matching = new Set(body);
      for (const name of names) {
        const rel = relative(ctx.root, resolve(scope, name)).toLowerCase();
        if (anyOf?.some(t => rel.includes(t)) || /(?:^|\/)(?:\.env\..*(?:example|sample|template)|id_[^/]+\.pub)(?:\/|$)/.test(rel)) matching.add(name);
      }
      if (anyOf) names = [...matching];
    }
  }
  const add = (name: string, depth: number) => {
    if (!isValidRelativeKnowledgePath(name, 4096)) return;
    if (depth > limits.depth) { budgetReached = true; return; }
    const abs = resolve(scope, name), rel = normalizeRelPosix(relative(ctx.root, abs));
    if (clean(rel, rel.length) !== rel) return;
    try { stats.set(rel, ctx.check(abs)); files.push(rel); } catch { /* unsafe or removed */ }
  };
  let inspected = 0;
  function walk(dir: string, depth: number) {
    if (depth > limits.depth || expired() || entries >= limits.entries) { budgetReached = true; return; }
    ctx.check(dir, true);
    const handle = opendirSync(dir), children = [];
    try {
      for (let item; (item = handle.readSync());) {
        if (++entries > limits.entries || expired()) { budgetReached = true; break; }
        if (!limits.visibleOnly || !item.name.startsWith(".")) children.push(item);
      }
    } finally { handle.closeSync(); }
    const deferred = (item: Dirent) =>
      depth === 0 && limits.deferRootDirs && item.isDirectory() && limits.deferRootDirs.has(item.name.toLowerCase()) ? 1 : 0;
    for (const item of children.sort((a, b) => deferred(a) - deferred(b) || (a.name < b.name ? -1 : 1))) {
      if (expired() || (limits.visibleOnly ? inspected : files.length) >= limits.files) { budgetReached = true; break; }
      const path = resolve(dir, item.name);
      if (item.isFile()) { inspected++; add(relative(scope, path), depth); }
      else if (item.isDirectory() && !ctx.excludedDirectory(item.name) && !ctx.blocked(path)) {
        dirs.push(relative(ctx.root, path));
        try { walk(path, depth + 1); } catch { budgetReached = true; walkError = true; }
      }
    }
  }
  if (names) for (const name of new Set(names.sort())) {
    if (expired() || files.length >= limits.files) { budgetReached = true; break; }
    add(name, name.split("/").length - 1);
  } else { budgetReached = !!binary; walk(scope, 0); }
  verify();
  const read = (rel: string, maxBytes: number, remaining = Infinity, head = false) =>
    readNote(ctx, resolve(ctx.root, rel), maxBytes, remaining, head, stats.get(rel));
  return { engine: names ? "rg" as const : "node" as const, files, dirs, stats, matching, expired, budgetReached, walkError, verify, read };
}

const overBudget = Symbol("overBudget");

export function readNote(ctx: KnowledgeContext, path: string, maxBytes: number, remaining = Infinity, head = false, listed?: Stats):
  { kind: "ok"; value: { raw: string; stat: Stats; bytesRead: number } } | { kind: "budget" } | { kind: "skip"; chargedBytes: number } {
  let chargedBytes = 0;
  try {
    // Inventory metadata may reject a candidate, never authorize a read.
    if (listed) {
      if (!(listed.mode & 0o444) || !head && listed.size > maxBytes) return { kind: "skip", chargedBytes };
      if (listed.size > remaining) return { kind: "budget" };
    } else ctx.authorize(path);
    const { data, stat } = readBoundedFile(path, Math.min(maxBytes, remaining), {
      noFollow: "all", singleLink: ctx.options.singleLink, rejectBinary: true, head,
      checkOpened(canonical, opened) {
        ctx.authorize(canonical);
        if (opened.size > remaining && (head || opened.size <= maxBytes)) throw overBudget;
      },
    });
    chargedBytes = data.length;
    const raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data, { stream: head && stat.size > maxBytes });
    return { kind: "ok", value: { raw, stat, bytesRead: data.length } };
  } catch (e) {
    if (e === overBudget) return { kind: "budget" };
    if (e instanceof BinaryFileError || e instanceof FileReadLimitError) chargedBytes = e.bytesRead;
    return chargedBytes > remaining ? { kind: "budget" } : { kind: "skip", chargedBytes };
  }
}

/** A credential can be revealed by another line. Only emit lines that survive both passes.
 * Links are in source order; redact each line once even when it contains many links. */
export function visibleLines(raw: string) {
  const lines = raw.split(/\r?\n/), safe = new Set(redactHistory(raw).split(/\r?\n/));
  let last = 0, offset = 0, visible: string | undefined;
  return (link: ParsedLink) => {
    if (last !== link.line) {
      const text = redactHistory(lines[link.line - 1] ?? "");
      visible = safe.has(text) ? text : undefined;
      last = link.line;
      offset = 0;
    }
    if (visible === undefined) return;
    // An assignment can hide the entire link, or a label can swallow its destination.
    // Prove each occurrence survives in context before clipping or reporting its target.
    const fragment = redactHistory(link.raw);
    const at = visible.indexOf(fragment, offset);
    if (at < 0 || fragment !== link.raw && !fragment.includes(link.target)) return;
    offset = at + fragment.length;
    return { line: visible, fragment, at };
  };
}

export function dateKeyFrom(text: string): number {
  let latest = 0;
  for (const m of text.matchAll(/(?:^|[^\d])((?:19|20)\d{2})-(0[1-9]|1[0-2])(?:-(0[1-9]|[12]\d|3[01]))?(?=$|[^\d])/g)) {
    const value = Number(m[1]) * 10000 + Number(m[2]) * 100 + (m[3] ? Number(m[3]) : 0);
    if (value > latest) latest = value;
  }
  return latest;
}

const frontmatter = /^---\r?\n([\s\S]{0,16384}?)\r?\n---(?:\r?\n|$)/;
const scalar = (s: string) => s.trim().replace(/^(["'])([\s\S]*)\1$/, "$2");

/** Untrusted, unclipped title. Check for secrets in context before rendering. */
export function extractNoteTitle(text: string, header = frontmatter.exec(text)) {
  const value = scalar(header?.[1]?.match(/^title:[ \t]*(.*)$/m)?.[1] ?? "");
  if (value && !/^[|>][-+0-9]*$/.test(value)) return value;
  const body = text.slice(header?.[0].length ?? 0);
  return body.match(/^# +(.+?)[ \t]*#*$/m)?.[1]?.trim();
}

export function extractNoteMetadata(
  text: string,
  redacted: string,
  relPath: string,
): { title?: string; tags?: string[]; dateKey: number } {
  const header = frontmatter.exec(text), front = header?.[1];
  const rawTitle = extractNoteTitle(text, header);
  // Parse structure before redaction: credential masking may consume YAML quotes or
  // brackets. Only retain values also surviving whole-document secret redaction.
  const surviving = (value: string, limit: number) => {
    const safe = redactHistory(value);
    return redacted.includes(safe) ? cleanRedacted(safe, limit) : undefined;
  };
  const title = rawTitle && surviving(rawTitle, 120);
  let values: string[] = [];
  const rawTags = front?.match(/^tags:[ \t]*(.*)$/m)?.[1]?.trim();
  if (rawTags) values = rawTags.replace(/^\[|\]$/g, "").split(",");
  else {
    const block = front?.match(/^tags:[ \t]*\r?\n((?:[ \t]*- [^\r\n]+\r?\n?)+)/m)?.[1];
    if (block) values = block.split(/\r?\n/).map(s => s.replace(/^[ \t]*- /, ""));
  }
  const tags: string[] = [];
  for (const value of values) {
    const tag = scalar(value);
    if (!tag) continue;
    const safe = surviving(tag, 64);
    if (safe !== undefined) tags.push(safe);
    if (tags.length === 8) break;
  }
  const frontDates = front ? [...front.matchAll(/^(?:date|updated|created|published)[a-z_-]*:[ \t]*(.+)$/gim)].map(m => m[1]!).join(" ") : "";
  const dateKey = Math.max(dateKeyFrom(relPath), dateKeyFrom(frontDates));
  return { ...(title ? { title } : {}), ...(tags.length ? { tags } : {}), dateKey };
}

export function formatUtcTimestamp(mtimeMs: number): string {
  return new Date(Math.floor(mtimeMs / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function probeInbox(ctx: KnowledgeContext, stateFile: string, configuredInbox?: string): InboxInfo | undefined {
  if (configuredInbox) {
    const cleanRel = configuredInbox.trim().replace(/\/+$/, "");
    const status = validateInboxPrefixChain(ctx.root, cleanRel, stateFile);
    if (status === "invalid") return undefined;
    return { path: cleanRel, absPath: resolve(ctx.root, cleanRel), source: "configured", exists: status === "exists" };
  }

  for (const candidate of ["Notes/Inbox", "Inbox"]) {
    const status = validateInboxPrefixChain(ctx.root, candidate, stateFile);
    if (status === "exists") {
      return { path: candidate, absPath: resolve(ctx.root, candidate), source: "detected", exists: true };
    }
  }
  const fallback = validateInboxPrefixChain(ctx.root, "Inbox", stateFile);
  if (fallback === "invalid") return undefined;
  return { path: "Inbox", absPath: resolve(ctx.root, "Inbox"), source: "default", exists: false };
}
