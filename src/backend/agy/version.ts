import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { sanitizeChildEnv } from "../../config.js";

export function parseSupportedVersion(output: string): string {
  const match = /\b(\d+)\.(\d+)\.(\d+)(-[\w.-]+)?\b/.exec(output);
  if (!match) throw new Error("无法识别 agy 版本");
  const [major, minor, patch] = [Number(match[1]), Number(match[2]), Number(match[3])];
  if (major! < 1 || (major === 1 && (minor! < 5 || (minor === 5 && patch! < 15))) ||
    (major === 1 && minor === 5 && patch === 15 && match[4])) throw new Error("需要 agy >= 1.5.15");
  return match[1] + "." + match[2] + "." + match[3] + (match[4] ?? "");
}
export async function checkAgyVersion(binary: string, probe?: (binary: string) => Promise<string>): Promise<string> {
  try {
    if (probe) return parseSupportedVersion(await probe(binary));
    const env = sanitizeChildEnv();
    const { stdout } = await promisify(execFile)(binary, ["--version"], { timeout: 10000, maxBuffer: 65536, env });
    return parseSupportedVersion(stdout);
  } catch { throw new Error("agy 版本检查失败，需要本机 agy >= 1.5.15"); }
}
