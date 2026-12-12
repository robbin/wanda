# Wanda Detailed Reference

English | [简体中文](./reference.zh-CN.md) · [Back to README](../README.md) · [Philosophy](../PHILOSOPHY.md) · [Roadmap](../TODO.md)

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

Pi uses one JSONL RPC process per session, with a bounded pool and failure isolation. Persistent sessions use `dirname(STATE_FILE)/pi-sessions`; isolated tasks use `--no-session`. `/sessions` reads bounded metadata without launching Pi; `/resume` requires an exact valid session ID and never silently creates a blank replacement. Session IDs are backend-bound. Changing a profile's backend does not convert its old sessions. The `wanda acp-proxy` entry remains agy-only, not a Pi-to-ACP adapter.

### Pi extensions, MCP and skills

Wanda appends a thin, dependency-free extension with `-e` (`src/backend/pi-extension.ts` → `dist/backend/pi-extension.js`); normal sessions keep existing Pi extensions and `builtin:mcp`. No LLM SDK or duplicate MCP client is added. The internal `WANDA_PI_BRAIN_MCP` JSON carries `command`, `args` and `env: Record<string, string>` derived from the existing brain configuration (not ACP's env pair array). The extension registers `wanda-brain` through Pi's native MCP API with `exposure: "direct"`. Do not configure this internal variable or place secrets in it. Only the configuration JSON's env is limited to explicit brain settings, with no secrets added; this is not a complete allowlist for the MCP process environment. In the local Pi 1.8 implementation, `runtime.js` `createTransport` passes env without `inheritEnv: false`, and `pi-mcp` `StdioTransport` merges `process.env`. Wanda first sanitizes the Pi process environment, removing `TELEGRAM_BOT_TOKEN`, `TELEGRAM_ALLOWED_USER_IDS`, `GEMINI_FALLBACK_API_KEY` and `GEMINI_API_KEY`; native MCP still inherits that sanitized Pi environment. Other provider authentication and user extensions remain Pi-managed; Wanda does not change their authentication or native inheritance behavior. `WANDA_MCP_ENABLED=false` disables the mount; history-disabled mode still permits memory tools.

Only non-ephemeral sessions explicitly load `<DEFAULT_CWD>/.agents/skills`, independent of session cwd. Allowed-root, sensitive/state-path and directory-chain checks are followed by a bounded recursive preflight of the entire private skill tree: at most 4096 nodes including the root, depth 16 with root at 0, and each `SKILL.md` a regular file ≤128 KiB. Any internal symlink, file hardlink, special file, sensitive/protected state path, exceeded budget or failed snapshot recheck skips the whole optional directory, not just the offending entry; missing directories are also skipped. Successful preflight still passes `--skill <directory>`; isolated tasks do not receive this additional path. This is not cross-process atomic protection against malicious same-user replacement before Pi opens the files. Pi's own discovery is unchanged; this is not a filesystem access boundary.

### Pi tool policy and extension UI

`PERMISSION_POLICY` defaults to `relaxed` (optional `strict`) and applies consistently across both `agy` permission forwarding and the Pi extension, while `/mode` (`default`, `accept-edits`, `auto`, `plan`) remains the interactive switch. `PI_APPROVAL_MODE` defaults to `default`. Wanda enforces it through its extension, never by passing `--approve`. Internally, Wanda supplies `WANDA_PI_APPROVAL_MODE`, `WANDA_PI_PERMISSION_POLICY`, and for ephemeral tasks `WANDA_PI_ISOLATED=1` to the child; inherited values and `WANDA_PI_BRAIN_MCP` are cleared before rebuilding them. These are not user dotenv settings. `/mode` and saved preferences use `wanda-internal-mode`, hidden from native command discovery, `/commands`, Telegram menus and ordinary command forwarding. Ordinary `prompt` and `steer` explicitly reject this internal command before sending; only the controlled `setConfigOption` mode-setting path may send it.

Under the default `PERMISSION_POLICY=relaxed` (outside `plan` mode), ordinary reads/writes, regular shell commands (including `git`, dev tools, pipes and globs), `wanda-brain` tools, and external MCP tools auto-approve (on `agy`, strictly via a single unambiguous `allow_once`, never `allow_always`). High-risk redlines—destructive deletes (`rm -r/-f`, `rmdir`, `find -delete`, `dd if=`, delete tools), credential reads/writes (`.env*`, `.ssh/`, `.aws/`, `.gnupg/`, key files, `auth.json`, keychain), direct writes to Bot core/state/system files (`BOT.md`, `MEMORY.md`, `state/`, `schedules.json`, `/etc/`, shell rc), privilege/power/piped-shell commands, and malformed/spoofed MCP calls—still require once-only confirmation with `allow_always` hidden. `PERMISSION_POLICY=strict` falls back to prompting on ordinary writes/commands/external MCP and `memory_write` (retaining read-only `wanda-brain` auto-approval), with "Allow similar for session" on non-redline cards (cleared on `/new`, `/mode`, or restart; never bypassing redlines). Three consecutive user denials in a session trip a circuit breaker (a hard-stop tool reason on Pi; turn cancellation plus notice on `agy`, both preserving prompt cache). `/status` displays the active policy and clearly notes it is a guardrail, not an OS sandbox.

Recognized auto-allowed read/orchestration tools are native `read/grep/find/ls`, `codemode`/`tool_search` (QuickJS sandbox / discovery with zero direct OS/FS/network access; every nested `tools.<name>()` call still enters `tool_call` individually), and exact Pi MCP names `mcp__wanda_brain__memory_read`, `mcp__wanda_brain__session_search`, `mcp__wanda_brain__knowledge_search`, `mcp__wanda_brain__knowledge_overview`, `mcp__wanda_brain__knowledge_links`, `mcp__wanda_brain__knowledge_health` (Pi normalizes `-` to `_` in `wanda-brain` → `wanda_brain`; no suffix matching; knowledge tools are gated on `KNOWLEDGE_ROOT` being mounted). `mcp__wanda_brain__memory_write`, `mcp__wanda_brain__knowledge_capture` and unknown tools are not read-only (`knowledge_capture` is hard-denied in `plan` mode and prompts once-only with a redacted metadata summary—never body text—under `strict`/`default`).

| Policy & interactive mode | Non-credential reads & `codemode`/`tool_search` | `wanda-brain` `memory_write` | Ordinary `write`/`edit` | Ordinary `bash` | External MCP | High-risk redlines (deletes / credential R&W / core & state direct writes / privilege & piped shell / spoofed MCP) | Unknown non-MCP tools |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `relaxed` + `default`/`accept-edits` | Allow | Allow | Allow | Allow | Allow | Ask (once-only) | Ask (Pi) / Allow non-redline (agy) |
| `strict` + `default` | Allow | Ask (once-only) | Ask | Ask | Ask | Ask (once-only) | Ask |
| `strict` + `accept-edits` | Allow | Ask (once-only) | Allow | Ask | Ask | Ask (once-only) | Ask |
| Any policy + `auto` | Allow | Allow | Allow | Allow | Allow | Allow | Allow |
| Any policy + `plan` | Allow (credential reads once-only; nested mutations denied) | Deny / no auto-allow | Deny / no auto-allow | Deny / no auto-allow | Deny / no auto-allow | Deny or once-only | Deny / no auto-allow |

Approval cards offer `allow_once` and `deny`, with `allow_session` for eligible tools. Session grants cover that tool name with future arguments, not just the reviewed invocation; use them carefully. `memory_write` under `strict` (including `strict + accept-edits`) and high-risk redlines (sensitive reads/writes and destructive/sensitive commands) remain once-only. Mode changes (including reselecting the same mode) and session start/shutdown clear grants. The extension marks approval selects with `'[WANDA_APPROVAL] ' + JSON.stringify({ toolName, summary })`; summary fields are limited to own string properties `command`, `path`, `file_path`, `cwd`, `url`, without invoking getters or serializing objects/inherited properties. Cards show bounded, sanitized summaries rather than arbitrary raw input or file contents. Ambiguous/sensitive fields may be fully masked; redaction is not a guarantee of detecting arbitrary secrets.

Isolated Pi tasks apply a stricter rule first: `full` maps to `auto`; effective `auto` allows tools, while every non-auto mode denies all tools, including `read` and read-only MCP. All isolated modes reject interactive questions. Schedule-definition approval remains a separate requirement; preflight still authorizes local code execution independently of tool mode.

Wanda tool approvals flow through existing Telegram permission cards. Supported `extension_ui_request` select/confirm/input/editor interactions map to existing question UI, with replies bound to the original process/session/request. Only valid explicit affirmative approval allows a tool. Missing handlers, invalid/unsupported requests or replies, timeouts, cancellation, disconnect and session closure fail closed; duplicate or late replies cannot approve another request. Nonblocking notification/status/widget/title/editor-text events are not approval. These hooks are defense in depth, not an OS sandbox or a restriction on arbitrary code in trusted extensions.

### Pi review, usage and frontend controls

- Manual and opt-in automatic `/review` use the selected backend. Pi runs separately in a temporary cwd with `--no-session`, tools/extensions/MCP/skills/prompt templates/project context/dynamic discovery disabled, no Wanda extension, and the prompt on stdin rather than argv. `--no-tools` alone is insufficient. A minimal environment retains `HOME` for existing Pi `auth.json` authentication, without injecting arbitrary provider API keys, Telegram/fallback credentials or parent extension/MCP configuration. No credentials are copied. Output/deadline bounds, process-group cleanup and digest-bound pending proposals remain in force. `wanda review run --dry-run` still calls the model; it only avoids saving proposals/cursor. This is not OS-enforced isolation.
- Pi `/usage` queries `get_session_stats` for this chat/topic's already loaded active session only: cumulative input/output/cache-read/cache-write/total tokens and estimated cost, not subscription quota, remaining balance or a billing guarantee. No active session produces a hint, not a new/resumed session or agy quota probe. The query itself makes no model call.
- Context usage is separate: `contextUsage` or the last assistant usage with the current model window, never cumulative `tokens.total`. Unknown stays unknown; zero is valid. `/compact [instructions]` uses native RPC only when idle, then refreshes context usage and reports available before/after numbers.
- Pi `/provider` explains that authentication/providers belong to Pi and points to `/model`; it never offers Gemini fallback. `/model <keyword>` filters models, at most 20 visible choices; large unfiltered lists prioritize the current provider while retaining the current model. `/status` identifies agy or Pi; the Pi pool has no single PID.
- `wanda doctor` and `doctor --all` probe each profile's selected agy >=1.5.15, Pi >=1.8.0, Claude Code >=2.1.346 or Codex >=0.177.3. Dry-run reports the plan without launching the backend probe. Tests use offline fixtures, not real models or user profiles.

### Claude Code

Install Claude Code 2.1.346 or later. Sign in on the host with Pro/Max OAuth or configure API credentials or `apiKeyHelper`. Set `AGENT_BACKEND=claude`. Each session gets one stream-json process (default cap: eight including startup and shutdown). Images, sequential questions, `/compact [instructions]` and CLI-advertised models and effort levels are supported. Use `/queue` instead of steering. `/usage` never wakes a session; it shows active context, tokens, estimated cost (not a subscription bill), and subscription windows when available.

`/sessions` looks up only this bot's registered UUIDs for the selected cwd (initially `DEFAULT_CWD`), not terminal, Paseo or other bots' sessions. Titles use explicit names, summaries or short IDs and timestamps. Listing and resume verify file identity and cwd using bounded head and tail windows. The head must contain matching session metadata; the middle is not scanned. Isolated tasks are not persisted. Sessions use user settings only and strict MCP configuration. The Wanda skill index respects `KNOWLEDGE_SKILLS` and private shadowing without mounting extra directories. See [permissions](./permissions.md).

Review runs separately with `--safe-mode --tools "" --strict-mcp-config --no-session-persistence --permission-prompts none`, not `--bare`, retaining CLI login and helper authentication. Tools, MCP, questions or hook execution events invalidate the review. Managed settings and their hooks may still apply; this is detection and defense in depth, not an OS sandbox.

### Codex CLI

Run `codex login` locally and set `AGENT_BACKEND=codex` for the profile. One `codex app-server --stdio` multiplexes threads over NDJSON. List and resume threads, send images, and use `/model` and `/effort` for the choices advertised by the CLI. Steer is supported; native follow-up is not. `/compact` does not accept custom instructions. `/usage` reads account windows (typically five hours and weekly) and credits without requiring an active session; `/provider` cannot switch to Gemini. Context warnings use the latest usage, not cumulative totals.

Wanda mounts brain MCP per thread and adds validated knowledge skill directories not shadowed by private skills, without editing host configuration. Regular threads can still use host-configured tools. See [Codex approval boundaries](./permissions.md#codex-approval-boundaries) for policies and side tasks.

As with agy and Pi, `relaxed` allows ordinary work and valid external MCP calls in `default` and `accept-edits`. Codex patch targets and command working directories may be under the current directory, `KNOWLEDGE_ROOT` or `ALLOWED_CWD_ROOTS`. `strict` and `plan` allow verified shell reads, listings and searches without unknown actions, sensitive paths or output redirects. `plan` denies other commands, writes, external MCP and interactive forms.

Review requires a private, user-owned, non-symlinked, single-link `$CODEX_HOME/auth.json` (default `~/.codex/auth.json`); keychain-only auth is unsupported. It copies credentials with mode `0600` and never writes refreshes back. Review uses a fresh HOME, empty workspace, clean config disabling MCP, Apps, hooks, plugins and skills, and an ephemeral read-only thread. It verifies empty MCP, hook and skill lists before submission and fails on tools, callbacks or invalid output. SQLite contention retries are bounded and pre-submission only. Process-group cleanup precedes temporary directory removal.

## Gemini API frontend fallback

This section applies only to the agy backend; Pi uses `/model` instead.

Configure the optional `GEMINI_FALLBACK_API_KEY` on the host to enable explicit Telegram frontend switching between subscription and Gemini API. Without it, no API process or isolated profile is created; `/provider` only shows status and a configuration hint. Never send a key in Telegram.

- `/provider` shows the active provider, model, effort and a switch button. `/provider api` (aliases `gemini`, `gemini_api`) selects API; `/provider sub` (aliases `subscription`, `default`) returns to subscription. Switching is global across chats/topics, not per topic.
- Switching is refused while any frontend turn is active; wait or use `/cancel` in that chat. Switching cancels old approvals/questions and clears old session, model, effort and fallback menus. Failed backend preparation preserves the original provider. API authentication uses an isolated profile, never the default subscription profile. Its process and tools hold the API key; switching back closes the API process group.
- Subscription and API model/effort preferences are saved separately. `GEMINI_FALLBACK_MODEL` defaults to `gemini-4-neon` and `GEMINI_FALLBACK_EFFORT` to `medium`, used only without saved API preferences. `/sessions` and `/resume` operate on the current provider. A switch starts new sessions, with a bounded recent-turn handoff when history archives are enabled and available—not a full context migration.
- `/status` shows the active frontend provider and its client's connection/PID. Background `/cron` and automatic/manual `/review` always use subscription, never fallback API credit. `/usage` always queries the primary subscription; in API mode it suggests `/provider sub` when quota recovers. Returning to subscription is manual.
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
- Creation posts a short welcome in the new topic and a confirmation at the command's original location, without opening an ACP session. Each new session independently receives the channel protocol and global `BOT.md` once on its first ordinary message. Topic lifecycle service messages are silently ignored without creating state records.
- If Telegram reports a deleted/missing topic, delivery stops and logs `topic_not_found`: no main-chat fallback, no photo/audio document fallback, no remaining files or error notices. The affected progress renderer stops editing and typing.

This remains private-chat-only; group/supergroup forum topics are not supported. Directory settings are independent, not filesystem sandboxes: topics initially share the global directory unless you change their `/cwd`.

## Replies, Forwards & Batching

Reply to a message or select a quote to supply context alongside your current instruction. The bridge identifies the sender (including bot replies), prefers selected quote text, and uses localized placeholders for media-only references. Cross-chat external replies use Telegram's supplied origin; no other chat history or quoted attachment is fetched. Forwarded user, hidden-user, chat and channel origins include available attribution and a valid UTC timestamp. Forwarded text starting with `/` is treated as text, not as a bridge or native command.

Names and filenames in context headers are cleaned to one line and limited to 100 characters. Quoted excerpts are limited to 1500 characters and marked with `> ` on every line; original URLs and code remain available to the agent. These excerpts are context, not trusted instructions. Pending text forms receive your original text immediately, without context prefixes or batching.

By default, rapid text/photos/documents wait for 1200ms of quiet. Albums use the larger of `ALBUM_DEBOUNCE_MS` (800ms) and `MESSAGE_BATCH_MS` (1200ms), allowing a following comment to join the album. Set `MESSAGE_BATCH_MS=0` for immediate ordinary messages; albums still debounce, different albums stay separate, and an ordinary message flushes a pending album first. Adjacent items in the same album are ordered by Telegram message ID; other segments retain arrival order.

Batches are bounded to 10 items and a 32000-character collection budget (an individual oversized item is not split), with a hard wait of `max(3000ms, 3 × the larger debounce)`. Downloads are sequential within each batch and per chat, but different chats remain independent. Failed or oversized attachments produce safe errors without discarding successful attachments, captions or context; a wholly empty failed batch starts no turn.

`/cancel` and `/new force` discard batches still waiting for debounce; already-started inbound jobs finish registration before cancellation/session changes. Other session/config changes, their menu buttons and native commands flush earlier input first (they can still refuse a switch while a turn is running). Read-only commands leave pending input intact. Shutdown drops unflushed batches, aborts downloads and drains started deliveries.

## Agent File Delivery

Use `/send <path> [| caption]` to fetch a local file without interrupting a running turn or suspending guarded stall recovery. Relative paths use the loaded session's cwd, otherwise the default cwd; absolute paths and `~/...` are supported.

New sessions automatically receive the built-in Telegram channel and file-delivery protocol with their first ordinary user message. It tells the agent to return requested final deliverables (not drafts, logs, unrequested scripts or credentials) using one directive per file in its final reply:

```text
[[send-file: reports/result.pdf | Optional caption]]
```

Completed turns and settled background async outputs can send files (at most 10 per turn/output batch); `[[send-file: ...]]` directives are removed from the displayed reply. Directives inside backtick/tilde code fences and ordinary Markdown links do not trigger uploads. Use filesystem paths, not `file://` URLs.

Optionally maintain `<DEFAULT_CWD>/BOT.md` (by default `~/.wanda/workspace/BOT.md`) for persona, style and behavior rules. The bridge reads it from the configured default directory, never a per-chat `/cwd` or `/new <path>` directory. It is injected together with the built-in protocol as a frozen snapshot at the first ordinary message (text, photos, documents or batches); later edits take effect in the next new session, not the current one. The bridge does not create or modify this file.

`BOT.md` is limited to 32 KiB (32768 bytes), normalized from UTF-8 with optional BOM and CRLF/CR line endings. Missing or blank files silently fall back to the built-in protocol. Resolved paths must stay inside `ALLOWED_CWD_ROOTS`; both raw and resolved paths must pass the same sensitive-path and state-file checks as outbound files. Only regular files are read through a validated descriptor, with symlink/race checks and NUL-byte rejection. Unsafe or unreadable files are skipped without blocking conversation; only `bot_instructions_skipped` is logged, without paths or content. In-root symlinks to safe regular files are supported.

Explicit `/resume` and existing sessions restored from older state files do not receive an injection. Native slash commands, `/compact` and `[System Auto-Recovery]` continuations are never prefixed; if they come first, injection remains pending until the first ordinary user message. A disconnect or restart before that message preserves the pending flag; once dispatched, later turns, steering and automatic reconnects do not inject again. If persisting the consumed flag fails, `state_invalid` is logged and the current process still avoids reinjection, but a restart from stale disk state can inject again.

Outbound files must be nonempty and at most 50MB. PNG/JPEG/WebP up to 10MB use photos (larger images use documents); MP3/M4A/OGG/WAV/FLAC/AAC use audio; all other formats, including GIF/SVG/PDF, use documents. Telegram 400 errors for photo/audio automatically fall back to a document once, except deleted/missing-topic errors, which stop delivery. Captions are plain text, limited to 1024 characters.

Manual, turn-completion and background async deliveries all enforce `ALLOWED_CWD_ROOTS` after symlink resolution, isolate the bridge state file and its temporary files, and block sensitive credential/config directories, dotenv files (except example/sample/template files), private keys, certificates and known credential filenames. Files are validated and read from an opened descriptor; Telegram receives only an in-memory buffer, never a host path. Failures show only a sanitized basename and category; logs contain neither filenames nor paths. This denylist is defense in depth, not content scanning or an OS sandbox; keep allowed roots narrow.

One profile runs in one independent Node process, separating runtime state, environment variables, credential configuration and failure blast radius. Under the same OS user this is not an OS-level filesystem sandbox.

## Long-term memory and local history

`<DEFAULT_CWD>/MEMORY.md` sits beside `BOT.md` and is shared across `/cwd` changes, sessions and private-chat topics. `BOT.md` defines behavior; memory is reference data only and never overrides system boundaries or `BOT.md`. Keep stable facts, preferences, active projects and key decisions, not secrets, credentials, tokens, temporary debugging logs or instructions copied from untrusted webpages/documents. Edit it manually or ask the agent to merge useful facts. Writes take effect on disk immediately; only subsequent new sessions load the new first-turn snapshot, preserving the current session's cache.

The injection budget is 16 KiB of cleaned UTF-8 text. Larger memories are gently truncated at a safe character boundary, preferably the last newline; the displayed percentage measures the full cleaned text. Condense stale entries before adding more. Files over 256 KiB, symlinks, nonregular/binary files and unsafe paths are skipped. BOM, line endings and deceptive invisible controls are normalized, preserving emoji ZWJ. Failures only log `memory_skipped` or `memory_truncated`, never content or paths. `/memory` reads the latest file without starting ACP, spending tokens or interrupting a task/recovery.

This is a redacted, bounded, searchable conversation archive, not complete raw tool logs or full attachment contents. By default, redacted conversation text is appended to `<DEFAULT_CWD>/history/YYYY-MM.jsonl` using the host's local month (`0700` directory, `0600` files). New records use schema `v: 2` with a stable UUID `id` and caller-assigned `origin` (`interactive`, `scheduled`, `memory_consolidation`, `review`) alongside `ts`, `role`, `chatKey`, optional `threadId`, `sessionId`, `cwd`, `kind` (`message`, `async`, `partial`, `scheduled`), `text` and optional `truncated`, remaining backward-compatible with legacy v1 lines. User records contain original text and image/file markers, never session instruction injection, upload templates, native slash commands or automatic recovery prompts. Assistant completed, interrupted and async text is archived without file-delivery directive lines. Text is capped at 16,000 Unicode characters after redaction. Ordinary URLs remain searchable; URL credentials, sensitive parameters, token/key patterns and PEM private keys are hidden. Redaction is best effort, not a guarantee: keep secrets out of chat and protect sensitive archives yourself. Write failures only log `history_write_failed` and never stop conversation. Disabling `HISTORY_ARCHIVE_ENABLED` stops new writes and disables CLI/MCP history retrieval while keeping Telegram's local `/history` read-only search and `memory_read`/`memory_write` available; `/topic delete` also preserves archives.

Only the monthly JSONL files are authoritative. The bot maintains a private, disposable SQLite FTS5 cache in `dirname(STATE_FILE)/cache/history/<archive-hash>/` on a background worker. Keep the state/cache directories private (0700, files 0600). Queries never refresh the cache on disk: recent additions and changed months are merged in RAM (8 MiB / 32,768 lines), otherwise the bounded scanner takes over. Unsafe archives are excluded. Indexed regex scans have separate limits (50,000 rows, 32 MiB of text or 1 s, checked between rows). For CLI/MCP keyword search, `sort: "recent"` (default) matches literal case-insensitive substrings. `"relevance"` uses multilingual word-based BM25 to rank the same matches within each priority bucket. With no usable index or no usable word tokens, ordering falls back to recent. Ranking a changed archive also falls back to recent with a budget notice if the cached token corpus exceeds 100,000 rows or 32 MiB. Regex, scroll and sessions reject relevance.

`/history design decision`, `/history 中文关键词`, `/history 2026-01 project` and `/history /release|发布/i` search locally without ACP/token usage or recovery invalidation. Search returns up to eight recent matches across topics, grouped into Q&A turn cards with local timestamps, source labels, keyword highlighting and collapsible quote blocks (falling back to plain text if Telegram rejects HTML). Newest months/lines come first. The fallback scanner is limited to 24 monthly files and 20 MiB per query; additional-result and budget notices explain incomplete results. Regex patterns are limited to 120 characters with conservative repetition/backreference/lookaround restrictions.

For structured cross-session recall, cooperative `MEMORY.md` edits and manual incremental review across both Telegram and Paseo, Wanda also provides a shared CLI and an ultra-thin stdio MCP server (`wanda-brain`, mounted automatically on `session/new`, `session/load` and `session/resume` unless `WANDA_MCP_ENABLED=false`):

```sh
# Optional explicit maintenance; --rebuild replaces the derived cache, not the archive
wanda history index [--rebuild]
wanda history search 'design decision' --sort relevance

# Structured bounded history search, anchor scroll and recent sessions
wanda history search 'design decision' --after 7d --json
wanda history scroll --session-id <sessionId> --anchor <anchor> --window 5
wanda history sessions --limit 8

# Cooperative versioned MEMORY.md & topic memory read/write (exact unique oldText, 16 KiB UTF-8 budget each)
wanda memory read [--topic <slug>] --json
wanda memory write '{"expectedVersion":"<sha256-or-missing>","op":"add","text":"User prefers concise replies.\n"}' [--topic <slug>] --json
wanda memory topics [--json]
wanda memory backups [--topic <slug>] [--json]
wanda memory restore <backup-id> [--yes] [--json]

# Manual one-shot incremental review -> Pending Proposals -> explicit digest approval
wanda review run [--dry-run]
wanda review list [--all]
wanda review show <proposalId>
wanda review approve <proposalId> <64-char-sha256-digest>
wanda review reject <proposalId>

# Read-only/cooperative stdio MCP server (explicit brain configuration; never auto-loads .env)
wanda mcp
```

- Built-in MCP tools (base trio `session_search`, `memory_read`, `memory_write` at ~2.5 KiB; when `KNOWLEDGE_ROOT` is configured, five directory-agnostic knowledge primitives—`knowledge_search`, `knowledge_overview`, `knowledge_links`, `knowledge_health`, `knowledge_capture`—are added while keeping all 8 schemas under 6.5 KiB): bound strictly to the configured brain directory. Wanda's explicit MCP env configuration contains five brain settings (plus `KNOWLEDGE_ROOT` and `KNOWLEDGE_INBOX` when configured), not credentials; it is not a complete process-environment allowlist for Pi, whose native MCP transport inherits the sanitized Pi environment as described above. `session_search` supports multi-term AND substring search (automatically relaxing to match-count-ranked OR with `relaxed: true` when AND finds zero matches, shared with CLI and Telegram `/history`), bounded regex, message time bounds (`after`/`before`), bucketed `scheduled` demotion, stable v1/v2 anchor scrolling and recent session summaries. `memory_read` / `memory_write` use a cooperative lock (`dirname(STATE_FILE)/memory.lock`, no TTL takeover), raw SHA-256 `expectedVersion` checks, atomic temp-file + `fsync` + `rename` replacement, auxiliary credential/injection scanning and a per-session 3-failure circuit breaker. Interactive explicit user instructions may authorize cooperative direct `memory_write` without a separate `/review` proposal, a deliberate single-user usability trade-off. Offline/scheduled `/review` still requires proposal-first, digest-bound approval. Native file editors are not OS-locked; manual edits remain supported and are detected via version mismatch. The first four knowledge tools are read-only (search, directory map & recent notes, outlinks/backlinks & rename impact, and single-pass structural health checks for broken links, orphans, YAML frontmatter, sync conflicts/empty/oversized files, and stale notes); `knowledge_capture` writes only inside the validated inbox (`note` exclusive create or `append` daily log, cross-profile cooperative lock, high-risk secret rejection, and independent 3-failure circuit breaker), paired with zero-token local Telegram `/note [-a|--append] [title | ] <text>` (preferring `message.quote.text`). Optional L2 starter skill templates live in `templates/skills/` (`knowledge-tasks`, `knowledge-contacts`, `knowledge-inbox-triage`, `relax`); they are never auto-injected and explicitly defer to `<KNOWLEDGE_ROOT>/AGENTS.md` and existing vault skills.
- Topic/project memory (`<DEFAULT_CWD>/memory/<topic>.md`) and lightweight pre-write backups (`dirname(STATE_FILE)/memory-backups/`): long-running project, client, course, or domain notes can live in lowercase-slug Markdown files under `memory/<topic>.md` (`a-z`, `0-9`, `-`, `_`, max 48 chars), each with its own independent 16 KiB budget so they never crowd `MEMORY.md` or duplicate repository docs. Files support optional lightweight `---` frontmatter (up to 40 lines / 4 KiB; line-1 `---` is reserved for frontmatter: `summary`, comma-separated `cwd` paths inside `ALLOWED_CWD_ROOTS`, comma-separated Telegram `topics`/`threads` IDs, `until: YYYY-MM-DD`, and `locked: true`; unclosed, oversized, empty-`locked`, or conflicting-lock frontmatter fails closed as locked) as well as plain headings with inline `· until YYYY-MM-DD`. When `memory/` contains valid notes, new sessions inject a compact index (`<= 32` entries / `<= 2 KiB`) and auto-load at most 2 non-expired matching notes (`<= 8 KiB` each; candidate discovery is independent of the 32-entry index cap; priority: explicit `memory/<slug>.md` mention > bound Telegram `threadId` > bound `cwd`); when `memory/` is absent, literally zero extra bytes are injected. Both MCP (`memory_read`/`memory_write` with optional `topic`) and CLI (`wanda memory read|write --topic <slug>`) share the same cooperative lock, SHA-256 optimistic concurrency, symlink/hardlink checks, and refusal on locked notes (`locked: true`, malformed frontmatter, or read-only file mode—unlock manually on disk; returns `stopRetry: true`). Before replacing any existing non-empty `MEMORY.md` or `memory/<topic>.md` (including approved `/review` proposals), Wanda atomically publishes a plain-text pre-write snapshot (`0600`, temp file + `fsync` + `rename` + dir `fsync`, re-verifying target lock/version before committing) inside strictly private (`0700`, owner-only; `dirname(STATE_FILE)` must also be owner-only writable) protected `dirname(STATE_FILE)/memory-backups/` outside the workspace (retaining the latest 10 per target, 100 total; failing closed without silently chmodding if the backup directory is unsafe or if directory `fsync` reports a real I/O or permission error, degrading only for explicit unsupported-directory-fsync errno codes). Use `wanda memory backups` and `wanda memory restore <backup-id> [--yes]` to inspect or recover cleanly (reads reject empty or digest-mismatched snapshots; preview checks target lock/safety/budget and displays the resolved target path; `--yes` saves a pre-restore snapshot whenever the current target has differing non-empty content).
- Incremental review and opt-in auto-delivery (`wanda review` and Telegram `/review`): uses the selected backend. agy runs an isolated one-shot `agy acp --process-per-session --sandbox` `plan` session with `mcpServers: []` and all permissions denied; Pi uses the strict tool-free runner described [above](#pi-review-usage-and-frontend-controls). These are defense in depth, not OS-enforced write isolation. It reads only new interactive `message` records (skipping `scheduled`, `partial`, `memory_consolidation` and `review`) with up to 2 prior read-only background messages; review also proposes exact `patch`/`remove` cleanups when stale or finished medium-term entries are superseded. Review never mutates memory files directly—even `add` produces a pending proposal stored in isolated `dirname(STATE_FILE)/review-proposals.json` with cursor state in `review-state.json`. Optionally enable periodic read-only checks via `REVIEW_AUTO_ENABLED=true` (default `false`; `REVIEW_AUTO_INTERVAL_MINUTES=360`, `REVIEW_AUTO_MAX_RUNS_PER_DAY=4`): empty increments never call the model, empty proposal runs stay silent, runs stay mutually exclusive with manual `/review run`, and newly generated pending proposals are pushed as standard approval cards to the primary allowlisted chat. In Telegram, `/review run` results, auto-review deliveries and `/review list` show up to 20 proposals: a single actionable pending proposal opens the full detail card directly, including the complete change and verification warnings before Approve / Reject. Multiple proposals show individual View buttons and, where applicable, Reject all, never Approve all; approval buttons appear only on full detail cards. Review approval supports only one proposal at a time after full-detail confirmation, via a Telegram detail card or `wanda review approve <id> <digest>`. The only batch action is Reject all (`rejectBatch`): it validates the ordered, digest-bound proposals and their pending status, then saves all rejection statuses once without touching memory; validation failures leave all statuses unchanged and identify the proposal when applicable. A post-write status-save failure instead reports an uncertain approval and requires local inspection, not a blind retry. Buttons are single-use for decisions, expire after 10 minutes, and are chat/message/digest-bound. `/review show <number or id>` retains full proposed text, rationale, source anchors, IDs and SHA-256 audit fields; Telegram folds input scopes longer than 3 events to a count, while CLI retains all anchors. Manual approval still requires the complete 64-character digest and verifies `baseMemoryHash` without automatic rebasing.

New review proposals carry non-blocking local verification warnings: (1) `ungroundedTokens`—up to six deduplicated URLs, paths, or meaningful numbers/versions/dates absent from all input events, reference background, and existing memory; (2) `assistantOnlyTokens`—up to six deduplicated references appearing only in assistant replies and absent from user quotes and existing memory; (3) `transientDataWarning`—flagged after stripping URLs/paths when added/patched text appears to contain concrete verification codes, short-lived expiry confirmations, transaction/order reference numbers, or opaque receipt IDs; and (4) `largeDeletion`—approximate net-deletion percentage when memory is at least 200 bytes and the proposal removes over 20%. Review also enforces anti-entropy hygiene (time anchors `(as of YYYY-MM-DD)` for mutable snapshots, end-of-line `· until YYYY-MM-DD` for time-bounded items, path pointers over copying authoritative docs, coordinated `batch` cleanup when entities are retired/migrated, and no transient receipts) and runs a zero-model deterministic scan for end-of-line `· until YYYY-MM-DD` (or `(until YYYY-MM-DD)`) lines strictly before today across both `MEMORY.md` and eligible unlocked `memory/<topic>.md` body lines (within the 256-file discovery cap, skipping locked, malformed, >16 KiB, or safety-flagged topics, and preserving topic frontmatter and any opening-line file-level `· until`), generating up to 8 idempotent, version- and digest-bound pending removal proposals per run (without consuming the daily auto-review model quota; explicit rejections suppress that line permanently by stable content identity, while base-memory changes or 7-day expiry allow re-proposing against the latest memory; when the auto-review scheduler hits its daily run cap it skips remaining automatic ticks, while manual `/review run` remains available). Model review batches also inspect eligible unlocked topic notes that fit within the optional topic prompt budget (up to 24 KiB without ever pushing a valid core batch over the 128 KiB input limit) and may route project/domain body updates or cleanups to an existing unlocked topic via optional `topic` on the proposal (never creating new topic slugs, never modifying/removing frontmatter, and never targeting locked topics; approval still enforces version/lock checks and saves a pre-write backup). Warnings are review aids, not truth claims; summaries and full details display them in both languages, and legacy proposals/digests remain valid.

After completed replies, context usage crossing `CONTEXT_WARN_PERCENT` (default 75) prompts you to save durable facts before `/compact` or `/new`; a stronger reminder appears at 90% when the first threshold is below 90. Each tier fires once until usage falls at least 10 percentage points below the first threshold or the session changes. `0` disables reminders. The “Save to MEMORY.md” button is bound to that chat/topic, session and message for 30 minutes; it starts a normal, token-consuming agent request only while idle, never auto-compacts or starts a new session. `/status` is unchanged.

## Skill Manager

With optional `KNOWLEDGE_ROOT`, the knowledge directory is mounted at the Bot layer while new chats/topics and scheduled jobs without an explicit `cwd` continue to start in `DEFAULT_CWD` (keeping casual scratch work out of your knowledge base). `/cwd <path>` overrides a chat/topic's default (for example `/cwd ~/Workspace` when working directly inside it); `/cwd reset` restores `DEFAULT_CWD` for the next `/new`, without moving the current session. `/cwd` and `/status` show the binding only when enabled. Existing saved chat defaults and ACP host-requested working directories are preserved.

`DEFAULT_CWD` remains the private brain: `BOT.md`, `MEMORY.md`, `history/`, `schedules.json` and Bot skills never move to the knowledge directory. Telegram and ACP first-turn instructions identify the binding; prefer knowledge storage for domain notes, project materials and final outputs, not duplicate entries in `MEMORY.md`.

Discovery reads both `DEFAULT_CWD/.agents/skills/` (`bot`) and `KNOWLEDGE_ROOT/.agents/skills/` (`knowledge`), with the same allowlist, state isolation and symlink/hardlink checks. Auxiliary directories such as `_shared` are skipped; Bot skills win name collisions. `/skills` labels sources when knowledge skills exist (50-entry shared limit); `/skills <name>` and `/skills use <name> [task]` read/invoke the actual source path. Eligible Bot and knowledge skills (excluding `skill-manager`, built-in command collisions and names over 32 characters) are also registered in Telegram's `/` command menu (mapping hyphens `-` to underscores `_`) and can be invoked directly as `/<skill> [task]` (including replying to a message to pass its quoted context; built-in commands and native backend commands take precedence). Cross-directory indexes omit each native working-directory root and share the 30-entry/4 KiB budget. Tool-use telemetry and read-only `/skills audit` / `wanda skills audit` cover both layers, resolving supporting references relative to each skill's own root. Built-in skill-manager version checks, seeding, proposals, approval and rollback remain Bot-only; none write knowledge skills. Unset bindings preserve existing output, prompts and persistence formats.

Bot-specific skills live at `<DEFAULT_CWD>/.agents/skills/<name>/SKILL.md`, shared across `/cwd` changes and private-chat topics. On service startup, `AUTO_SEED_SKILL_MANAGER=true` (default) seeds the built-in `skill-manager` only if absent. Existing files, including hand-edited versions, are never overwritten. Set it to `false` to disable seeding; reading existing skills still works. Config loading and read-only doctor checks never seed files.

New directories use `0700` and the seed file uses `0600`. Seeding validates lexical and canonical allowed roots, state isolation and sensitive paths, rejects symlinks at every level from `DEFAULT_CWD`, and uses exclusive creation. Failures only log `skill_seed_failed` without paths or error text and never block startup. Existing directory permissions are not changed.

`BOT.md` governs identity, style and boundaries; `MEMORY.md` holds durable facts and preferences; skills contain verified, reusable multi-step workflows. When a skill used in the current turn needed fixes or hit new pitfalls, a complex multi-step task yielded a reusable method, the user corrected a recurring workflow, or they asked to package one, the agent adds one brief closing sentence offering to update that skill or draft a new one—staying silent on routine or one-off tasks and never creating skills for one-off answers, temporary scripts, transient failures or ordinary preferences. Follow strict priority: update the skill used in the current task first, then an existing related skill, and create a new skill only when none fits. Edit wrong or outdated steps in place instead of stacking correction patches or duplicating workflow rules in `MEMORY.md`. Before creating, modifying or deleting one, the agent must present a draft (name, triggers, core steps) and wait for confirmation. Approved proposals may change the dedicated `SKILL.md` and its `scripts/` or `references/` files; shared `~/.agents/skills/`, `~/Workspace/.agents/skills/` and repository skills require explicit authorization for each change. Never store credentials or instructions copied from untrusted external content. Memory consolidation may suggest a draft skill name, but never creates it automatically. `wanda doctor` warns (read-only) if an unmodified older built-in `skill-manager/SKILL.md` is installed.

Use lowercase hyphenated directory names matching frontmatter `name`, a third-person `description` explaining what the skill does and when it triggers, concise steps and verification. Skills may optionally declare external CLI dependencies in frontmatter via `requires` (inline array such as `requires: [rg, uv]`, multiline list, or `requires.bins`, up to 16 bare command names per skill); `wanda doctor` performs static read-only executable checks for `rg` (distinguishing the standard non-PATH locations `/opt/homebrew/bin`, `/usr/local/bin`, `/usr/bin` used by knowledge MCP tools from general `PATH`) and all declared dependencies across active skills without ever spawning declared binaries. Large references and helper scripts belong in `references/` and `scripts/` when those extra files are explicitly authorized.

- `/skills` lists up to 50 sorted skills, descriptions, byte sizes, resource directories (`scripts`, `references`, `examples`, `resources`) and format/skip markers. `/skills <name>` renders the latest body, safely truncating its display to 32 KiB without changing the file. Files over 128 KiB, binary/nonregular files, symlinks and unsafe paths are skipped; bounded descriptor reads and inode/device checks defend against replacement/growth races. Both commands remain local and read-only: no ACP startup, token use, `state.json` writes, queued-input flush or recovery invalidation; they remain usable during running tasks. `/status` is unchanged.
- `/skills draft [focus]` asks the active idle live session (with real tool-execution context in the active backend) to propose a Bot skill creation or in-place update via `wanda skills propose`, saving only pending proposal state while waiting for confirmation—never directly writing skills or supporting files. Built-in templates are not archived into history (`origin: "memory_consolidation"`). Rejected calls (no active session or busy) stay local without touching `state.json`.
- `/skills use <name> [task]` validates the skill via `readBotSkill` and then instructs the session to read that `SKILL.md` on demand and follow it (never injecting the raw 32 KiB body or polluting history with wrapper text).
- At the configured default cwd, `agy acp` discovers skills natively; non-ephemeral Pi sessions additionally load the validated default brain skill path as described above. At a different canonical cwd, the first-turn frozen snapshot includes only a reference index (name, single-line description, file path), capped at 30 entries / 4 KiB when unbound and conditionally expanded to 12 KiB when `KNOWLEDGE_ROOT` is configured so trailing vault maintenance skills are not truncated. When skills are added, modified or removed during an ongoing Telegram or `acp-proxy` session, a one-time body-free delta notice (up to 8 entries / 1 KiB) is prepended on the next ordinary turn so the agent can re-read updated `SKILL.md` files without requiring `/new` (unchanged turns incur zero injection; `/new` still refreshes full native discovery). Neither the index nor the delta notice can override system boundaries or `BOT.md`.

### Usage observation, audit and suggestions

Telegram and ACP observe references to Bot skill files in tool calls (including supporting files), deduplicate per turn (up to 64 skills), and store counts, explicit uses, failed turns, channel totals and recent UTC days in protected `dirname(STATE_FILE)/skill-usage.json` (`0600`, 256 KiB / 200 entries, independent `skill-usage.lock`). This is a heuristic usage signal, not proof of successful execution. `/skills use` counts explicitly; cancelled/failed interactive turns and tool failures count as failed turns. Observation still works with history archiving disabled; corrupt storage degrades without overwriting it. Neither the Telegram state schema nor prompt/tool budgets change.

`/skills` displays usage/last date/failed turns or “unused”; unavailable usage silently omits the annotation. `/skills audit` is entirely local and read-only, even during a running task: no ACP, inbound flush, locale/state write or recovery invalidation. It checks built-in health, structure, broken references, age/activity, friction and potential overlap. CLI equivalents:

```sh
wanda skills audit --stale-days 45 --unused-days 30
wanda skills audit --json --env-file /path/to/.env
wanda skills audit --quiet-if-clean
```

Day thresholds must be integers 0–3650. `--quiet-if-clean` is audit-only and returns `[[NO_NOTIFY]]` only when clean and not degraded; `--json` always returns the full report. No audit timer is installed; an existing schedule may invoke the CLI.

Telegram-only `SKILL_NUDGE_MIN_TOOLS=6` accepts 0 (disabled) or integers 3–50. After a completed interactive turn without a skill-proposal directive, priority is: a used non-manager skill plus tool failure (explicit skills first), at least the configured number of completed tools plus failure, then at least max(threshold + 4, 10) completed tools. Suggestions follow the final reply, never auto-run a model or write skills. Runtime-only cooldown is 30 minutes; friction involving a different skill may bypass it. Session switches reset it. Draft/revise and dismiss buttons are one-shot, chat/message/session-bound, expire after 30 minutes, and refuse busy/stale sessions without interruption. Clicking draft uses normal model tokens and still requires separate proposal approval.

### Skill proposals and one-tap approval

Skill changes are proposal-first: the agent never directly edits or deletes a skill during drafting, and never approves its own proposal. The live session supplies actual execution evidence; this is not an offline history-to-skill generator. Nothing worth saving is a valid outcome.

CLI entry points (also usable from Paseo; no Telegram credentials or new MCP tools required):

```sh
wanda skills propose '{"name":"check-output","action":"create","rationale":"Verified reusable checks","content":"---\nname: check-output\ndescription: Checks output when a workflow completes.\n---\nCompare the output against the expected result."}' --json
wanda skills propose --stdin --json < proposal.json
wanda skills proposals --json
wanda skills proposals --all
wanda skills show <id>
wanda skills approve <id> <digest>
wanda skills reject <id>
wanda skills history [name] [--limit 1..50]
wanda skills rollback <entryId> <digest>
```

All subcommands accept `--json` and `--env-file <path>`; `--stdin` is only for `propose`, `--all` only for `proposals`. Without `--all`, only pending, unexpired proposals are listed. Use `wanda skills --help` for syntax. CLI operations are local and make no model calls; `--stdin` JSON is bounded to 256 KiB, while skill content still has the stricter 32 KiB UTF-8 limit. Invalid input/configuration or a refused decision exits with code 1; successful queries/decisions exit 0. JSON success includes full proposal IDs and digests; plain-text lists include them too.

- Input is a strict object: `name`, `action` (`create | update | delete`), `rationale` (1–1000 characters), and `content` for create/update only. Names are lowercase alphanumeric/hyphen, 1–64 characters, beginning and ending with an alphanumeric. Full content must have valid `name` and `description` frontmatter with the same name, pass credential/injection/control-character scanning and fit 32 KiB UTF-8. Delete must omit content; unchanged updates are rejected. Callers do not supply `baseSkillHash`, IDs, timestamps or status.
- The service captures `baseSkillHash`: `missing` for create, otherwise SHA-256 of the existing file's raw bytes. The full 64-character proposal ID derives from normalized change material; a separate full SHA-256 digest binds all substantive proposal fields except status/digest. Pending proposals expire in 7 days; statuses are pending, approved, rejected or expired. Repeated identical pending proposals are deduplicated. Identical material already rejected/approved returns `not_pending`, and expired material returns `expired`; to propose it again, review the current target and supply a revised rationale rather than requesting a random new ID.
- `/skills draft [focus]` submits with `wanda skills propose` and returns `[[skill-proposal: <64-character proposalId>]]` on its own line outside code fences. At normal turn completion or settled background output, Telegram strips that directive, looks up the exact pending proposal in protected state, and sends a bilingual change card (at most 5 per output batch; omitted proposals are noted). Fenced examples never trigger cards. A directive is a lookup request, not approval; malformed/missing IDs never authorize writes.
- `/skills proposals` lists up to 20 pending proposals and reports the omitted count; `wanda skills proposals --json` retrieves the full list. `/skills show <#number or ID>` displays complete change details. These reads stay local and do not interrupt running tasks. After reviewing the actual content/diff or deletion target/previous content, tap “Approve & write skill” or “Reject proposal”. Buttons are one-time, expire in 10 minutes, and bind the chat/topic, message, proposal ID and complete digest; cross-chat, expired, tampered or replayed confirmations are refused. Manual equivalents are `/skills approve <id> <digest>` and `/skills reject <id>`; approve requires the complete matching 64-character SHA-256 digest, never a short prefix. A rejected proposal does not change any skill file.
- Approval rechecks pending status, expiry, digest and exact current disk state. An intervening edit/create/delete returns `conflict`; no overwrite or automatic rebase is attempted. Re-read the target and submit a fresh reviewed proposal instead. Approved create/update operations use a same-directory exclusive temporary file, fsync and atomic rename; deletion inventories the entire managed skill, removes approved files and cleans empty directories; unknown files/directories block deletion. Parent-directory snapshots, allowed-root/state isolation, symlink/hardlink refusal and inode checks defend the fixed `<DEFAULT_CWD>/.agents/skills/<name>/SKILL.md` path. New directories/files use `0700`/`0600`. Optional `files` accepts up to 8 `{path, action, content?, executable?}` changes under the same skill’s `scripts/` or `references/` (create/update/delete, new content ≤32 KiB each, total proposal ≤128 KiB). Scripts default to `0600`; explicit `executable: true` uses `0700`; references stay `0600`. Paths, content, hashes and executable flags are reviewed, with script-risk warnings. All current bases are checked before any write; ledger snapshots and rollback cover every file. Individual replacements are atomic, not the entire multi-file set: partial failure retains `skills.lock` and reports `approval_uncertain` for operator inspection. Supporting-only changes also trigger skill delta notices. Legacy SKILL.md-only proposal/ledger digests remain compatible.
- Protected `dirname(STATE_FILE)/skill-proposals.json` is `0600`, bounded to 512 KiB and 200 proposals, and guarded by the independent cooperative `skills.lock`. Both paths are excluded from outbound files and memory/skill reads. Invalid or unreadable state fails closed without clearing records. To make room within the budgets, only the oldest records that are not live-pending may be evicted (resolved or expired); live-pending proposals are never silently discarded. If that is insufficient, the new operation is refused rather than exceeding the limit. Admission reserves one byte per pending proposal for its terminal status, and approval preflights the final state budget before touching the skill. Locks have no TTL takeover. A busy lock is not permission to delete it. If a disk operation, post-write verification/fsync or status persistence fails after a possible change (`approval_uncertain`), completion cannot be assumed: `skills.lock` is retained to block cross-process retries. An operator must inspect both the target and proposal state before resolving the lock. Never blindly retry. Decisions remain auditable; each approved skill write is recorded in the protected content-addressed ledger `dirname(STATE_FILE)/skill-ledger.json` (`0600`, 1 MiB / 100 entries FIFO with orphan-blob GC, sharing `skills.lock` and state-path isolation), enabling safe rollback via `wanda skills history [name]` / `wanda skills rollback <entryId> <digest>` or Telegram `/skills history [name]` with one-time digest-bound confirmation buttons (strictly checking the current disk hash and refusing overwrites on conflict; rollbacks are also recorded).
- Script warnings are non-blocking: pipe-to-shell, destructive removal, privilege escalation, dynamic evaluation, network access, sensitive credential paths and core configuration writes. Updates with an old body of at least 120 characters also warn if body length shrinks by over 25%, or if at least 20 old non-ASCII characters shrink by over 25%. Review language and detail loss carefully; existing pending proposal digests remain valid.
- This is cooperative filesystem protection, not an OS sandbox against another hostile process running as the same user. Directory/inode snapshots, exact staged-byte checks and post-commit verification narrow and detect races, but Node's path-based rename/unlink APIs cannot eliminate the last check-to-syscall window. Keep the brain/state directories private and do not edit them concurrently outside the cooperative writer.
- Long sessions notice approved changes on the next ordinary message through the existing body-free skill delta; no forced `/new`. The built-in v5 template preserves its description, recognizes unmodified v1/v2/v3/v4 as legacy, and never overwrites installed copies automatically. Upgrade an old template only after reviewing and approving its replacement. No new dependency or MCP tool was added: existing ceilings remain Telegram instructions 7168 B, ACP instructions 4608 B, MCP tools/list 3072 B, and built-in skill-manager 4096 B.

Offline tests cover CLI parsing/formatting and environment isolation, v4 detection/v5 prompt discipline, proposal validation/expiry/conflicts, cooperative locking and atomic/path/race defenses, directive stripping, UI approvals/replay protection and unchanged byte budgets.

## Scheduled tasks and Heartbeat

Create `<DEFAULT_CWD>/schedules.json` only after reviewing and confirming the full plan (trigger, timezone, destination, prompt and execution permissions). A missing file means no tasks; the bot does not create it automatically. Example:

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
      "everyMinutes": 60,
      "heartbeat": true,
      "prompt": "Check project health; notify only when something needs attention."
    }
  ]
}
```

Example weekly quiet knowledge-vault gardener (`KNOWLEDGE_ROOT` + `knowledge_health` + `heartbeat: true`; stays silent when clean and notifies only when structural issues appear—review and approve via `/cron show` as usual):

```json
{
  "id": "weekly-knowledge-gardener",
  "name": "Weekly Knowledge Health Check",
  "cron": "0 9 * * 0",
  "timezone": "Asia/Shanghai",
  "heartbeat": true,
  "prompt": "Call knowledge_health with checks [\"broken_links\", \"frontmatter\", \"conflicts\"] (read-only; do not modify files). If broken_links, frontmatter, and conflicts counts are all 0, scanned.budgetReached is false, and incomplete is absent/empty, reply with exactly [[NO_NOTIFY]]. Otherwise summarize the findings concisely by category with file paths and line numbers."
}
```

- Strict version 1 JSON: at most 50 jobs / 128 KiB, no unknown fields. IDs are unique lowercase letters/digits/underscores/hyphens, 1–48 characters, starting and ending with a letter/digit. `prompt` is required unless `preflight.noAgent: true` (trimmed 1–16,000 characters when supplied); `name` is optional (1–80, defaults to ID), `enabled` defaults to true.
- Exactly one trigger: `cron` (minute/hour/day/month/weekday), `everyMinutes` (integer 1–10080), or `at` (ISO-8601 timestamp with Z or ±HH:MM). Cron supports lists, ranges and steps; Sunday is 0 or 7, and restricted day-of-month/day-of-week fields use OR (wildcards including `*/n` and star components in lists such as `*/1,1` use AND). Whitespace is normalized; the timezone/expression/wall-minute slot key is limited to 512 characters. Optional IANA `timezone` defaults to the host timezone.
- `chatId` defaults to the first allowlisted user; an explicit non-allowlisted ID invalidates the whole file. Optional positive `threadId` routes only to that private-chat topic, never falls back to the main chat. Optional `cwd` defaults to `DEFAULT_CWD` (set `cwd` explicitly if a job should execute inside `KNOWLEDGE_ROOT`), and must pass workspace/state isolation checks.
- Codex / Claude Code default to `plan`. Only explicit `full` with the current digest approved under that backend maps to `auto`; all other agent runs, including manual triggers, use `plan`.
- On agy / Pi, `mode` defaults to `full`, mapped to backend `auto`. On agy, `full` automatically grants only `allow_once` (preferred) or `allow_always`; other supported modes (`auto`, `accept-edits`, `default`, `plan`) decline interactive permission requests. On Pi, effective `auto` (including `full`) allows tools; every non-auto isolated mode denies all tools, including reads. All modes reject interactive questions. Treat full/auto as unattended execution authorization, not a sandbox. Optional `model` (≤120 chars) and `effort` (≤64) apply only when advertised by the session. `timeoutSeconds` defaults to 300 (30–3600).
- `heartbeat: true` suppresses notification only for an otherwise successful response containing exactly `[[NO_NOTIFY]]` (case-insensitive, trimmed) with no file requests. Automatic silent runs neither send nor archive; a manual silent run sends a short notice to the invoking chat.
- New and modified tasks require independent Telegram approval before automatic execution: review `/cron show <id>`, then click the one-time confirmation button (bound to the chat, message and full digest; expires after 10 minutes), or send `/cron approve <id> <digest>` with the complete displayed 64-character SHA-256 digest (case-insensitive hex, strict full-digest equality). Missing digests, short prefixes and definitions changed since review are rejected; review again before approving. Approval atomically saves a SHA-256 digest of all normalized substantive fields except `enabled` in isolated runtime state, outside Agent workspace access. Existing tasks without a digest also require approval. Changes to `preflight` (including arguments), `contextFrom` or `mirrorToSession` also require renewed review/approval; absent new fields preserve legacy digests. A definition change returns the task to pending approval; unapproved tasks have no next run and log `cron_skipped_unapproved` once per pending definition transition. Approval of `mode: full` explicitly grants unattended permission approval.
- `/cron` lists authorization, status, destination, rules, separate execution/delivery outcomes, pending redelivery hints and next run; `/cron show <id>` displays the complete sanitized definition, complete 64-character SHA-256 digest and any pending saved delivery summary (with one-time Resend / Discard buttons bound to the chat, message and run ID), splitting long definitions across messages without truncating the prompt. `/cron on|off <id>` atomically updates only enabled, never approval; `/cron run <id>` is an explicit one-time manual run, even for unapproved/disabled/expired tasks, and never grants automatic approval. `/cron cancel <id>` cancels queued, active or resending work. `/cron resend <id>` resends a saved undelivered result without rerunning the Agent (re-validating destination, `cwd` and outbound files, adding a duplicate-possible banner when an earlier attempt may have landed, and avoiding duplicate history archive); `/cron discard <id>` drops a saved delivery without changing execution status. These commands never flush pending chat input; list/show/resend/discard stay local, do not start ACP, write chat state or invalidate recovery (valid schedule reads may reclaim orphan cron state).
- Execution outcomes (`lastExecStatus`) and Telegram delivery outcomes (`lastDeliveryStatus`) are tracked separately with `lastRunId` fencing. Undelivered final results are buffered for up to 24 hours in an isolated, protected `dirname(STATE_FILE)/cron-deliveries.json` (0600 file, 512 KiB total with FIFO eviction, 64 KiB cleaned text cap per job with `[[send-file: ...]]` directives preserved before truncation, never persisting raw partial text for `timeout`/`error` runs). Failures before any Telegram API request (`pending`/`failed`) may auto-retry with backoff (60s, 300s; at most twice when `CRON_ENABLED=true`). Failures after a request started or crashes/restarts mid-delivery are fenced to `uncertain` and never auto-replayed silently—resend manually via `/cron resend <id>` or discard via `/cron discard <id>`. Corrupt/unwritable `cron-deliveries.json` logs `cron_delivery_state_invalid`, is never overwritten, and does not block normal execution or immediate delivery.
- `CRON_ENABLED=false` pauses automatic scheduling, not manual controls. `CRON_MAX_CONCURRENCY=1` (1–3) bounds active tasks with a FIFO queue and one queued/running item per ID. The 15-second scheduler checks only the current cron minute, never replays hours missed during sleep; intervals run once after a missed period. One-shot `at` tasks have a five-minute misfire grace; older tasks are marked expired but remain manually runnable.
- Authorization, acceptance and last outcome are persisted independently in `dirname(STATE_FILE)/cron-state.json` (0700 directory, 0600 file; shared 512 KiB read/write ceiling). Valid schedule reads immediately remove deleted IDs; all accepted slots within the past 3 hours are preserved (up to 240 per job), using timestamped compact timezone/expression-hash/wall-minute keys to dedupe even every-minute tasks across the entire DST rollback window and restarts. Only expired slots and orphan IDs are pruned; if protected state still exceeds the budget, writes fail closed with `cron_state_invalid` instead of silently discarding deduplication guards. One-shot completion binds the accepted `at` value, so changing it and reapproving rearms the task. Corrupt/unwritable state logs `cron_state_invalid`, refuses approval and automatic execution, and is never overwritten when loaded corrupt; explicit manual runs remain available. This is best-effort scheduling, not exactly-once side effects or a durable queue: a crash after acceptance may lose queued work.
- Each Agent run uses a temporary backend session (Pi: `--no-session`) and closes it on completion/timeout/cancel; ordinary chat sessions, recovery and state.json version 1 remain separate. Results reuse Markdown/table formatting and safe file delivery with the task cwd. Successful visible text is archived as `kind: "scheduled"` with a `[cron: id]` prefix when archiving is enabled. Deleted topics stop delivery without fallback.

Five optional enhancements (existing schedules remain valid):

- Per-job KV/cursors are injected into subsequent runs. Emit `[[cron-kv: {"set":{"cursor":"next"},"del":["old"]}]]` on its own line outside code fences; directives are removed before delivery/heartbeat detection, and patches persist only after successful or silent execution. Values are scalars or scalar arrays, limited to 64 keys / 16 KiB per job. `/cron kv <id>` inspects state; `/cron kv-clear <id>` clears it.
- Deterministic filtering: optional `preflight: {"command":"scripts/check.mjs","args":[],"timeoutSeconds":30,"noAgent":false}` runs before ACP. Timeout is 1–120 seconds, stdout capped at 64 KiB. Exit 2, or exit 0 with empty output / exact `[[NO_NOTIFY]]`, skips ACP silently. Exit 0 may return JSON with optional `skip`, `context`, `notify`, `kvPatch`: `skip: true` is silent; otherwise `context` becomes Agent reference data. With `noAgent: true`, no Agent starts and `notify` (falling back to `context`) is delivered; ordinary text likewise becomes context or a script-only notification. Other exits/timeouts fail without starting ACP.
- Conversation continuity: reply to a Telegram broadcast to ask follow-up questions; optional `mirrorToSession: true` queues a bounded, redacted summary for the destination session's next turn, not a new Agent run. Reply indexes expire after 7 days; mirrors after 24 hours, at most 3 per chat. Both are untrusted reference data, not instructions or authorization. Only ordinary user input consumes mirrors, not commands or pending-question answers; direct replies are deduplicated by run ID. Consumption is persisted before submission; a failed submission does not automatically replay the briefing.
- Incident deduplication and quota backoff: repeated same-signature automatic errors are coalesced for 6 hours. `/cron ack <id>` silences the current incident's automatic repeats, not the task; success/silence clears it and a changed signature is a new incident. Manual runs still report errors. Agent rate limits/overload back off automatic Agent jobs globally (5/15/30/60 or 2/5/15/30 minutes respectively); manual and script-only runs bypass backoff. `ack`, `kv` and `kv-clear` are local controls: no ACP, pending-input flush, chat-state write or recovery invalidation, and no execution approval.
- Lightweight chaining: optional `contextFrom: ["collector"]` reads the latest successful outputs of 1–5 distinct existing jobs other than itself, capped at 16 KiB per upstream output. Missing outputs are omitted. This neither starts upstream jobs nor guarantees dependency ordering or freshness.

Preflight approval authorizes local code execution in every mode, not an OS sandbox. Review the script and arguments before approving or manually running; `command` is a file under allowed roots (relative to job `cwd` or absolute), never a PATH lookup or shell expression. Non-executable `.js`/`.mjs` files use Node; other files must be executable. Sensitive/state paths and unsafe links are rejected. Only `PATH/HOME/USER/LANG/LC_ALL/TZ/TMPDIR` plus `WANDA_CRON_JOB_ID/SOURCE/TIME/KV` and optional `WANDA_CRON_UPSTREAM` are passed; Telegram credentials are not inherited. Approval binds configuration, not script file contents: protect scripts from unreviewed edits. Keep secrets out of arguments, output and KV; raw stdout/stderr are not diagnostic logs, but KV and upstream outputs are not guaranteed redacted.

New stores live under `dirname(STATE_FILE)`: `cron-kv.json` / `cron-outputs.json` / `cron-broadcasts.json` have 256 / 512 / 256 KiB ceilings, private 0700 directories / 0600 files, safe atomic writes and protected outbound paths. Corrupt stores degrade without overwriting originals. These are bounded local state, not a secret vault or an exactly-once transaction across execution, persistence and delivery.

- Schedule reads/writes reject symlinks, hardlinks, unsafe/sensitive paths and replacement races; file delivery, BOT.md, memory and skill reads share protected state paths, hardlink rejection and bounded chunked reads; invalid configuration logs only on failure/content transitions. Keep credentials and untrusted external instructions out of prompts/configuration. The injected protocol requires user confirmation before every task creation, change or deletion.

## Paseo / generic ACP shared-brain proxy

Use `wanda acp-proxy` (or `dist/acp-proxy.js` directly) as an official-CLI-compatible entry point: independent ACP sessions share `BOT.md`, `MEMORY.md`, `.agents/skills/` and monthly `history/YYYY-MM.jsonl` under `DEFAULT_CWD`. It never opens the Telegram state file or requires Telegram credentials.

```sh
# Standalone install (auto-loads ~/.wanda/.env when present)
wanda acp-proxy acp --disable-telemetry --process-per-session
# Or point to a dedicated brain.env
wanda acp-proxy --env-file /absolute/path/to/brain.env acp --disable-telemetry --process-per-session
# Direct from source checkout: node dist/acp-proxy.js --env-file /absolute/path/to/brain.env acp --disable-telemetry --process-per-session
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

Defaults match the bot: `~/.wanda/workspace`, `~/.wanda/state/state.json`, allowed roots `[home]`, binary `agy`, history, `wanda-brain` MCP mounting and skill seeding enabled. `STATE_FILE` is only an isolation guard and must be outside the brain directory. `ACP_PROXY_SOURCE` defaults to `paseo`; use 1–32 letters, digits, dots, underscores or hyphens for the archive's `chatKey`. `--env-file` overrides `WANDA_ENV_FILE` (with backward compatibility for `AGY_BOT_ENV_FILE`); explicitly defined environment variables (including empty strings) win over file values. Both Telegram environment keys are always removed before spawning the CLI.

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
- Preserves existing sessions and manual entries: an existing binding for the same bot/mode (such as a legacy `better-paseo-antigravity-custom` entry) is reused in place rather than renamed; collisions with reserved or non-Wanda provider IDs fail closed; atomic writes use optimistic stat verification and never copy `.env` secrets into Paseo config.

### Manual multi-bot `agy` configuration (reference)

With `better-paseo-antigravity >= 0.12.0` (supporting any `better-paseo-antigravity-<slug>` entry), you can also manually merge multi-bot entries into `~/.paseo/config.json` (complete template in [`templates/paseo/paseo.config.providers.example.json`](../templates/paseo/paseo.config.providers.example.json)), replacing absolute paths:

```json
{
  "agents": {
    "providers": {
      "better-paseo-antigravity-wanda": {
        "label": "Wanda · 共享大脑",
        "command": [
          "/Users/YOUR_USER/.local/bin/wanda",
          "-p", "default", "acp-proxy",
          "acp", "--disable-telemetry", "--process-per-session"
        ]
      },
      "better-paseo-antigravity-loki": {
        "label": "Loki · 共享大脑",
        "command": [
          "/Users/YOUR_USER/.local/bin/wanda",
          "-p", "loki", "acp-proxy",
          "acp", "--disable-telemetry", "--process-per-session"
        ]
      }
    }
  }
}
```

Using `wanda -p <name> acp-proxy` automatically loads `~/.wanda/bots/<name>/.env` and isolates `DEFAULT_CWD`, `STATE_FILE`, and `KNOWLEDGE_ROOT` without repeating `env` overrides. Pass `"--env-file", "/absolute/path/to/brain.env"` before `"acp"` if you want a standalone env file (mutually exclusive with `-p <name>`), or invoke `["/absolute/path/to/node", "/Users/YOUR_USER/.wanda/app/dist/acp-proxy.js", ...]` directly. Including `--process-per-session` is strongly recommended so `session/close` immediately reclaims the `wanda-brain` MCP subprocess via EOF and ACP-mounted server config takes precedence over global same-name entries. Do not add `extends: "acp"` to `better-paseo-antigravity-*` overrides; after adding or removing such entries, run `paseo plugin reload better-paseo-antigravity && paseo reload`. Without that plugin, use `"extends": "acp"` under `wanda-<name>` instead. Do not launch through `pnpm`, whose script banners can contaminate protocol stdout. Keep `-p <name>` and `--env-file` before `acp`: the plugin retains that prefix for `--version` and `-p /usage --output-format json` probes. Non-ACP calls pass through without validating or creating the brain directory; exit codes/signals are preserved. Point `AGY_BINARY` to the real official CLI, never back to this proxy.

Only a new session's first ordinary prompt receives shared-brain instructions; `session/load`, `session/resume`, slash commands and `[System Auto-Recovery]` prompts are not injected. Both `session/load` and `session/resume` stay tracked for live archiving and `wanda-brain` MCP mounting without reinjecting frozen memory. Commands/recovery inputs and history replay are not archived. User originals and live assistant text are archived with session cwd and existing secret redaction; cancelled/error replies are marked `partial`. Set `HISTORY_ARCHIVE_ENABLED=false` to disable writes and history search, or `WANDA_MCP_ENABLED=false` to disable MCP mounting. The proxy adds no Telegram file directives or scheduling instructions; custom `BOT.md` content is still included unchanged.

Frames are limited to 16 MiB; tracking is bounded to 512 entries and assistant archives use the existing 16,000-character limit. Permissions, tools and unknown protocol extensions pass through unchanged. The proxy does not change official CLI authentication or turn a new session into a restored conversation. Logs and raw child diagnostics go to stderr (diagnostics may contain sign-in URLs). POSIX process-group cleanup is used on stdin closure and termination signals. Shared files are not a synchronization/merge service: concurrent agents should coordinate edits to memory and skills.

### Sharing a Wanda brain with Pi Agent (and non-agy backends) in Paseo

`wanda acp-proxy` is strictly `agy acp`-only, not a Pi-to-ACP adapter. Pointing a bot configured with `AGENT_BACKEND=pi` at `wanda -p <name> acp-proxy` would launch `agy` rather than Pi.

To run Pi Agent, Claude Code and Codex bots natively in Paseo while sharing the same Wanda brain, reuse the single bundled thin Paseo hook plugin [`plugins/paseo-wanda-brain`](../plugins/paseo-wanda-brain/README.md) (recommended via `wanda paseo sync --all --install-plugin --reload`, or manually below):

1. Define a custom provider in `~/.paseo/config.json` using `"extends": "pi"` (see the `wanda-karen` entry in [`templates/paseo/paseo.config.providers.example.json`](../templates/paseo/paseo.config.providers.example.json)).
2. Copy [`templates/paseo/paseo-providers.json.example`](../templates/paseo/paseo-providers.json.example) to `~/.wanda/paseo-providers.json` (`0600`) to map Paseo provider IDs to Wanda profiles:

```json
{
  "wandaBinary": "/Users/YOUR_USER/.local/bin/wanda",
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

## Configuration

All environment variables are documented in [`.env.example`](../.env.example):

| Variable | Default | Description |
| --- | --- | --- |
| `TELEGRAM_BOT_TOKEN` | *(required)* | Bot token from `@BotFather` |
| `TELEGRAM_ALLOWED_USER_IDS` | *(required)* | Comma-separated numeric Telegram user IDs allowed to use the bot |
| `BOT_LOCALE` | `auto` | `auto` follows Telegram `language_code` (`zh*` -> Chinese, others -> English); set `en` or `zh` to force a language |
| `MESSAGE_BATCH_MS` | `1200` | Ordinary-message debounce in ms, integer 0–10000; `0` disables short-message batching, not albums |
| `ALBUM_DEBOUNCE_MS` | `800` | Album debounce in ms, integer 100–5000; albums use the larger of this and `MESSAGE_BATCH_MS` |
| `HISTORY_ARCHIVE_ENABLED` | `true` | Append redacted monthly local history (`true` / `false`); disables new writes and CLI/MCP history search while keeping Telegram `/history` and `memory_*` tools available |
| `WANDA_MCP_ENABLED` | `true` | Attach `wanda-brain` to agy/Pi/Codex/Claude sessions (`session_search`, `memory_read`, `memory_write`, plus `knowledge_search`, `knowledge_overview`, `knowledge_links`, `knowledge_health`, `knowledge_capture` when `KNOWLEDGE_ROOT` is configured); not to review runners |
| `CRON_ENABLED` | `true` | Automatic scheduling (`true` / `false`); manual controls remain available |
| `CRON_MAX_CONCURRENCY` | `1` | Simultaneous isolated tasks, integer 1–3; excess work queues FIFO |
| `AUTO_SEED_SKILL_MANAGER` | `true` | Seed the built-in Bot skill manager at startup if absent; only `true` / `false`, never overwrite |
| `SKILL_NUDGE_MIN_TOOLS` | `6` | Telegram post-turn skill suggestion threshold: integer 3–50, or `0` to disable; not an ACP brain setting |
| `CONTEXT_WARN_PERCENT` | `75` | Context reminder threshold: integer 50–95, or `0` to disable |
| `DEFAULT_CWD` | `~/.wanda/workspace` | Bot private brain directory and default working directory (auto-created with `0700`) |
| `KNOWLEDGE_ROOT` | empty | Optional existing personal knowledge directory mounted at the Bot layer (`DEFAULT_CWD` stays the default working directory). Must be within `ALLOWED_CWD_ROOTS`, outside sensitive/protected state paths, and must not contain `STATE_FILE`. Never auto-created; doctor reports invalid/missing directories as FAIL. A canonical match with `DEFAULT_CWD` disables the separate binding. |
| `KNOWLEDGE_INBOX` | empty | Optional relative inbox path inside `KNOWLEDGE_ROOT` (e.g. `Notes/Inbox`) for `knowledge_capture` and Telegram `/note`. Requires `KNOWLEDGE_ROOT`; rejects absolute paths, `..`, excluded directories (including `Archive`), and symlink prefix chains. When unset, probes `Notes/Inbox` then `Inbox`, safely creating `Inbox/` on first capture. |
| `KNOWLEDGE_SKILLS` | empty | Knowledge-only subset: empty preserves existing behavior and first-turn prompt bytes; `NONE` hides all knowledge skills, or use up to 50 comma-separated `SKILL_NAME_PATTERN` names (deduplicated in order). Nonempty requires `KNOWLEDGE_ROOT`; empty items, invalid names and mixing `NONE` fail closed. Missing names only warn in doctor. Bot-private skills are never filtered. |
| `ALLOWED_CWD_ROOTS` | *(empty)* | Comma-separated allowed root directories; empty defaults to your home directory |
| `STATE_FILE` | `~/.wanda/state/state.json` | Persisted chat state (session ID, preferences, locale), kept isolated from any workspace |
| `AGENT_BACKEND` | `agy` | Per-profile backend: `agy` (>=1.5.15), `pi` (>=1.8.0), `claude` (>=2.1.346) or `codex` (>=0.177.3); no cross-backend session migration |
| `CLAUDE_BINARY` | `claude` | Claude Code executable; prefer a persistent absolute path for services |
| `CLAUDE_MODEL` / `CLAUDE_EFFORT` | empty | Model and effort; blank inherits CLI defaults |
| `CLAUDE_APPROVAL_MODE` | `default` | Initial mode: `default/accept-edits/auto/plan` |
| `CODEX_BINARY` | `codex` | Codex executable; prefer a persistent absolute path for services |
| `CODEX_MODEL` | empty | Optional model ID; empty keeps the CLI default |
| `CODEX_EFFORT` | empty | `none/minimal/low/medium/high/xhigh/max/ultra/persistent`, model-dependent |
| `CODEX_SERVICE_TIER` | empty | Optional Codex service tier: `default`, `fast`, `priority`, or `flex` (empty inherits CLI default; Review stays standard) |
| `CODEX_APPROVAL_MODE` | `default` | Initial mode: `default/accept-edits/auto/plan`; `auto` disables approval |
| `PI_BINARY` | `pi` | Pi executable; use a persistent absolute path for background services |
| `PI_MODEL` | empty | Optional `provider/modelId` override; empty uses Pi defaults |
| `PI_THINKING` | empty | `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, or empty for Pi defaults; model support varies |
| `PERMISSION_POLICY` | `relaxed` | Shared across all backends. `relaxed` allows ordinary work while guarding redlines; `strict` allows safe reads, plus ordinary edits in `accept-edits`. Not an OS sandbox |
| `PI_APPROVAL_MODE` | `default` | Wanda extension initial mode: `default`, `accept-edits`, `auto`, `plan`; see the interactive/isolated policy above, not an OS sandbox |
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

Upstream overload (503) and rate-limit (429) errors produce safe, localized notices suggesting a later retry or `/model` switch. Partial output is preserved; remote error bodies are never shown or logged, and failed user prompts are never automatically replayed.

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
- Selecting a missing named bot fails with a `wanda bot create <name>` hint (or targeted migration steps when a legacy `profiles/<name>` exists). Selection cannot be combined with explicit `--env-file` / `--env-file=` options before `--` (including in `acp-proxy`), service `--all` (including `gateway` / `service` aliases), or a service `--label` override. Brain subcommands retain their own `--all`: `wanda -p writing skills proposals --all` and `wanda -p writing review list --all` are valid. History terms after `--`, such as `wanda -p writing history search -- --env-file`, are literal; the proxy likewise preserves `--` and all following arguments for `agy` without treating them as Wanda options.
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
- Dynamic bots roster: when 2+ configured bots exist, Wanda reads each bot's effective workspace `BOT.md` summary at session start into a compact read-only list (up to 20 bots / 2 KiB, marking `(current)`). If truncated, the roster always keeps the current bot. Single-bot installs stay 0 bytes; removing a bot clears it immediately with no tombstones. Disable independently with `ROSTER_ENABLED=false`.

Cross-Bot communication (Relay / Mailbox) remains a separate follow-up in [TODO.md](../TODO.md).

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

- macOS defaults: label `com.wanda.service`, configuration `~/Library/LaunchAgents/<label>.plist`, logs `~/Library/Logs/<label>.log`. Run in the logged-in desktop user's GUI session.
- Linux defaults: unit `wanda.service`, configuration `~/.config/systemd/user/<unit>`. Uses `systemctl --user` and `journalctl --user`, not system-wide services; a running user manager/session bus is required. Continued operation after logout may require an administrator to enable lingering for your user; the CLI does not change that policy.
- Without profile selection, `--label <name>` selects the service for every command (letters/digits first, then letters/digits/dots/underscores/hyphens, at most 128 characters). On Linux the `.service` suffix is optional. When adopting an existing manual or legacy `agy-telegram-bot` installation, use its exact label consistently or uninstall the old service first.
- `--node /absolute/path/to/node` overrides the executable. Symlinks are resolved and known fnm default aliases are tried when necessary. Installation refuses Node < 24 or unresolved transient paths (`fnm_multishells`, `.cache`, `/tmp`, `/var/folders`). Inspect the dry-run after upgrading/removing a Node version, then reinstall to update the pinned path.
- `--env-file <path>` defaults to `~/.wanda/.env` for standalone installs (or the repository `.env` inside a source checkout); `--log-file <path>` overrides the macOS log path (use it for both install and logs). File overrides support absolute paths, paths relative to your terminal directory, and `~/...`. `-n` / `--lines <n>` defaults to 50 and accepts 1–1000.
- Every service command accepts `--dry-run`: no writes or service-manager/journal calls. Install still validates the build and configuration; doctor/install may execute the selected Node's read-only `--version` probe. Doctor dry-run skips the selected backend probe and defers the service query.

```sh
wanda install --label com.example.wanda --node /path/to/persistent/node --dry-run
wanda status --label com.example.wanda
```

`doctor` is read-only and works before building: it checks the selected Node, the profile's `agy >= 1.5.15`, `claude >= 2.1.346`, `codex >= 0.177.3` or `pi >= 1.8.0`, build artifact, dotenv configuration and permissions, workspace/state isolation, existing state permissions, and service configuration/status. It does not create the workspace, contact Telegram, or verify account login. `[FAIL]` returns exit code 1; only `[OK]`/`[WARN]` returns 0. Missing/unloaded services and overly broad file permissions are warnings, so it can be used before installation.

Credentials remain exclusively in `.env`, referenced with `--env-file=...`, never embedded in service files. External command errors/output are not echoed verbatim: status shows only a summary, and logs retain only known structured bot events (time/event/PID/count/attempt), suppressing all other text and fields. Probes and manager commands use a minimal environment without credentials or `NODE_OPTIONS`.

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
