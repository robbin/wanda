import { localizeRedactions, type Locale } from "./i18n.js";
import { isValidVersionString } from "./version.js";

// Closed schema: never accept arbitrary error strings, RPC bodies or stderr.
export const LOG_EVENTS = [
  "cwd_bookmark_invalid", "cwd_bookmark_limit",
  "tool_loop_hint_skipped", "unauthorized_blocked", "outbound_file_blocked", "topic_not_found",
  "bot_instructions_skipped", "shared_user_skipped", "shared_user_truncated", "memory_skipped", "memory_truncated", "topic_memory_skipped", "history_write_failed",
  "mcp_mount_conflict", "mcp_mount_unavailable", "skill_seed_failed", "backend_reset",
  "telegram_error", "startup_failed", "shutdown_failed", "started",
  "stopped", "state_invalid", "stall_detected", "stall_recovery",
  "provider_switched", "provider_fallback_key_missing", "session_hibernated", "restart_circuit_open",
  "restart_guard_state_invalid", "pid_reuse_avoided", "review_run_started", "review_run_completed",
  "review_run_failed", "review_state_invalid", "review_auto_started", "review_auto_skipped_limit",
  "review_auto_skipped_busy", "skill_proposal_state_invalid", "skill_ledger_state_invalid", "skill_usage_state_invalid",
  "cron_kv_state_invalid", "cron_kv_commit_failed", "cron_output_state_invalid", "cron_broadcast_state_invalid", "cron_preflight_silent",
  "cron_preflight_failed", "cron_incident_suppressed", "cron_incident_acked", "cron_quota_backoff",
  "cron_skipped_backoff", "cron_delivery_state_invalid", "cron_delivery_failed", "cron_delivery_uncertain",
  "cron_delivery_resent", "cron_delivery_discarded", "cron_config_invalid", "cron_state_invalid",
  "cron_run_started", "cron_run_completed", "cron_run_silent", "cron_run_failed",
  "cron_run_timeout", "cron_run_cancelled", "cron_skipped_busy", "cron_skipped_unapproved",
  "instance_already_running", "instance_lock_failed", "instance_lock_recovered",
] as const;
export const LOG_EVENT_SET: ReadonlySet<string> = new Set(LOG_EVENTS);
export type LogEvent = (typeof LOG_EVENTS)[number];
let logStream: "stdout" | "stderr" = "stdout";
export function setLogStream(stream: "stdout" | "stderr"): void { logStream = stream; }

export function log(event: LogEvent, fields: { pid?: number; count?: number; attempt?: number; version?: string } = {}): void {
  const line = JSON.stringify({ time: new Date().toISOString(), event,
    ...(event === "startup_failed" ? { hint: "请检查 .env、Node.js >=24 与所选后端（agy >=1.5.15、claude >=2.1.346、codex >=0.177.3 或 pi >=1.8.0）；认证失败请在宿主机终端完成对应 CLI 登录。" } : {}),
    ...(typeof fields.pid === "number" ? { pid: fields.pid } : {}),
    ...(typeof fields.attempt === "number" ? { attempt: fields.attempt } : {}),
    ...(typeof fields.count === "number" ? { count: fields.count } : {}),
    ...(event === "started" && isValidVersionString(fields.version) ? { version: fields.version.trim() } : {}) });
  if (logStream === "stderr") process.stderr.write(line + "\n");
  else console.log(line);
}

// Exact matching also protects nonstandard keys. Longest first avoids leaking suffixes.
const registeredSecrets = new Set<string>();
export function registerSecret(secret?: string): void {
  if (!secret) return;
  registeredSecrets.add(secret);
  registeredSecrets.add(JSON.stringify(secret).slice(1, -1));
}
function secretPattern(): RegExp {
  const exact = [...registeredSecrets].sort((a, b) => b.length - a.length)
    .map(secret => secret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  // Match the credential itself, not its enclosing URL: normal links remain useful.
  return new RegExp([...exact, String.raw`\bAIza[A-Za-z0-9_-]{20,}\b`].join("|"), "g");
}
/** Preserve ordinary URLs/content; suitable for history and handoff text. */
export function redactSecrets(text: string): string {
  return text.replace(secretPattern(), "[credential hidden]");
}
/** Withhold an ambiguous trailing prefix until the next chunk resolves it.
 * Even a one-character prefix is hidden temporarily; completed ordinary text uses redactSecrets.
 */
export function redactStreamingSecrets(text: string): string {
  let withheld = 0;
  for (const secret of registeredSecrets) {
    for (let length = Math.min(secret.length - 1, text.length); length > withheld; length--) {
      if (text.endsWith(secret.slice(0, length))) { withheld = length; break; }
    }
  }
  if (!withheld) return redactSecrets(text);
  let start = text.length - withheld;
  // Merge the withheld suffix with overlapping full matches. Otherwise periodic keys
  // or a short key that prefixes a longer one could expose the unmatched half.
  for (const match of text.matchAll(secretPattern()))
    if (match.index < start && match.index + match[0].length > start) start = match.index;
  return redactSecrets(text.slice(0, start)) + "[credential hidden]";
}

export function redact(text: string, locale: Locale = "en"): string {
  return localizeRedactions(redactSecrets(text)
    .replace(/https?:\/\/[^\s<>"']+/gi, "[URL hidden]")
    .replace(/\b(?:bearer\s+)[\w.\-]+/gi, "[credential hidden]")
    .replace(/["']?(?:[\w-]*(?:token|secret|password|api[_-]?key|authorization|credential)[\w-]*)["']?\s*[:=]\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;}]+)/gi, "[sensitive field hidden]")
    .replace(/--[\w-]*(?:token|secret|password|api[_-]?key|credential)[\w-]*\s+(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\S+)/gi, "[sensitive argument hidden]")
    .replace(/\b\d{6,}:[A-Za-z0-9_-]{20,}\b/g, "[credential hidden]")
    .replace(/\b(?:AIza[\w-]{20,}|sk-[\w-]{12,})\b/g, "[credential hidden]"), locale);
}
