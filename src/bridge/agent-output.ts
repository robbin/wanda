import { normalizeStandardEmoji } from "../core/emoji.js";
import { fenceScanner } from "../core/fences.js";

export const MAX_SKILL_PROPOSALS_PER_TURN = 5;
export const MAX_OUTBOUND_FILES_PER_TURN = 10;
export const MAX_CAPTION_LENGTH = 1024;
export interface OutboundFileRequest { rawPath: string; caption?: string }

export const DEFAULT_REACTION_EMOJIS = ["👍", "❤", "🔥", "👏", "🎉", "😁", "🤣", "🥰", "🤗", "🙏", "👌", "💯", "🤝", "🫡", "🤔"] as const;

export function normalizeReactionEmoji(raw: string, allowed?: ReadonlySet<string>): string | undefined {
  const canonical = normalizeStandardEmoji(raw);
  if (!canonical || allowed === undefined) return canonical;
  if (allowed.has(raw)) return raw;
  if (allowed.has(canonical)) return canonical;
  const stripped = canonical.replaceAll("\uFE0F", "");
  return allowed.has(stripped) ? stripped : undefined;
}

/** Join raw segments before the consumer applies its own streaming or final redaction. */
export function joinOutputSegments({ completedSegments, currentSegmentText }: {
  completedSegments: readonly string[]; currentSegmentText: string;
}): string {
  return [...completedSegments, currentSegmentText].filter(s => s.trim().length > 0).join("\n\n");
}

export function cleanCaption(caption?: string): string | undefined {
  return caption?.replace(/[\x00-\x1f]/g, "").trim().slice(0, MAX_CAPTION_LENGTH) || undefined;
}
export function parseOutboundRequest(body: string): OutboundFileRequest {
  const pipe = body.indexOf("|");
  const rawPath = (pipe < 0 ? body : body.slice(0, pipe)).trim();
  const caption = cleanCaption(pipe < 0 ? undefined : body.slice(pipe + 1));
  return { rawPath, ...(caption ? { caption } : {}) };
}

function stripDirectives(text: string, consume: (line: string) => boolean): string {
  const lines: Array<{ raw: string; blank: boolean; removed?: boolean }> = [];
  const fenced = fenceScanner();
  let removed = false;
  for (const raw of text.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    const line = raw.replace(/\r?\n$/, "");
    if (fenced(line)) { lines.push({ raw, blank: false }); continue; }
    if (consume(line.trim())) {
      lines.push({ raw: "", blank: true, removed: true }); removed = true;
    } else lines.push({ raw, blank: !line.trim() });
  }
  if (!removed) return text;
  // Only collapse whitespace runs touched by a removed directive, never unrelated paragraphs.
  let clean = "";
  for (let i = 0; i < lines.length;) {
    if (!lines[i]!.blank) { clean += lines[i++]!.raw; continue; }
    let end = i;
    while (end < lines.length && lines[end]!.blank) end++;
    const run = lines.slice(i, end);
    clean += run.some(l => l.removed)
      ? (i > 0 && end < lines.length ? run.find(l => !l.removed)?.raw ?? "" : "")
      : run.map(l => l.raw).join("");
    i = end;
  }
  return clean;
}

/** Extract and strip standalone proposal IDs outside fenced code blocks. */
export function extractSkillProposalDirectives(text: string): { text: string; proposalIds: string[]; truncated: number } {
  const proposalIds: string[] = [];
  if (!/\[\[skill-proposal:/i.test(text)) return { text, proposalIds, truncated: 0 };
  const seen = new Set<string>();
  let truncated = 0;
  const clean = stripDirectives(text, line => {
    const match = /^\[\[skill-proposal:\s*([a-f0-9]{8})\s*\]\]$/i.exec(line);
    if (!match) return false;
    const id = match[1]!.toLowerCase();
    if (!seen.has(id)) {
      seen.add(id);
      if (proposalIds.length < MAX_SKILL_PROPOSALS_PER_TURN) proposalIds.push(id);
      else truncated++;
    }
    return true;
  });
  return { text: clean, proposalIds, truncated };
}

export function extractOutboundFiles(text: string): { text: string; requests: OutboundFileRequest[]; truncated: number } {
  const requests: OutboundFileRequest[] = [];
  if (!text.includes("[[send-file:")) return { text, requests, truncated: 0 };
  let truncated = 0;
  const clean = stripDirectives(text, line => {
    const match = /^\[\[send-file:\s*(.+?)\s*\]\]$/.exec(line);
    if (!match) return false;
    const request = parseOutboundRequest(match[1]!);
    if (request.rawPath) {
      if (requests.length < MAX_OUTBOUND_FILES_PER_TURN) requests.push(request); else truncated++;
    }
    return true;
  });
  return { text: clean, requests, truncated };
}

export interface ReactionDirectiveOptions { allowed?: ReadonlySet<string> }
export interface ParseAgentOutputOptions { allowedReactions?: ReadonlySet<string> }
export interface ReactionDirectives {
  text: string; emoji: string | undefined; truncated: number; invalid: number; hadDirective: boolean;
}

/** Strip every standalone reaction, keeping only the last valid intent. */
export function extractReactionDirectives(text: string, options?: ReactionDirectiveOptions): ReactionDirectives {
  const result: ReactionDirectives = { text, emoji: undefined, truncated: 0, invalid: 0, hadDirective: false };
  if (!/\[\[react:/i.test(text)) return result;
  result.text = stripDirectives(text, line => {
    // Trim the payload separately so even an empty directive is removed as invalid.
    const match = /^\[\[react:(.*)\]\]$/i.exec(line);
    if (!match) return false;
    result.hadDirective = true;
    const emoji = normalizeReactionEmoji(match[1]!.trim(), options?.allowed);
    if (!emoji) result.invalid++;
    else {
      if (result.emoji) result.truncated++;
      result.emoji = emoji;
    }
    return true;
  });
  return result;
}

/** Keep proposal-first whitespace semantics. Extraction never authorizes delivery. */
export function parseAgentOutput(text: string, options?: ParseAgentOutputOptions) {
  const proposals = extractSkillProposalDirectives(text);
  const outbound = extractOutboundFiles(proposals.text);
  const reaction = extractReactionDirectives(outbound.text, { allowed: options?.allowedReactions });
  outbound.text = reaction.text;
  return { proposals, outbound, reaction };
}
export type ParsedAgentOutput = ReturnType<typeof parseAgentOutput>;

/** Async and isolated transports still need the original file and proposal lines for delivery. */
export function parseNonInteractiveOutput(text: string) {
  const { proposals, outbound, reaction } = parseAgentOutput(text);
  return { proposals, outbound, deliveryText: reaction.hadDirective ? extractReactionDirectives(text).text : text };
}

export interface TurnToolStats {
  activeTools: { readonly size: number }; completedTools: number; failedTools: number; cancelledTools: number; launchedAgents: number;
  hadToolCalls?: boolean; hadUnsettledTools?: boolean; replayRisk?: boolean; activeToolsOverflow?: boolean;
  brainWriteReceipts?: readonly unknown[]; brainWriteReceiptsOverflow?: boolean;
}

/** Count visible tools, retaining a nonzero lower bound after cleanup or incomplete tool events. */
export function turnToolCount(turn: TurnToolStats): number {
  const count = turn.activeTools.size + turn.completedTools + turn.failedTools + turn.cancelledTools + turn.launchedAgents;
  return count || (turn.hadToolCalls || turn.activeToolsOverflow || turn.brainWriteReceipts?.length || turn.brainWriteReceiptsOverflow ? 1 : 0);
}

export interface TurnReactionContext {
  origin: string | undefined; outcome: string; terminationReason?: string; cancelSource?: string;
  hadPermissionDenial?: boolean; abnormalStop?: boolean; steerAttempted?: boolean;
  loopAborted?: boolean; textTruncated?: boolean; toolCount: number; readOnlyTools?: boolean; steerCount: number;
}

/** Project only eligibility metadata, never the live turn's text, tools or pending interactions. */
export function turnReactionContext(
  turn: TurnToolStats & Omit<TurnReactionContext, "origin" | "outcome" | "toolCount" | "readOnlyTools">,
  origin: string | undefined, outcome: string,
): TurnReactionContext {
  const { terminationReason, cancelSource, hadPermissionDenial, abnormalStop, steerAttempted, loopAborted, textTruncated, steerCount } = turn;
  const toolCount = turnToolCount(turn);
  const readOnlyTools = toolCount > 0 && turn.completedTools > 0 && turn.replayRisk === false &&
    !turn.hadUnsettledTools && turn.activeTools.size === 0 && !turn.activeToolsOverflow &&
    turn.failedTools === 0 && turn.cancelledTools === 0 && turn.launchedAgents === 0 &&
    !turn.brainWriteReceipts?.length && !turn.brainWriteReceiptsOverflow;
  return { origin, outcome, terminationReason, cancelSource, hadPermissionDenial, abnormalStop, steerAttempted,
    loopAborted, textTruncated, steerCount, toolCount, readOnlyTools };
}

export function resolveTurnReaction(parsed: ParsedAgentOutput, turn: TurnReactionContext) {
  const { outbound, proposals } = parsed;
  const { text } = outbound;
  const hasText = /[^\s\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/u.test(text);
  const baseEligible = turn.origin === "interactive" && turn.outcome === "completed" &&
    !turn.terminationReason && !turn.cancelSource && !turn.hadPermissionDenial && !turn.abnormalStop &&
    !turn.loopAborted && !turn.textTruncated && !turn.steerAttempted && turn.steerCount === 0 &&
    outbound.requests.length === 0 && outbound.truncated === 0 &&
    proposals.proposalIds.length === 0 && proposals.truncated === 0;
  const toolsEligible = turn.toolCount === 0 || (hasText && turn.readOnlyTools === true);
  const reaction = baseEligible && toolsEligible ? parsed.reaction.emoji : undefined;
  return {
    text, reaction, reactionOnly: !!reaction && !hasText,
    displayText: hasText ? text : reaction ?? "",
    invalidReactionOnly: !hasText && !reaction && parsed.reaction.hadDirective,
  };
}
export type ResolvedTurnReaction = ReturnType<typeof resolveTurnReaction>;
