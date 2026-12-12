import { parseChatKey } from "../bridge/chat-key.js";
import { redactHistory, safeRegex, type HistoryHit, type HistorySearchResult } from "../bridge/memory/history.js";
import type { MessageKey } from "../i18n.js";

const MAX_CHUNK_VISIBLE = 3800;
const MAX_CHUNK_HTML = 3900;
const MAX_ENTITIES_PER_CHUNK = 80;
const MAX_HIGHLIGHTS_PER_BLOCK = 20;
const MAX_QUERY_DISPLAY_CHARS = 80;
const MAX_HIGHLIGHT_TERMS = 16;
const EXPANDABLE_THRESHOLD = 160;
const MONTH_PREFIX = /^(\d{4}-(?:0[1-9]|1[0-2]))(?:\s+|$)/;

type Translator = (key: MessageKey, params?: Record<string, string | number>) => string;
type OkHistoryResult = Extract<HistorySearchResult, { kind: "ok" }>;

export interface HistoryChunk {
  html: string;
  plain: string;
}

interface RenderBlock extends HistoryChunk {
  entities: number;
}

interface HistoryCard {
  ts: string;
  threadId?: number;
  kindTag?: "scheduled" | "async" | "partial";
  prevAnswerText?: string;
  userText?: string;
  assistantText?: string;
  nextAskText?: string;
}

const escapeHtml = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function truncateCodePoints(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length <= max ? text : chars.slice(0, max).join("") + "…";
}

function hitThreadId(hit: HistoryHit): number | undefined {
  return hit.threadId ?? parseChatKey(hit.chatKey).threadId;
}

function sameConversationAndSource(a: HistoryHit, b: HistoryHit): boolean {
  if (a.chatKey !== b.chatKey || hitThreadId(a) !== hitThreadId(b)) return false;
  return a.sessionId ? a.sessionId === b.sessionId : !b.sessionId;
}

function contextMatchesSource(hit: HistoryHit): boolean {
  if (hit.contextChatKey !== undefined && hit.contextChatKey !== hit.chatKey) return false;
  if (hit.contextChatKey !== undefined || hit.contextThreadId !== undefined) {
    const ctxThread = hit.contextThreadId ?? (hit.contextChatKey ? parseChatKey(hit.contextChatKey).threadId : undefined);
    if (ctxThread !== hitThreadId(hit)) return false;
  }
  return true;
}

/**
 * Only pair a user hit and an assistant hit when we have verified physical-order
 * proof that the user message precedes the assistant reply as adjacent neighbors
 * of the same turn (same file, same chat/topic, same session). Never merge on
 * reverse order or weak text overlap.
 */
function isVerifiedSameTurnPair(a: HistoryHit, b: HistoryHit): boolean {
  if (a.role === b.role || !sameConversationAndSource(a, b)) return false;
  if (!a.file || !b.file || a.file !== b.file) return false;
  const userHit = a.role === "user" ? a : b;
  const assistantHit = a.role === "assistant" ? a : b;

  // User must strictly precede assistant in archive physical order.
  if (userHit.offset !== undefined && assistantHit.offset !== undefined) {
    if (userHit.offset >= assistantHit.offset) return false;
  } else if (userHit.line !== undefined && assistantHit.line !== undefined) {
    if (userHit.line >= assistantHit.line) return false;
  } else {
    return false;
  }

  // Exact neighbor provenance from searchHistory (works even across interleaved sessions or >10m turns).
  const assistantLinksUser = assistantHit.contextRole === "user" && assistantHit.contextDirection === "before" &&
    ((assistantHit.contextOffset !== undefined && userHit.offset !== undefined && assistantHit.contextOffset === userHit.offset) ||
      (assistantHit.contextLine !== undefined && userHit.line !== undefined && assistantHit.contextLine === userHit.line));
  const userLinksAssistant = userHit.contextRole === "assistant" && userHit.contextDirection === "after" &&
    ((userHit.contextOffset !== undefined && assistantHit.offset !== undefined && userHit.contextOffset === assistantHit.offset) ||
      (userHit.contextLine !== undefined && assistantHit.line !== undefined && userHit.contextLine === assistantHit.line));
  return assistantLinksUser || userLinksAssistant;
}

function pickKindTag(hit: HistoryHit): HistoryCard["kindTag"] {
  if (hit.origin === "scheduled" || hit.kind === "scheduled") return "scheduled";
  if (hit.kind === "async") return "async";
  if (hit.kind === "partial") return "partial";
  return undefined;
}

export function mergeHistoryTurns(matches: HistoryHit[]): HistoryCard[] {
  const consumed = new Set<number>();
  const cards: HistoryCard[] = [];
  for (let i = 0; i < matches.length; i++) {
    if (consumed.has(i)) continue;
    const first = matches[i]!;
    let partnerIndex = -1;
    for (let j = i + 1; j < matches.length; j++) {
      if (consumed.has(j)) continue;
      if (isVerifiedSameTurnPair(first, matches[j]!)) { partnerIndex = j; break; }
    }
    const threadId = hitThreadId(first);
    if (partnerIndex >= 0) {
      consumed.add(partnerIndex);
      const partner = matches[partnerIndex]!;
      const userHit = first.role === "user" ? first : partner;
      const assistantHit = first.role === "assistant" ? first : partner;
      cards.push({
        ts: assistantHit.ts,
        threadId,
        kindTag: pickKindTag(assistantHit) ?? pickKindTag(userHit),
        userText: userHit.excerpt,
        assistantText: assistantHit.excerpt,
      });
      continue;
    }
    const card: HistoryCard = { ts: first.ts, threadId, kindTag: pickKindTag(first) };
    const allowContext = contextMatchesSource(first);
    if (first.role === "user") {
      card.userText = first.excerpt;
      if (allowContext && first.contextExcerpt && first.contextRole === "assistant") {
        if (first.contextDirection === "before") card.prevAnswerText = first.contextExcerpt;
        else card.assistantText = first.contextExcerpt;
      }
    } else {
      card.assistantText = first.excerpt;
      if (allowContext && first.contextExcerpt && first.contextRole === "user") {
        if (first.contextDirection === "after") card.nextAskText = first.contextExcerpt;
        else card.userText = first.contextExcerpt;
      }
    }
    cards.push(card);
  }
  return cards;
}

export function formatLocalDateTime(ts: string, unknownTime: string): string {
  const date = new Date(ts);
  if (!Number.isFinite(date.getTime())) return unknownTime;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function cleanExcerptForCard(text: string): string {
  return redactHistory(text)
    .replace(/\r\n?/g, "\n")
    .replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, "")
    .replace(/^[ \t]*(?:[-*_][ \t]*){3,}$/gm, "")
    .replace(/\n[ \t]*\n+/g, "\n")
    .trim();
}

export function formatDisplayQuery(rawQuery: string): string {
  const sanitized = redactHistory(rawQuery.trim()).replace(/\s+/gu, " ").trim();
  return truncateCodePoints(sanitized, MAX_QUERY_DISPLAY_CHARS);
}

interface Highlighter {
  terms: string[];
  regex?: RegExp;
}

function parseHighlighter(rawQuery: string): Highlighter {
  let query = rawQuery.trim();
  const prefix = MONTH_PREFIX.exec(query);
  if (prefix) query = query.slice(prefix[0].length).trim();
  if (!query) return { terms: [] };
  if (query.startsWith("/")) {
    const match = /^\/([\s\S]*)\/(i?)$/.exec(query);
    if (match && match[1] && Array.from(match[1]).length <= 120 && safeRegex(match[1])) {
      try { return { terms: [], regex: new RegExp(match[1], "giu") }; } catch { /* ignore */ }
    }
    return { terms: [] };
  }
  const terms = [...new Set(query.toLowerCase().split(/\s+/u).filter(Boolean))]
    .slice(0, MAX_HIGHLIGHT_TERMS)
    .sort((a, b) => b.length - a.length);
  return { terms };
}

/** Build a lowercase string with exact UTF-16 code-point origin maps so characters like İ (U+0130) never skew offsets or split surrogate pairs. */
function foldWithMap(text: string): { folded: string; origStart: number[]; origEnd: number[] } {
  let folded = "";
  const origStart: number[] = [];
  const origEnd: number[] = [];
  for (let i = 0; i < text.length;) {
    const cp = text.codePointAt(i)!;
    const width = cp > 0xffff ? 2 : 1;
    const lower = text.slice(i, i + width).toLowerCase();
    for (let k = 0; k < lower.length; k++) {
      origStart.push(i);
      origEnd.push(i + width);
    }
    folded += lower;
    i += width;
  }
  return { folded, origStart, origEnd };
}

function advanceCodePoint(text: string, index: number): number {
  const cp = text.codePointAt(index);
  return index + (cp !== undefined && cp > 0xffff ? 2 : 1);
}

export function highlightHtml(text: string, highlighter: Highlighter, maxHighlights = MAX_HIGHLIGHTS_PER_BLOCK): { html: string; count: number } {
  if (!text || maxHighlights <= 0) return { html: escapeHtml(text), count: 0 };
  const ranges: Array<[number, number]> = [];
  if (highlighter.regex) {
    const re = new RegExp(highlighter.regex.source, highlighter.regex.flags);
    let m: RegExpExecArray | null;
    let steps = 0;
    const maxSteps = text.length + 16;
    while (ranges.length < maxHighlights && steps++ < maxSteps && (m = re.exec(text)) !== null) {
      const start = m.index;
      if (!m[0].length) {
        const next = advanceCodePoint(text, start);
        if (next > text.length) break;
        re.lastIndex = next;
        continue;
      }
      const end = start + m[0].length;
      ranges.push([start, end]);
      if (re.lastIndex <= start) {
        const next = advanceCodePoint(text, start);
        if (next > text.length) break;
        re.lastIndex = next;
      }
    }
  } else if (highlighter.terms.length) {
    const { folded, origStart, origEnd } = foldWithMap(text);
    let cursor = 0;
    let lastOrigEnd = 0;
    while (cursor < folded.length && ranges.length < maxHighlights) {
      let bestAt = -1, bestLen = 0;
      for (const term of highlighter.terms) {
        const at = folded.indexOf(term, cursor);
        if (at < 0) continue;
        if (bestAt < 0 || at < bestAt || (at === bestAt && term.length > bestLen)) {
          bestAt = at; bestLen = term.length;
        }
      }
      if (bestAt < 0) break;
      const start = origStart[bestAt]!;
      const end = origEnd[bestAt + bestLen - 1]!;
      if (start >= lastOrigEnd && end > start) {
        ranges.push([start, end]);
        lastOrigEnd = end;
      }
      cursor = bestAt + bestLen;
    }
  }
  if (!ranges.length) return { html: escapeHtml(text), count: 0 };
  let out = "", pos = 0;
  for (const [start, end] of ranges) {
    if (start > pos) out += escapeHtml(text.slice(pos, start));
    out += "<b>" + escapeHtml(text.slice(start, end)) + "</b>";
    pos = end;
  }
  if (pos < text.length) out += escapeHtml(text.slice(pos));
  return { html: out, count: ranges.length };
}

function renderCard(index: number, card: HistoryCard, highlighter: Highlighter, t: Translator): RenderBlock {
  const date = formatLocalDateTime(card.ts, t("unknownTime"));
  const source = card.threadId === undefined ? t("mainChat") : t("topicThread", { id: card.threadId });
  const kindLabel = card.kindTag === "scheduled" ? t("historyKindScheduled")
    : card.kindTag === "async" ? t("historyKindAsync")
    : card.kindTag === "partial" ? t("historyKindPartial")
    : undefined;
  const metaParts = [date, source, ...(kindLabel ? [kindLabel] : [])];
  const headerPlain = `${index}. ${metaParts.join(" · ")}`;
  const headerHtml = `<b>${escapeHtml(headerPlain)}</b>`;

  const htmlLines = [headerHtml];
  const plainLines = [headerPlain];
  let entities = 1; // header <b>

  const appendQuote = (prefix: string, raw: string, highlight: boolean) => {
    const cleaned = cleanExcerptForCard(raw);
    const hl = highlight ? highlightHtml(cleaned, highlighter) : { html: escapeHtml(cleaned), count: 0 };
    const tag = Array.from(cleaned).length > EXPANDABLE_THRESHOLD ? "<blockquote expandable>" : "<blockquote>";
    htmlLines.push(`${tag}${escapeHtml(prefix)}${hl.html}</blockquote>`);
    plainLines.push(`${prefix}${cleaned}`);
    entities += 1 + hl.count;
  };

  if (card.prevAnswerText) {
    appendQuote(t("historyPrevAnswer"), card.prevAnswerText, false);
  }

  if (card.userText) {
    const prefix = t("historyAsk");
    const cleaned = cleanExcerptForCard(card.userText);
    const singleLine = cleaned.replace(/\n+/g, " ");
    const hl = highlightHtml(card.assistantText ? singleLine : cleaned, highlighter);
    if (!card.assistantText) {
      const tag = Array.from(cleaned).length > EXPANDABLE_THRESHOLD ? "<blockquote expandable>" : "<blockquote>";
      htmlLines.push(`${tag}${escapeHtml(prefix)}${hl.html}</blockquote>`);
      plainLines.push(`${prefix}${cleaned}`);
      entities += 1 + hl.count;
    } else {
      htmlLines.push(`${escapeHtml(prefix)}${hl.html}`);
      plainLines.push(`${prefix}${singleLine}`);
      entities += hl.count;
    }
  }

  if (card.assistantText) {
    appendQuote(t("historyAnswer"), card.assistantText, true);
  }

  if (card.nextAskText) {
    const prefix = t("historyNextAsk");
    const cleaned = cleanExcerptForCard(card.nextAskText).replace(/\n+/g, " ");
    htmlLines.push(`${escapeHtml(prefix)}${escapeHtml(cleaned)}`);
    plainLines.push(`${prefix}${cleaned}`);
  }

  const block: RenderBlock = { html: htmlLines.join("\n"), plain: plainLines.join("\n"), entities };
  return clampBlock(block);
}

/** Safety net ensuring even an adversarial single block never exceeds Telegram limits. */
function clampBlock(block: RenderBlock): RenderBlock {
  if (block.html.length <= MAX_CHUNK_HTML && block.plain.length <= MAX_CHUNK_VISIBLE && block.entities <= MAX_ENTITIES_PER_CHUNK) {
    return block;
  }
  let safePlain = truncateCodePoints(block.plain, MAX_CHUNK_VISIBLE - 1);
  let safeHtml = escapeHtml(safePlain);
  if (safeHtml.length > MAX_CHUNK_HTML) {
    const chars = Array.from(safePlain);
    let out = "", htmlLen = 0;
    for (const ch of chars) {
      const piece = escapeHtml(ch);
      if (htmlLen + piece.length + 1 > MAX_CHUNK_HTML) break;
      out += ch; htmlLen += piece.length;
    }
    safePlain = out + "…";
    safeHtml = escapeHtml(safePlain);
  }
  return { html: safeHtml, plain: safePlain, entities: 0 };
}

export function formatHistoryCards(rawQuery: string, result: OkHistoryResult, t: Translator): HistoryChunk[] {
  const cards = mergeHistoryTurns(result.matches);
  const highlighter = parseHighlighter(rawQuery);
  const displayQuery = formatDisplayQuery(rawQuery);
  const unit = cards.length === 1 ? t("historyTurnOne") : t("historyTurnMany");
  const titlePlain = displayQuery
    ? t("historyHeader", { query: displayQuery, count: cards.length, unit })
    : t("historyTitle");
  const headerBlock = clampBlock({
    html: [
      `<b>${escapeHtml(titlePlain)}</b>`,
      ...(result.relaxed ? [`<i>${escapeHtml(t("historyRelaxed"))}</i>`] : []),
    ].join("\n"),
    plain: [
      titlePlain,
      ...(result.relaxed ? [t("historyRelaxed")] : []),
    ].join("\n\n"),
    entities: 1 + (result.relaxed ? 1 : 0),
  });

  const blocks: RenderBlock[] = [
    headerBlock,
    ...cards.map((card, idx) => renderCard(idx + 1, card, highlighter, t)),
  ];
  const footers: string[] = [
    ...(result.hasMore ? [t("historyMore")] : []),
    ...(result.budgetReached ? [t("historyBudget")] : []),
  ];
  if (footers.length) {
    blocks.push(clampBlock({
      html: footers.map(line => `<i>${escapeHtml(line)}</i>`).join("\n"),
      plain: footers.join("\n\n"),
      entities: footers.length,
    }));
  }

  const chunks: HistoryChunk[] = [];
  let htmlParts: string[] = [], plainParts: string[] = [];
  let htmlLen = 0, plainLen = 0, entityCount = 0;
  const flush = () => {
    if (!htmlParts.length) return;
    chunks.push({ html: htmlParts.join("\n\n"), plain: plainParts.join("\n\n") });
    htmlParts = []; plainParts = []; htmlLen = 0; plainLen = 0; entityCount = 0;
  };

  for (const block of blocks) {
    const sep = htmlParts.length ? 2 : 0;
    if (htmlParts.length && (
      htmlLen + sep + block.html.length > MAX_CHUNK_HTML ||
      plainLen + sep + block.plain.length > MAX_CHUNK_VISIBLE ||
      entityCount + block.entities > MAX_ENTITIES_PER_CHUNK
    )) {
      flush();
    }
    const nextSep = htmlParts.length ? 2 : 0;
    htmlParts.push(block.html);
    plainParts.push(block.plain);
    htmlLen += nextSep + block.html.length;
    plainLen += nextSep + block.plain.length;
    entityCount += block.entities;
  }
  flush();
  return chunks;
}
