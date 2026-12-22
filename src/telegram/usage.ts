import { redact } from "../logger.js";
import { t, type Locale, type MessageKey } from "../i18n.js";
import { parseUsage, type UsageResult, type UsageFailureCode } from "../backend/registry.js";
export type { UsageResult };

const failureKeys: Record<UsageFailureCode, MessageKey> = {
  auth: "usageAuth", region: "usageRegion", timeout: "usageTimeout", large: "usageLarge", failed: "usageFailed",
};
export function formatUsageResult(result: UsageResult, locale: Locale = "en"): string {
  if (result.kind === "error") return t(locale, failureKeys[result.code] ?? "usageFailed");
  if (!result.groups.length) return t(locale, "usageEmpty");
  return t(locale, "usageTitle") + "\n\n" + result.groups.map(group =>
    (group.name === undefined ? t(locale, "usageGroup") : redact(group.name, locale)) + "\n" + (group.buckets.length ? group.buckets.map(bucket => {
      const label = [bucket.window, bucket.name, bucket.id].map(value => value?.trim()).find(Boolean);
      const window = redact(label ?? t(locale, "notProvided"), locale);
      return bucket.disabled ? t(locale, "usageDisabled", { window }) :
        t(locale, "usageBucket", { window,
          remaining: bucket.remaining === undefined ? t(locale, "notMeasured") : (bucket.remaining * 100).toFixed(1) + "%",
          reset: bucket.reset ?? t(locale, "notProvided") });
    }).join("\n") : t(locale, "usageNoWindows"))).join("\n\n");
}
export function formatUsage(output: string, locale: Locale = "en"): string {
  return formatUsageResult(parseUsage(output), locale);
}
