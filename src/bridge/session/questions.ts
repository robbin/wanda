import type { ElicitationRequest } from "../../backend/types.js";

import type { CardStatus } from "../../i18n.js";

interface TextLimits { minLength: number; maxLength: number }
export interface QuestionOption { value: string; label: string }
export type QuestionForm =
  | { kind: "single"; field: string; options: QuestionOption[]; other?: { field: string } & TextLimits }
  | { kind: "multiple"; field: string; options: QuestionOption[]; minItems: number; maxItems: number }
  | ({ kind: "text"; field: string } & TextLimits);
export interface PendingQuestion {
  token: string; chatId: string; sessionId: string; request: ElicitationRequest; form: QuestionForm;
  text: string; selected: Set<number>; seenCallbacks: Set<string>; messageId?: number; status?: CardStatus;
}
function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
function supportedKeys(value: Record<string, unknown>, keys: string[]): boolean {
  return Object.keys(value).every(key => keys.includes(key));
}
function integer(value: unknown, fallback: number): number | undefined {
  if (value === undefined) return fallback;
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}
function limits(field: Record<string, unknown>): TextLimits | undefined {
  const minLength = integer(field.minLength, 0), maxLength = integer(field.maxLength, 10000);
  return minLength !== undefined && maxLength !== undefined && maxLength >= minLength ? { minLength, maxLength } : undefined;
}
function choices(field: Record<string, unknown>): QuestionOption[] | undefined {
  let result: QuestionOption[];
  if (Array.isArray(field.enum) && field.oneOf === undefined) {
    if (!field.enum.every(value => typeof value === "string")) return;
    result = field.enum.map(value => ({ value, label: value }));
  } else if (Array.isArray(field.oneOf) && field.enum === undefined) {
    result = [];
    for (const candidate of field.oneOf) {
      const option = object(candidate);
      if (!option || typeof option.const !== "string" || (option.type !== undefined && option.type !== "string") ||
        !supportedKeys(option, ["const", "title", "description", "type"]) ||
        (option.title !== undefined && typeof option.title !== "string")) return;
      result.push({ value: option.const, label: typeof option.title === "string" ? option.title : option.const });
    }
  } else return;
  // Leave room for submit/cancel, and keep callback indices small.
  if (!result.length || result.length > 96 || new Set(result.map(o => o.value)).size !== result.length) return;
  return result;
}
const stringKeys = ["type", "title", "description", "default", "enum", "oneOf", "minLength", "maxLength"];
export function parseQuestionForm(schema: unknown): QuestionForm | undefined {
  const root = object(schema), properties = object(root?.properties);
  if (!root || root.type !== "object" || !properties ||
    !supportedKeys(root, ["type", "title", "description", "properties", "required", "additionalProperties", "$schema"]) ||
    (root.additionalProperties !== undefined && typeof root.additionalProperties !== "boolean")) return;
  const entries = Object.entries(properties);
  if (!entries.length || entries.length > 2 || entries.some(([key]) =>
    !key || key.length > 200 || /[\x00-\x1f]/.test(key) || ["__proto__", "constructor", "prototype"].includes(key))) return;
  if (root.required !== undefined && (!Array.isArray(root.required) ||
    !root.required.every(key => typeof key === "string" && Object.hasOwn(properties, key)))) return;
  const primary = entries.length === 1 ? entries[0] : entries.find(([key]) => !key.endsWith("_other"));
  if (!primary) return;
  const [field, raw] = primary, value = object(raw);
  if (!value) return;
  if (value.type === "string" && supportedKeys(value, stringKeys)) {
    const textLimits = limits(value);
    if (!textLimits) return;
    if (value.enum !== undefined || value.oneOf !== undefined) {
      const options = choices(value);
      if (!options || options.some(o => [...o.value].length < textLimits.minLength || [...o.value].length > textLimits.maxLength)) return;
      const otherEntry = entries.find(([key]) => key !== field);
      let other: ({ field: string } & TextLimits) | undefined;
      if (otherEntry) {
        const [otherField, otherRaw] = otherEntry, otherValue = object(otherRaw);
        if (!otherField.endsWith("_other") || !otherValue || otherValue.type !== "string" ||
          otherValue.enum !== undefined || otherValue.oneOf !== undefined || !supportedKeys(otherValue, stringKeys)) return;
        const otherLimits = limits(otherValue);
        if (!otherLimits) return;
        other = { field: otherField, ...otherLimits };
      }
      return { kind: "single", field, options, other };
    }
    if (entries.length === 1) return { kind: "text", field, ...textLimits };
  }
  if (value.type === "array" && entries.length === 1 &&
    supportedKeys(value, ["type", "title", "description", "default", "items", "minItems", "maxItems", "uniqueItems"])) {
    const items = object(value.items);
    if (!items || (items.type !== undefined && items.type !== "string") ||
      !supportedKeys(items, ["type", "enum", "oneOf", "title", "description"]) ||
      (value.uniqueItems !== undefined && typeof value.uniqueItems !== "boolean")) return;
    const options = choices(items);
    if (!options) return;
    const minItems = integer(value.minItems, 0), maxItems = integer(value.maxItems, options.length);
    if (minItems === undefined || maxItems === undefined || minItems > maxItems || minItems > options.length) return;
    return { kind: "multiple", field, options, minItems, maxItems: Math.min(maxItems, options.length) };
  }
  return;
}
export function questionTextTarget(form: QuestionForm): ({ field: string } & TextLimits) | undefined {
  return form.kind === "text" ? form : form.kind === "single" ? form.other : undefined;
}
