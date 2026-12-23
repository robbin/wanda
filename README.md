<div align="center">
  <a href="https://wandabot.app/">
    <img src="./site/favicon.svg" width="68" alt="Wanda logo" />
  </a>
  <h1>Wanda</h1>
  <p>
    <a href="https://github.com/robbin/wanda/actions/workflows/ci.yml"><img src="https://github.com/robbin/wanda/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
    <a href="https://github.com/robbin/wanda/releases/latest"><img src="https://img.shields.io/github/v/release/robbin/wanda" alt="Latest Release" /></a>
    <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License" /></a>
    <img src="https://img.shields.io/badge/node-%3E%3D24-339933.svg" alt="Node.js >= 24" />
  </p>
  <p>
    <a href="https://wandabot.app/">wandabot.app</a> ·
    English | <a href="./README.zh-CN.md">简体中文</a>
  </p>
  <p>
    <a href="./docs/PHILOSOPHY.md">Design Philosophy</a> ·
    <a href="./docs/channels.md">Channels &amp; Clients</a> ·
    <a href="./docs/memory-architecture.md">Memory Architecture</a> ·
    <a href="./docs/permissions.md">Permissions &amp; Safety</a> ·
    <a href="./docs/usage-guide.md">Usage Guide</a> ·
    <a href="./docs/TODO.md">Roadmap</a> ·
    <a href="./docs/reference.md">Detailed Reference</a>
  </p>
</div>

<p align="center">
  <a href="https://wandabot.app/">
    <img src="./site/og-image.png" alt="Wanda — Own your AI brain. Keep your data assets forever." width="100%" />
  </a>
</p>

A lightweight, local Personal Bot hub built to capture and compound what matters most in the agent era: your personal data assets—preferences, long-term memory, self-evolving skills, redacted and bounded searchable conversation archives (not complete raw tool logs or full attachment contents), isolated credentials, recurring schedules, and your personal knowledge base.

Wanda's three design goals:

1. Radically Simple: Ruthlessly restrained in scope. Only what truly matters.
2. Blazing Fast: Lightning-fast recall, no matter how much your personal data grows.
3. Effortlessly Intuitive: Fits your intuition. Just talk naturally and get things done.

Wanda does not spend energy building UI/UX or reinventing an agent loop. It sits cleanly in the middle—powered by the official Google Antigravity CLI (`agy acp`, default), Claude Code (`claude -p`), Codex CLI (`codex app-server --stdio`), or Pi Agent (`pi --mode rpc`), selected per profile—so your local filesystem brain stays durable, editable, and portable even as models, CLIs, and frontends evolve.

## Architecture

```text
Agent loop (agy / claude / codex / pi)  <--->  Personal Bot Hub (Wanda)  <--->  UI / Entry (Telegram / Paseo)

Telegram (Bot Mode)             <-- long polling -->  Wanda (~/.wanda)     <-- ACP / Claude JSONL / Codex NDJSON / Pi RPC -->  agy / claude / codex / pi
Paseo (agy bots · Agent Mode)   <-- stdio ACP    -->  wanda acp-proxy      <-- stdio ACP                   -->  Official agy CLI
Paseo (claude / codex / pi)     <-- hook plugin  -->  paseo-wanda-brain    <-- wanda CLI                   -->  Wanda (~/.wanda)
```

- Top layer (Bot Mode & Agent Mode in their lanes): Telegram for mobile check-ins, proactive pushes, and parallel private threads (Bot Mode); Paseo for focused per-task desktop sessions (Agent Mode)—both sharing one brain.
- Bottom layer (`agy` / `claude` / `codex` / `pi`): model auth, subscriptions, tool execution, MCP, and general skills stay in native local agent CLIs—zero LLM SDKs inside Wanda.
- Middle layer (Wanda): only two production dependencies (`grammy` and `zod`), no public server or reverse proxy, neatly isolated under `~/.wanda/`:

```text
~/.wanda/
├── app/            # Standalone runtime (dist + minimal production dependencies)
├── bin/wanda       # CLI launcher (symlinked into ~/.local/bin/wanda)
├── .env            # Credentials and config (0600, isolated from workspace)
├── state/          # Protected bridge state (state.json, cron-*, skill-*, 0700)
├── workspace/      # Default brain (BOT.md, MEMORY.md, history/, schedules.json, .agents/skills/)
├── shared/         # Optional cross-bot shared base (read-only USER.md and shared skills/)
└── bots/           # Optional named bots: <name>/.env, state/, workspace/
```

Wanda focuses on Telegram (Bot Mode) and Paseo (Agent Mode), without building a multi-platform chat gateway or an in-process channel plugin framework. Third parties can build independent integrations using the headless `wanda/core` entry point—supplying their own transport, interaction layer, scheduling, and explicit `channel` / `channelInstructions` / `CORE_UPLOAD_DIR_NAME` options—or connect any stdio ACP client via `wanda acp-proxy`. Issues and PRs addressing general-purpose gaps in `wanda/core` are welcome. See the [Channel & Client Integration Guide](./docs/channels.md) for the full map.

Read [docs/PHILOSOPHY.md](./docs/PHILOSOPHY.md) for the full design philosophy, compounding-asset rationale, and strict scope boundaries.

## Core Capabilities

- Native subscription reuse & chat UX: live progress updates, Telegram-friendly Markdown & adaptive table rendering, automatic message splitting, lightweight emoji reactions & inbound sticker awareness, in-flight steering, reply/forward context, album/short-message batching, interactive tool approvals and elicitation forms, and automatic trilingual localization (English, Simplified Chinese, Traditional Chinese). ([Details](./docs/reference.md#replies-forwards--batching))
- Private topics & file delivery: zero-config Telegram Threaded Mode isolation per topic, 10MB image/file uploads, and safe `[[send-file: ...]]` / `/send` delivery up to 50MB with strict path allowlists and opt-in `wanda-fs` pre-write snapshots. ([Topics](./docs/reference.md#private-topics-threaded-mode) · [Files](./docs/reference.md#agent-file-delivery))
- Four-layer memory & SQLite FTS5 history recall: four-layer personal asset boundaries (`shared/USER.md`, frozen `BOT.md` + 16 KiB `MEMORY.md`, active/dormant `memory/<topic>.md` with sleep/wake/merge, and `KNOWLEDGE_ROOT`) loaded with L0–L2 three-tier progressive disclosure and atomic pre-write backups; redacted monthly `history/YYYY-MM.jsonl` stays the plain-text source of truth while a private rebuildable SQLite FTS5 cache powers instant `wanda-brain` MCP recall and compact `/history` Q&A cards, paired with topic-aware anti-entropy `/review` proposals. ([Architecture](./docs/memory-architecture.md) · [Details](./docs/reference.md#long-term-memory-and-local-history))
- Native knowledge base & LLM Wiki tools: optionally mount `KNOWLEDGE_ROOT` for five millisecond local MCP primitives (`knowledge_overview`, `knowledge_search` via `rg`, `knowledge_links`, `knowledge_health`, `knowledge_capture`), zero-token `/note` capture, and silent weekly vault audits. ([Usage Guide](./docs/usage-guide.md) · [Details](./docs/reference.md#long-term-memory-and-local-history))
- Self-evolving skill lifecycle: proposal-first Bot skills under `.agents/skills/`, supporting `scripts/` and `references/`, usage telemetry, read-only `/skills audit`, one-tap approvals, and multi-file snapshot rollback. ([Details](./docs/reference.md#skill-manager))
- Cron & Heartbeat: ask Wanda to create, edit or delete a job in Telegram. In `default`, confirm the change once. Valid edits to `schedules.json` take effect directly according to `enabled`. Use `/cron` to inspect, enable, disable, run or cancel jobs. Jobs support `preflight` filters, delivery retries and replies to broadcasts. `/cron model` picks a bot-wide subscription model and effort on the same provider. [Details](./docs/reference.md#scheduled-tasks-and-heartbeat)
- Paseo / ACP shared brain (Agent Mode): one-command `wanda paseo sync --all --install-plugin --reload` integration—`agy` bots run via `wanda acp-proxy` (automatically using named `better-paseo-antigravity` slots when installed, or generic ACP otherwise), while Claude Code, Codex and Pi Agent bots share the single bundled [`paseo-wanda-brain`](./plugins/paseo-wanda-brain/README.md) hook plugin so desktop and Telegram sessions share `BOT.md`, `MEMORY.md`, skills, and history without Telegram credentials. ([Paseo Setup Guide](./docs/paseo.md) · [Templates](./templates/paseo/paseo.config.providers.example.json))

## Quick Start

### Requirements

- Always-on macOS or Linux machine with Node.js >= 24 (`pnpm` is only needed for source development)
- Authenticated local backend: official Google Antigravity CLI (`agy >= 1.5.15`, default), Pi Agent (`pi >= 1.8.0`), Claude Code (`claude >= 2.1.346`) or Codex CLI (`codex >= 0.177.3`)
- Telegram account

### 1. Prepare Your Telegram Bot Token and User ID

Wanda requires both a Bot Token and an allowlisted numeric User ID before it can start:

1. Open `@BotFather` in Telegram, send `/newbot`, and follow the prompts to copy your Bot Token.
   - Optional: enable Threaded Mode for your bot in `@BotFather` if you want private-chat topics.
2. Open `@userinfobot` in Telegram and send any message to get your numeric User ID (multiple allowed users can be comma-separated).

### 2. Install into `~/.wanda` (Recommended)

Install the standalone runtime and `wanda` CLI with a single command (or run `bash install.sh --local .` from a local clone):

```sh
curl -fsSL https://raw.githubusercontent.com/robbin/wanda/main/install.sh | bash
```

If `wanda` is not found in your shell afterward, add `~/.local/bin` to your `PATH` (for example in `~/.zshrc` or `~/.bashrc`):

```sh
export PATH="$HOME/.local/bin:$PATH"
```

### 3. Configure Bot Token and User ID

Run `wanda init` and enter your `TELEGRAM_BOT_TOKEN` and `TELEGRAM_ALLOWED_USER_IDS` when prompted:

```sh
wanda init
```

You can also edit `~/.wanda/.env` (`chmod 600`) directly—at minimum, set:

```dotenv
TELEGRAM_BOT_TOKEN=123456789:AA...
TELEGRAM_ALLOWED_USER_IDS=123456789
```

If the selected CLI is installed outside standard system paths, set `AGY_BINARY`, `PI_BINARY`, `CLAUDE_BINARY` or `CODEX_BINARY` in `~/.wanda/.env` to its persistent absolute path so background services can locate it.

To select Pi for this profile:

```dotenv
AGENT_BACKEND=pi
PI_BINARY=pi
PI_MODEL=
PI_THINKING=
PI_APPROVAL_MODE=default
```

Authenticate in Pi locally first. `PI_MODEL` optionally selects `provider/modelId`; `PI_THINKING` accepts `off|minimal|low|medium|high|xhigh|max` (empty uses Pi defaults). `/model` selects Pi providers/models; `/provider` explains this instead of offering Gemini fallback. `/status` identifies the backend. Pi sessions are stored under `dirname(STATE_FILE)/pi-sessions`, never mixed with agy sessions.

Pi loads a thin, dependency-free approval/MCP extension via `-e`, preserving native extensions and `builtin:mcp`. All four backends share one `/mode` switch: `default` (guardrails), `auto` (full access), or `plan` (read-only). These checks are not an OS sandbox. See the [permission guide](./docs/permissions.md) and [backend reference](./docs/reference.md#local-agent-backends).

For Claude Code, sign in locally with Pro/Max OAuth (`claude auth login`) or configure API credentials / `apiKeyHelper`, then set these values for the bot:

```dotenv
AGENT_BACKEND=claude
CLAUDE_BINARY=claude
CLAUDE_MODEL=
CLAUDE_EFFORT=
CLAUDE_APPROVAL_MODE=default
```

Blank model and effort use CLI defaults. Use `/queue` instead of steering. Claude Cron defaults to read-only; see [configuration and isolation limits](./docs/reference.md#claude-code).

For Codex, run `codex login` on the host, then set these values for the bot:

```dotenv
AGENT_BACKEND=codex
CODEX_BINARY=codex
CODEX_MODEL=
CODEX_EFFORT=
CODEX_APPROVAL_MODE=default
```

Blank model and effort use CLI defaults. `/mode auto` disables approval and sandboxing. Codex Cron defaults to read-only. Both `mode: "full"` and legacy `mode: "auto"` grant unattended full access, but scheduled agents cannot change schedules.

### 4. Verify and Start

```sh
# Check Node >= 24, selected agy >= 1.5.15 / Pi >= 1.8.0 / Claude Code >= 2.1.346 / Codex >= 0.177.3, config and isolation
wanda doctor

# Option A: test in the foreground first
wanda run

# Option B: install and start the background user service (launchd / systemd --user)
wanda install
wanda status
```

Open your bot in Telegram private chat and send `/help` or `/status` to verify the connection.

### 5. Upgrading

```sh
# Update the shared runtime in place, preserving all config & data, and rolling-restart running bots
wanda update

# Verify health and service status (add --all for multi-bot setups)
wanda doctor
wanda status
```

- When needed: run `wanda install` (or `wanda -p <name> install` per bot) if a release updates the service definition, your local Node.js path changed, or no background service is installed yet. If you use Paseo desktop integration and the bundled plugin was updated, also run `wanda paseo sync --all --install-plugin --reload`.
- Useful options: `wanda update --no-restart` (skip restarts), `wanda update --version v2.1.0` (pin a release tag), `wanda update --local .` (update from a local source checkout).

### Multiple Bots (Shared Base + Active Roster)

Each bot runs an independent Node process with its own credentials, brain, state and user service, while sharing the installed runtime and `~/.wanda/shared/` (read-only `USER.md` and shared `skills/`, with precedence `bot > shared > knowledge`; disable with `SHARED_CONTEXT_ENABLED=false`). When two or more configured bots exist, Wanda automatically injects a compact read-only bots roster derived from each bot's `BOT.md` summary (0 bytes for single-bot installs; disable independently with `ROSTER_ENABLED=false`).

```sh
wanda bot create writing            # Hidden credential prompts; scaffolds BOT.md & shared/ (alias: profile)
wanda -p writing doctor
wanda -p writing install
wanda bot list --json               # Shows status and BOT.md one-line role summary
wanda status --all
wanda doctor --all                  # Also checks conflicts across bots
wanda -p writing acp-proxy acp      # Desktop sessions share this bot's brain
```

`-p`/`--profile` (or `-b`/`--bot`) overrides `WANDA_PROFILE`/`WANDA_BOT`; no selector preserves single-Bot behavior, while `-p default` explicitly selects `~/.wanda/.env`. Named bots live in `~/.wanda/bots/<name>/` (a non-destructive `[WARN]` is emitted if a legacy `profiles/` directory is present). `wanda update` preserves `bots/` and `shared/` and rolls restarts only across bots running before the update (`--no-restart` skips restarts). Shared updates reject explicit `-p` / `--profile` and ignore ambient `WANDA_PROFILE`. Removal requires confirmation: `wanda bot remove writing --yes`; installed services must first be uninstalled or explicitly removed with `--force`.

Processes under the same OS user are not filesystem sandboxes. Profiles can share `KNOWLEDGE_ROOT` and select knowledge skills with `KNOWLEDGE_SKILLS`: empty preserves all existing behavior; `NONE` hides knowledge skills only; a comma-separated allowlist selects up to 50 names. Bot-private skills remain available. Use `BOT.md` and `knowledge_search scope` for role focus, not `DOMAIN_PATHS`.

`wanda doctor --all --quiet-if-clean` prints only `[[NO_NOTIFY]]` when healthy. Three fatal failures within five minutes open a persistent restart circuit; inspect `doctor` / `logs`, then use `start`, `restart`, `install`, or foreground `run` to reset it. See the [multi-profile reference](./docs/reference.md#multi-profile).

### Development from Source

```sh
git clone https://github.com/robbin/wanda.git
cd wanda
pnpm install --frozen-lockfile
cp .env.example .env && chmod 600 .env
# Edit .env and fill in TELEGRAM_BOT_TOKEN and TELEGRAM_ALLOWED_USER_IDS
pnpm build && pnpm start    # or `pnpm dev`
```

## Commands

### Telegram Slash Commands

| Command | Arguments | Summary |
| --- | --- | --- |
| `/new` | `[force] [path]` | Start a clean session inheriting model/effort/mode preferences |
| `/model`, `/effort`, `/mode` | `[value]` | Switch model, thinking level, or execution mode (`default`, `auto`, `plan`) |
| `/sessions`, `/resume` | `[all]` / `<# or ID>` | Browse recent sessions and resume one |
| `/cancel` | | Cancel the active turn; queued tasks are retained and paused |
| `/queue` | `<message> / list / del <n> / clear / resume` | Explicit in-memory queue (10 max); idle messages start immediately |
| `/btw` | `<question>` | Independent read-only quick ask (120s), BOT.md + MEMORY.md + bounded recent main-session reference, no history archive |
| `/bg` | `<task> / list / cancel <id or all>` | Independent background task with its own approval/cancel cards and artifact delivery |
| `/cwd` | `[path \| reset]` | View, change, or reset the default working directory for future sessions |
| `/status`, `/usage`, `/compact` | `[--skip-flush] [instructions]` | Inspect backend/context, query agy quota, Codex limits, Claude session usage and available subscription limits, or Pi active-session tokens/estimated cost (not quota), or compact |
| `/topic` | `[new/rename] <name>` / `delete [force]` | Manage Telegram private-chat topics (Threaded Mode) |
| `/send` | `<path> [\| caption]` | Fetch a local file or media (up to 50MB) without interrupting a turn |
| `/commands` | | List native commands advertised by the active session (e.g. `/swarm`, `/plan`) |
| `/memory`, `/history`, `/review` | `[subcommand]` | Inspect `MEMORY.md`, search local archives, or review/approve memory proposals |
| `/skills` | `[audit \| name \| draft \| use \| proposals \| history \| rollback]` | Browse, invoke, propose, approve, audit, or roll back Bot & optional `KNOWLEDGE_ROOT` skills; eligible skills also register in Telegram's `/` menu as direct `/<skill> [task]` shortcuts |
| `/cron` | `[show \| on \| off \| run \| cancel \| model]` | Inspect and control schedules or set the shared model |
| `/help` | | Show command help |

Sending plain text while a turn is running steers the active task. Use `/queue` for follow-ups instead: successful turns drain FIFO; cancellation, errors, tool-loop aborts and disconnects pause the queue. `/new`, `/resume`, deletion, provider switching and restart clear it. A running queue blocks idle hibernation; a paused one does not.

`/compact` first runs a thin memory-save turn when the session has context. Cancellation or failure stops the entire flow. `--skip-flush` (alias `--no-flush`) bypasses this step; both backends reject compaction during an active turn. `TOOL_LOOP_GUARD_ENABLED=true` warns after three consecutive identical tool calls and aborts after five, including Cron and side tasks.

`/btw` and `/bg` follow the active provider and inherit cwd/model/effort without steering the main turn. Limits: 2/4 quick asks per chat/globally, 3/6 background tasks. `/bg` inherits approval mode, records `origin: background` in history, and defaults to a 20-minute timeout (`BG_TIMEOUT_SECONDS=1200`, range 1–86400). Background approvals and cancellation affect only that task; `/cancel` remains foreground-only. Switching the frontend provider does not redirect background approvals or cancellation. `/btw` always uses `plan`. Both tasks verify their mode before sending the prompt. Read-only mode is a backend tool policy, not an OS sandbox.

Idle session processes automatically hibernate after `SESSION_IDLE_TIMEOUT_MINUTES=120` (120 minutes); set `0` to disable, or an integer from `5` to `10080`. Only awake idle time counts, excluding detected system sleep/clock jumps. Active turns, approvals/questions, buffered background output and recovery block hibernation. New messages, commands, skill drafts and memory consolidation resume the saved session and preferences; restore failures are reported, never replaced with a blank session. `/status` shows running/hibernated state without waking the session; Pi `/usage` is also read-only. No hibernation notification is sent. Limitation: the gateway cannot detect native agy background subtasks that remain completely silent beyond the threshold.

### `wanda` CLI

```sh
# Service management (launchd / systemd --user)
wanda doctor | install | status | start | stop | restart | logs -n 50 | update | uninstall

# Shared brain, Paseo & automation utilities
wanda paseo status|sync|unlink [--all] [--install-plugin] [--reload]
wanda acp-proxy acp --disable-telemetry --process-per-session
wanda -p writing acp-proxy --exec claude-agent-acp  # Any profile; install the trusted stdio ACP adapter separately
wanda brain-context [--cwd <path>] [--json]
wanda history search|scroll|sessions|append|index ...
wanda memory read|write|topics|backups|restore ...
wanda review [list|run|show <id>|approve <id>|reject <id>|reject-all]
wanda skills propose|proposals|show|approve|reject|history|rollback|audit ...
wanda mcp
```

Full environment variables, service options, and migration steps from `agy-telegram-bot` live in [docs/reference.md](./docs/reference.md).

## Documentation

| Document | Purpose |
| --- | --- |
| [docs/PHILOSOPHY.md](./docs/PHILOSOPHY.md) | Product philosophy, three-layer boundaries, and engineering tenets |
| [docs/multi-bot-philosophy.md](./docs/multi-bot-philosophy.md) | Multi-bot design trade-offs and minimalist peer-to-peer collaboration philosophy |
| [docs/channels.md](./docs/channels.md) | Bot Mode / Agent Mode integration guide and headless `wanda/core` overview |
| [docs/paseo.md](./docs/paseo.md) | One-command Paseo provider sync (`agy` + `pi` + `claude` + `codex`) and `paseo-wanda-brain` plugin setup |
| [docs/memory-architecture.md](./docs/memory-architecture.md) | Three-tier progressive disclosure memory (`USER.md` / `MEMORY.md` / `memory/<topic>.md`) and atomic backups |
| [docs/usage-guide.md](./docs/usage-guide.md) | When to use raw agent CLIs vs. Wanda, plus daily asset-compounding habits |
| [docs/permissions.md](./docs/permissions.md) | The three `/mode` settings, high-risk redlines, and circuit breakers |
| [docs/reference.md](./docs/reference.md) | Complete feature specs, environment variables, ACP proxy, and service ops |
| [docs/TODO.md](./docs/TODO.md) | Core engine roadmap, long-term backlog, and design boundaries (non-goals) |
| [docs/DONE.md](./docs/DONE.md) | Archive of delivered milestones |
| [AGENTS.md](./AGENTS.md) | Repository engineering charter for developing and contributing to Wanda |

## Security & Development

- Private-chat allowlist only; group chats and unlisted users are silently ignored.
- No OS sandbox: the underlying agent CLI runs with your local OS user permissions—always review permission prompts and scheduled task definitions carefully.
- One profile, one process separates runtime state, environment variables, credential configuration and failure blast radius; processes under the same OS user are not filesystem sandboxes.
- Manual and scheduled reviews require explicit approval and check the target version. In Telegram, `/review` opens a single diff or a numbered list; approve or reject on the detail card. The CLI uses the 8-character proposal ID. Interactive explicit instructions may authorize cooperative direct `memory_write`, protected by optimistic version checks, safety scanning and a consecutive-failure circuit breaker for single-user usability.
- Automatic review is opt-in (`REVIEW_AUTO_ENABLED=false`) and uses the selected backend. agy uses a temporary workspace, `plan`, `--sandbox`, no MCP and denied permissions. Pi disables tools, extensions, MCP, skills and context discovery, sends the prompt via stdin, and uses a minimal environment retaining `HOME` for `auth.json` without injecting arbitrary API keys. Both are defense in depth, not OS-enforced isolation.
- Offline test suite (no external network, quota usage, or real service managers):

```sh
pnpm typecheck
pnpm build
pnpm test
pnpm release:pack
```

## License

[MIT](./LICENSE)
