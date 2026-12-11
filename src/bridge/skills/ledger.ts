import { dirname, resolve } from "node:path";
import { z } from "zod";
import { canonicalPath, within } from "../../config.js";
import { PrivateStateFiles } from "../safe-io.js";
import { scanMemory } from "../memory/memory.js";
import { canonicalReview, hasUnsafeDisplayControl } from "../review/review.js";
import { hash } from "../review/files.js";
import { isValidSkillSupportingPath, supportingPathsUnique, supportingTextSafe } from "./supporting-files.js";
import { MAX_SKILL_FILE_BYTES, SKILL_NAME_PATTERN, type SkillOptions } from "./skills.js";

export const SKILL_LEDGER_FILENAME = "skill-ledger.json";
export const MAX_SKILL_LEDGER_BYTES = 1024 * 1024;
export const MAX_SKILL_LEDGER_ENTRIES = 100;

export type SkillLedgerKind = "create" | "update" | "delete" | "rollback";

const HEX_RE = /^[a-f0-9]{64}$/;
const hex = z.string().regex(HEX_RE);
const timestamp = z.string().refine(s => Number.isFinite(Date.parse(s)) && new Date(s).toISOString() === s);

export const ledgerFileChangeSchema = z.object({
  path: z.string().refine(isValidSkillSupportingPath),
  beforeHash: z.union([hex, z.literal("missing")]),
  afterHash: z.union([hex, z.literal("missing")]),
  beforeExecutable: z.boolean().optional(),
  afterExecutable: z.boolean().optional(),
}).strict();
export type LedgerFileChange = z.infer<typeof ledgerFileChangeSchema>;

const ledgerEntrySchema = z.object({
  entryId: hex,
  name: z.string().regex(SKILL_NAME_PATTERN),
  kind: z.enum(["create", "update", "delete", "rollback"]),
  sourceId: hex,
  rationale: z.string().min(1).max(1000),
  beforeHash: z.union([hex, z.literal("missing")]),
  afterHash: z.union([hex, z.literal("missing")]),
  recordedAt: timestamp,
  files: z.array(ledgerFileChangeSchema).min(1).max(32).optional(),
  digest: hex,
}).strict();

export type SkillLedgerEntry = z.infer<typeof ledgerEntrySchema>;

const ledgerStoreSchema = z.object({
  version: z.literal(1),
  entries: z.array(ledgerEntrySchema).max(MAX_SKILL_LEDGER_ENTRIES),
  blobs: z.record(hex, z.string()),
}).strict();

export type SkillLedgerStore = z.infer<typeof ledgerStoreSchema>;

export interface SkillLedgerEntryInput {
  name: string;
  kind: SkillLedgerKind;
  sourceId: string;
  rationale: string;
  beforeHash: string;
  afterHash: string;
  recordedAt: string;
  files?: LedgerFileChange[];
}

export class SkillLedgerError extends Error {
  constructor(readonly code: string) { super(code); }
}

function fail(code = "state_invalid"): never { throw new SkillLedgerError(code); }

const normalizeSkillText = (text: string): string => text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");

export function skillLedgerEntryId(
  material: Pick<SkillLedgerEntryInput, "name" | "kind" | "sourceId" | "beforeHash" | "afterHash" | "recordedAt" | "files">,
): string {
  return hash(canonicalReview({
    name: material.name,
    kind: material.kind,
    sourceId: material.sourceId,
    beforeHash: material.beforeHash,
    afterHash: material.afterHash,
    recordedAt: material.recordedAt,
    ...(material.files?.length ? { files: material.files } : {}),
  }));
}

export function skillLedgerDigest(entry: Omit<SkillLedgerEntry, "digest"> | SkillLedgerEntry): string {
  const { digest: _digest, ...material } = entry as SkillLedgerEntry;
  return hash(canonicalReview(material));
}

export function makeSkillLedgerEntry(input: SkillLedgerEntryInput): SkillLedgerEntry {
  const sourceId = input.sourceId.toLowerCase();
  const beforeHash = input.beforeHash === "missing" ? "missing" : input.beforeHash.toLowerCase();
  const afterHash = input.afterHash === "missing" ? "missing" : input.afterHash.toLowerCase();
  const files = input.files?.length ? [...input.files].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0) : undefined;
  const entryId = skillLedgerEntryId({
    name: input.name,
    kind: input.kind,
    sourceId,
    beforeHash,
    afterHash,
    recordedAt: input.recordedAt,
    ...(files ? { files } : {}),
  });
  const unsigned: Omit<SkillLedgerEntry, "digest"> = {
    entryId,
    name: input.name,
    kind: input.kind,
    sourceId,
    rationale: input.rationale,
    beforeHash,
    afterHash,
    recordedAt: input.recordedAt,
    ...(files ? { files } : {}),
  };
  return { ...unsigned, digest: skillLedgerDigest(unsigned) };
}

export function ledgerEntryHasUnsafeControl(
  entry: Pick<SkillLedgerEntry, "rationale" | "beforeHash" | "afterHash" | "files">,
  blobs?: Readonly<Record<string, string>>,
): boolean {
  if (hasUnsafeDisplayControl(entry.rationale)) return true;
  if (entry.files?.some(f => hasUnsafeDisplayControl(f.path))) return true;
  if (!blobs) return false;
  for (const f of entry.files ?? []) for (const key of [f.beforeHash, f.afterHash]) {
    if (key !== "missing" && Object.hasOwn(blobs, key) && hasUnsafeDisplayControl(blobs[key]!)) return true;
  }
  for (const key of [entry.beforeHash, entry.afterHash, ...(entry.files ?? []).flatMap(f => [f.beforeHash, f.afterHash])]) {
    if (key !== "missing" && Object.hasOwn(blobs, key) && hasUnsafeDisplayControl(normalizeSkillText(blobs[key]!))) {
      return true;
    }
  }
  return false;
}

export function checkedLedgerStore(raw: unknown): SkillLedgerStore {
  const parsed = ledgerStoreSchema.safeParse(raw === undefined ? { version: 1, entries: [], blobs: {} } : raw);
  if (!parsed.success) fail();
  const store = parsed.data;
  const ids = new Set<string>();
  const referenced = new Set<string>();

  for (const entry of store.entries) {
    if (ids.has(entry.entryId) ||
      entry.entryId !== skillLedgerEntryId(entry) ||
      entry.digest !== skillLedgerDigest(entry) ||
      !entry.rationale.isWellFormed() || entry.rationale.includes("\0") ||
      hasUnsafeDisplayControl(entry.rationale) || scanMemory(entry.rationale).length) fail();

    if (entry.kind === "create" && (entry.beforeHash !== "missing" || entry.afterHash === "missing")) fail();
    if (entry.kind === "update" && (entry.beforeHash === "missing" || entry.afterHash === "missing" || (entry.beforeHash === entry.afterHash && !entry.files?.length))) fail();
    if (entry.kind === "delete" && (entry.beforeHash === "missing" || entry.afterHash !== "missing")) fail();
    if (entry.kind === "rollback" && entry.beforeHash === entry.afterHash && (!entry.files?.length || entry.beforeHash === "missing")) fail();
    if (entry.files) {
      if (!supportingPathsUnique(entry.files.map(f => f.path)) ||
        entry.files.some((f, i) => i > 0 && entry.files![i - 1]!.path >= f.path)) fail();
      for (const f of entry.files) {
        if (f.beforeHash === f.afterHash && (f.beforeHash === "missing" || (f.beforeExecutable ?? false) === (f.afterExecutable ?? false))) fail();
        for (const side of ["before", "after"] as const) {
          const key = f[side === "before" ? "beforeHash" : "afterHash"];
          const mode = f[side === "before" ? "beforeExecutable" : "afterExecutable"];
          if (key === "missing" && mode !== undefined) fail();
          if (f.path.startsWith("references/") && mode === true) fail();
          if (key !== "missing") {
            if (!Object.hasOwn(store.blobs, key) || !supportingTextSafe(store.blobs[key]!)) fail();
            referenced.add(key);
          }
        }
        if (entry.kind === "create" && f.beforeHash !== "missing") fail();
        if (entry.kind === "delete" && f.afterHash !== "missing") fail();
      }
    }

    if (entry.beforeHash !== "missing") {
      if (!Object.hasOwn(store.blobs, entry.beforeHash)) fail();
      referenced.add(entry.beforeHash);
    }
    if (entry.afterHash !== "missing") {
      if (!Object.hasOwn(store.blobs, entry.afterHash)) fail();
      referenced.add(entry.afterHash);
    }
    ids.add(entry.entryId);
  }

  for (const [key, content] of Object.entries(store.blobs)) {
    if (!HEX_RE.test(key) || !referenced.has(key) ||
      !content.isWellFormed() || content.includes("\0") ||
      Buffer.byteLength(content, "utf8") > MAX_SKILL_FILE_BYTES ||
      hash(Buffer.from(content, "utf8")) !== key ||
      hasUnsafeDisplayControl(normalizeSkillText(content)) ||
      scanMemory(normalizeSkillText(content)).length) fail();
  }

  return store;
}

function pruneOrphanBlobs(store: SkillLedgerStore): void {
  const referenced = new Set<string>();
  for (const entry of store.entries) {
    if (entry.beforeHash !== "missing") referenced.add(entry.beforeHash);
    if (entry.afterHash !== "missing") referenced.add(entry.afterHash);
    for (const f of entry.files ?? []) for (const key of [f.beforeHash, f.afterHash]) if (key !== "missing") referenced.add(key);
  }
  for (const key of Object.keys(store.blobs)) {
    if (!referenced.has(key)) delete store.blobs[key];
  }
}

export function fitLedgerBudget(store: SkillLedgerStore, keepEntryId: string): void {
  pruneOrphanBlobs(store);
  while (store.entries.length > MAX_SKILL_LEDGER_ENTRIES ||
    Buffer.byteLength(JSON.stringify(store) + "\n", "utf8") > MAX_SKILL_LEDGER_BYTES) {
    const idx = store.entries.findIndex(e => e.entryId !== keepEntryId);
    if (idx < 0) fail("ledger_budget");
    store.entries.splice(idx, 1);
    pruneOrphanBlobs(store);
  }
}

export function appendLedgerEntry(
  store: SkillLedgerStore,
  entry: SkillLedgerEntry,
  newBlobs: Readonly<Record<string, string>> = {},
): SkillLedgerStore {
  const next: SkillLedgerStore = {
    version: 1,
    entries: [...store.entries, entry],
    blobs: { ...store.blobs },
  };
  for (const [key, content] of Object.entries(newBlobs)) {
    const normalizedKey = key.toLowerCase();
    if (!HEX_RE.test(normalizedKey) || !content.isWellFormed() || content.includes("\0") ||
      Buffer.byteLength(content, "utf8") > MAX_SKILL_FILE_BYTES ||
      hash(Buffer.from(content, "utf8")) !== normalizedKey) fail();
    next.blobs[normalizedKey] = content;
  }
  fitLedgerBudget(next, entry.entryId);
  return checkedLedgerStore(next);
}

export class SkillLedgerFiles {
  private files: PrivateStateFiles;
  readonly directory: string;
  constructor(options: SkillOptions, create = false) {
    this.directory = resolve(dirname(options.stateFile));
    const stateCanonical = canonicalPath(options.stateFile);
    const reserved = ["skills.lock", "skill-proposals.json", SKILL_LEDGER_FILENAME];
    this.files = new PrivateStateFiles({
      directory: this.directory,
      create,
      fail,
      assertDirectorySafe: dir => {
        if (within(canonicalPath(dir), canonicalPath(options.defaultCwd)) ||
          reserved.some(n => canonicalPath(resolve(this.directory, n)) === stateCanonical)) fail();
      },
    });
  }
  private guard<T>(action: () => T): T {
    try { return action(); }
    catch (e) { if (e instanceof SkillLedgerError) throw e; fail(); }
  }
  verify(): void { this.files.verify(); }
  load(): unknown | undefined {
    return this.guard(() => this.files.load(SKILL_LEDGER_FILENAME, MAX_SKILL_LEDGER_BYTES));
  }
  assertUnchanged(): void {
    this.guard(() => this.files.assertUnchanged(SKILL_LEDGER_FILENAME, MAX_SKILL_LEDGER_BYTES));
  }
  save(value: SkillLedgerStore): void {
    this.guard(() => this.files.save(SKILL_LEDGER_FILENAME, value, {
      maxBytes: MAX_SKILL_LEDGER_BYTES,
      budgetCode: "ledger_budget",
      verifyStaged: true,
      verifySaved: true,
    }));
  }
}
