import { lstatSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { within } from "../path-utils.js";
import { isProtectedStatePath } from "../bridge/file-safety.js";
import type { BrainMcpOptions } from "./brain-mcp.js";
import { isSensitiveCommand, isSensitiveReadPath, isSensitiveWritePath } from "./permission-policy.js";
import { MAX_SHELL_PARSE_DEPTH, parseShellSegments, unwrapCommand } from "./shell-lexer.js";

function inScope(path: string, cwd: string, brain?: BrainMcpOptions): boolean {
  return within(path, cwd) || !!brain?.knowledgeRoot && within(path, brain.knowledgeRoot) ||
    !!brain?.allowedCwdRoots.some(root => within(path, root));
}

export function safePath(path: string, base: string, kind: "read" | "write" | "cwd", states: string[], brain?: BrainMcpOptions): boolean {
  try {
    const absolute = resolve(base, path);
    // Do not normalize away symlink/.. pairs. Directory link counts include subdirectories.
    if (path.split(/[\\/]/).includes("..")) return false;
    const sensitive = kind === "read" ? isSensitiveReadPath : isSensitiveWritePath;
    if (sensitive(path) || sensitive(absolute) || isProtectedStatePath(absolute, states)) return false;
    if (kind !== "read" && !inScope(absolute, base, brain)) return false;
    // For new targets, verify the nearest existing parent. lstat (not existsSync)
    // distinguishes a missing directory from a dangling symlink.
    for (let node = absolute; ; node = dirname(node)) {
      let stat;
      try { stat = lstatSync(node); }
      catch (error) {
        if (kind === "cwd" || (error as NodeJS.ErrnoException).code !== "ENOENT" || node === dirname(node)) return false;
        continue;
      }
      if (stat.isSymbolicLink() || realpathSync(node) !== node) return false;
      if (node !== absolute) return stat.isDirectory();
      if (stat.isDirectory()) return kind !== "write";
      return kind !== "cwd" && stat.isFile() && stat.nlink === 1;
    }
  } catch { return false; }
}

// app-server sends e.g. /bin/zsh -lc 'cat readme.txt'. The quoted script is
// one argument to the outer shell; run the shared redline checks inside it too.
export function sensitiveShell(command: string, scope?: { cwd: string; states: string[] }, depth = 0): boolean {
  if (depth > MAX_SHELL_PARSE_DEPTH || isSensitiveCommand(command)) return true;
  return parseShellSegments(command).some(({ words, inputRedirects, outputRedirects }) => {
    if (scope && [...words, ...inputRedirects, ...outputRedirects].some(arg =>
      isProtectedStatePath(resolve(scope.cwd, arg.replace(/^[^=]+=/, "")), scope.states))) return true;
    const exec = unwrapCommand(words);
    if (!exec || !/^(?:sh|bash|zsh|dash|ksh)$/.test(exec.cmd)) return false;
    const flag = exec.args.findIndex(arg => /^-[a-z]*c[a-z]*$/i.test(arg));
    return flag >= 0 && sensitiveShell(exec.args[flag + 1] ?? "", scope, depth + 1);
  });
}
