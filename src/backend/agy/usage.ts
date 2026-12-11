import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable } from "node:stream";
import { z } from "zod";
import { stopProcessGroup } from "../process-group.js";
import { captureProcessFingerprint } from "../../ops/process-fingerprint.js";
import { sanitizeChildEnv } from "../../config.js";
import { redact } from "../../logger.js";
import { t, type Locale, type MessageKey } from "../../i18n.js";

export const USAGE_TIMEOUT_MS = 18000;
export const USAGE_MAX_BYTES = 1024 * 1024;
export type UsageFailureCode = "auth" | "region" | "timeout" | "large" | "failed";
type Failure = UsageFailureCode;
class UsageFailure extends Error { constructor(readonly kind: Failure) { super(kind); } }
const failureKeys: Record<Failure, MessageKey> = {
  auth: "usageAuth", region: "usageRegion", timeout: "usageTimeout", large: "usageLarge", failed: "usageFailed",
};
function classify(text: string): Failure {
  if (/region|location|country|not.?eligible|eligibility|地区|资格/i.test(text)) return "region";
  if (/unauthenticated|unauthorized|authentication|not.?logged|log.?in|sign.?in|oauth|accounts\.google|登录/i.test(text)) return "auth";
  return "failed";
}
const bucketSchema = z.object({
  id: z.string().nullish(), name: z.string().nullish(), window: z.string(),
  remaining_fraction: z.number().finite().min(0).max(1).nullish(), reset_time: z.string().nullish(), disabled: z.boolean().nullish(),
});
const usageSchema = z.object({ status: z.literal("SUCCESS"), command: z.object({ data: z.object({
  groups: z.array(z.object({ id: z.string().nullish(), name: z.string().nullish(), buckets: z.array(bucketSchema) })),
}) }) });
export type UsageResult =
  | { kind: "success"; groups: Array<{ id?: string; name?: string; buckets: Array<{
    id?: string; window: string; remaining?: number; reset?: string; disabled: boolean;
  }> }> }
  | { kind: "error"; code: UsageFailureCode };
export function parseUsage(output: string): UsageResult {
  let raw: unknown;
  try { raw = JSON.parse(output); } catch { return { kind: "error", code: classify(output) }; }
  const parsed = usageSchema.safeParse(raw);
  if (!parsed.success) return { kind: "error", code: classify(output) };
  // Only validated, bounded display fields escape this parser, never raw output.
  const clean = (value: string, max: number) => redact(value).replace(/[\x00-\x1f\x7f-\x9f]/g, " ").slice(0, max);
  return { kind: "success", groups: parsed.data.command.data.groups.map(group => ({
    id: group.id == null ? undefined : clean(group.id, 120),
    name: group.name == null && group.id == null ? undefined : clean(group.name ?? group.id!, 120),
    buckets: group.buckets.map(bucket => {
      const date = bucket.reset_time ? Date.parse(bucket.reset_time) : NaN;
      return { id: bucket.id == null ? undefined : clean(bucket.id, 120),
        window: clean(bucket.window, 40), remaining: bucket.remaining_fraction ?? undefined,
        reset: Number.isFinite(date) && date > 0 ? new Date(date).toISOString() : undefined, disabled: bucket.disabled === true };
    }),
  })) };
}
export interface GeminiQuotaSummary { remaining?: number; reset?: string; disabled: boolean }
export interface GeminiWeeklyQuotaInspection {
  status: "exhausted" | "available" | "unknown";
  remaining?: number; reset?: string; fiveHour?: GeminiQuotaSummary;
}
/** agy displays weekly remaining rounded to whole percents; <0.5% renders as 0% and rejects requests. */
export const GEMINI_WEEKLY_EXHAUSTED_EPSILON = 0.005;
/** IDs take precedence; never confuse third-party or short-window quota with Gemini weekly. */
export function inspectGeminiWeeklyQuota(result: UsageResult): GeminiWeeklyQuotaInspection {
  if (result.kind !== "success") return { status: "unknown" };
  const find = (id: string, window: string) => {
    const exact = result.groups.flatMap(group => group.buckets.filter(bucket => bucket.id === id));
    if (exact.length) return exact.length === 1 ? exact[0] : undefined;
    const legacy = result.groups.filter(group => /gemini/i.test(group.name ?? group.id ?? ""))
      .flatMap(group => group.buckets.filter(bucket => !bucket.id && bucket.window === window));
    return legacy.length === 1 ? legacy[0] : undefined;
  };
  const weekly = find("gemini-weekly", "weekly"), fiveHour = find("gemini-5h", "5h");
  const status = weekly?.disabled || (weekly?.remaining !== undefined && Number.isFinite(weekly.remaining) && weekly.remaining < GEMINI_WEEKLY_EXHAUSTED_EPSILON)
    ? "exhausted" : weekly?.remaining !== undefined && Number.isFinite(weekly.remaining) && weekly.remaining >= GEMINI_WEEKLY_EXHAUSTED_EPSILON
      ? "available" : "unknown";
  return { status, ...(weekly ? { remaining: weekly.remaining, reset: weekly.reset } : {}),
    ...(fiveHour ? { fiveHour: { remaining: fiveHour.remaining, reset: fiveHour.reset, disabled: fiveHour.disabled } } : {}) };
}
export const GEMINI_QUOTA_CACHE_MS = 60000;
/** Share one instance across the bot. Failed probes coalesce but are not cached. */
export class GeminiWeeklyQuotaProbe {
  private inFlight?: Promise<GeminiWeeklyQuotaInspection>;
  private cached?: { value: GeminiWeeklyQuotaInspection; until: number };
  private readonly now: () => number;
  private readonly ttlMs: number;
  constructor(private readonly query: () => Promise<UsageResult>, options: { ttlMs?: number; now?: () => number } = {}) {
    this.now = options.now ?? (() => performance.now());
    this.ttlMs = options.ttlMs ?? GEMINI_QUOTA_CACHE_MS;
  }
  probe(): Promise<GeminiWeeklyQuotaInspection> {
    if (this.inFlight) return this.inFlight;
    if (this.cached && this.now() < this.cached.until) return Promise.resolve(this.cached.value);
    this.inFlight = Promise.resolve().then(this.query).then(result => {
      const value = inspectGeminiWeeklyQuota(result);
      if (result.kind === "success") this.cached = { value, until: this.now() + this.ttlMs };
      return value;
    }, (): GeminiWeeklyQuotaInspection => ({ status: "unknown" })).finally(() => { this.inFlight = undefined; });
    return this.inFlight;
  }
}

export function formatUsageResult(result: UsageResult, locale: Locale = "en"): string {
  if (result.kind === "error") return t(locale, failureKeys[result.code] ?? "usageFailed");
  if (!result.groups.length) return t(locale, "usageEmpty");
  return t(locale, "usageTitle") + "\n\n" + result.groups.map(group =>
    (group.name === undefined ? t(locale, "usageGroup") : redact(group.name, locale)) + "\n" + (group.buckets.length ? group.buckets.map(bucket =>
      bucket.disabled ? t(locale, "usageDisabled", { window: redact(bucket.window, locale) }) :
        t(locale, "usageBucket", { window: redact(bucket.window, locale),
          remaining: bucket.remaining === undefined ? t(locale, "notMeasured") : (bucket.remaining * 100).toFixed(1) + "%",
          reset: bucket.reset ?? t(locale, "notProvided") })).join("\n") : t(locale, "usageNoWindows"))).join("\n\n");
}
export function formatUsage(output: string, locale: Locale = "en"): string {
  return formatUsageResult(parseUsage(output), locale);
}
interface UsageSpawnOptions { detached: true; stdio: ["ignore", "pipe", "pipe"]; env: NodeJS.ProcessEnv }
export interface UsageDependencies {
  spawn?: (binary: string, args: string[], options: UsageSpawnOptions) => ChildProcessByStdio<null, Readable, Readable>;
  stop?: typeof stopProcessGroup;
  captureFingerprint?: typeof captureProcessFingerprint;
  timeoutMs?: number;
  signal?: AbortSignal;
}
export async function queryUsage(binary: string, dependencies: UsageDependencies = {}): Promise<UsageResult> {
  let child: ChildProcessByStdio<null, Readable, Readable> | undefined;
  let expectedStartTime: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  let answer: UsageResult;
  try {
    if (dependencies.signal?.aborted) throw new UsageFailure("failed");
    const env = sanitizeChildEnv();
    child = (dependencies.spawn ?? ((command, args, options) => spawn(command, args, options)))(
      binary, ["-p", "/usage", "--output-format", "json"], { detached: true, stdio: ["ignore", "pipe", "pipe"], env });
    expectedStartTime = (dependencies.captureFingerprint ?? captureProcessFingerprint)(child.pid)?.startTime;
    const { stdout, stderr, code } = await new Promise<{ stdout: string; stderr: string; code: number | null }>((resolve, reject) => {
      const out: Buffer[] = [], err: Buffer[] = [];
      let bytes = 0, settled = false;
      const fail = (kind: Failure) => { if (!settled) { settled = true; reject(new UsageFailure(kind)); } };
      const collect = (target: Buffer[]) => (chunk: Buffer) => {
        if (settled) return;
        bytes += chunk.byteLength;
        if (bytes > USAGE_MAX_BYTES) { fail("large"); return; }
        target.push(chunk);
      };
      child!.stdout.on("data", collect(out)); child!.stderr.on("data", collect(err));
      child!.stdout.on("error", () => fail("failed")); child!.stderr.on("error", () => fail("failed"));
      child!.on("error", () => fail("failed"));
      child!.on("close", code => {
        if (!settled) { settled = true; resolve({ stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8"), code }); }
      });
      timer = setTimeout(() => fail("timeout"), dependencies.timeoutMs ?? USAGE_TIMEOUT_MS);
      timer.unref();
      abort = () => fail("failed");
      dependencies.signal?.addEventListener("abort", abort, { once: true });
      if (dependencies.signal?.aborted) abort();
    });
    if (code !== 0) throw new UsageFailure(classify(stdout + "\n" + stderr));
    answer = parseUsage(stdout);
    // Error output can be on stderr even when the CLI exits with status zero.
    if (answer.kind === "error" && answer.code === "failed") answer = { kind: "error", code: classify(stdout + "\n" + stderr) };
  } catch (error) { answer = { kind: "error", code: error instanceof UsageFailure ? error.kind : "failed" }; }
  finally {
    if (timer) clearTimeout(timer);
    if (abort) dependencies.signal?.removeEventListener("abort", abort);
    // Reap the entire detached group on success too: workers may outlive the CLI leader.
    if (child) {
      try { await (dependencies.stop ?? stopProcessGroup)(child.pid, { expectedStartTime }); }
      catch { answer = { kind: "error", code: "failed" }; }
      child.stdout.destroy(); child.stderr.destroy();
    }
  }
  return answer!;
}
