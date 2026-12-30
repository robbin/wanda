import { z } from "zod";
import { SANDBOXED_FS_TOOLS, type SandboxedFsToolName } from "./policy/sandboxed-fs-tools.js";

const path = z.string().min(1).max(4096), text = z.string().max(512 * 1024);
const limit = z.int().positive().optional(), depth = z.int().positive().optional();
export const fsInputs = {
  fs_read: z.strictObject({ path, offset: z.int().nonnegative().optional(), limit }),
  fs_write: z.strictObject({ path, content: text, createOnly: z.boolean().optional() }),
  fs_edit: z.strictObject({ path, oldText: text.min(1), newText: text, replaceAll: z.boolean().optional() }),
  fs_trash: z.strictObject({ path, expectedVersion: z.string().regex(/^[a-f0-9]{64}$/) }),
  fs_list: z.strictObject({ path, depth, limit }),
  fs_search: z.strictObject({ path, query: z.string().min(1).max(1024), caseSensitive: z.boolean().optional(),
    filename: z.string().min(1).max(256).optional(), depth, limit }),
} satisfies Record<SandboxedFsToolName, z.ZodType>;

function tool<N extends SandboxedFsToolName>(name: N, description: string) {
  const { $schema, ...inputSchema } = z.toJSONSchema(fsInputs[name]);
  return { name, description, inputSchema, annotations: { readOnlyHint: SANDBOXED_FS_TOOLS[name].readOnly } };
}
export const FS_READ_TOOL = tool("fs_read", "Read bounded UTF-8 text and the SHA-256 version of the complete original file. Optional zero-based line offset and line count limit.");
export const FS_WRITE_TOOL = tool("fs_write", "Atomically write UTF-8 text. Set createOnly to refuse replacement.");
export const FS_EDIT_TOOL = tool("fs_edit", "Replace an exact, unique substring or set replaceAll for every literal occurrence.");
export const FS_LIST_TOOL = tool("fs_list", "List permitted files and directories relative to path. Default depth: 1.");
export const FS_SEARCH_TOOL = tool("fs_search", "Search permitted text files for a literal string, ignoring case by default. Optional filename suffix.");
export const FS_TRASH_TOOL = tool("fs_trash", "Move a permitted file to recoverable trash only on explicit user request. First read the file and pass its version as expectedVersion. Never retry a stopRetry result.");
export const SANDBOXED_FS_TOOL_SCHEMAS = [FS_READ_TOOL, FS_WRITE_TOOL, FS_EDIT_TOOL, FS_LIST_TOOL, FS_SEARCH_TOOL, FS_TRASH_TOOL];
