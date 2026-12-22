import { stripVTControlCharacters } from "node:util";
import { BinaryFileError, FilePolicyError, FileReadLimitError } from "./safe-fs.js";
import { redactSecrets } from "./secrets.js";

/** Local diagnostics keep paths, stacks and unknown events, never known secrets or credential fields. */
export function redactDiagnostics(raw: string): string {
  return redactSecrets(stripVTControlCharacters(raw))
    .replace(/-----BEGIN [^-\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\n]*PRIVATE KEY-----|$)/g, "[redacted]")
    .replace(/(\b\w+:\/\/)[^\s/@]+@/g, "$1[redacted]@")
    .replace(/\b(?:Bearer|Basic)[ \t]+[^\s"',;]+/gi, "[redacted]")
    .replace(/(?:(?<!\d)\d{6,}:[\w-]{8,}|\b(?:sk-|gh[pousr]_|github_pat_)[\w-]{12,}|\bxox[baprs]-[\w-]{10,})/g, "[redacted]")
    .replace(/(\b[\w-]*(?:token|secret|password|passwd|api[_-]?key|authorization|credential|private[_-]?key)[\w-]*["']?[ \t]*[:=][ \t]*|--[\w-]*(?:token|secret|password|passwd|api[_-]?key|credential)[\w-]*[ \t]+)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;}]+)/gi,
      (_, key: string, value: string) => key + (value.startsWith('"') ? '"[redacted]"' : "[redacted]"));
}

const fileCodes = ["EACCES", "EPERM", "ENOENT", "ENOTDIR", "EISDIR", "ELOOP", "EROFS", "ENOSPC", "EDQUOT", "EIO",
  "EMFILE", "ENFILE", "EBUSY", "ERR_ENCODING_INVALID_ENCODED_DATA"] as const;

// Only for local file operations. Even SyntaxError.message can contain private JSON.
export function localFileReason(error: unknown) {
  if (error instanceof SyntaxError) return "invalid JSON";
  if (error instanceof BinaryFileError) return "binary content";
  if (error instanceof FileReadLimitError) return "file too large";
  if (error instanceof FilePolicyError) return "unsafe file";
  const code = error instanceof Error ? Object.getOwnPropertyDescriptor(error, "code")?.value : undefined;
  return fileCodes.find(known => known === code) ?? "file operation failed";
}

const reasons = [...fileCodes, "invalid JSON", "binary content", "file too large", "unsafe file", "file operation failed",
  "invalid schema", "invalid JSON or UTF-8", "invalid destination", "invalid working directory", "state file collision", "invalid setting"] as const;

// This channel is local stderr only. Never pass a path, rejected value, message or stack.
export function reportLocalDiagnostic(source: "configuration" | "session state" | "restart guard" | "schedules.json" | "cron-state.json",
  reason: typeof reasons[number], setting?: string) {
  try {
    if (!reasons.includes(reason)) return;
    const field = source === "configuration" && setting && /^[A-Z][A-Z0-9_]*$/.test(setting) ? " (" + setting + ")" : "";
    process.stderr.write(redactDiagnostics("[wanda] " + source + ": " + reason + field) + "\n");
  } catch { /* Diagnostics cannot replace a failure or interrupt recovery. */ }
}
