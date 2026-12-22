export const DEFAULT_SLASH_COMMANDS: ReadonlySet<string> = new Set([
  "teamwork", "swarm", "plan", "compact", "goal", "schedule", "browser", "grill-me", "learn", "boost", "review",
]);
const MAX_SESSIONS = 512, MAX_COMMANDS = 512;
const OPEN = "<chat-history-summary>", CLOSE = "</chat-history-summary>";

// Match BPA's token precedence: consume URLs (including queries) and multi-segment
// paths before considering a command. Adjacent non-ASCII prose is not a path.
// Start once per scheme-like run, not at every word boundary in long dotted or hyphenated text.
const url = /(?<![A-Za-z0-9+.-])[0-9+.-]*[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s<>"'`]+/;
const path = /\/[\p{L}\p{M}\p{N}._~%+-]+\/[\p{L}\p{M}\p{N}._~%+\/-]*/u;
const name = /[A-Za-z][A-Za-z0-9_-]*(?::[A-Za-z0-9_-]+)*/;
const validName = new RegExp(`^${name.source}$`);
const token = new RegExp([
  url.source, path.source,
  String.raw`(?<![A-Za-z0-9._~:/\\-])/(${name.source})(?![A-Za-z0-9_/-]|:[A-Za-z0-9_-]|\.[\p{L}\p{N}])`,
].join("|"), "gu");

export function sanitizeSlashText(text: string, knownCommands = DEFAULT_SLASH_COMMANDS): string {
  if (!text.includes("/")) return text;
  return text.replace(token, (match, command: string | undefined) =>
    command && knownCommands.has(command.toLowerCase()) ? `\uFF0F${command}` : match);
}

export function sanitizeChatHistoryBlocks(text: string, knownCommands = DEFAULT_SLASH_COMMANDS): string {
  // Search forward only, even for repeated opening tags without a closing tag.
  let offset = 0, result = "";
  for (;;) {
    const start = text.indexOf(OPEN, offset);
    if (start < 0) break;
    const body = start + OPEN.length, end = text.indexOf(CLOSE, body);
    if (end < 0) break;
    result += text.slice(offset, body) + sanitizeSlashText(text.slice(body, end), knownCommands) + CLOSE;
    offset = end + CLOSE.length;
  }
  return offset ? result + text.slice(offset) : text;
}

/** Raw ACP advertisements are snapshots, independent of bridge command routing. */
export class PromptCommandRegistry {
  private readonly sessions = new Map<string, ReadonlySet<string>>();

  observe(sessionId: string, availableCommands: unknown): void {
    if (!sessionId || sessionId.length > 256 || !Array.isArray(availableCommands)) return;
    const commands = new Set(DEFAULT_SLASH_COMMANDS);
    for (const entry of availableCommands) {
      const raw: unknown = entry?.name;
      if (typeof raw !== "string") continue;
      const normalized = raw.trim().replace(/^\/+/, "").toLowerCase();
      if (normalized.length > 128 || !validName.test(normalized)) continue;
      commands.add(normalized);
      if (commands.size >= MAX_COMMANDS) break;
    }
    this.sessions.delete(sessionId);
    this.sessions.set(sessionId, commands);
    if (this.sessions.size > MAX_SESSIONS) this.sessions.delete(this.sessions.keys().next().value!);
  }
  commandsFor(sessionId: string): ReadonlySet<string> {
    return this.sessions.get(sessionId) ?? DEFAULT_SLASH_COMMANDS;
  }
  sanitize(sessionId: string, text: string): string {
    return sanitizeSlashText(text, this.commandsFor(sessionId));
  }
  sanitizeChatHistory(sessionId: string, text: string): string {
    return sanitizeChatHistoryBlocks(text, this.commandsFor(sessionId));
  }
  delete(sessionId: string): void { this.sessions.delete(sessionId); }
  clear(): void { this.sessions.clear(); }
}
