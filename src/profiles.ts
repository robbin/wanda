import * as fs from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, relative, resolve } from "node:path";
import { parseEnv } from "node:util";

const reserved = new Set(["default", "all", "app", "bin", "state", "workspace", "profiles", "shared"]);
export class ProfileError extends Error {}
export function validateProfileName(name: string): string {
  if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(name) || reserved.has(name))
    throw new ProfileError("Invalid or reserved profile name; use 1–32 lowercase letters, digits, underscores or hyphens, starting with a letter or digit.");
  return name;
}
export interface ProfileLayout {
  name: string; profileDir: string; envFile: string; workspace: string; stateFile: string;
  label: string; unit: string; logFile: string; description: string; serviceFile: string;
}
export function resolveProfileLayout(wandaHome: string, name: string, platform = process.platform as string, home = homedir()): ProfileLayout {
  if (name !== "default") validateProfileName(name);
  const profileDir = name === "default" ? resolve(wandaHome) : resolve(wandaHome, "profiles", name);
  const macLabel = "com.wanda.service" + (name === "default" ? "" : "." + name);
  const linuxLabel = "wanda" + (name === "default" ? "" : "-" + name);
  const unit = linuxLabel + ".service", label = platform === "darwin" ? macLabel : linuxLabel;
  return { name, profileDir, envFile: resolve(profileDir, ".env"), workspace: resolve(profileDir, "workspace"),
    stateFile: resolve(profileDir, "state/state.json"), label, unit,
    logFile: resolve(home, "Library/Logs", macLabel + ".log"), description: name === "default" ? "Wanda" : `Wanda (${name})`,
    serviceFile: platform === "darwin" ? resolve(home, "Library/LaunchAgents", macLabel + ".plist") : resolve(home, ".config/systemd/user", unit) };
}
export type ProfileFS = Pick<typeof fs, "lstatSync" | "readdirSync" | "realpathSync" | "openSync" | "fstatSync" | "readFileSync" | "closeSync">;
export interface ProfileDependencies {
  fs?: ProfileFS; platform?: string; home?: string; repoRoot?: string; secrets?: Set<string>;
}
function stat(path: string, io: ProfileFS): fs.Stats | undefined {
  try { return io.lstatSync(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
}
/** Inspect every ancestor, not just the final component. Returned guard detects replacements across prompts/awaits. */
export function guardProfileDirectory(directory: string, io: ProfileFS = fs, create = false): () => void {
  const paths: string[] = [];
  for (let p = resolve(directory);; p = dirname(p)) { paths.unshift(p); if (p === dirname(p)) break; }
  const checked: Array<{ path: string; dev: number; ino: number }> = [];
  const verify = () => {
    for (const item of checked) {
      const now = io.lstatSync(item.path);
      if (now.isSymbolicLink() || !now.isDirectory() || now.dev !== item.dev || now.ino !== item.ino)
        throw new ProfileError("Unsafe or changed profile directory (symlinks are not allowed).");
    }
  };
  for (const path of paths) {
    verify();
    if (create && !stat(path, io)) fs.mkdirSync(path, { mode: 0o700 });
    const s = io.lstatSync(path);
    if (s.isSymbolicLink() || !s.isDirectory()) throw new ProfileError("Unsafe profile directory (symlinks are not allowed).");
    checked.push({ path, dev: s.dev, ino: s.ino });
  }
  verify();
  return verify;
}
export function requireProfile(layout: ProfileLayout, io: ProfileFS = fs): () => void {
  // Validate the parent even when the leaf does not exist (including dangling symlinks).
  if (!stat(layout.profileDir, io)) {
    if (layout.name !== "default") throw new ProfileError(`Profile does not exist; run wanda profile create ${layout.name} first.`);
  }
  return guardProfileDirectory(layout.profileDir, io);
}
export function readProfileEnv(layout: Pick<ProfileLayout, "profileDir" | "envFile">, deps: ProfileDependencies = {}): NodeJS.ProcessEnv {
  const io = deps.fs ?? fs, verify = guardProfileDirectory(layout.profileDir, io);
  const s = io.lstatSync(layout.envFile);
  if (!s.isFile() || s.isSymbolicLink() || s.nlink !== 1) throw new ProfileError("Unsafe profile .env (must be a regular, unlinked file).");
  const fd = io.openSync(layout.envFile, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    verify();
    const opened = io.fstatSync(fd);
    if (!opened.isFile() || opened.nlink !== 1 || opened.ino !== s.ino || opened.dev !== s.dev)
      throw new ProfileError("Profile .env changed while opening.");
    const env = parseEnv(io.readFileSync(fd, "utf8"));
    if (deps.secrets) rememberSensitive(env, deps.secrets);
    verify();
    return env;
  } finally { io.closeSync(fd); }
}
export function profileServiceInstalled(layout: ProfileLayout, io: ProfileFS = fs): boolean {
  // Count symlink/non-regular service entries as installed too: removal must not bypass uninstall gating.
  return !!stat(layout.serviceFile, io);
}
export interface ProfileDiscovery { profiles: ProfileLayout[]; warnings: string[] }
export function discoverProfiles(wandaHome: string, deps: ProfileDependencies = {}): ProfileDiscovery {
  const io = deps.fs ?? fs, home = deps.home ?? homedir(), platform = deps.platform ?? process.platform;
  const profiles: ProfileLayout[] = [], warnings: string[] = [];
  const warn = (reason: string) => warnings.push(`[WARN] Ignored profiles directory entry: ${reason} (name omitted).`);
  const root = resolveProfileLayout(wandaHome, "default", platform, home);
  try {
    if (stat(wandaHome, io)) {
      guardProfileDirectory(wandaHome, io);
      if (stat(root.envFile, io) || stat(root.workspace, io) || profileServiceInstalled(root, io)) profiles.push(root);
    } else if (profileServiceInstalled(root, io)) profiles.push(root);
  } catch { warn("unsafe Wanda home"); return { profiles, warnings }; }
  const parent = resolve(wandaHome, "profiles");
  try {
    if (!stat(parent, io)) return { profiles, warnings };
    const verify = guardProfileDirectory(parent, io);
    for (const name of io.readdirSync(parent).sort()) {
      verify();
      const s = stat(resolve(parent, name), io);
      if (s?.isSymbolicLink()) { warn("symlink"); continue; }
      if (!s?.isDirectory()) { warn("not a directory"); continue; }
      try { validateProfileName(name); } catch { warn("invalid or reserved name"); continue; }
      profiles.push(resolveProfileLayout(wandaHome, name, platform, home));
    }
  } catch { warn("unsafe or unreadable profiles root"); }
  return { profiles, warnings };
}
const sensitiveKey = /token|secret|password|passwd|api[_-]?key|authorization|credential|private[_-]?key|telegram_allowed_user_ids/i;
export function rememberSensitive(env: NodeJS.ProcessEnv, secrets: Set<string>): void {
  for (const [key, value] of Object.entries(env)) if (value && sensitiveKey.test(key)) {
    secrets.add(value);
    if (value.trim()) secrets.add(value.trim());
    if (key === "TELEGRAM_ALLOWED_USER_IDS") for (const id of value.split(",")) if (id.trim()) secrets.add(id.trim());
  }
}
export function redactProfileOutput(text: string, secrets: Set<string>): string {
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) {
    for (const form of new Set([secret, JSON.stringify(secret).slice(1, -1), secret.replace(/[&<>"']/g,
      c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[c]!)]))
      text = text.split(form).join("[redacted]");
  }
  return text;
}
function canonicalPath(path: string, io: ProfileFS): string {
  const absolute = resolve(path);
  try { return String(io.realpathSync(absolute)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    // A dangling link cannot safely be treated as a future ordinary directory.
    if (stat(absolute, io)?.isSymbolicLink()) throw new ProfileError("Unresolvable configuration path.");
    const parent = dirname(absolute);
    return parent === absolute ? absolute : resolve(canonicalPath(parent, io), basename(absolute));
  }
}
function within(path: string, root: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel));
}
export function checkCrossProfileConflicts(profiles: ProfileLayout[], deps: ProfileDependencies = {}): { exitCode: number; output: string } {
  const io = deps.fs ?? fs, secrets = deps.secrets ?? new Set<string>(), home = deps.home ?? homedir();
  const rows: Array<{ profile: ProfileLayout; digest?: string; state?: string; workspace?: string }> = [];
  const output: string[] = [];
  for (const profile of profiles) {
    const row: typeof rows[number] = { profile };
    rows.push(row);
    try {
      const env = readProfileEnv(profile, { ...deps, secrets });
      const token = env.TELEGRAM_BOT_TOKEN?.trim();
      if (token) row.digest = createHash("sha256").update(token).digest("hex");
      const path = (value: string) => canonicalPath(value === "~" ? home : value.startsWith("~/") ? resolve(home, value.slice(2)) : resolve(deps.repoRoot ?? process.cwd(), value), io);
      // Match loadConfig defaults, including legacy default paths when a hand-written .env omits fields.
      row.state = canonicalPath(dirname(path(env.STATE_FILE ?? "~/.wanda/state/state.json")), io);
      row.workspace = path(env.DEFAULT_CWD ?? "~/.wanda/workspace");
    } catch { output.push(`[FAIL] Cannot safely inspect configuration for profile: ${profile.name}`); }
  }
  for (let i = 0; i < rows.length; i++) for (const b of rows.slice(i + 1)) {
    const a = rows[i]!, names = `${a.profile.name}, ${b.profile.name}`;
    if (a.digest && a.digest === b.digest) output.push(`[FAIL] Duplicate TELEGRAM_BOT_TOKEN: ${names}`);
    for (const [key, title] of [["state", "STATE_FILE directories"], ["workspace", "DEFAULT_CWD"]] as const)
      if (a[key] && b[key] && (within(a[key]!, b[key]!) || within(b[key]!, a[key]!))) output.push(`[FAIL] Overlapping ${title}: ${names}`);
    if (a.profile.label === b.profile.label) output.push(`[FAIL] Duplicate service label: ${names}`);
  }
  const exitCode = output.length ? 1 : 0;
  if (!exitCode) output.push("[OK] No cross-profile conflicts (shared KNOWLEDGE_ROOT is allowed)");
  return { exitCode, output: redactProfileOutput(output.join("\n"), secrets) };
}
