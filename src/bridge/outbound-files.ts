import { cleanCaption } from "./agent-output.js";
export { extractOutboundFiles, parseOutboundRequest, MAX_OUTBOUND_FILES_PER_TURN, MAX_CAPTION_LENGTH,
  type OutboundFileRequest } from "./agent-output.js";
import { FilePolicyError, FileReadLimitError, readBoundedFile } from "../core/safe-fs.js";
import { basename, extname, resolve } from "node:path";
import type { CapabilityFilesystemPolicy } from "../policy/capability-policy.js";
import { canonicalPath, expandPath, pathRuleKey, privateStorePaths, within } from "../core/paths.js";
import { redact } from "../logger.js";
import { isSensitivePath } from "../policy/sensitive-paths.js";
export { isSensitivePath } from "../policy/sensitive-paths.js";
import { protectedStatePaths, isProtectedStatePath } from "../policy/state-paths.js";

export const MAX_OUTBOUND_FILE_BYTES = 50 * 1024 * 1024;
export const MAX_OUTBOUND_PHOTO_BYTES = 10 * 1024 * 1024;
export const MAX_OUTBOUND_MEDIA_GROUP_ITEMS = 10;
export const MAX_OUTBOUND_MEDIA_GROUP_BYTES = 45 * 1024 * 1024;
export const OUTBOUND_MEDIA_GROUP_BASE_OVERHEAD_BYTES = 1024;
export const OUTBOUND_MEDIA_GROUP_ITEM_OVERHEAD_BYTES = 512;
export function estimateOutboundMediaGroupItemBytes(file: Pick<OutboundFile, "data" | "filename" | "caption">): number {
  return file.data.byteLength
    + Buffer.byteLength(file.filename)
    + (file.caption ? Buffer.byteLength(JSON.stringify(file.caption)) : 0)
    + OUTBOUND_MEDIA_GROUP_ITEM_OVERHEAD_BYTES;
}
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
export function prepareOutboundFile(rawPath: string, options: {
  filesystem?: CapabilityFilesystemPolicy;
  baseCwd: string; allowedRoots: string[]; stateFile: string; home?: string; caption?: string;
}): OutboundFile {
  const fail = (code: OutboundFileErrorCode): never => { throw new OutboundFileError(code, rawPath); };
  if (!rawPath.trim() || controls.test(rawPath) || scheme.test(rawPath.trim())) fail("invalidPath");
  try {
    const path = rawPath === "~" || rawPath.startsWith("~/") ? expandPath(rawPath, options.home) : resolve(options.baseCwd, rawPath);
    const states = protectedStatePaths(options.stateFile);
    const policy = options.filesystem;
    const denied = policy && [...(policy.deniedPaths ?? []), ...privateStorePaths(policy)]
      .flatMap(p => [pathRuleKey(resolve(p)), pathRuleKey(canonicalPath(p))]);
    const { canonical, data } = readBoundedFile(path, MAX_OUTBOUND_FILE_BYTES, {
      allowedRoots: options.allowedRoots, additionalAllowedRoots: options.filesystem?.allowedRoots, isSensitivePath,
      isProtectedStatePath: p => isProtectedStatePath(p, states) || !!denied?.some(rule => within(pathRuleKey(p), rule)),
      // An outbound hardlink may alias a private state file or credential outside the roots.
      singleLink: true,
    });
    if (!data.byteLength) fail("empty");
    const extension = extname(canonical).toLowerCase();
    const kind = [".png", ".jpg", ".jpeg", ".webp"].includes(extension) && data.byteLength <= MAX_OUTBOUND_PHOTO_BYTES ? "photo" :
      [".mp3", ".m4a", ".ogg", ".wav", ".flac", ".aac"].includes(extension) ? "audio" : "document";
    const caption = cleanCaption(options.caption);
    return { kind, filename: safeOutboundFilename(canonical), data, ...(caption ? { caption } : {}) };
  } catch (error) {
    if (error instanceof OutboundFileError) throw error;
    if (error instanceof FilePolicyError) return fail(error.code);
    if (error instanceof FileReadLimitError) return fail("tooLarge");
    const code = (error as NodeJS.ErrnoException)?.code;
    return fail(code === "ENOENT" || code === "ENOTDIR" ? "notFound" : "notAllowed");
  }
}
