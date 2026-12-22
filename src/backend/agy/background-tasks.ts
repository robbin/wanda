import { relayedSubagentToolCallId } from "./quirks.js";
export const MAX_BACKGROUND_TOOL_IDS = 2048;
const toolTitles = new Set(["run_command", "invoke_subagent", "schedule", "swarm", "swarm_wait", "read_board", "post_message", "call_mcp_tool"]);
const passiveTools = new Set(["mcp", "call_mcp_tool", "read_board", "post_message"]);

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : {};

/** Inspect known output shapes transiently; retain neither output nor task IDs. */
function texts(update: Record<string, unknown>): string[] {
  const output = update.rawOutput, fields = record(output);
  const result = [output, fields.output, fields.text, fields.content]
    .filter((v): v is string => typeof v === "string");
  if (Array.isArray(update.content)) for (const entry of update.content) {
    const block = record(entry), content = record(block.content);
    if (block.type === "content" && content.type === "text" && typeof content.text === "string")
      result.push(content.text);
  }
  return result;
}

interface Guard {
  scope: "turn" | "transport";
  kind: "command" | "async" | "unknown";
  turnId?: string;
  releasable?: boolean;
}

/** Live evidence only. A completed launcher is NOT a completed job. Ordinary
 * callback-based jobs protect their turn; daemons/cron protect the transport.
 */
export class BackgroundTasks {
  private pending = new Map<string, Guard>();
  // ACP updates may omit name/kind. Remember only classification metadata so a
  // later file/MCP output cannot be mistaken for an unnamed shell launcher.
  private tools = new Map<string, { name?: string; kind?: string }>();
  // Retain a bounded window of identities, never payloads, to prevent recent
  // late launcher echoes from resurrecting an already released scope.
  private released = new Set<string>();
  get size() { return this.pending.size; }
  has(id: string) { return this.pending.has(id); }
  counts(): { total: number; turn: number; transport: number } {
    let turn = 0, transport = 0;
    for (const guard of this.pending.values()) {
      if (guard.scope === "turn") turn++;
      else transport++;
    }
    return { total: this.pending.size, turn, transport };
  }

  endTurn(turnId: string) {
    for (const guard of this.pending.values())
      if (guard.scope === "turn" && guard.turnId === turnId) guard.releasable = true;
  }
  startTurn(turnId: string) {
    for (const [id, guard] of this.pending) {
      if (guard.scope !== "turn") continue;
      if (guard.releasable) this.release(id);
      // Autonomous live work without an SDK turn is protected through the next
      // turn, not mistaken for historical work or silently discarded.
      else guard.turnId ??= turnId;
    }
  }
  private release(id: string) {
    this.pending.delete(id);
    this.tools.delete(id);
    this.released.add(id);
    if (this.released.size > MAX_BACKGROUND_TOOL_IDS) this.released.delete(this.released.values().next().value!);
  }
  private pruneTools() {
    // Evict oldest inactive metadata first. Live guards are never sacrificed to
    // a cache budget: only their metadata may exceed the limit until they exit.
    for (const id of this.tools.keys()) {
      if (this.tools.size <= MAX_BACKGROUND_TOOL_IDS) break;
      if (!this.pending.has(id)) this.tools.delete(id);
    }
  }
  update(update: Record<string, unknown>, turnId?: string) {
    const id = update.toolCallId;
    if (typeof id !== "string" || relayedSubagentToolCallId.test(id)) return;
    const name = typeof update.name === "string" ? update.name
      : typeof update.title === "string" && toolTitles.has(update.title) ? update.title : undefined;
    this.observe(id, name, update, turnId, typeof update.kind === "string" ? update.kind : undefined);
  }
  observe(
    id: string,
    name: string | undefined,
    update: Record<string, unknown>,
    turnId?: string,
    toolKind?: string,
  ) {
    if (this.released.has(id)) return;
    const previous = this.tools.get(id);
    // MCP and board identities outlive sparse frames, even when a later title resembles a launcher.
    if (update.mcp) name = "mcp";
    else if (previous?.name && passiveTools.has(previous.name)) name = previous.name;
    name ??= previous?.name;
    toolKind ??= previous?.kind;
    if (name !== undefined || toolKind !== undefined) this.tools.set(id, { name, kind: toolKind });
    if (name && passiveTools.has(name)) {
      this.pruneTools();
      return;
    }
    const input = record(update.rawInput), old = this.pending.get(id);
    const isAsyncLaunch = name === "invoke_subagent" || name === "schedule" || name === "swarm_wait" ||
      (name === "swarm" && input.action === "add");
    // Only shell/command tools (or unnamed non-file/search tools) can launch a
    // background task via output prose. File reads/edits/MCP outputs may quote
    // literal strings such as "Tool is running as a background task" or "task id:".
    const canEmitBackgroundText = name === "run_command" ||
      (name === undefined && (toolKind === undefined || toolKind === "execute" || toolKind === "other"));
    const backgroundText = canEmitBackgroundText && texts(update).some(text =>
      /Tool is running as a background task|\btask\s+id\s*:/i.test(text));
    const persistent =
      (canEmitBackgroundText && input.IsDaemon === true) ||
      (name === "schedule" &&
        typeof input.CronExpression === "string" && input.CronExpression.trim().length > 0);
    const nextKind = old?.kind === "async" ? "async" :
      old?.kind === "command" || name === "run_command" ? "command" :
      isAsyncLaunch ? "async" : "unknown";
    // Name evidence may arrive in a frame without background text or exit data.
    if (old) old.kind = nextKind;
    const exit = record(update.rawOutput).exit_code;
    if (old && (old.scope === "transport" || nextKind === "command") && !backgroundText &&
        typeof exit === "number" && Number.isFinite(exit) &&
        (update.status === "completed" || update.status === "failed")) {
      this.release(id);
      return;
    }
    if (persistent || backgroundText || isAsyncLaunch) {
      // Partial updates never downgrade a persistent guard or change its owner.
      this.pending.set(id, {
        scope: persistent || old?.scope === "transport" ? "transport" : "turn",
        kind: nextKind,
        turnId: old?.turnId ?? turnId,
        releasable: old?.releasable,
      });
    }
    this.pruneTools();
  }
}
