import { mkdirSync, renameSync, unlinkSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { z } from "zod";
import { canonicalPath, within } from "../../core/paths.js";
import { hash } from "../../core/canonical-hash.js";
import { editCandidates } from "../../core/edit-candidates.js";
import { TOPIC_SOFT_HINT_BYTES } from "../../core/memory-budget.js";
import { withFileLock, LockError } from "../../core/file-lock.js";
import { fsyncDirectory, isMissing, optionalStat, sameNode, writeFileAtomic } from "../../core/safe-fs.js";
import { checkedHistoryRedaction } from "../../core/text-redaction.js";
import { TOPIC_NAME_RE, MAX_MEMORY_BYTES, MAX_MEMORY_FILE_BYTES, memoryLocation, topicLocations, readMemoryFile, scanMemory, truncateMemory,
  type MemoryOptions, type MemoryWarning, type RawMemory } from "./memory.js";
import { createMemoryBackup, readMemoryBackup, type BackupEntry } from "./backups.js";
import { scanDormantTopics, scanTopics, validTopicSlug, type DormantTopicSummary } from "./topics.js";

export { TOPIC_SOFT_HINT_BYTES };

const text = z.string().refine(v => v.isWellFormed() && !v.includes("\0") && Buffer.byteLength(v) <= MAX_MEMORY_FILE_BYTES);
const required = text.min(1);
const operation = [
  z.strictObject({ op: z.literal("add"), text: required }),
  z.strictObject({ op: z.literal("patch"), oldText: required, text }),
  z.strictObject({ op: z.literal("remove"), oldText: required }),
] as const;
const op = z.discriminatedUnion("op", operation);
const target = { expectedVersion: z.string().regex(/^(?:missing|[a-f0-9]{64})$/), topic: z.string().regex(TOPIC_NAME_RE).optional() };
const replaceSchema = z.strictObject({ ...target, text });
const removeSchema = z.strictObject({ expectedVersion: z.string().regex(/^[a-f0-9]{64}$/), topic: z.string().regex(TOPIC_NAME_RE) });
const mergeSchema = z.strictObject({
  sourceTopic: removeSchema.shape.topic, targetTopic: removeSchema.shape.topic,
  sourceExpectedVersion: removeSchema.shape.expectedVersion, targetExpectedVersion: removeSchema.shape.expectedVersion,
  text, sourceDisposition: z.enum(["delete", "sleep"]).default("delete"),
});
export type MemoryTopicInput = z.infer<typeof removeSchema>;
export type MemoryMergeInput = z.input<typeof mergeSchema>;
export interface MemoryMoveResult { kind: "ok"; topic: string; version: string; dormant: boolean }
export interface MemoryMergeResult {
  kind: "ok"; sourceTopic: string; targetTopic: string; sourceDisposition: "delete" | "sleep"; targetVersion: string;
  sourceBackupId?: string; targetBackupId?: string;
}
export interface MemoryPartialMerge extends MemoryFailure {
  partial: true; targetVersion: string; sourceBackupId?: string; targetBackupId?: string;
}
const inputSchema = z.discriminatedUnion("op", [
  operation[0].extend(target), operation[1].extend(target), operation[2].extend(target),
  z.strictObject({ ...target, op: z.literal("batch"), operations: z.array(op).min(1).max(32) }),
]);
export type MemoryWriteInput = z.infer<typeof inputSchema>;
export interface MemoryFailure {
  kind: "error"; error: string; message: string; target?: string; version?: string; candidates?: string[]; warnings?: MemoryWarning[]; stopRetry?: boolean; dormant?: true;
}
export interface MemoryReadResult {
  kind: "ok"; text: string; bytes: number; limit: number; percent: number; truncated: boolean; exists: boolean; version: string; warnings?: MemoryWarning[];
  topic?: string; dormant?: true;
}
export interface MemoryWriteResult {
  kind: "ok"; version: string; bytes: number; limit: number; percent: number; exists: true; topic?: string; backupId?: string;
  hint?: "topic_growing_large";
}
export interface MemoryRemoveResult {
  kind: "ok"; topic: string; deleted: true; previousVersion: string; backupId?: string;
}
export interface MemoryRestoreResult {
  kind: "ok"; dryRun: boolean; target: string; targetPath?: string; topic?: string;
  backup?: BackupEntry; backupVersion?: string; currentExists?: boolean; currentVersion?: string; currentBytes?: number;
  canRestore?: boolean; blockedReason?: string;
  restoredFrom?: string; version?: string; bytes?: number; limit?: number; percent?: number; backupId?: string;
  hint?: MemoryWriteResult["hint"];
}
function failure(error: string, message: string, extra: Partial<MemoryFailure> = {}): MemoryFailure { return { kind: "error", error, message, ...extra }; }
const targetLabel = (topic?: string) => topic ? `memory/${topic}.md` : "MEMORY.md";
function metrics(bytes: number) { return { bytes, limit: MAX_MEMORY_BYTES, percent: Math.round(bytes / MAX_MEMORY_BYTES * 100) }; }
export function memoryRead(options: MemoryOptions, topic?: string, { dormant = false }: { dormant?: boolean } = {}): MemoryReadResult | MemoryFailure {
  if ((topic !== undefined && !validTopicSlug(topic)) || (dormant && !topic))
    return failure("invalid_input", "A dormant read requires a topic. Use a lowercase slug (a-z, 0-9, -, _, max 48 chars).");
  function read(path: string): MemoryReadResult {
    const raw = readMemoryFile(path), warnings = scanMemory(raw.text);
    return { kind: "ok", text: truncateMemory(raw.text), ...metrics(raw.data.length), truncated: raw.data.length > MAX_MEMORY_BYTES,
      exists: raw.exists, version: raw.version, ...(topic ? { topic } : {}), ...(dormant ? { dormant: true } : {}), ...(warnings.length ? { warnings } : {}) };
  }
  if (topic) return withMemoryLock(options, topic, () => read(checkedPath(options, topic, dormant)));
  try { return read(memoryLocation(options)); }
  catch { return failure("unavailable", "Cannot safely read memory."); }
}

function dormantList(options: MemoryOptions) {
  const { topics, total, skipped, truncated, unavailable, conflict } = scanDormantTopics(options);
  if (conflict) return failure("conflict", "A topic exists in both active and dormant memory.");
  if (unavailable) return failure("unavailable", "Cannot safely list dormant topics.");
  return { kind: "ok" as const, topics, total, skipped, truncated };
}

export interface DormantTopicList { kind: "ok"; topics: DormantTopicSummary[]; total: number; skipped: boolean; truncated: boolean }
export function listDormantTopics(options: MemoryOptions): DormantTopicList | MemoryFailure {
  return withMemoryLock(options, undefined, () => dormantList(options));
}

export function memoryList(options: MemoryOptions, includeDormant = false) {
  const list = () => {
    const { topics, total, skipped, truncated, unavailable, conflict } = scanTopics(options);
    if (conflict) return failure("conflict", "A topic exists in both active and dormant memory.");
    if (unavailable) return failure("unavailable", "Cannot safely list topics.");
    const active = { kind: "ok" as const, topics, total, skipped, truncated };
    if (!includeDormant) return active;
    const sleeping = dormantList(options);
    return sleeping.kind === "error" ? sleeping : { ...active, dormant: sleeping.topics, dormantTotal: sleeping.total,
      dormantTruncated: sleeping.truncated, dormantSkipped: sleeping.skipped };
  };
  return includeDormant ? withMemoryLock(options, undefined, list) : list();
}

export function isOverMemoryBudget(nextBytes: number, originalBytes: number): boolean {
  return nextBytes > MAX_MEMORY_BYTES && (originalBytes <= MAX_MEMORY_BYTES || nextBytes >= originalBytes);
}

/** Pure preview shared by manual review and the cooperative writer. No disk side effects. */
export function previewMemoryWrite(original: string, input: MemoryWriteInput): { kind: "ok"; text: string } | MemoryFailure {
  const target = targetLabel(input.topic);
  let text = original;
  for (const op of input.op === "batch" ? input.operations : [input]) {
    if (op.op === "add") text += op.text;
    else {
      const at = text.indexOf(op.oldText);
      if (at < 0 || text.indexOf(op.oldText, at + 1) >= 0) {
        const hint = at < 0 && !input.topic ? " Pass topic if targeting a memory/<slug>.md file;" : "";
        return failure(
          at < 0 ? "no_match" : "multiple_matches",
          `${at < 0 ? `oldText was not found in ${target}.` : `oldText matched multiple times in ${target}.`}${hint} oldText must match exactly once. Candidates are read-only references, not replacements.`,
          // Redaction can collapse lines, and earlier batch operations can move them.
          { target, candidates: editCandidates(checkedHistoryRedaction(text), op.oldText, {
            reason: at < 0 ? "not_found" : "multiple_matches", withLineNumbers: false,
            filterLine: line => !scanMemory(line).includes("injection_pattern"),
          }) },
        );
      }
      text = text.slice(0, at) + (op.op === "patch" ? op.text : "") + text.slice(at + op.oldText.length);
    }
    if (Buffer.byteLength(text) > MAX_MEMORY_FILE_BYTES * 2) return failure("budget", "Intermediate batch exceeds the safety budget.", { target });
  }
  if (!text.isWellFormed()) return failure("invalid_text", "An operation would split a Unicode character.", { target });
  return previewText(text, Buffer.byteLength(original), target);
}
function previewText(text: string, originalBytes: number, target: string): ReturnType<typeof previewMemoryWrite> {
  const warnings = scanMemory(text), bytes = Buffer.byteLength(text);
  if (warnings.length) return failure("unsafe_content", "Memory safety scan rejected the result; sensitive content is not echoed.", { target, warnings });
  if (isOverMemoryBudget(bytes, originalBytes))
    return failure("budget", "Memory must fit 16 KiB; an already oversized file must strictly shrink.", { target });
  return { kind: "ok", text };
}
class TopicStateError extends Error {
  constructor(readonly result: MemoryFailure) { super(result.error); }
}

// Only call under memory.lock. Check the opposite slot even on creates and restores.
function checkedPath(options: MemoryOptions, topic?: string, dormant = false) {
  const active = memoryLocation(options, topic);
  if (!topic) return active;
  const sleeping = topicLocations(options, true)(topic);
  if (optionalStat(sleeping)) {
    const target = targetLabel(topic);
    if (optionalStat(active)) throw new TopicStateError(failure("conflict", "Topic exists in both active and dormant memory.", { target }));
    if (!dormant) throw new TopicStateError(failure("topic_dormant", "Read with dormant: true. Wake this topic before editing or restoring it.", { target, dormant: true }));
  }
  return dormant ? sleeping : active;
}

/** Review already owns memory.lock while revalidating its complete input. */
export function matchesLockedMemory(options: MemoryOptions, topic: string | undefined, version: string) {
  try { return readMemoryFile(checkedPath(options, topic)).version === version; }
  catch { return false; }
}

function memoryError(error: unknown, topic?: string) {
  const target = targetLabel(topic);
  if (error instanceof TopicStateError) return error.result;
  if (error instanceof LockError && error.reason === "occupied") return failure("lock_timeout", "Memory is busy; retry later.", { target });
  if (error instanceof Error && ["file_exists", "file_changed"].includes(error.message))
    return failure("conflict", `Target ${target} changed during write. Read again before retrying.`, { target });
  return failure("unavailable", "Memory or pre-write backup is unavailable.", { target });
}

function withMemoryLock<T>(options: MemoryOptions, topic: string | undefined, run: (verify: () => void) => T): T | MemoryFailure {
  try {
    const dir = dirname(resolve(options.stateFile));
    if (within(canonicalPath(dir), canonicalPath(options.defaultCwd))) throw new Error("invalid_state");
    return withFileLock(resolve(dir, "memory.lock"), lock => run(lock.verify));
  } catch (error) { return memoryError(error, topic); }
}

function lockedFile(options: MemoryOptions, topic: string | undefined, verifyLock: () => void, dormant = false) {
  const path = checkedPath(options, topic, dormant), raw = readMemoryFile(path, true);
  const verify = () => {
    verifyLock();
    if (checkedPath(options, topic, dormant) !== path) throw new Error("file_changed");
  };
  return { path, raw, verify };
}
type LockedFile = ReturnType<typeof lockedFile>;

function publish({ path, raw, verify }: LockedFile, data: Buffer) {
  return writeFileAtomic(path, data, { expectedStat: raw.stat ?? null, maxBytes: MAX_MEMORY_FILE_BYTES, beforePublish: verify });
}

function replace(options: MemoryOptions, topic: string | undefined, prepare: (raw: RawMemory) => ReturnType<typeof previewMemoryWrite>): MemoryWriteResult | MemoryFailure {
  const target = targetLabel(topic);
  return withMemoryLock<MemoryWriteResult | MemoryFailure>(options, topic, verify => {
    const file = lockedFile(options, topic, verify), { raw } = file;
    const preview = prepare(raw);
    if (preview.kind === "error") return { ...preview, target, version: raw.version };
    const data = Buffer.from(preview.text);
    const backupId = raw.data.length > 0 && !raw.data.equals(data) ? createMemoryBackup(options, topic, raw) : undefined;
    const written = publish(file, data);
    if (written.uncertain) return failure("uncertain", "Memory was replaced but durability is uncertain. Read again before retrying.", { target, stopRetry: true });
    return { kind: "ok", exists: true, version: hash(data), ...metrics(data.length), ...(topic ? { topic } : {}),
      ...(topic && data.length > TOPIC_SOFT_HINT_BYTES ? { hint: "topic_growing_large" } : {}), ...(backupId ? { backupId } : {}) };
  });
}

function versionConflict(topic: string | undefined, version: string) {
  const target = targetLabel(topic);
  return failure("conflict", topic
    ? `Target ${target} changed (version mismatch). Read again and review before retrying.`
    : "Target MEMORY.md changed (version mismatch). Pass topic if targeting a memory/<slug>.md file; read again and review before retrying.",
    { target, version });
}

export function memoryWrite(options: MemoryOptions, value: unknown): MemoryWriteResult | MemoryFailure {
  const parsed = inputSchema.safeParse(value);
  if (!parsed.success) return failure("invalid_input", "Use expectedVersion, an optional topic slug and exact add/patch/remove or up to 32 batch operations.");
  const input = parsed.data;
  return replace(options, input.topic, raw => raw.version !== input.expectedVersion
    ? versionConflict(input.topic, raw.version)
    : previewMemoryWrite(raw.text, input));
}

export function memoryReplace(options: MemoryOptions, value: unknown): MemoryWriteResult | MemoryFailure {
  const parsed = replaceSchema.safeParse(value);
  if (!parsed.success) return failure("invalid_input", "Use expectedVersion, an optional topic slug and replacement text.");
  const { topic, expectedVersion, text } = parsed.data;
  return replace(options, topic, raw => raw.version !== expectedVersion
    ? versionConflict(topic, raw.version)
    : previewText(text, raw.data.length, targetLabel(topic)));
}

export function memoryRemove(options: MemoryOptions, value: unknown): MemoryRemoveResult | MemoryFailure {
  const parsed = removeSchema.safeParse(value);
  if (!parsed.success) return failure("invalid_input", "Use a topic slug and the existing file's expectedVersion.");
  const { topic, expectedVersion } = parsed.data;
  return withMemoryLock<MemoryRemoveResult | MemoryFailure>(options, topic, verify => {
    const file = lockedFile(options, topic, verify), { raw } = file;
    if (!raw.stat || raw.version !== expectedVersion) return versionConflict(topic, raw.version);
    const backupId = raw.data.length ? createMemoryBackup(options, topic, raw) : undefined;
    const error = disposeTopic(options, topic, file, "delete");
    return error ?? { kind: "ok", topic, deleted: true, previousVersion: raw.version, ...(backupId ? { backupId } : {}) };
  });
}

function verifyExisting(topic: string, { path, raw, verify }: LockedFile) {
  verify();
  const current = optionalStat(path);
  if (!current) return versionConflict(topic, "missing");
  if (!raw.stat || !sameNode(current, raw.stat) || current.nlink !== 1 ||
      current.size !== raw.stat.size || current.mtimeMs !== raw.stat.mtimeMs || current.ctimeMs !== raw.stat.ctimeMs)
    throw new Error("file_changed");
}

// The caller owns memory.lock and any required backups. Never re-enter a public writer.
function disposeTopic(options: MemoryOptions, topic: string, file: LockedFile, action: "sleep" | "wake" | "delete"): MemoryFailure | undefined {
  const destination = action === "delete" ? undefined : topicLocations(options, action === "sleep")(topic);
  if (destination && action === "sleep") mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
  const changed = verifyExisting(topic, file);
  if (changed) return changed;
  try {
    if (destination) {
      if (optionalStat(destination)) return failure("conflict", "Destination is occupied.", { target: targetLabel(topic) });
      renameSync(file.path, destination);
    } else unlinkSync(file.path);
  } catch (error) { if (isMissing(error)) return versionConflict(topic, "missing"); throw error; }
  try {
    try { if (destination) fsyncDirectory(dirname(destination)); }
    finally { fsyncDirectory(dirname(file.path)); }
  } catch {
    return failure("uncertain", "Memory changed but durability is uncertain. Read again before retrying.", { target: targetLabel(topic), stopRetry: true });
  }
}

function moveTopic(options: MemoryOptions, value: MemoryTopicInput, action: "sleep" | "wake"): MemoryMoveResult | MemoryFailure {
  const parsed = removeSchema.safeParse(value);
  if (!parsed.success) return failure("invalid_input", "Use a topic slug and its expectedVersion.");
  const { topic, expectedVersion } = parsed.data;
  return withMemoryLock<MemoryMoveResult | MemoryFailure>(options, topic, verify => {
    const file = lockedFile(options, topic, verify, action === "wake");
    if (file.raw.version !== expectedVersion) return versionConflict(topic, file.raw.version);
    return disposeTopic(options, topic, file, action) ?? { kind: "ok", topic, version: expectedVersion, dormant: action === "sleep" };
  });
}
export function memorySleepTopic(options: MemoryOptions, input: MemoryTopicInput) { return moveTopic(options, input, "sleep"); }
export function memoryWakeTopic(options: MemoryOptions, input: MemoryTopicInput) { return moveTopic(options, input, "wake"); }

export type MemoryMergeFailure = MemoryPartialMerge | (MemoryFailure & { partial?: false });

export function memoryMergeTopics(options: MemoryOptions, value: MemoryMergeInput): MemoryMergeResult | MemoryMergeFailure {
  const parsed = mergeSchema.safeParse(value);
  if (!parsed.success || parsed.data.sourceTopic === parsed.data.targetTopic)
    return failure("invalid_input", "Use two distinct topics, both versions and the merged text.");
  const { sourceTopic, targetTopic, sourceExpectedVersion, targetExpectedVersion, text, sourceDisposition } = parsed.data;
  return withMemoryLock<MemoryMergeResult | MemoryMergeFailure>(options, targetTopic, verify => {
    const source = lockedFile(options, sourceTopic, verify), target = lockedFile(options, targetTopic, verify);
    if (source.raw.version !== sourceExpectedVersion) return versionConflict(sourceTopic, source.raw.version);
    if (target.raw.version !== targetExpectedVersion) return versionConflict(targetTopic, target.raw.version);
    const preview = previewText(text, 0, targetLabel(targetTopic));
    if (preview.kind === "error") return preview;
    const recovery = {
      ...(source.raw.data.length ? { sourceBackupId: createMemoryBackup(options, sourceTopic, source.raw) } : {}),
      ...(target.raw.data.length ? { targetBackupId: createMemoryBackup(options, targetTopic, target.raw) } : {}),
      targetVersion: hash(text),
    };
    const written = publish({ ...target, verify() {
      const changed = verifyExisting(sourceTopic, source);
      if (changed) throw new TopicStateError(changed);
      const targetChanged = verifyExisting(targetTopic, target);
      if (targetChanged) throw new TopicStateError(targetChanged);
    } }, Buffer.from(text));
    const partial = (reason: MemoryFailure): MemoryPartialMerge => ({ ...reason, ...recovery, partial: true });
    if (written.uncertain) return partial(failure("uncertain", "Target published with uncertain durability; source retained.",
      { target: targetLabel(targetTopic), stopRetry: true }));
    try {
      target.verify();
      const current = readMemoryFile(target.path, true);
      if (current.version !== recovery.targetVersion) return partial(versionConflict(targetTopic, current.version));
      const error = disposeTopic(options, sourceTopic, source, sourceDisposition);
      if (error) return partial(error);
    } catch (error) { return partial(memoryError(error, sourceTopic)); }
    return { kind: "ok", sourceTopic, targetTopic, sourceDisposition, ...recovery };
  });
}

export type MemoryBackupBlockedReason = "budget" | "unsafe_content" | "target_unavailable" | "topic_dormant";
export interface MemoryBackupInspectResult {
  kind: "ok";
  entry: BackupEntry;
  version: string;
  text: string;
  warnings?: MemoryWarning[];
  canDirectRestore: boolean;
  blockedReason?: MemoryBackupBlockedReason;
  currentExists?: boolean;
  currentBytes?: number;
  currentVersion?: string;
}

function restoreBlock(entry: BackupEntry, warnings: MemoryWarning[], current: RawMemory) {
  if (warnings.length) return "unsafe_content";
  if (isOverMemoryBudget(entry.bytes, current.data.length)) return "budget";
}

/** Trusted, authorized hosts only. Returns the full, unredacted snapshot; not for MCP model tools. */
export function inspectMemoryBackup(options: MemoryOptions, id: string): MemoryBackupInspectResult | MemoryFailure {
  const backup = readMemoryBackup(options, id);
  if (backup.kind === "error") return backup;
  const { entry, text, version } = backup, warnings = scanMemory(text);
  const snapshot = { kind: "ok" as const, entry, text, version, ...(warnings.length ? { warnings } : {}) };
  const inspect = (): MemoryBackupInspectResult => {
    const current = readMemoryFile(checkedPath(options, entry.topic), true);
    const blockedReason = restoreBlock(entry, warnings, current);
    return { ...snapshot, currentExists: current.exists, currentBytes: current.data.length, currentVersion: current.version,
      canDirectRestore: !blockedReason, ...(blockedReason ? { blockedReason } : {}) };
  };
  try {
    if (!entry.topic) return inspect();
    const result = withMemoryLock(options, entry.topic, inspect);
    if (result.kind === "ok" || result.error === "conflict") return result;
    return { ...snapshot, canDirectRestore: false, blockedReason: result.error === "topic_dormant" ? "topic_dormant" : "target_unavailable" };
  } catch {
    return { ...snapshot, canDirectRestore: false, blockedReason: "target_unavailable" };
  }
}

export function memoryRestore(options: MemoryOptions, id: string, apply = false): MemoryRestoreResult | MemoryFailure {
  const backup = readMemoryBackup(options, id);
  if (backup.kind === "error") return backup;
  const { topic, target } = backup.entry;
  const check = (raw: RawMemory) => {
    const warnings = scanMemory(backup.text);
    const reason = restoreBlock(backup.entry, warnings, raw);
    if (reason === "unsafe_content") return failure(reason, "Unsafe backup content.", { warnings });
    if (reason === "budget") return failure(reason, "Backup exceeds the 16 KiB memory budget.");
    return { kind: "ok" as const, text: backup.text };
  };
  try {
    const targetPath = memoryLocation(options, topic);
    if (apply) {
      const saved = replace(options, topic, check);
      return saved.kind === "error" ? saved : { ...saved, target, targetPath, restoredFrom: id, dryRun: false };
    }
    const inspect = (): MemoryRestoreResult => {
      const raw = readMemoryFile(checkedPath(options, topic), true), preview = check(raw);
      return { kind: "ok", dryRun: true, topic, target, targetPath, backup: backup.entry, backupVersion: backup.version,
        currentExists: raw.exists, currentVersion: raw.version, currentBytes: raw.data.length, canRestore: preview.kind === "ok",
        ...(preview.kind === "error" ? { blockedReason: preview.error } : {}) };
    };
    return topic ? withMemoryLock(options, topic, inspect) : inspect();
  } catch { return failure("unavailable", "Cannot inspect target memory."); }
}
