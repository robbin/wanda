import { lstatSync, opendirSync, realpathSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { redactHistory } from "./history.js";
import {
  extractNoteMetadata, formatUtcTimestamp, isValidRelativeKnowledgePath, KNOWLEDGE_TOOL_EXCLUDED,
  normalizeRelPosix, openKnowledgeContext, probeInboxDirectory, readHeadUtf8File, type KnowledgeBaseOptions,
} from "./knowledge-fs.js";

export type KnowledgeOverviewOptions = KnowledgeBaseOptions;

export interface KnowledgeOverviewInput {
  scope?: string;
  depth?: number;
  recentLimit?: number;
  includeArchive?: boolean;
}

export interface KnowledgeTreeNode {
  path: string;
  markdownFiles: number;
  children?: KnowledgeTreeNode[];
}

export interface KnowledgeRecentNote {
  path: string;
  updatedAt: string;
  title?: string;
}

export type KnowledgeOverviewResult = { kind: "error"; error: string; message: string } | {
  kind: "ok";
  scope: string;
  hasAgentsGuide: boolean;
  inbox?: { path: string; source: "configured" | "detected" | "default"; exists: boolean; markdownFiles: number };
  summary: { markdownFiles: number; directories: number; truncated: boolean; budgetReached: boolean };
  tree: KnowledgeTreeNode[];
  recent: KnowledgeRecentNote[];
};

export const KNOWLEDGE_OVERVIEW_LIMITS = {
  entries: 6000,
  walkDepth: 10,
  maxTreeNodes: 80,
  headBytes: 4096,
  milliseconds: 2500,
  responseBytes: 7 * 1024,
} as const;

const failure = (error: string, message: string): KnowledgeOverviewResult => ({ kind: "error", error, message });

function parseInput(input: unknown): KnowledgeOverviewInput | undefined {
  if (input === undefined) return {};
  if (!input || typeof input !== "object" || Array.isArray(input)) return;
  const v = input as Record<string, unknown>;
  if (Object.keys(v).some(k => !["scope", "depth", "recentLimit", "includeArchive"].includes(k))) return;
  if (v.scope !== undefined && (typeof v.scope !== "string" || (v.scope !== "" && !isValidRelativeKnowledgePath(v.scope)))) return;
  if (v.depth !== undefined && (typeof v.depth !== "number" || !Number.isInteger(v.depth) || v.depth < 1 || v.depth > 3)) return;
  if (v.recentLimit !== undefined && (typeof v.recentLimit !== "number" || !Number.isInteger(v.recentLimit) || v.recentLimit < 0 || v.recentLimit > 20)) return;
  if (v.includeArchive !== undefined && typeof v.includeArchive !== "boolean") return;
  return {
    scope: v.scope ? v.scope : undefined,
    depth: v.depth as number | undefined,
    recentLimit: v.recentLimit as number | undefined,
    includeArchive: v.includeArchive as boolean | undefined,
  };
}

interface DirStats {
  rel: string;
  depth: number;
  markdownFiles: number;
  children: DirStats[];
}

function isMarkdown(name: string): boolean {
  return name.toLowerCase().endsWith(".md");
}

function countShallowMarkdown(
  dirPath: string,
  blocked: (p: string) => boolean,
  budget: { entries: number; maxEntries: number; expired: () => boolean },
): { count: number; incomplete: boolean } {
  let count = 0;
  let incomplete = false;
  try {
    const handle = opendirSync(dirPath);
    try {
      for (let entry; (entry = handle.readSync());) {
        if (++budget.entries > budget.maxEntries || budget.expired()) { incomplete = true; break; }
        if (!isMarkdown(entry.name)) continue;
        const abs = resolve(dirPath, entry.name);
        if (blocked(abs)) continue;
        try {
          const stat = lstatSync(abs);
          if (stat.isFile() && !stat.isSymbolicLink()) count++;
        } catch { /* Skip unreadable entries. */ }
      }
    } finally { handle.closeSync(); }
  } catch { /* Non-existent or unreadable inbox is reported as 0. */ }
  return { count, incomplete };
}

export function knowledgeOverview(options: KnowledgeOverviewOptions, input: unknown = {}): KnowledgeOverviewResult {
  try {
    if (!options.knowledgeRoot) return failure("unavailable", "Knowledge overview unavailable or disabled.");
    const args = parseInput(input);
    if (!args) return failure("invalid_input", "Invalid knowledge overview arguments.");
    const start = performance.now(), limits = KNOWLEDGE_OVERVIEW_LIMITS;
    const maxTreeDepth = args.depth ?? 2;
    const recentLimit = args.recentLimit ?? 10;
    const ctx = openKnowledgeContext(options, KNOWLEDGE_TOOL_EXCLUDED, Boolean(args.includeArchive));
    const { root, clean, blocked, excludedDirectory, directories } = ctx;
    const scope = resolve(root, args.scope ?? "");
    const verifyScope = directories(scope);
    const expired = () => performance.now() - start >= limits.milliseconds;

    let entries = 0, totalMarkdown = 0, totalDirs = 0, budgetReached = false;
    const recentCandidates: Array<{ rel: string; abs: string; mtimeMs: number }> = [];
    const byDirRel = new Map<string, number>();

    const walk = (dir: string, depth: number, relDir: string): DirStats => {
      const node: DirStats = { rel: relDir, depth, markdownFiles: 0, children: [] };
      if (expired() || entries >= limits.entries || depth > limits.walkDepth) {
        budgetReached = true;
        return node;
      }
      const verify = directories(dir);
      const names: string[] = [];
      const handle = opendirSync(dir);
      try {
        for (let entry; (entry = handle.readSync());) {
          if (++entries > limits.entries || expired()) { budgetReached = true; break; }
          names.push(entry.name);
        }
      } finally { handle.closeSync(); }
      verify();

      for (const name of names.sort()) {
        if (expired()) { budgetReached = true; break; }
        const abs = resolve(dir, name);
        if (blocked(abs)) continue;
        try {
          const stat = lstatSync(abs);
          if (stat.isSymbolicLink()) continue;
          if (stat.isDirectory()) {
            if (excludedDirectory(name)) continue;
            totalDirs++;
            const childRel = relDir ? `${relDir}/${name}` : name;
            const child = walk(abs, depth + 1, childRel);
            node.markdownFiles += child.markdownFiles;
            if (depth < maxTreeDepth) node.children.push(child);
          } else if (stat.isFile() && isMarkdown(name)) {
            totalMarkdown++;
            node.markdownFiles++;
            const rel = normalizeRelPosix(relative(root, abs));
            if (clean(rel, rel.length) === rel) {
              recentCandidates.push({ rel, abs, mtimeMs: stat.mtimeMs });
            }
          }
        } catch { /* Skip unreadable or racing entries. */ }
      }
      if (relDir) byDirRel.set(relDir, node.markdownFiles);
      return node;
    };

    const scopeRel = normalizeRelPosix(relative(root, scope));
    const rootNode = walk(scope, 0, scopeRel);
    verifyScope();

    let treeNodes = 0, truncated = false;
    const materialize = (nodes: DirStats[]): KnowledgeTreeNode[] => {
      const sorted = [...nodes].sort((a, b) => b.markdownFiles - a.markdownFiles || (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
      const out: KnowledgeTreeNode[] = [];
      for (const n of sorted) {
        if (treeNodes >= limits.maxTreeNodes) { truncated = true; break; }
        treeNodes++;
        const cleanPath = clean(n.rel, 256);
        if (cleanPath !== n.rel) continue;
        const children = n.children.length ? materialize(n.children) : undefined;
        out.push({ path: cleanPath, markdownFiles: n.markdownFiles, ...(children?.length ? { children } : {}) });
      }
      return out;
    };
    const tree = materialize(rootNode.children);

    recentCandidates.sort((a, b) => Math.floor(b.mtimeMs / 1000) - Math.floor(a.mtimeMs / 1000) || (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
    const recent: KnowledgeRecentNote[] = [];
    for (const item of recentCandidates.slice(0, recentLimit)) {
      if (expired()) { budgetReached = true; break; }
      const head = readHeadUtf8File(ctx, item.abs, limits.headBytes);
      const title = head ? extractNoteMetadata(head, redactHistory(head), clean, item.rel).title : undefined;
      recent.push({ path: item.rel, updatedAt: formatUtcTimestamp(item.mtimeMs), ...(title ? { title } : {}) });
    }

    let hasAgentsGuide = false;
    try {
      const agentsAbs = resolve(root, "AGENTS.md");
      if (!blocked(agentsAbs)) {
        const st = lstatSync(agentsAbs);
        hasAgentsGuide = st.isFile() && !st.isSymbolicLink() && st.nlink === 1 && realpathSync(agentsAbs) === agentsAbs;
      }
    } catch { /* Missing AGENTS.md is normal. */ }

    const probedInbox = probeInboxDirectory(ctx, options.stateFile, options.knowledgeInbox);
    let inbox: Extract<KnowledgeOverviewResult, { kind: "ok" }>["inbox"] = undefined;
    if (probedInbox) {
      let markdownFiles = 0;
      if (probedInbox.exists) {
        const cached = byDirRel.get(probedInbox.path);
        if (cached !== undefined) {
          markdownFiles = cached;
        } else {
          const budget = { entries, maxEntries: limits.entries, expired };
          const shallow = countShallowMarkdown(probedInbox.absPath, blocked, budget);
          entries = budget.entries;
          markdownFiles = shallow.count;
          if (shallow.incomplete) budgetReached = true;
        }
      }
      inbox = {
        path: probedInbox.path,
        source: probedInbox.source,
        exists: probedInbox.exists,
        markdownFiles,
      };
    }

    const response: KnowledgeOverviewResult = {
      kind: "ok",
      scope: clean(scopeRel || ".", 256),
      hasAgentsGuide,
      ...(inbox ? { inbox } : {}),
      summary: { markdownFiles: totalMarkdown, directories: totalDirs, truncated, budgetReached: budgetReached || expired() },
      tree,
      recent,
    };

    const trimTree = (nodes: KnowledgeTreeNode[]): boolean => {
      for (let i = nodes.length - 1; i >= 0; i--) {
        const node = nodes[i]!;
        if (node.children?.length) {
          if (trimTree(node.children)) {
            if (!node.children.length) delete node.children;
            return true;
          }
        }
        nodes.pop();
        return true;
      }
      return false;
    };

    while (Buffer.byteLength(JSON.stringify(response)) > limits.responseBytes) {
      if (response.recent.length) { response.recent.pop(); response.summary.truncated = true; }
      else if (trimTree(response.tree)) { response.summary.truncated = true; }
      else break;
    }
    return response;
  } catch {
    return failure("unavailable", "Knowledge overview unavailable or unsafe scope.");
  }
}
