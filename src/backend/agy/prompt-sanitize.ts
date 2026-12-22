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

export function sanitizeSlashText(text: string, knownCommands = DEFAULT_SLASH_COMMANDS, format: "text" | "json" = "text"): string {
  if (!text.includes("/")) return text;
  // For serialized review data the model must be able to copy exact oldText after JSON decoding.
  const slash = format === "json" ? "\\u002f" : "\uFF0F";
  return text.replace(token, (match, command: string | undefined) =>
    command && knownCommands.has(command.toLowerCase()) ? slash + command : match);
}

export function sanitizeChatHistoryBlocks(text: string, knownCommands = DEFAULT_SLASH_COMMANDS): string {
  // Only the host's consecutive leading summaries are context. Later XML may be a user example.
  let offset = 0, result = "";
  for (;;) {
    let start = offset;
    while (start < text.length && /\s/.test(text[start]!)) start++;
    if (!text.startsWith(OPEN, start)) break;
    const body = start + OPEN.length, end = text.indexOf(CLOSE, body);
    if (end < 0) break;
    result += text.slice(offset, body) + sanitizeSlashText(text.slice(body, end), knownCommands) + CLOSE;
    offset = end + CLOSE.length;
  }
  return offset ? result + text.slice(offset) : text;
}

/** A bounded advertisement can be staged during restore without retaining descriptions or other frame data. */
export class PromptCommandSnapshot extends Set<string> {
  constructor(entries: unknown[]) {
    super(DEFAULT_SLASH_COMMANDS);
    for (const entry of entries) {
      if (!entry || typeof entry !== "object" || !("name" in entry) || typeof entry.name !== "string") continue;
      const normalized = entry.name.trim().replace(/^\/+/, "").toLowerCase();
      if (normalized.length > 128 || !validName.test(normalized)) continue;
      this.add(normalized);
      if (this.size >= MAX_COMMANDS) break;
    }
  }
}

/** Raw ACP advertisements are independent of bridge command routing. */
export class PromptCommandRegistry {
  private readonly sessions = new Map<string, ReadonlySet<string>>();

  observe(sessionId: string, availableCommands: unknown): void {
    if (!sessionId || sessionId.length > 256) return;
    const commands = Array.isArray(availableCommands) ? new PromptCommandSnapshot(availableCommands) : availableCommands;
    if (!(commands instanceof PromptCommandSnapshot)) return;
    this.sessions.delete(sessionId);
    this.sessions.set(sessionId, commands);
    if (this.sessions.size > MAX_SESSIONS) this.sessions.delete(this.sessions.keys().next().value!);
  }
  commandsFor(sessionId: string): ReadonlySet<string> {
    return this.sessions.get(sessionId) ?? DEFAULT_SLASH_COMMANDS;
  }
  sanitize(sessionId: string, text: string, format?: "text" | "json"): string {
    return sanitizeSlashText(text, this.commandsFor(sessionId), format);
  }
  sanitizeChatHistory(sessionId: string, text: string): string {
    return sanitizeChatHistoryBlocks(text, this.commandsFor(sessionId));
  }
  delete(sessionId: string): void { this.sessions.delete(sessionId); }
  clear(): void { this.sessions.clear(); }
}
