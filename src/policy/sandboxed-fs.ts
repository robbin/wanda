import * as fs from "../core/sandboxed-fs.js";
import { isSensitivePath } from "./sensitive-paths.js";
import { isProtectedStatePath, protectedStatePaths } from "./state-paths.js";

export { SandboxedFsError } from "../core/sandboxed-fs.js";
export type SandboxedFsPolicy = fs.SandboxedFsPolicy & { stateFile?: string };

/** Shared by the headless API and the MCP session. Host callbacks may only add restrictions. */
export function secureSandboxPolicy(options: SandboxedFsPolicy): fs.SandboxedFsPolicy {
  const { stateFile, isSensitivePath: sensitive, isProtectedStatePath: protectedPath, ...policy } = options;
  const states = stateFile ? protectedStatePaths(stateFile) : [];
  return { ...policy, isSensitivePath: path => isSensitivePath(path) || !!sensitive?.(path),
    isProtectedStatePath: path => isProtectedStatePath(path, states) || !!protectedPath?.(path) };
}

export function sandboxedRead(path: string, policy: SandboxedFsPolicy, options?: Parameters<typeof fs.sandboxedRead>[2]) {
  return fs.sandboxedRead(path, secureSandboxPolicy(policy), options);
}
export function sandboxedWrite(path: string, content: string, policy: SandboxedFsPolicy, options?: Parameters<typeof fs.sandboxedWrite>[3]) {
  return fs.sandboxedWrite(path, content, secureSandboxPolicy(policy), options);
}
export function sandboxedTrash(path: string, expectedVersion: string, policy: SandboxedFsPolicy) {
  return fs.sandboxedTrash(path, expectedVersion, secureSandboxPolicy(policy));
}
export function sandboxedEdit(path: string, edit: Parameters<typeof fs.sandboxedEdit>[1], policy: SandboxedFsPolicy) {
  return fs.sandboxedEdit(path, edit, secureSandboxPolicy(policy));
}
export function sandboxedList(path: string, policy: SandboxedFsPolicy, options?: Parameters<typeof fs.sandboxedList>[2]): ReturnType<typeof fs.sandboxedList> {
  return fs.sandboxedList(path, secureSandboxPolicy(policy), options);
}
export function sandboxedSearch(path: string, query: string, policy: SandboxedFsPolicy, options?: Parameters<typeof fs.sandboxedSearch>[3]) {
  return fs.sandboxedSearch(path, query, secureSandboxPolicy(policy), options);
}
