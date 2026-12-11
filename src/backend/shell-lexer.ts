// Dependency-free, shallow quote-aware shell lexer for permission redlines.
// Deeply nested or ambiguous constructs (depth > MAX_SHELL_PARSE_DEPTH,
// heredocs inside substitutions, unbalanced parens such as `$(case ...)`,
// or `env -S`) intentionally fail closed so the user confirms once manually.

export interface LexedSegment {
  words: string[];
  outputRedirects: string[];
  inputRedirects: string[];
  pipedIn: boolean;
}

export const FAIL_CLOSED_CMD = "__wanda_fail_closed__";
export const MAX_SHELL_PARSE_DEPTH = 3;
export const MAX_SHELL_PARSE_SEGMENTS = 512;
export const MAX_SHELL_COMMAND_CHARS = 65_536;

const SHELL_COMPOUND_PREFIXES = new Set(["if", "elif", "then", "else", "while", "until", "do", "{", "!", "coproc"]);

export interface ParseBudget {
  segments: number;
  overflow: boolean;
}

function scanBalancedParen(command: string, openIndex: number, nesting = 0): { end: number; ambiguous: boolean } {
  if (nesting >= MAX_SHELL_PARSE_DEPTH) return { end: command.length, ambiguous: true };
  let depth = 1;
  let j = openIndex + 1;
  let quote: '"' | "'" | undefined;
  let commandPos = true;
  let word = "";
  let hasWord = false;
  let wordQuoted = false;

  const flushWord = (): boolean => {
    if (!hasWord) return true;
    const token = word, quoted = wordQuoted;
    word = ""; hasWord = false; wordQuoted = false;
    if (!commandPos) return true;
    // `case ... in pat)` contains unmatched `)` inside `$(...)`: fail closed instead of parsing a full case grammar.
    if (!quoted && token === "case") return false;
    if (!quoted && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token) || SHELL_COMPOUND_PREFIXES.has(token))) return true;
    commandPos = false;
    return true;
  };

  while (j < command.length && depth > 0) {
    const c = command[j]!;
    if (c === "\\" && quote !== "'") {
      if (command[j + 1] === "\n") { j += 2; continue; }
      if (command[j + 1] === "\r" && command[j + 2] === "\n") { j += 3; continue; }
    }
    if (quote) {
      if (quote === '"' && c === "$" && command[j + 1] === "(") {
        const nested = scanBalancedParen(command, j + 1, nesting + 1);
        if (nested.ambiguous) return { end: command.length, ambiguous: true };
        j = nested.end;
        continue;
      }
      if (c === "\\" && quote === '"' && j + 1 < command.length) j++;
      else if (c === quote) quote = undefined;
      j++;
      continue;
    }
    if (c === "\\" && j + 1 < command.length) { word += command[j + 1]!; hasWord = true; wordQuoted = true; j += 2; continue; }
    if (c === '"' || c === "'") { quote = c; hasWord = true; wordQuoted = true; j++; continue; }
    if (c === "#" && !hasWord) {
      while (j + 1 < command.length && command[j + 1] !== "\n") j++;
      j++;
      continue;
    }
    // Heredocs (`<<`, excluding here-string `<<<`) inside `$(...)` fail closed.
    if (c === "<" && command[j + 1] === "<" && command[j + 2] !== "<") {
      return { end: command.length, ambiguous: true };
    }
    if (/\s/.test(c)) {
      if (!flushWord()) return { end: command.length, ambiguous: true };
      if (c === "\n") commandPos = true;
      j++;
      continue;
    }
    if (c === ";" || c === "|" || c === "&") {
      if (!flushWord()) return { end: command.length, ambiguous: true };
      if (!(c === "&" && (command[j - 1] === ">" || command[j + 1] === ">"))) {
        commandPos = true;
        if ((c === "|" || c === "&") && (command[j + 1] === c || (c === "|" && command[j + 1] === "&"))) j++;
      }
      j++;
      continue;
    }
    if (c === "(") {
      if (!flushWord()) return { end: command.length, ambiguous: true };
      if (++depth > MAX_SHELL_PARSE_DEPTH + 1) return { end: command.length, ambiguous: true };
      commandPos = true;
      j++;
      continue;
    }
    if (c === ")") {
      if (!flushWord()) return { end: command.length, ambiguous: true };
      depth--;
      commandPos = false;
      j++;
      continue;
    }
    word += c;
    hasWord = true;
    j++;
  }
  if (!flushWord()) return { end: command.length, ambiguous: true };
  return { end: j, ambiguous: depth !== 0 || quote !== undefined };
}

function scanBacktick(command: string, openIndex: number): { end: number; ambiguous: boolean } {
  let j = openIndex + 1;
  while (j < command.length && command[j] !== "`") {
    if (command[j] === "\\" && j + 1 < command.length) j++;
    j++;
  }
  return { end: j, ambiguous: j >= command.length };
}

/**
 * Single-pass quote-aware shell lexer handling line continuations, `#` comments,
 * partial quote concatenation, shallow command/process substitutions, pipes, and
 * input/output redirections. Exceeding depth/segment budgets or hitting ambiguous
 * constructs sets `budget.overflow = true` (fail-closed).
 */
export function parseShellSegments(command: string, depth = 0, budget: ParseBudget = { segments: 0, overflow: false }): LexedSegment[] {
  if (budget.overflow || depth > MAX_SHELL_PARSE_DEPTH || command.length > MAX_SHELL_COMMAND_CHARS) {
    budget.overflow = true;
    return [];
  }
  const segments: LexedSegment[] = [];
  let words: string[] = [];
  let outputRedirects: string[] = [];
  let inputRedirects: string[] = [];
  let current = "";
  let hasWord = false;
  let quote: '"' | "'" | undefined;
  let pendingRedirect: "out" | "out_dup" | "in" | "in_dup" | undefined;
  let pipedIn = false;

  const isFdDupTarget = (word: string) => /^(?:\d+|-|\d+-)$/.test(word);

  const pushSegment = (seg: LexedSegment) => {
    if (++budget.segments > MAX_SHELL_PARSE_SEGMENTS) {
      budget.overflow = true;
      return;
    }
    segments.push(seg);
  };

  const parseSubcommand = (inner: string) => {
    for (const sub of parseShellSegments(inner, depth + 1, budget)) {
      if (budget.overflow) return;
      segments.push(sub);
    }
  };

  const flushWord = () => {
    if (!hasWord) return;
    const word = current;
    current = "";
    hasWord = false;
    if (pendingRedirect === "out") {
      outputRedirects.push(word);
      pendingRedirect = undefined;
    } else if (pendingRedirect === "out_dup") {
      if (!isFdDupTarget(word)) outputRedirects.push(word);
      pendingRedirect = undefined;
    } else if (pendingRedirect === "in") {
      inputRedirects.push(word);
      pendingRedirect = undefined;
    } else if (pendingRedirect === "in_dup") {
      if (!isFdDupTarget(word)) inputRedirects.push(word);
      pendingRedirect = undefined;
    } else {
      words.push(word);
    }
  };

  const finishSegment = (isPipe: boolean, isNewline: boolean) => {
    flushWord();
    pendingRedirect = undefined;
    if (words.length || outputRedirects.length || inputRedirects.length) {
      pushSegment({ words, outputRedirects, inputRedirects, pipedIn });
      words = [];
      outputRedirects = [];
      inputRedirects = [];
      pipedIn = isPipe;
    } else if (isPipe) {
      pipedIn = true;
    } else if (!isNewline) {
      pipedIn = false;
    }
  };

  for (let i = 0; i < command.length; i++) {
    if (budget.overflow) return segments;
    const ch = command[i]!;
    if (ch === "\\" && quote !== "'") {
      if (command[i + 1] === "\n") { i += 1; continue; }
      if (command[i + 1] === "\r" && command[i + 2] === "\n") { i += 2; continue; }
    }
    if (quote) {
      if (quote === '"' && ch === "$" && command[i + 1] === "(") {
        const { end, ambiguous } = scanBalancedParen(command, i + 1, depth);
        if (ambiguous) { budget.overflow = true; return segments; }
        parseSubcommand(command.slice(i + 2, end - 1));
        current += command.slice(i, end);
        hasWord = true;
        i = end - 1;
        continue;
      }
      if (quote === '"' && ch === "`") {
        const { end, ambiguous } = scanBacktick(command, i);
        if (ambiguous) { budget.overflow = true; return segments; }
        parseSubcommand(command.slice(i + 1, end));
        current += command.slice(i, end + 1);
        hasWord = true;
        i = end;
        continue;
      }
      if (ch === "\\" && quote === '"' && i + 1 < command.length) {
        const next = command[i + 1]!;
        if (next === '"' || next === "\\" || next === "$" || next === "`") {
          current += next;
          i++;
        } else {
          current += ch;
        }
      } else if (ch === quote) {
        quote = undefined;
      } else {
        current += ch;
      }
      hasWord = true;
      continue;
    }
    if (ch === "\\" && i + 1 < command.length) {
      current += command[++i]!;
      hasWord = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasWord = true;
      continue;
    }
    if (ch === "$" && command[i + 1] === "(") {
      const { end, ambiguous } = scanBalancedParen(command, i + 1, depth);
      if (ambiguous) { budget.overflow = true; return segments; }
      parseSubcommand(command.slice(i + 2, end - 1));
      current += command.slice(i, end);
      hasWord = true;
      i = end - 1;
      continue;
    }
    if (ch === "`") {
      const { end, ambiguous } = scanBacktick(command, i);
      if (ambiguous) { budget.overflow = true; return segments; }
      parseSubcommand(command.slice(i + 1, end));
      current += command.slice(i, end + 1);
      hasWord = true;
      i = end;
      continue;
    }
    if (ch === "#" && !hasWord) {
      while (i + 1 < command.length && command[i + 1] !== "\n") i++;
      continue;
    }
    if (ch === "\n") {
      finishSegment(false, true);
      continue;
    }
    if (/\s/.test(ch)) {
      flushWord();
      continue;
    }
    if (ch === "(" || ch === ")") {
      finishSegment(false, ch === "(");
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "&") {
      if (ch === "&" && command[i + 1] === ">") {
        flushWord();
        pendingRedirect = "out";
        i++;
        if (command[i + 1] === ">" || command[i + 1] === "|") i++;
        continue;
      }
      const next = command[i + 1];
      const isPipeStderr = ch === "|" && next === "&";
      const isDouble = (ch === "|" || ch === "&") && next === ch;
      const isPipe = (ch === "|" && !isDouble) || isPipeStderr;
      finishSegment(isPipe, false);
      if (isDouble || isPipeStderr) i++;
      continue;
    }
    if (ch === ">" || ch === "<") {
      if (command[i + 1] === "(") {
        const { end, ambiguous } = scanBalancedParen(command, i + 1, depth);
        if (ambiguous) { budget.overflow = true; return segments; }
        parseSubcommand(command.slice(i + 2, end - 1));
        current += command.slice(i, end);
        hasWord = true;
        i = end - 1;
        continue;
      }
      if (hasWord && /^\d+$/.test(current)) {
        current = "";
        hasWord = false;
      } else {
        flushWord();
      }
      pendingRedirect = ch === ">" ? "out" : "in";
      const next = command[i + 1];
      if (ch === ">" && (next === ">" || next === "|")) {
        i++;
      } else if (ch === ">" && next === "&") {
        pendingRedirect = "out_dup";
        i++;
      } else if (ch === "<" && next === "<") {
        i++;
        if (command[i + 1] === "<") i++;
      } else if (ch === "<" && next === "&") {
        pendingRedirect = "in_dup";
        i++;
      }
      continue;
    }
    current += ch;
    hasWord = true;
  }
  finishSegment(false, false);
  return segments;
}

export function unwrapCommand(words: string[]): { cmd: string; args: string[] } | undefined {
  let i = 0;
  while (i < words.length) {
    const word = words[i]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) { i++; continue; }
    if (SHELL_COMPOUND_PREFIXES.has(word)) { i++; continue; }
    const base = word.replace(/^.*\//, "").toLowerCase();
    if (base === "command" || base === "builtin" || base === "nohup" || base === "time") {
      i++;
      while (i < words.length && words[i]!.startsWith("-")) {
        if (words[i++] === "--") break;
      }
      continue;
    }
    if (base === "nice") {
      i++;
      while (i < words.length && words[i]!.startsWith("-")) {
        const flag = words[i++]!;
        if (flag === "--") break;
        if (flag === "-n") i++;
      }
      continue;
    }
    if (base === "env") {
      i++;
      while (i < words.length) {
        const cur = words[i]!;
        if (cur === "--") { i++; break; }
        // `env -S` / `--split-string` reparses arbitrary strings: fail closed.
        if (/^-[A-Za-z]*S/.test(cur) || cur === "--split-string" || cur.startsWith("--split-string=")) {
          return { cmd: FAIL_CLOSED_CMD, args: [] };
        }
        if (cur === "-u" || cur === "-C") { i += 2; continue; }
        if (cur.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(cur)) { i++; continue; }
        break;
      }
      continue;
    }
    return { cmd: base, args: words.slice(i + 1) };
  }
  return undefined;
}
