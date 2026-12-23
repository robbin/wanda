import { ToolSession, runToolSession } from "./protocol.js";
export { MCP_VERSIONS, MAX_MCP_FRAME_BYTES } from "./protocol.js";
import { isPlainObject as object } from "../core/values.js";
import { runCronTool } from "../bridge/cron/tools.js";
import type { CronToolOptions } from "../backend/types.js";
import { brainToolEnabled, confirmInDefault, isBrainTool, isCronTool } from "../policy/brain-tools.js";
import { BRAIN_TOOL_SCHEMAS } from "../brain-tool-schemas.js";
export * from "../brain-tool-schemas.js";
import type { Readable, Writable } from "node:stream";
import { queryHistory } from "../bridge/memory/history-query.js";
import { memoryList, memoryRead, memoryWrite, type MemoryFailure } from "../bridge/memory/store.js";
import type { HistoryOptions } from "../bridge/memory/history.js";
import { knowledgeSearch, type KnowledgeSearchOptions } from "../bridge/knowledge/search.js";
import { knowledgeOverview } from "../bridge/knowledge/overview.js";
import { knowledgeLinks } from "../bridge/knowledge/links.js";
import { knowledgeHealth } from "../bridge/knowledge/health.js";
import { knowledgeCapture } from "../bridge/knowledge/capture.js";

export type McpOptions = HistoryOptions & KnowledgeSearchOptions & CronToolOptions & { mcpEnabled?: boolean };
export class McpSession extends ToolSession {
  protected readonly serverName = "wanda-brain";
  private writeFailures = 0;
  private captureFailures = 0;
  private cronFailures = 0;
  constructor(private options?: McpOptions) { super(); }
  protected listTools() { return BRAIN_TOOL_SCHEMAS.filter(tool => brainToolEnabled(tool.name, this.options)); }
  protected callTool(name: unknown, args: unknown) {
    if (!isBrainTool(name)) return;
    const unavailable: MemoryFailure = { kind: "error", error: "unavailable", message: "Tool unavailable or disabled." };
    const stopped: MemoryFailure = { kind: "error", error: "circuit_open", stopRetry: true, message: "Three consecutive memory_write failures. Stop retrying, do not bypass via other editors, and reply directly to the user." };
    const captureStopped: MemoryFailure = { kind: "error", error: "circuit_open", stopRetry: true, message: "Three consecutive knowledge_capture failures. Stop retrying and reply directly to the user." };
    const cronWrite = confirmInDefault(name);
    const cronStopped = { kind: "error", error: "circuit_open", stopRetry: true, message: "Three consecutive schedule write failures. Stop retrying; do not bypass the tools." };
    let response;
    try {
      if (name === "memory_write" && this.writeFailures >= 3) response = stopped;
      else if (name === "knowledge_capture" && this.captureFailures >= 3) response = captureStopped;
      else if (!this.options || this.options.mcpEnabled === false) response = unavailable;
      // Direct history calls retain the query layer's distinct "disabled" response.
      else if (name === "session_search") response = queryHistory(this.options, args);
      else if (!brainToolEnabled(name, this.options)) response = unavailable;
      else if (cronWrite && this.options.cronTools !== "full") response = unavailable;
      else if (cronWrite && this.cronFailures >= 3) response = cronStopped;
      else if (isCronTool(name)) response = runCronTool(this.options, name, args);
      else if (name === "knowledge_search") response = knowledgeSearch(this.options, args);
      else if (name === "knowledge_overview") response = knowledgeOverview(this.options, args);
      else if (name === "knowledge_links") response = knowledgeLinks(this.options, args);
      else if (name === "knowledge_health") response = knowledgeHealth(this.options, args);
      else if (name === "knowledge_capture") response = knowledgeCapture(this.options, args);
      else if (name === "memory_list") {
        if (!object(args) || Object.keys(args).some(k => k !== "includeDormant") ||
            (args.includeDormant !== undefined && typeof args.includeDormant !== "boolean")) {
          response = { kind: "error", error: "invalid_input", message: "memory_list accepts only an optional includeDormant boolean." };
        } else {
          response = memoryList(this.options, args.includeDormant);
        }
      }
      else if (name === "memory_read") {
        if (!object(args) || Object.keys(args).some(k => k !== "topic" && k !== "dormant") ||
            (args.dormant !== undefined && typeof args.dormant !== "boolean") || (args.topic !== undefined && typeof args.topic !== "string")) {
          response = { kind: "error", error: "invalid_input", message: "memory_read accepts an optional topic slug and dormant boolean." };
        } else {
          response = memoryRead(this.options, args.topic, { dormant: args.dormant });
        }
      }
      else if (name === "memory_write") response = memoryWrite(this.options, args);
      else response = unavailable;
    } catch { response = unavailable; }
    if (cronWrite && this.options?.cronTools === "full") {
      if (response.kind !== "error") this.cronFailures = 0;
      else if (++this.cronFailures >= 3) response = { ...response, stopRetry: true, message: cronStopped.message };
    } else if (name === "memory_write") {
      if (response.kind !== "error") this.writeFailures = 0;
      else if (++this.writeFailures >= 3) response = { ...response, stopRetry: true, message: stopped.message };
    } else if (name === "knowledge_capture") {
      if (response.kind !== "error") this.captureFailures = 0;
      else if (++this.captureFailures >= 3) response = { ...response, stopRetry: true, message: captureStopped.message };
    }
    return { content: [{ type: "text", text: JSON.stringify(response) }], ...(response.kind === "error" ? { isError: true } : {}) };
  }
}
export function runMcp(input: Readable, output: Writable, options?: McpOptions): Promise<void> {
  return runToolSession(input, output, new McpSession(options));
}
