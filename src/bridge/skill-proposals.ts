import { constants, closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync, type Stats } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, resolve } from "node:path";
import { z } from "zod";
import { canonicalPath, within } from "../config.js";
import { isProtectedStatePath, protectedStatePaths, readFdBounded } from "./file-safety.js";
import { cleanMemoryText, optionalMemoryStat, sameMemoryFile, scanMemory } from "./memory.js";
import { isSensitivePath } from "./outbound-files.js";
import { canonicalReview, hasUnsafeDisplayControl } from "./review.js";
import { hash } from "./review-files.js";
import {
  appendLedgerEntry, checkedLedgerStore, ledgerEntryHasUnsafeControl, makeSkillLedgerEntry,
  SKILL_LEDGER_FILENAME, SkillLedgerError, SkillLedgerFiles, type SkillLedgerEntry,
} from "./skill-ledger.js";
import { buildSkillDiff } from "./skill-proposal-format.js";
import { MAX_SKILL_BYTES, MAX_SKILL_FILE_BYTES, parseSkillFrontmatter, SKILL_FILENAME, SKILL_NAME_PATTERN, type SkillOptions } from "./skills.js";

export const SKILL_PROPOSALS_FILENAME = "skill-proposals.json";
export const SKILL_LOCK_FILENAME = "skills.lock";
export const MAX_SKILL_PROPOSALS_BYTES = 512 * 1024;
export const MAX_SKILL_PROPOSALS = 200;
export const MAX_SKILL_PROPOSALS_PER_TURN = 5;
export const SKILL_PROPOSAL_TTL_MS = 7 * 86400000;

export type SkillProposalAction = "create" | "update" | "delete";

const hex = z.string().regex(/^[a-f0-9]{64}$/);
const timestamp = z.string().refine(s => Number.isFinite(Date.parse(s)) && new Date(s).toISOString() === s);

const proposalSchema = z.object({
  proposalId: hex,
  name: z.string().regex(SKILL_NAME_PATTERN),
  action: z.enum(["create", "update", "delete"]),
  rationale: z.string().min(1).max(1000),
  content: z.string().optional(),
  diffSummary: z.string().max(MAX_SKILL_PROPOSALS_BYTES).optional(),
  previousPreview: z.string().max(MAX_SKILL_FILE_BYTES).optional(),
  baseSkillHash: z.union([hex, z.literal("missing")]),
  status: z.enum(["pending", "approved", "rejected", "expired"]),
  digest: hex,
  createdAt: timestamp,
  expiresAt: timestamp,
}).strict();

export type SkillProposal = z.infer<typeof proposalSchema>;

const storeSchema = z.object({
  version: z.literal(1),
  proposals: z.array(proposalSchema).max(MAX_SKILL_PROPOSALS),
}).strict();
type Store = z.infer<typeof storeSchema>;

export interface SkillProposalInput {
  name: string;
  action: SkillProposalAction;
  rationale: string;
  content?: string;
}

const inputSchema = z.object({
  name: z.string().regex(SKILL_NAME_PATTERN),
  action: z.enum(["create", "update", "delete"]),
  rationale: z.string().trim().min(1).max(1000),
  content: z.string().optional(),
}).strict();

export interface SkillLedgerEntryView extends SkillLedgerEntry {
  diffSummary?: string;
  beforePreview?: string;
  afterPreview?: string;
  canRollback?: boolean;
}

export type SkillProposalResult =
  | { kind: "error"; error: string; message: string; readOnly?: boolean }
  | {
      kind: "ok";
      proposal?: SkillProposal;
      proposals?: SkillProposal[];
      entry?: SkillLedgerEntryView;
      entries?: SkillLedgerEntryView[];
      readOnly?: boolean;
      deduplicated?: boolean;
    };

class SkillProposalError extends Error {
  constructor(readonly code: string) { super(code); }
}
function fail(code = "state_invalid"): never { throw new SkillProposalError(code); }

const errors: Record<string, string> = {
  busy: "Skill proposal lock is busy. Retry later; leftover locks require operator inspection, never TTL takeover.",
  state_invalid: "Skill proposal state is invalid or unreadable; read-only degradation. Inspect protected state files locally.",
  state_budget: "Skill proposal state budget reached. Resolve or reject pending proposals first.",
  ledger_budget: "Skill ledger budget reached. Inspect protected skill ledger state locally.",
  invalid_input: "Invalid skill proposal input (check skill name, action, rationale, frontmatter, size <= 32 KiB, and non-empty diff).",
  unsafe_proposal: "Skill proposal rejected by safety scan (secrets, injection patterns, or disallowed control characters).",
  missing: "Skill or proposal not found (use the full 64-character proposal ID).",
  already_exists: "Skill already exists; use action=update instead of create.",
  digest_mismatch: "A matching complete 64-character SHA-256 digest is required; inspect the proposal again.",
  not_pending: "Skill proposal is no longer pending.",
  expired: "Skill proposal expired; it cannot be approved.",
  conflict: "Target SKILL.md changed since proposal creation. Approval refused; create a fresh proposal.",
  skill_unavailable: "Target skill path could not be safely read or written.",
  approval_uncertain: "Skill write may have succeeded but completion could not be confirmed. The lock is retained; operator inspection is required before any retry.",
};

function errorResult(error: unknown): Extract<SkillProposalResult, { kind: "error" }> {
  const rawCode = error instanceof SkillProposalError || error instanceof SkillLedgerError ? error.code : undefined;
  const code = rawCode && Object.hasOwn(errors, rawCode) ? rawCode : "state_invalid";
  return { kind: "error", error: code, message: errors[code]! };
}

const normalizeSkillText = (text: string): string => text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");

export function skillProposalHasUnsafeControl(p: Pick<SkillProposal, "rationale" | "content" | "diffSummary" | "previousPreview">): boolean {
  return hasUnsafeDisplayControl(p.rationale) ||
    (p.content !== undefined && hasUnsafeDisplayControl(p.content)) ||
    (p.diffSummary !== undefined && hasUnsafeDisplayControl(p.diffSummary)) ||
    (p.previousPreview !== undefined && hasUnsafeDisplayControl(normalizeSkillText(p.previousPreview)));
}

export function skillProposalDigest(p: Omit<SkillProposal, "digest"> | SkillProposal): string {
  const { status: _status, digest: _digest, ...material } = p as SkillProposal;
  return hash(canonicalReview(material));
}

function makeProposalId(material: { name: string; action: SkillProposalAction; baseSkillHash: string; content?: string; rationale: string }): string {
  return hash(canonicalReview(material));
}

/** Extract and strip `[[skill-proposal: <64-hex-id>]]` lines outside fenced code blocks. */
export function extractSkillProposalDirectives(text: string): { text: string; proposalIds: string[]; truncated: number } {
  const proposalIds: string[] = [];
  const seen = new Set<string>();
  const lines: Array<{ raw: string; blank: boolean; removed?: boolean }> = [];
  let fence: { char: string; length: number } | undefined, truncated = 0, removed = false;
  for (const raw of text.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    const line = raw.replace(/\r?\n$/, "");
    const marker = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      lines.push({ raw, blank: false });
      if (marker && marker[1]![0] === fence.char && marker[1]!.length >= fence.length && !marker[2]!.trim()) fence = undefined;
      continue;
    }
    if (marker) {
      fence = { char: marker[1]![0]!, length: marker[1]!.length };
      lines.push({ raw, blank: false }); continue;
    }
    const match = /^\[\[skill-proposal:\s*([a-f0-9]{64})\s*\]\]$/i.exec(line.trim());
    if (match) {
      const id = match[1]!.toLowerCase();
      if (!seen.has(id)) {
        seen.add(id);
        if (proposalIds.length < MAX_SKILL_PROPOSALS_PER_TURN) proposalIds.push(id);
        else truncated++;
      }
      lines.push({ raw: "", blank: true, removed: true }); removed = true;
    } else lines.push({ raw, blank: !line.trim() });
  }
  if (!removed) return { text, proposalIds, truncated };
  let clean = "";
  for (let i = 0; i < lines.length;) {
    if (!lines[i]!.blank) { clean += lines[i++]!.raw; continue; }
    let end = i;
    while (end < lines.length && lines[end]!.blank) end++;
    const run = lines.slice(i, end);
    clean += run.some(l => l.removed)
      ? (i > 0 && end < lines.length ? run.find(l => !l.removed)?.raw ?? "" : "")
      : run.map(l => l.raw).join("");
    i = end;
  }
  return { text: clean, proposalIds, truncated };
}

const close = (fd?: number) => { if (fd !== undefined) try { closeSync(fd); } catch { /* ignore */ } };
const isMissing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

/** Identity alone cannot detect in-place substitution of an exclusive temporary file. */
function verifyStagedFile(path: string, own: Stats, expected: Buffer, limit: number, code = "state_invalid"): void {
  let reader: number | undefined;
  try {
    reader = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const before = fstatSync(reader);
    if (!before.isFile() || before.nlink !== 1 || !sameMemoryFile(before, own)) fail(code);
    const data = readFdBounded(reader, limit), after = fstatSync(reader), current = lstatSync(path);
    if (!data.equals(expected) || after.nlink !== 1 || before.size !== data.length ||
      after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs ||
      !current.isFile() || current.nlink !== 1 || !sameMemoryFile(current, own) ||
      current.size !== after.size || current.mtimeMs !== after.mtimeMs || current.ctimeMs !== after.ctimeMs) fail(code);
  } finally { close(reader); }
}

interface Snapshot { data?: Buffer; stat?: Stats }
class SkillProposalFiles {
  private snapshot?: Snapshot;
  private dirs: Array<{ path: string; real: string; stat: Stats }> = [];
  readonly directory: string;
  constructor(private options: SkillOptions, create = false) {
    this.directory = resolve(dirname(options.stateFile));
    const canonical = canonicalPath(this.directory), brain = canonicalPath(options.defaultCwd);
    if (within(canonical, brain) ||
      [SKILL_LOCK_FILENAME, SKILL_PROPOSALS_FILENAME, SKILL_LEDGER_FILENAME].some(n => canonicalPath(resolve(this.directory, n)) === canonicalPath(options.stateFile))) fail();
    if (create) mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    if (!optionalMemoryStat(this.directory)) return;
    for (let p = this.directory;; p = dirname(p)) {
      const stat = lstatSync(p), real = realpathSync(p);
      if (p === this.directory ? !stat.isDirectory() || stat.isSymbolicLink() : !stat.isDirectory() && !stat.isSymbolicLink()) fail();
      this.dirs.push({ path: p, real, stat });
      if (dirname(p) === p) break;
    }
  }
  verify(): void {
    if (!this.dirs.length) { if (optionalMemoryStat(this.directory)) fail(); return; }
    for (const d of this.dirs) if (!sameMemoryFile(lstatSync(d.path), d.stat) || realpathSync(d.path) !== d.real) fail();
    if (within(realpathSync(this.directory), canonicalPath(this.options.defaultCwd))) fail();
  }
  private read(): Snapshot {
    this.verify();
    const path = resolve(this.directory, SKILL_PROPOSALS_FILENAME), before = optionalMemoryStat(path);
    if (!before) return {};
    if (!before.isFile() || before.nlink !== 1 || before.size > MAX_SKILL_PROPOSALS_BYTES || !(before.mode & 0o444)) fail();
    let fd: number | undefined;
    try {
      fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || !sameMemoryFile(before, stat)) fail();
      const data = readFdBounded(fd, MAX_SKILL_PROPOSALS_BYTES), after = fstatSync(fd), current = lstatSync(path);
      this.verify();
      if (!sameMemoryFile(stat, current) || !current.isFile() || current.nlink !== 1 || after.nlink !== 1 ||
        stat.size !== data.length || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs || data.includes(0)) fail();
      new TextDecoder("utf-8", { fatal: true }).decode(data);
      return { data, stat: after };
    } finally { close(fd); }
  }
  load(): unknown | undefined {
    this.snapshot = this.read();
    return this.snapshot.data === undefined ? undefined : JSON.parse(this.snapshot.data.toString("utf8"));
  }
  assertUnchanged(): void {
    if (!this.snapshot) fail();
    const before = this.snapshot, current = this.read();
    if (before.data ? !current.data || !current.stat || !sameMemoryFile(before.stat!, current.stat) || !before.data.equals(current.data) : current.data !== undefined) fail();
  }
  save(value: Store): void {
    if (!this.dirs.length || !this.snapshot) fail();
    const data = JSON.stringify(value) + "\n";
    if (Buffer.byteLength(data) > MAX_SKILL_PROPOSALS_BYTES) fail("state_budget");
    const unchanged = () => this.assertUnchanged();
    const path = resolve(this.directory, SKILL_PROPOSALS_FILENAME), temp = path + ".tmp-" + randomUUID();
    let fd: number | undefined, dir: number | undefined, own: Stats | undefined, renamed = false;
    const verifyTemp = () => {
      this.verify(); const stat = lstatSync(temp);
      if (!own || !stat.isFile() || stat.nlink !== 1 || !sameMemoryFile(stat, own) || fstatSync(fd!).nlink !== 1) fail();
    };
    try {
      unchanged();
      dir = openSync(this.directory, constants.O_RDONLY | constants.O_NOFOLLOW);
      if (!sameMemoryFile(fstatSync(dir), this.dirs[0]!.stat)) fail();
      fd = openSync(temp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600); own = fstatSync(fd);
      verifyTemp(); writeFileSync(fd, data); fsyncSync(fd); verifyTemp(); unchanged();
      const expected = Buffer.from(data, "utf8");
      verifyStagedFile(temp, own, expected, MAX_SKILL_PROPOSALS_BYTES); verifyTemp();
      renameSync(temp, path); renamed = true; fsyncSync(dir);
      const saved = this.read();
      if (!saved.stat || !saved.data || !sameMemoryFile(saved.stat, own) || !saved.data.equals(expected)) fail();
      this.snapshot = saved;
    } finally {
      if (!renamed && own) { try { verifyTemp(); unlinkSync(temp); } catch { /* Never unlink a replacement. */ } }
      close(fd); close(dir);
    }
  }
  lock(): { verify(): void; release(): void } {
    if (!this.dirs.length) fail();
    this.verify();
    const path = resolve(this.directory, SKILL_LOCK_FILENAME);
    let fd: number;
    try { fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); }
    catch (e) { if ((e as NodeJS.ErrnoException).code === "EEXIST") fail("busy"); throw e; }
    const own = fstatSync(fd);
    const verify = () => {
      this.verify(); const current = lstatSync(path);
      if (!current.isFile() || current.nlink !== 1 || !sameMemoryFile(current, own)) fail();
    };
    const release = () => { try { verify(); unlinkSync(path); } catch { /* Conservative ownership check. */ } };
    try { verify(); writeFileSync(fd, JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }) + "\n"); fsyncSync(fd); }
    catch (e) { release(); throw e; }
    finally { close(fd); }
    return { verify, release };
  }
}

function checkSkillPath(options: SkillOptions, path: string): string {
  const canonical = canonicalPath(path), roots = options.allowedRoots.map(canonicalPath);
  const lexicalRoots = [...options.allowedRoots.map(root => resolve(root)), ...roots];
  const states = protectedStatePaths(options.stateFile);
  const blocked = (p: string) => isSensitivePath(p) || isProtectedStatePath(p, states) || states.some(state => within(state, p));
  if (!lexicalRoots.some(root => within(path, root)) || !roots.some(root => within(canonical, root)) ||
    blocked(path) || blocked(canonical)) fail("skill_unavailable");
  return canonical;
}

function skillDirChain(options: SkillOptions, name: string): string[] {
  const cwd = resolve(options.defaultCwd);
  return [cwd, resolve(cwd, ".agents"), resolve(cwd, ".agents", "skills"), resolve(cwd, ".agents", "skills", name)];
}

type DirSnap = Array<{ path: string; canonical: string; stat: Stats; ancestor?: boolean }>;
function verifySkillDirs(options: SkillOptions, dirs: DirSnap): void {
  for (const { path, canonical, stat, ancestor } of dirs) {
    const after = lstatSync(path);
    if ((ancestor ? (!after.isDirectory() && !after.isSymbolicLink()) : (!after.isDirectory() || after.isSymbolicLink())) ||
      after.dev !== stat.dev || after.ino !== stat.ino ||
      (ancestor ? realpathSync(path) : checkSkillPath(options, path)) !== canonical) fail("skill_unavailable");
  }
}

function inspectSkillDirs(options: SkillOptions, name: string, create: boolean): { dirs: DirSnap; complete: boolean } {
  const paths = skillDirChain(options, name);
  for (const p of paths) checkSkillPath(options, p);
  // Pin ancestors too (including platform aliases such as macOS /var -> /private/var).
  // Symlinks inside the managed cwd/.agents/skills chain are always forbidden.
  const dirs: DirSnap = [];
  for (let p = dirname(paths[0]!);; p = dirname(p)) {
    dirs.push({ path: p, canonical: realpathSync(p), stat: lstatSync(p), ancestor: true });
    if (dirname(p) === p) break;
  }
  for (const p of paths) {
    verifySkillDirs(options, dirs);
    if (create) {
      try { mkdirSync(p, { mode: 0o700 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    }
    let stat: Stats;
    try { stat = lstatSync(p); } catch (error) { if (!create && isMissing(error)) return { dirs, complete: false }; throw error; }
    const canonical = checkSkillPath(options, p);
    if (!stat.isDirectory() || stat.isSymbolicLink()) fail("skill_unavailable");
    dirs.push({ path: p, canonical, stat });
  }
  verifySkillDirs(options, dirs);
  return { dirs, complete: true };
}

type DiskSkill = { kind: "missing" } | { kind: "ok"; data: Buffer; text: string; hash: string; stat: Stats };
function readDiskSkill(options: SkillOptions, name: string): DiskSkill {
  let fd: number | undefined;
  try {
    const { dirs, complete } = inspectSkillDirs(options, name, false);
    const filePath = resolve(options.defaultCwd, ".agents", "skills", name, SKILL_FILENAME);
    checkSkillPath(options, filePath);
    if (!complete) return { kind: "missing" };
    let before: Stats;
    try { before = lstatSync(filePath); } catch (error) { if (isMissing(error)) return { kind: "missing" }; throw error; }
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1) fail("skill_unavailable");
    fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd), after = lstatSync(filePath);
    verifySkillDirs(options, dirs);
    if (!stat.isFile() || stat.nlink !== 1 || after.nlink !== 1 || stat.size > MAX_SKILL_FILE_BYTES || !(stat.mode & 0o444) ||
      !sameMemoryFile(stat, before) || !after.isFile() || after.isSymbolicLink() || !sameMemoryFile(stat, after) ||
      realpathSync(filePath) !== checkSkillPath(options, filePath)) fail("skill_unavailable");
    const data = readFdBounded(fd, MAX_SKILL_FILE_BYTES);
    if (data.includes(0)) fail("skill_unavailable");
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
    const final = fstatSync(fd), current = lstatSync(filePath);
    if (!current.isFile() || current.nlink !== 1 || final.nlink !== 1 || !sameMemoryFile(stat, current) ||
      data.length !== stat.size || final.size !== stat.size || final.mtimeMs !== stat.mtimeMs || final.ctimeMs !== stat.ctimeMs ||
      current.size !== final.size || current.mtimeMs !== final.mtimeMs || current.ctimeMs !== final.ctimeMs) fail("skill_unavailable");
    verifySkillDirs(options, dirs);
    return { kind: "ok", data, text, hash: hash(data), stat: final };
  } catch (e) {
    if (e instanceof SkillProposalError) throw e;
    fail("skill_unavailable");
  } finally { close(fd); }
}

function validateSkillContent(name: string, content: string, options: { allowRawLineEndings?: boolean } = {}): void {
  if (!content.trim() || !content.isWellFormed() || content.includes("\0")) fail("invalid_input");
  if (Buffer.byteLength(content, "utf8") > MAX_SKILL_BYTES) fail("invalid_input");
  const checkText = options.allowRawLineEndings ? normalizeSkillText(content) : content;
  if (hasUnsafeDisplayControl(checkText)) fail("unsafe_proposal");
  const fm = parseSkillFrontmatter(checkText);
  if (!fm.valid || fm.name !== name) fail("invalid_input");
  if (scanMemory(checkText).length) fail("unsafe_proposal");
}

interface SkillDiskWriteSpec {
  name: string;
  action: SkillProposalAction;
  baseSkillHash: string;
  content?: string;
  diffSummary?: string;
  allowRawLineEndings?: boolean;
}

interface AppliedSkillSnapshot {
  beforeText?: string;
  beforeHash: string;
  afterText?: string;
  afterHash: string;
}

function applySkillToDisk(
  options: SkillOptions,
  spec: SkillDiskWriteSpec,
  beforeCommit: () => void,
  committed: () => void,
): AppliedSkillSnapshot {
  const { name, action, baseSkillHash, content } = spec;
  if (action !== "delete") {
    if (content === undefined) fail("invalid_input");
    validateSkillContent(name, content, { allowRawLineEndings: spec.allowRawLineEndings });
  }
  const filePath = resolve(options.defaultCwd, ".agents", "skills", name, SKILL_FILENAME);
  checkSkillPath(options, filePath);

  if (action === "delete") {
    const current = readDiskSkill(options, name);
    if (current.kind === "missing" || current.hash !== baseSkillHash) fail("conflict");
    const { dirs } = inspectSkillDirs(options, name, false);
    const skillDir = dirs.at(-1)!.path;
    let dirFd: number | undefined;
    try {
      dirFd = openSync(skillDir, constants.O_RDONLY | constants.O_NOFOLLOW);
      if (!sameMemoryFile(fstatSync(dirFd), dirs.at(-1)!.stat)) fail("skill_unavailable");
      beforeCommit();
      const latest = readDiskSkill(options, name);
      if (latest.kind !== "ok" || latest.hash !== baseSkillHash || !sameMemoryFile(latest.stat, current.stat)) fail("conflict");
      verifySkillDirs(options, dirs);
      unlinkSync(filePath);
      committed();
      fsyncSync(dirFd);
      verifySkillDirs(options, dirs);
      if (optionalMemoryStat(filePath)) fail("skill_unavailable");
      let removedDirectory = false;
      try { rmdirSync(skillDir); removedDirectory = true; }
      catch (e) {
        // Safety/identity errors must never be swallowed as optional cleanup failures.
        if (!["ENOTEMPTY", "EEXIST"].includes((e as NodeJS.ErrnoException).code ?? "")) throw e;
      }
      verifySkillDirs(options, removedDirectory ? dirs.slice(0, -1) : dirs);
      if (optionalMemoryStat(filePath)) fail("skill_unavailable");
      return { beforeText: latest.text, beforeHash: latest.hash, afterHash: "missing" };
    } catch (e) {
      if (e instanceof SkillProposalError || e instanceof SkillLedgerError) throw e;
      return fail("skill_unavailable");
    } finally { close(dirFd); }
  }

  const current = readDiskSkill(options, name);
  if (action === "create") {
    if (current.kind !== "missing") fail("conflict");
  } else {
    if (current.kind !== "ok" || current.hash !== baseSkillHash) fail("conflict");
    if (spec.diffSummary !== undefined && buildSkillDiff(normalizeSkillText(current.text), content!) !== spec.diffSummary) fail();
  }

  const { dirs } = inspectSkillDirs(options, name, true);
  const skillDir = dirs.at(-1)!.path;
  const temp = resolve(skillDir, `.${SKILL_FILENAME}.tmp-${randomUUID()}`);
  checkSkillPath(options, temp);
  // Write exactly the approved or snapshot bytes.
  const payload = content!;
  let fd: number | undefined, dirFd: number | undefined, own: Stats | undefined, renamed = false;
  const verifyTemp = () => {
    verifySkillDirs(options, dirs);
    const stat = lstatSync(temp);
    if (!own || !stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || !sameMemoryFile(stat, own) || fstatSync(fd!).nlink !== 1) fail("skill_unavailable");
  };
  const verifyStagedContent = () => {
    verifyTemp();
    verifyStagedFile(temp, own!, Buffer.from(payload, "utf8"), MAX_SKILL_BYTES, "skill_unavailable");
    verifyTemp();
  };
  try {
    dirFd = openSync(skillDir, constants.O_RDONLY | constants.O_NOFOLLOW);
    if (!sameMemoryFile(fstatSync(dirFd), dirs.at(-1)!.stat)) fail("skill_unavailable");
    fd = openSync(temp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
    own = fstatSync(fd);
    verifyTemp();
    writeFileSync(fd, payload, "utf8");
    fsyncSync(fd);
    verifyTemp();
    // Re-check both the target and the original directory/temp identities immediately before commit.
    beforeCommit();
    const latest = readDiskSkill(options, name);
    if (action === "create" ? latest.kind !== "missing" : latest.kind !== "ok" || latest.hash !== baseSkillHash ||
      current.kind !== "ok" || !sameMemoryFile(latest.stat, current.stat)) fail("conflict");
    verifyStagedContent();
    renameSync(temp, filePath);
    renamed = true;
    committed();
    fsyncSync(dirFd);
    verifySkillDirs(options, dirs);
    const applied = readDiskSkill(options, name);
    if (applied.kind !== "ok" || !sameMemoryFile(applied.stat, own) || applied.hash !== hash(payload)) fail("skill_unavailable");
    if (action === "create") {
      return { beforeHash: "missing", afterText: applied.text, afterHash: applied.hash };
    }
    if (latest.kind !== "ok") fail("skill_unavailable");
    return { beforeText: latest.text, beforeHash: latest.hash, afterText: applied.text, afterHash: applied.hash };
  } catch (e) {
    if (e instanceof SkillProposalError || e instanceof SkillLedgerError) throw e;
    return fail("skill_unavailable");
  } finally {
    if (!renamed && own) { try { verifyTemp(); unlinkSync(temp); } catch { /* Never unlink a replacement. */ } }
    close(fd); close(dirFd);
  }
}

function checkedStore(raw: unknown): Store {
  const store = storeSchema.parse(raw === undefined ? { version: 1, proposals: [] } : raw);
  const ids = new Set<string>();
  for (const p of store.proposals) {
    if (ids.has(p.proposalId) || p.digest !== skillProposalDigest(p) ||
      Date.parse(p.expiresAt) - Date.parse(p.createdAt) !== SKILL_PROPOSAL_TTL_MS ||
      (p.action === "create" && (p.baseSkillHash !== "missing" || p.content === undefined)) ||
      (p.action === "update" && (p.baseSkillHash === "missing" || p.content === undefined)) ||
      (p.action === "delete" && (p.baseSkillHash === "missing" || p.content !== undefined))) fail();
    const { name, action, baseSkillHash, content, rationale } = p;
    if (p.proposalId !== makeProposalId({ name, action, baseSkillHash, ...(content !== undefined ? { content } : {}), rationale }) ||
      !rationale.isWellFormed() || skillProposalHasUnsafeControl(p) || scanMemory(rationale).length ||
      (p.diffSummary !== undefined && (!p.diffSummary.isWellFormed() || scanMemory(p.diffSummary).length)) ||
      (p.previousPreview !== undefined && (!p.previousPreview.isWellFormed() || scanMemory(p.previousPreview).length)) ||
      (action === "create" && (p.diffSummary !== undefined || p.previousPreview !== undefined)) ||
      (action === "update" && (!p.diffSummary || p.previousPreview !== undefined)) ||
      (action === "delete" && (p.previousPreview === undefined || p.diffSummary !== undefined || hash(p.previousPreview) !== baseSkillHash))) fail();
    if (content !== undefined) { try { validateSkillContent(name, content); } catch { fail(); } }
    ids.add(p.proposalId);
  }
  return store;
}

const effective = (p: SkillProposal, now: number): SkillProposal =>
  p.status === "pending" && Date.parse(p.expiresAt) <= now ? { ...p, status: "expired" } : p;

function oldestEvictable(proposals: SkillProposal[], now: number, exclude?: string): number {
  let index = -1;
  for (let i = 0; i < proposals.length; i++) {
    const p = proposals[i]!;
    if (p.proposalId !== exclude && effective(p, now).status !== "pending" &&
      (index < 0 || p.createdAt < proposals[index]!.createdAt)) index = i;
  }
  return index;
}

function fitStoreByteBudget(store: Store, now: number, exclude: string): void {
  // Both approved and rejected are one byte longer than pending. Reserve that byte
  // at admission, so a full store can still resolve every live proposal safely.
  const bytes = () => Buffer.byteLength(JSON.stringify(store) + "\n") + store.proposals.filter(p => p.status === "pending").length;
  while (bytes() > MAX_SKILL_PROPOSALS_BYTES) {
    const index = oldestEvictable(store.proposals, now, exclude);
    if (index < 0) fail("state_budget");
    store.proposals.splice(index, 1);
  }
}

export class SkillProposalService {
  private degraded = false;
  private ledgerDegraded = false;
  constructor(
    readonly options: SkillOptions,
    private deps: {
      now?: () => Date;
      beforeDiskCommit?: () => void;
      afterDiskApply?: () => void;
      onLedgerError?: () => void;
      afterRollbackDiskApply?: () => void;
    } = {},
  ) {}
  private now(): Date { return this.deps.now?.() ?? new Date(); }
  private failure(e: unknown): Extract<SkillProposalResult, { kind: "error" }> {
    const r = errorResult(e);
    if (["state_invalid", "approval_uncertain"].includes(r.error)) this.degraded = true;
    return { ...r, ...(this.degraded ? { readOnly: true } : {}) };
  }
  private currentSkillHash(name: string): string | undefined {
    try {
      const disk = readDiskSkill(this.options, name);
      return disk.kind === "missing" ? "missing" : disk.hash;
    } catch {
      return undefined;
    }
  }
  private canRestoreEntry(entry: SkillLedgerEntry, blobs: Readonly<Record<string, string>>): boolean {
    if (entry.beforeHash === "missing") return entry.afterHash !== "missing";
    if (!Object.hasOwn(blobs, entry.beforeHash)) return false;
    const content = blobs[entry.beforeHash]!;
    if (hash(Buffer.from(content, "utf8")) !== entry.beforeHash) return false;
    try {
      validateSkillContent(entry.name, content, { allowRawLineEndings: true });
      return true;
    } catch {
      return false;
    }
  }
  private toLedgerEntryView(
    entry: SkillLedgerEntry,
    blobs: Readonly<Record<string, string>>,
    includePreviews: boolean,
    readOnly: boolean,
    diskHashCache?: Map<string, string | undefined>,
  ): SkillLedgerEntryView {
    let diskHash: string | undefined;
    if (diskHashCache) {
      if (diskHashCache.has(entry.name)) diskHash = diskHashCache.get(entry.name);
      else {
        diskHash = this.currentSkillHash(entry.name);
        diskHashCache.set(entry.name, diskHash);
      }
    } else {
      diskHash = this.currentSkillHash(entry.name);
    }
    const canRollback = !readOnly && diskHash !== undefined && diskHash === entry.afterHash && this.canRestoreEntry(entry, blobs);
    if (!includePreviews) return { ...entry, canRollback };
    const beforePreview = entry.beforeHash !== "missing" ? blobs[entry.beforeHash] : undefined;
    const afterPreview = entry.afterHash !== "missing" ? blobs[entry.afterHash] : undefined;
    const diffSummary = beforePreview !== undefined && afterPreview !== undefined
      ? buildSkillDiff(normalizeSkillText(beforePreview), normalizeSkillText(afterPreview))
      : undefined;
    return {
      ...entry,
      ...(diffSummary !== undefined ? { diffSummary } : {}),
      ...(beforePreview !== undefined ? { beforePreview } : {}),
      ...(afterPreview !== undefined ? { afterPreview } : {}),
      canRollback,
    };
  }
  private open() {
    if (this.degraded) fail();
    const files = new SkillProposalFiles(this.options, true), lock = files.lock();
    try {
      const store = checkedStore(files.load());
      return { files, lock, store };
    } catch (e) { lock.release(); throw e; }
  }
  list(all = false): SkillProposalResult {
    try {
      const files = new SkillProposalFiles(this.options), store = checkedStore(files.load());
      const now = this.now().getTime();
      const proposals = store.proposals.map(p => effective(p, now)).filter(p => all || p.status === "pending");
      const locked = optionalMemoryStat(resolve(files.directory, SKILL_LOCK_FILENAME)) !== undefined;
      return { kind: "ok", proposals, readOnly: this.degraded || locked };
    } catch (e) { return this.failure(e); }
  }
  show(id: string): SkillProposalResult {
    if (!/^[a-f0-9]{64}$/i.test(id)) return errorResult(new SkillProposalError("missing"));
    const normalized = id.toLowerCase();
    const result = this.list(true);
    if (result.kind === "error") return result;
    const proposal = result.proposals!.find(p => p.proposalId === normalized);
    return proposal ? { kind: "ok", proposal, readOnly: result.readOnly } : errorResult(new SkillProposalError("missing"));
  }
  propose(rawInput: unknown): SkillProposalResult {
    let active: ReturnType<SkillProposalService["open"]> | undefined;
    try {
      const parsed = inputSchema.safeParse(rawInput);
      if (!parsed.success) fail("invalid_input");
      const { name, action, rationale } = parsed.data;
      if (!rationale.isWellFormed() || rationale.includes("\0") || hasUnsafeDisplayControl(rationale) || scanMemory(rationale).length) fail("unsafe_proposal");
      let content: string | undefined;
      if (action === "delete") {
        if (parsed.data.content !== undefined) fail("invalid_input");
      } else {
        if (parsed.data.content === undefined) fail("invalid_input");
        content = normalizeSkillText(parsed.data.content);
        validateSkillContent(name, content);
      }

      active = this.open();
      const { files, lock, store } = active;
      const disk = readDiskSkill(this.options, name);
      let baseSkillHash: string;
      let diffSummary: string | undefined, previousPreview: string | undefined;

      if (action === "create") {
        if (disk.kind !== "missing") fail("already_exists");
        baseSkillHash = "missing";
      } else if (action === "update") {
        if (disk.kind !== "ok") fail("missing");
        baseSkillHash = disk.hash;
        if (cleanMemoryText(content!) === cleanMemoryText(disk.text)) fail("invalid_input");
        // Never silently redact or truncate the source of an approval preview.
        const previous = normalizeSkillText(disk.text);
        if (hasUnsafeDisplayControl(previous) || scanMemory(previous).length) fail("unsafe_proposal");
        diffSummary = buildSkillDiff(previous, content!);
      } else {
        if (disk.kind !== "ok") fail("missing");
        baseSkillHash = disk.hash;
        const previous = normalizeSkillText(disk.text);
        if (hasUnsafeDisplayControl(previous) || scanMemory(previous).length) fail("unsafe_proposal");
        previousPreview = disk.text;
      }

      const now = this.now(), nowMs = now.getTime();
      const material = { name, action, baseSkillHash, ...(content !== undefined ? { content } : {}), rationale };
      const proposalId = makeProposalId(material);
      const existing = store.proposals.find(p => p.proposalId === proposalId);
      if (existing) {
        const status = effective(existing, nowMs).status;
        if (status !== "pending") fail(status === "expired" ? "expired" : "not_pending");
        return { kind: "ok", proposal: existing, deduplicated: true };
      }

      const createdAt = now.toISOString(), expiresAt = new Date(nowMs + SKILL_PROPOSAL_TTL_MS).toISOString();
      const unsigned: Omit<SkillProposal, "digest"> = {
        proposalId, name, action, rationale,
        ...(content !== undefined ? { content } : {}),
        ...(diffSummary !== undefined ? { diffSummary } : {}),
        ...(previousPreview !== undefined ? { previousPreview } : {}),
        baseSkillHash, status: "pending", createdAt, expiresAt,
      };
      const proposal: SkillProposal = { ...unsigned, digest: skillProposalDigest(unsigned) };

      // Prune oldest non-pending entries first if at cap; never silently drop live pending proposals.
      if (store.proposals.length >= MAX_SKILL_PROPOSALS) {
        const idx = oldestEvictable(store.proposals, nowMs);
        if (idx < 0) fail("state_budget");
        store.proposals.splice(idx, 1);
      }
      store.proposals.push(proposal);
      checkedStore(store);
      // Never evict a live pending entry; retain room for its eventual decision.
      fitStoreByteBudget(store, nowMs, proposalId);
      lock.verify();
      files.save(store);
      return { kind: "ok", proposal };
    } catch (e) { return this.failure(e); }
    finally { active?.lock.release(); }
  }
  approve(id: string, digest: string): SkillProposalResult {
    if (!/^[a-f0-9]{64}$/i.test(id)) return errorResult(new SkillProposalError("missing"));
    if (!/^[a-f0-9]{64}$/i.test(digest)) return errorResult(new SkillProposalError("digest_mismatch"));
    const normalizedId = id.toLowerCase(), normalizedDigest = digest.toLowerCase();
    let written = false, uncertain = false;
    let active: ReturnType<SkillProposalService["open"]> | undefined;
    try {
      active = this.open();
      const { files, lock, store } = active;
      const idx = store.proposals.findIndex(p => p.proposalId === normalizedId);
      if (idx < 0) fail("missing");
      const proposal = store.proposals[idx]!;
      if (proposal.digest !== normalizedDigest) fail("digest_mismatch");
      if (skillProposalHasUnsafeControl(proposal)) fail("unsafe_proposal");
      const current = effective(proposal, this.now().getTime());
      if (current.status === "expired") fail("expired");
      if (current.status !== "pending") fail("not_pending");

      const approved: SkillProposal = { ...proposal, status: "approved" };
      store.proposals[idx] = approved;
      // Predictable budget failures must happen BEFORE changing SKILL.md.
      fitStoreByteBudget(store, this.now().getTime(), proposal.proposalId);
      lock.verify();
      const applied = applySkillToDisk(this.options, proposal, () => { this.deps.beforeDiskCommit?.(); lock.verify(); files.assertUnchanged(); }, () => { written = true; });
      this.deps.afterDiskApply?.();
      try { lock.verify(); files.save(store); }
      catch { fail("approval_uncertain"); }
      try {
        lock.verify();
        const ledgerFiles = new SkillLedgerFiles(this.options, true);
        const ledgerStore = checkedLedgerStore(ledgerFiles.load());
        const ledgerEntry = makeSkillLedgerEntry({
          name: proposal.name,
          kind: proposal.action,
          sourceId: proposal.proposalId,
          rationale: proposal.rationale,
          beforeHash: applied.beforeHash,
          afterHash: applied.afterHash,
          recordedAt: this.now().toISOString(),
        });
        const newBlobs: Record<string, string> = {};
        if (applied.beforeText !== undefined && applied.beforeHash !== "missing") {
          newBlobs[applied.beforeHash] = applied.beforeText;
        }
        if (applied.afterText !== undefined && applied.afterHash !== "missing") {
          newBlobs[applied.afterHash] = applied.afterText;
        }
        const nextLedger = appendLedgerEntry(ledgerStore, ledgerEntry, newBlobs);
        lock.verify();
        ledgerFiles.save(nextLedger);
      } catch {
        this.deps.onLedgerError?.();
      }
      return { kind: "ok", proposal: approved };
    } catch (e) {
      uncertain = written;
      return this.failure(written ? new SkillProposalError("approval_uncertain") : e);
    } finally {
      // An uncertain transaction remains blocked across service/process restarts.
      // Never take this lock over by TTL; an operator must inspect disk and state.
      if (!uncertain) active?.lock.release();
    }
  }
  reject(id: string, expectedDigest?: string): SkillProposalResult {
    if (!/^[a-f0-9]{64}$/i.test(id)) return errorResult(new SkillProposalError("missing"));
    if (expectedDigest !== undefined && !/^[a-f0-9]{64}$/i.test(expectedDigest)) return errorResult(new SkillProposalError("digest_mismatch"));
    const normalizedId = id.toLowerCase(), normalizedDigest = expectedDigest?.toLowerCase();
    let active: ReturnType<SkillProposalService["open"]> | undefined;
    try {
      active = this.open();
      const { files, lock, store } = active;
      const idx = store.proposals.findIndex(p => p.proposalId === normalizedId);
      if (idx < 0) fail("missing");
      const proposal = store.proposals[idx]!;
      if (normalizedDigest && proposal.digest !== normalizedDigest) fail("digest_mismatch");
      const current = effective(proposal, this.now().getTime());
      if (current.status === "expired") fail("expired");
      if (current.status !== "pending") fail("not_pending");
      const rejected: SkillProposal = { ...proposal, status: "rejected" };
      store.proposals[idx] = rejected;
      fitStoreByteBudget(store, this.now().getTime(), proposal.proposalId);
      lock.verify();
      files.save(store);
      return { kind: "ok", proposal: rejected };
    } catch (e) { return this.failure(e); }
    finally { active?.lock.release(); }
  }
  history(name?: string, limit = 20): SkillProposalResult {
    if (name !== undefined && !SKILL_NAME_PATTERN.test(name)) {
      return errorResult(new SkillProposalError("invalid_input"));
    }
    try {
      const ledgerFiles = new SkillLedgerFiles(this.options);
      const store = checkedLedgerStore(ledgerFiles.load());
      const locked = optionalMemoryStat(resolve(ledgerFiles.directory, SKILL_LOCK_FILENAME)) !== undefined;
      const readOnly = this.degraded || this.ledgerDegraded || locked;
      const safeLimit = Number.isFinite(limit) ? Math.min(Math.max(1, Math.trunc(limit)), 50) : 20;
      const filtered = (name !== undefined ? store.entries.filter(e => e.name === name) : store.entries)
        .slice()
        .reverse()
        .slice(0, safeLimit);
      const diskHashCache = new Map<string, string | undefined>();
      const entries = filtered.map(e => this.toLedgerEntryView(e, store.blobs, false, readOnly, diskHashCache));
      return { kind: "ok", entries, readOnly };
    } catch {
      this.ledgerDegraded = true;
      this.deps.onLedgerError?.();
      return { ...errorResult(new SkillProposalError("state_invalid")), readOnly: true };
    }
  }
  showHistory(entryId: string): SkillProposalResult {
    if (!/^[a-f0-9]{64}$/i.test(entryId)) return errorResult(new SkillProposalError("missing"));
    const normalized = entryId.toLowerCase();
    try {
      const ledgerFiles = new SkillLedgerFiles(this.options);
      const store = checkedLedgerStore(ledgerFiles.load());
      const locked = optionalMemoryStat(resolve(ledgerFiles.directory, SKILL_LOCK_FILENAME)) !== undefined;
      const readOnly = this.degraded || this.ledgerDegraded || locked;
      const found = store.entries.find(e => e.entryId === normalized);
      if (!found) return errorResult(new SkillProposalError("missing"));
      return { kind: "ok", entry: this.toLedgerEntryView(found, store.blobs, true, readOnly), readOnly };
    } catch {
      this.ledgerDegraded = true;
      this.deps.onLedgerError?.();
      return { ...errorResult(new SkillProposalError("state_invalid")), readOnly: true };
    }
  }
  rollback(entryId: string, expectedDigest: string): SkillProposalResult {
    if (!/^[a-f0-9]{64}$/i.test(entryId)) return errorResult(new SkillProposalError("missing"));
    if (!/^[a-f0-9]{64}$/i.test(expectedDigest)) return errorResult(new SkillProposalError("digest_mismatch"));
    const normalizedId = entryId.toLowerCase(), normalizedDigest = expectedDigest.toLowerCase();
    let written = false, uncertain = false;
    let lock: { verify(): void; release(): void } | undefined;
    try {
      if (this.degraded || this.ledgerDegraded) fail();
      const proposalFiles = new SkillProposalFiles(this.options, true);
      lock = proposalFiles.lock();
      let ledgerFiles: SkillLedgerFiles;
      let ledgerStore: ReturnType<typeof checkedLedgerStore>;
      try {
        ledgerFiles = new SkillLedgerFiles(this.options, true);
        ledgerStore = checkedLedgerStore(ledgerFiles.load());
      } catch {
        this.ledgerDegraded = true;
        this.deps.onLedgerError?.();
        fail("state_invalid");
      }
      const entry = ledgerStore.entries.find(e => e.entryId === normalizedId);
      if (!entry) fail("missing");
      if (entry.digest !== normalizedDigest) fail("digest_mismatch");
      if (ledgerEntryHasUnsafeControl(entry, ledgerStore.blobs)) fail("unsafe_proposal");

      let diskSpec: SkillDiskWriteSpec;
      if (entry.beforeHash === "missing") {
        if (entry.afterHash === "missing") fail("state_invalid");
        diskSpec = { name: entry.name, action: "delete", baseSkillHash: entry.afterHash };
      } else {
        if (!Object.hasOwn(ledgerStore.blobs, entry.beforeHash)) fail("state_invalid");
        const targetContent = ledgerStore.blobs[entry.beforeHash]!;
        if (hash(Buffer.from(targetContent, "utf8")) !== entry.beforeHash) fail("state_invalid");
        validateSkillContent(entry.name, targetContent, { allowRawLineEndings: true });
        diskSpec = {
          name: entry.name,
          action: entry.afterHash === "missing" ? "create" : "update",
          baseSkillHash: entry.afterHash,
          content: targetContent,
          allowRawLineEndings: true,
        };
      }

      const disk = readDiskSkill(this.options, entry.name);
      const currentHash = disk.kind === "missing" ? "missing" : disk.hash;
      if (currentHash !== entry.afterHash) fail("conflict");

      const rollbackEntry = makeSkillLedgerEntry({
        name: entry.name,
        kind: "rollback",
        sourceId: entry.entryId,
        rationale: `Rollback ${entry.entryId.slice(0, 12)}`,
        beforeHash: entry.afterHash,
        afterHash: entry.beforeHash,
        recordedAt: this.now().toISOString(),
      });
      const nextLedger = appendLedgerEntry(ledgerStore, rollbackEntry, {});

      lock.verify();
      ledgerFiles.assertUnchanged();
      const applied = applySkillToDisk(
        this.options,
        diskSpec,
        () => {
          this.deps.beforeDiskCommit?.();
          lock!.verify();
          ledgerFiles.assertUnchanged();
        },
        () => { written = true; },
      );
      if (applied.beforeHash !== entry.afterHash || applied.afterHash !== entry.beforeHash) {
        fail("approval_uncertain");
      }
      this.deps.afterRollbackDiskApply?.();
      try {
        lock.verify();
        ledgerFiles.save(nextLedger);
      } catch {
        this.deps.onLedgerError?.();
        fail("approval_uncertain");
      }
      return { kind: "ok", entry: this.toLedgerEntryView(rollbackEntry, nextLedger.blobs, true, false) };
    } catch (e) {
      uncertain = written;
      if (written) return this.failure(new SkillProposalError("approval_uncertain"));
      const res = errorResult(e);
      if (res.error === "state_invalid") return { ...res, readOnly: true };
      return this.failure(e);
    } finally {
      if (!uncertain) lock?.release();
    }
  }
}
