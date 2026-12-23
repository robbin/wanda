// Shared authorization facts only. Each adapter authenticates its own wire identity.
export const BRAIN_TOOLS = {
  session_search: { readOnly: true, requires: "history" },
  memory_read: { readOnly: true, requires: "memory" },
  memory_list: { readOnly: true, requires: "memory" },
  memory_write: { readOnly: false, requires: "memory" },
  knowledge_search: { readOnly: true, requires: "knowledge" },
  knowledge_overview: { readOnly: true, requires: "knowledge" },
  knowledge_links: { readOnly: true, requires: "knowledge" },
  knowledge_health: { readOnly: true, requires: "knowledge" },
  knowledge_capture: { readOnly: false, requires: "knowledge" },
  cron_list: { readOnly: true, requires: "cron", confirmInDefault: false, allowInIsolated: true },
  cron_upsert: { readOnly: false, requires: "cron", confirmInDefault: true, allowInIsolated: false },
  cron_delete: { readOnly: false, requires: "cron", confirmInDefault: true, allowInIsolated: false },
} as const;

export type BrainToolName = keyof typeof BRAIN_TOOLS;
export function isBrainTool(name: unknown): name is BrainToolName {
  return typeof name === "string" && Object.hasOwn(BRAIN_TOOLS, name);
}

export type CronTools = "none" | "readonly" | "full";
export type CronToolName = { [K in BrainToolName]: typeof BRAIN_TOOLS[K]["requires"] extends "cron" ? K : never }[BrainToolName];
export type BrainWriteTool = { [K in BrainToolName]: typeof BRAIN_TOOLS[K]["readOnly"] extends false ? K : never }[BrainToolName];
export function isCronTool(name: unknown): name is CronToolName {
  return isBrainTool(name) && BRAIN_TOOLS[name].requires === "cron";
}
export function confirmInDefault(name: unknown): name is CronToolName & BrainWriteTool {
  const tool = isBrainTool(name) && BRAIN_TOOLS[name];
  return !!tool && "confirmInDefault" in tool && tool.confirmInDefault;
}
export function allowInIsolated(name: BrainToolName) {
  const tool = BRAIN_TOOLS[name];
  return !("allowInIsolated" in tool) || tool.allowInIsolated;
}

export function cronMount(value: unknown): CronTools {
  return value === "full" || value === "readonly" ? value : "none";
}

export function brainToolEnabled(name: BrainToolName, config?: {
  mcpEnabled?: boolean; historyArchiveEnabled?: boolean; knowledgeRoot?: string; cronTools?: CronTools;
}): boolean {
  if (config?.mcpEnabled === false) return false;
  switch (BRAIN_TOOLS[name].requires) {
    case "cron": return config?.cronTools === "full" || config?.cronTools === "readonly" && BRAIN_TOOLS[name].readOnly;
    case "memory": return true;
    case "history": return config?.historyArchiveEnabled !== false;
    case "knowledge": return !!config?.knowledgeRoot;
  }
}
