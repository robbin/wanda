import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { claudeEnvironment } from "./environment.js";

export const MIN_CLAUDE_VERSION = "2.1.346";
export function parseSupportedClaudeVersion(output: string): string {
  const match = /^(\d+)\.(\d+)\.(\d+)(?: \(Claude Code\))?$/.exec(output.trim());
  if (!match) throw new Error("claude_version_invalid");
  const parts = match.slice(1).map(Number);
  if (!parts.every(Number.isSafeInteger)) throw new Error("claude_version_invalid");
  for (const [i, minimum] of MIN_CLAUDE_VERSION.split(".").map(Number).entries()) {
    if (parts[i]! < minimum) throw new Error("claude_version_unsupported");
    if (parts[i]! > minimum) break;
  }
  return parts.join(".");
}
export async function checkClaudeVersion(binary: string, probe?: (binary: string) => Promise<string>): Promise<string> {
  try {
    const output = probe ? await probe(binary) : (await promisify(execFile)(binary, ["--version"], {
      timeout: 10000, maxBuffer: 65536, env: claudeEnvironment(process.env),
    })).stdout;
    return parseSupportedClaudeVersion(output);
  } catch { throw new Error(`claude version check failed; claude >= ${MIN_CLAUDE_VERSION} required`); }
}
