import { z } from "zod";
import { CRON_DELETE_TOOL, CRON_LIST_TOOL, CRON_UPSERT_TOOL } from "./brain-tool-schemas.js";
import type { CronToolName } from "./policy/brain-tools.js";

const schemas = new Map([CRON_LIST_TOOL, CRON_UPSERT_TOOL, CRON_DELETE_TOOL].map(t =>
  [t.name, z.fromJSONSchema(t.inputSchema as z.core.JSONSchema.BaseSchema)] as const));

// Validate the wire shape before offering a decision. Semantic validation uses the merged definition.
export function cronInput(name: CronToolName, args: unknown) {
  const parsed = schemas.get(name)!.safeParse(args);
  if (!parsed.success) return;
  const input = parsed.data as Record<string, unknown>;
  if (name === "cron_upsert" && (Object.keys(input).length <= 2 ||
      [input.at, input.cron, input.everyMinutes].filter(v => v != null).length > 1)) return;
  return input;
}
