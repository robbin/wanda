import { localizeRedactions, systemLocale, t, type Locale } from "./i18n.js";
import { isAgentBackendKind } from "./backend/kind.js";
import { backendRequirements, isValidVersionString } from "./version.js";
import { redactSecrets } from "./core/secrets.js";
export { registerSecret, redactSecrets, redactStreamingSecrets } from "./core/secrets.js";

// Closed schema: never accept arbitrary error strings, RPC bodies or stderr.
export const LOG_EVENTS = [
  "deprecated_permission_policy", "deprecated_permission_policy_strict", "deprecated_approval_mode",
  "cwd_bookmark_invalid", "cwd_bookmark_limit",
  "tool_loop_hint_skipped", "unauthorized_blocked", "outbound_file_blocked", "topic_not_found",
  "bot_instructions_skipped", "shared_user_skipped", "shared_user_truncated", "memory_skipped", "memory_truncated", "topic_memory_skipped", "knowledge_index_skipped", "history_write_failed",
  "mcp_mount_conflict", "mcp_mount_unavailable", "skill_seed_failed", "backend_reset",
  "telegram_error", "session_listener_error", "background_task_failed", "startup_failed", "shutdown_failed", "started",
  "stopped", "state_invalid", "state_commit_uncertain", "stall_detected", "stall_recovery",
  "provider_switched", "provider_fallback_key_missing", "session_hibernated", "restart_circuit_open",
  "restart_guard_state_invalid", "pid_reuse_avoided", "review_run_started", "review_run_completed",
  "review_run_failed", "review_window_quarantined", "review_state_invalid", "review_auto_started", "review_auto_skipped_limit",
  "review_auto_skipped_busy", "skill_proposal_state_invalid", "skill_ledger_state_invalid", "skill_usage_state_invalid",
  "cron_config_invalid", "cron_state_invalid", "cron_delivery_failed",
  "instance_already_running", "instance_lock_failed", "instance_lock_recovered",
] as const;
export const LOG_EVENT_SET: ReadonlySet<string> = new Set(LOG_EVENTS);
export type LogEvent = (typeof LOG_EVENTS)[number];
let logStream: "stdout" | "stderr" = "stdout";
export function setLogStream(stream: "stdout" | "stderr"): void { logStream = stream; }

const NETWORK_ERROR_CODES = new Set([
  "ETIMEDOUT", "ESOCKETTIMEDOUT", "ECONNRESET", "ECONNREFUSED", "ECONNABORTED", "EPIPE", "EPROTO",
  "EHOSTUNREACH", "EHOSTDOWN", "ENETUNREACH", "ENETDOWN", "ENETRESET", "EADDRNOTAVAIL", "EAFNOSUPPORT",
  "ENOTFOUND", "EAI_AGAIN", "EAI_NODATA", "EAI_FAIL", "EAI_NONAME", "ENODATA", "ESERVFAIL", "EREFUSED",
  "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "UND_ERR_SOCKET",
  "ERR_TLS_CERT_ALTNAME_INVALID", "ERR_TLS_HANDSHAKE_TIMEOUT", "ERR_SSL_WRONG_VERSION_NUMBER",
  "DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "CERT_HAS_EXPIRED", "CERT_NOT_YET_VALID", "CERT_REVOKED",
]);

function safeErrorCode(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isInteger(value) && value >= 400 && value <= 599) return String(value);
  if (typeof value === "string" && value.length <= 64 && (NETWORK_ERROR_CODES.has(value) || /^[45]\d{2}$/.test(value))) return value;
}

// Only inspect known wrapper fields. Never stringify exceptions: even a URL can contain the bot token.
export function extractSafeErrorCode(error: unknown): string | undefined {
  const visited = new Set<object>();
  function visit(value: unknown, depth: number): string | undefined {
    if (!value || typeof value !== "object" || depth > 6 || visited.size >= 32 || visited.has(value)) return;
    visited.add(value);
    try {
      const e = value as Record<string, unknown>;
      const code = safeErrorCode(e.error_code) ?? safeErrorCode(e.code) ?? safeErrorCode(e.safeCode) ??
        visit(e.error, depth + 1) ?? visit(e.cause, depth + 1);
      if (code) return code;
      const errors = e.errors;
      if (Array.isArray(errors)) {
        for (let i = 0; i < 8 && i < errors.length; i++) {
          const nested = visit(errors[i], depth + 1);
          if (nested) return nested;
        }
      }
    } catch { /* Ignore throwing accessors and revoked proxies, even on fatal paths. */ }
  }
  return visit(error, 0);
}

export function logTelegramError(error: unknown): void {
  log("telegram_error", { code: extractSafeErrorCode(error) });
}

function startupFailureHint(locale: Locale): string {
  let versions = "";
  try {
    const requirements = Object.entries(backendRequirements());
    if (requirements.length && requirements.every(([kind, value]) =>
      isAgentBackendKind(kind) && typeof value === "string" && /^>=\d+\.\d+\.\d+$/.test(value))) {
      const entries = requirements.map(([kind, value]) => kind + " " + value);
      versions = locale !== "en" ? "（" + entries.join("、") + "）" : " (" + entries.join(", ") + ")";
    }
  } catch { /* The manifest itself may be the reason startup failed. */ }
  return t(locale, "startupFailureHint", { versions });
}

export function log(event: LogEvent, fields: { pid?: number; count?: number; attempt?: number; version?: string; code?: string; locale?: Locale } = {}): void {
  const read = (key: keyof typeof fields): unknown => {
    try { return fields[key]; } catch { return undefined; }
  };
  const pid = read("pid"), attempt = read("attempt"), count = read("count");
  const version = event === "started" ? read("version") : undefined, code = safeErrorCode(read("code"));
  let hint: string | undefined;
  if (event === "deprecated_permission_policy_strict" || event === "startup_failed") {
    const readLocale = read("locale");
    const locale = readLocale === "en" || readLocale === "zh" || readLocale === "zh-TW" ? readLocale : systemLocale();
    hint = event === "startup_failed" ? startupFailureHint(locale) : t(locale, "deprecatedPermissionPolicyStrictHint");
  }
  const line = JSON.stringify({ time: new Date().toISOString(), event, hint,
    ...(code ? { code } : {}),
    ...(typeof pid === "number" ? { pid } : {}),
    ...(typeof attempt === "number" ? { attempt } : {}),
    ...(typeof count === "number" ? { count } : {}),
    ...(isValidVersionString(version) ? { version: version.trim() } : {}) });
  if (logStream === "stderr") process.stderr.write(line + "\n");
  else console.log(line);
}

export function redact(text: string, locale: Locale = "en"): string {
  return localizeRedactions(redactSecrets(text)
    .replace(/https?:\/\/[^\s<>"']+/gi, "[URL hidden]")
    .replace(/\b(?:bearer\s+)[\w.\-]+/gi, "[credential hidden]")
    .replace(/["']?(?:[\w-]*(?:token|secret|password|passwd|api[_-]?key|private[_-]?key|authorization|credential)[\w-]*)["']?\s*[:=]\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;}]+)/gi, "[sensitive field hidden]")
    .replace(/--[\w-]*(?:token|secret|password|passwd|api[_-]?key|credential)[\w-]*\s+(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\S+)/gi, "[sensitive argument hidden]")
    .replace(/\b\d{6,}:[A-Za-z0-9_-]{20,}\b/g, "[credential hidden]")
    .replace(/\b(?:AIza[\w-]{20,}|sk-[\w-]{12,}|gh[pousr]_[\w]{12,}|github_pat_[\w]{12,}|xox[baprs]-[\w-]{10,}|AKIA[A-Z0-9]{16}|ASIA[A-Z0-9]{16})\b/g, "[credential hidden]"), locale);
}
