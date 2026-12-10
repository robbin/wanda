# Wanda Delivered Milestones (DONE)

English | [简体中文](./DONE.zh-CN.md) · [README](../README.md) · [Design Philosophy](../PHILOSOPHY.md) · [Roadmap](../TODO.md)

This document archives delivered milestones for Wanda. For upcoming work, see [TODO.md](../TODO.md).

Formerly `agy-telegram-bot`, now renamed to Wanda with standalone `~/.wanda` installation and a `pnpm`-free `wanda` CLI.

## P0: Stability & Core Experience

- [x] Background async tasks and out-of-turn push notifications
  - Proactively pushes asynchronous results from long-running background tasks to Telegram instead of requiring another user message to surface output.
- [x] Outbound file and media delivery (Agent -> Telegram)
  - Sends locally generated artifacts directly to Telegram rather than returning only paths; dispatches by type (`sendPhoto` for images, `sendDocument` for documents/PDFs, `sendAudio` for audio).
  - Strictly enforces path allowlists (`ALLOWED_CWD_ROOTS`) and sensitive-file blocking to prevent leaking credentials or out-of-workspace files.
- [x] Upstream fault tolerance and opt-in silent auto-recovery
  - Opt-in SSE silent auto-recovery (disabled by default to avoid interrupting valid long thinking at high effort): after crossing the silence threshold and passing safety gates (no foreground tools, no pending approvals/questions, no unfinished background tasks), interrupts and resumes with exponential backoff without replaying the user prompt, tripping immediately on zero progress.
  - Improves messaging and observability for upstream errors such as 503 overload, distinguishing upstream retry/overload from local gateway failures and guiding safe retries or model switches when side-effect-free.
- [x] Native slash commands and multi-agent collaboration polish
  - End-to-end verification of native command passthrough announced via `available_commands_update` (such as `/swarm` and `/teamwork`).
  - Refined plain-text progress summaries during multi-agent collaboration to avoid spam or silent stalls.

## P1: Lean Personal Bot Core

- [x] Reply-to and forwarded message context
  - Preserves quoted text from reply-to messages and origin metadata from forwarded messages for the agent, matching mobile chat habits.
- [x] Photo album batching and rapid-message coalescing
  - Merges multi-photo Telegram albums sharing a `media_group_id` and coalesces rapid consecutive messages within a short window (1–2 seconds).
- [x] Deployment and operations scripts
  - Added macOS `launchd` and Linux `systemd` install, uninstall, restart, and `doctor` self-check scripts covering stable Node paths, `agy` versions, `.env` permissions, logs, and service status.
- [x] Telegram-friendly Markdown and adaptive table rendering
  - Renders common Markdown (headings, bold/italic, strikethrough, blockquotes, safe links, fenced/inline code) to Telegram HTML with plain-text fallback on entity errors.
  - Adaptively downgrades Markdown tables into compact single-line lists, aligned monospace code blocks, or grouped card lists for narrow mobile screens within Telegram's 4096-character limit.
- [x] First-turn channel protocol injection and `BOT.md` rules
  - Automatically injects the Telegram channel and `[[send-file: ...]]` delivery protocol plus an optional frozen snapshot of `<DEFAULT_CWD>/BOT.md` on the first regular message of a new session, applying across `/cwd`.
  - Consolidated `SOUL.md` persona and rules into `BOT.md` (32 KiB cap, reusing outbound path allowlists, sensitive-path blocks, and safe-open checks). Skipped on explicit `/resume`, native commands, `/compact`, and auto-recovery continuations.
- [x] Telegram Private-Chat Topics (Threaded Mode)
  - Zero-config isolation per `chatId:threadId` for sessions, working directories, preferences, input batching, output queues, menus/approvals/questions, and progress/async outputs; main chat retains original keys, state remains version 1, no group mode.
  - New topics inherit only language and model/thinking/mode from the main chat while resetting directory to `DEFAULT_CWD`; persistence and concurrency checks prevent cross-topic session collisions.
  - `/topic` create/rename/delete with `getMe` hot refresh; `/status` shows mode and thread. Service messages are silently ignored, first-turn protocol and `BOT.md` are injected independently, deleted topics stop delivery without falling back to the main chat, and `topic_not_found` is whitelisted in logs.
  - `/topic delete [force]` confirms Telegram deletion first, then cancels active work (`force`), closes ACP, drops queues/menus, and atomically deletes state; failed normal deletes preserve local state, while already-missing topics clean up leftovers. Empty topics create no state, emit no extra notice, and release session bindings for other topics to resume.
  - Covered with offline isolation/mutex/delete-failure/empty-topic/delayed-I/O tests and bilingual docs.
- [x] Lightweight long-term memory and history archive search
  - Shared `<DEFAULT_CWD>/MEMORY.md` across directories and topics with a 16 KiB frozen first-turn injection and graceful truncation, 256 KiB hard read cap, control-character sanitization, and reference-data framing; cleanly separated from `BOT.md`, viewable read-only via `/memory`.
  - Appends redacted `history/YYYY-MM.jsonl` monthly archives preserving normal URLs, stripping outbound directives, recording raw inputs plus completed/partial/async replies, and excluding injected templates, slash commands, and auto-recovery; configurable disable and preserved on topic deletion.
  - Local `/history` keyword/bounded-regex search with month filters, cross-topic attribution, and neighborhood previews; capped at 24 files / 20 MiB and 8 default hits, zero DB dependencies, never spawns ACP or invalidates silent recovery.
  - Configurable context watermarks (default 75%/90%, 0 disables) with per-level dedupe and drop reset; offers a 30-minute session/topic-bound "Organize memory" button after final replies with atomic idle checks before guiding `/compact` or `/new`.
  - Covered with offline boundary, redaction, budget, mounting, watermark, and button-race tests plus bilingual docs.
- [x] Self-maintained skills (Skill Manager)
  - Safely seeds `<DEFAULT_CWD>/.agents/skills/skill-manager/SKILL.md` on startup (`AUTO_SEED_SKILL_MANAGER=false` disables); exclusive create without overwriting manual edits, rejecting symlinks, out-of-bounds, and sensitive paths, logging only `skill_seed_failed` on error.
  - Defines clear boundaries between `BOT.md` (persona/rules), `MEMORY.md` (facts/preferences), and skills (reusable workflows), including frontmatter conventions, reuse criteria, and explicit confirmation; watermark organization suggests draft names only and prompts `/new` after saving.
  - Bilingual read-only `/skills [name]` (50-item list, 32 KiB soft cap, 128 KiB hard read cap) without spawning ACP, mutating state, or invalidating recovery; cross-cwd first turn injects only a 30-item / 4 KiB reference index while the default directory relies on native discovery.
  - Covered with offline seeding, parsing, path/inode race, budget, frozen-snapshot, and Telegram read-only tests plus bilingual docs.
- [x] Scheduled tasks and proactive outreach (Cron / Heartbeat)
  - Zero-dependency 5-field Cron / IANA timezones, `everyMinutes`, and one-shot `at`; 15-second polling, persisted per-minute dedupe, no sleep-catchup bursts, 5-minute grace window for `at`, 1–3 concurrency with FIFO queueing, re-entrancy guards, cancellation, and graceful shutdown.
  - Strict schema, allowlist, and path/symlink/inode protection for `<DEFAULT_CWD>/schedules.json` (128 KiB / 50-job cap, atomic toggle); separate `cron-state.json` with atomic persistence and read-only degradation on corruption without altering chat `state.json` version 1.
  - Runs in isolated ephemeral ACP sessions defaulting to `full` (underlying `auto`, preferring `allow_once` with `allow_always` fallback); other modes deny approvals, all modes deny interactive questions, bounded cleanup on timeout/cancel, isolated from normal recovery and async output.
  - Bilingual local `/cron` management (`show/approve/on/off/run/cancel`) without flushing pending inputs; global pause preserves manual runs. Delivers Markdown/tables/files in order to target chats/topics without falling back on deleted topics, archives successful output as `scheduled`, and silences exact `[[NO_NOTIFY]]` Heartbeat runs without archiving.
  - First-turn protocol requires full plan and explicit confirmation before schedule mutations; covered with closed-loop logs, ops allowlists, bilingual docs, and offline security/scheduling/isolation/UI tests.
- [x] Security & correctness hardening wave 1 (H1/H2/M4/M5/M7/M8/M9/M10/L1/L2)
  - New/modified schedules require reviewing the redacted definition via `/cron show <id>` and approving with a 10-minute chat/message/digest-bound one-shot button or `/cron approve <id> <digest>` carrying the full 64-char SHA-256 digest; rejects short prefixes, missing digests, post-review edits, or corrupt/unwritable state; `full` mode explicitly warns of unattended approval.
  - Unified protected state paths, hardlink rejection, chunked read budgets, full parent-directory chain validation on uploads, exclusive temp files with `fsync` and atomic replacement for service configs, and escaped-quote redaction.
  - `at` completion binds timestamp values; DST fallback preserves all slots from the past 3 hours (up to 240 per job); Vixie semantics for DOM/DOW wildcard lists/steps; immediate orphan ID pruning in `cron-state` with a 512 KiB read/write cap that halts overwrites instead of silently truncating.
  - Pre-reserves late-cleanup slots before `session/new` (256 combined pending + late cap, rejecting new requests instead of evicting old records); closes all orphan sessions after cancellation; background tool state decoupled from text buffers with a 512-entry fail-closed cap.
  - End-to-end Telegram shutdown signal with a 5-second `dispose` deadline; outbound backpressure (64 per chat / 512 global) dropping best-effort intermediates and rejecting normal overflow; all 7 combined counterexamples covered by offline regressions.
  - Bilingual approval UI, closed-loop logging, and zero new npm dependencies.
- [x] Paseo / generic ACP shared-brain proxy (`dist/acp-proxy.js`)
  - Zero-Telegram-dependency transparent stdio ACP proxy compatible with official `agy` (`--version`, `-p /usage --output-format json`, and `acp` contracts), pairing with `better-paseo-antigravity-custom` for a shared brain with isolated sessions.
  - Dedicated `channel: "acp"` protocol injecting `BOT.md`, `MEMORY.md`, cross-cwd skill index, and history search guidance only on the first regular message of a new session (excluding Telegram file/Cron instructions; skipped on `session/load`, slash commands, and `[System Auto-Recovery]`).
  - Bidirectional redacted logging to shared `history/YYYY-MM.jsonl` (default `chatKey: "paseo"`, `partial` on cancel/error); strips Telegram credentials from subprocess env, routes proxy logs strictly to `stderr`, and reaps POSIX process groups on exit/signals.
  - Covered with 28 offline regression tests and bilingual docs.

## P2: Multi-Scenario Expansion

- [x] Memory governance & history search upgrade (Phases 1–4 delivered; optional Phase 5 moved to Backlog; see [memory-design.md](./memory-design.md))
  - [x] Phase 1: Prompt discipline (declarative facts, three-tier retention routing, transient failure boundaries, search-history-first), `session/resume` tracking in `AcpProxy`, and `history/YYYY-MM.jsonl` schema v2 (stable event IDs, trusted `origin` classification, cooperative append, and truncated-tail diagnostics).
  - [x] Phase 2: Shared read-only history search core (four query shapes, stable anchor scrolling, message time windows, bucketed `scheduled` downranking), `wanda history` CLI, and thin read-only `wanda mcp` (verified live on `agy`).
  - [x] Phase 3: Cooperative write protection for single free-form `MEMORY.md` (`version` hash optimistic concurrency, exact unique edits, 16 KiB UTF-8 budget, atomic replacement, auxiliary safety scan, and per-session circuit breaker).
  - [x] Phase 4: Channel-agnostic one-shot human review runner (`wanda review` / Telegram trigger) and Pending Proposal approval loop.
- [x] Self-maintaining skills & learning loop upgrade
  - [x] Step 1: In-place revision of existing skills on correction (used skill -> similar skill -> new skill last; revise old lines instead of stacking patches or duplicating into `MEMORY.md`; dedupe before writing; read-only drift warning for older `skill-manager` templates) plus prompt and MCP schema growth-budget baseline tests.
  - [x] Step 2: In-session skill capture preserving real `agy` tool context, explicit Telegram skill invocation (`/skills use`), and one-shot lightweight notice after skill directory changes without busting prompt cache or requiring `/new`.
  - [x] Step 3: Structured skill proposals and one-tap Telegram approval (`wanda skills propose/proposals/show/approve/reject`, `skill-proposals.json` + `skills.lock` cooperative locking and atomic writes, `[[skill-proposal: <id>]]` bilingual diff cards with digest-bound one-shot approval buttons, `skill-manager` v4 template and v1/v2/v3 drift detection; zero new deps or MCP tools).
  - Note: Intentionally keeps skill proposals out of offline text-only `/review` and avoids adding `skills_list` / `skill_view` MCP tools to protect tool schema budgets.
- [x] Decoupled Cron execution and delivery
  - Separates `lastExecStatus` and `lastDeliveryStatus` in backward-compatible `cron-state.json` (version 1) with `lastRunId` fencing so stale resends never overwrite newer runs.
  - Added bounded, protected `cron-deliveries.json` (`0600`/`0700`, 512 KiB FIFO cap, 64 KiB sanitized text cap preserving `[[send-file: ...]]` before truncation, 24h TTL, read-only degradation on corruption without blocking live runs).
  - Distinguishes `pending`/`failed` (up to 2 controlled auto-retries at 60s/300s) from `uncertain` (never silently replayed); added `/cron resend <id>`, `/cron discard <id>`, and `runId`-bound one-shot bilingual buttons that resend saved outputs with possible-duplicate warnings and re-validated attachment security without re-running agents or re-archiving.

## P3: Three Core Loops & Knowledge Binding

Delivered the three core loops (automatic memory review, Cron enhancements, and skill evolution lifecycle), optional knowledge workspace binding, and read-only auto-approved MCP search:

- [x] Automatic memory review & relaxed search fallback
  - [x] Opt-in periodic read-only review scheduler (`REVIEW_AUTO_ENABLED=false`, `REVIEW_AUTO_INTERVAL_MINUTES=360`, `REVIEW_AUTO_MAX_RUNS_PER_DAY=4`) consuming only new interactive history, silent when no proposals arise, daily quota capped, mutually exclusive with manual `/review run`, delivering Telegram approval cards without ever auto-writing `MEMORY.md`; prompt updated with `patch`/`remove` cleanup discipline for stale entries.
  - [x] Multi-term `AND` queries with zero hits automatically fall back to hit-count-ranked `OR` matching marked `relaxed: true` across `session_search`, `wanda history`, and Telegram `/history`.
- [x] Scheduled task & outreach enhancements
  - [x] Per-job persistent KV / cursor: auto-injected on next run; updated via standalone `[[cron-kv: {"set":{"cursor":"next"},"del":["old"]}]]` outside code fences only on success or silence; `/cron kv|kv-clear <id>` local inspection/reset (64 keys / 16 KiB per job, 256 KiB total).
  - [x] Deterministic preflight scripts & zero-cost filtering: allowlisted `preflight` scripts skip ACP silently on exit code 2, empty output, `[[NO_NOTIFY]]`, or `skip: true`; `noAgent: true` runs script-only jobs. Shell-free, minimal env, bounded timeout/output; not an OS sandbox and approval does not bind script contents.
  - [x] Conversational continuity for scheduled results: replying to Telegram broadcasts continues the thread; `mirrorToSession: true` injects a bounded redacted summary into the next turn (7-day message index, 24h / 3-item mirror cap per chat, marked untrusted reference).
  - [x] Failure-signature dedupe & quota backoff: merges identical failure alerts within 6 hours; `/cron ack <id>` silences current failure without pausing or re-approving, clearing on success/silence. Tiered global backoff for automated agent jobs on rate-limit/overload while keeping manual and script-only runs unaffected.
  - [x] Lightweight cross-job chaining: `contextFrom` reads recent successful outputs from up to 5 existing non-self jobs as read-only reference without triggering upstream runs.
  - Persistence boundaries: `cron-kv.json` (256 KiB), `cron-outputs.json` (512 KiB), and `cron-broadcasts.json` (256 KiB) under `dirname(STATE_FILE)` (`0700`/`0600`, atomic writes, never overwrite corrupt state, blocked from outbound delivery); new config fields require fresh `show`/`approve` while preserving legacy digests.
- [x] Skill self-evolution lifecycle
  - [x] Usage telemetry & decay audit: records turn usage, explicit calls, failures, and active dates in protected `skill-usage.json`; `wanda skills audit` / `/skills audit` checks idle, overlapping, broken, and high-friction skills locally with `--quiet-if-clean` (`[[NO_NOTIFY]]`) for existing schedules. Telegram sends prioritized light nudges with a 30-minute in-memory cooldown, drafting only when clicked on an idle session.
  - [x] Content-addressed snapshot & rollback ledger: every approved skill mutation writes to `dirname(STATE_FILE)/skill-ledger.json` (`0600`, 1 MiB / 100-entry FIFO with orphan blob GC, sharing `skills.lock`), supporting `wanda skills history [name]`, `wanda skills rollback <entryId> <digest>`, and Telegram digest-bound one-shot rollback buttons (strict disk hash check, rejects on conflict).
  - [x] Bundled `scripts/` and `references/` in skill proposals: optional `files` supports up to 8 file changes (≤32 KiB each) with full diff/risk/exec-bit checks, group conflict validation, and multi-file rollback; preserves single-file digest compatibility and keeps `skills.lock` on partial multi-file failure for manual inspection. Built-in `skill-manager` v5 within existing prompt budgets.
- [x] Redaction, proposal verification & documentation alignment (P3.5)
  - [x] Two-pass learning egress redaction: `redactHistory` collects non-trivial matched secrets on pass 1 and rescans by descending literal length on pass 2 to catch reformatted secret echoes.
  - [x] Anti-regression warnings for skill edits (≥120 chars or ≥20 non-ASCII chars shrinking >25%) and expanded script risk scans (`sensitive_path`, `core_config_write`) while keeping pending digests compatible.
  - [x] Local factual citation verification in `/review` (checking URLs, paths, numbers/versions/dates not seen in inputs or prior memory, up to 6 flags, plus >20% net-deletion warning on memories ≥200 bytes) and stricter Telegram approval cards (full diff for single proposal, removed blind "Approve All" button and rejected forged batch callbacks).
  - [x] Bilingual documentation alignment across `PHILOSOPHY`, `README`, and `docs/reference` clarifying archive scope, interactive `memory_write` vs. offline `/review` boundaries, same-OS-user process isolation, and defense-in-depth limits.
- [x] Optional personal knowledge workspace binding (`KNOWLEDGE_ROOT` Phase 1; see [knowledge-workspace-design.md](./knowledge-workspace-design.md))
  - [x] Zero-change backward compatibility when `KNOWLEDGE_ROOT` is unset; validates directory existence, allowlists, state/sensitive-path separation, canonicalization without auto-creating directories, and `wanda doctor` checks.
  - [x] Bot-layer mounting & `/cwd reset`: new chats, `/topic new`, and default Cron jobs stay in `DEFAULT_CWD` to keep Obsidian/Syncthing vaults clean; `/cwd reset` returns to `DEFAULT_CWD`, `/cwd` and `/status` show both directories, and Bot runtime assets remain in the private brain directory.
  - [x] Dual-layer read-only skill collaboration, direct slash commands, and Paseo dedupe: covers private and `<KNOWLEDGE_ROOT>/.agents/skills/` (private wins on collision, skips `_shared`), auto-registers eligible skills as Telegram `/` commands (`-` -> `_`) with reply-to context forwarding; Paseo `acp-proxy` keeps host `cwd` and avoids duplicating vault skills inside the vault; proposals and rollback ledger stay strictly in the private directory.
- [x] Read-only auto-approval for `wanda-brain` & `knowledge_search`
  - [x] Exact `allow_once` auto-approval in `SessionManager.permission()` for `memory_read`, `session_search`, and `knowledge_search` after matching `call_mcp_tool` metadata and `args` (never falls back to `allow_always`); `memory_write`, disabled features, other servers, or malformed fields fail closed to approval cards; `acp-proxy` stays pure passthrough.
  - [x] Conditional `knowledge_search` MCP tool registered only when `KNOWLEDGE_ROOT` is set (minimal env allowlist without `PATH` or credentials; 4 tools stay within 3500-byte `tools/list` budget); two-step `rg` path ∪ content prescan with bounded Node fallback, `O_NOFOLLOW`, symlink/hardlink/sensitive-path defense, binary early-stop, full redaction, `scope`/`includeArchive`/`limit`/`sort`/`updatedAt`, and a 7 KiB compact inline budget.

## P4: Multi-Profile Foundation & Pluggable Agent Backends

- [x] Multi-profile Step 1 foundation (one profile, one isolated Node process; [design & acceptance contract](./multi-profile-design.md))
  - [x] Shared `~/.wanda/app` with root-level `.env`, `state/`, `workspace/` for the default profile and `profiles/<name>/` (`0700` dir, `0600` `.env`, reserved-name/symlink/`O_NOFOLLOW` checks, no overwrite) for named profiles.
  - [x] Isolated `launchd` / `systemd --user` services, logs, credentials, memory, sessions, approvals, Cron, and Gemini API profiles while preserving legacy single-bot service naming and source `.env` precedence; not a filesystem sandbox under the same OS user.
  - [x] `wanda profile create/list/remove`, global `-p` / `--profile` / `WANDA_PROFILE` routing across service/foreground/brain CLI/ACP proxy; MCP never reads dotenv. Deletion confirms and gates on installed services (`--force` uninstalls first), removing only the profile directory without touching external knowledge workspaces.
  - [x] Sequential `status|start|stop|restart|doctor --all` skipping uninstalled services and continuing on failures with summary; `doctor` flags duplicate token digests, overlapping state/workspace dirs, duplicate labels, and anomalous entries while allowing shared `KNOWLEDGE_ROOT`, with unified output redaction.
  - [x] `wanda update` detects running profiles before updating and rolling-restarts only those profiles (`--no-restart` supported); installer preserves `profiles/`; covered with offline regressions and bilingual docs.
- [x] Multi-profile Step 2: knowledge skill subsets & ops resilience ([design contract](./multi-profile-step2-design.md))
  - [x] `KNOWLEDGE_SKILLS` (unset = no change, `NONE`, or allowlist up to 50 skill names) filters knowledge-workspace skills across menus, direct commands, cross-cwd index, audit, and status summaries, with `doctor` warnings for missing names and zero MCP schema growth. Directory focus stays in `BOT.md` and `knowledge_search scope` (no `DOMAIN_PATHS`).
  - [x] `wanda doctor --quiet-if-clean` across single profile, `--all`, and aliases, emitting `[[NO_NOTIFY]]` only when zero WARN/FAIL and exit code 0.
  - [x] Fatal crash circuit breaker (3 fatal errors in 5 minutes, resets after 5 stable minutes) with protected atomic state, no-overwrite on corruption, `doctor`/`status` alerts, manual recovery, and aligned `launchd`/`systemd` restart policies.
  - [x] `(pid, start_time)` process fingerprinting across child cleanup and cooperative locks to prevent PID-reuse mis-kills while preserving orphan worker reaping; offline regressions and bilingual docs included.
- [x] Pluggable local agent backend abstraction & Pi Agent adapter (Steps 1–2 delivered; [design contract](./agent-backend-design.md))
  - [x] Extracted generic local `AgentBackend` interface from `AcpClient` with 100% backward-compatible `agy` default and per-profile `AGENT_BACKEND=agy|pi` selection (zero LLM SDK dependencies).
  - [x] Explicit backend capability matrix (`steer`, interactive approval passthrough, `compact`, image input, native session resume) with backend-bound session IDs (never silently degrades to a blank session on resume failure), three-state `steer` semantics, and paired synthetic tool results when skipping unstarted serial tool calls.
  - [x] Added `PiRpcClient` for local `pi --mode rpc` (JSONL long-lived subprocess protocol) maintaining a lightweight `pi` subprocess pool per session/topic and ephemeral job, mapping event streams, image blocks, `steer`/`follow_up`/`abort`, model/thinking switches, `compact`, and `--session-dir` resume to Wanda's interface.
  - [x] Brain ecosystem & private skill discovery: appends a thin zero-dependency `-e` extension preserving user extensions and `builtin:mcp`; registers `wanda-brain` via internal `WANDA_PI_BRAIN_MCP` (`exposure: "direct"`); bounded pre-scan of `<defaultCwd>/.agents/skills` (4096 entries / 16 depth, `SKILL.md` ≤128 KiB, skips entire dir on symlinks/special files/sensitive or state paths/budget overflow) before passing `--skill` (omitted for ephemeral runs, no `--approve`).
  - [x] Approval & question loop: interactive `default` auto-allows recognized read-only tools, `codemode`/`tool_search`, guarded `wanda-brain` `memory_write`, normal `write`/`edit`, and non-destructive `bash`, while prompting on sensitive writes (including direct `MEMORY.md` bypasses), destructive/sensitive `bash` (once only), and unknown tools; `accept-edits` prompts all `bash` and `memory_write` (once only); `auto` allows all; `plan` allows only read-only and `codemode`/`tool_search`. Ephemeral jobs map `full` -> `auto` and deny everything (including reads) otherwise, always denying questions. Internal mode commands are hidden and rejected in normal prompts/steers; UI errors/cancels/timeouts/late replies fail closed.
  - [x] Review & usage: Pi disables tools, extensions, MCP, skills, templates, context, and dynamic discovery, passing prompts via stdin with a minimal env keeping `HOME`/`auth.json` and no injected API keys, reusing the proposal loop without borrowing `agy`. `/usage` reports active-session token/cost totals (not quota) independently of context usage; `/provider` points to `/model`; `/status` shows the active backend.
  - [x] Config & verification: `AGENT_BACKEND`, `PI_BINARY`, `PI_MODEL`, `PI_THINKING`, `PI_APPROVAL_MODE`; `doctor` probes the profile's selected CLI; 2739 offline fixture tests green plus live `pi 1.8.0` smoke verification alongside full `agy` regressions.

## P5: Runtime Foundation & High-Frequency UX

- [x] Idle session process hibernation & on-demand wake (Idle Session Hibernation)
  - [x] Configurable awake-only idle reaping: added `SESSION_IDLE_TIMEOUT_MINUTES` (default 120 minutes, `0` disables, valid range `5–10080`) covering both `pi --mode rpc` subprocess pools and `agy` session processes (including `AGY_PROCESS_PER_SESSION=true`); accumulates only awake tick intervals while skipping detected system sleep/clock jumps; read-only `/status`, Pi `/usage`, `/sessions`, and isolated Cron runs neither wake sessions nor reset idle timers, with `readOnlyInFlight` preserving `switchProvider` mutual exclusion.
  - [x] Strict safety gates & lossless silent hibernation: double-checks all gates before and after control-queue admission (no active turn, pending approvals/questions, pending or active `asyncOutput`, active stall recovery, `instructionsInFlight`, or stopping/switching); preserves persisted session ID, working directory, backend/provider ownership, saved model/thinking/mode preferences, and `handoffPending`; uses bounded close with `resetOnTimeout: false` (never tripping a global `agy` reset); logs `session_hibernated` silently without Telegram notifications and documents the boundary that fully silent native `agy` background subtasks cannot be detected.
  - [x] Transparent on-demand wake & status surfacing: regular messages, attachments, commands, `/skills draft`, skill-nudge cards, and memory-consolidation cards (including direct triggers after restart) resume the bound session and replay preferences with explicit error reporting on failure (never silently creating a blank session); `outboundBaseCwd` preserves owned session cwd while hibernated; bilingual `/status` displays running/hibernated state and hides stale foreign-backend cwds; verified with 2866 green offline tests and live `agy acp --process-per-session` smoke checks.
