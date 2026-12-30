export const SANDBOXED_FS_MCP_SERVER_NAME = "wanda-fs";
export const SANDBOXED_FS_TOOLS = {
  fs_read: { readOnly: true }, fs_write: { readOnly: false }, fs_edit: { readOnly: false },
  fs_list: { readOnly: true }, fs_search: { readOnly: true }, fs_trash: { readOnly: false },
} as const;
export type SandboxedFsToolName = keyof typeof SANDBOXED_FS_TOOLS;
export function sandboxedFsToolEnabled(name: SandboxedFsToolName, filesystem?: { trash?: unknown }): boolean {
  return name !== "fs_trash" || !!filesystem?.trash;
}
export function isSandboxedFsTool(name: unknown): name is SandboxedFsToolName {
  return typeof name === "string" && Object.hasOwn(SANDBOXED_FS_TOOLS, name);
}
