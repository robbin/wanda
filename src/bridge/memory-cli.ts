import type { MemoryFailure, MemoryReadResult, MemoryWriteResult } from "./memory-store.js";

export const MEMORY_USAGE = `Usage: wanda memory read [--json] [--env-file <path>]
       wanda memory write '<JSON>' [--json] [--env-file <path>]
Write JSON: {"expectedVersion":"missing","op":"add","text":"A durable fact.\\n"}
patch: oldText + text; remove: oldText; batch: operations array (add/patch/remove).
Read first; use the returned full SHA-256 version (or "missing"). add is a literal append.
Only exact unique oldText is accepted. No path arguments. Writes are cooperative, not an OS editor lock.`;
export function parseMemoryArgs(args: string[]): { action: "read" | "write"; input?: unknown; json: boolean; envFile?: string } {
  const action = args[0];
  if (action !== "read" && action !== "write") throw new Error("usage");
  let json = false, envFile: string | undefined, payload: string | undefined;
  for (let i = 1; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--json" && !json) json = true;
    else if (arg === "--env-file" && envFile === undefined) {
      envFile = args[++i]; if (!envFile || envFile.startsWith("--")) throw new Error("usage");
    } else if (action === "write" && payload === undefined && !arg.startsWith("--")) payload = arg;
    else throw new Error("usage");
  }
  if (action === "write" && payload === undefined) throw new Error("usage");
  return { action, json, envFile, ...(payload !== undefined ? { input: JSON.parse(payload) as unknown } : {}) };
}
export function formatMemoryResult(result: MemoryReadResult | MemoryWriteResult | MemoryFailure): string {
  if (result.kind === "error") return JSON.stringify(result); // Closed errors/candidates, never native error text.
  return `MEMORY.md: ${result.bytes}/${result.limit} bytes (${result.percent}%)\nversion: ${result.version}` +
    ("text" in result ? `\nexists: ${result.exists}; truncated: ${result.truncated}` +
      (result.warnings?.length ? `\nwarnings: ${result.warnings.join(", ")}` : "") + `\n\n${result.text}` : "\nSaved.");
}
