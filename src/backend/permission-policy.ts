// Dependency-free permission classification and redline rules shared by the Pi
// extension (loaded directly by Pi) and Wanda's ACP permission forwarding layer.
// This is a convenience and footgun-prevention guardrail, NOT an OS sandbox.

export const PERMISSION_POLICIES = ["relaxed", "strict"] as const;
export type PermissionPolicy = (typeof PERMISSION_POLICIES)[number];

export const CONSECUTIVE_DENY_LIMIT = 3;
export const CONSECUTIVE_DENY_STOP_REASON =
  "Denied by user (3 consecutive denials in this session). Stop attempting tool calls and ask the user how to proceed.";

export function isPermissionPolicy(value: unknown): value is PermissionPolicy {
  return typeof value === "string" && PERMISSION_POLICIES.some(policy => policy === value);
}

// Credential & secret paths: BOTH reads and writes/deletes require manual once-only approval.
const SENSITIVE_CREDENTIAL_PATH_PATTERN = new RegExp([
  String.raw`(?:^|/)\.env(?:\.(?!(?:example|sample|template)$)[^/]+)?$`,
  String.raw`(?:^|/)\.(?:ssh|aws|gnupg|kube)(?:/|$)`,
  String.raw`(?:^|/)(?:auth|mcp-auth)\.json$`,
  String.raw`(?:^|/)\.(?:netrc|npmrc|pypirc)$`,
  String.raw`(?:^|/)(?:id_rsa|id_ed25519|id_ecdsa|credentials)(?:\.[^/]+)?$`,
  String.raw`\.(?:pem|key|p12|pfx)$`,
].join("|"), "i");

// Bot core files, protected Wanda state, and system/shell startup files:
// writes/edits/deletes require manual once-only approval; ordinary reads are allowed.
const SENSITIVE_WRITE_ONLY_PATH_PATTERN = new RegExp([
  String.raw`(?:^|/)(?:private/)?etc(?:/|$)`,
  String.raw`(?:^|/)(?:state|restart-guard|schedules|(?:cron|review|skill)-[^/]+)\.json$`,
  String.raw`(?:^|/)state(?:/|$)`,
  String.raw`(?:^|/)pi-sessions(?:/|$)`,
  String.raw`(?:^|/)(?:MEMORY|BOT)\.md$`,
  String.raw`(?:^|/)\.(?:zshrc|zprofile|zshenv|bashrc|bash_profile|profile)$`,
].join("|"), "i");

// High-risk command detection runs through the single-pass quote-aware shell lexer
// below (`parseShellSegments` + `segmentHasHighRiskCommand` / `segmentTouchesCredentialPath`
// / `segmentMutatesProtectedPath`), so comments and quoted literals are never misparsed.

interface LexedSegment {
  words: string[];
  outputRedirects: string[];
  inputRedirects: string[];
  pipedIn: boolean;
}

const PIPED_SHELL_EXECUTORS = new Set(["sh", "bash", "zsh", "dash", "ksh", "eval"]);
const SHELL_COMPOUND_PREFIXES = new Set(["if", "elif", "then", "else", "while", "until", "do", "{", "!", "coproc"]);
const FAIL_CLOSED_CMD = "__wanda_fail_closed__";
const MAX_SHELL_PARSE_DEPTH = 16;
const MAX_SHELL_PARSE_SEGMENTS = 512;
const MAX_SHELL_COMMAND_CHARS = 65_536;

interface ParseBudget {
  segments: number;
  overflow: boolean;
}

function normalizePath(value: string): string {
  return value.trim().replace(/\\/g, "/");
}

function isWriteOnlyProtectedPath(value: string | undefined): boolean {
  if (!value || !value.trim()) return false;
  return SENSITIVE_WRITE_ONLY_PATH_PATTERN.test(normalizePath(value));
}

function scanBalancedParen(command: string, openIndex: number, nesting = 0): { end: number; ambiguous: boolean } {
  if (nesting > MAX_SHELL_PARSE_DEPTH) return { end: command.length, ambiguous: true };
  let depth = 1;
  let j = openIndex + 1;
  let innerQuote: '"' | "'" | undefined;
  const caseStack: Array<"word" | "in" | "pattern" | "body"> = [];
  let commandPos = true;
  let patternHasParenOrPipe = false;
  let word = "";
  let hasWord = false;
  let wordQuoted = false;

  const topCase = () => caseStack.at(-1);

  const flushToken = () => {
    if (!hasWord) return;
    const token = word;
    const quoted = wordQuoted;
    word = "";
    hasWord = false;
    wordQuoted = false;

    const state = topCase();
    if (state === "word") {
      caseStack[caseStack.length - 1] = "in";
      commandPos = false;
      return;
    }
    if (state === "in") {
      if (!quoted && token === "in") {
        caseStack[caseStack.length - 1] = "pattern";
        patternHasParenOrPipe = false;
        commandPos = false;
      } else {
        // Malformed case header: fail closed by leaving unclosed state.
        caseStack.push("in");
      }
      return;
    }
    if (state === "pattern") {
      if (!quoted && !patternHasParenOrPipe && token === "esac") {
        caseStack.pop();
        commandPos = false;
      }
      return;
    }
    // Normal command position or case body
    if (commandPos) {
      if (!quoted && token === "case") {
        caseStack.push("word");
        commandPos = false;
        return;
      }
      if (!quoted && state === "body" && token === "esac") {
        caseStack.pop();
        commandPos = false;
        return;
      }
      if (!quoted && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token) || SHELL_COMPOUND_PREFIXES.has(token))) {
        // Stay in command position after env assignments and compound introducers (`if`, `then`, `do`, `{`, `!`, ...).
        return;
      }
      commandPos = false;
    }
  };

  while (j < command.length && depth > 0) {
    const c = command[j]!;
    if (c === "\\" && innerQuote !== "'") {
      if (command[j + 1] === "\n") { j += 2; continue; }
      if (command[j + 1] === "\r" && command[j + 2] === "\n") { j += 3; continue; }
    }
    if (innerQuote) {
      if (innerQuote === '"' && c === "$" && command[j + 1] === "(") {
        const nested = scanBalancedParen(command, j + 1, nesting + 1);
        if (nested.ambiguous) return { end: command.length, ambiguous: true };
        j = nested.end;
        continue;
      }
      if (c === "\\" && innerQuote === '"' && j + 1 < command.length) j++;
      else if (c === innerQuote) innerQuote = undefined;
      j++;
      continue;
    }
    if (c === "\\" && j + 1 < command.length) {
      word += command[j + 1]!;
      hasWord = true;
      wordQuoted = true;
      j += 2;
      continue;
    }
    if (c === '"' || c === "'") {
      innerQuote = c;
      hasWord = true;
      wordQuoted = true;
      j++;
      continue;
    }
    // Unquoted `#` at word boundary starts a comment until newline.
    if (c === "#" && !hasWord) {
      while (j + 1 < command.length && command[j + 1] !== "\n") j++;
      j++;
      continue;
    }
    // Heredocs (`<<`, excluding here-string `<<<`) inside `$(...)` can contain arbitrary `)`; fail closed.
    if (c === "<" && command[j + 1] === "<" && command[j + 2] !== "<") {
      return { end: command.length, ambiguous: true };
    }
    if (c === "\n") {
      flushToken();
      if (topCase() !== "word" && topCase() !== "in" && topCase() !== "pattern") {
        commandPos = true;
      }
      j++;
      continue;
    }
    if (/\s/.test(c)) {
      flushToken();
      j++;
      continue;
    }
    if (c === ";" || c === "|" || c === "&") {
      flushToken();
      if (topCase() === "pattern" && c === "|") {
        patternHasParenOrPipe = true;
        j++;
        continue;
      }
      if (topCase() === "body" && c === ";" && (command[j + 1] === ";" || command[j + 1] === "&")) {
        caseStack[caseStack.length - 1] = "pattern";
        patternHasParenOrPipe = false;
        commandPos = false;
        j += 2;
        if (command[j] === "&") j++;
        continue;
      }
      // Preserve `>&` / `&>` redirections without resetting commandPos.
      if (c === "&" && (command[j - 1] === ">" || command[j + 1] === ">")) {
        j++;
        continue;
      }
      commandPos = true;
      if ((c === "|" || c === "&") && (command[j + 1] === c || (c === "|" && command[j + 1] === "&"))) j++;
      j++;
      continue;
    }
    if (c === "(") {
      flushToken();
      if (topCase() === "pattern") {
        patternHasParenOrPipe = true;
      } else {
        depth++;
        commandPos = true;
      }
      j++;
      continue;
    }
    if (c === ")") {
      flushToken();
      if (topCase() === "pattern") {
        caseStack[caseStack.length - 1] = "body";
        patternHasParenOrPipe = false;
        commandPos = true;
      } else {
        depth--;
        commandPos = false;
      }
      j++;
      continue;
    }
    word += c;
    hasWord = true;
    j++;
  }
  flushToken();
  return { end: j, ambiguous: depth !== 0 || caseStack.length !== 0 || innerQuote !== undefined };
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
 * Single-pass POSIX-style quote-aware shell lexer that splits segments while
 * handling line continuations (`\\\n` / `\\\r\n` outside single quotes),
 * `#` comments at word start, partial quote concatenation (`./"auth.json"`),
 * command/process substitutions preserving parent command context (`cp $(pwd)/a BOT.md`),
 * pipe tracking (`|`, `|&`, preserved across newlines/comments), and
 * input/output redirections with or without spaces (`cat<.env`, `echo x>BOT.md`).
 * Bounded by depth and segment budgets; budget overflow sets `budget.overflow` (fail-closed).
 */
function parseShellSegments(command: string, depth = 0, budget: ParseBudget = { segments: 0, overflow: false }): LexedSegment[] {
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
      // Distinguish fd duplication/close (`2>&1`, `>&-`) from Bash file redirect (`>&BOT.md`).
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
    // Line continuation `\` + newline (`\n` or `\r\n`) is removed outside single quotes.
    if (ch === "\\" && quote !== "'") {
      if (command[i + 1] === "\n") { i += 1; continue; }
      if (command[i + 1] === "\r" && command[i + 2] === "\n") { i += 2; continue; }
    }
    if (quote) {
      if (quote === '"' && ch === "$" && command[i + 1] === "(") {
        const { end, ambiguous } = scanBalancedParen(command, i + 1);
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
    // Unquoted command substitution `$(...)` or `` `...` ``: inspect inner command while preserving outer word/command context.
    if (ch === "$" && command[i + 1] === "(") {
      const { end, ambiguous } = scanBalancedParen(command, i + 1);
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
    // Unquoted `#` at the start of a word begins a shell comment until newline.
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
      // Bare subshells `(cmd)` and case clauses `pat) cmd` start a new command position;
      // preserve pending `pipedIn` across leading `(` (e.g. `curl ... | (bash)`).
      finishSegment(false, ch === "(");
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "&") {
      // Preserve fd/clobber redirections like `2>&1`, `&>file` inside the current segment.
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
      // Process substitution `<(cmd)` / `>(cmd)`: inspect inner command while preserving outer word/command context.
      if (command[i + 1] === "(") {
        const { end, ambiguous } = scanBalancedParen(command, i + 1);
        if (ambiguous) { budget.overflow = true; return segments; }
        parseSubcommand(command.slice(i + 2, end - 1));
        current += command.slice(i, end);
        hasWord = true;
        i = end - 1;
        continue;
      }
      // Treat leading fd prefix (`1>`, `2>>`) as part of the redirection operator, not a word.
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
        // `>&` may be fd duplication (`2>&1`, `>&-`) OR Bash file redirection (`>&BOT.md`, `>&.env`).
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

function unwrapCommand(inputWords: string[], depth = 0): { cmd: string; args: string[] } | undefined {
  if (depth > 8) return { cmd: FAIL_CLOSED_CMD, args: [] };
  let words = inputWords;
  let i = 0;
  while (i < words.length) {
    const word = words[i]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) { i++; continue; }
    if (SHELL_COMPOUND_PREFIXES.has(word)) { i++; continue; }
    const base = word.replace(/^.*\//, "").toLowerCase();
    if (base === "command" || base === "builtin" || base === "nohup" || base === "time") {
      i++;
      while (i < words.length && words[i]!.startsWith("-")) {
        const flag = words[i++]!;
        if (flag === "--") break;
      }
      continue;
    }
    if (base === "nice") {
      i++;
      while (i < words.length && words[i]!.startsWith("-")) {
        const flag = words[i++]!;
        if (flag === "--") break;
        if (flag === "-n") { i++; continue; }
      }
      continue;
    }
    if (base === "env") {
      i++;
      while (i < words.length) {
        const cur = words[i]!;
        if (cur === "--") { i++; break; }
        const combinedSplit = /^-[A-Za-z]*S(.*)$/.exec(cur);
        if (combinedSplit || cur === "--split-string" || cur.startsWith("--split-string=")) {
          let splitRaw: string | undefined;
          let restIndex: number;
          if (cur === "--split-string" || (combinedSplit && !combinedSplit[1])) {
            splitRaw = words[i + 1];
            restIndex = i + 2;
          } else if (cur.startsWith("--split-string=")) {
            splitRaw = cur.slice("--split-string=".length);
            restIndex = i + 1;
          } else {
            splitRaw = combinedSplit![1];
            restIndex = i + 1;
          }
          if (!splitRaw || !splitRaw.trim()) return { cmd: FAIL_CLOSED_CMD, args: [] };
          const splitBudget: ParseBudget = { segments: 0, overflow: false };
          const splitSegments = parseShellSegments(splitRaw, depth + 1, splitBudget);
          if (splitBudget.overflow) return { cmd: FAIL_CLOSED_CMD, args: [] };
          const splitWords = splitSegments.flatMap(s => s.words);
          if (!splitWords.length) return { cmd: FAIL_CLOSED_CMD, args: [] };
          // Keep parsing inside `env` option context so `-S '-i ...'` / `-S '-u FOO ...'` work identically to GNU/BSD env.
          return unwrapCommand(["env", ...splitWords, ...words.slice(restIndex)], depth + 1);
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

function extractTargetDirectoriesAndPositionals(args: string[]): { targetDirs: string[]; positionals: string[] } {
  const targetDirs: string[] = [];
  const positionals: string[] = [];
  let endOfOpts = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (endOfOpts) {
      positionals.push(arg);
      continue;
    }
    if (arg === "--") {
      endOfOpts = true;
      continue;
    }
    if (arg === "-t" || arg === "--target-directory") {
      if (args[i + 1]) targetDirs.push(args[++i]!);
      continue;
    }
    if (arg.startsWith("--target-directory=")) {
      targetDirs.push(arg.slice("--target-directory=".length));
      continue;
    }
    if (arg.startsWith("-t") && arg.length > 2) {
      targetDirs.push(arg.slice(2));
      continue;
    }
    if (arg.startsWith("-")) continue;
    positionals.push(arg);
  }
  return { targetDirs, positionals };
}

function segmentTouchesCredentialPath(lexed: LexedSegment): boolean {
  const unwrapped = unwrapCommand(lexed.words);
  const candidates = [
    ...lexed.words,
    ...(unwrapped ? [unwrapped.cmd, ...unwrapped.args] : []),
    ...lexed.outputRedirects,
    ...lexed.inputRedirects,
  ];
  for (const raw of candidates) {
    const cleaned = raw.replace(/[,;:]+$/, "");
    if (isSensitiveCredentialPath(cleaned)) return true;
    const eq = cleaned.indexOf("=");
    if (eq > 0 && eq < cleaned.length - 1 && isSensitiveCredentialPath(cleaned.slice(eq + 1))) return true;
  }
  return false;
}

function segmentHasHighRiskCommand(lexed: LexedSegment, pipedIn: boolean): boolean {
  const unwrapped = unwrapCommand(lexed.words);
  if (!unwrapped) return false;
  const { cmd, args } = unwrapped;
  if (cmd === FAIL_CLOSED_CMD) return true;
  if (pipedIn && PIPED_SHELL_EXECUTORS.has(cmd)) return true;
  if (cmd === "rm") {
    return args.some(a => /^-(?:[a-z]*[rf][a-z]*|-(?:recursive|force))$/i.test(a));
  }
  if (cmd === "rmdir" || cmd === "shred" || cmd === "unlink" || cmd === "truncate" || /^mkfs(?:\.\w+)?$/i.test(cmd)) {
    return true;
  }
  if (cmd === "dd") {
    return args.some(a => a.toLowerCase().startsWith("if="));
  }
  if (cmd === "diskutil") {
    return args.some(a => /^erase\w*$/i.test(a));
  }
  if (cmd === "find") {
    return args.includes("-delete");
  }
  if (["sudo", "doas", "su", "launchctl", "systemctl", "service", "shutdown", "reboot", "halt", "poweroff"].includes(cmd)) {
    return true;
  }
  if (cmd === "security") {
    return args.some(a => /^find-(?:generic|internet)-password$/i.test(a));
  }
  return false;
}

function segmentMutatesProtectedPath(lexed: LexedSegment): boolean {
  // 1. Any output redirection targeting a protected path (quote-aware, handles `>BOT.md`, `>>MEMORY.md`, `>|BOT.md`, `>./"BOT.md"`).
  if (lexed.outputRedirects.some(target => isWriteOnlyProtectedPath(target))) return true;

  const unwrapped = unwrapCommand(lexed.words);
  if (!unwrapped) return false;
  const { cmd, args } = unwrapped;

  if (cmd === "tee" || cmd === "rm" || cmd === "chmod" || cmd === "chown" || cmd === "chgrp" || cmd === "truncate") {
    const { positionals } = extractTargetDirectoriesAndPositionals(args);
    return positionals.some(arg => isWriteOnlyProtectedPath(arg));
  }
  if (cmd === "mv") {
    const { targetDirs, positionals } = extractTargetDirectoriesAndPositionals(args);
    return targetDirs.some(dir => isWriteOnlyProtectedPath(dir))
      || positionals.some(arg => isWriteOnlyProtectedPath(arg));
  }
  if (cmd === "cp" || cmd === "ln" || cmd === "install") {
    const { targetDirs, positionals } = extractTargetDirectoriesAndPositionals(args);
    if (targetDirs.some(dir => isWriteOnlyProtectedPath(dir))) return true;
    // When -t / --target-directory is specified, all positionals are sources, not destinations.
    if (targetDirs.length > 0) return false;
    return isWriteOnlyProtectedPath(positionals.at(-1));
  }
  if (cmd === "sed" || cmd === "perl") {
    const inPlace = args.some(a => /^-(?:[a-z]*i.*|-in-place(?:=.*)?)$/i.test(a));
    if (!inPlace) return false;
    const { positionals } = extractTargetDirectoriesAndPositionals(args);
    return positionals.some(arg => isWriteOnlyProtectedPath(arg));
  }
  if (cmd === "dd") {
    return args.some(a => a.toLowerCase().startsWith("of=") && isWriteOnlyProtectedPath(a.slice(3)));
  }
  return false;
}

export function isSensitiveCredentialPath(value: string | undefined): boolean {
  if (!value || !value.trim()) return false;
  return SENSITIVE_CREDENTIAL_PATH_PATTERN.test(normalizePath(value));
}

export function isSensitiveReadPath(value: string | undefined): boolean {
  return isSensitiveCredentialPath(value);
}

export function isSensitiveWritePath(value: string | undefined): boolean {
  if (!value || !value.trim()) return true; // Fail closed when target path is missing.
  const normalized = normalizePath(value);
  return SENSITIVE_CREDENTIAL_PATH_PATTERN.test(normalized) || SENSITIVE_WRITE_ONLY_PATH_PATTERN.test(normalized);
}

export function isSensitiveCommand(value: string | undefined): boolean {
  if (!value || !value.trim()) return true; // Fail closed when command text is missing.
  if (value.length > MAX_SHELL_COMMAND_CHARS) return true; // Fail closed on oversized commands.
  const budget: ParseBudget = { segments: 0, overflow: false };
  const segments = parseShellSegments(value, 0, budget);
  if (budget.overflow) return true; // Fail closed when recursion depth or segment budget is exceeded.
  for (const lexed of segments) {
    if (segmentHasHighRiskCommand(lexed, lexed.pipedIn)) return true;
    // Any reference (read or write) to a credential path in a shell command is high-risk.
    if (segmentTouchesCredentialPath(lexed)) return true;
    // Write/mutation targets referencing protected core/state/system paths are high-risk,
    // while plain reads (and quoted literal text like `echo 'a > BOT.md'`) remain allowed.
    if (segmentMutatesProtectedPath(lexed)) return true;
  }
  return false;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function ownStringValues(input: Record<string, unknown>, keys: readonly string[]): string[] {
  const out: string[] = [];
  for (const [key, value] of Object.entries(input)) {
    if (typeof value === "string" && keys.includes(key.toLowerCase())) out.push(value);
  }
  return out;
}

function deepEqualJson(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, index) => deepEqualJson(item, b[index]));
  }
  if (isRecord(a) && isRecord(b)) {
    const keysA = Object.keys(a), keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    return keysA.every(k => Object.prototype.hasOwnProperty.call(b, k) && deepEqualJson(a[k], b[k]));
  }
  return false;
}

const COMMAND_KEYS = ["command", "commandline", "cmd"] as const;
const PATH_KEYS = ["path", "file_path", "filepath", "targetfile", "target_file", "absolutepath", "destination", "dest", "source", "src", "from", "to"] as const;

const SHELL_TOOL_NAMES = new Set(["run_command", "bash", "powershell", "shell", "exec", "terminal"]);
const WRITE_TOOL_NAMES = new Set([
  "write_file", "edit_file", "write", "edit", "write_to_file", "replace_file_content",
  "multi_replace_file_content", "move_file", "rename_file", "create_file", "patch_file",
]);
const DELETE_TOOL_NAMES = new Set(["delete_file", "remove_file", "rm_file", "unlink_file"]);
const READ_TOOL_NAMES = new Set([
  "read_file", "view_file", "view_file_outline", "view_code_item", "list_dir",
  "find_by_name", "grep_search", "search_web", "read", "grep", "find", "ls",
  "read_resource", "list_resources",
]);

export interface ToolPermissionClassification {
  /** High-risk redline or malformed tool call: always requires manual once-only approval. */
  sensitive: boolean;
  /** Whether safe to auto-approve under `relaxed` policy (outside `plan` mode). */
  relaxedAutoApprove: boolean;
  /** Whether safe to auto-approve even in `plan` mode under `relaxed` policy (pure non-credential read). */
  readOnlySafe: boolean;
  /** Stable session-grant key for non-sensitive interactive approvals. */
  sessionKey?: string;
  /** Short classification label for diagnostics and tests. */
  reason: string;
}

function normalizedName(toolCall: Record<string, unknown>): string {
  const name = typeof toolCall.name === "string" ? toolCall.name.trim() : "";
  if (name) return name;
  const title = typeof toolCall.title === "string" ? toolCall.title.trim() : "";
  return title;
}

/**
 * Classifies an ACP `session/request_permission` toolCall payload for Wanda's
 * permission forwarding layer (`agy` backend). Malformed or ambiguous payloads
 * fail closed (`sensitive: true`, `relaxedAutoApprove: false`).
 */
export function classifyAcpPermissionToolCall(toolCall: Record<string, unknown>): ToolPermissionClassification {
  const rawName = typeof toolCall.name === "string" ? toolCall.name.trim() : "";
  const lowerName = rawName.toLowerCase();
  const kind = typeof toolCall.kind === "string" ? toolCall.kind.trim().toLowerCase() : "";
  const title = typeof toolCall.title === "string" ? toolCall.title : "";
  const rawInput = toolCall.rawInput;
  const args = toolCall.args;
  const inputRecord = isRecord(rawInput) ? rawInput : undefined;

  // 1. Detect ANY MCP-shaped payload first so malformed/spoofed MCP calls never fall through.
  const looksLikeMcp = lowerName === "call_mcp_tool"
    || title.startsWith("MCP Tool ")
    || (inputRecord !== undefined && ("ServerName" in inputRecord || "ToolName" in inputRecord))
    || (isRecord(args) && ("ServerName" in args || "ToolName" in args));

  if (looksLikeMcp) {
    if (lowerName !== "call_mcp_tool" || kind !== "execute" || !inputRecord) {
      return { sensitive: true, relaxedAutoApprove: false, readOnlySafe: false, reason: "malformed_mcp" };
    }
    const { ServerName, ToolName, Arguments } = inputRecord;
    if (typeof ServerName !== "string" || !ServerName.trim() || typeof ToolName !== "string" || !ToolName.trim()) {
      return { sensitive: true, relaxedAutoApprove: false, readOnlySafe: false, reason: "malformed_mcp" };
    }
    if (ServerName !== ServerName.trim() || ToolName !== ToolName.trim()) {
      return { sensitive: true, relaxedAutoApprove: false, readOnlySafe: false, reason: "malformed_mcp" };
    }
    if (Arguments !== undefined && !isRecord(Arguments)) {
      return { sensitive: true, relaxedAutoApprove: false, readOnlySafe: false, reason: "malformed_mcp" };
    }
    if (title !== `MCP Tool ${ToolName}`) {
      return { sensitive: true, relaxedAutoApprove: false, readOnlySafe: false, reason: "mismatched_mcp_title" };
    }
    if (args !== undefined) {
      if (!isRecord(args) || args.ServerName !== ServerName || args.ToolName !== ToolName) {
        return { sensitive: true, relaxedAutoApprove: false, readOnlySafe: false, reason: "mismatched_mcp_args" };
      }
      if (args.Arguments !== undefined && !isRecord(args.Arguments)) {
        return { sensitive: true, relaxedAutoApprove: false, readOnlySafe: false, reason: "mismatched_mcp_args" };
      }
      if (!deepEqualJson(args.Arguments, Arguments)) {
        return { sensitive: true, relaxedAutoApprove: false, readOnlySafe: false, reason: "mismatched_mcp_args" };
      }
    }
    if (ServerName.toLowerCase() === "wanda-brain" && ServerName !== "wanda-brain") {
      return { sensitive: true, relaxedAutoApprove: false, readOnlySafe: false, reason: "spoofed_brain_server" };
    }
    if (ServerName === "wanda-brain") {
      // Read-only wanda-brain tools are handled strictly by autoApproveReadOnlyBrainOption
      // (which enforces mcpEnabled / historyArchiveEnabled / knowledgeRoot gates).
      if (ToolName === "memory_read" || ToolName === "session_search" || ToolName === "knowledge_search") {
        return { sensitive: false, relaxedAutoApprove: false, readOnlySafe: false, reason: "brain_read_gated" };
      }
      // Cooperative wanda-brain memory_write: auto-approved in relaxed; once-only in strict.
      if (ToolName === "memory_write") {
        return { sensitive: false, relaxedAutoApprove: true, readOnlySafe: false, reason: "brain_memory_write" };
      }
      return { sensitive: true, relaxedAutoApprove: false, readOnlySafe: false, reason: "unknown_brain_tool" };
    }
    // External MCP tools: auto-approved in relaxed; session-grantable in strict.
    return {
      sensitive: false,
      relaxedAutoApprove: true,
      readOnlySafe: false,
      sessionKey: `mcp:${ServerName}:${ToolName}`,
      reason: "mcp_tool",
    };
  }

  // 2. Delete tools
  if (kind === "delete" || DELETE_TOOL_NAMES.has(lowerName) || /\b(?:delete|remove)_file\b/i.test(lowerName)) {
    return { sensitive: true, relaxedAutoApprove: false, readOnlySafe: false, reason: "delete_tool" };
  }

  const commands = inputRecord ? ownStringValues(inputRecord, COMMAND_KEYS) : [];
  const paths = inputRecord ? ownStringValues(inputRecord, PATH_KEYS) : [];

  // 3. Shell / execute tools
  const lowerTitle = title.trim().toLowerCase();
  const isShell = kind === "execute" || SHELL_TOOL_NAMES.has(lowerName) || SHELL_TOOL_NAMES.has(lowerTitle) || commands.length > 0;
  if (isShell) {
    if (commands.length === 0 || commands.some(cmd => isSensitiveCommand(cmd))) {
      return { sensitive: true, relaxedAutoApprove: false, readOnlySafe: false, reason: "sensitive_command" };
    }
    const keyName = lowerName || lowerTitle || "execute";
    return {
      sensitive: false,
      relaxedAutoApprove: true,
      readOnlySafe: false,
      sessionKey: `tool:${keyName}`,
      reason: "ordinary_command",
    };
  }

  // 4. Write / edit / move tools
  const isWrite = kind === "edit" || kind === "move" || WRITE_TOOL_NAMES.has(lowerName) || WRITE_TOOL_NAMES.has(lowerTitle);
  if (isWrite) {
    if (paths.length === 0 || paths.some(path => isSensitiveWritePath(path))) {
      return { sensitive: true, relaxedAutoApprove: false, readOnlySafe: false, reason: "sensitive_write" };
    }
    const keyName = lowerName || lowerTitle || "edit";
    return {
      sensitive: false,
      relaxedAutoApprove: true,
      readOnlySafe: false,
      sessionKey: `tool:${keyName}`,
      reason: "ordinary_write",
    };
  }

  // 5. Read / search / fetch / think tools
  const isRead = kind === "read" || kind === "search" || kind === "fetch" || kind === "think"
    || READ_TOOL_NAMES.has(lowerName) || READ_TOOL_NAMES.has(lowerTitle);
  if (isRead) {
    if (paths.some(path => isSensitiveReadPath(path))) {
      return { sensitive: true, relaxedAutoApprove: false, readOnlySafe: false, reason: "sensitive_read" };
    }
    const keyName = lowerName || lowerTitle || "read";
    return {
      sensitive: false,
      relaxedAutoApprove: true,
      readOnlySafe: true,
      sessionKey: `tool:${keyName}`,
      reason: "ordinary_read",
    };
  }

  // 6. Other tools: fail closed if rawInput touches sensitive paths; otherwise allow in relaxed.
  if (paths.some(path => isSensitiveWritePath(path))) {
    return { sensitive: true, relaxedAutoApprove: false, readOnlySafe: false, reason: "sensitive_path_other" };
  }
  const label = normalizedName(toolCall).toLowerCase();
  if (!label) {
    return { sensitive: true, relaxedAutoApprove: false, readOnlySafe: false, reason: "unknown_unnamed" };
  }
  return {
    sensitive: false,
    relaxedAutoApprove: true,
    readOnlySafe: false,
    sessionKey: `tool:${label.slice(0, 120)}`,
    reason: "other_tool",
  };
}
