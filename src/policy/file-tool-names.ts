// Lowercase wire names shared by file isolation, permission checks and replay classification.
export const WRITE_TOOL_NAMES = Object.freeze([
  "write_file", "edit_file", "write", "edit", "write_to_file", "replace_file_content", "multi_replace_file_content",
  "move_file", "rename_file", "create_file", "patch_file", "apply_patch", "multiedit", "multi_edit", "notebookedit",
]);
export const DELETE_TOOL_NAMES = Object.freeze(["delete_file", "remove_file", "rm_file", "unlink_file"]);
