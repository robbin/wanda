import type { BackupEntry } from "./backups.js";
import type { MemoryFailure, MemoryReadResult, MemoryRestoreResult, MemoryWriteResult } from "./store.js";
import type { TopicMemorySummary } from "./topics.js";

export const MEMORY_USAGE = `Usage: wanda memory read [--topic <slug>] [--json] [--env-file <path>]
       wanda memory write '<JSON>' [--topic <slug>] [--json] [--env-file <path>]
       wanda memory topics [--json] [--env-file <path>]
       wanda memory backups [--topic <slug>] [--json] [--env-file <path>]
       wanda memory restore <backup-id> [--yes] [--json] [--env-file <path>]
Write JSON: {"expectedVersion":"missing","op":"add","text":"A durable fact.\\n"}
patch: oldText + text; remove: oldText; batch: operations array (add/patch/remove).
Optional topic targets workspace/memory/<slug>.md (lowercase slug; respects locked: true).
Read first; use the returned full SHA-256 version (or "missing"). add is a literal append.
Only exact unique oldText is accepted. No path arguments. Writes are cooperative, not an OS editor lock.`;

export type ParsedMemoryArgs =
  | { action: "read"; topic?: string; json: boolean; envFile?: string }
  | { action: "write"; topic?: string; input: unknown; json: boolean; envFile?: string }
  | { action: "topics"; json: boolean; envFile?: string }
  | { action: "backups"; topic?: string; json: boolean; envFile?: string }
  | { action: "restore"; backupId: string; yes: boolean; json: boolean; envFile?: string };

export function parseMemoryArgs(args: string[]): ParsedMemoryArgs {
  const action = args[0];
  if (action !== "read" && action !== "write" && action !== "topics" && action !== "backups" && action !== "restore") {
    throw new Error("usage");
  }
  let json = false, yes = false, envFile: string | undefined, topic: string | undefined, positional: string | undefined;
  for (let i = 1; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--json" && !json) json = true;
    else if (arg === "--yes" && action === "restore" && !yes) yes = true;
    else if (arg === "--env-file" && envFile === undefined) {
      envFile = args[++i]; if (!envFile || envFile.startsWith("--")) throw new Error("usage");
    } else if (arg === "--topic" && (action === "read" || action === "write" || action === "backups") && topic === undefined) {
      topic = args[++i]; if (!topic || topic.startsWith("--")) throw new Error("usage");
    } else if ((action === "write" || action === "restore") && positional === undefined && !arg.startsWith("--")) {
      positional = arg;
    } else throw new Error("usage");
  }
  if (action === "read") return { action, ...(topic !== undefined ? { topic } : {}), json, envFile };
  if (action === "topics") return { action, json, envFile };
  if (action === "backups") return { action, ...(topic !== undefined ? { topic } : {}), json, envFile };
  if (action === "restore") {
    if (positional === undefined) throw new Error("usage");
    return { action, backupId: positional, yes, json, envFile };
  }
  if (positional === undefined) throw new Error("usage");
  let input = JSON.parse(positional) as unknown;
  if (topic !== undefined) {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("usage");
    const rec = input as Record<string, unknown>;
    if (rec.topic !== undefined && rec.topic !== topic) throw new Error("usage");
    input = { ...rec, topic };
  }
  return { action, ...(topic !== undefined ? { topic } : {}), input, json, envFile };
}

export type MemoryCliResult =
  | MemoryReadResult
  | MemoryWriteResult
  | MemoryRestoreResult
  | { kind: "ok"; topics: TopicMemorySummary[]; skipped: boolean; truncated?: boolean }
  | { kind: "ok"; backups: BackupEntry[] }
  | MemoryFailure;

export function formatMemoryResult(result: MemoryCliResult): string {
  if (result.kind === "error") return JSON.stringify(result); // Closed errors/candidates, never native error text.
  if ("topics" in result) {
    if (!result.topics.length) return result.skipped ? "No valid topic memories (some unsafe entries skipped)." : "No topic memories in memory/.";
    return result.topics.map(t => {
      const tags = [
        ...(t.cwds.length ? [`cwd:${t.cwds.join(",")}`] : []),
        ...(t.threads.length ? [`threads:${t.threads.join(",")}`] : []),
        ...(t.locked ? ["locked"] : []),
        ...(t.until ? [t.expired ? `expired:${t.until}` : `until:${t.until}`] : []),
      ];
      return `${t.topic} (${t.bytes}B)${tags.length ? ` [${tags.join("; ")}]` : ""} — ${t.summary}`;
    }).join("\n") +
      (result.truncated ? "\n[note] Topic scan reached the 256-file limit; additional entries were omitted." : "") +
      (result.skipped ? "\n[note] Some unsafe or malformed entries were skipped." : "");
  }
  if ("backups" in result) {
    if (!result.backups.length) return "No pre-write memory backups found.";
    return result.backups.map(b => `${b.id}  target=${b.target}  bytes=${b.bytes}  at=${b.createdAt}`).join("\n");
  }
  if ("dryRun" in result) {
    if (result.dryRun) {
      const targetLine = result.targetPath ? `${result.target} (${result.targetPath})` : result.target;
      const status = result.canRestore === false ? `\nstatus: blocked (${result.blockedReason ?? "unavailable"})` : "\nstatus: ready (pass --yes to restore)";
      return `Restore preview (not applied):\nbackup: ${result.backup!.id} (${result.backup!.bytes}B, sha256:${result.backupVersion!.slice(0, 12)})\ntarget: ${targetLine} (exists=${result.currentExists}, bytes=${result.currentBytes}, locked=${result.locked})${status}`;
    }
    return `Restored ${result.target} from ${result.restoredFrom} (${result.bytes}/${result.limit} bytes, ${result.percent}%)\nversion: ${result.version}` +
      (result.backupId ? `\npre-restore backup: ${result.backupId}` : "");
  }
  const label = result.topic ? `memory/${result.topic}.md` : "MEMORY.md";
  return `${label}: ${result.bytes}/${result.limit} bytes (${result.percent}%)\nversion: ${result.version}` +
    ("text" in result
      ? `\nexists: ${result.exists}; truncated: ${result.truncated}` +
        (result.locked ? "; locked: true" : "") +
        (result.until ? `; until: ${result.until}${result.expired ? " (expired)" : ""}` : "") +
        (result.warnings?.length ? `\nwarnings: ${result.warnings.join(", ")}` : "") + `\n\n${result.text}`
      : "\nSaved." + (result.backupId ? `\nbackup: ${result.backupId}` : ""));
}
