# Wanda Detailed Reference

English | [简体中文](./reference.zh-CN.md) · [Back to README](../README.md) · [Philosophy](./PHILOSOPHY.md) · [Roadmap](./TODO.md)

This document holds the full behavioral specifications, security boundaries, environment variables, and service deployment details for Wanda.

## Contents

- [Local agent backends](#local-agent-backends)
- [Gemini API frontend fallback](#gemini-api-frontend-fallback)
- [Private Topics (Threaded Mode)](#private-topics-threaded-mode)
- [Replies, Forwards & Batching](#replies-forwards--batching)
- [Agent File Delivery](#agent-file-delivery)
- [Long-term memory and local history](#long-term-memory-and-local-history)
- [Skill Manager](#skill-manager)
- [Scheduled tasks and Heartbeat](#scheduled-tasks-and-heartbeat)
- [Paseo / generic ACP shared-brain proxy](#paseo--generic-acp-shared-brain-proxy)
- [Configuration](#configuration)
- [Multi-profile](#multi-profile)
- [Keep It Running](#keep-it-running)
- [Security & Scope](#security--scope)

## Local agent backends

Each profile selects `AGENT_BACKEND=agy|pi|codex|claude`; agy remains the default. Pi requires a locally authenticated `pi >= 1.8.0`. Set `PI_BINARY` to a persistent absolute path for background services, optionally `PI_MODEL=provider/modelId` and `PI_THINKING=off|minimal|low|medium|high|xhigh|max` (empty keeps Pi defaults; levels depend on the model).

Pi uses one JSONL RPC process per session, with a bounded pool and failure isolation. Persistent sessions use `dirname(STATE_FILE)/pi-sessions`; isolated tasks use `--no-session`. `/sessions` reads bounded metadata without launching Pi and omits sessions it can confirm have no messages. An empty `/new` session still resumes in the same chat after hibernation or restart. `/resume` requires an exact valid session ID and never silently creates a blank replacement. Session IDs are backend-bound. Changing a profile's backend does not convert its old sessions. `wanda acp-proxy --exec` requires an external ACP adapter; it does not translate Pi RPC.

### Pi extensions, MCP and skills

Wanda appends a thin, dependency-free extension with `-e` (`src/backend/pi/extension.ts` → `dist/backend/pi/extension.js`); normal sessions keep existing Pi extensions and `builtin:mcp`. No LLM SDK or duplicate MCP client is added. The internal `WANDA_PI_BRAIN_MCP` JSON carries `command`, `args` and `env: Record<string, string>` derived from the existing brain configuration (not ACP's env pair array). The extension registers `wanda-brain` through Pi's native MCP API with `exposure: "direct"`. Do not configure this internal variable or place secrets in it. Only the configuration JSON's env is limited to explicit brain settings, with no secrets added; this is not a complete allowlist for the MCP process environment. In the local Pi 1.8 implementation, `runtime.js` `createTransport` passes env without `inheritEnv: false`, and `pi-mcp` `StdioTransport` merges `process.env`. Wanda first sanitizes the Pi process environment, removing `TELEGRAM_BOT_TOKEN`, `TELEGRAM_ALLOWED_USER_IDS`, `GEMINI_FALLBACK_API_KEY` and `GEMINI_API_KEY`; native MCP still inherits that sanitized Pi environment. Other provider authentication and user extensions remain Pi-managed; Wanda does not change their authentication or native inheritance behavior. `WANDA_MCP_ENABLED=false` disables the mount; history-disabled mode still permits memory tools.

Only non-ephemeral sessions explicitly load `<DEFAULT_CWD>/.agents/skills`, independent of session cwd. Allowed-root, sensitive/state-path and directory-chain checks are followed by a bounded recursive preflight of the entire private skill tree: at most 4096 nodes including the root, depth 16 with root at 0, and each `SKILL.md` a regular file ≤128 KiB. Any internal symlink, file hardlink, special file, sensitive/protected state path, exceeded budget or failed snapshot recheck skips the whole optional directory, not just the offending entry; missing directories are also skipped. Successful preflight still passes `--skill <directory>`; isolated tasks do not receive this additional path. This is not cross-process atomic protection against malicious same-user replacement before Pi opens the files. Pi's own discovery is unchanged; this is not a filesystem access boundary.

### Pi tool policy and extension UI

Use `/mode default` for ordinary edits, commands, memory and knowledge tools, and external MCP. High-risk actions and Cron writes require one-time confirmation. `/mode auto` grants full access. `/mode plan` allows only safe reads, declining sensitive reads and writes without a card. `PI_APPROVAL_MODE` sets the initial mode. See [permissions](./permissions.md) for backend differences.

Recognized auto-allowed read/orchestration tools are native `read/grep/find/ls`, `codemode`/`tool_search` (QuickJS sandbox / discovery with zero direct OS/FS/network access; every nested `tools.<name>()` call still enters `tool_call` individually), and exact Pi MCP names `mcp__wanda_brain__memory_read`, `mcp__wanda_brain__memory_list`, `mcp__wanda_brain__session_search`, `mcp__wanda_brain__knowledge_search`, `mcp__wanda_brain__knowledge_overview`, `mcp__wanda_brain__knowledge_links`, `mcp__wanda_brain__knowledge_health`, and `mcp__wanda_brain__cron_list` when mounted (Pi normalizes `-` to `_` in `wanda-brain` → `wanda_brain`; no suffix matching; knowledge tools are gated on `KNOWLEDGE_ROOT` being mounted). `mcp__wanda_brain__memory_write`, `mcp__wanda_brain__knowledge_capture`, `mcp__wanda_brain__cron_upsert`, `mcp__wanda_brain__cron_delete` and unknown tools are not read-only.

Pi offers only allow once or deny. Three explicit denials abort the current turn or background job, even with silent approvals in between. A manual allow, new input, mode switch or session change resets the count. Unattended read-only sessions allow safe reads without opening dialogs.

Wanda tool approvals flow through existing Telegram permission cards. Supported `extension_ui_request` select/confirm/input/editor interactions map to existing question UI, with replies bound to the original process/session/request. A tool that prompts requires explicit approval. Missing handlers, invalid/unsupported requests or replies, timeouts, cancellation, disconnect and session closure fail closed; duplicate or late replies cannot approve another request. Nonblocking notification/status/widget/title/editor-text events are not approval. These hooks are defense in depth, not an OS sandbox or a restriction on arbitrary code in trusted extensions.

### Pi review, usage and frontend controls

- Manual and automatic `/review` reuse the Pi client in a temporary directory with `--no-session`. Tools, extensions, MCP, skills, prompt templates and context discovery are disabled. There is no Wanda extension. The prompt goes through stdin. Pi still reads settings and provider configuration from the selected profile, so use only a trusted profile.
- With `PI_CODING_AGENT_DIR` unset, review keeps Pi's default (`~/.pi/agent`). Set it to an absolute path, `~` or a `~/` path (expanded against `HOME`). Before each run, Wanda checks that the directory exists, belongs to the current user and is not writable by group or others. Neither the directory nor its ancestors may be symlinks, except for the fixed macOS ancestor aliases `/tmp`, `/var` and `/etc`. Wanda passes the resolved path to Pi or stops the review if validation fails. `PI_CODING_AGENT_DIR=""` uses an empty temporary profile instead of falling back to `~/.pi/agent`.
- Pi `/usage` queries `get_session_stats` for this chat/topic's already loaded active session only: cumulative input/output/cache-read/cache-write/total tokens and estimated cost, not subscription quota, remaining balance or a billing guarantee. No active session produces a hint, not a new/resumed session or agy quota probe. The query itself makes no model call.
- Context usage is separate: `contextUsage` or the last assistant usage with the current model window, never cumulative `tokens.total`. Unknown stays unknown; zero is valid. `/compact [instructions]` uses native RPC only when idle, then refreshes context usage and reports available before/after numbers.
- Pi `/provider` explains that authentication/providers belong to Pi and points to `/model`; it never offers Gemini fallback. `/model <keyword>` filters models, at most 20 visible choices; large unfiltered lists prioritize the current provider while retaining the current model. `/status` identifies agy or Pi; the Pi pool has no single PID.
- `wanda doctor` and `doctor --all` probe each profile's selected agy >=1.5.15, Pi >=1.8.0, Claude Code >=2.1.346 or Codex >=0.177.3. Dry-run reports the plan without launching the backend probe. Tests use offline fixtures, not real models or user profiles.

### Claude Code

Install Claude Code 2.1.346 or later. Sign in on the host with Pro/Max OAuth or configure API credentials or `apiKeyHelper`. Set `AGENT_BACKEND=claude`. Each session gets one stream-json process (default cap: eight including startup and shutdown). Images, sequential questions, `/compact [instructions]` and CLI-advertised models and effort levels are supported. Use `/queue` instead of steering. `/usage` never wakes a session; it shows active context, tokens, estimated cost (not a subscription bill), and subscription windows when available.

`/sessions` looks up only this bot's registered UUIDs for the selected cwd (initially `DEFAULT_CWD`), not terminal, Paseo or other bots' sessions. Titles use explicit names, summaries or short IDs and timestamps. Listing and resume verify file identity and cwd using bounded head and tail windows. The head must contain matching session metadata; the middle is not scanned. Isolated tasks are not persisted. Sessions use user settings only and strict MCP configuration. The Wanda skill index respects `KNOWLEDGE_SKILLS` and private shadowing without mounting extra directories. See [permissions](./permissions.md).

Review uses an independent Claude `plan` session with `--safe-mode --tools "" --strict-mcp-config --no-session-persistence`. Unexpected tools or MCP servers at initialization fail the run. This is not an OS sandbox.

### Codex CLI

Run `codex login` locally and set `AGENT_BACKEND=codex` for the profile. One `codex app-server --stdio` multiplexes threads over NDJSON. List and resume threads, send images, and use `/model` and `/effort` for the choices advertised by the CLI. Steer is supported; native follow-up is not. `/compact` does not accept custom instructions. `/usage` reads account windows (typically five hours and weekly) and credits without requiring an active session; `/provider` cannot switch to Gemini. Context warnings use the latest usage, not cumulative totals.

Wanda mounts brain MCP per thread and adds validated knowledge skill directories not shadowed by private skills, without editing host configuration. Regular threads can still use host-configured tools. See [Codex approval boundaries](./permissions.md#codex-approval-boundaries) for policies and side tasks.

Codex checks patch targets and command working directories against the current directory, `KNOWLEDGE_ROOT` and `ALLOWED_CWD_ROOTS`. In `default`, delete patches require confirmation. In `plan`, only verified read/list/search commands without unknown actions, sensitive targets or output redirection qualify; writes, external MCP and interactive forms are denied.

Review requires a private, user-owned, non-symlinked, single-link `$CODEX_HOME/auth.json` (default `~/.codex/auth.json`); keychain-only auth is unsupported. It copies credentials with mode `0600` and never writes refreshes back. Review uses a fresh HOME, empty workspace, clean config disabling MCP, Apps, hooks, plugins and skills, and an ephemeral read-only thread. Review denies tool requests and cleans up the temporary directory after reclaiming the process group.

## Gemini API frontend fallback

This section applies only to the agy backend; Pi uses `/model` instead.

Configure the optional `GEMINI_FALLBACK_API_KEY` on the host to enable explicit Telegram frontend switching between subscription and Gemini API. Without it, no API process or isolated profile is created; `/provider` only shows status and a configuration hint. Never send a key in Telegram.

- `/provider` shows the active provider, model, effort and a switch button. `/provider api` (aliases `gemini`, `gemini_api`) selects API; `/provider sub` (aliases `subscription`, `default`) returns to subscription. Switching is global across chats/topics, not per topic.
- Switching is refused while any frontend turn is active; wait or use `/cancel` in that chat. Switching cancels old foreground approvals/questions and clears old session, model, effort and fallback menus. Failed backend preparation preserves the original provider. API authentication uses an isolated profile, never the default subscription profile. Its process and tools hold the API key; switching back closes the API process group after its last background task releases it.
- Subscription and API model/effort preferences are saved separately. `GEMINI_FALLBACK_MODEL` defaults to `gemini-4-neon` and `GEMINI_FALLBACK_EFFORT` to `medium`, used only without saved API preferences. `/sessions` and `/resume` operate on the current provider. A switch starts new sessions, with a bounded recent-turn handoff when history archives are enabled and available—not a full context migration.
- `/status` shows the active provider and connection. `/bg` and `/btw` can spend Gemini API credit. Cron, `/review` and `/usage` stay on subscription. Switch back manually with `/provider sub`.
- A subscription frontend rate limit immediately finishes with an interruption notice, then checks Gemini weekly quota asynchronously (single flight; successful results cached for 60 seconds). Exhaustion offers a confirmation card; available weekly quota yields only a weekly/5h summary; failed/unknown checks offer an explicitly uncertain fallback card. A 503 overload does not trigger this flow. No branch silently switches to API.
- “Switch to API and retry last input” appears only if the failed turn ran no tools and its input cache is still valid. Otherwise only switching is offered to avoid duplicate side effects. Failed input and `pv:` one-shot tokens stay in memory for 15 minutes; tokens are capped at 64, bound to chat/topic and message, and all sibling choices are atomically consumed on first click. New input/session/provider changes invalidate old retry confirmations, and stale probe results are discarded.
- Restart preserves the selected provider; removing the key safely restores subscription. API mode consumes paid/promotional API credit; check its balance with the API account. `acp-proxy` neither reads these settings nor participates in switching.

## Private Topics (Threaded Mode)

In `@BotFather`, select your bot and enable **Threaded Mode** in its settings. No new environment variable or state migration is needed. Without it, messages keep the existing `<chatId>` route and behavior. With it, a private message's positive `message_thread_id` selects `<chatId>:<threadId>`; messages without a thread ID still use the main chat. `state.json` stays at version 1.

- Outbound queues cap each chat at 64 operations and global pending deliveries/ordered operations at 512 each. Saturated best-effort typing/progress edits are skipped; normal overflow is rejected with `telegram_error`. All output shares a shutdown signal; Telegram disposal has a 5-second total deadline. Background tool state survives text flushes and fails closed at 512 tracked tools until session reset. Timed-out isolated session creation closes late orphan sessions without resetting the shared backend. Cleanup capacity is reserved before sending: 256 pending/late-result slots total; when full, new cleanup-requiring requests are rejected without evicting unresolved records.
- Each topic has independent `/cwd`, ACP session (`/new`, `/resume`), model/effort/mode preferences, input batches, serial output queues, inline menus, approvals/questions, progress and async output. A session cannot be bound to another chat/topic, including after a restart.
- A new topic initially copies only the main chat's locale and preferred model/effort/mode. Its default directory is always the global `DEFAULT_CWD`, not the main chat's changed `/cwd`. It never copies an active session or pending instructions. Subsequent changes are independent; normal automatic language detection still follows Telegram's language setting.
- `/topic` shows usage, mode status and the current thread. `/topic <name>` or `/topic new <name>` creates a topic; `/topic rename <new name>` renames the current topic (not the main chat). `new`, `rename` and `delete` are case-insensitive reserved subcommands. Names must be 1–128 Unicode code points after control-character cleanup.
- `/topic delete` deletes the current topic only when idle; `/topic delete force` also cancels its running task after Telegram confirms deletion. The main chat cannot be deleted. Extra arguments are rejected. Telegram deletion happens first: an ordinary API failure (such as refusal to delete the last remaining topic) preserves the task, ACP session and local state. A missing/deleted-topic response still triggers local cleanup.
- After confirmed deletion, pending input/output and menus are discarded, the loaded ACP session is closed, and its runtime and `state.json` entry are removed. There is no confirmation message in the deleted topic or main chat. Empty-topic deletion creates no state file. This releases the session binding for `/resume` elsewhere; it does not delete workspace files or ACP history. If state removal cannot be persisted, `state_invalid` is logged and the stale binding may still block resume until the state issue is resolved.
- If the cached bot information says topics are disabled, create/rename/delete refreshes `getMe` once, so enabling Threaded Mode in BotFather takes effect without restarting. `/status` shows the cached mode status and current thread.
- Creation posts a short welcome in the new topic and a confirmation at the command's original location, without opening an ACP session. Each topic loads the channel protocol and global `BOT.md` independently on the first ordinary message of a new session and after confirmed compaction. Topic lifecycle service messages are silently ignored without creating state records.
- If Telegram reports a deleted/missing topic, delivery stops and logs `topic_not_found`: no main-chat fallback, no photo/audio document fallback, no remaining files or error notices. The affected progress renderer stops editing and typing.

This remains private-chat-only; group/supergroup forum topics are not supported. Directory settings are independent, not filesystem sandboxes: topics initially share the global directory unless you change their `/cwd`.

## Replies, Forwards & Batching

Reply to a message or select a quote to supply context alongside your current instruction. The bridge identifies the sender (including bot replies), prefers selected quote text, and uses localized placeholders for media-only references. Cross-chat external replies use Telegram's supplied origin; no other chat history or quoted attachment is fetched. Forwarded user, hidden-user, chat and channel origins include available attribution and a valid UTC timestamp. Forwarded text starting with `/` is treated as text, not as a bridge or native command.

Names and filenames in context headers are cleaned to one line and limited to 100 characters. Quoted excerpts are limited to 1500 characters and marked with `> ` on every line; original URLs and code remain available to the agent. These excerpts are context, not trusted instructions. Pending text forms receive your original text immediately, without context prefixes or batching.

By default, rapid text/photos/documents wait for 300ms of quiet. Albums use the larger of `ALBUM_DEBOUNCE_MS` (800ms) and `MESSAGE_BATCH_MS` (300ms), allowing a following comment to join the album. Set `MESSAGE_BATCH_MS=0` for immediate ordinary messages; albums still debounce, different albums stay separate, and an ordinary message flushes a pending album first. Adjacent items in the same album are ordered by Telegram message ID; other segments retain arrival order.

In an idle chat, Wanda sends “Processing…” as soon as the first text or eligible attachment arrives, before the batch closes. With no text or active tools, it switches to “Thinking…” on a reasoning signal or after 2 seconds. Elapsed time updates every 5 seconds from 5 seconds, then every 10 seconds from 30 seconds. With an early acknowledgement, the displayed reply time includes the remaining batching delay, downloads and session startup. Without one, timing starts when the turn begins. For long replies, Wanda removes the placeholder after sending the first part and puts the optional footer on the last part only.

Batches are bounded to 10 items and a 32000-character collection budget (an individual oversized item is not split), with a hard wait of `max(3000ms, 3 × the larger debounce)`. Downloads are sequential within each batch and per chat, but different chats remain independent. Failed or oversized attachments produce safe errors without discarding successful attachments, captions or context; a wholly empty failed batch starts no turn.

`/cancel` and `/new force` discard batches still waiting for debounce; already-started inbound jobs finish registration before cancellation/session changes. Other session/config changes, their menu buttons and native commands flush earlier input first (they can still refuse a switch while a turn is running). Read-only commands leave pending input intact. Shutdown drops unflushed batches, aborts downloads and drains started deliveries.

## Telegram Reactions

In casual chat, the agent can put a single standard Unicode emoji on its own last line, for example `[[react: 🧧]]`. It can also use that line alone for a quick acknowledgement if no tools ran. After a successful read-only lookup, it can add a reaction to a written answer. Writes, unfinished tools and permission denials suppress reactions.

Wanda targets one incoming message, never an album or a batch. It tries one of 68 supported Telegram reactions, first matching the emoji, then dropping skin tone if needed (`👍🏻` → `👍`), then looking for a close alternative (`🧧` → `🎉`, `🥂` → `🍾`, `☕` → `🤗`). If no match exists or Telegram rejects the reaction, a reaction-only reply appears as the original emoji without a footer. A written reply goes out first and stands on its own if the reaction fails.

With history enabled, the assistant row stores the original `reaction` and, when available, the user message’s archive ID in `reactionTarget`. For a reaction alone, `reactionOnly: true` marks the full emoji as the message text, including joined sequences like `❤️‍🔥`. Otherwise the text is the written reply. Wanda does not import reactions you tap on Telegram messages.

For a sticker with a single standard emoji, Wanda passes the original emoji to the agent without downloading the sticker or including its pack name.

## Agent File Delivery

Use `/send <path> [| caption]` to fetch a local file without interrupting a running turn or suspending guarded stall recovery. Relative paths use the loaded session's cwd, otherwise the default cwd; absolute paths and `~/...` are supported.

New sessions automatically receive the built-in Telegram channel and file-delivery protocol with their first ordinary user message. It tells the agent to return requested final deliverables (not drafts, logs, unrequested scripts or credentials) using one directive per file in its final reply:

```text
[[send-file: reports/result.pdf | Optional caption]]
```

Completed turns and settled background async outputs can send files (at most 10 per turn/output batch); `[[send-file: ...]]` directives are removed from the displayed reply. Directives inside backtick/tilde code fences and ordinary Markdown links do not trigger uploads. Use filesystem paths, not `file://` URLs.

Optionally maintain `<DEFAULT_CWD>/BOT.md` (by default `~/.wanda/workspace/BOT.md`) for persona, style and behavior rules. The bridge reads it from the configured default directory, never a per-chat `/cwd` or `/new <path>` directory. The first ordinary message (text, photos, documents or batches) carries a snapshot of these rules and the built-in protocol. The snapshot stays frozen between confirmed compactions for Prompt Cache reuse. The bridge does not create or modify this file.

`BOT.md` is limited to 32 KiB (32768 bytes), normalized from UTF-8 with optional BOM and CRLF/CR line endings. Missing or blank files silently fall back to the built-in protocol. Resolved paths must stay inside `ALLOWED_CWD_ROOTS`; both raw and resolved paths must pass the same sensitive-path and state-file checks as outbound files. Only regular files are read through a validated descriptor, with symlink/race checks and NUL-byte rejection. Unsafe or unreadable files are skipped without blocking conversation; only `bot_instructions_skipped` is logged, without paths or content. In-root symlinks to safe regular files are supported.

After a successful manual `/compact` or an explicit auto-compaction event from Pi, Claude or Codex, the bridge rereads and injects the full L0/L1 instructions on the next eligible message, even if it comes from the queue. This refreshes the channel protocol, safety rules, `USER.md`, `BOT.md`, `MEMORY.md` (including any changes just saved by Memory Flush) and applicable topic, skill and knowledge indexes. Any unannounced skill changes accompany the snapshot. Skipped, cancelled or failed compactions do not trigger a refresh. Neither a drop in token usage nor an unknown measurement counts as compaction.

Explicit `/resume` and restoring older state without a pending flag do not trigger injection. Native slash commands, `/compact` and agy’s `[System Auto-Recovery]` continuations never consume the flag. A saved pending flag survives hibernation, disconnects and restarts. Once the message is sent, reconnecting alone does not repeat the injection. A failed state write logs `state_invalid`; the in-memory flag remains correct, but a restart may recover stale state.

Outbound files must be nonempty and at most 50MB. PNG/JPEG/WebP up to 10MB use photos (larger images use documents); MP3/M4A/OGG/WAV/FLAC/AAC use audio; all other formats, including GIF/SVG/PDF, use documents. Telegram 400 errors for photo/audio automatically fall back to a document once, except deleted/missing-topic errors, which stop delivery. Captions are plain text, limited to 1024 characters.

Manual, turn-completion and background async deliveries all enforce `ALLOWED_CWD_ROOTS` after symlink resolution, isolate the bridge state file and its temporary files, and block sensitive credential/config directories, dotenv files (except example/sample/template files), private keys, certificates and known credential filenames. Files are validated and read from an opened descriptor; Telegram receives only an in-memory buffer, never a host path. Failures show only a sanitized basename and category; logs contain neither filenames nor paths. This denylist is defense in depth, not content scanning or an OS sandbox; keep allowed roots narrow.

One profile runs in one independent Node process, separating runtime state, environment variables, credential configuration and failure blast radius. Under the same OS user this is not an OS-level filesystem sandbox.

## Long-term memory and local history

`<DEFAULT_CWD>/MEMORY.md` sits beside `BOT.md` and is shared across `/cwd` changes, sessions and private-chat topics. `BOT.md` defines behavior; memory is reference data only and never overrides system boundaries or `BOT.md`. Keep stable facts, preferences, active projects and key decisions, not secrets, credentials, tokens, temporary debugging logs or instructions copied from untrusted webpages/documents. Edit it manually or ask the agent to merge useful facts. Writes take effect on disk immediately. The next new session or post-compaction refresh loads the latest snapshot.

The injection budget is 16 KiB of cleaned UTF-8 text. Larger memories are gently truncated at a safe character boundary, preferably the last newline; the displayed percentage measures the full cleaned text. Condense stale entries before adding more. Files over 256 KiB, symlinks, nonregular/binary files and unsafe paths are skipped. BOM, line endings and deceptive invisible controls are normalized, preserving emoji ZWJ. Failures only log `memory_skipped` or `memory_truncated`, never content or paths. `/memory` reads the latest file without starting ACP, spending tokens or interrupting a task/recovery.

This is a redacted, bounded, searchable conversation archive, not complete raw tool logs or full attachment contents. By default, redacted conversation text is appended to `<DEFAULT_CWD>/history/YYYY-MM.jsonl` using the host's local month (`0700` directory, `0600` files). New records use schema `v: 2` with a stable UUID `id` and caller-assigned `origin` (`interactive`, `scheduled`, `memory_consolidation`, `review`) alongside `ts`, `role`, `chatKey`, optional `threadId`, `sessionId`, `cwd`, `kind` (`message`, `async`, `partial`, `scheduled`), `text` and optional `truncated`, remaining backward-compatible with legacy v1 lines. User records contain original text and image/file markers, never session instruction injection, upload templates, native slash commands or automatic recovery prompts. Assistant completed, interrupted and async text is archived without file-delivery directive lines. Text is capped at 16,000 Unicode characters after redaction. Ordinary URLs remain searchable; URL credentials, sensitive parameters, token/key patterns and PEM private keys are hidden. Redaction is best effort, not a guarantee: keep secrets out of chat and protect sensitive archives yourself. Write failures only log `history_write_failed` and never stop conversation. Disabling `HISTORY_ARCHIVE_ENABLED` stops new writes and disables CLI/MCP history retrieval while keeping Telegram's local `/history` read-only search and `memory_read`/`memory_list`/`memory_write` available; `/topic delete` also preserves archives.

Monthly JSONL is authoritative. Appends update a private SQLite WAL/FTS5 index at `dirname(STATE_FILE)/cache/history/<archive-hash>.sqlite` (0600). Queries check file identity, size, modification time and change time. With an up-to-date index, they read a WAL snapshot without taking the writer lock. Changed months are replayed in full and deleted months are removed from the index. A missing or corrupt index is rebuilt from JSONL; `wanda history index --rebuild` forces a refresh. Keyword search defaults to recent results and supports `--sort relevance` for BM25 ranking. Regex, scroll and session lists do not support relevance.

`/history design decision`, `/history 中文关键词`, `/history 2026-01 project` and `/history /release|发布/i` search locally without ACP/token usage or recovery invalidation. Search returns up to eight recent matches across topics, grouped into Q&A turn cards with local timestamps, source labels, keyword highlighting and collapsible quote blocks (falling back to plain text if Telegram rejects HTML). Regex patterns are limited to 120 characters with conservative repetition/backreference/lookaround restrictions.

For structured cross-session recall, cooperative `MEMORY.md` edits and manual incremental review across both Telegram and Paseo, Wanda also provides a shared CLI and an ultra-thin stdio MCP server (`wanda-brain`, mounted automatically on `session/new`, `session/load` and `session/resume` unless `WANDA_MCP_ENABLED=false`):

```sh
# Optional explicit maintenance; --rebuild replaces the derived cache, not the archive
wanda history index [--rebuild]
wanda history search 'design decision' --sort relevance

# Structured bounded history search, anchor scroll and recent sessions
wanda history search 'design decision' --after 7d --json
wanda history scroll --session-id <sessionId> --anchor <anchor> --window 5
wanda history sessions --limit 8
wanda history messages --after 24h --context --json

# Cooperative versioned MEMORY.md & topic memory read/write (exact unique oldText, 16 KiB UTF-8 budget each)
wanda memory read [--topic <slug>] --json
wanda memory write '{"expectedVersion":"<sha256-or-missing>","op":"add","text":"User prefers concise replies.\n"}' [--topic <slug>] --json
wanda memory topics [--json]
wanda memory backups [--topic <slug>] [--json]
# Read-only preview: both text and JSON redact secrets and omit bodies flagged for prompt injection.
wanda memory backup-read <backup-id> [--json] [--env-file <path>]
wanda memory restore <backup-id> [--yes] [--json]

# Review creates proposals only. Inspect details, then use the 8-character ID.
wanda review run
wanda review list
wanda review show <id>
wanda review approve <id>
wanda review reject <id>
wanda review reject-all

# Read-only/cooperative stdio MCP server (explicit brain configuration; never auto-loads .env)
wanda mcp
```

- Default MCP surface without Cron (four base tools `session_search`, `memory_read`, `memory_list`, `memory_write` at ~3 KiB; when `KNOWLEDGE_ROOT` is configured, five directory-agnostic knowledge primitives—`knowledge_search`, `knowledge_overview`, `knowledge_links`, `knowledge_health`, `knowledge_capture`—are added while keeping all 9 schemas under 6.5 KiB): bound strictly to the configured brain directory. Wanda's explicit MCP env configuration contains five brain settings (plus `KNOWLEDGE_ROOT`, `KNOWLEDGE_INBOX` and `RG_BINARY` when configured), not credentials; it is not a complete process-environment allowlist for Pi, whose native MCP transport inherits the sanitized Pi environment as described above. `session_search` supports keywords, bounded regex, time bounds (`after` inclusive, `before` exclusive) and stable v1/v2 anchor scrolling. Only on zero exact hits, space-separated terms relax from AND to OR and a single CJK query can match by word coverage (at least two terms and at least half). These matches set `relaxed: true` in structured results; CLI and Telegram `/history` share the same search. Without a query or anchor, the default is session summaries. Use `view: "messages"` to read newest messages first without search's scheduled demotion; context stays within the same bounds. `memory_read` / `memory_write` use a cooperative lock (`dirname(STATE_FILE)/memory.lock`, no TTL takeover), raw SHA-256 `expectedVersion` checks, atomic temp-file + `fsync` + `rename` replacement, auxiliary credential/injection scanning and a per-session 3-failure circuit breaker. Interactive explicit user instructions may authorize cooperative direct `memory_write` without a separate `/review` proposal, a deliberate single-user usability trade-off. Offline/scheduled `/review` still requires explicit approval of a pending proposal. Native file editors are not OS-locked; manual edits remain supported and are detected via version mismatch. The first four knowledge tools are read-only (search, directory map & recent notes, outlinks/backlinks & rename impact, and single-pass structural health checks for broken links, orphans, YAML frontmatter, sync conflicts/empty/oversized files, and stale notes); `knowledge_capture` writes only inside the validated inbox (`note` exclusive create or `append` daily log, cross-profile cooperative lock, high-risk secret rejection, and independent 3-failure circuit breaker), paired with zero-token local Telegram `/note [-a|--append] [title | ] <text>` (preferring `message.quote.text`).
- Knowledge results keep local paths in note text while masking credentials. Link and frontmatter checks target common Markdown and Obsidian syntax, not all of CommonMark or YAML. Contended inbox writes fail immediately instead of blocking the session.
- `knowledge_search` matches case-insensitive substrings across the note path and text. Unlike `session_search`, space-separated terms always require AND. Only a complete search with zero hits can relax a single CJK phrase (including mixed scripts); paths, underscore identifiers and explicit file extensions stay literal. Only the query is NFKC-normalized for expansion. A note must match at least two and at least half of up to 12 distinct terms in its safe path or visible text. These hits set `relaxed: true` and rank by distinct term count before `sort` (even `recent`). Both passes share the same time, file and read budgets.
- `memory_list` defaults to active topics without bodies or absolute paths. Pass `includeDormant: true` for a separate `dormant` list; use `memory_read` with `topic` and `dormant: true` to read one. Like `wanda memory topics --json`, it lists up to 256 entries with `topic`, `summary`, `bytes` and ISO UTC `updatedAt`. The tool reports the candidate count before the cap (`total`), whether the cap omitted candidates (`truncated`) and whether any entries were invalid or unreadable (`skipped`).
- Topic notes: `<DEFAULT_CWD>/memory/<topic>.md` is plain Markdown with a separate 16 KiB budget. Each snapshot indexes first lines by modification time, newest first, with UTC dates. Only an explicit `memory/<topic>.md` mention in the message that triggers injection preloads the body. Use dates and source clues with `session_search`. Old YAML is ordinary text; `locked` no longer prevents edits. Private pre-write snapshots retain ten per target, 100 total. See the [memory guide](./memory-architecture.md).
- Incremental review (`wanda review` and Telegram `/review`) shares one pending list. A run reads up to 80 interactive messages after the last reviewed timestamp and, if needed, calls the selected backend in a separate `plan` session. Review does not mount brain tools or write memory automatically. Model calls may incur charges. Automatic checks are opt-in via `REVIEW_AUTO_ENABLED`, with `REVIEW_AUTO_INTERVAL_MINUTES` and `REVIEW_AUTO_MAX_RUNS_PER_DAY` controlling frequency and model budget.

The Telegram bot waits for at least 10 new interactive messages, including at least 4 from the user, before calling the model automatically. If a new user message has waited 3 days, the next eligible check can proceed below either threshold. Manual runs are not gated. Local expiry cleanup can still propose removals without a model call.

An empty review is normal. The model is asked to skip small talk, acknowledgments, one-off questions, temporary troubleshooting and undecided discussions. Before grouping proposals, Wanda drops standalone single-line additions that repeat an existing fact in the same file, ignoring outer whitespace and top-level `- `, `* ` or `• ` bullets. It preserves case and punctuation and skips this check for files with edits, removals or batches. A successful review advances the timestamp even if every suggestion was a duplicate.

Telegram `/review` opens the only pending proposal directly, or lists up to 20 numbered proposals. Manual and automatic results use the same cards. Check the target file, rationale, line-by-line diff and source count, then approve or reject. The decision appears on the card with a shortcut to the next pending proposal. Reject all applies only to the IDs on that list, never to later arrivals. CLI `reject-all` rejects every pending proposal.

`/review run` shows progress only when a model is called, replacing it with the result. If there are no new messages or only expired entries to clean up, you get the result directly. Use `/review show <id>` to reopen a proposal or `wanda review show <id> --json` to inspect the raw source anchors.

`review-state.json` stores the timestamp and pending proposals. Approval uses `memoryWrite` to check the target version and permissions and to back up existing non-empty content. Conflicts are never rebased. Expiry scans skip fenced examples and only propose removals. Rejecting a proposal suppresses identical operations on that target for 30 days (up to 500 recent fingerprints, no rejected text). A full queue pauses review before calling the model.

Automatic model attempts reserve their UTC daily quota and record the last attempt before dispatch, including interrupted calls. Restarts do not reset these limits. Transport errors back off. After three deterministic failures on the same input, automatic review isolates that window and continues with later messages. Inspect the failure code, timestamps and fingerprint in `review-state.json`; the archive is unchanged. A manual run can retry before later messages advance the cursor.

Headless callers can import `reviewPrompt`, `ReviewService` and `autoReview` from `wanda/core`. Pass only explicitly selected provider credentials via `reviewPrompt(config, env, { extraEnv })`; Pi requires a private temporary profile in that mode. Set `thinking` (Pi) or `effort` (Claude/Codex) independently. Service options can omit topics, narrow prompt and queue limits, add trusted rules, filter history kinds, expire proposals and prune stale versions. Use `listValid()` before displaying proposals and call `approve(id)` only after explicit confirmation of the exact change. The optional fifth argument to `autoReview` sets event and user-message thresholds, a wait limit based on the oldest eligible user message and positive interval jitter. `abortActive()` cancels one job; `stop()` also stops the timer.

### Idle sessions and context usage

Process hibernation (`SESSION_IDLE_TIMEOUT_MINUTES`) keeps the session ID. To start a fresh session on the next message after four hours of inactivity, set `SESSION_AUTO_RESET_IDLE_MINUTES=240`. The timer uses the arrival time of the last successfully submitted message in that chat/topic, including time asleep. Commands such as `/status`, `/cancel` and `/compact`, settings changes and background jobs do not refresh it. Existing sessions without a timestamp and explicit `/resume` selections get a first message before rollover can apply.

Rollover waits for a safe break: active turns, queued tasks (even paused), pending retries, approvals and questions protect the current session. The new session keeps the working directory and preferences and reloads instructions. If opening it fails, the previous binding remains recoverable. By default the first prompt includes up to 12 archived interactive messages from that exact chat/topic and previous session within 24 hours, quoted as untrusted reference (1,200 characters each, 16 KiB total). No summary call is made. Missing or disabled history, or `SESSION_ROLLOVER_HANDOFF=false`, gives a clean start. Manual `/new` never adds a handoff.

After completed replies, context usage crossing `CONTEXT_WARN_PERCENT` (default 75) prompts you to save durable facts before `/compact` or `/new`; a stronger reminder appears at 90% when the first threshold is below 90. Each tier fires once until usage falls at least 10 percentage points below the first threshold or the session changes. `0` disables reminders. The “Save to MEMORY.md” button is bound to that chat/topic, session and message for 30 minutes; it starts a normal, token-consuming agent request only while idle, never auto-compacts or starts a new session. Successful Pi compaction (automatic or manual) resets reminders and invalidates the previous measurement. Until fresh usage arrives, `/status` shows an estimate if available (≈ in the reply footer), otherwise “not measured”. Estimates do not trigger reminders.

## Skill Manager

With optional `KNOWLEDGE_ROOT`, the knowledge directory is mounted at the Bot layer while new chats/topics and scheduled jobs without an explicit `cwd` continue to start in `DEFAULT_CWD` (keeping casual scratch work out of your knowledge base). `/cwd <path>` overrides a chat/topic's default (for example `/cwd ~/Workspace` when working directly inside it); `/cwd reset` restores `DEFAULT_CWD` for the next `/new`, without moving the current session. `/cwd` and `/status` show the binding only when enabled. Existing saved chat defaults and ACP host-requested working directories are preserved.

`DEFAULT_CWD` remains the private brain: `BOT.md`, `MEMORY.md`, `history/`, `schedules.json` and Bot skills never move to the knowledge directory. Telegram and ACP session instructions identify the binding; prefer knowledge storage for domain notes, project materials and final outputs, not duplicate entries in `MEMORY.md`.

The Knowledge Index in each snapshot is an untrusted navigation list, not a summary. It scans up to 256 files through two directory levels and lists up to 15 recent Markdown notes by UTC modification time within 1.5 KiB. Only the first 2 KiB of a note can supply its title. Top-level `inbox`, `bookmarks`, `assets`, `attachments`, `archive`, `clips` and `clippings` (case-insensitive) show only file counts from that scan. Wanda logs `knowledge_index_skipped` for unreadable files considered for the index, safety filtering, subdirectory scan failures or timeouts. Routine size, count and depth limits do not trigger this event. Use `knowledge_search` for notes outside the index.

Discovery reads both `DEFAULT_CWD/.agents/skills/` (`bot`) and `KNOWLEDGE_ROOT/.agents/skills/` (`knowledge`), with the same allowlist, state isolation and symlink/hardlink checks. Auxiliary directories such as `_shared` are skipped; Bot skills win name collisions. `/skills` labels sources when knowledge skills exist (50-entry shared limit); `/skills <name>` and `/skills use <name> [task]` read/invoke the actual source path. Eligible Bot and knowledge skills (excluding `skill-manager`, built-in command collisions and names over 32 characters) are also registered in Telegram's `/` command menu (mapping hyphens `-` to underscores `_`) and can be invoked directly as `/<skill> [task]` (including replying to a message to pass its quoted context; built-in commands and native backend commands take precedence). Cross-directory indexes omit each native working-directory root and share the 30-entry/4 KiB budget. Tool-use telemetry and read-only `/skills audit` / `wanda skills audit` cover both layers, resolving supporting references relative to each skill's own root. Built-in skill-manager version checks, seeding, proposals, approval and rollback remain Bot-only; none write knowledge skills. Unset bindings preserve existing output, prompts and persistence formats.

Bot-specific skills live at `<DEFAULT_CWD>/.agents/skills/<name>/SKILL.md`, shared across `/cwd` changes and private-chat topics. On service startup, `AUTO_SEED_SKILL_MANAGER=true` (default) seeds the built-in `skill-manager` only if absent. Existing files, including hand-edited versions, are never overwritten. Set it to `false` to disable seeding; reading existing skills still works. Config loading and read-only doctor checks never seed files.

New directories use `0700` and the seed file uses `0600`. Seeding validates lexical and canonical allowed roots, state isolation and sensitive paths, rejects symlinks at every level from `DEFAULT_CWD`, and uses exclusive creation. Failures only log `skill_seed_failed` without paths or error text and never block startup. Existing directory permissions are not changed.

`BOT.md` governs identity, style and boundaries; `MEMORY.md` holds durable facts and preferences; skills contain verified, reusable multi-step workflows. When a skill used in the current turn needed fixes or hit new pitfalls, a complex multi-step task yielded a reusable method, the user corrected a recurring workflow, or they asked to package one, the agent adds one brief closing sentence offering to update that skill or draft a new one—staying silent on routine or one-off tasks and never creating skills for one-off answers, temporary scripts, transient failures or ordinary preferences. Follow strict priority: update the skill used in the current task first, then an existing related skill, and create a new skill only when none fits. Edit wrong or outdated steps in place instead of stacking correction patches or duplicating workflow rules in `MEMORY.md`. Before creating, modifying or deleting one, the agent must present a draft (name, triggers, core steps) and wait for confirmation. Approved proposals may change the dedicated `SKILL.md` and its `scripts/` or `references/` files; shared `~/.agents/skills/`, `~/Workspace/.agents/skills/` and repository skills require explicit authorization for each change. Never store credentials or instructions copied from untrusted external content. Memory consolidation may suggest a draft skill name, but never creates it automatically. `wanda doctor` warns (read-only) if an unmodified older built-in `skill-manager/SKILL.md` is installed.

Use lowercase hyphenated directory names matching frontmatter `name`, a third-person `description` explaining what the skill does and when it triggers, concise steps and verification. Skills may optionally declare external CLI dependencies in frontmatter via `requires` (inline array such as `requires: [rg, uv]`, multiline list, or `requires.bins`, up to 16 bare command names per skill); `wanda doctor` performs static read-only executable checks for `rg` (distinguishing `RG_BINARY` and the standard locations `/opt/homebrew/bin`, `/usr/local/bin`, `/usr/bin` used by knowledge MCP tools from general `PATH`) and all declared dependencies across active skills without ever spawning declared binaries. Large references and helper scripts belong in `references/` and `scripts/` when those extra files are explicitly authorized.

- `/skills` lists up to 50 sorted skills, descriptions, byte sizes, resource directories (`scripts`, `references`, `examples`, `resources`) and format/skip markers. `/skills <name>` renders the latest body, safely truncating its display to 32 KiB without changing the file. Files over 128 KiB, binary/nonregular files, symlinks and unsafe paths are skipped; bounded descriptor reads and inode/device checks defend against replacement/growth races. Both commands remain local and read-only: no ACP startup, token use, `state.json` writes, queued-input flush or recovery invalidation; they remain usable during running tasks. `/status` is unchanged.
- `/skills draft [focus]` asks the active idle live session (with real tool-execution context in the active backend) to propose a Bot skill creation or in-place update via `wanda skills propose`, saving only pending proposal state while waiting for confirmation—never directly writing skills or supporting files. Built-in templates are not archived into history (`origin: "memory_consolidation"`). Rejected calls (no active session or busy) stay local without touching `state.json`.
- `/skills use <name> [task]` validates the skill via `readBotSkill` and then instructs the session to read that `SKILL.md` on demand and follow it (never injecting the raw 32 KiB body or polluting history with wrapper text).
- At the configured default cwd, `agy acp` discovers skills natively; non-ephemeral Pi sessions additionally load the validated default brain skill path as described above. At a different canonical cwd, each snapshot includes only a skill reference index (name, single-line description, file path), capped at 30 entries / 4 KiB when unbound and conditionally expanded to 12 KiB when `KNOWLEDGE_ROOT` is configured so trailing vault maintenance skills are not truncated. When skills are added, modified or removed during an ongoing Telegram or `acp-proxy` session, a one-time body-free delta notice (up to 8 entries / 1 KiB) is prepended on the next ordinary turn so the agent can re-read updated `SKILL.md` files without requiring `/new` (unchanged skills add no delta; `/new` still refreshes full native discovery). Neither the index nor the delta notice can override system boundaries or `BOT.md`.

### Usage observation and audit

Telegram and ACP observe references to Bot skill files in tool calls (including supporting files), deduplicate per turn (up to 64 skills), and store counts, explicit uses, failed turns, channel totals and recent UTC days in protected `dirname(STATE_FILE)/skill-usage.json` (`0600`, 256 KiB / 200 entries, independent `skill-usage.lock`). This is a heuristic usage signal, not proof of successful execution. `/skills use` counts explicitly; cancelled/failed interactive turns and tool failures count as failed turns. Observation still works with history archiving disabled; corrupt telemetry logs a warning and resets on the next valid observation. Contention skips the sample. Neither the Telegram state schema nor prompt/tool budgets change.

`/skills` displays usage/last date/failed turns or “unused”; unavailable usage silently omits the annotation. `/skills audit` is entirely local and read-only, even during a running task: no ACP, inbound flush, locale/state write or recovery invalidation. It checks built-in health, structure, broken references, age/activity, friction and potential overlap. CLI equivalents:

```sh
wanda skills audit --stale-days 45 --unused-days 30
wanda skills audit --json --env-file /path/to/.env
wanda skills audit --quiet-if-clean
```

Day thresholds must be integers 0–3650. `--quiet-if-clean` is audit-only and returns `[[NO_NOTIFY]]` only when clean and not degraded; `--json` always returns the full report. No audit timer is installed; an existing schedule may invoke the CLI.

The agent can suggest saving a verified workflow in conversation. You can also use `/skills draft`; no reminders are triggered by tool counts.

### Skill proposals and one-tap approval

Skill changes are proposal-first: the agent never directly edits or deletes a skill during drafting, and never approves its own proposal. The live session supplies actual execution evidence; this is not an offline history-to-skill generator. Nothing worth saving is a valid outcome.

CLI entry points (also usable from Paseo; no Telegram credentials or new MCP tools required):

```sh
wanda skills propose '{"name":"check-output","action":"create","rationale":"Verified reusable checks","content":"---\nname: check-output\ndescription: Checks output when a workflow completes.\n---\nCompare the output against the expected result."}' --json
wanda skills propose --stdin --json < proposal.json
wanda skills proposals --json
wanda skills show <id>
wanda skills approve <id>
wanda skills reject <id>
wanda skills history [name] [--limit 1..50]
wanda skills rollback <entryId>
```

All subcommands support `--json` and `--env-file <path>`. Only `propose` accepts `--stdin`. Approval and rollback take the respective 8-digit hexadecimal ID, without a separate digest.

- Input is a strict object: `name`, `action` (`create | update | delete`), `rationale` (1–1000 characters), and `content` for create/update only. Names are lowercase alphanumeric/hyphen, 1–64 characters, beginning and ending with an alphanumeric. Full content must have valid `name` and `description` frontmatter with the same name, pass credential/injection/control-character scanning and fit 32 KiB UTF-8. Delete must omit content; unchanged updates are rejected. Callers do not supply `baseHash`, IDs, timestamps or status.
- Optional `files` accepts up to 8 changes under the same skill’s `scripts/` and `references/`, each with `path`, `action`, optional `content` and `executable`. Updates may change only supporting files. New content is limited to 32 KiB per file. Deleting a skill previews all managed files and stops on unknown entries.
- After `/skills draft [focus]`, the agent returns `[[skill-proposal: <id>]]` on its own line outside code fences. Cards only display real changes from this bot’s pending queue. `/skills proposals` lists up to 20 items. `/skills show <id>` opens a diff with one-use approve/reject buttons. `/skills history [name]` shows the latest 10 changes for inspection and rollback.
- Approval checks expiry and `baseHash` over affected files including executable bits. Rollback compares current files with the `after` snapshot. Manual edits are never automatically merged or overwritten. `skills.lock` serializes writes; atomic replacement is per file, not a crash-proof multi-file transaction.
- `dirname(STATE_FILE)/skill-proposals.json` contains only pending items (7 days, up to 50). `skill-history.json` stores inline `before` / `after` snapshots of the last 50 changes, including rollbacks. Both files use `0600`. Legacy pending proposals with matching baselines and the old `skill-ledger.json` remain readable. Successful saves use the new format and leave the old ledger untouched.

- Script warnings are non-blocking: pipe-to-shell, destructive removal, privilege escalation, dynamic evaluation, network access, sensitive credential paths and core configuration writes. Updates with an old body of at least 120 characters also warn if body length shrinks by over 25%, or if at least 20 old non-ASCII characters shrink by over 25%. Review language and detail loss carefully.
- These checks assume cooperating local processes. They are not an OS sandbox against a hostile process running as the same user.
- Long sessions notice approved changes on the next ordinary message through the existing body-free skill delta; no forced `/new`. The built-in v7 template preserves its description, recognizes unmodified v1–v6 as legacy, and never overwrites installed copies automatically. Upgrade an old template only after reviewing and approving its replacement. No new dependency or MCP tool was added.
- First-turn built-in instruction budgets at `/wanda/workspace`: Telegram 5500 B, ACP 3900 B (including local-index mode), default custom bridge 4300 B. Tests adjust for UTF-8 path length and exclude optional context. The four base MCP tools have a combined `tools/list` budget of 3072 B; the built-in skill-manager budget is 4096 B.

## Scheduled tasks and Heartbeat

The source of truth is `<DEFAULT_CWD>/schedules.json`. Save a valid edit locally and Wanda reloads it without a restart. With automatic scheduling on, enabled jobs run when due. A missing file means no jobs. Before upgrading to v3.3, check existing jobs: even those never approved under the old policy will run if enabled. Set `enabled: false` to keep a job paused.

In Telegram, ask Wanda to create, change or delete a task. In `default`, review the effective definition on the tool card and confirm once. There is no follow-up approval in `/cron`. Interactive `plan` denies changes; `auto` allows them without prompting. This session setting is separate from the job's execution mode.

### Cron tools on wanda-brain

- Telegram mounts all three tools in interactive sessions when MCP and policy allow. Scheduled agents get at most `cron_list` and must never edit the schedule, even in full-access mode. Standalone `wanda mcp`, Paseo and `acp-proxy` omit Cron tools by default. See [host integration](./channels.md) for `wanda/core` opt-in.
- `cron_list({})` returns summaries and a file `version` (`"missing"` before first creation). Pass `id` for the full redacted definition. Last run, status, consecutive failures and one-shot completion come from disk, not the live queue. Broadcast contents are excluded. For live runs use Telegram `/cron`.
- `cron_upsert` takes `id`, `expectedVersion` and the fields to change at the top level. Omitted fields are preserved; use `null` to clear nullable fields. A new trigger replaces the old one; replace `preflight` as a whole. For example, to change only the interval, send `{"id":"health","expectedVersion":"<version>","everyMinutes":30}` with the actual version from `cron_list`. `cron_delete` needs only `id` and `expectedVersion`.
- On `file_changed`, reload the file and review the proposed change against the new version. Three consecutive Cron write failures stop further writes in that MCP session. Respect `stopRetry`; do not bypass the tool with an editor.

### File format and controls

Example `schedules.json`:

```json
{
  "version": 1,
  "jobs": [
    {
      "id": "morning",
      "name": "Morning briefing",
      "cron": "0 9 * * 1-5",
      "timezone": "Asia/Shanghai",
      "prompt": "Summarize today's priorities and actionable updates.",
      "mode": "full",
      "timeoutSeconds": 300
    },
    {
      "id": "health",
      "mode": "plan",
      "everyMinutes": 60,
      "heartbeat": true,
      "prompt": "Check project health; notify only when something needs attention."
    }
  ]
}
```

Example weekly quiet knowledge-vault gardener (`KNOWLEDGE_ROOT` + `knowledge_health` + `heartbeat: true`; stays silent when clean and notifies only when structural issues appear):

```json
{
  "id": "weekly-knowledge-gardener",
  "name": "Weekly Knowledge Health Check",
  "mode": "plan",
  "cron": "0 9 * * 0",
  "timezone": "Asia/Shanghai",
  "heartbeat": true,
  "prompt": "Call knowledge_health with checks [\"broken_links\", \"frontmatter\", \"conflicts\"] (read-only; do not modify files). If broken_links, frontmatter, and conflicts counts are all 0, scanned.budgetReached is false, and incomplete is absent/empty, reply with exactly [[NO_NOTIFY]]. Otherwise summarize the findings concisely by category with file paths and line numbers."
}
```

- Strict version 1 JSON: at most 50 jobs / 128 KiB, no unknown fields. IDs are unique lowercase letters/digits/underscores/hyphens, 1–48 characters, starting and ending with a letter/digit. `prompt` is required unless `preflight.noAgent: true` (trimmed 1–16,000 characters when supplied); `name` is optional (1–80, defaults to ID), `enabled` defaults to true.
- Exactly one trigger: `cron` (minute/hour/day/month/weekday), `everyMinutes` (integer 1–10080), or `at` (ISO-8601 timestamp with Z or ±HH:MM). Cron supports lists, ranges and steps; Sunday is 0 or 7, and restricted day-of-month/day-of-week fields use OR (wildcards including `*/n` and star components in lists such as `*/1,1` use AND). Whitespace is normalized; normalized expressions are limited to 448 characters. Optional IANA `timezone` defaults to the host timezone.
- New jobs created via Telegram tools default to the current allowlisted chat and topic. In the file, an omitted `chatId` defaults to the first allowlisted user; an explicit non-allowlisted ID invalidates the whole file. Optional positive `threadId` routes only to that private-chat topic, never falls back to the main chat. Optional `cwd` defaults to `DEFAULT_CWD` (set `cwd` explicitly if a job should execute inside `KNOWLEDGE_ROOT`), and must pass workspace/state isolation checks.
- `/cron` shows status and last/next runs in each job’s timezone. Tap one of the first 20 jobs or use `/cron show <id>` to inspect its destination, permissions, timeout, working directory, prompt and resolved preflight command. Neither view starts an agent. After an action, the card refreshes or a separate receipt reports the result. Reopen stale cards to see the latest definition.
- `/cron on <id>` enables and `/cron off <id>` disables automatic runs. `/cron run <id>` tests a job once without changing the switch. Disabling does not stop an agent already running; use `/cron cancel <id>` for queued or running work. Cancelling an automatic run consumes only that occurrence. For a queued `everyMinutes` job the next interval starts at cancellation; cancelling a manual test leaves the automatic schedule unchanged.
- Tap the model button below the list or send `/cron model` to see the bot-wide settings and their source. Pick a model, then an effort or Keep default effort (no effort override). Models without effort choices are saved immediately. The picker reuses a live subscription session or briefly opens a separate one without prompting. Cron stays on subscription even during Gemini API fallback; Pi choices stay on the same provider. Wanda saves the native Pi provider alongside the selected model. If the same label later resolves to a different provider, `/new` skips that preference and Cron will not use it. For older preferences without a saved provider, reselect the model in the destination chat with `/model` if the provider name contains `/`. Model IDs may still contain `/`.
- `/cron model <keyword>` searches by name or ID (case-insensitive) and shows up to 20 matches. One match opens effort selection if available. If nothing matches, the picker shows available models without changing the settings. Only when the model list is unavailable or empty is the argument saved as a literal model ID. `/cron model hydrogen low` sets both directly; `/cron model default` clears the Telegram override and restores `CRON_MODEL` and `CRON_EFFORT`. Neither shortcut starts the backend. Unset fields inherit the destination chat’s settings. Switching providers does not migrate in-flight tasks. `/bg` inherits the chat settings and has no model flags.
- Before upgrading, remove per-job `backend`, `provider`, `model`, `effort`, `approvalScope`, `backendDefaults`, chaining and mirroring fields. Unknown fields invalidate the whole file. Bare preflight command names now resolve only through `PATH`; prefix workspace scripts with `./`. Keep progress in workspace files; old KV data and pending deliveries are not migrated or replayed.
- For scheduled and manual runs, agy and Pi default to `mode: "full"`; Claude and Codex default to `plan`. On every backend, `full` and legacy `auto` allow unattended actions without a prompt. Other supported modes run as `plan`. Use `plan` or `full` for new jobs. `timeoutSeconds` is 30–3600 (default 300). With `heartbeat: true`, an exact `[[NO_NOTIFY]]` reply without files is silent.
- Optional `preflight: {"command":"scripts/check.mjs","args":[],"timeoutSeconds":30,"noAgent":false}` runs a workspace script or PATH command without a shell. Bare names search PATH only; use `./check.mjs` for a local file. `/cron show` includes the resolved path when available. An invalid command blocks enabling and running the job. Preflight runs independently of agent permissions, even in `plan`. Non-executable `.js` / `.mjs` scripts use Node. Timeout: 1–120 seconds; stdout: 64 KiB. Exit 2, blank output or just `[[NO_NOTIFY]]` skips the run. Otherwise stdout becomes untrusted context or is sent directly with `noAgent: true`. Failures expose up to the last 4 KiB of redacted stderr. Even manual tests run local code: inspect script contents separately from the schedule.
- `CRON_ENABLED=false` pauses automatic runs only. `CRON_MAX_CONCURRENCY` is 1–3 (default 1), with FIFO queuing and no concurrent duplicate IDs. The scheduler watches the workspace directory and wakes at the next due time. File metadata checks remain as a fallback, at most a minute apart with enabled jobs or five minutes apart when idle. Cron matches only the current minute, without replaying missed minutes; `at` has five minutes of grace. Repeated automatic errors have a six-hour notification cooldown. Rate limits and overload back off automatic agent runs in memory for 5/15/30/60 minutes. Local direct notifications are unaffected.
- `dirname(STATE_FILE)/cron-state.json` stores last results, the bot-wide override and up to 30 recent broadcasts. It does not authorize jobs. If the destination changes, Wanda stops delivering or retrying the earlier run rather than redirecting it. Reply directly in the same chat or topic to continue; unrelated input gets no automatic briefing. Delivery retries after 5 and 20 seconds without rerunning the task. Partial sends may duplicate messages. When archiving is enabled, result text is recorded even if delivery ultimately fails.

## Paseo / generic ACP shared-brain proxy

Use `wanda acp-proxy` (or `dist/acp-proxy.js` directly) as an official-CLI-compatible entry point: independent ACP sessions share `BOT.md`, `MEMORY.md`, `.agents/skills/` and monthly `history/YYYY-MM.jsonl` under `DEFAULT_CWD`. It never opens the Telegram state file or requires Telegram credentials.

```sh
# Standalone install (auto-loads ~/.wanda/.env when present)
wanda acp-proxy acp --disable-telemetry --process-per-session
# Or point to a dedicated brain.env
wanda acp-proxy --env-file /absolute/path/to/brain.env acp --disable-telemetry --process-per-session
# Direct from source checkout: node -- dist/acp-proxy.js --env-file /absolute/path/to/brain.env acp --disable-telemetry --process-per-session
```

Example `brain.env` (no Telegram credentials needed):

```dotenv
DEFAULT_CWD=/absolute/path/to/shared-brain
ALLOWED_CWD_ROOTS=/absolute/path/to
STATE_FILE=/absolute/path/to/isolated-config/state.json
AGY_BINARY=/absolute/path/to/agy
HISTORY_ARCHIVE_ENABLED=true
WANDA_MCP_ENABLED=true
AUTO_SEED_SKILL_MANAGER=true
ACP_PROXY_SOURCE=paseo
```

Defaults match the bot: `~/.wanda/workspace`, `~/.wanda/state/state.json`, allowed roots `[home]`, binary `agy`, history, `wanda-brain` MCP mounting and skill seeding enabled. `STATE_FILE` is only an isolation guard and must be outside the brain directory. `ACP_PROXY_SOURCE` defaults to `paseo` for agy or `acp` for `--exec`; use 1–32 letters, digits, dots, underscores or hyphens for the archive's `chatKey`. `--env-file` overrides `WANDA_ENV_FILE` (with backward compatibility for `AGY_BOT_ENV_FILE`); explicitly defined environment variables (including empty strings) win over file values. Both Telegram environment keys are always removed before spawning the CLI.

### External stdio ACP adapters

Use a trusted, separately installed ACP executable with Zed, Paseo or another stdio ACP client. The profile selects the brain, not the executable: `--exec` works with any valid profile regardless of `AGENT_BACKEND`. Wanda does not translate native agent protocols.

```sh
wanda -p writing acp-proxy --exec claude-agent-acp
wanda -p coding acp-proxy --exec=codex-acp
wanda acp-proxy --env-file /absolute/path/to/brain.env --exec /path/to/adapter --stdio
node -- dist/acp-proxy.js --env-file /absolute/path/to/brain.env --exec /path/to/adapter
```

- Use at most one Wanda `--env-file` before `--exec`, never together with a profile. The executable is one argument, not a shell command. Use `./-name` for names starting with a dash. All following arguments (even `--env-file`, `--exec`, `--help` and `--`) belong to the adapter. ACP mode is always active; no `acp` subcommand is added. Without `--exec`, probes such as `--version` and literal arguments starting at `--` still go to agy.
- For direct Node launches, put Node's `--` before the script to prevent early scanning of `--env-file` in script arguments. The installed Wanda wrapper already does this.
- Authenticate the adapter in the calling environment. It inherits that environment after Wanda's filtering and runtime routing, not additional profile dotenv variables. The adapter receives brain instructions and can access mounted tools. Permissions are handled by the host; raw child stderr may contain sensitive data.
- New sessions include a compact skills index even at the bot workspace. Generic mode treats `[System Auto-Recovery]` as ordinary text and also marks `max_tokens` and `max_turn_requests` replies partial. For MCP mounting, send `mcpServers: []` if there are no other servers. Only generic `session/resume` supports omission. Malformed or conflicting server configurations are not replaced.

### One-command Paseo configuration sync (recommended)

For the full walkthrough—including plugin installation options, manual JSON templates, and troubleshooting—see the dedicated [Paseo Integration & Plugin Setup Guide](./paseo.md).

Instead of editing Paseo JSON files by hand, use `wanda paseo` to inspect or sync single or all Wanda bots automatically according to each bot's backend (`agy`, `pi`, `claude` or `codex`):

```sh
# Inspect Paseo integration and plugin status for all bots (read-only)
wanda paseo status --all

# Preview planned changes without writing disk
wanda paseo sync --all --dry-run

# Sync all bots (pass --install-plugin to install paseo-wanda-brain for Pi, Claude Code or Codex bots, --reload to apply immediately)
wanda paseo sync --all --install-plugin --reload

# Sync or unlink a single named bot
wanda -p loki paseo sync --reload
wanda -p loki paseo unlink --reload
```

Behavior and safety boundaries:

- For `agy` bots: when `better-paseo-antigravity >= 0.12.0` (which dynamically discovers any `better-paseo-antigravity-<slug>` entry) is enabled in Paseo, `sync` configures `better-paseo-antigravity-<bot>` without `extends` so sessions keep plugin hardening and plan-quota reporting. When that plugin is not enabled, `sync` automatically falls back to generic Paseo `"extends": "acp"` under `wanda-<bot>` (`wanda` for default); override with `--mode plugin|acp`.
- For `pi` bots: `sync` configures `wanda-<bot>` (`"extends": "pi"`, preserving existing custom `models` or inheriting `pi.models` with the bot's `PI_MODEL` marked default) and atomically writes the `0600` mapping in `~/.wanda/paseo-providers.json`.
- For `codex` bots: `extends: "codex"` uses the same brain plugin mapping. Paseo discovers models at runtime; sync does not copy the base `models` or overwrite manual selections.
- `claude` similarly uses `extends: "claude"` without pinning models.
- For `agy` plugin or ACP mode, if no provider is managed for this bot and mode and the canonical ID is absent, an exact unmanaged, unbound match (e.g. the legacy `better-paseo-antigravity-custom`) stays `unlinked`. Default `sync` skips duplicate creation. Run `wanda -p <bot> paseo sync --provider-id <id>` to adopt it in place, or specify the canonical ID to create a separate provider. `unlink` never deletes unmanaged manual providers.
- Sync reuses managed IDs for the same bot and mode. Reserved IDs and non-Wanda collisions are refused. Atomic writes use optimistic stat verification and never copy `.env` secrets into Paseo config.

### Manual multi-bot `agy` configuration (reference)

With `better-paseo-antigravity >= 0.12.0` (supporting any `better-paseo-antigravity-<slug>` entry), you can also manually merge multi-bot entries into `~/.paseo/config.json` (complete template in [`templates/paseo/paseo.config.providers.example.json`](../templates/paseo/paseo.config.providers.example.json)), replacing absolute paths:

```json
{
  "agents": {
    "providers": {
      "better-paseo-antigravity-wanda": {
        "label": "Wanda · Shared Brain",
        "command": [
          "/path/to/.local/bin/wanda",
          "-p", "default", "acp-proxy",
          "acp", "--disable-telemetry", "--process-per-session"
        ]
      },
      "better-paseo-antigravity-loki": {
        "label": "Loki · Shared Brain",
        "command": [
          "/path/to/.local/bin/wanda",
          "-p", "loki", "acp-proxy",
          "acp", "--disable-telemetry", "--process-per-session"
        ]
      }
    }
  }
}
```

Using `wanda -p <name> acp-proxy` automatically loads `~/.wanda/bots/<name>/.env` and isolates `DEFAULT_CWD`, `STATE_FILE`, and `KNOWLEDGE_ROOT` without repeating `env` overrides. Pass `"--env-file", "/absolute/path/to/brain.env"` before `"acp"` if you want a standalone env file (mutually exclusive with `-p <name>`), or invoke `["/absolute/path/to/node", "/path/to/.wanda/app/dist/acp-proxy.js", ...]` directly. Including `--process-per-session` is strongly recommended so `session/close` immediately reclaims the `wanda-brain` MCP subprocess via EOF and ACP-mounted server config takes precedence over global same-name entries. Do not add `extends: "acp"` to `better-paseo-antigravity-*` overrides; after adding or removing such entries, run `paseo plugin reload better-paseo-antigravity && paseo reload`. Without that plugin, use `"extends": "acp"` under `wanda-<name>` instead. Do not launch through `pnpm`, whose script banners can contaminate protocol stdout. Keep `-p <name>` and `--env-file` before `acp`: the plugin retains that prefix for `--version` and `-p /usage --output-format json` probes. Non-ACP calls pass through without validating or creating the brain directory; exit codes/signals are preserved. Point `AGY_BINARY` to the real official CLI, never back to this proxy.

The proxy injects shared-brain instructions on a new session’s first ordinary prompt. In both agy and generic mode, a manual `/compact` must be forwarded successfully and return `stopReason: "end_turn"` without an RPC error. The next ordinary prompt then gets a fresh, full L0/L1 snapshot and any pending skill changes. The proxy does not detect automatic compaction or infer it from token usage.

Pending injection is in memory only. A successful `session/load` or `session/resume` restores live archiving and `wanda-brain` MCP mounting without triggering injection or carrying over a pending refresh. Slash commands and agy’s `[System Auto-Recovery]` continuations pass through without injection or archiving. Generic mode treats that prefix as ordinary text. History replay is not archived. User originals and live assistant text are archived with session cwd and existing secret redaction; cancelled/error replies are marked `partial`. Set `HISTORY_ARCHIVE_ENABLED=false` to disable writes and history search, or `WANDA_MCP_ENABLED=false` to disable MCP mounting. The proxy adds no Telegram file directives or scheduling instructions; custom `BOT.md` content is still included unchanged.

Frames are limited to 16 MiB; tracking is bounded to 512 entries and assistant archives use the existing 16,000-character limit. Permissions, tools and unknown protocol extensions pass through unchanged. The proxy does not change official CLI authentication or turn a new session into a restored conversation. Logs and raw child diagnostics go to stderr (diagnostics may contain sign-in URLs). POSIX process-group cleanup is used on stdin closure and termination signals. Shared files are not a synchronization/merge service: concurrent agents should coordinate edits to memory and skills.

### Sharing a Wanda brain with Pi Agent (and non-agy backends) in Paseo

Without `--exec`, `wanda -p <name> acp-proxy acp` still launches agy even on a Pi profile. For an external ACP adapter use `--exec`; for native Paseo providers use the hook below.

To run Pi Agent, Claude Code and Codex bots natively in Paseo while sharing the same Wanda brain, reuse the single bundled thin Paseo hook plugin [`plugins/paseo-wanda-brain`](../plugins/paseo-wanda-brain/README.md) (recommended via `wanda paseo sync --all --install-plugin --reload`, or manually below):

1. Define a custom provider in `~/.paseo/config.json` using `"extends": "pi"` (see the `wanda-karen` entry in [`templates/paseo/paseo.config.providers.example.json`](../templates/paseo/paseo.config.providers.example.json)).
2. Copy [`templates/paseo/paseo-providers.json.example`](../templates/paseo/paseo-providers.json.example) to `~/.wanda/paseo-providers.json` (`0600`) to map Paseo provider IDs to Wanda profiles:

```json
{
  "wandaBinary": "/path/to/.local/bin/wanda",
  "providers": {
    "wanda-karen": {
      "profile": "karen",
      "archiveHistory": true
    }
  }
}
```

3. Install the plugin and reload Paseo (from a release install, point directly to `~/.wanda/app/plugins/paseo-wanda-brain` with no dev dependencies needed; for source development, use the repo checkout path):

```sh
paseo plugin install ~/.wanda/app/plugins/paseo-wanda-brain
paseo reload
```

The plugin only touches provider IDs explicitly listed in `~/.wanda/paseo-providers.json` (leaving built-in `pi`, `codex`, and all other providers untouched) and never reads any `.env` file directly. On `agent.open.before`, it delegates to `wanda [-p <name>] brain-context --cwd <cwd> --json` to reuse Wanda's full path-isolation, symlink, `KNOWLEDGE_SKILLS`, and `SHARED_CONTEXT_ENABLED` enforcement and mounts the `wanda-brain` stdio MCP server (do not attach another MCP server named `wanda-brain` to the same provider). On `agent.turn.after`, it paginates `entries[].item` by `turnId` and delegates to `wanda [-p <name>] history append --stdin --json` with a deterministic idempotency key, reusing Wanda's full redaction and safe append checks while freezing the agent's binding at session open to prevent mid-session cross-bot writes.

### Optional write history for wanda-fs

Hosts using `wanda/core` can set `filesystem.preWriteSnapshot` on a capability policy, or `preWriteSnapshot` directly on a sandbox policy. Supply absolute paths: a dedicated private `dir`, an independent `lockPath`, a logical root `relativeTo`, and a nonempty `includePaths` list under that root. The sandbox automatically denies access to the snapshot directory and lock. No history is stored by default.

Only changed, existing UTF-8 text files up to `maxFileBytes` (1 MiB) qualify. Each snapshot stores exact bytes in `content.bin` and `{ id, path, size, sha256, createdAt }` in `meta.json`, with a relative POSIX path. Take the target writer lock before the snapshot lock, never the reverse. A failed publication rolls back only the new snapshot; uncertain durability retains it. Successful writes prune to `maxPerFile` (10), then `maxTotalBytes` (20 MiB of content), oldest first. In-flight writes and the protected latest `minKeepPerFile` (1) copies per path can exceed this budget.

## Configuration

All environment variables are documented in [`.env.example`](../.env.example):

| Variable | Default | Description |
| --- | --- | --- |
| `TELEGRAM_BOT_TOKEN` | *(required)* | Bot token from `@BotFather` |
| `TELEGRAM_ALLOWED_USER_IDS` | *(required)* | Comma-separated numeric Telegram user IDs allowed to use the bot |
| `BOT_LOCALE` | `auto` | `auto` follows Telegram `language_code`: `zh-TW`/`zh-HK`/`zh-MO`/`zh-Hant` select Traditional Chinese, `zh`/`zh-CN`/`zh-SG`/`zh-Hans` Simplified Chinese, others English. A missing code reuses the last language. Force `en`, `zh` (alias `zh-CN`) or `zh-TW`. In `auto` mode, startup errors and local diagnostic hints use the first nonempty value of `LC_ALL` → `LC_MESSAGES` → `LANG`, falling back to `en`. |
| `MESSAGE_BATCH_MS` | `300` | Ordinary-message debounce in ms, integer 0–10000; `0` disables short-message batching, not albums |
| `ALBUM_DEBOUNCE_MS` | `800` | Album debounce in ms, integer 100–5000; albums use the larger of this and `MESSAGE_BATCH_MS` |
| `HISTORY_ARCHIVE_ENABLED` | `true` | Append redacted monthly local history (`true` / `false`); disables new writes and CLI/MCP history search while keeping Telegram `/history` and `memory_*` tools available |
| `WANDA_MCP_ENABLED` | `true` | Attach `wanda-brain` to agy/Pi/Codex/Claude sessions (`session_search`, `memory_read`, `memory_list`, `memory_write`, plus `knowledge_search`, `knowledge_overview`, `knowledge_links`, `knowledge_health`, `knowledge_capture` when `KNOWLEDGE_ROOT` is configured). Telegram also mounts `cron_list`, `cron_upsert` and `cron_delete` for interactive sessions; unattended tasks get at most `cron_list`. No Brain MCP for review runners |
| `CRON_ENABLED` | `true` | Automatic scheduling (`true` / `false`); manual controls remain available |
| `CRON_MAX_CONCURRENCY` | `1` | Simultaneous isolated tasks, integer 1–3; excess work queues FIFO |
| `CRON_MODEL` / `CRON_EFFORT` | empty | Bot-wide Cron model and effort. Empty inherits chat settings. |
| `AUTO_SEED_SKILL_MANAGER` | `true` | Seed the built-in Bot skill manager at startup if absent; only `true` / `false`, never overwrite |
| `SESSION_IDLE_TIMEOUT_MINUTES` | `120` | Hibernate idle processes without changing session IDs: 5–10080 minutes, or `0` to disable |
| `SESSION_AUTO_RESET_IDLE_MINUTES` | `0` | Start a fresh session on the next message after 15–10080 idle minutes; `0` disables rollover |
| `SESSION_ROLLOVER_HANDOFF` | `true` | Include recent turns on automatic rollover (`true` or `false`) |
| `CONTEXT_WARN_PERCENT` | `75` | Context reminder threshold: integer 50–95, or `0` to disable |
| `DEFAULT_CWD` | `~/.wanda/workspace` | Bot private brain directory and default working directory (auto-created with `0700`) |
| `KNOWLEDGE_ROOT` | empty | Optional existing personal knowledge directory mounted at the Bot layer (`DEFAULT_CWD` stays the default working directory). Must be within `ALLOWED_CWD_ROOTS`, outside sensitive/protected state paths, and must not contain `STATE_FILE`. Never auto-created; doctor reports invalid/missing directories as FAIL. A canonical match with `DEFAULT_CWD` disables the separate binding. |
| `KNOWLEDGE_INBOX` | empty | Optional relative inbox path inside `KNOWLEDGE_ROOT` (e.g. `Notes/Inbox`) for `knowledge_capture` and Telegram `/note`. Requires `KNOWLEDGE_ROOT`; rejects absolute paths, `..`, excluded directories (including `Archive`), and symlink prefix chains. When unset, probes `Inbox` then `Notes/Inbox`, safely creating `Inbox/` on first capture. |
| `RG_BINARY` | empty | Absolute path to the ripgrep executable for knowledge search (`~/` supported). When unset, checks `/opt/homebrew/bin/rg`, `/usr/local/bin/rg`, then `/usr/bin/rg`, never `PATH`. An unusable configured path or failed auto-detection falls back to the Node scanner. |
| `KNOWLEDGE_SKILLS` | empty | Knowledge-only subset: empty preserves existing behavior and first-turn prompt bytes; `NONE` hides all knowledge skills, or use up to 50 comma-separated `SKILL_NAME_PATTERN` names (deduplicated in order). Nonempty requires `KNOWLEDGE_ROOT`; empty items, invalid names and mixing `NONE` fail closed. Missing names only warn in doctor. Bot-private skills are never filtered. |
| `ALLOWED_CWD_ROOTS` | *(empty)* | Comma-separated allowed root directories; empty defaults to your home directory |
| `STATE_FILE` | `~/.wanda/state/state.json` | Persisted chat state (session ID, preferences, locale), kept isolated from any workspace |
| `WANDA_DISABLE_SHELL` | `false` | Request a mandatory shell restriction for sessions, independent of approval mode. Unsupported backends (agy and Codex) refuse startup. |
| `AGENT_BACKEND` | `agy` | Per-profile backend: `agy` (>=1.5.15), `pi` (>=1.8.0), `claude` (>=2.1.346) or `codex` (>=0.177.3); no cross-backend session migration |
| `CLAUDE_BINARY` | `claude` | Claude Code executable; prefer a persistent absolute path for services |
| `CLAUDE_MODEL` / `CLAUDE_EFFORT` | empty | Model and effort; blank inherits CLI defaults |
| `CLAUDE_APPROVAL_MODE` | `default` | Initial mode: `default/auto/plan` |
| `CODEX_BINARY` | `codex` | Codex executable; prefer a persistent absolute path for services |
| `CODEX_MODEL` | empty | Optional model ID; empty keeps the CLI default |
| `CODEX_EFFORT` | empty | `none/minimal/low/medium/high/xhigh/max/ultra/persistent`, model-dependent |
| `CODEX_SERVICE_TIER` | empty | Optional Codex service tier: `default`, `fast`, `priority`, or `flex` (empty inherits CLI default; Review stays standard) |
| `CODEX_APPROVAL_MODE` | `default` | Initial mode: `default/auto/plan`; `auto` disables approval |
| `PI_BINARY` | `pi` | Pi executable; use a persistent absolute path for background services |
| `PI_MODEL` | empty | Optional `provider/modelId` override; empty uses Pi defaults |
| `PI_THINKING` | empty | `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, or empty for Pi defaults; model support varies |
| `PI_APPROVAL_MODE` | `default` | Wanda extension initial mode: `default`, `auto`, `plan`; see the interactive/isolated policy above, not an OS sandbox |
| `AGY_BINARY` | `agy` | Path to the official `agy` binary (use an absolute path under `launchd` / `systemd`) |
| `AGY_PROCESS_PER_SESSION` | `true` | Passes `--process-per-session` to `agy acp` |
| `GEMINI_FALLBACK_API_KEY` | Empty (disabled) | agy-only API key for explicit Telegram frontend switching; excluded from subscription, usage and review processes |
| `GEMINI_FALLBACK_MODEL` | `gemini-4-neon` | Default when no API model preference is saved |
| `GEMINI_FALLBACK_EFFORT` | `medium` | Default when no API effort preference is saved |
| `CANCEL_TIMEOUT_MS` | `5000` | Fallback timeout before forcibly resetting a wedged backend after `/cancel` |
| `STARTUP_TIMEOUT_MS` | `90000` | Timeout for `initialize` and control RPC calls |
| `QUIET_NOTICE_MS` | `0` | Optional observational notice (in ms) when no progress arrives during idle thinking; `0` disables it and never auto-cancels |
| `STALL_RECOVERY_ENABLED` | `false` | Opt-in guarded recovery for upstream streaming silence (`true` / `false`) |
| `STALL_TIMEOUT_SECONDS` | `300` | Silence threshold in seconds, integer 10–3600 |
| `STALL_MAX_RETRIES` | `3` | Maximum automatic continuations, integer 0–10; `0` auto-cancels only |
| `REVIEW_AUTO_ENABLED` | `false` | Opt-in periodic read-only memory review (`true` / `false`); generates pending proposals and pushes approval cards without directly mutating `MEMORY.md` |
| `REVIEW_AUTO_INTERVAL_MINUTES` | `360` | Interval in minutes between automatic review checks, integer 15–10080 |
| `REVIEW_AUTO_MAX_RUNS_PER_DAY` | `4` | Daily UTC cap on automatic review model runs, integer 1–24 (empty increments do not consume quota) |

Upstream overload (503) and rate-limit (429) errors produce safe, localized notices suggesting a later retry or `/model` switch. A payment error (402) suggests checking your balance or switching models. Partial output is preserved; remote error bodies are never shown or logged, and failed user prompts are never automatically replayed.

Guarded stall recovery is off by default: High / Extra High thinking can legitimately stay silent for a long time. When enabled, it only cancels a loaded, unsteered turn with exactly one pending prompt and no active tools, approvals or questions. Thoughts and tool activity reset the silence timer. After acknowledged cancellation, it waits 2s / 4s / 8s (exponential, capped at 60s) and sends a dedicated continuation instruction—not the original prompt—requiring verification of disk state and uncertain side effects before continuing. Retries continue under those safety gates until the configured retry limit is reached. Session changes, new input and cancellation invalidate the chain (and suspend recovery for the current turn). Read-only queries and permission/question responses do not suspend recovery; completing a human response restarts the silence timer. Disconnect, shutdown or cancellation timeout also aborts the chain. Cancellation timeout retains the existing backend reset behavior.

This is a best-effort safety instruction, not an exactly-once execution guarantee: the bridge sees ACP activity, not the upstream SSE connection or external side effects. Review state before manually retrying.

## Multi-profile

One profile is one independent Node process, dotenv file, workspace, state directory (including Gemini API profile), user service and brain MCP configuration. All profiles share `<WANDA_HOME>/app`. This isolates runtime credentials, sessions, approvals and Cron, not OS filesystem access: processes still run as the same OS user.

### Selection and layout

- Global `-p <name>` / `--profile <name>` / `--profile=<name>` (or alias `-b <name>` / `--bot <name>` / `--bot=<name>`) goes before the command and overrides `WANDA_PROFILE` and `WANDA_BOT` (whitespace-only env vars count as unset). Empty or duplicate selectors are rejected.
- In an ordinary terminal without a selector, source checkouts still prefer the repository `.env`. Explicit `-p default` selects `<WANDA_HOME>/.env`.
- Inside a bot session, `wanda skills propose` and other brain commands default to the launching bot, even after `cd`. Public selectors take precedence: `-p`/`-b` overrides `WANDA_PROFILE` then `WANDA_BOT`; without a bot selector, `--env-file` overrides `WANDA_ENV_FILE`. Service and Paseo `--all` ignore the session default. `wanda version` shows the binding; a custom file does not select a default service.
- Wanda removes bot configuration, credentials and selectors from session backend environments before adding the internal `WANDA_RUNTIME_ROUTE` (paths and target fingerprint, not dotenv contents). Nested commands safely reload the file relative to the original launch directory. An ambiguous source, missing or unsafe file, or changed brain target stops implicit routing instead of falling back to `default`. Check the configuration and restart the bot, or select the intended target explicitly. Existing services need no reinstall.
- Named bots live at `<WANDA_HOME>/bots/<name>/{.env,workspace/,state/}`; `WANDA_HOME` defaults to `~/.wanda`. Cross-bot shared assets live at `<WANDA_HOME>/shared/{USER.md,skills/}`. If a legacy `<WANDA_HOME>/profiles/` directory is present, Wanda emits a non-destructive `[WARN]` listing detected names and migration steps without moving files or uninstalling legacy services.
- Names match `^[a-z0-9][a-z0-9_-]{0,31}$`. Reserved: `default`, `all`, `app`, `bin`, `state`, `workspace`, `profiles`, `bots`, `shared`. These cannot be created or removed as named bots.
- Selecting a missing named bot fails with a `wanda bot create <name>` hint (or targeted migration steps when a legacy `profiles/<name>` exists). Selection cannot be combined with explicit `--env-file` / `--env-file=` options before `--` (or before `--exec` in `acp-proxy`), service `--all` (including `gateway` / `service` aliases), or a service `--label` override. List pending proposals with `wanda -p writing skills proposals` or `wanda -p writing review list`. History terms after `--`, such as `wanda -p writing history search -- --env-file`, are literal; the proxy likewise preserves `--` and all following arguments for `agy` without treating them as Wanda options.
- Routing covers services, `run`, `init`, `paseo`, `brain-context`, `history`, `memory`, `review`, `skills`, and `acp-proxy`. `version` shows the selected bot and dotenv path. The proxy receives `WANDA_ENV_FILE`; global selectors never reach `agy`, and direct `WANDA_BOT` invocation of `acp-proxy` also uses `readProfileEnv` safety checks.
- `wanda mcp` rejects explicit `-p`/`-b`, ignores `WANDA_PROFILE`/`WANDA_BOT`, and never loads dotenv: only explicit brain environment is accepted. Bot lifecycle commands manage the whole installation, independent of environment selectors.

| Profile | launchd label / log basename | systemd unit | Description |
| --- | --- | --- | --- |
| default | `com.wanda.service` / `com.wanda.service.log` | `wanda.service` | Wanda |
| writing | `com.wanda.service.writing` / `com.wanda.service.writing.log` | `wanda-writing.service` | Wanda (writing) |

macOS logs are under `~/Library/Logs/`; plist files under `~/Library/LaunchAgents/`. Linux units use `~/.config/systemd/user/` and the user journal. Service files contain only `node --env-file=<profileDir>/.env <appRoot>/dist/index.js`, never credential values.

### Lifecycle

```sh
wanda bot create writing [--non-interactive|-y]     # alias: wanda profile create
wanda bot list [--json]                             # alias: wanda profile list
wanda bot remove writing [--yes|-y] [--force]       # alias: wanda profile remove
```

Creation preflights existing targets, legacy `profiles/<name>` conflicts, existing service `--env-file` ownership, `shared/` paths, and symlink ancestors before writing anything. New directories are `0700`; dotenv, scaffolded `BOT.md`, and comment-only `shared/USER.md` starter templates are `0600`, written exclusively with `O_NOFOLLOW` (existing `shared/USER.md` is never overwritten). Interactive credential entry is hidden and may be left blank; non-interactive creation leaves credentials for manual editing. `DEFAULT_CWD` and `STATE_FILE` point to the new bot's workspace and state. Default-home templates use `~/.wanda/bots/<name>/...`; custom homes use absolute paths. A custom home outside the OS home may also require an explicit `ALLOWED_CWD_ROOTS`.

Discovery lists default first if its dotenv, workspace or default service configuration exists, then valid named directories alphabetically. Symlink, non-directory and invalid-name entries are ignored with warnings, never followed. Text and JSON include name, config path, dotenv status, installed flag, `running` / `stopped` / `not installed`, and the one-line `summary` extracted from each bot's configured workspace `BOT.md`. JSON is an object with `profiles` and `warnings` arrays; no credentials or allowed user IDs.

Removal rejects default and symlink paths. Without `--yes` / `-y`, a TTY must confirm the exact name; non-interactive removal fails. Installed services block removal unless `--force` verifies the service `--env-file` belongs to this bot and uninstalls it first (services pointing to legacy `profiles/` or another `.env` are refused). Only the physical bot directory is removed; `shared/`, external `KNOWLEDGE_ROOT`, custom external state/workspaces and retained service logs are not deleted. Stop any manually launched foreground/proxy processes yourself before removal.

### Batch checks and rolling updates

`status|start|stop|restart|doctor --all` also works through `gateway` / `service` aliases. Profiles run sequentially with section headings and a summary. One failure does not stop later profiles; any failure returns 1. Start/stop/restart skip uninstalled profiles with `[SKIP] User service not installed`. An empty installation is a friendly no-op except doctor, which fails. Install/uninstall/logs reject `--all`; operate on each profile explicitly.

`doctor --all` appends `=== cross-profile checks ===`: duplicate nonempty Bot Tokens (SHA-256 comparisons, names only in output), overlapping canonical state directories, overlapping default workspaces, a profile’s `STATE_FILE` inside another profile’s `DEFAULT_CWD`, and duplicate service labels fail. Sensitive configuration is collected for output redaction; token values, fragments and digests are not printed. Shared `KNOWLEDGE_ROOT` is explicitly legal.

`wanda update` operates on the shared runtime and all previously running profiles: it rejects explicit `-p` / `--profile` (including `--profile=<name>`), while ignoring ambient `WANDA_PROFILE` without loading that profile's dotenv. It snapshots installed profiles whose status succeeds before invoking `install.sh --update`. The installer replaces only the shared runtime, preserving root dotenv/state/workspace, `bots/`, `shared/`, and any legacy `profiles/` tree. Unless `--no-restart` is set, only those previously running profiles restart sequentially. Stopped/uninstalled profiles stay untouched; partial restart failures are reported after remaining profiles are attempted, with a nonzero exit code. Legacy custom service labels are not automatically discovered. Restart interrupts active tasks in that profile; this is not zero-downtime handover.

### Step 2: knowledge subsets and operational resilience

`KNOWLEDGE_SKILLS=create-article,create-x,query` selects only those knowledge skills; `NONE` hides all of them without disabling `knowledge_search`. Filtering applies consistently to `/skills`, reads, use/direct slash commands, Telegram completion, cross-directory indexes, and Telegram/CLI audits. `/status` adds a compact summary only when configured. Duplicate names retain their first occurrence; names must match `^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$`, with at most 50 input entries. Bot skills still win collisions; when both roots normalize to the same directory, all skills remain Bot-private. This controls Wanda discovery, not backend-native discovery or filesystem access. MCP `tools/list` is unchanged (3500-byte budget). Role focus belongs in `BOT.md` and optional `knowledge_search scope`; there is no `DOMAIN_PATHS` setting.

`wanda doctor --quiet-if-clean`, `wanda -p writing doctor --quiet-if-clean`, and `wanda doctor --all --quiet-if-clean` (also `gateway` / `service`) print exactly `[[NO_NOTIFY]]` only on exit code 0 with no `[WARN]` or `[FAIL]` anywhere. Otherwise the complete redacted report is printed: warnings keep exit 0, failures return 1. All-profile mode includes directory warnings and cross-profile checks. Other commands reject this flag, except the existing `skills audit --quiet-if-clean`. This is suitable for Cron `preflight` without model calls.

Each profile stores private `dirname(STATE_FILE)/restart-guard.json` (0600, atomic writes, `O_NOFOLLOW`, protected from outbound files). Three fatal startup/runtime failures in a rolling five-minute window open the circuit: the first two exit 1; the third and subsequent blocked startups exit 0, without connecting ACP/Telegram. Five stable minutes after `started` clear the failure count; SIGINT/SIGTERM shutdown does not count. `doctor` and `status` report a tripped circuit as `[FAIL]`. Inspect `logs`, then explicitly `start`, `restart`, `install`, or foreground `run` to reset it. Invalid/unreadable state degrades open, logs `restart_guard_state_invalid`, and is never overwritten, including by recovery commands; investigate and repair it manually. State contains timestamps and PID/fingerprint only, not credentials or error text.

New launchd units use `KeepAlive.SuccessfulExit=false`; systemd keeps `Restart=on-failure` plus `StartLimitIntervalSec=300` and `StartLimitBurst=3`. Linux recovery commands also reset the service-manager rate limit. Existing installations must run `wanda [-p <name>] install` to refresh these service definitions (interrupts active work). No service configuration is changed just by updating source files.

Child-process cleanup compares `(pid, start_time)` before TERM/KILL, logging `pid_reuse_avoided` and stopping on mismatch; live leaders with unavailable fingerprints are treated conservatively. Exited leaders do not prevent reclaiming surviving workers in their process group. Linux uses `/proc/<pid>/stat`, macOS uses bounded `/bin/ps`; failed initial capture degrades to existing cleanup behavior. Cooperative memory/review/skills/skill-usage locks include a cached start time when available; other processes' locks are never automatically removed.

### Shared Base & Dynamic Bots Roster

- Shared user profile `<WANDA_HOME>/shared/USER.md`: loaded read-only (8 KiB prompt cap, 64 KiB read cap; unedited comment-only starter templates count as missing and cost 0 tokens), injected before `BOT.md` (including `contextOnly` side sessions such as `/btw`, which omit the roster). Scope rules: system safety boundaries always take precedence; `shared/USER.md` provides cross-bot defaults and global rules while `BOT.md` defines bot-specific responsibilities and may locally override role tone/rules; `MEMORY.md` is reference data only and never overrides instructions. Disable with `SHARED_CONTEXT_ENABLED=false`. Note: do not place `WANDA_HOME` under sensitive paths such as `.config/wanda` or `.ssh`, or the shared base will be blocked by path safety (`doctor` reports a warning).
- Cross-bot shared skills `<WANDA_HOME>/shared/skills/`: strict precedence `bot > shared > knowledge` with no fallthrough when a higher-precedence entry exists (even if incomplete or unsafe). Applies consistently across `/skills`, reads, cross-cwd index, read-only `audit` (checks shared tree integrity and skips per-bot `never_used`/`stale` findings), `doctor` checks, and per-skill filtered Pi mounting. Allowing `<WANDA_HOME>/shared` in `ALLOWED_CWD_ROOTS` suffices without exposing all of `~/.wanda`.
- Dynamic bots roster: when 2+ configured bots exist, each snapshot includes a compact read-only list of `BOT.md` summaries from the bots’ effective workspaces (up to 20 bots / 2 KiB, marking `(current)`). If truncated, the roster always keeps the current bot. Single-bot installs stay 0 bytes; removing a bot clears it immediately with no tombstones. Disable independently with `ROSTER_ENABLED=false`.

Cross-Bot communication (Relay / Mailbox) remains a separate follow-up in [TODO.md](./TODO.md).

## Keep It Running

### `wanda` operations CLI (no `pnpm` required)

Configure `~/.wanda/.env` (`chmod 600`) via `wanda init`, authenticate with the selected backend locally, and set `AGY_BINARY`, `PI_BINARY`, `CLAUDE_BINARY` or `CODEX_BINARY` in `.env` to a persistent absolute path. Then run any of these global commands (also available as `wanda gateway <cmd>` or `wanda service <cmd>`). Node.js >= 24 is required; no extra packages or root privileges are needed.

```sh
wanda doctor
wanda install --dry-run
wanda install
wanda status
wanda start
wanda stop
wanda restart
wanda logs -n 50
wanda update
wanda uninstall --dry-run
wanda uninstall
```

`install` writes and starts a user service (replacing/reloading the selected label on macOS); `start` and `stop` control an installed service; `update` refreshes `~/.wanda/app` in place while keeping `.env`, `state/`, `workspace/`, `bots/`, `shared/`, and any legacy `profiles/` untouched (and rolls restarts across profiles running before the update unless `--no-restart` is set); `uninstall` stops/removes the service while preserving `.env`, state, workspace and logs. Restart interrupts active bot tasks. Do not run two services for the same bot token.

Standard upgrade flow: `wanda update` -> `wanda doctor` (or `wanda doctor --all` for multi-bot) -> `wanda status` (or `wanda status --all`). `wanda update` accepts `--version <tag>` (pin a release tag), `--local <dir>` (build and install from a local checkout), `--from-source` (build from GitHub source instead of prebuilt archives), and `--no-restart` (skip rolling restarts). Re-run `wanda install` (with `-p <name>` per bot if applicable) only when a release updates the launchd/systemd service definition, your local Node.js path changed, or the service was not yet installed; if you use Paseo integration and the bundled plugin changed, run `wanda paseo sync --all --install-plugin --reload`.

If an upgrade from v2.2.x or earlier to v2.3.0 or later fails with `Incomplete release runtime: dist/ops/service.js`, the old installer expects a module that moved. Replace `<tag>` with the target release tag and choose one recovery path:

1. With pnpm or Corepack, run `wanda update --from-source --version <tag>`. This keeps the rolling restart limited to profiles that were running before the update.
2. For a prebuilt release without pnpm, first record which profiles are running with `wanda status --all`. Download `https://raw.githubusercontent.com/robbin/wanda/refs/tags/<tag>/install.sh` (not `main`) into an empty directory and run `bash install.sh --update --version <tag>` there. Restart only the previously running profiles with `wanda -p <name> restart`. Do not run `wanda restart --all` if any installed bots were intentionally stopped.

- macOS defaults: label `com.wanda.service`, configuration `~/Library/LaunchAgents/<label>.plist`, logs `~/Library/Logs/<label>.log`. Run in the logged-in desktop user's GUI session.
- Linux defaults: unit `wanda.service`, configuration `~/.config/systemd/user/<unit>`. Uses `systemctl --user` and `journalctl --user`, not system-wide services; a running user manager/session bus is required. Continued operation after logout may require an administrator to enable lingering for your user; the CLI does not change that policy.
- Without profile selection, `--label <name>` selects the service for every command (letters/digits first, then letters/digits/dots/underscores/hyphens, at most 128 characters). On Linux the `.service` suffix is optional. When adopting an existing manual or legacy `agy-telegram-bot` installation, use its exact label consistently or uninstall the old service first.
- `--node /absolute/path/to/node` overrides the executable. Symlinks are resolved and known fnm default aliases are tried when necessary. Installation refuses Node < 24 or unresolved transient paths (`fnm_multishells`, `.cache`, `/tmp`, `/var/folders`). Inspect the dry-run after upgrading/removing a Node version, then reinstall to update the pinned path.
- `--env-file <path>` defaults to `~/.wanda/.env` for standalone installs (or the repository `.env` inside a source checkout); `--log-file <path>` overrides the macOS log path (use it for install, logs and doctor). File overrides support absolute paths, paths relative to your terminal directory, and `~/...`. `-n` / `--lines <n>` defaults to 50 and accepts 1–1000.
- On macOS, `wanda logs` reads at most the last 512 KiB of a regular, non-symlink log file. It may return fewer lines than requested. `wanda doctor` warns above 20 MiB; neither command rotates or truncates the log.
- Every service command accepts `--dry-run`: no writes or service-manager/journal calls. Install still validates the build and configuration; doctor/install may execute the selected Node's read-only `--version` probe. Doctor dry-run skips the selected backend probe and defers the service query.

```sh
wanda install --label com.example.wanda --node /path/to/persistent/node --dry-run
wanda status --label com.example.wanda
```

`doctor` is read-only and works before building: it checks the selected Node, the profile's `agy >= 1.5.15`, `claude >= 2.1.346`, `codex >= 0.177.3` or `pi >= 1.8.0`, build artifact, dotenv configuration and permissions, workspace/state isolation, existing state permissions, and service configuration/status. It does not create the workspace or verify account login. `[FAIL]` returns exit code 1; only `[OK]`/`[WARN]` returns 0. Missing/unloaded services and overly broad file permissions are warnings, so it can be used before installation.

Unless run with `--dry-run`, `doctor` checks `https://api.telegram.org/` with a credential-free HEAD request and a 5000 ms total deadline. The HEAD request runs in the current Node process with its existing options; `doctor` does not apply `NODE_OPTIONS` from the bot’s `.env`. The daemon, `wanda run` and `doctor` set a 2000 ms floor on Node’s Happy Eyeballs timeout per address attempt, preserving larger defaults.

Credentials remain exclusively in `.env`, referenced with `--env-file=...`, never embedded in service files. External command errors/output are not echoed verbatim: status shows only a summary, and structured bot events can include a validated network or HTTP/Telegram error code, never the raw exception. For spawned probes and service-manager commands, `childEnvironment()` excludes credentials and `NODE_OPTIONS`.

Inside a source checkout, `pnpm service:doctor`, `pnpm service:install`, `pnpm service:start`, `pnpm service:stop`, `pnpm service:restart`, `pnpm service:status`, `pnpm service:logs`, and `pnpm service:uninstall` remain available for development.

### Migrating from `agy-telegram-bot`

If you previously deployed `agy-telegram-bot` with default paths and service labels:

1. Stop and remove the legacy service so two processes do not poll the same bot token:
   - macOS: `launchctl bootout gui/$(id -u)/com.agy-telegram-bot.service` (or your custom label) and remove the old plist.
   - Linux: `systemctl --user disable --now agy-telegram-bot.service`.
2. Install Wanda: `curl -fsSL https://raw.githubusercontent.com/robbin/wanda/main/install.sh | bash` (or `bash install.sh --local .`).
3. Copy your existing `.env` to `~/.wanda/.env` (`chmod 600 ~/.wanda/.env`) and update `DEFAULT_CWD=~/.wanda/workspace` and `STATE_FILE=~/.wanda/state/state.json` (or keep explicit paths). If moving data into `~/.wanda/`, copy `BOT.md`, `MEMORY.md`, `schedules.json`, `history/`, and `.agents/` from `~/.agy-telegram-bot/` to `~/.wanda/workspace/`, and `state.json` (plus `cron-state.json`) from `~/.config/agy-telegram-bot/` to `~/.wanda/state/`.
4. Run `wanda doctor && wanda install`.

### macOS (`launchd`) manual template

A generic template is provided at [`scripts/com.example.wanda.plist.example`](../scripts/com.example.wanda.plist.example).

1. Copy the template to `~/Library/LaunchAgents/com.example.wanda.plist`.
2. Replace `/path/to/node` with a persistent Node.js >= 24 path (do not use an ephemeral shell-manager symlink), replace `YOUR_USER`, and set `AGY_BINARY` to the absolute path of `agy` in `~/.wanda/.env`.
3. Validate and load it:

```sh
plutil -lint ~/Library/LaunchAgents/com.example.wanda.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.example.wanda.plist
```

Tip for macOS users: running the bot via a local desktop session or `launchd` avoids SSH session Keychain locking issues during `agy` authentication.

### Linux (`systemd`)

For manual deployment, copy [`scripts/wanda.service.example`](../scripts/wanda.service.example) to `~/.config/systemd/user/wanda.service`. Replace `/path/to/node` and `/home/YOUR_USER/...` with persistent absolute paths; quote/escape paths containing special characters (the CLI handles this automatically). Set `AGY_BINARY` to the absolute path of `agy` in `~/.wanda/.env`. Then run:

```sh
systemctl --user daemon-reload
systemctl --user enable --now wanda.service
```

The template restarts on failure after 10 seconds, allows 15 seconds to stop, and sends stdout/stderr to the user journal. It never embeds credentials.

## Security & Scope

- Private chats only: group chats and non-allowlisted users are silently ignored.
- No OS sandbox: the underlying agy/Pi agent runs with your local OS user permissions. State-file isolation prevents accidental self-modification of bridge state, not arbitrary host access—review tool permission prompts carefully before clicking Allow.
- No login forwarding: authentication must be completed directly in your host terminal via `agy` / `agy acp --login` or Pi's own login flow. Login URLs, tokens, and raw `stderr` are never forwarded to Telegram or printed to logs.
- Out of scope: groups and group forum topics, audio/video transcription, URL/numeric/multi-field elicitation forms, and automatic replay of original user prompts.
