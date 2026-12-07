import { localizeRedactions, type Locale } from "./i18n.js";

// Closed schema: never accept arbitrary error strings, RPC bodies or stderr.
export type LogEvent = "unauthorized_blocked" | "outbound_file_blocked" | "topic_not_found" | "bot_instructions_skipped" | "memory_skipped" | "memory_truncated" | "history_write_failed" | "mcp_mount_conflict" | "mcp_mount_unavailable" | "skill_seed_failed" | "backend_reset" | "telegram_error" |
  "startup_failed" | "started" | "stopped" | "state_invalid" | "stall_detected" | "stall_recovery" |
  "review_run_started" | "review_run_completed" | "review_run_failed" | "review_state_invalid" |
  "review_auto_started" | "review_auto_skipped_limit" | "review_auto_skipped_busy" |
  "skill_proposal_state_invalid" | "skill_ledger_state_invalid" | "skill_usage_state_invalid" |
  "cron_kv_state_invalid" | "cron_output_state_invalid" | "cron_broadcast_state_invalid" |
  "cron_preflight_silent" | "cron_preflight_failed" | "cron_incident_suppressed" | "cron_incident_acked" | "cron_quota_backoff" | "cron_skipped_backoff" |
  "cron_delivery_state_invalid" | "cron_delivery_failed" | "cron_delivery_uncertain" | "cron_delivery_resent" | "cron_delivery_discarded" | "cron_config_invalid" | "cron_state_invalid" | "cron_run_started" | "cron_run_completed" | "cron_run_silent" |
  "cron_run_failed" | "cron_run_timeout" | "cron_run_cancelled" | "cron_skipped_busy" | "cron_skipped_unapproved";
let logStream: "stdout" | "stderr" = "stdout";
export function setLogStream(stream: "stdout" | "stderr"): void { logStream = stream; }

export function log(event: LogEvent, fields: { pid?: number; count?: number; attempt?: number } = {}): void {
  const line = JSON.stringify({ time: new Date().toISOString(), event,
    ...(event === "startup_failed" ? { hint: "请检查 .env、Node.js >=24 与 agy >=1.5.15；认证失败请在宿主机终端运行 agy 或 agy acp --login。" } : {}),
    ...(typeof fields.pid === "number" ? { pid: fields.pid } : {}),
    ...(typeof fields.attempt === "number" ? { attempt: fields.attempt } : {}),
    ...(typeof fields.count === "number" ? { count: fields.count } : {}) });
  if (logStream === "stderr") process.stderr.write(line + "\n");
  else console.log(line);
}

export function redact(text: string, locale: Locale = "en"): string {
  return localizeRedactions(text
    .replace(/https?:\/\/[^\s<>"']+/gi, "[URL hidden]")
    .replace(/\b(?:bearer\s+)[\w.\-]+/gi, "[credential hidden]")
    .replace(/["']?(?:[\w-]*(?:token|secret|password|api[_-]?key|authorization|credential)[\w-]*)["']?\s*[:=]\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;}]+)/gi, "[sensitive field hidden]")
    .replace(/--[\w-]*(?:token|secret|password|api[_-]?key|credential)[\w-]*\s+(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\S+)/gi, "[sensitive argument hidden]")
    .replace(/\b\d{6,}:[A-Za-z0-9_-]{20,}\b/g, "[credential hidden]")
    .replace(/\b(?:AIza[\w-]{20,}|sk-[\w-]{12,})\b/g, "[credential hidden]"), locale);
}
