import { REDACTION_MARKER_RE } from "../core/display-safety.js";

export const SANDBOXED_FS_MCP_SERVER_NAME = "wanda-fs";
export const SANDBOXED_FS_TOOLS = {
  fs_read: { readOnly: true }, fs_write: { readOnly: false }, fs_edit: { readOnly: false },
  fs_list: { readOnly: true }, fs_search: { readOnly: true }, fs_trash: { readOnly: false },
} as const;
export type SandboxedFsToolName = keyof typeof SANDBOXED_FS_TOOLS;
// A destructive approval must fit the tightest dialog without decoding,
// clipping or folding whitespace. Control characters are also invalid in trash.
export function reviewableTrashPath(path: unknown): path is string {
  return typeof path === "string" && path.length > 0 && path.length <= 500 && path.trim() === path && path !== "[REDACTED]" &&
    path.isWellFormed() && !REDACTION_MARKER_RE.test(path) && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\\]/u.test(path) && !path.split("/").includes("..");
}
export function sandboxedFsToolEnabled(name: SandboxedFsToolName, filesystem?: { trash?: unknown }): boolean {
  return name !== "fs_trash" || !!filesystem?.trash;
}
export function isSandboxedFsTool(name: unknown): name is SandboxedFsToolName {
  return typeof name === "string" && Object.hasOwn(SANDBOXED_FS_TOOLS, name);
}
