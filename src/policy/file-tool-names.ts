// Lowercase wire names shared by file isolation, permission checks and replay classification.
export const ACP_WRITE_TOOL_NAMES = Object.freeze([
  "write_file", "edit_file", "write", "edit", "write_to_file", "replace_file_content", "multi_replace_file_content",
  "move_file", "rename_file", "create_file", "patch_file",
]);
// A mutation alias is evidence of risk, not evidence of a native ACP tool.
export const WRITE_TOOL_NAMES = Object.freeze([
  ...ACP_WRITE_TOOL_NAMES, "apply_patch", "multiedit", "multi_edit", "notebookedit",
]);
export const DELETE_TOOL_NAMES = Object.freeze(["delete_file", "remove_file", "rm_file", "unlink_file"]);

export function isDeleteToolName(name: string): boolean {
  return /(?:^|_)(?:delete|remove|unlink)(?:_|$)/i.test(name);
}
