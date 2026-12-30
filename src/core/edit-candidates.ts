interface CandidateOptions {
  reason: "not_found" | "multiple_matches";
  withLineNumbers: boolean;
  filterLine?: (line: string) => boolean;
  /** For line-preserving redaction only. Used for positions, never excerpts. */
  matchSource?: string;
}

const encoder = new TextEncoder();
const maxCandidates = 5;

function terms(query: string) {
  const result = new Set<string>();
  for (const [word] of query.slice(0, 512).toLowerCase().matchAll(/[\p{L}\p{N}]+/gu)) {
    if (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(word) && word.length > 1) {
      const chars = Array.from(word);
      for (let i = 1; i < chars.length && result.size < 16; i++) result.add(chars[i - 1]! + chars[i]!);
    } else result.add(word);
    if (result.size >= 16) break;
  }
  return result;
}

// Find distinct starting lines, not every occurrence. In particular, never
// rescan a long line once per overlapping match or count UTF-16 offsets as bytes.
function matchLines(source: string, query: string) {
  const lines = new Map<number, number>();
  let start = 0, line = 1;
  while (query && lines.size < maxCandidates) {
    const index = source.indexOf(query, start);
    if (index < 0) break;
    for (let i = start; i < index; i++) if (source[i] === "\n") { start = i + 1; line++; }
    lines.set(line, index - start);
    const end = source.indexOf("\n", index);
    if (end < 0) break;
    start = end + 1; line++;
  }
  return lines;
}

/** Pass the already redacted full text. Never interpolate the caller's query into a hint. */
export function editCandidates(text: string | undefined, oldText: string, options: CandidateOptions): string[] {
  if (text === undefined) return [];
  const matches = options.reason === "multiple_matches" ? matchLines(options.matchSource ?? text, oldText) : undefined;
  const tokens = matches ? [] : terms(oldText);
  const best: { score: number; value: string }[] = [];
  let number = 0;
  for (const line of text.split(/\r?\n/)) {
    number++;
    let score = 0, focus = matches?.get(number);
    if (matches && focus === undefined) continue;
    if (!matches) {
      const lower = line.toLowerCase();
      for (const term of tokens) {
        const index = lower.indexOf(term);
        if (index < 0) continue;
        focus ??= index;
        score++;
      }
      if (!score && !/^ {0,3}#{1,6}\s+\S/.test(line)) continue;
    }
    if (best.length === maxCandidates && score <= best.at(-1)!.score) continue;
    if (options.filterLine && !options.filterLine(line)) continue;
    const prefix = options.withLineNumbers ? `L${number}: ` : "";
    const room = 160 - prefix.length;
    const start = Math.max(0, Math.min(line.length - room, (focus ?? 0) - 48));
    const excerpt = line.slice(start, start + room).toWellFormed();
    const value = prefix + (oldText ? excerpt.replaceAll(oldText, "…") : excerpt);
    best.push({ score, value });
    best.sort((a, b) => b.score - a.score);
    if (best.length > maxCandidates) best.pop();
  }
  const result: string[] = [];
  let remaining = 1024;
  for (const { value, score } of best) {
    if (!matches && !score && best[0]!.score) break; // Headings are a fallback only.
    const bytes = encoder.encode(value).length;
    if (bytes > remaining) continue;
    remaining -= bytes;
    result.push(value);
  }
  return result;
}
