export const MAX_MEMORY_BYTES = 16 * 1024;
export const TOPIC_SOFT_HINT_BYTES = 4096;
export const DEFAULT_MEMORY_SOFT_LIMIT_BYTES = 12 * 1024;
export const MAX_MEMORY_FILE_BYTES = 256 * 1024;
export type MemoryBudgetState = "normal" | "soft_warn" | "oversized";

export function classifyMemoryBudget(bytes: number, softLimitBytes = DEFAULT_MEMORY_SOFT_LIMIT_BYTES): MemoryBudgetState {
  if (!Number.isSafeInteger(softLimitBytes) || softLimitBytes <= 0 || softLimitBytes > MAX_MEMORY_BYTES)
    throw new RangeError("invalid_memory_soft_limit");
  return bytes > MAX_MEMORY_BYTES ? "oversized" : bytes >= softLimitBytes ? "soft_warn" : "normal";
}
