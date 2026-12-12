import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { parseEnv } from "node:util";
import { readSafeUtf8Snapshot, snapshotDirChain, verifyDirChain } from "./bridge/safe-io.js";
import { ProfileError } from "./profiles.js";

export function launchPath(path: string, baseDir: string, home: string): string {
  return path === "~" ? home : path.startsWith("~/") ? resolve(home, path.slice(2)) : resolve(baseDir, path);
}

export function resolveWandaHome(env: NodeJS.ProcessEnv = process.env, home = homedir(), baseDir = process.cwd()): string {
  const raw = env.WANDA_HOME?.trim();
  return raw ? launchPath(raw, baseDir, home) : resolve(home, ".wanda");
}

const MAX_ENV_FILE_BYTES = 128 * 1024;

export function readEnvFileSafe(envFile: string, allowMissing = true): Record<string, string> {
  const fail = (): never => { throw new ProfileError("Unsafe .env file (symlinks, special files, or oversized files are rejected)."); };
  const dirs = snapshotDirChain(dirname(envFile), fail);
  const snap = readSafeUtf8Snapshot(envFile, MAX_ENV_FILE_BYTES, () => verifyDirChain(dirs, fail), fail, {
    allowMissing,
  });
  if (!snap) return {};
  const parsed = parseEnv(snap.text);
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value === "string") out[key] = value;
  }
  return out;
}

/** Only configuration paths are launch-relative. KNOWLEDGE_INBOX belongs to the vault. */
export function normalizeLaunchEnv(env: NodeJS.ProcessEnv, baseDir: string, home: string): NodeJS.ProcessEnv {
  const out = { ...env };
  const absolute = (path: string) => launchPath(path, baseDir, home);
  for (const key of ["DEFAULT_CWD", "STATE_FILE"]) {
    if (env[key] !== undefined) out[key] = absolute(env[key]);
  }
  for (const key of ["KNOWLEDGE_ROOT", "WANDA_HOME"]) {
    if (env[key]?.trim()) out[key] = absolute(env[key].trim());
  }
  if (env.ALLOWED_CWD_ROOTS?.trim())
    out.ALLOWED_CWD_ROOTS = env.ALLOWED_CWD_ROOTS.split(",").map(p => absolute(p.trim())).join(",");
  for (const key of ["CLAUDE_BINARY", "CODEX_BINARY", "PI_BINARY", "AGY_BINARY"]) {
    const binary = env[key]?.trim();
    if (binary?.includes("/")) out[key] = absolute(binary);
  }
  return out;
}

export function mergeEnv(env: NodeJS.ProcessEnv, fileEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const merged = { ...env };
  for (const [key, value] of Object.entries(fileEnv)) {
    if (merged[key] === undefined) merged[key] = value;
  }
  delete merged.WANDA_RUNTIME_ROUTE;
  return merged;
}

export function mergeLaunchEnv(env: NodeJS.ProcessEnv, fileEnv: NodeJS.ProcessEnv, baseDir: string, home: string): NodeJS.ProcessEnv {
  return normalizeLaunchEnv(mergeEnv(env, fileEnv), baseDir, home);
}
