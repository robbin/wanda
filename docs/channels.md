# Wanda Channel & Client Integration Guide

English | [简体中文](./channels.zh-CN.md) · [Back to README](../README.md) · [Paseo Setup](./paseo.md) · [Detailed Reference](./reference.md) · [Usage Guide](./usage-guide.md)

Wanda keeps its core focused on one durable local brain (`~/.wanda/`) while supporting two distinct working modes—Bot Mode for messaging and proactive outreach, and Agent Mode for focused desktop and editor sessions. Each mode provides a first-class built-in integration alongside a clean path for third-party channels or clients.

## Integration Matrix

| Mode | Integration Path | Target Channels / Clients | Custom Code Needed? | Core Capabilities |
| --- | --- | --- | --- | --- |
| Bot Mode (Built-in) | Native Telegram gateway | Telegram private chat & Threaded Mode topics | None (configure `.env`) | Full gateway: streaming UX, topics, Cron & proactive push, one-tap approvals & questions, `/review`, `/skills`, `/note`, file transfer, stall recovery |
| Bot Mode (Third-party) | Headless `wanda/core` SDK | WeChat, QQ, Feishu, WeCom, DingTalk, Discord, custom bridges | Yes (build channel adapter in a separate repo) | Full session, memory, skills, history, knowledge, review, and file-safety engine; caller supplies transport, approval UI, and scheduling |
| Agent Mode (Built-in) | Paseo native integration (`wanda paseo sync`) | Paseo desktop (`agy`, `pi`, `codex`, `claude`) | None (one-command sync) | Shared brain instructions, `wanda-brain` MCP, bidirectional redacted history, native Paseo UI & model discovery |
| Agent Mode (Third-party) | Standard stdio ACP (`wanda acp-proxy`) | Zed and any client supporting custom stdio ACP commands | None (config only) | Shared brain instructions, `wanda-brain` MCP, bidirectional redacted history; host owns permissions; no Cron or push |
| Agent Mode (Lightweight) | Standard stdio MCP & CLI (`wanda mcp`, `brain-context`, `history`) | Claude Code, Claude Desktop, Cursor, etc. | None for MCP tools; thin hooks for auto-injection/archiving | On-demand memory, history search, and knowledge tools (or full shared-brain lifecycle via hooks) |

## 1. Bot Mode: Messaging Channels & Proactive Outreach

Bot Mode is designed for everyday mobile/chat interaction, parallel private topics, interactive approval cards, and unattended Cron pushes.

### Native Support: Telegram

Telegram is Wanda's built-in, first-class Bot Mode channel. No adapter code is required—run `wanda init`, configure `TELEGRAM_BOT_TOKEN` and `TELEGRAM_ALLOWED_USER_IDS`, and start the local service with `wanda install`.

It supports all four native backends (`agy`, `claude`, `codex`, `pi`) and delivers the complete gateway feature set: streaming progress previews, Threaded Mode topic isolation, `/cron` scheduling and proactive broadcasts, one-tap tool approval and question forms, `/review` and `/skills` approval/rollback cards, zero-token `/note` capture, and safe `[[send-file: ...]]` / `/send` file delivery.

### Third-Party Channels via `wanda/core`

Wanda intentionally does not bundle a multi-platform chat gateway or an in-process channel plugin framework inside the core repository. To connect other messaging platforms—such as WeChat, QQ, Feishu, WeCom, DingTalk, or Discord—build an independent channel project that imports Wanda's headless runtime entry point:

```ts
import {
  loadCoreRuntimeConfig,
  createSessionClient,
  StateStore,
  SessionManager,
  ReviewService,
  knowledgeCapture,
  prepareOutboundFile,
  saveUpload,
  runGuardedRuntime,
  CORE_UPLOAD_DIR_NAME,
} from "wanda/core";
```

This pattern has already been validated in practice: building a standalone WeChat channel on top of `wanda/core` without forking Wanda works cleanly.

What `wanda/core` provides:

- Process & config primitives: `loadCoreRuntimeConfig`, `resolveRuntimeBotRouting`, `runGuardedRuntime`, `RestartGuard`, `acquireInstanceLock`, `registerSecret` / `redactSecrets`.
- Session & backend orchestration: `createSessionClient`, `StateStore`, `SessionManager`, `singleCardOptions`, `turnText` / `rawTurnText`, `encodeChatKey` / `parseChatKey`.
- Brain assets & file safety: `loadLongTermMemory`, `inspectMemoryHealth`, `listMemoryBackups`, `inspectMemoryBackup`, `queryHistory`, `ReviewService` / `autoReview`, `seedSkillManager`, `knowledgeCapture`, `saveUpload`, `prepareOutboundFile`, `extractOutboundFiles`.

Optional Cron integration:

- `SessionManagerOptions.cronTools` defaults to `"none"`. With Brain MCP enabled, opt in using `cronTools: "readonly"` for `cron_list` or `"full"` to add `cron_upsert` and `cron_delete`. Provide a nonempty `allowedIds: Set<number>` of permitted destinations. For new jobs, supply a trusted `cronDestination: { chatId, threadId? }` if appropriate. Do not derive it from model output or pass channel credentials. `channelInstructions.includeCron` only controls guidance; it grants no access.
- The shared types are `CronTools`, `CronToolName`, `CronToolOptions` and `CronDestination`. Match `agentBackend` to the runner for correct mode defaults. `cronEnabled` reports whether automatic scheduling is active; it does not grant write access.
- `wanda/core` exports `CRON_LIST_TOOL`, `CRON_UPSERT_TOOL`, `CRON_DELETE_TOOL` and `runCronTool(options, name, args)`, with `CronHostOptions`, `CronListInput`, `CronUpsertInput`, `CronDeleteInput` and `CronToolResult`. The direct helper uses `allowedRoots` (the session option is `allowedCwdRoots`). It operates on local files, not a live scheduler. Read the file version with `cron_list` and pass it as `expectedVersion` for every write. On `file_changed`, reload and review the change.
- Hosts calling the helper directly own authorization and confirmation. With `SessionManager`, render the effective job from the approval event and accept only a one-time decision in `default`. Unattended sessions get at most read-only Cron access. Telegram opts in; the Paseo plugin, `acp-proxy` and standalone `wanda mcp` do not. Mounting these tools does not start timers or deliver messages.

What the third-party channel owns:

- Platform transport (receiving/sending messages, formatting, media upload/download).
- Channel-specific identity when constructing `SessionManager`: pass explicit `channel`, `channelInstructions`, and `CORE_UPLOAD_DIR_NAME` so session prompts never mention Telegram-only features.
- With session instructions enabled, `SessionManager` refreshes the full L0/L1 snapshot, including your channel instructions and any memory saved during the pre-compaction flush, on the next eligible message after a successful manual compaction or an explicit backend auto-compaction event. Use `compact()` for manual requests; do not infer compaction from token counts or inject a second prefix in the adapter.
- Interactive approval/question rendering and any channel-specific scheduling or delivery retries.

For channel output, use `turnText(turn, true)` during streaming or after an interrupted turn and `turnText(turn)` on completion. Do not forward raw backend data or serialize whole events. As a final safeguard, call `redactSecrets` on the assembled message before splitting, encoding, or sending it, including any channel-added text.

Use `parseAgentOutput(text)` to remove standalone proposal, file and reaction directives outside code fences. On `turn-end`, use `resolveTurnReaction(parsed, turnReactionContext(turn, origin, outcome))` rather than assembling flags manually. Only a normally completed interactive turn without tools, files, proposals, permission denials, cancellation or attempted steering can carry a reaction. Use `text` for the body and `displayText` for a text-only channel. A pure reaction leaves `text` empty. Never use a reaction as a reply to a denied permission request.

Contributing back: keep platform-specific adapters in separate repositories. If extending to another channel (such as Discord, Feishu, or WeChat) uncovers a genuine general-purpose gap in `wanda/core`, open an Issue or PR focused on the headless surface in [`src/core-runtime.ts`](../src/core-runtime.ts).

## 2. Agent Mode: Desktop Workbenches, IDEs & ACP Clients

Agent Mode shares the exact same local brain (`shared/USER.md`, `BOT.md`, `MEMORY.md`, `memory/<topic>.md`, skills, `wanda-brain` MCP, and monthly redacted `history/YYYY-MM.jsonl`) with Bot Mode while keeping conversation sessions independent and never touching Telegram credentials.

### Native Support: Paseo

Paseo is Wanda's first-class Agent Mode client, with one-command provisioning across all profiles:

```sh
wanda paseo sync --all --install-plugin --reload
```

Wanda automatically picks the cleanest integration for each profile's `AGENT_BACKEND`:

- Google Antigravity (`agy`) bots: install the `better-paseo-antigravity` plugin (recommended) to get hardened named provider slots (`better-paseo-antigravity-<bot>`) and quota visibility backed by `wanda -p <profile> acp-proxy acp ...`. Without that plugin, `wanda paseo sync` falls back automatically to generic Paseo `"extends": "acp"`.
- Pi Agent (`pi`), Codex (`codex`), and Claude Code (`claude`) bots: install the `paseo-wanda-brain` hook plugin (listed in the Paseo plugin marketplace as `robbin/wanda-brain`, and also bundled inside `~/.wanda/app/plugins/paseo-wanda-brain` for `--install-plugin`). Once installed, `wanda paseo sync` wires up each native Paseo provider so desktop sessions automatically inject the bot's shared brain on open and archive completed turns back to Wanda history.
- Other Paseo providers: `paseo-wanda-brain` looks up provider IDs in `~/.wanda/paseo-providers.json` regardless of backend kind. If you configure another Paseo-supported provider that accepts `appendSystemPrompt` and stdio `mcpServers`, you can manually map it to any Wanda profile in `~/.wanda/paseo-providers.json`.

See the [Paseo Integration & Plugin Setup Guide](./paseo.md) for full CLI options and manual templates.

### Third-Party ACP Clients (Zed, etc.) via `wanda acp-proxy`

Any desktop app or editor that speaks standard stdio ACP and lets you configure a custom agent command (such as Zed, or a manual `"extends": "acp"` provider in Paseo) can connect directly to a Wanda bot's shared brain through `wanda acp-proxy`—configuration only, no adapter code to write.

Option A — Wrapping an `agy` bot:

```sh
wanda -p default acp-proxy acp --disable-telemetry --process-per-session
```

Option B — Wrapping any external trusted stdio ACP adapter with any Wanda bot (`agy`, `pi`, `codex`, or `claude`):

```sh
# Profile selects the brain; --exec selects the external stdio ACP executable
wanda -p writing acp-proxy --exec claude-agent-acp
wanda -p coding acp-proxy --exec codex-acp
wanda acp-proxy --env-file /absolute/path/to/brain.env --exec /path/to/adapter --stdio

# Direct Node invocation (keep -- before the script so Node 24 does not scan adapter flags)
node -- /path/to/.wanda/app/dist/acp-proxy.js --env-file /absolute/path/to/brain.env --exec /path/to/adapter
```

Key boundaries for `wanda acp-proxy`:

- What you get: shared-brain instructions on the first ordinary message of a new session (including a compact local skills index in `--exec` mode), `wanda-brain` stdio MCP mounting, and bidirectional redacted history archiving (default `chatKey` is `paseo` for `agy` mode and `acp` for `--exec` mode; override via `ACP_PROXY_SOURCE`).
- In both modes, once a manual `/compact` has been forwarded and returns `stopReason: "end_turn"` without an error, the next ordinary message gets the full updated instructions and any pending skill changes. The proxy tracks this in memory only. `session/load` and `session/resume` do not trigger injection.
- What stays outside `acp-proxy`: permissions are handled by the host client (not Wanda's Telegram approval policy); Cron jobs, proactive pushes, `/review` and `/skills` approval cards, `/note`, and session stall recovery remain in Bot Mode (`Telegram` / `wanda/core`).
- Credential isolation in `--exec` mode: the selected profile supplies only the Wanda brain and runtime routing; the external adapter inherits the calling client's environment (after Wanda sanitization), not arbitrary extra variables from the profile's `.env`. Install and authenticate the external adapter separately, and do not attach `paseo-wanda-brain` to the same provider or injection and archiving will run twice.

See [External stdio ACP adapters](./reference.md#external-stdio-acp-adapters) in the reference manual for exact argument parsing and protocol rules.

### Non-ACP Local Tools (MCP & CLI)

For local coding tools that do not speak ACP (such as Claude Code, Claude Desktop, or Cursor):

- Zero-code tool access: mount `wanda mcp` as a stdio MCP server with explicit brain environment variables (`DEFAULT_CWD`, `ALLOWED_CWD_ROOTS`, `STATE_FILE`, and optional `KNOWLEDGE_ROOT`; `wanda mcp` never reads `.env` or `-p`). This gives immediate access to memory, SQLite FTS5 history search, and knowledge base tools, though it does not auto-inject instructions or archive turns.
- Full shared-brain lifecycle via hooks: if the host tool supports lifecycle hooks, call `wanda -p <profile> brain-context --cwd <cwd> --json` on session open and `wanda -p <profile> history append --stdin --json` after each turn—the same thin pattern used by [`plugins/paseo-wanda-brain`](../plugins/paseo-wanda-brain/README.md).

## 3. Quick Decision Guide

- Need mobile chat, topic threads, Cron schedules, proactive pushes, and one-tap approval cards out of the box? Use Telegram (Bot Mode).
- Need a dedicated chat platform such as WeChat, Feishu, WeCom, DingTalk, QQ, or Discord? Build an independent bridge on `wanda/core`.
- Need a desktop multi-agent workbench with all four Wanda backends (`agy`, `pi`, `codex`, `claude`)? Use Paseo with `wanda paseo sync --all --install-plugin --reload`.
- Need to plug a Wanda brain into Zed or another stdio ACP client without writing code? Configure `wanda acp-proxy` (`acp` for `agy`, or `--exec <adapter>` for any trusted external ACP adapter).
- Only need memory, history search, and knowledge tools inside an MCP-capable IDE? Mount `wanda mcp` directly.
