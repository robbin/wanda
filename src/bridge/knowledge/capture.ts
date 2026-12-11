import { createHash, randomUUID } from "node:crypto";
import { constants, closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, realpathSync, renameSync, unlinkSync, writeFileSync, type Stats } from "node:fs";
import { basename, dirname, relative, resolve } from "node:path";
import { canonicalPath, within } from "../../config.js";
import { redactSecrets } from "../../logger.js";
import { getOwnProcessFingerprint } from "../../ops/process-fingerprint.js";
import {
  isValidInboxRelativePath, KNOWLEDGE_TOOL_EXCLUDED, normalizeRelPosix, openKnowledgeContext,
  probeInboxDirectory, readSafeUtf8File, type KnowledgeBaseOptions,
} from "./fs.js";
import { optionalMemoryStat, sameMemoryFile } from "../memory/memory.js";

export type KnowledgeCaptureMode = "note" | "append";
export type KnowledgeCaptureOptions = KnowledgeBaseOptions & {
  defaultCwd?: string;
  now?: Date | (() => Date);
};

export interface KnowledgeCaptureInput {
  content: string;
  title?: string;
  mode?: KnowledgeCaptureMode;
  tags?: string[];
  source?: string;
}

export type KnowledgeCaptureResult = { kind: "error"; error: string; message: string; stopRetry?: boolean } | {
  kind: "ok";
  path: string;
  mode: KnowledgeCaptureMode;
  created: boolean;
  inbox: string;
  inboxSource: "configured" | "detected" | "created_default";
  bytes: number;
};

export const KNOWLEDGE_CAPTURE_LIMITS = {
  maxContentBytes: 16 * 1024,
  maxAppendFileBytes: 256 * 1024,
  maxTitleChars: 120,
  maxTags: 8,
  maxTagChars: 48,
  maxSourceChars: 512,
  maxSlugChars: 60,
  maxCollisions: 99,
  lockWaitMs: 400,
} as const;

// Covers high-risk credentials across JSON/YAML/ENV/CLI/URL query parameters while avoiding
// false positives on ordinary prose notes such as bare `key: ...` or `session: ...`.
const HIGH_RISK_FIELD_NAME = String.raw`[\w-]*(?:token|secret|password|passwd|api[_-]?key|private[_-]?key|authorization|credential)[\w-]*`;
const HIGH_RISK_ASSIGNMENT = new RegExp(
  String.raw`(?:^|[^\w])(["']?)(${HIGH_RISK_FIELD_NAME})\1\s*[:=]\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|\x60([^\x60\r\n]+)\x60|([^\s"'\x60,;{}[\]#]+))`,
  "gim",
);
const HIGH_RISK_YAML_BLOCK = new RegExp(
  String.raw`(?:^|\n)[ \t]*(["']?)(${HIGH_RISK_FIELD_NAME})\1[ \t]*:[ \t]*[|>][+-]?[ \t]*\r?\n([ \t]+\S[^\r\n]*)`,
  "gim",
);
const HIGH_RISK_CLI_FLAG = new RegExp(
  String.raw`(?:^|\s)--(${HIGH_RISK_FIELD_NAME})(?:=|\s+)(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s"'\x60]+))`,
  "gim",
);
const SENSITIVE_QUERY_NAMES = new Set(
  "token access_token refresh_token id_token api_key apikey key secret password passwd auth authorization sig signature credential session cookie".split(" "),
);
const BENIGN_SECRET_PLACEHOLDERS = /^(?:true|false|null|undefined|none|empty|redacted|\*+|x+|your[_-]?[a-z0-9_-]*|<[^>]+>|\$\{?[A-Z0-9_]+\}?)$/i;

const HIGH_RISK_DIRECT_PATTERNS = [
  /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/,
  /\b(?:AIza[\w-]{20,}|sk-[\w-]{12,}|gh[pousr]_[\w]{12,}|github_pat_[\w]{12,}|xox[baprs]-[\w-]{10,}|AKIA[A-Z0-9]{16})\b/,
  /\b\d{6,}:[A-Za-z0-9_-]{20,}\b/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}\b/i,
  /(?:^|[\s"'(/])[^\s/:@<>"']+:[^\s/@<>"']{3,}@(?:[a-z0-9.-]+\.[a-z]{2,}|localhost|\d{1,3}(?:\.\d{1,3}){3}|\[[0-9a-f:]+\])/i,
] as const;

const failure = (error: string, message: string): KnowledgeCaptureResult => ({ kind: "error", error, message });

function isSubstantiveSecretValue(raw: string | undefined): boolean {
  if (!raw) return false;
  const trimmed = raw.trim();
  if (trimmed.length < 3) return false;
  return !BENIGN_SECRET_PLACEHOLDERS.test(trimmed);
}

export function containsHighRiskSecret(text: string): boolean {
  if (redactSecrets(text) !== text) return true;
  if (HIGH_RISK_DIRECT_PATTERNS.some(pattern => pattern.test(text))) return true;

  HIGH_RISK_ASSIGNMENT.lastIndex = 0;
  for (let m; (m = HIGH_RISK_ASSIGNMENT.exec(text));) {
    const val = m[3] ?? m[4] ?? m[5] ?? m[6];
    if (isSubstantiveSecretValue(val)) return true;
  }

  HIGH_RISK_YAML_BLOCK.lastIndex = 0;
  for (let m; (m = HIGH_RISK_YAML_BLOCK.exec(text));) {
    if (isSubstantiveSecretValue(m[3])) return true;
  }

  HIGH_RISK_CLI_FLAG.lastIndex = 0;
  for (let m; (m = HIGH_RISK_CLI_FLAG.exec(text));) {
    const val = m[2] ?? m[3] ?? m[4];
    if (isSubstantiveSecretValue(val)) return true;
  }

  for (const m of text.matchAll(/([?&])([^\s=&#<>"']+)=([^\s&#<>"']*)/g)) {
    let key = m[2]!;
    try { key = decodeURIComponent(key); } catch { /* keep literal */ }
    if (SENSITIVE_QUERY_NAMES.has(key.toLowerCase()) && isSubstantiveSecretValue(m[3])) return true;
  }
  return false;
}

function validTag(raw: unknown): string | undefined {
  if (typeof raw !== "string") return;
  const trimmed = raw.trim().replace(/^#+/, "");
  if (!trimmed || !trimmed.isWellFormed() || trimmed.length > KNOWLEDGE_CAPTURE_LIMITS.maxTagChars) return;
  if (/[\p{Cc}\p{Cf}\s"'\\[\]{},#]/u.test(trimmed)) return;
  return trimmed;
}

function validSourceUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string") return;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > KNOWLEDGE_CAPTURE_LIMITS.maxSourceChars || /[\p{Cc}\p{Cf}\s]/u.test(trimmed)) return;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return;
    return trimmed;
  } catch { return; }
}

function parseInput(input: unknown): KnowledgeCaptureInput | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return;
  const v = input as Record<string, unknown>;
  if (Object.keys(v).some(k => !["content", "title", "mode", "tags", "source"].includes(k))) return;
  if (typeof v.content !== "string" || !v.content.isWellFormed() || v.content.includes("\0")) return;
  const content = v.content.replace(/\r\n?/g, "\n").trim();
  if (!content || Buffer.byteLength(content) > KNOWLEDGE_CAPTURE_LIMITS.maxContentBytes) return;

  let title: string | undefined;
  if (v.title !== undefined) {
    if (typeof v.title !== "string" || !v.title.isWellFormed() || v.title.includes("\0")) return;
    const cleanTitle = v.title.replace(/[\r\n\p{Cc}\p{Cf}]+/gu, " ").trim();
    if (cleanTitle.length > KNOWLEDGE_CAPTURE_LIMITS.maxTitleChars) return;
    title = cleanTitle || undefined;
  }

  let mode: KnowledgeCaptureMode = "note";
  if (v.mode !== undefined) {
    if (v.mode !== "note" && v.mode !== "append") return;
    mode = v.mode;
  }

  let tags: string[] | undefined;
  if (v.tags !== undefined) {
    if (!Array.isArray(v.tags) || v.tags.length > KNOWLEDGE_CAPTURE_LIMITS.maxTags) return;
    const cleaned: string[] = [];
    for (const item of v.tags) {
      const tag = validTag(item);
      if (!tag) return;
      if (!cleaned.includes(tag)) cleaned.push(tag);
    }
    tags = cleaned.length ? cleaned : undefined;
  }

  let source: string | undefined;
  if (v.source !== undefined && v.source !== "") {
    source = validSourceUrl(v.source);
    if (!source) return;
  }

  return { content, title, mode, tags, source };
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function localTimestamp(date: Date): { dateStr: string; timeStr: string; compactTime: string; isoLocal: string } {
  const yyyy = date.getFullYear();
  const mm = pad2(date.getMonth() + 1);
  const dd = pad2(date.getDate());
  const hh = pad2(date.getHours());
  const min = pad2(date.getMinutes());
  const ss = pad2(date.getSeconds());
  const offsetMin = -date.getTimezoneOffset();
  const sign = offsetMin >= 0 ? "+" : "-";
  const absOffset = Math.abs(offsetMin);
  const tz = `${sign}${pad2(Math.floor(absOffset / 60))}:${pad2(absOffset % 60)}`;
  return {
    dateStr: `${yyyy}-${mm}-${dd}`,
    timeStr: `${hh}:${min}`,
    compactTime: `${hh}${min}${ss}`,
    isoLocal: `${yyyy}-${mm}-${dd}T${hh}:${min}:${ss}${tz}`,
  };
}

function buildSlug(title: string | undefined, content: string, fallbackTime: string): string {
  const firstLine = content.split("\n").find(l => l.trim()) ?? "";
  const raw = (title || firstLine)
    .replace(/^#+\s*/, "")
    .replace(/https?:\/\/\S+/gi, "")
    .replace(/[\p{Cc}\p{Cf}]/gu, "")
    .replace(/[/\\:*?"<>|#[\]`~^]/g, " ")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-._]+|[-._]+$/g, "");
  const clipped = Array.from(raw).slice(0, KNOWLEDGE_CAPTURE_LIMITS.maxSlugChars).join("").replace(/-+$/g, "");
  return clipped || `${fallbackTime}-note`;
}

function ensureInboxDirectory(ctx: ReturnType<typeof openKnowledgeContext>, relPath: string): { absPath: string; createdDir: boolean } {
  if (!isValidInboxRelativePath(relPath)) throw new Error("unsafe_inbox");
  const segments = relPath.split("/").filter(Boolean);
  let current = ctx.root;
  let createdDir = false;
  for (const segment of segments) {
    if (ctx.excludedDirectory(segment)) throw new Error("unsafe_inbox");
    current = resolve(current, segment);
    if (!within(current, ctx.root) || ctx.blocked(current)) throw new Error("unsafe_inbox");
    try {
      const stat = lstatSync(current);
      if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(current) !== current) {
        throw new Error("unsafe_inbox");
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error("unsafe_inbox");
      mkdirSync(current, { mode: 0o755 });
      const created = lstatSync(current);
      if (!created.isDirectory() || created.isSymbolicLink() || realpathSync(current) !== current) {
        throw new Error("unsafe_inbox");
      }
      createdDir = true;
    }
  }
  return { absPath: current, createdDir };
}

/**
 * Resolves a shared cooperative lock directory across multi-profile layouts:
 * - `<wandaHome>/state/state.json` and `<wandaHome>/profiles/<name>/state/state.json`
 *   both converge onto `<wandaHome>/state/locks`, ensuring mutual exclusion when
 *   multiple profiles write to the same shared `KNOWLEDGE_ROOT` without placing lock
 *   files inside Obsidian/Syncthing directories.
 */
export function resolveCaptureLockDir(stateFile: string): string {
  const stateDir = resolve(dirname(stateFile));
  if (basename(stateDir) === "state") {
    const profileDir = dirname(stateDir);
    const profilesParent = dirname(profileDir);
    if (basename(profilesParent) === "profiles") {
      const wandaHome = dirname(profilesParent);
      return resolve(wandaHome, "state", "locks");
    }
  }
  return resolve(stateDir, "locks");
}

function acquireCaptureLock(options: KnowledgeCaptureOptions, canonicalTargetKey: string): { release(): void; verify(): void } {
  const rawDir = resolveCaptureLockDir(options.stateFile), expectedDir = canonicalPath(rawDir);
  if (options.knowledgeRoot && within(expectedDir, canonicalPath(options.knowledgeRoot))) throw new Error("lock_unavailable");
  if (options.defaultCwd && within(expectedDir, canonicalPath(options.defaultCwd))) throw new Error("lock_unavailable");
  mkdirSync(rawDir, { recursive: true, mode: 0o700 });
  const dir = realpathSync(rawDir), parent = lstatSync(rawDir);
  if (dir !== expectedDir || !parent.isDirectory() || parent.isSymbolicLink()) throw new Error("lock_unavailable");
  const digest = createHash("sha256").update(canonicalTargetKey).digest("hex").slice(0, 16);
  const path = resolve(dir, `capture-${digest}.lock`), deadline = performance.now() + KNOWLEDGE_CAPTURE_LIMITS.lockWaitMs;
  const verifyParent = () => {
    const stat = lstatSync(rawDir);
    if (!stat.isDirectory() || stat.isSymbolicLink() || !sameMemoryFile(parent, stat) || realpathSync(rawDir) !== dir) throw new Error("lock_unavailable");
  };
  while (true) {
    verifyParent();
    let fd: number;
    try { fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw new Error("lock_unavailable");
      if (performance.now() >= deadline) throw new Error("lock_timeout");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      continue;
    }
    let own: Stats;
    try { own = fstatSync(fd); }
    catch (error) { closeSync(fd); throw error; }
    const release = () => {
      try { verifyParent(); const current = optionalMemoryStat(path); if (current?.isFile() && current.nlink === 1 && sameMemoryFile(current, own)) unlinkSync(path); }
      catch { /* Conservative: never remove a changed lock. */ }
    };
    try {
      verifyParent();
      const current = lstatSync(path);
      if (!own.isFile() || own.nlink !== 1 || !current.isFile() || current.nlink !== 1 || !sameMemoryFile(current, own)) throw new Error("lock_unavailable");
      writeFileSync(fd, JSON.stringify({ pid: process.pid, startTime: getOwnProcessFingerprint()?.startTime, createdAt: new Date().toISOString() }) + "\n");
      fsyncSync(fd);
    } catch (error) { release(); throw error; }
    finally { closeSync(fd); }
    return {
      release,
      verify() {
        verifyParent();
        const current = lstatSync(path);
        if (!current.isFile() || current.nlink !== 1 || !sameMemoryFile(current, own)) throw new Error("lock_unavailable");
      },
    };
  }
}

function renderNoteMarkdown(args: KnowledgeCaptureInput, isoLocal: string): string {
  const fm: string[] = ["---"];
  if (args.title) fm.push(`title: ${JSON.stringify(args.title)}`);
  fm.push(`captured: ${JSON.stringify(isoLocal)}`);
  if (args.source) fm.push(`source: ${JSON.stringify(args.source)}`);
  if (args.tags?.length) fm.push(`tags: [${args.tags.map(t => JSON.stringify(t)).join(", ")}]`);
  fm.push("---", "");
  const parts = [...fm];
  if (args.title && !args.content.startsWith("# ")) parts.push(`# ${args.title}`, "");
  parts.push(args.content, "");
  return parts.join("\n");
}

function renderAppendSection(args: KnowledgeCaptureInput, timeStr: string): string {
  const lines: string[] = [`## ${timeStr}${args.title ? ` ${args.title}` : ""}`];
  const meta: string[] = [];
  if (args.source) meta.push(`Source: ${args.source}`);
  if (args.tags?.length) meta.push(`Tags: ${args.tags.map(t => `#${t}`).join(" ")}`);
  if (meta.length) lines.push(meta.join(" · "));
  lines.push("", args.content, "");
  return lines.join("\n");
}

function renderDailyHeader(dateStr: string): string {
  return [
    "---",
    `title: ${JSON.stringify(`${dateStr} Captures`)}`,
    `date: ${JSON.stringify(dateStr)}`,
    `tags: ["inbox", "capture"]`,
    "---",
    "",
    `# ${dateStr} Captures`,
    "",
  ].join("\n");
}

/**
 * Cooperative inbox-scoped writer with pre/post parent-chain verification and cross-profile
 * locking. Note: Node.js lacks dirfd-relative openat/renameat primitives, so this is a
 * cooperative guardrail rather than a kernel-enforced OS sandbox against a concurrent
 * same-user adversary swapping parent directories in the microsecond window around open/rename.
 * External editors do not participate in the cooperative lock.
 */
export function knowledgeCapture(options: KnowledgeCaptureOptions, input: unknown): KnowledgeCaptureResult {
  if (!options.knowledgeRoot) return failure("unavailable", "Knowledge capture unavailable or disabled.");
  const args = parseInput(input);
  if (!args) return failure("invalid_input", "Invalid knowledge capture arguments. Provide non-empty content (<= 16 KiB), optional title, mode (note|append), tags and http(s) source.");
  const combined = [args.title ?? "", args.source ?? "", (args.tags ?? []).join(" "), args.content].join("\n");
  if (containsHighRiskSecret(combined)) {
    return failure("sensitive_content", "Capture rejected: content appears to contain sensitive credentials or secrets. Remove them before saving to the knowledge base.");
  }

  let release: (() => void) | undefined;
  let tempFd: number | undefined;
  let cleanupTemp: (() => void) | undefined;
  try {
    const ctx = openKnowledgeContext(options, KNOWLEDGE_TOOL_EXCLUDED, false);
    const probed = probeInboxDirectory(ctx, options.stateFile, options.knowledgeInbox);
    if (!probed) return failure("unavailable", "Configured knowledge inbox path is unsafe or invalid.");

    const { absPath: inboxAbs, createdDir } = ensureInboxDirectory(ctx, probed.path);
    const verifyInbox = ctx.directories(inboxAbs);
    const inboxSource: "configured" | "detected" | "created_default" =
      probed.source === "configured" ? "configured" : createdDir ? "created_default" : "detected";

    const now = typeof options.now === "function" ? options.now() : (options.now ?? new Date());
    const { dateStr, timeStr, compactTime, isoLocal } = localTimestamp(now);

    if (args.mode !== "append") {
      const lock = acquireCaptureLock(options, `inbox:${inboxAbs}`);
      release = lock.release;
      const slug = buildSlug(args.title, args.content, compactTime);
      const body = renderNoteMarkdown(args, isoLocal);
      const data = Buffer.from(body, "utf8");
      for (let attempt = 1; attempt <= KNOWLEDGE_CAPTURE_LIMITS.maxCollisions; attempt++) {
        verifyInbox();
        lock.verify();
        const filename = attempt === 1 ? `${dateStr}-${slug}.md` : `${dateStr}-${slug}-${attempt}.md`;
        const targetAbs = resolve(inboxAbs, filename);
        if (!within(targetAbs, inboxAbs) || ctx.blocked(targetAbs)) return failure("unavailable", "Unsafe capture target path.");
        let fd: number | undefined;
        try {
          fd = openSync(targetAbs, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644);
          // Re-verify parent chain and target identity BEFORE writing any payload bytes.
          verifyInbox();
          lock.verify();
          const own = fstatSync(fd);
          const beforeWrite = lstatSync(targetAbs);
          if (!own.isFile() || own.nlink !== 1 || !beforeWrite.isFile() || beforeWrite.nlink !== 1 ||
            !sameMemoryFile(beforeWrite, own) || realpathSync(targetAbs) !== targetAbs) {
            throw new Error("capture_unsafe");
          }
          writeFileSync(fd, data);
          fsyncSync(fd);
          verifyInbox();
          lock.verify();
          const afterWrite = lstatSync(targetAbs);
          if (!afterWrite.isFile() || afterWrite.nlink !== 1 || !sameMemoryFile(afterWrite, own) || realpathSync(targetAbs) !== targetAbs) {
            throw new Error("capture_unsafe");
          }
          const rel = normalizeRelPosix(relative(ctx.root, targetAbs));
          return { kind: "ok", path: rel, mode: "note", created: true, inbox: probed.path, inboxSource, bytes: data.length };
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
          throw error;
        } finally {
          if (fd !== undefined) { try { closeSync(fd); } catch { /* ignore */ } }
        }
      }
      return failure("conflict", "Too many capture filename collisions for today; specify a distinct title.");
    }

    // Append mode: share the same inbox-scoped lock as note mode so a note titled
    // "captures" cannot race with append on the same YYYY-MM-DD-captures.md file.
    const targetAbs = resolve(inboxAbs, `${dateStr}-captures.md`);
    if (!within(targetAbs, inboxAbs) || ctx.blocked(targetAbs)) return failure("unavailable", "Unsafe capture target path.");
    const lock = acquireCaptureLock(options, `inbox:${inboxAbs}`);
    release = lock.release;
    verifyInbox();
    const section = renderAppendSection(args, timeStr);

    let existingStat: Stats | undefined;
    try { existingStat = lstatSync(targetAbs); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }

    if (!existingStat) {
      const body = renderDailyHeader(dateStr) + section;
      const data = Buffer.from(body, "utf8");
      let fd: number | undefined;
      try {
        fd = openSync(targetAbs, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644);
        verifyInbox();
        lock.verify();
        const own = fstatSync(fd);
        const beforeWrite = lstatSync(targetAbs);
        if (!own.isFile() || own.nlink !== 1 || !beforeWrite.isFile() || beforeWrite.nlink !== 1 ||
          !sameMemoryFile(beforeWrite, own) || realpathSync(targetAbs) !== targetAbs) {
          throw new Error("capture_unsafe");
        }
        writeFileSync(fd, data);
        fsyncSync(fd);
        verifyInbox();
        lock.verify();
        const afterWrite = lstatSync(targetAbs);
        if (!afterWrite.isFile() || afterWrite.nlink !== 1 || !sameMemoryFile(afterWrite, own) || realpathSync(targetAbs) !== targetAbs) {
          throw new Error("capture_unsafe");
        }
        return { kind: "ok", path: normalizeRelPosix(relative(ctx.root, targetAbs)), mode: "append", created: true, inbox: probed.path, inboxSource, bytes: data.length };
      } finally {
        if (fd !== undefined) { try { closeSync(fd); } catch { /* ignore */ } }
      }
    }

    if (!existingStat.isFile() || existingStat.isSymbolicLink() || existingStat.nlink !== 1 || realpathSync(targetAbs) !== targetAbs) {
      return failure("unavailable", "Daily capture file is unsafe or not a regular file.");
    }
    const loaded = readSafeUtf8File(ctx, targetAbs, KNOWLEDGE_CAPTURE_LIMITS.maxAppendFileBytes);
    if (loaded.kind === "budget") return failure("budget", "Daily capture file exceeded size limit; use note mode instead.");
    if (loaded.kind !== "ok") return failure("unavailable", "Daily capture file could not be read safely.");

    const existing = loaded.value.raw;
    const separator = existing.endsWith("\n\n") ? "" : existing.endsWith("\n") ? "\n" : "\n\n";
    const nextText = existing + separator + section;
    const data = Buffer.from(nextText, "utf8");
    if (data.length > KNOWLEDGE_CAPTURE_LIMITS.maxAppendFileBytes) {
      return failure("budget", "Daily capture file would exceed size limit; use note mode instead.");
    }

    verifyInbox();
    lock.verify();
    const tempPath = resolve(inboxAbs, `.capture-${randomUUID()}.tmp`);
    tempFd = openSync(tempPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644);
    const own = fstatSync(tempFd);
    const verifyTemp = () => {
      verifyInbox();
      const cur = lstatSync(tempPath);
      if (!own.isFile() || own.nlink !== 1 || !cur.isFile() || cur.nlink !== 1 || !sameMemoryFile(cur, own) || realpathSync(tempPath) !== tempPath) {
        throw new Error("capture_unsafe");
      }
    };
    cleanupTemp = () => { try { verifyTemp(); unlinkSync(tempPath); } catch { /* ignore */ } };
    verifyTemp();
    lock.verify();
    writeFileSync(tempFd, data);
    fsyncSync(tempFd);
    verifyTemp();

    const latestStat = lstatSync(targetAbs);
    if (!latestStat.isFile() || latestStat.isSymbolicLink() || latestStat.nlink !== 1 ||
      !sameMemoryFile(loaded.value.stat, latestStat) || latestStat.size !== loaded.value.stat.size || latestStat.mtimeMs !== loaded.value.stat.mtimeMs) {
      return failure("conflict", "Daily capture file changed concurrently; please retry.");
    }
    verifyInbox();
    verifyTemp();
    lock.verify();
    renameSync(tempPath, targetAbs);
    cleanupTemp = undefined;
    return {
      kind: "ok",
      path: normalizeRelPosix(relative(ctx.root, targetAbs)),
      mode: "append",
      created: false,
      inbox: probed.path,
      inboxSource,
      bytes: data.length,
    };
  } catch (error) {
    const code = (error as Error).message;
    if (code === "lock_timeout") return failure("lock_timeout", "Knowledge capture lock busy; retry shortly.");
    return failure("unavailable", "Knowledge capture could not safely write to the inbox.");
  } finally {
    if (tempFd !== undefined) { try { closeSync(tempFd); } catch { /* ignore */ } }
    cleanupTemp?.();
    release?.();
  }
}
