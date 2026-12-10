/** Observation only: never normalize protocol frames used for permission checks. */
export function unwrapMcpTool(update: Readonly<Record<string, unknown>>): {
  server: string; tool: string; qualifiedName: string; arguments: unknown;
} | undefined {
  if (update.name !== "call_mcp_tool") return;
  const input = update.rawInput ?? update.args;
  if (!input || typeof input !== "object" || Array.isArray(input)) return;
  const { ServerName, ToolName, Arguments } = input as Record<string, unknown>;
  if (typeof ServerName !== "string" || !ServerName.trim() ||
      typeof ToolName !== "string" || !ToolName.trim()) return;
  return { server: ServerName, tool: ToolName, qualifiedName: `${ServerName}.${ToolName}`, arguments: Arguments ?? {} };
}
