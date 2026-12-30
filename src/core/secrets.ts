// One exact-match registry for all policies. Logs may additionally hide URLs;
// state writers reject changed identifiers rather than persisting substitutions.
// Exact matching also protects nonstandard keys. Longest first avoids leaking suffixes.
const registeredSecrets = new Set<string>();
let secretRegistryRevision = 0;
let cachedPattern: RegExp | undefined;
export function getSecretRegistryRevision(): number { return secretRegistryRevision; }
export function registerSecret(secret?: string): void {
  if (!secret) return;
  const size = registeredSecrets.size;
  registeredSecrets.add(secret);
  registeredSecrets.add(JSON.stringify(secret).slice(1, -1));
  if (registeredSecrets.size !== size) {
    secretRegistryRevision++;
    cachedPattern = undefined;
  }
}

// Fixed vendor prefixes only. The sk- family includes sk-ant- and project keys.
export const hidden = "[credential hidden]";
const tokens = [
  ["sk-", "[A-Za-z0-9_-]", 20],
  ["AIza", "[A-Za-z0-9_-]", 20],
  ...[..."pousr"].map(letter => ["gh" + letter + "_", "[A-Za-z0-9]", 20] as const),
  ["github_pat_", "[A-Za-z0-9_]", 20],
  ["AKIA", "[0-9A-Z]", 16, true],
  ["ASIA", "[0-9A-Z]", 16, true],
] as const;
const boundary = (prefix: string) => prefix === "sk-" ? String.raw`(?<![A-Za-z0-9_-])` : String.raw`\b`;
const bearer = String.raw`(?i:Authorization:\s*Bearer\s+)`;
const bearerChars = "[A-Za-z0-9._~+/=-]";
const bareCandidate = new RegExp(bearerChars + "{16,}", "g");
// In separator-free text a greedy token must not consume the next header.
const pemHeader = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.source;
const tokenBody = (chars: string, min: number) => `(?:(?!${pemHeader}|${bearer})${chars}){${min},}`;
const vendors = tokens.map(([prefix, chars, min, fixed]) =>
  boundary(prefix) + prefix + (fixed ? chars + `{${min}}` : tokenBody(chars, min)));
const generic = new RegExp([
  ...vendors,
  bearer + "(" + tokenBody(bearerChars, 16) + ")",
  pemHeader + /[\s\S]*?(?:(-----END [A-Z0-9 ]*PRIVATE KEY-----)|$)/.source,
].join("|"), "g");

// Proper prefixes of a fixed, regex-safe literal. Never match the empty string.
function prefixes(value: string): string {
  return "(?:" + Array.from({ length: value.length - 1 }, (_, i) => value.slice(0, i + 1)).join("|") + ")";
}
const partial = new RegExp("(?:" + [
  ...tokens.map(([prefix, chars, min]) => boundary(prefix) + "(?:" + prefixes(prefix) + "|" + prefix + chars + "{0," + (min - 1) + "})"),
  String.raw`\b(?i:${prefixes("Authorization:")}|Authorization:\s*(?:${prefixes("Bearer")}|Bearer)?)`,
  bearer + bearerChars + "{0,15}",
  prefixes("-----BEGIN "),
  /-----BEGIN [A-Z0-9 ]*(?:PRIVATE KEY-{1,4})?/.source,
].join("|") + ")$");

const vendorStart = new RegExp("^(?:" + vendors.join("|") + ")");
const partialStart = new RegExp("^" + partial.source);
const maxCarry = 8192;
const maxBearers = 64;
// A single small input can match thousands of overlapping literals at every
// offset. Bound both the number of intervals and the work even for misses.
const maxRepeatWork = 8 * 1024 * 1024;
const maxRepeatRanges = 8192;
interface Matches {
  ranges: Array<{ start: number; end: number }>;
  bearers?: Set<string>;
}
export interface SecretStreamState {
  carryTail: string;
  inPemBlock: boolean;
  blockedUntilFinal?: boolean;
  bearers?: Set<string>;
  // An exceptionally long registered prefix already has storage in the registry.
  registeredPrefix?: { secret: string; length: number };
}

function addBearer(matches: Matches, value: string) {
  const bearers = matches.bearers ??= new Set();
  bearers.add(value);
  const plain = value.replace(/(?<![.,;:!?])[.,;:!?]+$/, "");
  if (plain.length >= 16 && plain !== value) bearers.add(plain);
}

function scan(text: string, streaming: boolean, matches: Matches, offset = 0, idle = false) {
  let bearerRanges: Array<{ start: number; end: number }> | undefined;
  let tail = text.length, inPemBlock = false, registeredPrefix: SecretStreamState["registeredPrefix"];
  for (const match of text.matchAll(generic)) {
    const end = offset + match.index + match[0].length;
    matches.ranges.push({ start: offset + match.index, end });
    if (end === offset + text.length && !match[2]) {
      tail = match.index;
      inPemBlock = match[0].startsWith("-----BEGIN ");
    }
    if (match[1]) {
      (bearerRanges ??= []).push({ start: end - match[1].length, end });
      addBearer(matches, match[1]);
    }
  }
  if (registeredSecrets.size) {
    cachedPattern ??= new RegExp("(?=(" + [...registeredSecrets].sort((a, b) => b.length - a.length)
      .map(secret => secret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|") + "))", "g");
    for (const match of text.matchAll(cachedPattern))
      matches.ranges.push({ start: offset + match.index, end: offset + match.index + match[1]!.length });
  }
  if (streaming) {
    let start = partial.exec(text)?.index ?? text.length;
    tail = Math.min(tail, start);
    // One ordinary initial ("Plan A", "done -") may be shown, but retain
    // it as context. Registered prefixes are checked separately, even at length one.
    if (idle && start === text.length - 1) start = text.length;
    for (const secret of registeredSecrets) {
      for (let length = Math.min(secret.length - 1, text.length); length > text.length - start; length--) {
        if (text.endsWith(secret.slice(0, length))) {
          start = text.length - length;
          if (length > maxCarry) registeredPrefix = { secret, length };
          break;
        }
      }
    }
    tail = Math.min(tail, start);
    if (start < text.length) matches.ranges.push({ start: offset + start, end: offset + text.length });
  }
  return { tail, inPemBlock, registeredPrefix, bearerRanges };
}

// A split header in separator-free text can capture the next paragraph's
// first word too. Look up a complete bare token without a scan per header.
function headerStartsWith(headers: readonly string[], value: string) {
  let lo = 0, hi = headers.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (headers[mid]! < value) lo = mid + 1;
    else hi = mid;
  }
  return headers[lo]?.startsWith(value);
}

// Discover headers before looking for bare repeats, including ones preceding the header.
function repeats(text: string, streaming: boolean, { bearers, ranges }: Matches) {
  if (!bearers) return text.length;
  let tail = text.length;
  // Charge one scan per distinct literal up front, then charge overlap
  // and suffix comparisons separately. Never use a partially masked result.
  let work = maxRepeatWork - text.length * bearers.size;
  if (work < 0) return;
  let remaining = maxRepeatRanges;
  for (const value of bearers) {
    if (!value) continue;
    for (let i = text.indexOf(value); i !== -1; i = text.indexOf(value, i + 1)) {
      work -= value.length;
      if (work < 0 || --remaining < 0) return;
      ranges.push({ start: i, end: i + value.length });
    }
    if (!streaming) continue;
    for (let length = Math.min(value.length - 1, text.length); length > text.length - tail; length--) {
      work -= length;
      if (work < 0) return;
      if (text.endsWith(value.slice(0, length))) { tail = text.length - length; break; }
    }
  }
  if (tail < text.length) ranges.push({ start: tail, end: text.length });
  return tail;
}

function redact(text: string, streaming: boolean, preserveLines = false, state?: SecretStreamState) {
  const saved = state?.registeredPrefix, continuingPem = state?.inPemBlock;
  const prefix = saved ? saved.secret.slice(0, saved.length) :
    (state?.inPemBlock ? "-----BEGIN PRIVATE KEY-----\n" : "") + (state?.carryTail ?? "");
  const input = prefix + text;
  const matches: Matches = { ranges: [], bearers: state?.bearers };
  const { ranges } = matches;
  const found = scan(input, streaming, matches, 0, !!state);
  if (prefix && !continuingPem) {
    // A previous suffix can also be unrelated to a new message. Do not let
    // it remove a word boundary needed to recognize a fresh vendor key.
    const fresh = scan(text, streaming, matches, prefix.length, true);
    if (fresh.tail + prefix.length < found.tail) {
      found.tail = fresh.tail + prefix.length;
      found.registeredPrefix = fresh.registeredPrefix;
    }
    found.inPemBlock ||= fresh.inPemBlock;
  }
  const repeatTail = repeats(input, streaming, matches);
  if (repeatTail !== undefined) found.tail = Math.min(found.tail, repeatTail);
  if (state) {
    state.bearers = matches.bearers;
    while (state.bearers && state.bearers.size > maxBearers) state.bearers.delete(state.bearers.values().next().value!);
    // A partial repeat could straddle this and a later settled chunk.
    if (repeatTail === undefined || state.blockedUntilFinal) {
      state.blockedUntilFinal = streaming;
      state.carryTail = "";
      state.inPemBlock = false;
      state.registeredPrefix = undefined;
      return;
    }
    state.inPemBlock = found.inPemBlock;
    state.registeredPrefix = found.inPemBlock ? undefined : found.registeredPrefix;
    const tail = input.slice(found.tail);
    // A synthetic PEM opener above preserves arbitrarily long bodies. For
    // long vendor tokens retain both their identifying prefix and their end.
    state.carryTail = found.inPemBlock ? tail.slice(-maxCarry) : !streaming || state.registeredPrefix ? "" :
      tail.length <= maxCarry ? tail : tail.slice(0, maxCarry / 2) + tail.slice(-maxCarry / 2);
  }
  if (repeatTail === undefined) return;
  // Match the original input independently: a shorter registered secret must
  // not hide a vendor prefix from the scanner or expose the rest of its value.
  if (!ranges.length) return { text, trailing: false };
  let result = "", cursor = prefix.length;
  for (const range of ranges.sort((a, b) => a.start - b.start)) {
    const start = Math.max(range.start, prefix.length), end = range.end;
    if (end <= prefix.length) continue;
    if (start >= cursor && !(continuingPem && range.start < prefix.length)) result += input.slice(cursor, start) + hidden;
    if (preserveLines && end > cursor) {
      const lines = input.slice(Math.max(cursor, start), end).match(/\n/g)?.length ?? 0;
      result += ("\n" + hidden).repeat(lines);
    }
    cursor = Math.max(cursor, end);
  }
  return { text: result + input.slice(cursor), trailing: cursor === input.length };
}

/** Usage boundaries are display hints, not credential or streaming boundaries. */
export function redactTurnSegments(parts: readonly string[], streaming: boolean, firstVisible = 0): string[] {
  if (parts.length < 2) return parts.map(part => redact(part, streaming)?.text ?? hidden);
  const joined = parts.join(""), matches: Matches = { ranges: [] };
  const { bearerRanges } = scan(joined, streaming, matches);
  const joinedBearers = matches.bearers && [...matches.bearers].sort();
  let offset = 0, vendorEnd = 0, bearerIndex = 0;
  const offsets = parts.map((part, i) => {
    const start = offset;
    offset += part.length;
    // A split header can absorb the following paragraph. Walk both ordered
    // lists once and retain each plausible value ending at a boundary.
    if (bearerRanges) {
      while (bearerIndex < bearerRanges.length && bearerRanges[bearerIndex]!.end < offset) bearerIndex++;
      const range = bearerRanges[bearerIndex];
      if (range && offset - range.start >= 16) addBearer(matches, joined.slice(range.start, offset));
    }
    scan(part, streaming && i === parts.length - 1, matches, start);
    // A word before a segment can also hide the start of a key spanning
    // multiple later segments. Check only the anchored prefix, not the whole suffix.
    if (start && start >= vendorEnd && /[\w-]/.test(joined[start - 1]!)) {
      const suffix = joined.slice(start);
      const match = vendorStart.exec(suffix) ?? (streaming && partialStart.exec(suffix));
      if (match) {
        vendorEnd = start + match[0].length;
        matches.ranges.push({ start, end: vendorEnd });
      }
    }
    return start;
  });
  if (joinedBearers) {
    // Recover shorter values from split headers before matching the known literals.
    for (const text of [joined, ...parts]) for (const match of text.matchAll(bareCandidate)) {
      if (headerStartsWith(joinedBearers, match[0])) addBearer(matches, match[0]);
    }
  }
  if (repeats(joined, streaming, matches) === undefined) return parts.map((_, i) => i === firstVisible ? hidden : "");
  const { ranges } = matches;
  if (!ranges.length) return [...parts];
  ranges.sort((a, b) => a.start - b.start);
  // Project in one pass. When a mask crosses a boundary, keep its suffix
  // in the original output slot so no display separator falls inside it.
  const result = parts.map(() => "");
  let cursor = 0, next = 0, slot = 0;
  for (const [i, start] of offsets.entries()) {
    const end = start + parts[i]!.length;
    // A discarded prefix must not absorb visible text following a split secret.
    // Keep cursor past the full mask even when switching output slots.
    if (cursor <= start || i === firstVisible) slot = i;
    while (next < ranges.length && ranges[next]!.start < end) {
      const range = ranges[next++]!;
      if (range.start >= cursor) result[slot] += joined.slice(cursor, range.start) + hidden;
      cursor = Math.max(cursor, range.end);
    }
    if (cursor < end) {
      result[slot] += joined.slice(cursor, end);
      cursor = end;
    }
  }
  return result;
}

/** No partial excerpts when a full-document scan exceeds its budget. */
export function checkedRedaction(text: string, preserveLines = false): string | undefined {
  return redact(text, false, preserveLines)?.text;
}

/** Preserve ordinary URLs/content; suitable for history and handoff text. */
export function redactSecrets(text: string): string {
  return checkedRedaction(text) ?? hidden;
}

/** Mask a complete file before selecting lines or excerpts, keeping source line numbers intact. */
export function redactSecretsPreserveLines(text: string): string {
  return checkedRedaction(text, true) ?? hidden + ("\n" + hidden).repeat(text.match(/\n/g)?.length ?? 0);
}

/** Pass the cumulative stream, not isolated deltas. Resolve provisional
 * suffixes with redactSecrets only when the response is complete.
 */
export function redactStreamingSecrets(text: string): string {
  return redact(text, true)?.text ?? hidden;
}

/** Idle settlement is not a message boundary. Return only the new, safe portion. */
export function redactSettledSecrets(text: string, state: SecretStreamState, final: boolean): string {
  return redact(text, !final, false, state)?.text ?? hidden;
}

/** A size-limited buffer must not flush in the middle of a growing match. */
export function redactStreamingBatch(text: string): string | undefined {
  const batch = redact(text, true);
  return !batch || batch.trailing ? undefined : batch.text;
}
