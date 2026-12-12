import type { ContextUsage } from "../backend/types.js";
import { t, type Locale } from "../i18n.js";
import { redact } from "../logger.js";
import { openingFence, closingFence, escapeHtml, markdownToHtml, renderTables, type Fence } from "./markdown.js";
export { renderTables };
export function formatContextUsage(usage: ContextUsage | undefined, locale: Locale = "en"): string {
  if (!usage) return t(locale, "contextUnknown");
  const tokens = (n: number) => n >= 1000 ? (n / 1000).toFixed(1) + "k" : String(n);
  const percent = (Math.min(usage.used / usage.size, Number.MAX_VALUE / 100) * 100).toFixed(1);
  return t(locale, "context", { used: tokens(usage.used), size: tokens(usage.size), percent });
}
export function formatReplyFooter(elapsedMs: number, metadata: { model?: string; effort?: string; contextUsage?: ContextUsage }, locale: Locale = "en"): string {
  const seconds = Math.max(0, elapsedMs) / 1000;
  const duration = seconds < 60 ? seconds.toFixed(1) + "s" : Math.floor(seconds / 60) + "m " + Math.floor(seconds % 60) + "s";
  const parts = ["⏱ " + duration];
  const label = (value?: string) => {
    const clean = redact(value ?? "", locale).replace(/\s+/g, " ").trim();
    // Bound untrusted backend labels after redaction, even if every character needs escaping.
    return clean.length <= 200 ? clean : clean.slice(0, 199).replace(/[\uD800-\uDBFF]$/, "") + "…";
  };
  const model = label(metadata.model), effort = label(metadata.effort);
  if (model) parts.push(effort ? model + " (" + effort + ")" : model);
  const usage = metadata.contextUsage;
  if (usage && usage.size > 0) parts.push(Math.round(usage.used / usage.size * 100) + "%");
  return parts.join(" · ");
}
export const TELEGRAM_LIMIT = 4096;
interface FenceEvent { index: number; open?: Fence }
export function splitText(text: string, limit = TELEGRAM_LIMIT): string[] {
  if (!Number.isInteger(limit) || limit < 32) throw new Error("segment_limit_too_small");
  if (!text) return [];
  // A pathological multi-kilobyte info string cannot fit in a reopened fence.
  // Keep it as code content instead of discarding or splitting the fence header.
  let normalizingOpen: Fence | undefined;
  text = text.split("\n").map(line => {
    if (normalizingOpen) { if (closingFence(line, normalizingOpen)) normalizingOpen = undefined; return line; }
    normalizingOpen = openingFence(line);
    if (!normalizingOpen) return line;
    const raw = line.slice(line.indexOf(normalizingOpen.marker) + normalizingOpen.marker.length);
    return raw.length > Math.max(0, Math.min(80, Math.floor(limit / 3) - 4, limit - 2 * normalizingOpen.marker.length - 10))
      ? normalizingOpen.marker + "\n" + raw : line;
  }).join("\n");
  const events: FenceEvent[] = [];
  const fenceLines: Array<{ start: number; end: number }> = [];
  let activeFence: Fence | undefined, position = 0, reserve = 4;
  for (const line of text.split("\n")) {
    const end = Math.min(text.length, position + line.length + 1);
    const next = activeFence ? (closingFence(line, activeFence) ? undefined : activeFence) : openingFence(line);
    if (next !== activeFence) {
      activeFence = next;
      // An enormous delimiter itself cannot be reopened within the budget. In that
      // pathological case keep source chunks bounded rather than looping forever.
      const reopen = activeFence && 3 * activeFence.marker.length + activeFence.info.length + 4 <= limit ? activeFence : undefined;
      events.push({ index: end, open: reopen }); fenceLines.push({ start: position, end });
      reserve = Math.max(reserve, (reopen?.marker.length ?? 0) + 1);
    }
    position = end;
  }
  const fenceAt = (index: number): Fence | undefined => {
    let open: Fence | undefined;
    for (const event of events) { if (event.index > index) break; open = event.open; }
    return open;
  };
  const chunks: string[] = [];
  let offset = 0;
  while (offset < text.length) {
    const active = fenceAt(offset);
    const prefix = offset > 0 && active ? active.marker + active.info + "\n" : "";
    const budget = limit - prefix.length - reserve;
    let end = Math.min(text.length, offset + budget);
    if (end < text.length) {
      const paragraph = text.lastIndexOf("\n\n", end - 2);
      const line = text.lastIndexOf("\n", end - 1);
      const candidate = paragraph > offset ? paragraph + 2 : line > offset ? line + 1 : end;
      // Avoid emitting an empty code block just because its opening newline fits.
      const opening = events.find(e => e.index === candidate && e.open !== undefined);
      if (!opening) end = candidate;
      const fence = fenceLines.find(f => f.start < end && f.end > end && f.start >= offset);
      if (fence && fence.start > offset) end = fence.start;
      else if (fence && fence.end - offset <= budget) end = fence.end;
      // Never split a UTF-16 surrogate pair.
      if (end > offset && /[\uD800-\uDBFF]/.test(text[end - 1]!)) end--;
    }
    if (end <= offset) end = Math.min(text.length, offset + budget);
    const closing = fenceAt(end);
    const suffix = closing ? "\n" + closing.marker : "";
    chunks.push(prefix + text.slice(offset, end) + suffix);
    offset = end;
  }
  return chunks;
}
/** Lossless plain-text splitter: never rewrites Markdown fences, trims, or splits surrogate pairs. */
export function splitPlainText(text: string, limit = TELEGRAM_LIMIT): string[] {
  if (!Number.isInteger(limit) || limit < 32) throw new Error("segment_limit_too_small");
  if (!text) return [];
  const chunks: string[] = [];
  let offset = 0;
  while (offset < text.length) {
    let end = Math.min(text.length, offset + limit);
    if (end < text.length) {
      const paragraph = text.lastIndexOf("\n\n", end - 2);
      const line = text.lastIndexOf("\n", end - 1);
      const candidate = paragraph > offset ? paragraph + 2 : line > offset ? line + 1 : end;
      if (candidate > offset && text.slice(offset, candidate).trim().length > 0 && text.slice(candidate).trim().length > 0) end = candidate;
      if (end > offset && /[\uD800-\uDBFF]/.test(text[end - 1]!)) end--;
    }
    if (end <= offset) end = Math.min(text.length, offset + limit);
    chunks.push(text.slice(offset, end));
    offset = end;
  }
  return chunks;
}
export function toSafeHtml(text: string): string { return markdownToHtml(text); }
export interface TelegramErrorShape { error_code?: number; description?: string; parameters?: { retry_after?: number } }
export function telegramError(error: unknown): TelegramErrorShape {
  if (!error || typeof error !== "object") return {};
  const value = error as TelegramErrorShape & { error?: TelegramErrorShape };
  return value.error ?? value;
}
// grammY uses abort-controller signals, which native AbortSignal.any rejects.
export interface AbortSignalLike {
  readonly aborted: boolean;
  addEventListener(type: "abort", listener: () => void): void;
  removeEventListener(type: "abort", listener: () => void): void;
}
export function bridgeAbortSignal(shutdown: AbortSignal, input?: AbortSignalLike): { signal: AbortSignal; cleanup: () => void } {
  if (!input) return { signal: shutdown, cleanup: () => {} };
  if (input instanceof AbortSignal) return { signal: AbortSignal.any([shutdown, input]), cleanup: () => {} };
  const controller = new AbortController();
  const cleanup = () => {
    shutdown.removeEventListener("abort", abort);
    input.removeEventListener("abort", abort);
  };
  const abort = () => { cleanup(); controller.abort(); };
  if (shutdown.aborted || input.aborted) controller.abort();
  else {
    try {
      shutdown.addEventListener("abort", abort);
      input.addEventListener("abort", abort);
      if (shutdown.aborted || input.aborted) abort();
    } catch (error) { cleanup(); throw error; }
  }
  return { signal: controller.signal, cleanup };
}
export function abortError(): Error { const error = new Error("operation_aborted"); error.name = "AbortError"; return error; }
export function checkAbort(signal?: AbortSignal): void { if (signal?.aborted) throw abortError(); }
// Also bounds callers/mocks that do not implement transport cancellation. Always observes late rejection.
export function abortable<T>(operation: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return operation;
  return new Promise<T>((resolve, reject) => {
    const abort = () => { signal.removeEventListener("abort", abort); reject(abortError()); };
    signal.addEventListener("abort", abort, { once: true });
    operation.then(value => { signal.removeEventListener("abort", abort); resolve(value); },
      error => { signal.removeEventListener("abort", abort); reject(error); });
    if (signal.aborted) abort();
  });
}
function retrySleep(ms: number, signal?: AbortSignal): Promise<void> {
  checkAbort(signal);
  return new Promise((resolve, reject) => {
    const abort = () => { clearTimeout(timer); signal?.removeEventListener("abort", abort); reject(abortError()); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", abort); resolve(); }, ms);
    timer.unref();
    signal?.addEventListener("abort", abort, { once: true });
  });
}
export async function telegramRetry<T>(operation: () => Promise<T>, sleep?: (ms: number) => Promise<void>, signal?: AbortSignal): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    checkAbort(signal);
    try { return await abortable(operation(), signal); }
    catch (error) {
      checkAbort(signal);
      const e = telegramError(error);
      if (e.error_code !== 429 || attempt >= 4) throw error;
      const seconds = e.parameters?.retry_after;
      const ms = typeof seconds === "number" && Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : 1000;
      await (sleep ? abortable(sleep(ms), signal) : retrySleep(ms, signal));
    }
  }
}
export interface FormattedChunk { plain: string; html?: string }
function formatChunk(plain: string, limit = Infinity): FormattedChunk {
  const html = toSafeHtml(plain);
  // Rule-only output must not become an empty Telegram message.
  return html.length > limit ? { plain } : { plain, html: html.trim() ? html : "—" };
}

export function replyChunks(text: string, footer?: string): FormattedChunk[] {
  // Bound both representations, including entity expansion and a possible plain-text retry.
  const chunks = splitText(renderTables(text)).map(plain => formatChunk(plain, footer ? TELEGRAM_LIMIT : Infinity));
  if (!footer) return chunks;
  const last = chunks.at(-1), italic = "<i>" + escapeHtml(footer) + "</i>";
  if (last?.html && last.html.length + 2 + italic.length <= TELEGRAM_LIMIT &&
      last.plain.length + 2 + footer.length <= TELEGRAM_LIMIT) {
    last.html += "\n\n" + italic;
    last.plain += "\n\n" + footer;
  } else if (italic.length <= TELEGRAM_LIMIT) {
    chunks.push({ plain: footer, html: italic });
  } else {
    // Even backend-supplied labels can be arbitrarily long.
    for (const plain of splitPlainText(footer)) chunks.push({ plain });
  }
  return chunks;
}

export async function sendFormatted<T>(text: string | FormattedChunk, send: (body: string, parseMode?: "HTML", signal?: AbortSignal) => Promise<T>,
  sleep?: (ms: number) => Promise<void>, signal?: AbortSignal): Promise<T> {
  const { plain, html } = typeof text === "string" ? formatChunk(text) : text;
  const sendPlain = () => telegramRetry(() => send(plain, undefined, signal), sleep, signal);
  if (!html) return sendPlain();
  try { return await telegramRetry(() => send(html, "HTML", signal), sleep, signal); }
  catch (error) {
    const e = telegramError(error);
    if (e.error_code === 400 && /parse entities|entity|unsupported start tag/i.test(e.description ?? ""))
      return sendPlain();
    throw error;
  }
}
