import { lstatSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { canonicalPath, within } from "../core/paths.js";
import { isProtectedStatePath } from "../policy/state-paths.js";
import type { BrainMcpOptions } from "./brain-mcp.js";
import { targetsSchedule, assessShellCommand, isSensitiveReadPath, isSensitiveWritePath, pathRisk, type ApprovalRiskReason, type ShellAssessment } from "../policy/permission-policy.js";

function inScope(path: string, cwd: string, brain?: BrainMcpOptions): boolean {
  return within(path, canonicalPath(cwd)) || !!brain?.knowledgeRoot && within(path, canonicalPath(brain.knowledgeRoot)) ||
    !!brain?.allowedCwdRoots.some(root => within(path, canonicalPath(root)));
}

export function scheduleTarget(path: string, cwd: string) {
  if (targetsSchedule(path)) return true;
  try { return targetsSchedule(realpathSync.native(resolve(cwd, path))); }
  catch (e) { return (e as NodeJS.ErrnoException).code !== "ENOENT"; }
}

export function assessPath(path: string, base: string, kind: "read" | "write" | "cwd", states: string[], brain?: BrainMcpOptions): ApprovalRiskReason | undefined {
  const unknown: ApprovalRiskReason = { category: "unverified_target", subreason: kind === "cwd" ? "unverified_cwd" : "unverified_action" };
  try {
    // resolve() would silently collapse a link/.. pair before the filesystem sees it.
    const parts = path.split("/");
    const last = parts.lastIndexOf("..");
    // A leading .. also traverses the physical parent of a symlinked cwd.
    const origin = last >= 0 && !isAbsolute(path) ? realpathSync.native(base) : base;
    let prefix = isAbsolute(path) ? "/" : origin;
    for (let i = 0; i < last; i++) {
      prefix = resolve(prefix, parts[i]!);
      const stat = lstatSync(prefix, { throwIfNoEntry: false });
      if (stat && !stat.isDirectory()) return unknown;
    }
    const absolute = resolve(origin, path);
    let canonical: string;
    // Only ENOENT permits a new target. An existing link must resolve, even
    // when it is an intermediate component of a not-yet-created path.
    for (let node = absolute; ; node = dirname(node)) {
      try {
        const real = realpathSync.native(node);
        const stat = statSync(real);
        if (node !== absolute || kind === "cwd") {
          if (!stat.isDirectory()) return unknown;
        } else if (!stat.isFile() && !(kind === "read" && stat.isDirectory())) return unknown;
        canonical = resolve(real, relative(node, absolute));
        break;
      } catch (error) {
        if (kind === "cwd" || (error as NodeJS.ErrnoException).code !== "ENOENT" ||
            node === dirname(node) || lstatSync(node, { throwIfNoEntry: false })) return unknown;
      }
    }
    if (isProtectedStatePath(absolute, states) || isProtectedStatePath(canonical, states)) return { category: "protected_state" };
    const sensitive = kind === "read" ? isSensitiveReadPath : isSensitiveWritePath;
    const hit = [path, absolute, canonical].find(sensitive);
    if (hit !== undefined) return pathRisk(hit);
    if (kind !== "read" && !inScope(canonical, base, brain)) return unknown;
  } catch { return unknown; }
}

export function safePath(...args: Parameters<typeof assessPath>): boolean {
  return !assessPath(...args);
}

export function assessSensitiveShell(command: string, scope?: { cwd: string; states: string[] }, depth = 0): ShellAssessment {
  return assessShellCommand(command, {
    depth, cwd: scope?.cwd,
    isExtraProtectedPath: scope?.states.length ? (path, cwd) => isProtectedStatePath(resolve(cwd, path), scope.states) : undefined,
  });
}

export function sensitiveShell(...args: Parameters<typeof assessSensitiveShell>): boolean {
  return assessSensitiveShell(...args).sensitive;
}
