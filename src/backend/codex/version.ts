import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { sanitizeChildEnv } from "../../config.js";

export const MIN_CODEX_VERSION = "0.177.3";
export function parseSupportedCodexVersion(output: string): string {
  const match = /^(?:codex-cli\s+)?(\d+)\.(\d+)\.(\d+)$/.exec(output.trim());
  if (!match) throw new Error("codex_version_invalid");
  const parts = match.slice(1).map(Number);
  if (!parts.every(Number.isSafeInteger)) throw new Error("codex_version_invalid");
  for (const [i, minimum] of MIN_CODEX_VERSION.split(".").map(Number).entries()) {
    if (parts[i]! < minimum) throw new Error("codex_version_unsupported");
    if (parts[i]! > minimum) break;
  }
  return parts.join(".");
}
export async function checkCodexVersion(binary: string, probe?: (binary: string) => Promise<string>): Promise<string> {
  try {
    const output = probe ? await probe(binary) : (await promisify(execFile)(binary, ["--version"], {
      timeout: 10000, maxBuffer: 65536, env: sanitizeChildEnv(),
    })).stdout;
    return parseSupportedCodexVersion(output);
  } catch { throw new Error(`codex version check failed; codex >= ${MIN_CODEX_VERSION} required`); }
}
