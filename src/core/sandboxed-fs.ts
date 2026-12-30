import { mkdirSync, opendirSync, realpathSync, type Stats } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { isUtf8 } from "node:buffer";
import { tmpdir } from "node:os";
import { hash } from "./canonical-hash.js";
import { editCandidates } from "./edit-candidates.js";
import { isTrashPathAllowed, normalizeTrashPolicy, type SandboxedTrashPolicy, type TrashPolicy } from "./trash-policy.js";
import { TrashStoreError, trashWithStore } from "./trash-store.js";
import { normalizeSnapshotPolicy, type PreWriteSnapshotPolicy, type SnapshotPolicy } from "./snapshot-policy.js";
import { writeWithSnapshot } from "./pre-write-snapshot.js";
import { acquireLock, LockError } from "./file-lock.js";
import { checkedRedaction, redactSecretsPreserveLines } from "./secrets.js";
import { canonicalPath, pathRuleKey, privateStorePaths, within } from "./paths.js";
import { BinaryFileError, FilePolicyError, FileReadLimitError, optionalStat, readBoundedFile, sameNode, writeFileAtomic } from "./safe-fs.js";

const defaults = {
  maxReadBytes: 256 * 1024, maxWriteBytes: 512 * 1024, maxListDepth: 5, maxListEntries: 1000, listTimeoutMs: 3000,
  maxSearchDepth: 8, maxSearchFiles: 500, maxSearchFileBytes: 256 * 1024, maxSearchMatches: 100, searchTimeoutMs: 3000,
};
export interface SandboxedFsPolicy extends Partial<typeof defaults> {
  allowedRoots: readonly string[];
  defaultCwd?: string;
  lockDir?: string;
  preWriteSnapshot?: PreWriteSnapshotPolicy;
  trash?: SandboxedTrashPolicy;
  readOnlyPaths?: readonly string[];
  deniedPaths?: readonly string[];
  isSensitivePath?: (path: string) => boolean;
  isProtectedStatePath?: (path: string) => boolean;
}
export class SandboxedFsError extends Error {
  constructor(readonly code: "invalid_path" | "outside_roots" | "denied_path" | "read_only" | "symlink" | "hardlink" |
    "not_file" | "not_directory" | "not_found" | "size_limit" | "binary_file" | "edit_conflict" | "timeout" | "limit_exceeded" | "io_error",
    readonly details?: { reason?: "not_found" | "multiple_matches" | "concurrent_change"; candidates?: string[] }) {
    super(code); this.name = "SandboxedFsError";
  }
}
function fail(code: SandboxedFsError["code"]): never {
  throw new SandboxedFsError(code, code === "edit_conflict" ? { reason: "concurrent_change" } : undefined);
}
function guarded<T>(operation: () => T): T {
  try { return operation(); } catch (error) {
    if (error instanceof SandboxedFsError) throw error;
    if (error instanceof TrashStoreError) fail(error.code);
    if (error instanceof LockError) fail(error.reason === "occupied" ? "edit_conflict" : "io_error");
    if (error instanceof BinaryFileError) fail("binary_file");
    if (error instanceof FileReadLimitError) fail("size_limit");
    if (error instanceof FilePolicyError) fail(error.code === "notFile" ? "not_file" : "denied_path");
    if (error instanceof Error && ["file_exists", "file_changed"].includes(error.message)) fail("edit_conflict");
    switch ((error as NodeJS.ErrnoException)?.code) {
      case "EEXIST": fail("edit_conflict");
      case "ENOENT": fail("not_found");
      case "ELOOP": fail("symlink");
      case "ENOTDIR": fail("not_directory");
      case "EACCES": case "EPERM": fail("denied_path");
      default: fail("io_error");
    }
  }
}
function limit(value: number | undefined, maximum: number) {
  if (value === undefined) return maximum;
  if (!Number.isSafeInteger(value) || value < 1) fail("limit_exceeded");
  return Math.min(value, maximum);
}
function valid(path: string) {
  if (typeof path !== "string" || !path.trim() || path.includes("\0") || !path.isWellFormed()) fail("invalid_path");
  if (path.split(/[\\/]/).includes("..")) fail("outside_roots");
  return path;
}
function absolute(path: string) {
  if (!isAbsolute(valid(path))) fail("invalid_path");
  return resolve(path);
}
// A rule may refer to a missing file or to the host alias of a root (e.g. /tmp on macOS).
function rules(paths: readonly string[] = []) {
  return paths.flatMap(path => [pathRuleKey(absolute(path)), pathRuleKey(canonicalPath(path))]);
}
function file(stat: Stats) {
  if (!stat.isFile()) fail("not_file");
  if (stat.nlink !== 1) fail("hardlink");
}

// The host and minimal-environment MCP workers must share one lock namespace.
const defaultLocks = resolve(process.platform === "win32" ? tmpdir() : canonicalPath("/tmp"),
  "wanda-fs-locks-" + (process.getuid?.() ?? "user"));
function writerLock(target: string, dir: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = optionalStat(dir);
  if (!stat?.isDirectory() || stat.uid !== process.getuid?.() || stat.mode & 0o077) fail("denied_path");
  const digest = hash(pathRuleKey(target));
  return acquireLock(resolve(dir, digest + ".lock"));
}

class Sandbox {
  readonly roots: string[];
  private readonly names: string[];
  private readonly denied: string[];
  readonly snapshot?: SnapshotPolicy;
  readonly trash?: TrashPolicy;
  private readonly readOnly: string[];
  constructor(private policy: SandboxedFsPolicy) {
    if (!Array.isArray(policy.allowedRoots) || !policy.allowedRoots.length) fail("outside_roots");
    this.names = policy.allowedRoots.map(absolute);
    this.roots = this.names.map(root => {
      const stat = optionalStat(root);
      if (!stat) fail("not_found");
      if (stat.isSymbolicLink()) {
        // Only the host's fixed aliases may themselves be declared roots.
        if (process.platform === "darwin" && (root === "/tmp" || root === "/var") &&
            realpathSync(root) === "/private" + root) return "/private" + root;
        fail("symlink");
      }
      if (!stat.isDirectory()) fail("not_directory");
      return realpathSync(root);
    });
    if (policy.preWriteSnapshot !== undefined) this.snapshot = normalizeSnapshotPolicy(policy.preWriteSnapshot);
    if (policy.trash !== undefined) this.trash = normalizeTrashPolicy(policy.trash);
    this.denied = rules([...(policy.deniedPaths ?? []), policy.lockDir ?? defaultLocks,
      ...privateStorePaths({ trash: this.trash, preWriteSnapshot: this.snapshot })]);
    this.readOnly = rules(policy.readOnlyPaths);
  }
  private check(path: string, write: boolean) {
    const key = pathRuleKey(path);
    if (this.denied.some(rule => within(key, rule)) || this.policy.isSensitivePath?.(path) ||
        this.policy.isProtectedStatePath?.(path)) fail("denied_path");
    if (write && this.readOnly.some(rule => within(key, rule))) fail("read_only");
  }
  // Never resolve an untrusted suffix through a symlink. Check the whole request
  // before creating even its first missing parent, then inspect each component.
  inspect(input: string, write = false, createParents = false) {
    const raw = resolve(this.policy.defaultCwd === undefined ? this.names[0]! : absolute(this.policy.defaultCwd), valid(input));
    const index = this.names.findIndex((root, i) => within(raw, root) || within(raw, this.roots[i]!));
    if (index < 0) fail("outside_roots");
    const root = this.roots[index]!, alias = this.names[index]!;
    const suffix = relative(within(raw, alias) ? alias : root, raw);
    const target = resolve(root, suffix);
    this.check(raw, write); this.check(target, write);
    let path = root, parent: Stats | undefined;
    const parts = suffix ? suffix.split("/") : [];
    if (createParents) {
      let ancestor = root;
      for (const part of parts) { ancestor = resolve(ancestor, part); this.check(ancestor, true); }
    }
    for (let i = 0; ; i++) {
      const last = i === parts.length;
      this.check(path, write);
      let stat = optionalStat(path);
      if (!stat && !last && createParents && i > 0) {
        mkdirSync(path, { mode: 0o700 }); stat = optionalStat(path);
      }
      if (!stat && !(write && last && i > 0)) fail("not_found");
      if (stat?.isSymbolicLink()) fail("symlink");
      if (stat) {
        const native = realpathSync.native(path);
        if (native !== path) {
          this.check(native, write);
          if (pathRuleKey(native) !== pathRuleKey(path)) fail("symlink");
        }
      }
      if (last) return { path, stat, parent };
      if (!stat?.isDirectory()) fail("not_directory");
      parent = stat;
      path = resolve(path, parts[i]!);
    }
  }
  read(path: string, bytes: number, rejectBinary = true) {
    const entry = this.inspect(path);
    file(entry.stat!);
    const { data, stat, canonical } = readBoundedFile(entry.path, bytes, {
      allowedRoots: this.roots, noFollow: true, singleLink: true, rejectBinary,
      isSensitivePath: this.policy.isSensitivePath, isProtectedStatePath: this.policy.isProtectedStatePath,
    });
    if (canonical !== entry.path || !sameNode(entry.stat!, stat)) fail("edit_conflict");
    if (rejectBinary && !isUtf8(data)) fail("binary_file");
    return { content: data.toString("utf8"), stat, data };
  }
}

/** Relative paths start at defaultCwd or the first root. Line offsets are zero-based. */
export function sandboxedRead(path: string, policy: SandboxedFsPolicy,
  options: { offset?: number; limit?: number; rejectBinary?: boolean; redactSecrets?: boolean } = {}) {
  return guarded(() => {
    const { content, stat, data } = new Sandbox(policy).read(path, limit(policy.maxReadBytes, defaults.maxReadBytes), options.rejectBinary);
    const result = { content, stat, version: hash(data) };
    if (options.redactSecrets) result.content = redactSecretsPreserveLines(result.content);
    if (options.offset === undefined && options.limit === undefined) return result;
    const start = options.offset ?? 0;
    if (!Number.isSafeInteger(start) || start < 0) fail("limit_exceeded");
    const lines = result.content.split("\n").slice(start, start + limit(options.limit, Infinity));
    return { ...result, content: lines.join("\n") };
  });
}

function verifyBaseline(expected: Stats | null, current?: Stats) {
  if (expected ? !current || !sameNode(expected, current) || expected.size !== current.size ||
      expected.mtimeMs !== current.mtimeMs || expected.ctimeMs !== current.ctimeMs : current) fail("edit_conflict");
}

// Follow host aliases only up to a sandbox root. Never let a link inside a
// root redefine either the metadata base or an included subtree.
function trashRule(parent: string, suffix: string, roots: string[]) {
  for (const part of suffix.split(sep)) {
    if (!part) continue;
    const path = resolve(parent, part);
    if (optionalStat(path)?.isSymbolicLink()) {
      if (roots.some(root => within(pathRuleKey(parent), pathRuleKey(root)))) fail("denied_path");
      parent = realpathSync(path);
      if (!roots.some(root => within(root, parent))) fail("denied_path");
    } else parent = path;
  }
  return parent;
}

function trashOriginalPath(target: string, trash: TrashPolicy, allowedRoots: string[]) {
  const base = trashRule("/", trash.relativeTo, allowedRoots), key = pathRuleKey(target);
  if (!within(target, base) || target === base || rules(trash.excludePaths).some(rule => within(key, rule))) fail("denied_path");
  const roots = trash.includePaths.map(root => trashRule(base, relative(trash.relativeTo, root), allowedRoots));
  if (roots.some(root => pathRuleKey(root) === key) ||
      !roots.some(root => within(target, root) && isTrashPathAllowed(relative(root, target).split(sep).join("/"), trash))) fail("denied_path");
  return relative(base, target).split(sep).join("/");
}

export function sandboxedTrash(path: string, expectedVersion: string, policy: SandboxedFsPolicy) {
  return guarded(() => {
    const sandbox = new Sandbox(policy), { trash } = sandbox;
    if (!trash) fail("denied_path");
    if (typeof expectedVersion !== "string" || !/^[a-f0-9]{64}$/.test(expectedVersion)) fail("edit_conflict");
    const entry = sandbox.inspect(path, true), { stat } = entry;
    const originalPath = trashOriginalPath(entry.path, trash, sandbox.roots);
    if (!stat) fail("not_found");
    file(stat);
    if (stat.size > trash.maxFileBytes) fail("size_limit");
    const verify = (current?: Stats) => {
      verifyBaseline(stat, current);
      if (current?.nlink !== 1) fail("edit_conflict");
    };
    const lock = writerLock(entry.path, policy.lockDir ?? defaultLocks);
    try {
      return trashWithStore(trash, { path: entry.path, originalPath, stat, expectedVersion, verify, beforeUnlink() {
        lock.verify();
        if (trashOriginalPath(entry.path, trash, sandbox.roots) !== originalPath) fail("edit_conflict");
        const current = sandbox.inspect(entry.path, true);
        if (!current.parent || !entry.parent || !sameNode(entry.parent, current.parent)) fail("edit_conflict");
        verify(current.stat);
      } });
    } finally { lock.release(); }
  });
}

export function sandboxedWrite(path: string, content: string, policy: SandboxedFsPolicy,
  options: { expectedStat?: Stats | null; createOnly?: boolean } = {}) {
  return guarded(() => {
    const maxBytes = limit(policy.maxWriteBytes, defaults.maxWriteBytes);
    if (typeof content !== "string" || !content.isWellFormed() || content.includes("\0")) fail("binary_file");
    if (Buffer.byteLength(content) > maxBytes) fail("size_limit");
    const sandbox = new Sandbox(policy);
    const entry = sandbox.inspect(path, true, !options.expectedStat);
    if (entry.stat) file(entry.stat);
    const expectedStat = options.createOnly ? null : options.expectedStat === undefined ? entry.stat ?? null : options.expectedStat;
    const verify = (stat?: Stats) => verifyBaseline(expectedStat, stat);
    verify(entry.stat);
    // Serialize cooperating publishers, not arbitrary external writers. Always
    // recheck the pre-lock baseline and keep the final pre-rename checks.
    const lock = writerLock(entry.path, policy.lockDir ?? defaultLocks);
    try {
      verify(sandbox.inspect(entry.path, true).stat);
      const result = writeWithSnapshot(sandbox.snapshot, entry.path, expectedStat, content, verify, () =>
        writeFileAtomic(entry.path, content, { mode: 0o600, maxBytes, expectedStat, createOnly: expectedStat === null,
          beforePublish(temp, created) {
            lock.verify();
            const current = sandbox.inspect(entry.path, true), staged = optionalStat(temp);
            if (!current.parent || !entry.parent || !sameNode(entry.parent, current.parent) ||
                !staged || staged.nlink !== 1 || !sameNode(created, staged)) fail("edit_conflict");
            verify(current.stat);
          } }));
      const published = optionalStat(entry.path);
      if (!published || !sameNode(published, result.stat)) fail("edit_conflict");
      return { stat: published, uncertain: result.uncertain };
    } finally { lock.release(); }
  });
}

export function sandboxedEdit(path: string, edit: { oldText: string; newText: string; replaceAll?: boolean }, policy: SandboxedFsPolicy) {
  const { oldText, newText, replaceAll } = edit ?? {};
  if (typeof oldText !== "string" || typeof newText !== "string") fail("invalid_path");
  const { content, stat } = sandboxedRead(path, policy);
  guarded(() => new Sandbox(policy).inspect(path, true));
  const first = content.indexOf(oldText);
  if (!oldText || first < 0 || (!replaceAll && content.indexOf(oldText, first + 1) >= 0)) {
    const reason = !oldText || first < 0 ? "not_found" : "multiple_matches";
    const candidates = editCandidates(checkedRedaction(content, true), oldText,
      { reason, withLineNumbers: true, matchSource: content });
    throw new SandboxedFsError("edit_conflict", { reason, candidates });
  }
  const pieces = content.split(oldText), replacements = pieces.length - 1;
  const bytes = Buffer.byteLength(content) + replacements * (Buffer.byteLength(newText) - Buffer.byteLength(oldText));
  if (bytes > limit(policy.maxWriteBytes, defaults.maxWriteBytes)) fail("size_limit");
  return { ...sandboxedWrite(path, pieces.join(newText), policy, { expectedStat: stat }), replacements };
}

type Entry = { path: string; type: "directory" | "file" };
function walk(sandbox: Sandbox, input: string, depth: number, budget: number, check: () => void,
  visit: (entry: Entry, path: string) => boolean) {
  const base = sandbox.inspect(input);
  if (!base.stat?.isDirectory()) fail("not_directory");
  function descend(dir: string, level: number): boolean {
    check();
    const stream = opendirSync(dir);
    try {
      for (;;) {
        check();
        const item = stream.readSync();
        if (!item) return false;
        if (--budget < 0) fail("limit_exceeded");
        if (item.isSymbolicLink() || !(item.isDirectory() || item.isFile())) continue;
        const path = resolve(dir, item.name);
        let stat: Stats | undefined;
        try { stat = guarded(() => sandbox.inspect(path).stat); }
        catch (error) { if (error instanceof SandboxedFsError) continue; throw error; }
        if (!stat || !(stat.isDirectory() || stat.isFile() && stat.nlink === 1)) continue;
        const entry: Entry = { path: relative(base.path, path), type: stat.isDirectory() ? "directory" : "file" };
        if (visit(entry, path)) return true;
        if (stat.isDirectory() && level < depth && descend(path, level + 1)) return true;
      }
    } finally { stream.closeSync(); }
  }
  descend(base.path, 1);
  check();
}
function timeBudget(ms: number | undefined, max: number) {
  const deadline = performance.now() + limit(ms, max);
  return () => { if (performance.now() >= deadline) fail("timeout"); };
}
export function sandboxedList(path: string, policy: SandboxedFsPolicy, options: { depth?: number; limit?: number } = {}) {
  return guarded(() => {
    const check = timeBudget(policy.listTimeoutMs, defaults.listTimeoutMs);
    const entries: Entry[] = [], max = limit(policy.maxListEntries, defaults.maxListEntries);
    const count = limit(options.limit, max);
    walk(new Sandbox(policy), path, limit(options.depth ?? 1, limit(policy.maxListDepth, defaults.maxListDepth)),
      max * 10, check, entry => entries.push(entry) >= count);
    return entries;
  });
}
export function sandboxedSearch(path: string, query: string, policy: SandboxedFsPolicy,
  options: { caseSensitive?: boolean; depth?: number; limit?: number; filename?: string; redactSecrets?: boolean } = {}) {
  return guarded(() => {
    if (typeof query !== "string" || !query) fail("invalid_path");
    const check = timeBudget(policy.searchTimeoutMs, defaults.searchTimeoutMs);
    const sandbox = new Sandbox(policy), files = limit(policy.maxSearchFiles, defaults.maxSearchFiles);
    const bytes = limit(policy.maxSearchFileBytes, defaults.maxSearchFileBytes);
    const count = limit(options.limit, limit(policy.maxSearchMatches, defaults.maxSearchMatches));
    const needle = options.caseSensitive ? query : query.toLowerCase();
    const matches: { path: string; line: number; text: string }[] = [];
    let scanned = 0;
    walk(sandbox, path, limit(options.depth, limit(policy.maxSearchDepth, defaults.maxSearchDepth)), files * 20, check, (entry, file) => {
      if (entry.type !== "file" || options.filename && !entry.path.endsWith(options.filename)) return false;
      if (++scanned > files) return true;
      let content: string;
      try { content = guarded(() => sandbox.read(file, bytes).content); }
      catch (error) { if (error instanceof SandboxedFsError) return false; throw error; }
      if (options.redactSecrets) content = redactSecretsPreserveLines(content);
      let line = 0;
      for (const text of content.split("\n")) {
        line++; check();
        const index = (options.caseSensitive ? text : text.toLowerCase()).indexOf(needle);
        if (index < 0) continue;
        matches.push({ path: entry.path, line, text: text.slice(Math.max(0, index - 200), index + 800) });
        if (matches.length >= count) return true;
      }
      return false;
    });
    return matches;
  });
}
