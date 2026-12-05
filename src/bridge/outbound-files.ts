import { constants, closeSync, fstatSync, lstatSync, openSync, realpathSync } from "node:fs";
import { basename, extname, resolve } from "node:path";
import { canonicalPath, expandPath, within } from "../config.js";
import { redact } from "../logger.js";
import { protectedStatePaths, isProtectedStatePath, readFdBounded, FileReadLimitError } from "./file-safety.js";

export const MAX_OUTBOUND_FILE_BYTES = 50 * 1024 * 1024;
export const MAX_OUTBOUND_PHOTO_BYTES = 10 * 1024 * 1024;
export const MAX_OUTBOUND_FILES_PER_TURN = 10;
export const MAX_CAPTION_LENGTH = 1024;
export interface OutboundFileRequest { rawPath: string; caption?: string }
export type OutboundFileErrorCode = "invalidPath" | "notFound" | "notFile" | "notAllowed" | "blocked" | "empty" | "tooLarge";
export interface OutboundFile {
  kind: "photo" | "audio" | "document"; filename: string; data: Buffer; caption?: string;
}
const scheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const controls = /[\x00-\x1f]/;

// Redact before sanitizing: punctuation removal must not disguise a credential.
export function safeOutboundFilename(rawPath: string): string {
  const normalized = rawPath.normalize("NFKC").replace(/[\x00-\x1f\x7f]/g, "");
  if (scheme.test(normalized.trim()) || redact(normalized) !== normalized) return "file";
  const name = basename(normalized.replace(/\\/g, "/"))
    .replace(/[\x00-\x1f\x7f/\\]/g, "").replace(/[^\p{L}\p{N} ._-]/gu, "_");
  const extension = extname(name).slice(0, 20);
  const stem = name.slice(0, name.length - extname(name).length).replace(/^\.+/, "").trim().slice(0, 100);
  return stem ? stem + extension : "file";
}
export class OutboundFileError extends Error {
  readonly label: string;
  constructor(readonly code: OutboundFileErrorCode, rawPath: string) {
    super(code); this.name = "OutboundFileError"; this.label = safeOutboundFilename(rawPath);
  }
}
function cleanCaption(caption?: string): string | undefined {
  return caption?.replace(/[\x00-\x1f]/g, "").trim().slice(0, MAX_CAPTION_LENGTH) || undefined;
}
export function parseOutboundRequest(body: string): OutboundFileRequest {
  const pipe = body.indexOf("|");
  const rawPath = (pipe < 0 ? body : body.slice(0, pipe)).trim();
  const caption = cleanCaption(pipe < 0 ? undefined : body.slice(pipe + 1));
  return { rawPath, ...(caption ? { caption } : {}) };
}
export function extractOutboundFiles(text: string): { text: string; requests: OutboundFileRequest[]; truncated: number } {
  const requests: OutboundFileRequest[] = [];
  const lines: Array<{ raw: string; blank: boolean; removed?: boolean }> = [];
  let fence: { char: string; length: number } | undefined, truncated = 0, removed = false;
  for (const raw of text.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    const line = raw.replace(/\r?\n$/, "");
    const marker = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      lines.push({ raw, blank: false }); // Code, including its whitespace, is immutable.
      if (marker && marker[1]![0] === fence.char && marker[1]!.length >= fence.length && !marker[2]!.trim()) fence = undefined;
      continue;
    }
    if (marker) {
      fence = { char: marker[1]![0]!, length: marker[1]!.length };
      lines.push({ raw, blank: false }); continue;
    }
    const match = /^\[\[send-file:\s*(.+?)\s*\]\]$/.exec(line.trim());
    if (match) {
      const request = parseOutboundRequest(match[1]!);
      if (request.rawPath) {
        if (requests.length < MAX_OUTBOUND_FILES_PER_TURN) requests.push(request); else truncated++;
      }
      lines.push({ raw: "", blank: true, removed: true }); removed = true;
    } else lines.push({ raw, blank: !line.trim() });
  }
  if (!removed) return { text, requests, truncated };
  // Only collapse whitespace runs touched by a removed directive, never unrelated paragraphs.
  let clean = "";
  for (let i = 0; i < lines.length;) {
    if (!lines[i]!.blank) { clean += lines[i++]!.raw; continue; }
    let end = i;
    while (end < lines.length && lines[end]!.blank) end++;
    const run = lines.slice(i, end);
    clean += run.some(l => l.removed)
      ? (i > 0 && end < lines.length ? run.find(l => !l.removed)?.raw ?? "" : "")
      : run.map(l => l.raw).join("");
    i = end;
  }
  return { text: clean, requests, truncated };
}
export function isSensitivePath(path: string): boolean {
  const parts = path.toLowerCase().split("/"), name = parts.at(-1)!;
  if (parts.some(p => [".ssh", ".gnupg", ".aws", ".kube", ".docker"].includes(p))) return true;
  if (parts.some((p, i) => (p === ".config" && ["gh", "gcloud", "wanda", "agy-telegram-bot"].includes(parts[i + 1] ?? "")) ||
    (p === ".wanda" && parts[i + 1] === "state") ||
    ([".git", ".gemini"].includes(p) && parts[i + 1] === "config"))) return true;
  if (/^\.env(?:\.|$)/.test(name) && !/\.(example|sample|template)$/.test(name)) return true;
  if ([".npmrc", ".pypirc", ".netrc", ".git-credentials", ".pgpass", "authorized_keys", "known_hosts",
    "oauth_creds.json", "application_default_credentials.json", "credentials.json", "token.json", "secrets.json", "secrets.yml", "secrets.yaml"].includes(name)) return true;
  if (/^id_(rsa|ed25519|ecdsa|dsa)/.test(name) && !name.endsWith(".pub")) return true;
  return /\.(pem|key|p12|pfx|jks|kdbx|ppk)$/.test(name) || /service[-_]?account.*\.json$/.test(name) ||
    (parts.includes(".gemini") && /^(oauth|auth)/.test(name));
}
export function prepareOutboundFile(rawPath: string, options: {
  baseCwd: string; allowedRoots: string[]; stateFile: string; home?: string; caption?: string;
}): OutboundFile {
  const fail = (code: OutboundFileErrorCode): never => { throw new OutboundFileError(code, rawPath); };
  if (!rawPath.trim() || controls.test(rawPath) || scheme.test(rawPath.trim())) fail("invalidPath");
  let fd: number | undefined;
  try {
    const path = rawPath === "~" || rawPath.startsWith("~/") ? expandPath(rawPath, options.home) : resolve(options.baseCwd, rawPath);
    let canonical: string;
    try { canonical = realpathSync(path); } catch { return fail("notFound"); }
    if (!options.allowedRoots.some(root => within(canonical, canonicalPath(root)))) fail("notAllowed");
    const states = protectedStatePaths(options.stateFile);
    const blocked = (p: string) => isProtectedStatePath(p, states) || isSensitivePath(p);
    // Check both names so a harmless-looking symlink cannot bypass a sensitive target (or vice versa).
    if (blocked(canonical) || blocked(path)) fail("blocked");
    const before = lstatSync(canonical);
    if (!before.isFile()) fail("notFile");
    if (before.nlink !== 1) fail("notAllowed");
    // NONBLOCK also prevents a raced-in FIFO from hanging the bridge before fstat.
    fd = openSync(canonical, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile()) fail("notFile");
    if (stat.nlink !== 1) fail("notAllowed");
    if (stat.size === 0) fail("empty");
    if (stat.size > MAX_OUTBOUND_FILE_BYTES) fail("tooLarge");
    if (stat.dev !== before.dev || stat.ino !== before.ino || realpathSync(canonical) !== canonical) fail("notAllowed");
    const after = lstatSync(canonical);
    if (after.nlink !== 1 || after.dev !== stat.dev || after.ino !== stat.ino) fail("notAllowed");
    const data = readFdBounded(fd, MAX_OUTBOUND_FILE_BYTES);
    if (!data.byteLength) fail("empty");
    if (data.byteLength > MAX_OUTBOUND_FILE_BYTES) fail("tooLarge");
    const extension = extname(canonical).toLowerCase();
    const kind = [".png", ".jpg", ".jpeg", ".webp"].includes(extension) && data.byteLength <= MAX_OUTBOUND_PHOTO_BYTES ? "photo" :
      [".mp3", ".m4a", ".ogg", ".wav", ".flac", ".aac"].includes(extension) ? "audio" : "document";
    const caption = cleanCaption(options.caption);
    return { kind, filename: safeOutboundFilename(canonical), data, ...(caption ? { caption } : {}) };
  } catch (error) {
    if (error instanceof OutboundFileError) throw error;
    if (error instanceof FileReadLimitError) return fail("tooLarge");
    const code = (error as NodeJS.ErrnoException)?.code;
    return fail(code === "ENOENT" || code === "ENOTDIR" ? "notFound" : "notAllowed");
  } finally {
    if (fd !== undefined) { try { closeSync(fd); } catch { /* Never expose native error paths. */ } }
  }
}
