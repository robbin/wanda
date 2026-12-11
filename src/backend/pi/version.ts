import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { sanitizeChildEnv } from "../../config.js";

export function parseSupportedPiVersion(output: string): string {
  const match = /\b(\d+)\.(\d+)\.(\d+)(-[\w.-]+)?\b/.exec(output);
  if (!match) throw new Error("pi_version_invalid");
  const [major, minor, patch] = [Number(match[1]), Number(match[2]), Number(match[3])];
  if (major! < 1 || (major === 1 && minor! < 8) || (major === 1 && minor === 8 && patch === 0 && match[4]))
    throw new Error("pi_version_unsupported");
  return match[1] + "." + match[2] + "." + match[3] + (match[4] ?? "");
}
export async function checkPiVersion(binary: string, probe?: (binary: string) => Promise<string>): Promise<string> {
  try {
    const output = probe ? await probe(binary) : (await promisify(execFile)(binary, ["--version"], {
      timeout: 10000, maxBuffer: 65536, env: sanitizeChildEnv(),
    })).stdout;
    return parseSupportedPiVersion(output);
  } catch { throw new Error("pi version check failed; pi >= 1.8.0 required"); }
}
