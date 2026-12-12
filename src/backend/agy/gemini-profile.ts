import * as fs from "node:fs";
import { randomBytes } from "node:crypto";
import { basename, dirname, resolve } from "node:path";
import { within, type Config } from "../../config.js";
import type { RuntimeBotRouting } from "../child-environment.js";
import { StdioTransport } from "./transport.js";

export type GeminiProfileConfig = Pick<Config, "stateFile" | "defaultCwd" | "knowledgeRoot">;
type ProfileIo = Pick<typeof fs, "lstatSync" | "realpathSync" | "readdirSync">;
const APP_DATA_DIR = "antigravity-api";
const SETTINGS = '{"modelProvider": "gemini"}\n';
function unsafe(): never { throw new Error("gemini_api_profile_unsafe"); }
function missing(error: unknown): boolean { return (error as NodeJS.ErrnoException).code === "ENOENT"; }
function stat(path: string, io: ProfileIo): fs.Stats | undefined {
  try { return io.lstatSync(path); } catch (error) { if (missing(error)) return undefined; throw error; }
}
function ancestors(path: string): string[] {
  const paths: string[] = [];
  for (let p = resolve(path);; p = dirname(p)) { paths.unshift(p); if (dirname(p) === p) return paths; }
}
function canonical(path: string, io: ProfileIo): string {
  if (stat(path, io)) return String(io.realpathSync(path));
  return resolve(canonical(dirname(path), io), basename(path));
}
function owned(s: fs.Stats): boolean { return !process.getuid || s.uid === process.getuid(); }
export function getGeminiApiProfileDir(config: Pick<Config, "stateFile">): string {
  return resolve(dirname(config.stateFile), "gemini-api-profile");
}
/** Read-only, including missing profiles. Never follows a profile/ancestor symlink. */
export function validateGeminiApiProfile(config: GeminiProfileConfig, io: ProfileIo = fs): string {
  try {
    const profile = getGeminiApiProfileDir(config), parents = ancestors(profile);
    // A custom STATE_FILE must never relocate the API profile into subscription data.
    // Reject lexically before inspecting any of those directories (case-insensitive for macOS).
    if (parents.some(path => [".gemini", "antigravity-cli"].includes(basename(path).toLowerCase()))) unsafe();
    for (const path of parents) {
      const s = stat(path, io);
      if (s && (s.isSymbolicLink() || !s.isDirectory())) unsafe();
    }
    for (const workspace of [config.defaultCwd, config.knowledgeRoot]) {
      if (!workspace) continue;
      for (const root of [resolve(workspace), canonical(resolve(workspace), io)])
        if (within(profile, root) || within(root, profile)) unsafe();
    }
    // agy also writes cache/session files: reject redirected descendants, not just settings.
    let budget = 100000;
    const inspect = (path: string): void => {
      if (--budget < 0) unsafe();
      const s = stat(path, io);
      if (!s) return;
      if (s.isSymbolicLink() || !owned(s)) unsafe();
      if (s.isDirectory()) for (const name of io.readdirSync(path)) inspect(resolve(path, name));
      else if (!s.isFile() || s.nlink !== 1) unsafe();
    };
    inspect(profile);
    const app = stat(resolve(profile, APP_DATA_DIR), io);
    if (app && !app.isDirectory()) unsafe();
    const settings = stat(resolve(profile, APP_DATA_DIR, "settings.json"), io);
    if (settings && !settings.isFile()) unsafe();
    return profile;
  } catch { return unsafe(); } // Native errors must not disclose config values or paths.
}

/** Prepare only at API-client activation, never during configuration loading. */
export function prepareGeminiApiProfile(config: GeminiProfileConfig): string {
  let temporary: string | undefined;
  let fd: number | undefined;
  const seen: Array<{ path: string; dev: number; ino: number }> = [];
  const verify = () => {
    for (const expected of seen) {
      const current = fs.lstatSync(expected.path);
      if (!current.isDirectory() || current.isSymbolicLink() || current.dev !== expected.dev || current.ino !== expected.ino) unsafe();
    }
  };
  try {
    const profile = validateGeminiApiProfile(config), app = resolve(profile, APP_DATA_DIR);
    for (const path of ancestors(app)) {
      verify();
      try { fs.mkdirSync(path, { mode: 0o700 }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
      const s = fs.lstatSync(path);
      if (!s.isDirectory() || s.isSymbolicLink()) unsafe();
      seen.push({ path, dev: s.dev, ino: s.ino });
      if (path === profile || path === app) {
        if (!owned(s)) unsafe();
        const dirFd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
        try {
          const opened = fs.fstatSync(dirFd);
          if (opened.dev !== s.dev || opened.ino !== s.ino) unsafe();
          fs.fchmodSync(dirFd, 0o700);
        } finally { fs.closeSync(dirFd); }
      }
    }
    verify(); validateGeminiApiProfile(config);
    const target = resolve(app, "settings.json");
    temporary = resolve(app, ".settings-" + randomBytes(12).toString("hex") + ".tmp");
    fd = fs.openSync(temporary, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    const verifyTemporary = () => {
      verify();
      const a = fs.fstatSync(fd!), b = fs.lstatSync(temporary!);
      if (!a.isFile() || !b.isFile() || b.isSymbolicLink() || a.nlink !== 1 || b.nlink !== 1 || a.dev !== b.dev || a.ino !== b.ino) unsafe();
    };
    verifyTemporary(); fs.fchmodSync(fd, 0o600); fs.writeFileSync(fd, SETTINGS); fs.fsyncSync(fd);
    verifyTemporary(); validateGeminiApiProfile(config);
    // Replacement cannot truncate an alias's referent, even if the target is raced.
    fs.renameSync(temporary, target); temporary = undefined;
    verify(); validateGeminiApiProfile(config);
    return profile;
  } catch { return unsafe(); }
  finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* No raw paths. */ } }
    if (temporary) { try { verify(); fs.unlinkSync(temporary); } catch { /* Never clean through changed ancestors. */ } }
  }
}

export function createGeminiApiTransport(config: Config, runtimeRouting?: RuntimeBotRouting, env?: NodeJS.ProcessEnv): StdioTransport {
  if (!config.geminiFallbackApiKey?.trim()) throw new Error("gemini_fallback_key_missing");
  const profile = prepareGeminiApiProfile(config);
  return new StdioTransport({
    binary: config.agyBinary, cwd: config.defaultCwd, env, runtimeRouting,
    args: ["acp", "--disable-telemetry", ...(config.processPerSession ? ["--process-per-session"] : []),
      "--gemini-dir", profile, "--app-data-dir", APP_DATA_DIR],
    geminiApiKey: config.geminiFallbackApiKey,
  });
}
