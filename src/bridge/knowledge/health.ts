import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { within } from "../../config.js";
import { redactHistory } from "../memory/history.js";
import {
  buildLinkIndex, enumerateKnowledgeFiles, extractMarkdownLinks, formatUtcTimestamp,
  isValidRelativeKnowledgePath, KNOWLEDGE_TOOL_EXCLUDED, normalizeRelPosix, openKnowledgeContext,
  probeInboxDirectory, readSafeUtf8File, resolveLinkTarget, type KnowledgeBaseOptions,
} from "./fs.js";

export interface KnowledgeHealthOptions extends KnowledgeBaseOptions {
  /** Optional internal/test budget overrides (never exposed to MCP tool arguments). */
  limits?: {
    files?: number;
    entries?: number;
    readBytes?: number;
    milliseconds?: number;
    responseBytes?: number;
  };
}
export type KnowledgeHealthCheck = "broken_links" | "orphans" | "frontmatter" | "conflicts" | "stale";

export const ALL_KNOWLEDGE_HEALTH_CHECKS: readonly KnowledgeHealthCheck[] = [
  "broken_links", "orphans", "frontmatter", "conflicts", "stale",
] as const;

export interface KnowledgeHealthInput {
  scope?: string;
  checks?: KnowledgeHealthCheck[];
  staleDays?: number;
  maxBytes?: number;
  includeArchive?: boolean;
  limitPerCheck?: number;
}

export interface KnowledgeBrokenLinkIssue {
  path: string;
  line: number;
  raw: string;
}

export type FrontmatterIssueReason =
  | "unclosed_frontmatter"
  | "invalid_yaml"
  | "non_mapping_root"
  | "duplicate_frontmatter"
  | "empty_tag";

export interface KnowledgeFrontmatterIssue {
  path: string;
  reason: FrontmatterIssueReason;
}

export type ConflictIssueReason = "sync_conflict" | "empty_file" | "oversized_file";

export interface KnowledgeConflictIssue {
  path: string;
  reason: ConflictIssueReason;
  bytes?: number;
}

export interface KnowledgeStaleIssue {
  path: string;
  updatedAt: string;
}

export interface KnowledgeIncompleteNotice {
  incomplete: true;
  message: string;
}

export type KnowledgeHealthResult = { kind: "error"; error: string; message: string } | {
  kind: "ok";
  engine: "rg" | "node";
  scope: string;
  scanned: { markdownFiles: number; allFiles: number; durationMs: number; budgetReached: boolean };
  summary: Partial<Record<KnowledgeHealthCheck, number>>;
  issues: {
    broken_links?: KnowledgeBrokenLinkIssue[];
    orphans?: string[];
    frontmatter?: KnowledgeFrontmatterIssue[];
    conflicts?: KnowledgeConflictIssue[];
    stale?: KnowledgeStaleIssue[];
  };
  truncated: Partial<Record<KnowledgeHealthCheck, boolean>>;
  incomplete?: {
    broken_links?: KnowledgeIncompleteNotice;
    orphans?: KnowledgeIncompleteNotice;
  };
};

export const KNOWLEDGE_HEALTH_LIMITS = {
  files: 10000,
  entries: 20000,
  depth: 12,
  defaultMaxBytes: 512 * 1024,
  minMaxBytes: 65536,
  maxMaxBytes: 20 * 1024 * 1024,
  readBytes: 12 * 1024 * 1024,
  milliseconds: 6000,
  rgBytes: 8 * 1024 * 1024,
  responseBytes: 10 * 1024,
  defaultStaleDays: 90,
  defaultLimitPerCheck: 15,
} as const;

const SYNC_CONFLICT_PATTERN = /(?:\.sync-conflict-|conflicted copy|\bconflict\s+copy\b|\(conflict\b)/i;
const ROOT_ORPHAN_EXEMPT = new Set(["readme.md", "agents.md"]);
const BLOCK_SCALAR_HEADER = /^[|>][+-]?\d*(?:\s+#.*)?$/;
const KEY_LINE_PATTERN = /^(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s?:,[\]{}#&*!|>'"%@`][^:\r\n]*?)):(?:[ \t]+(.*)|[ \t]*)$/;
const FAILURE = (error: string, message: string): KnowledgeHealthResult => ({ kind: "error", error, message });

function isMarkdown(path: string): boolean {
  return path.toLowerCase().endsWith(".md");
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function parseInput(input: unknown): KnowledgeHealthInput | undefined {
  if (input === undefined) return {};
  if (!input || typeof input !== "object" || Array.isArray(input)) return;
  const v = input as Record<string, unknown>;
  if (Object.keys(v).some(k => !["scope", "checks", "staleDays", "maxBytes", "includeArchive", "limitPerCheck"].includes(k))) return;
  if (v.scope !== undefined && (typeof v.scope !== "string" || (v.scope !== "" && !isValidRelativeKnowledgePath(v.scope)))) return;
  let checks: KnowledgeHealthCheck[] | undefined;
  if (v.checks !== undefined) {
    if (!Array.isArray(v.checks) || v.checks.length < 1 || v.checks.length > 5) return;
    const seen = new Set<KnowledgeHealthCheck>();
    for (const item of v.checks) {
      if (typeof item !== "string" || !(ALL_KNOWLEDGE_HEALTH_CHECKS as readonly string[]).includes(item)) return;
      seen.add(item as KnowledgeHealthCheck);
    }
    checks = [...seen];
  }
  if (v.staleDays !== undefined && (typeof v.staleDays !== "number" || !Number.isInteger(v.staleDays) || v.staleDays < 1 || v.staleDays > 3650)) return;
  if (v.maxBytes !== undefined && (typeof v.maxBytes !== "number" || !Number.isInteger(v.maxBytes)
    || v.maxBytes < KNOWLEDGE_HEALTH_LIMITS.minMaxBytes || v.maxBytes > KNOWLEDGE_HEALTH_LIMITS.maxMaxBytes)) return;
  if (v.includeArchive !== undefined && typeof v.includeArchive !== "boolean") return;
  if (v.limitPerCheck !== undefined && (typeof v.limitPerCheck !== "number" || !Number.isInteger(v.limitPerCheck) || v.limitPerCheck < 1 || v.limitPerCheck > 30)) return;
  return {
    scope: v.scope ? v.scope : undefined,
    checks,
    staleDays: v.staleDays as number | undefined,
    maxBytes: v.maxBytes as number | undefined,
    includeArchive: v.includeArchive as boolean | undefined,
    limitPerCheck: v.limitPerCheck as number | undefined,
  };
}

function stripInlineComment(value: string): string {
  let quote: '"' | "'" | undefined;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]!;
    if (quote) {
      if (quote === '"' && ch === "\\" && i + 1 < value.length) { i++; continue; }
      if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === "#" && (i === 0 || value[i - 1] === " " || value[i - 1] === "\t")) {
      return value.slice(0, i).trimEnd();
    }
  }
  return value.trimEnd();
}

function isEmptyTagScalar(raw: string): boolean {
  const cleaned = stripInlineComment(raw).trim();
  if (!cleaned) return true;
  if (cleaned === '""' || cleaned === "''") return true;
  if (cleaned === "null" || cleaned === "~") return true;
  return false;
}

function isTrailingCommentOrSpace(rest: string): boolean {
  const trimmed = rest.trim();
  if (!trimmed) return true;
  return trimmed.startsWith("#") && (rest[0] === " " || rest[0] === "\t");
}

function parseFlowSequence(raw: string): { valid: boolean; items: string[] } {
  const trimmed = raw
    .split(/\r?\n/)
    .map(stripInlineComment)
    .join(" ")
    .trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return { valid: false, items: [] };
  const inner = trimmed.slice(1, -1);
  if (!inner.trim()) return { valid: true, items: [] };
  const items: string[] = [];
  let quote: '"' | "'" | undefined;
  const stack: Array<"]" | "}"> = [];
  let start = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (quote) {
      if (quote === '"' && ch === "\\" && i + 1 < inner.length) { i++; continue; }
      if (quote === "'" && ch === "'" && inner[i + 1] === "'") { i++; continue; }
      if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const prev = i === 0 ? "" : inner[i - 1]!;
      if (i === 0 || prev === " " || prev === "\t" || prev === "[" || prev === "{" || prev === "," || prev === ":") {
        quote = ch;
      }
      continue;
    }
    if (ch === "[" || ch === "{") { stack.push(ch === "[" ? "]" : "}"); continue; }
    if (ch === "]" || ch === "}") {
      if (!stack.length || stack[stack.length - 1] !== ch) return { valid: false, items: [] };
      stack.pop();
      continue;
    }
    if (ch === "," && stack.length === 0) {
      items.push(inner.slice(start, i));
      start = i + 1;
    }
  }
  if (quote || stack.length !== 0) return { valid: false, items: [] };
  const tail = inner.slice(start);
  // In YAML 1.2, a single trailing comma in a non-empty flow sequence (`[a, ]`) is valid and not an empty item.
  if (tail.trim() !== "" || items.length === 0) items.push(tail);
  return { valid: true, items };
}

type FlowScanStatus = "complete" | "unclosed" | "invalid";

interface FlowScanState {
  mode: "quote" | "flow";
  openQuote?: '"' | "'";
  stack: Array<"]" | "}">;
}

function advanceFlowScan(state: FlowScanState, chunk: string, startIdx = 0): FlowScanStatus {
  if (state.mode === "quote") {
    const q = state.openQuote!;
    for (let i = startIdx; i < chunk.length; i++) {
      const ch = chunk[i]!;
      if (q === '"' && ch === "\\" && i + 1 < chunk.length) { i++; continue; }
      if (q === "'" && ch === "'" && chunk[i + 1] === "'") { i++; continue; }
      if (ch === q) {
        state.openQuote = undefined;
        return isTrailingCommentOrSpace(chunk.slice(i + 1)) ? "complete" : "invalid";
      }
    }
    return "unclosed";
  }

  for (let i = startIdx; i < chunk.length; i++) {
    const ch = chunk[i]!;
    if (state.openQuote) {
      if (state.openQuote === '"' && ch === "\\" && i + 1 < chunk.length) { i++; continue; }
      if (state.openQuote === "'" && ch === "'" && chunk[i + 1] === "'") { i++; continue; }
      if (ch === state.openQuote) state.openQuote = undefined;
      continue;
    }
    if (ch === "#" && (i === 0 || chunk[i - 1] === " " || chunk[i - 1] === "\t")) {
      break;
    }
    if (ch === '"' || ch === "'") {
      const prev = i === 0 ? "" : chunk[i - 1]!;
      if (i === 0 || prev === " " || prev === "\t" || prev === "[" || prev === "{" || prev === "," || prev === ":") {
        state.openQuote = ch;
      }
      continue;
    }
    if (ch === "[" || ch === "{") {
      state.stack.push(ch === "[" ? "]" : "}");
      continue;
    }
    if (ch === "]" || ch === "}") {
      if (!state.stack.length || state.stack[state.stack.length - 1] !== ch) return "invalid";
      state.stack.pop();
      if (state.stack.length === 0) {
        return isTrailingCommentOrSpace(chunk.slice(i + 1)) ? "complete" : "invalid";
      }
    }
  }
  return state.stack.length === 0 && !state.openQuote ? "complete" : "unclosed";
}

function startFlowOrQuoteScan(rawVal: string): { status: FlowScanStatus; state?: FlowScanState } {
  const trimmed = rawVal.trim();
  if (!trimmed) return { status: "complete" };
  const first = trimmed[0]!;
  // Plain scalars (not starting with quote or flow opener) may contain literal apostrophes or brackets (e.g. "It's [WIP]").
  if (first !== '"' && first !== "'" && first !== "[" && first !== "{") return { status: "complete" };
  if (first === '"' || first === "'") {
    const state: FlowScanState = { mode: "quote", openQuote: first, stack: [] };
    const status = advanceFlowScan(state, trimmed, 1);
    return { status, ...(status === "unclosed" ? { state } : {}) };
  }
  const state: FlowScanState = { mode: "flow", stack: [] };
  const status = advanceFlowScan(state, trimmed, 0);
  return { status, ...(status === "unclosed" ? { state } : {}) };
}

interface ParsedYamlBlock {
  valid: boolean;
  reason?: Exclude<FrontmatterIssueReason, "unclosed_frontmatter" | "duplicate_frontmatter">;
  hasRootMapping: boolean;
}

function validateYamlMappingBlock(lines: readonly string[]): ParsedYamlBlock {
  let hasContent = false;
  let hasRootMapping = false;
  let blockScalarIndent: number | undefined;
  let activeFlow: FlowScanState | undefined;
  let flowKey: string | undefined;
  let flowBuf = "";

  // Track active indentation frames to catch malformed dedents/indents.
  const indentStack: Array<{ indent: number; kind: "mapping" | "sequence"; key?: string; expectsChild?: boolean }> = [];
  let inTagsBlock = false;
  let tagsKeyIndent = -1;
  let emptyTagFound = false;

  for (let idx = 0; idx < lines.length; idx++) {
    const rawLine = lines[idx]!;
    const trimmed = rawLine.trim();

    if (blockScalarIndent !== undefined) {
      if (!trimmed) continue;
      if (/^\t/.test(rawLine)) {
        // Tabs inside a block scalar are literal content only if indented deeper than the parent key.
        const leadSpaces = rawLine.match(/^ */)![0].length;
        if (leadSpaces <= blockScalarIndent) return { valid: false, reason: "invalid_yaml", hasRootMapping };
        continue;
      }
      const indent = rawLine.match(/^ */)![0].length;
      if (indent > blockScalarIndent) continue;
      blockScalarIndent = undefined;
    }

    if (activeFlow) {
      flowBuf += "\n" + rawLine;
      const status = advanceFlowScan(activeFlow, rawLine, 0);
      if (status === "invalid") return { valid: false, reason: "invalid_yaml", hasRootMapping };
      if (status === "complete") {
        if (flowKey === "tags") {
          const parsed = parseFlowSequence(flowBuf);
          if (!parsed.valid) return { valid: false, reason: "invalid_yaml", hasRootMapping };
          if (parsed.items.some(isEmptyTagScalar)) emptyTagFound = true;
        }
        activeFlow = undefined;
        flowKey = undefined;
        flowBuf = "";
      }
      continue;
    }

    if (!trimmed || trimmed.startsWith("#")) continue;

    // Leading tab indentation is illegal in YAML.
    if (/^[ ]*\t/.test(rawLine)) return { valid: false, reason: "invalid_yaml", hasRootMapping };

    const indent = rawLine.match(/^ */)![0].length;
    const content = rawLine.slice(indent);

    if (!hasContent) {
      hasContent = true;
      if (indent > 0) return { valid: false, reason: "invalid_yaml", hasRootMapping };
      const keyMatch = KEY_LINE_PATTERN.exec(content);
      if (!keyMatch) return { valid: false, reason: "non_mapping_root", hasRootMapping };
      hasRootMapping = true;
      indentStack.push({ indent: 0, kind: "mapping" });
    }

    if (inTagsBlock && indent <= tagsKeyIndent) {
      // Allow zero-indented sequence directly under `tags:` (`tags:\n- a`).
      if (!(indent === tagsKeyIndent && /^-(?:[ \t]|$)/.test(content))) {
        inTagsBlock = false;
        tagsKeyIndent = -1;
      }
    }

    const isSeqItem = /^-(?:[ \t]+(.*)|[ \t]*)$/.exec(content);
    const keyMatch = !isSeqItem ? KEY_LINE_PATTERN.exec(content) : null;

    // Handle indented scalar continuation lines (e.g. folded plain scalar across lines).
    const top = indentStack[indentStack.length - 1];
    if (!isSeqItem && !keyMatch) {
      if (indent === 0) return { valid: false, reason: hasRootMapping ? "invalid_yaml" : "non_mapping_root", hasRootMapping };
      if (!top || indent <= top.indent) return { valid: false, reason: "invalid_yaml", hasRootMapping };
      if (top.expectsChild) return { valid: false, reason: "invalid_yaml", hasRootMapping };
      continue;
    }

    // Pop frames deeper than current indent.
    while (indentStack.length > 1 && indent < indentStack[indentStack.length - 1]!.indent) {
      indentStack.pop();
    }
    const current = indentStack[indentStack.length - 1]!;

    if (isSeqItem) {
      if (indent === 0 && !current.expectsChild && current.kind !== "sequence") {
        return { valid: false, reason: "invalid_yaml", hasRootMapping };
      }
      if (indent > current.indent) {
        if (!current.expectsChild && current.kind !== "sequence") {
          return { valid: false, reason: "invalid_yaml", hasRootMapping };
        }
        current.expectsChild = false;
        indentStack.push({ indent, kind: "sequence", key: current.key });
      } else if (indent < current.indent) {
        return { valid: false, reason: "invalid_yaml", hasRootMapping };
      } else {
        // indent === current.indent
        if (current.kind === "mapping" && current.expectsChild) {
          current.expectsChild = false;
          indentStack.push({ indent, kind: "sequence", key: current.key });
        } else if (current.kind !== "sequence") {
          return { valid: false, reason: "invalid_yaml", hasRootMapping };
        }
      }
      const itemRest = (isSeqItem[1] ?? "").trim();
      if (inTagsBlock) {
        if (isEmptyTagScalar(itemRest)) emptyTagFound = true;
      }
      if (itemRest) {
        const inlineMap = KEY_LINE_PATTERN.exec(itemRest);
        if (inlineMap) {
          const val = (inlineMap[4] ?? "").trim();
          if (/^-(?:[ \t]|$)/.test(val)) return { valid: false, reason: "invalid_yaml", hasRootMapping };
          if (BLOCK_SCALAR_HEADER.test(val)) blockScalarIndent = indent;
          else if (val) {
            const scan = startFlowOrQuoteScan(val);
            if (scan.status === "invalid") return { valid: false, reason: "invalid_yaml", hasRootMapping };
            if (scan.status === "unclosed") {
              activeFlow = scan.state;
              flowBuf = val;
            }
          }
          indentStack.push({ indent: indent + 2, kind: "mapping", expectsChild: !val });
        } else if (BLOCK_SCALAR_HEADER.test(itemRest)) {
          blockScalarIndent = indent;
        } else {
          const scan = startFlowOrQuoteScan(itemRest);
          if (scan.status === "invalid") return { valid: false, reason: "invalid_yaml", hasRootMapping };
          if (scan.status === "unclosed") {
            activeFlow = scan.state;
            flowBuf = itemRest;
          }
        }
      }
      continue;
    }

    // Mapping entry (`key: value`)
    if (indent > current.indent) {
      if (!current.expectsChild) return { valid: false, reason: "invalid_yaml", hasRootMapping };
      current.expectsChild = false;
      indentStack.push({ indent, kind: "mapping" });
    } else if (indent < current.indent) {
      return { valid: false, reason: "invalid_yaml", hasRootMapping };
    } else if (current.kind === "sequence") {
      // Returned to a parent mapping at same indent as a zero-indented sequence.
      indentStack.pop();
      if (!indentStack.length || indentStack[indentStack.length - 1]!.indent !== indent) {
        return { valid: false, reason: "invalid_yaml", hasRootMapping };
      }
    }

    const keyName = (keyMatch![1] ?? keyMatch![2] ?? keyMatch![3] ?? "").trim();
    const rawVal = (keyMatch![4] ?? "").trim();
    const valNoComment = stripInlineComment(rawVal).trim();

    // Reject illegal inline sequence indicator like `tags: -` or `tags: - foo`.
    if (/^-(?:[ \t]|$)/.test(valNoComment)) {
      return { valid: false, reason: "invalid_yaml", hasRootMapping };
    }

    const activeFrame = indentStack[indentStack.length - 1]!;
    activeFrame.key = keyName;
    activeFrame.expectsChild = !valNoComment;

    if (BLOCK_SCALAR_HEADER.test(rawVal)) {
      blockScalarIndent = indent;
      activeFrame.expectsChild = false;
      continue;
    }

    if (indent === 0 && keyName === "tags") {
      if (!valNoComment) {
        inTagsBlock = true;
        tagsKeyIndent = 0;
        continue;
      }
      if (valNoComment.startsWith("[")) {
        const scan = startFlowOrQuoteScan(rawVal);
        if (scan.status === "invalid") return { valid: false, reason: "invalid_yaml", hasRootMapping };
        if (scan.status === "unclosed") {
          activeFlow = scan.state;
          flowKey = "tags";
          flowBuf = rawVal;
          continue;
        }
        const parsed = parseFlowSequence(rawVal);
        if (!parsed.valid) return { valid: false, reason: "invalid_yaml", hasRootMapping };
        if (parsed.items.some(isEmptyTagScalar)) emptyTagFound = true;
        continue;
      }
      const tagScalarScan = startFlowOrQuoteScan(rawVal);
      if (tagScalarScan.status === "invalid") return { valid: false, reason: "invalid_yaml", hasRootMapping };
      if (tagScalarScan.status === "unclosed") {
        activeFlow = tagScalarScan.state;
        flowBuf = rawVal;
        continue;
      }
      if (isEmptyTagScalar(valNoComment)) {
        emptyTagFound = true;
      }
      continue;
    }

    if (valNoComment) {
      const scan = startFlowOrQuoteScan(rawVal);
      if (scan.status === "invalid") return { valid: false, reason: "invalid_yaml", hasRootMapping };
      if (scan.status === "unclosed") {
        activeFlow = scan.state;
        flowKey = indent === 0 ? keyName : undefined;
        flowBuf = rawVal;
        continue;
      }
    }
  }

  if (activeFlow) {
    return { valid: false, reason: "invalid_yaml", hasRootMapping };
  }
  if (emptyTagFound) {
    return { valid: false, reason: "empty_tag", hasRootMapping };
  }
  return { valid: true, hasRootMapping };
}

export function inspectFrontmatter(raw: string): FrontmatterIssueReason | undefined {
  const text = raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
  const lines = text.split(/\r?\n/);
  if (!lines.length || !/^---[ \t]*$/.test(lines[0]!)) return undefined;

  let closeIdx = -1;
  for (let i = 1; i < lines.length; i++) {
    if (/^(?:---|\.\.\.)[ \t]*$/.test(lines[i]!)) {
      closeIdx = i;
      break;
    }
  }
  if (closeIdx === -1) return "unclosed_frontmatter";

  const firstBlock = lines.slice(1, closeIdx);
  const firstResult = validateYamlMappingBlock(firstBlock);
  if (!firstResult.valid) return firstResult.reason;

  // Detect suspected duplicate frontmatter block immediately at the start of the body.
  let bodyStart = closeIdx + 1;
  while (bodyStart < lines.length && lines[bodyStart]!.trim() === "") bodyStart++;
  if (bodyStart < lines.length && /^---[ \t]*$/.test(lines[bodyStart]!)) {
    let secondClose = -1;
    for (let i = bodyStart + 1; i < lines.length; i++) {
      if (/^(?:---|\.\.\.)[ \t]*$/.test(lines[i]!)) {
        secondClose = i;
        break;
      }
    }
    if (secondClose > bodyStart + 1) {
      const secondResult = validateYamlMappingBlock(lines.slice(bodyStart + 1, secondClose));
      if (secondResult.valid && secondResult.hasRootMapping) {
        return "duplicate_frontmatter";
      }
    }
  }

  return undefined;
}

export function knowledgeHealth(options: KnowledgeHealthOptions, input: unknown = {}): KnowledgeHealthResult {
  try {
    if (!options.knowledgeRoot) return FAILURE("unavailable", "Knowledge health check unavailable or disabled.");
    const args = parseInput(input);
    if (!args) return FAILURE("invalid_input", "Invalid knowledge health arguments.");

    const start = performance.now();
    const limits = { ...KNOWLEDGE_HEALTH_LIMITS, ...options.limits };
    const checks = new Set<KnowledgeHealthCheck>(args.checks ?? ALL_KNOWLEDGE_HEALTH_CHECKS);
    const staleDays = args.staleDays ?? limits.defaultStaleDays;
    const maxBytes = args.maxBytes ?? limits.defaultMaxBytes;
    const includeArchive = Boolean(args.includeArchive);
    const limitPerCheck = args.limitPerCheck ?? limits.defaultLimitPerCheck;

    const ctx = openKnowledgeContext(options, KNOWLEDGE_TOOL_EXCLUDED, includeArchive);
    const { root, clean, blocked, directories } = ctx;
    const scopeDir = resolve(root, args.scope ?? "");
    const verifyScope = directories(scopeDir);
    const verifyRoot = directories(root);
    const scopeRel = normalizeRelPosix(relative(root, scopeDir));
    const remainingMs = () => limits.milliseconds - (performance.now() - start);
    const expired = () => remainingMs() <= 0;

    const wantBrokenLinks = checks.has("broken_links");
    const wantOrphans = checks.has("orphans");
    const wantFrontmatter = checks.has("frontmatter");
    const wantConflicts = checks.has("conflicts");
    const wantStale = checks.has("stale");
    const needFullVault = wantBrokenLinks || wantOrphans;

    const enumRoot = needFullVault ? root : scopeDir;
    const verifyEnumRoot = needFullVault ? verifyRoot : verifyScope;
    const inventory = enumerateKnowledgeFiles(ctx, enumRoot, verifyEnumRoot, {
      rgBinary: options.rgBinary,
      excluded: KNOWLEDGE_TOOL_EXCLUDED,
      includeArchive,
      maxFiles: limits.files,
      maxEntries: limits.entries,
      maxDepth: limits.depth,
      rgBytes: limits.rgBytes,
      remainingMs,
    });

    let budgetReached = inventory.budgetReached;
    const allVaultFiles = needFullVault
      ? inventory.files
      : inventory.files.map(rel => (scopeRel ? `${scopeRel}/${rel}` : rel));
    const inScope = (rel: string) => !scopeRel || rel === scopeRel || rel.startsWith(`${scopeRel}/`);
    const linkIndex = needFullVault ? buildLinkIndex(allVaultFiles) : undefined;

    const inScopeMd: string[] = [];
    const outOfScopeMd: string[] = [];
    const conflictIssues: KnowledgeConflictIssue[] = [];
    const staleCandidates: Array<{ path: string; mtimeMs: number }> = [];
    const brokenLinkIssues: KnowledgeBrokenLinkIssue[] = [];
    const frontmatterIssues: KnowledgeFrontmatterIssue[] = [];
    const staleCutoffMs = Date.now() - staleDays * 86_400_000;

    let scannedAllFiles = 0;
    let scannedMdFiles = 0;
    let readBytes = 0;
    let orphansIncomplete = budgetReached;
    let orphansSkippedFiles = false;
    const brokenLinksIncomplete = wantBrokenLinks && inventory.budgetReached;

    // Track graph connectivity across the vault for orphan detection.
    const hasOutlink = new Set<string>();
    const hasInlink = new Set<string>();
    const unreadInScopeMd = new Set<string>();

    // Pass 1: classify enumerated files, check sync conflicts & file size/mtime metadata.
    for (const rel of allVaultFiles) {
      if (expired()) { budgetReached = true; orphansIncomplete = true; break; }
      if (!rel || rel.split("/").includes("..") || rel.includes("\0")) continue;
      const abs = resolve(root, rel);
      if (!within(abs, root) || blocked(abs) || clean(rel, rel.length) !== rel) continue;

      const fileInScope = inScope(rel);
      const md = isMarkdown(rel);
      if (fileInScope) scannedAllFiles++;

      if (fileInScope && wantConflicts && SYNC_CONFLICT_PATTERN.test(basename(rel))) {
        try {
          const verifyDir = directories(dirname(abs));
          const st = lstatSync(abs);
          verifyDir();
          if (st.isFile() && !st.isSymbolicLink() && st.nlink === 1 && realpathSync(abs) === abs) {
            conflictIssues.push({ path: rel, reason: "sync_conflict" });
          }
        } catch { /* Skip inaccessible or unsafe entries. */ }
      }

      if (!md) continue;
      if (fileInScope) {
        scannedMdFiles++;
        inScopeMd.push(rel);
      } else if (wantOrphans) {
        outOfScopeMd.push(rel);
      }
    }

    const needReadInScope = wantBrokenLinks || wantOrphans || wantFrontmatter;
    const needStatInScope = wantConflicts || wantStale || needReadInScope;

    // Pass 2: inspect in-scope markdown files (single read per file for links + frontmatter + metadata).
    for (const rel of inScopeMd) {
      if (expired()) { budgetReached = true; orphansIncomplete = true; break; }
      const abs = resolve(root, rel);
      let statSize: number | undefined;
      let statMtimeMs: number | undefined;

      if (needStatInScope) {
        try {
          const verifyDir = directories(dirname(abs));
          const st = lstatSync(abs);
          verifyDir();
          if (st.isSymbolicLink() || !st.isFile()) {
            unreadInScopeMd.add(rel);
            continue;
          }
          if (st.nlink !== 1 || realpathSync(abs) !== abs) {
            unreadInScopeMd.add(rel);
            if (wantOrphans) { orphansSkippedFiles = true; orphansIncomplete = true; }
            continue;
          }
          statSize = st.size;
          statMtimeMs = st.mtimeMs;
        } catch {
          unreadInScopeMd.add(rel);
          if (wantOrphans) { orphansSkippedFiles = true; orphansIncomplete = true; }
          continue;
        }
      }

      if (wantStale && statMtimeMs !== undefined && statMtimeMs < staleCutoffMs) {
        staleCandidates.push({ path: rel, mtimeMs: statMtimeMs });
      }
      if (statSize === 0) {
        if (wantConflicts) conflictIssues.push({ path: rel, reason: "empty_file" });
        continue;
      }
      if (statSize !== undefined && statSize > maxBytes) {
        if (wantConflicts) conflictIssues.push({ path: rel, reason: "oversized_file", bytes: statSize });
        unreadInScopeMd.add(rel);
        if (wantOrphans) { orphansSkippedFiles = true; orphansIncomplete = true; }
        continue;
      }
      if (!needReadInScope) continue;

      if (readBytes >= limits.readBytes) {
        budgetReached = true;
        orphansIncomplete = true;
        unreadInScopeMd.add(rel);
        break;
      }
      const loaded = readSafeUtf8File(ctx, abs, maxBytes, limits.readBytes - readBytes);
      if (loaded.kind === "budget") {
        budgetReached = true;
        orphansIncomplete = true;
        unreadInScopeMd.add(rel);
        break;
      }
      if (loaded.kind === "skip") {
        readBytes += loaded.chargedBytes;
        unreadInScopeMd.add(rel);
        if (wantOrphans) { orphansSkippedFiles = true; orphansIncomplete = true; }
        continue;
      }
      const { raw, bytesRead } = loaded.value;
      readBytes += bytesRead;

      if (wantFrontmatter) {
        const fmReason = inspectFrontmatter(raw);
        if (fmReason) frontmatterIssues.push({ path: rel, reason: fmReason });
      }

      if ((wantBrokenLinks && !brokenLinksIncomplete) || (wantOrphans && !orphansIncomplete)) {
        const parsed = extractMarkdownLinks(raw, expired);
        if (parsed.timedOut) {
          budgetReached = true;
          orphansIncomplete = true;
          unreadInScopeMd.add(rel);
        }
        const collectBroken = wantBrokenLinks && !brokenLinksIncomplete;
        const safeLines = collectBroken ? new Set(redactHistory(raw).split(/\r?\n/)) : undefined;
        const rawLines = collectBroken ? raw.split(/\r?\n/) : undefined;
        for (const link of parsed.links) {
          const resolved = resolveLinkTarget(rel, link, linkIndex!);
          if (resolved.exists && resolved.resolvedPath && resolved.resolvedPath !== rel) {
            hasOutlink.add(rel);
            hasInlink.add(resolved.resolvedPath);
          } else if (!resolved.exists && collectBroken) {
            const lineText = rawLines![link.line - 1] ?? "";
            if (!safeLines!.has(redactHistory(lineText))) continue;
            brokenLinkIssues.push({ path: rel, line: link.line, raw: clean(link.raw, 180) });
          }
        }
      }
    }

    // Pass 3 (only when checking orphans under a narrower scope): scan out-of-scope markdown files for inlinks.
    if (wantOrphans && !orphansIncomplete) {
      for (const rel of outOfScopeMd) {
        if (expired() || readBytes >= limits.readBytes) {
          budgetReached = true;
          orphansIncomplete = true;
          break;
        }
        const abs = resolve(root, rel);
        try {
          const verifyDir = directories(dirname(abs));
          const st = lstatSync(abs);
          verifyDir();
          if (st.isSymbolicLink() || !st.isFile()) continue;
          if (st.size === 0) continue;
          if (st.nlink !== 1 || st.size > maxBytes || realpathSync(abs) !== abs) {
            orphansSkippedFiles = true;
            orphansIncomplete = true;
            break;
          }
        } catch {
          orphansSkippedFiles = true;
          orphansIncomplete = true;
          break;
        }
        const loaded = readSafeUtf8File(ctx, abs, maxBytes, limits.readBytes - readBytes);
        if (loaded.kind === "budget") {
          budgetReached = true;
          orphansIncomplete = true;
          break;
        }
        if (loaded.kind === "skip") {
          readBytes += loaded.chargedBytes;
          orphansSkippedFiles = true;
          orphansIncomplete = true;
          break;
        }
        readBytes += loaded.value.bytesRead;
        const parsed = extractMarkdownLinks(loaded.value.raw, expired);
        if (parsed.timedOut) {
          budgetReached = true;
          orphansIncomplete = true;
          break;
        }
        for (const link of parsed.links) {
          const resolved = resolveLinkTarget(rel, link, linkIndex!);
          if (resolved.exists && resolved.resolvedPath && resolved.resolvedPath !== rel) {
            hasInlink.add(resolved.resolvedPath);
          }
        }
      }
    }

    verifyEnumRoot();
    verifyScope();

    // Compute orphan list (or mark incomplete when vault graph scan hit budget).
    const orphanPaths: string[] = [];
    if (wantOrphans && !orphansIncomplete) {
      const inbox = probeInboxDirectory(ctx, options.stateFile, options.knowledgeInbox);
      const inboxPrefix = inbox?.exists ? inbox.path : undefined;
      for (const rel of inScopeMd) {
        if (unreadInScopeMd.has(rel)) continue;
        if (ROOT_ORPHAN_EXEMPT.has(rel.toLowerCase())) continue;
        if (inboxPrefix && (rel === inboxPrefix || rel.startsWith(`${inboxPrefix}/`))) continue;
        if (!hasOutlink.has(rel) && !hasInlink.has(rel)) {
          orphanPaths.push(rel);
        }
      }
      orphanPaths.sort(compareStrings);
    }

    brokenLinkIssues.sort((a, b) => compareStrings(a.path, b.path) || a.line - b.line);
    frontmatterIssues.sort((a, b) => compareStrings(a.path, b.path));
    conflictIssues.sort((a, b) => compareStrings(a.path, b.path) || compareStrings(a.reason, b.reason));
    staleCandidates.sort((a, b) => a.mtimeMs - b.mtimeMs || compareStrings(a.path, b.path));

    const summary: Partial<Record<KnowledgeHealthCheck, number>> = {};
    const issues: Extract<KnowledgeHealthResult, { kind: "ok" }>["issues"] = {};
    const truncated: Partial<Record<KnowledgeHealthCheck, boolean>> = {};

    if (wantBrokenLinks) {
      summary.broken_links = brokenLinkIssues.length;
      issues.broken_links = brokenLinkIssues.slice(0, limitPerCheck);
      truncated.broken_links = issues.broken_links.length < brokenLinkIssues.length;
    }
    if (wantOrphans) {
      summary.orphans = orphanPaths.length;
      issues.orphans = orphanPaths.slice(0, limitPerCheck);
      truncated.orphans = issues.orphans.length < orphanPaths.length;
    }
    if (wantFrontmatter) {
      summary.frontmatter = frontmatterIssues.length;
      issues.frontmatter = frontmatterIssues.slice(0, limitPerCheck);
      truncated.frontmatter = issues.frontmatter.length < frontmatterIssues.length;
    }
    if (wantConflicts) {
      summary.conflicts = conflictIssues.length;
      issues.conflicts = conflictIssues.slice(0, limitPerCheck);
      truncated.conflicts = issues.conflicts.length < conflictIssues.length;
    }
    if (wantStale) {
      summary.stale = staleCandidates.length;
      issues.stale = staleCandidates.slice(0, limitPerCheck).map(item => ({
        path: item.path,
        updatedAt: formatUtcTimestamp(item.mtimeMs),
      }));
      truncated.stale = issues.stale.length < staleCandidates.length;
    }

    const incomplete: NonNullable<Extract<KnowledgeHealthResult, { kind: "ok" }>["incomplete"]> = {};
    if (brokenLinksIncomplete) {
      incomplete.broken_links = {
        incomplete: true,
        message: "Vault file inventory hit budget limits; broken-link detection was skipped to avoid false positives.",
      };
    }
    if (wantOrphans && orphansIncomplete) {
      incomplete.orphans = {
        incomplete: true,
        message: budgetReached
          ? "Vault scan hit budget limits; orphan detection was skipped to avoid false positives."
          : orphansSkippedFiles
            ? "One or more markdown files exceeded maxBytes or could not be read; orphan detection was skipped to avoid false positives."
            : "Vault scan was incomplete; orphan detection was skipped to avoid false positives.",
      };
    }

    const response: Extract<KnowledgeHealthResult, { kind: "ok" }> = {
      kind: "ok",
      engine: inventory.engine,
      scope: clean(scopeRel || ".", 256),
      scanned: {
        markdownFiles: scannedMdFiles,
        allFiles: scannedAllFiles,
        durationMs: Math.max(0, Math.round(performance.now() - start)),
        budgetReached: budgetReached || expired(),
      },
      summary,
      issues,
      truncated,
      ...(Object.keys(incomplete).length ? { incomplete } : {}),
    };

    const trimOrder: KnowledgeHealthCheck[] = ["stale", "orphans", "broken_links", "conflicts", "frontmatter"];
    while (Buffer.byteLength(JSON.stringify(response)) > limits.responseBytes) {
      let trimmed = false;
      for (const key of trimOrder) {
        const list = response.issues[key];
        if (list && list.length) {
          list.pop();
          response.truncated[key] = true;
          trimmed = true;
          break;
        }
      }
      if (!trimmed) break;
    }

    return response;
  } catch {
    return FAILURE("unavailable", "Knowledge health check unavailable or unsafe scope.");
  }
}
