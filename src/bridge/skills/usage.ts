import { getOwnProcessFingerprint } from "../../ops/process-fingerprint.js";
import { constants, closeSync, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, renameSync, unlinkSync, writeFileSync, type Stats } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { dirname, isAbsolute, resolve } from "node:path";
import { z } from "zod";
import { canonicalPath, within } from "../../config.js";
import { log } from "../../logger.js";
import { hasUnsafeDisplayControl } from "../review/review.js";
import { directories, optionalStat, readSafe, same, verifyDirectories } from "../secure-json-file.js";
import { isValidSkillSupportingPath } from "./supporting-files.js";
import { readBotSkill, SKILL_NAME_PATTERN, type SkillOptions } from "./skills.js";

export const MAX_SKILL_USAGE_BYTES = 256 * 1024;
export const MAX_SKILL_USAGE_ENTRIES = 200;
export const SKILL_USAGE_FILENAME = "skill-usage.json";
export const SKILL_USAGE_LOCK_FILENAME = "skill-usage.lock";
export interface SkillUsageRecord {
  uses: number;
  explicitUses: number;
  turnFailures: number;
  firstUsedAt: string;
  lastUsedAt: string;
  channels: { telegram: number; acp: number };
  recentDays: string[];
}
export interface SkillUsageStore { version: 1; updatedAt: string; skills: Record<string, SkillUsageRecord> }
const iso = z.string().refine(s => Number.isFinite(Date.parse(s)) && new Date(s).toISOString() === s);
const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(s => Number.isFinite(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s);
const recordSchema = z.object({
  uses: count, explicitUses: count, turnFailures: count, firstUsedAt: iso, lastUsedAt: iso,
  channels: z.object({ telegram: count, acp: count }).strict(), recentDays: z.array(day).max(30),
}).strict().refine(r => r.explicitUses <= r.uses && r.turnFailures <= r.uses && r.channels.telegram + r.channels.acp === r.uses &&
  r.firstUsedAt <= r.lastUsedAt && r.recentDays.every((d, i) => (!i || r.recentDays[i - 1]! < d) && d >= r.firstUsedAt.slice(0, 10) && d <= r.lastUsedAt.slice(0, 10)));
const storeSchema = z.object({ version: z.literal(1), updatedAt: iso, skills: z.record(z.string().regex(SKILL_NAME_PATTERN), recordSchema) }).strict()
  .refine(s => Object.keys(s.skills).length <= MAX_SKILL_USAGE_ENTRIES && Object.values(s.skills).every(r => r.lastUsedAt <= s.updatedAt));
const empty = (): SkillUsageStore => ({ version: 1, updatedAt: "1970-01-01T00:00:00.000Z", skills: {} });
function fail(): never { throw new Error("skill_usage_state_invalid"); }
function reportInvalid(): void { try { log("skill_usage_state_invalid"); } catch { /* Observability never blocks a chat. */ } }
function close(fd?: number): void { if (fd !== undefined) try { closeSync(fd); } catch { /* No raw diagnostics. */ } }

/** Pure lexical extraction, not command execution or filesystem canonicalization. */
export function extractSkillNamesFromToolUpdate(defaultCwd: string, update: Record<string, unknown>, allowedRoots?: string[], knowledgeRoot?: string): string[] {
  if (knowledgeRoot) return [...new Set([
    ...extractSkillNamesFromToolUpdate(defaultCwd, update, allowedRoots),
    ...extractSkillNamesFromToolUpdate(knowledgeRoot, update, allowedRoots),
  ])].sort();
  try {
    const expand = (p: string) => p === "~" ? homedir() : p.startsWith("~/") ? resolve(homedir(), p.slice(2)) : p;
    if (hasUnsafeDisplayControl(defaultCwd) || !isAbsolute(expand(defaultCwd))) return [];
    const cwd = resolve(expand(defaultCwd)), root = resolve(cwd, ".agents/skills");
    const allowed = allowedRoots?.map(p => resolve(expand(p))) ?? [cwd];
    if (!allowed.some(p => within(root, p))) return [];
    const names = new Set<string>();
    const add = (raw: string, base: string) => {
      if (!raw || raw.includes("\\") || /[\p{Cc}\p{Cf}]/u.test(raw)) return;
      // Reject traversal rather than laundering an out-of-scope reference through resolve().
      if (raw.split("/").includes("..")) return;
      const p = resolve(base, expand(raw));
      if (!within(p, root) || !allowed.some(r => within(p, r))) return;
      const relative = p.slice(root.length + 1), split = relative.indexOf("/");
      if (split < 0) return;
      const name = relative.slice(0, split), file = relative.slice(split + 1);
      if (SKILL_NAME_PATTERN.test(name) && (file === "SKILL.md" || isValidSkillSupportingPath(file))) names.add(name);
    };
    const scan = (text: unknown, base: string) => {
      if (typeof text !== "string" || text.length > 256 * 1024) return;
      // Direct path values may contain spaces in DEFAULT_CWD; quoted command/title paths too.
      add(text, base);
      for (const m of text.matchAll(/"([^"\n]+)"|'([^'\n]+)'|`([^`\n]+)`|([^\s"'`<>|;&()=,]+)/g)) {
        add((m[1] ?? m[2] ?? m[3] ?? m[4])!, base);
      }
    };
    const raw = update.rawInput;
    const input = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : undefined;
    const requestedCwd = input?.cwd;
    const base = typeof requestedCwd === "string" && !hasUnsafeDisplayControl(requestedCwd) && !requestedCwd.split("/").includes("..")
      ? resolve(cwd, expand(requestedCwd)) : cwd;
    if (Array.isArray(update.locations)) for (const location of update.locations.slice(0, 256)) {
      if (location && typeof location === "object") scan((location as Record<string, unknown>).path, base);
    }
    if (input) for (const key of ["Path", "path", "file_path", "target_file", "CommandLine", "command", "args", "cwd"]) {
      const value = input[key];
      if (Array.isArray(value)) for (const part of value.slice(0, 256)) scan(part, base);
      else scan(value, base);
    }
    else scan(raw, cwd);
    scan(update.title, base);
    return [...names].sort();
  } catch { return []; }
}

function usagePath(options: SkillOptions, create = false): string {
  const directory = resolve(dirname(options.stateFile)), path = resolve(directory, SKILL_USAGE_FILENAME);
  const canonical = canonicalPath(directory);
  if (within(canonical, canonicalPath(options.defaultCwd)) ||
    [path, resolve(directory, SKILL_USAGE_LOCK_FILENAME)].some(p => canonicalPath(p) === canonicalPath(options.stateFile))) fail();
  // Only create missing components after checking the existing chain. Do not mkdir through links.
  if (create && !optionalStat(directory)) {
    const missing: string[] = [];
    for (let p = directory; !optionalStat(p); p = dirname(p)) missing.unshift(p);
    for (const p of missing) {
      const parents = directories(p);
      verifyDirectories(parents);
      try { mkdirSync(p, { mode: 0o700 }); }
      catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
      verifyDirectories(parents);
      const s = lstatSync(p);
      if (!s.isDirectory() || s.isSymbolicLink()) fail();
    }
  }
  if (optionalStat(directory)) directories(path);
  return path;
}
function load(path: string): { store: SkillUsageStore; stat?: Stats; data?: Buffer } {
  if (!optionalStat(path)) return { store: empty() };
  const snapshot = readSafe(path, MAX_SKILL_USAGE_BYTES), current = lstatSync(path);
  if (!(snapshot.stat.mode & 0o444) || !same(current, snapshot.stat) || current.size !== snapshot.data.length ||
    current.mtimeMs !== snapshot.stat.mtimeMs || current.ctimeMs !== snapshot.stat.ctimeMs) fail();
  const store = storeSchema.parse(JSON.parse(snapshot.data.toString("utf8")));
  return { store, ...snapshot };
}
export function readSkillUsage(options: SkillOptions): { kind: "ok"; store: SkillUsageStore; readOnly: boolean } | { kind: "degraded"; store: SkillUsageStore; readOnly: true } {
  try {
    const path = usagePath(options), snapshot = load(path);
    const lock = optionalStat(resolve(dirname(path), SKILL_USAGE_LOCK_FILENAME));
    if (lock && (!lock.isFile() || lock.nlink !== 1 || !(lock.mode & 0o444))) fail();
    return { kind: "ok", store: snapshot.store, readOnly: lock !== undefined };
  } catch { reportInvalid(); return { kind: "degraded", store: empty(), readOnly: true }; }
}

export function recordSkillUsage(options: SkillOptions, input: {
  skills: string[]; channel: "telegram" | "acp"; explicitSkills?: string[]; hadFailure: boolean; at?: Date;
  waitForLock?: boolean; // Live protocol paths may fail fast instead of delaying delivery on contention.
}): { kind: "ok" | "noop" | "degraded" } {
  let lockFd: number | undefined, dirFd: number | undefined, tempFd: number | undefined;
  let lockPath: string | undefined, lockStat: Stats | undefined, temp: string | undefined, tempStat: Stats | undefined;
  let dirs: ReturnType<typeof directories> | undefined;
  try {
    const skills = [...new Set(input.skills.filter(s => typeof s === "string" && SKILL_NAME_PATTERN.test(s)))].sort();
    if (!skills.length) return { kind: "noop" };
    if (!["telegram", "acp"].includes(input.channel) || typeof input.hadFailure !== "boolean" || skills.length > MAX_SKILL_USAGE_ENTRIES) fail();
    const at = (input.at ?? new Date()).toISOString();
    const path = usagePath(options, true);
    // Validate only under the lock: a pre-lock read could race another writer's rename.
    // A corrupt store still fails before any write to it.
    dirs = directories(path);
    lockPath = resolve(dirname(path), SKILL_USAGE_LOCK_FILENAME);
    // Bounded contention wait, no stale-lock takeover. Independent processes serialize updates.
    for (let attempt = 0; ; attempt++) {
      verifyDirectories(dirs);
      try { lockFd = openSync(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600); break; }
      catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST" || input.waitForLock === false || attempt >= 400) throw e;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
      }
    }
    lockStat = fstatSync(lockFd);
    const verify = () => {
      verifyDirectories(dirs!);
      const s = lstatSync(lockPath!);
      if (!s.isFile() || s.nlink !== 1 || !same(s, lockStat!)) fail();
    };
    verify(); writeFileSync(lockFd, JSON.stringify({ pid: process.pid, startTime: getOwnProcessFingerprint()?.startTime, createdAt: new Date().toISOString() }) + "\n"); fsyncSync(lockFd);
    const before = load(path), store = before.store;
    const explicit = new Set(input.explicitSkills ?? []);
    for (const name of skills) {
      const r = Object.hasOwn(store.skills, name) ? store.skills[name]! : {
        uses: 0, explicitUses: 0, turnFailures: 0, firstUsedAt: at, lastUsedAt: at,
        channels: { telegram: 0, acp: 0 }, recentDays: [],
      };
      r.uses++; r.channels[input.channel]++;
      if (explicit.has(name)) r.explicitUses++;
      if (input.hadFailure) r.turnFailures++;
      r.firstUsedAt = r.firstUsedAt < at ? r.firstUsedAt : at;
      r.lastUsedAt = r.lastUsedAt > at ? r.lastUsedAt : at;
      r.recentDays = [...new Set([...r.recentDays, at.slice(0, 10)])].sort().slice(-30);
      store.skills[name] = r;
    }
    const protectedNames = new Set(skills);
    const candidates = (Object.keys(store.skills).length > MAX_SKILL_USAGE_ENTRIES ? Object.keys(store.skills) : []).filter(n => !protectedNames.has(n)).map(name => ({ name,
      missing: readBotSkill(options, name).kind === "missing", at: store.skills[name]!.lastUsedAt,
    })).sort((a, b) => Number(b.missing) - Number(a.missing) || a.at.localeCompare(b.at) || a.name.localeCompare(b.name));
    while (Object.keys(store.skills).length > MAX_SKILL_USAGE_ENTRIES) {
      const candidate = candidates.shift(); if (!candidate) fail(); delete store.skills[candidate.name];
    }
    store.updatedAt = store.updatedAt > at ? store.updatedAt : at;
    storeSchema.parse(store);
    const data = Buffer.from(JSON.stringify(store) + "\n");
    if (data.length > MAX_SKILL_USAGE_BYTES) fail();
    const unchanged = () => {
      verify(); const current = load(path);
      if (before.stat ? !current.stat || !same(before.stat, current.stat) || before.stat.size !== current.stat.size ||
        before.stat.mtimeMs !== current.stat.mtimeMs || before.stat.ctimeMs !== current.stat.ctimeMs || !before.data!.equals(current.data!) : current.stat !== undefined) fail();
    };
    unchanged();
    dirFd = openSync(dirname(path), constants.O_RDONLY | constants.O_NOFOLLOW);
    if (!same(fstatSync(dirFd), dirs[0]!.stat)) fail();
    fchmodSync(dirFd, 0o700);
    temp = path + ".tmp-" + randomUUID();
    tempFd = openSync(temp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
    tempStat = fstatSync(tempFd);
    writeFileSync(tempFd, data); fsyncSync(tempFd);
    const staged = readSafe(temp, MAX_SKILL_USAGE_BYTES);
    if (!same(staged.stat, tempStat) || !staged.data.equals(data)) fail();
    unchanged(); renameSync(temp, path); temp = undefined; fsyncSync(dirFd);
    const saved = readSafe(path, MAX_SKILL_USAGE_BYTES);
    verify();
    if (!same(saved.stat, tempStat) || !saved.data.equals(data)) fail();
    return { kind: "ok" };
  } catch { reportInvalid(); return { kind: "degraded" }; }
  finally {
    // Never unlink a replacement or a hardlinked lock/temp, even on an error path.
    if (dirs) for (const [path, stat] of [[temp, tempStat], [lockPath, lockStat]] as const) {
      if (!path || !stat) continue;
      try { verifyDirectories(dirs); const s = lstatSync(path); if (s.isFile() && s.nlink === 1 && same(s, stat)) unlinkSync(path); } catch { /* Fail closed. */ }
    }
    close(tempFd); close(dirFd); close(lockFd);
  }
}
