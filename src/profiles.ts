import * as fs from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, relative, resolve } from "node:path";
import { parseEnv } from "node:util";

export const BOTS_DIR_NAME = "bots";
export const LEGACY_PROFILES_DIR_NAME = "profiles";
export const SHARED_DIR_NAME = "shared";
const reserved = new Set(["default", "all", "app", "bin", "state", "workspace", "profiles", "bots", "shared"]);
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
  const profileDir = name === "default" ? resolve(wandaHome) : resolve(wandaHome, BOTS_DIR_NAME, name);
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
    if (create && !stat(path, io)) {
      try { fs.mkdirSync(path, { mode: 0o700 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    }
    const s = io.lstatSync(path);
    if (s.isSymbolicLink() || !s.isDirectory()) throw new ProfileError("Unsafe profile directory (symlinks are not allowed).");
    checked.push({ path, dev: s.dev, ino: s.ino });
  }
  verify();
  return verify;
}
export function resolveSharedDir(wandaHome: string): string {
  return resolve(wandaHome, SHARED_DIR_NAME);
}
export function isNamedBotStateLayout(stateFile: string): { wandaHome: string; parentKind: "bots" | "profiles" } | undefined {
  const stateDir = resolve(dirname(stateFile));
  if (basename(stateDir) !== "state") return undefined;
  const profileDir = dirname(stateDir);
  const parent = dirname(profileDir);
  const kind = basename(parent);
  if (kind === BOTS_DIR_NAME || kind === LEGACY_PROFILES_DIR_NAME) {
    return { wandaHome: dirname(parent), parentKind: kind };
  }
  return undefined;
}
function hasWandaHomeMarker(dir: string, defaultCwd?: string): boolean {
  if (basename(dir) === ".wanda") return true;
  if (defaultCwd && resolve(defaultCwd) === resolve(dir, "workspace")) return true;
  return false;
}
/** Infer Wanda home strictly from explicit WANDA_HOME or verified Wanda layouts; never guess from arbitrary project state/ dirs. */
export function inferWandaHome(stateFile: string, explicitWandaHome?: string, defaultCwd?: string): string | undefined {
  const explicit = explicitWandaHome?.trim();
  if (explicit) return resolve(explicit);
  const named = isNamedBotStateLayout(stateFile);
  if (named) return named.wandaHome;
  const stateDir = resolve(dirname(stateFile));
  if (basename(stateDir) !== "state") return undefined;
  const candidate = dirname(stateDir);
  return hasWandaHomeMarker(candidate, defaultCwd) ? candidate : undefined;
}
export function legacyProfilePath(wandaHome: string, name: string): string {
  return resolve(wandaHome, LEGACY_PROFILES_DIR_NAME, name);
}
export function legacyProfileExists(wandaHome: string, name: string, io: ProfileFS = fs): boolean {
  if (name === "default") return false;
  try { return !!stat(legacyProfilePath(wandaHome, name), io); }
  catch { return true; }
}
function unescapeXml(value: string): string {
  return value.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}
function parseSystemdArgs(line: string): string[] | undefined {
  const args: string[] = [];
  let i = 0;
  while (i < line.length) {
    while (i < line.length && /[ \t]/.test(line[i]!)) i++;
    if (i >= line.length) break;
    let token = "";
    while (i < line.length && !/[ \t]/.test(line[i]!)) {
      const ch = line[i]!;
      if (ch === '"') {
        i++;
        while (i < line.length && line[i] !== '"') {
          if (line[i] === "\\" && i + 1 < line.length) { token += line[i + 1]!; i += 2; }
          else { token += line[i]!; i++; }
        }
        if (i >= line.length) return undefined;
        i++;
      } else if (ch === "'") {
        i++;
        while (i < line.length && line[i] !== "'") {
          if (line[i] === "\\" && i + 1 < line.length) { token += line[i + 1]!; i += 2; }
          else { token += line[i]!; i++; }
        }
        if (i >= line.length) return undefined;
        i++;
      } else if (ch === "\\" && i + 1 < line.length) {
        token += line[i + 1]!; i += 2;
      } else {
        token += ch; i++;
      }
    }
    args.push(token.replace(/\$\$/g, "$").replace(/%%/g, "%"));
  }
  return args;
}
function extractEnvFilesFromArgs(args: string[]): string[] {
  const found: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg.startsWith("--env-file=")) found.push(arg.slice("--env-file=".length));
    else if (arg === "--env-file" && i + 1 < args.length) found.push(args[++i]!);
  }
  return found;
}
function extractServiceEnvFiles(text: string, isPlist: boolean): string[] | undefined {
  if (isPlist) {
    const noComments = text.replace(/<!--[\s\S]*?-->/g, "");
    const arrays = [...noComments.matchAll(/<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/g)];
    if (arrays.length !== 1) return undefined;
    const args = [...arrays[0]![1]!.matchAll(/<string>([\s\S]*?)<\/string>/g)].map(m => unescapeXml(m[1]!));
    return extractEnvFilesFromArgs(args);
  }
  const rawLines = text.replace(/\r\n?/g, "\n").split("\n");
  let inService = false;
  const execLines: string[] = [];
  for (let i = 0; i < rawLines.length; i++) {
    let line = rawLines[i]!.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    const section = /^\[([^\]]+)\]$/.exec(line);
    if (section) { inService = section[1] === "Service"; continue; }
    if (!inService) continue;
    while (line.endsWith("\\") && i + 1 < rawLines.length) {
      line = line.slice(0, -1) + rawLines[++i]!.trim();
    }
    const exec = /^ExecStart\s*=\s*(.*)$/.exec(line);
    if (!exec) continue;
    const val = exec[1]!.trim();
    if (!val) { execLines.length = 0; continue; } // systemd ExecStart= resets previous entries
    execLines.push(val);
  }
  if (execLines.length !== 1) return undefined;
  const args = parseSystemdArgs(execLines[0]!);
  return args ? extractEnvFilesFromArgs(args) : undefined;
}
/** Inspect whether an installed service file's active launch args bind --env-file to this exact bot. */
export function inspectServiceEnvBinding(layout: ProfileLayout, io: ProfileFS = fs): "missing" | "matches" | "mismatch" | "unknown" {
  const s = stat(layout.serviceFile, io);
  if (!s) return "missing";
  if (!s.isFile() || s.isSymbolicLink() || s.nlink !== 1 || s.size > 64 * 1024) return "unknown";
  let fd: number | undefined;
  try {
    fd = io.openSync(layout.serviceFile, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const opened = io.fstatSync(fd);
    if (!opened.isFile() || opened.nlink !== 1 || opened.size > 64 * 1024 || opened.ino !== s.ino || opened.dev !== s.dev) return "unknown";
    const text = io.readFileSync(fd, "utf8");
    const envFiles = extractServiceEnvFiles(text, layout.serviceFile.endsWith(".plist"));
    if (!envFiles || envFiles.length === 0) return "unknown";
    if (envFiles.length > 1) return "mismatch";
    return canonicalPath(envFiles[0]!, io) === canonicalPath(layout.envFile, io) ? "matches" : "mismatch";
  } catch { return "unknown"; }
  finally { if (fd !== undefined) { try { io.closeSync(fd); } catch { /* ignore */ } } }
}
export function requireProfile(layout: ProfileLayout, io: ProfileFS = fs): () => void {
  // Validate the parent even when the leaf does not exist (including dangling symlinks).
  if (!stat(layout.profileDir, io)) {
    if (layout.name !== "default") {
      const wandaHome = dirname(dirname(layout.profileDir));
      if (legacyProfileExists(wandaHome, layout.name, io)) {
        throw new ProfileError(
          `Legacy bot found under profiles/${layout.name}; Wanda now stores named bots under bots/. Stop/uninstall the old service, move profiles/${layout.name} to bots/${layout.name}, update paths in .env, then run wanda -p ${layout.name} install.`,
        );
      }
      throw new ProfileError(`Profile does not exist; run wanda bot create ${layout.name} first.`);
    }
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
  const warn = (reason: string) => warnings.push(`[WARN] Ignored bots directory entry: ${reason} (name omitted).`);
  const root = resolveProfileLayout(wandaHome, "default", platform, home);
  try {
    if (stat(wandaHome, io)) {
      guardProfileDirectory(wandaHome, io);
      if (stat(root.envFile, io) || stat(root.workspace, io) || profileServiceInstalled(root, io)) profiles.push(root);
    } else if (profileServiceInstalled(root, io)) profiles.push(root);
  } catch { warn("unsafe Wanda home"); return { profiles, warnings }; }
  const legacyParent = resolve(wandaHome, LEGACY_PROFILES_DIR_NAME);
  try {
    const legacyStat = stat(legacyParent, io);
    if (legacyStat) {
      let names: string[] = [];
      if (legacyStat.isDirectory() && !legacyStat.isSymbolicLink()) {
        names = io.readdirSync(legacyParent).sort().filter(entry => {
          try {
            validateProfileName(entry);
            const s = stat(resolve(legacyParent, entry), io);
            return !!s && s.isDirectory() && !s.isSymbolicLink();
          } catch { return false; }
        });
      }
      const list = names.length ? ` (${names.join(", ")})` : "";
      warnings.push(`[WARN] Legacy profiles/ directory detected${list}; those bots are not managed by --all or update. Stop/uninstall old services, move entries to bots/, update paths in .env, then run wanda -p <name> install.`);
    }
  } catch { /* Ignore unreadable legacy probe. */ }
  const parent = resolve(wandaHome, BOTS_DIR_NAME);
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
  } catch { warn("unsafe or unreadable bots root"); }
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
    for (const [owner, peer] of [[a, b], [b, a]] as const)
      if (owner.state && peer.workspace && within(owner.state, peer.workspace))
        output.push(`[FAIL] STATE_FILE for ${owner.profile.name} is inside DEFAULT_CWD for ${peer.profile.name}`);
    if (a.profile.label === b.profile.label) output.push(`[FAIL] Duplicate service label: ${names}`);
  }
  const exitCode = output.length ? 1 : 0;
  if (!exitCode) output.push("[OK] No cross-profile conflicts (shared KNOWLEDGE_ROOT is allowed)");
  return { exitCode, output: redactProfileOutput(output.join("\n"), secrets) };
}
