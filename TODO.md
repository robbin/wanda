# Wanda Roadmap (TODO)

English | [简体中文](./TODO.zh-CN.md) · [README](./README.md) · [Design Philosophy](./PHILOSOPHY.md) · [Delivered Milestones](./docs/DONE.md)

Built on Wanda's local Personal Bot hub and pluggable agent backend architecture (default `agy acp`, with `pi --mode rpc` and isolated multi-profile processes), this document tracks upcoming work. Delivered milestones are archived in [docs/DONE.md](./docs/DONE.md).

Design principle: rely on native local agent CLIs as the runtime to reuse their skills, MCP, permissions, and multi-agent orchestration; keep the gateway lightweight with zero LLM SDK dependencies, focusing on messaging channels, clean memory, async push, fault tolerance, and daily ergonomics.

## P0: Runtime Foundation & High-Frequency UX

Focused on multi-session resource efficiency, daily mobile interaction ergonomics, and personal memory/privacy boundaries.

- [ ] Idle session process hibernation & on-demand wake (Idle Session Hibernation)
  - Introduce configurable idle-timeout reaping (e.g., 30 minutes by default, disableable or tunable) for `pi --mode rpc` subprocess pools and `agy` session processes (especially with `AGY_PROCESS_PER_SESSION=true`), preventing long-lived topics/sessions from accumulating memory usage and easing `pi` pool capacity pressure (`pi_pool_full`).
  - Strict safety gates: gracefully terminate the underlying subprocess and reap its process group only when the session is idle with no active turn, no pending approvals or questions, and no unfinished background async tasks; preserve persisted session ID, working directory, model/thinking effort, and mode preferences.
  - Transparent on-demand wake: automatically respawn the process and restore context via native resume APIs (`session/load` / `session/resume` or `--session-dir`) when a hibernated session receives a new message, keeping explicit error reporting on resume failure (never silently falling back to a blank session) and surfacing active vs. hibernated state in `/status`.
- [ ] Busy-state flow control & event-stream runtime guards
  - Explicit task queueing (`/queue`): queue follow-up messages into a bounded pending queue while a session is busy (dispatched sequentially once the current turn finishes), with inspect, remove, and clear controls distinct from live `steer` interruption.
  - Side-channel quick ask (`/btw`): answer quick one-off questions in a lightweight isolated short session without interrupting an active long task or polluting its conversation context.
  - Lightweight background tasks (`/bg`): dispatch one-off work to an isolated ephemeral backend session without manually creating or cleaning up a `/topic`, pushing results and artifacts back to the originating chat/topic upon completion.
  - Pre-compaction memory flush: inject a thin one-shot reminder before `/compact` or auto-recovery continuation so the model persists or proposes key conclusions before context compaction blurs them.
  - Repeated tool-call guard: pure observer detection in the event stream (covering foreground turns and isolated Cron runs) that appends a pivot hint on the 3rd consecutive identical tool + normalized-args call and aborts with a user notice on the 5th to stop quota-burning loops.
- [ ] Permission approval relief (tiered policy, rule-based allowlists & circuit breaker; read-only auto-allow for `wanda-brain` already delivered)
  - Add configurable lightweight tiered policies at the permission-forwarding layer (`agy` `session/request_permission` and `pi` extension hooks) to bridge the gap between tapping Allow constantly in `default`/`accept-edits` and over-permissive `auto`.
  - Clear allowlist boundaries: read-only access to Bot-owned assets (`BOT.md`, `MEMORY.md`, skills, and session dirs) may auto-allow only for plain-word commands with no pipes, redirects, variable expansion, or wildcards; destructive deletes, force-pushes, sensitive config writes, and outbound actions still require explicit human approval even in relaxed modes.
  - Support session-scoped temporary approval for similar safe operations plus a consecutive-denial circuit breaker (after 3 consecutive denials in a session, attach a hard-stop instruction in the tool result asking the model to pause and consult the user without busting prompt cache); remain transparent about boundaries rather than pretending to be an OS sandbox.
- [ ] Mobile micro-interaction polish
  - Quick failure-recovery buttons: on upstream 503/429 or unexpected aborts, clearly distinguish user-initiated `/cancel` from upstream silent aborts; keep no silent auto-replay, and provide context-bound, one-shot, expiring "Resend" and "Switch model & retry" buttons with an explicit possible-duplicate warning whenever file writes or command executions were already observed in the turn.
  - Workspace directory bookmarks: configure frequently used directory bookmarks so `/cwd` offers inline buttons instead of typing long paths on mobile.
  - Optional reply metadata footer (`/footer`): toggleable compact footer on final replies showing elapsed time, active model/thinking effort, and context usage ratio.
- [ ] Topic/project memory (`memory/<topic>.md`) & memory snapshot rollback ledger
  - Keep a disciplined three-layer plain-text split without adding `USER.md`: `BOT.md` (human-maintained core profile, stable preferences, global rules) + `MEMORY.md` (16 KiB cross-context facts) + `workspace/memory/<topic>.md` (confirmed project/domain notes with a minimal index and optional `· until YYYY-MM-DD` expiry, loaded on demand by directory, topic binding, or explicit mention without duplicating repo docs or inflating every-turn budgets, with manual lock support).
  - Maintain a protected rollback ledger (`memory-ledger.json`) in `state/` outside the workspace recording pre-change snapshots of `MEMORY.md` and topic notes, supporting `/memory history` and digest-bound one-shot rollback for both interactive `memory_write` and `/review` approvals.
  - User-quote citation check in `/review`: distinguish user utterances from assistant claims, flagging proposed numbers, paths, or URLs that appear only in assistant inference without backing in user messages or prior memory.
- [ ] Session-level privacy mode
  - Support `/new --private` (and topic-level toggles) to exclude a session from `history/`, `/review`, and skill-capture nudges so the user decides what compounds into personal assets.
  - Document boundaries honestly: Wanda privacy mode governs only Wanda's own asset layer and does not prevent underlying CLIs, Telegram, or model providers from retaining logs.

## P1: Proactive Assistant, Attention Governance & Asset Safety

Moving from a passive chat bridge to proactive follow-through, unified attention governance, and reversible local asset changes.

- [ ] Frictionless lightweight reminders
  - Distinguish plain-text reminders (zero tool calls, no agent spawned, zero external side effects, delivers reminder text only) from privileged isolated Cron jobs.
  - Generate a one-tap confirmation card directly from natural language (showing trigger time, timezone, target chat/topic, and text), removing the friction of editing `schedules.json` and two-step command review.
  - Preserve existing security redlines: any scheduled job involving agent execution, tool calls, or `preflight` scripts still requires full 64-char SHA-256 digest review and approval.
- [ ] Proactive notification governance (quiet hours, digests & rate limits)
  - Put notification gates in place before expanding event triggers and cross-bot proactivity, answering whether a change is worth interrupting the user right now.
  - Support timezone-aware quiet hours (distinguishing "run normally, defer digest" from "run only during active hours"), urgent allowlist exceptions, coalescing repeated updates from the same job, hourly proactive caps, and optional morning/evening digests.
- [ ] Cross-session, restart-resilient durable tasks & goals (Durable Tasks / Goals)
  - Maintain a minimal protected persistence ledger (carrying forward the mid-term working memory layer) for multi-hour/multi-day active todos, milestones, and waiting items (status, next action, due/follow-up time, related paths, source messages, delivery receipts), archiving on completion so 16 KiB `MEMORY.md` stays lean.
  - Extend state transitions to support `running -> waiting_for_user -> reply received -> resume`, integrated with `/inbox` without keeping live agent processes pinned indefinitely; explicitly separate "record commitment / allow reminder / allow autonomous execution" authorizations.
  - Unify time-based (Cron), event-based (zero-LLM-cost keyword + Chinese substring Standing Intents with expiry, cooldown, trigger caps, and explicit cancel), and goal-based tracking (optional shell-free acceptance scripts reusing `preflight`, with Heartbeat auditing overdue or stalled items).
- [ ] Unified "needs your attention" inbox (`/inbox`)
  - Aggregate cross-topic, cross-profile items awaiting user input via Telegram `/inbox` and `wanda inbox`: pending questions, pending approvals (memory/skills/Cron/permissions), auth/manual-intervention blocks, failed tasks awaiting decisions, and unread completed async results.
  - Link each item back to its originating topic and context with mark-done, snooze, and jump-back actions—without building a custom UI or pretending expired permission prompts survive restarts.
- [ ] File & artifact index + selective forgetting
  - Artifact index: maintain a bounded plain-text `artifacts.json` in `state/` cataloging explicitly saved inputs and formal deliverables (title, original local path, type, timestamp, task/project, source session, supersedes pointer) for cross-session lookup and `/send` re-delivery; files stay in place, temp files are excluded, no cloud-drive clone.
  - Selective forgetting (`wanda forget`): preview and delete by session, time window + keywords, or memory/topic entries, writing lineage suppression rules into `state/forgotten.json` so future `/review`, `/history`, and searches skip forgotten items instead of re-extracting them.
- [ ] Task-level checkpoints & one-tap undo for designated workspaces
  - Scoped to `KNOWLEDGE_ROOT` and explicitly designated allowlisted directories (not whole-machine backups): create an isolated shadow Git snapshot before task edits without touching any existing `.git` in the target directory.
  - Support inspecting per-task diffs and restoring single files or entire tasks; detect subsequent manual edits via pre/post content hashes and refuse silent overwrites on conflict.

## P2: Event-Driven Triggers, Cross-Bot Collaboration & Ops Baseline

Unlocking external event triggers, cross-profile shared skills, heterogeneous multi-bot delegation, and long-term observability/quality baselines.

- [ ] Controlled external event trigger entry (Event / Webhook Trigger)
  - Provide a controlled local event entry (`wanda trigger` CLI, loopback HTTP webhook, or Unix socket) complementing Cron polling for incoming emails, PR/CI events, local directory or long-job changes, and remote host alerts.
  - Security model: trusted sender/source allowlist, isolated session per event, no history backfill, read-only by default with no silent egress, never exposed directly to the public internet; includes pre-filtering, dedupe, throttling, cooldowns, unified provenance syntax, and `untrusted` history tainting (blocked from direct promotion to long-term memory).
- [ ] Cross-profile shared skill library & local forks (Multi-profile follow-up)
  - Introduce `~/.wanda/shared/skills/` cleanly separated from each profile's private `.agents/skills/`; mature general skills can be promoted to content-addressed shared versions upon user approval.
  - Other profiles opt in and pin shared versions, reviewing diffs before upgrading on upstream updates; supports profile-specific local forks while displaying skill provenance and local drift.
- [ ] Cross-bot messaging & heterogeneous task delegation (Relay / Mailbox)
  - Reuse `wanda trigger` or a lightweight protected envelope protocol to route messages, delegate tasks, and return receipts across local profiles and remote host nodes so bots bound to different agents/models (e.g., `agy`/Gemini and `pi`/GPT/DeepSeek) collaborate by specialty.
  - Collaboration safety & ergonomics: enforce hop limits (anti-loop) and bounded timeouts, unified provenance framing (`[From source · type · privilege]` with anti-spoofing escaping) and `untrusted` tainting, zero privilege bypass (target bot's own permissions and allowlists always apply), fan-out/fan-in barriers for parallel subtasks (waking the coordinator once all finish while letting user messages cut in immediately), automatic fallback receipts if a sub-bot forgets to report back, and cascading cancellation (remembering user-cancelled intent so failed receipts never trigger automatic retries or re-delegation).
- [ ] Cross-bot shared resource queueing (paired with Multi-profile / Relay)
  - Lightweight exclusive resource declarations for Wanda-scheduled collaborative tasks (e.g., local Chrome CDP browser, shared knowledge subdirectories, or specific files)—explicitly not an OS-level global file lock.
  - Automatically queues conflicting tasks, displays the current holder to the user, and resumes queued work in order once the holder completes or cancels.
- [ ] Long-term observability, lightweight `/stats` panel & unattended usage budgets
  - Collect bounded, redacted local metrics (`0600`) across profiles, Cron jobs, channels (Telegram/Paseo), topics, and skills covering run counts, latency, success rates, and error categories.
  - Proactive braking (unattended budgets): per-profile/per-job daily/monthly caps on automated runs, cumulative runtime, and (where backend-supported) tokens/estimated cost; exceeding caps pauses only automated unattended runs while keeping interactive user chat unrestricted (explicitly admission control, not a hard upstream billing cutoff).
  - Read-only, zero-token `/stats [7d|30d|all]` and `wanda stats` CLI summarizing personal asset size (`MEMORY.md` usage, topic notes, active/idle skills, archive size, pending proposals, `/inbox` count), channel/topic activity, and Cron/budget status without interrupting running turns.
  - Add `wanda cron runs <id>` for per-job recent execution traces, skip reasons, delivery states, and latency distributions without building a heavy health-monitoring suite.
- [ ] Behavioral regression benchmark (Golden Set, anytime)
  - Curate 20–30 redacted real conversation slices covering high-regression areas (memory extraction boundaries, in-place skill revision, sensitive-path blocks, boundary refusals) for offline ACP replay before changing prompts or templates, preventing silent prompt regressions behind green unit tests without building a heavy eval platform.

## Backlog (Unscheduled)

Re-evaluate based on real usage and data volume; not currently scheduled:

- [ ] Claude Code local agent backend integration (e.g., `AGENT_BACKEND=claude`): alongside `agy` and `pi`, this would cover virtually all mainstream model subscription plans; deferred to Backlog for now since Claude Code is not currently in active personal use.
- [ ] History search & lightweight semantic recall upgrades (including former P2 Phase 5 derived SQLite trigram cache, session-level summary index, or lightweight local semantic recall once archive volume warrants it).
- [ ] Forking a session from a specific message (e.g., `/topic fork`; leverage native backend fork when supported, without disguising summary reconstruction as an exact fork).
- [ ] Model-blind credential vault (local secret store whose plaintext is never exposed to models).
- [ ] Complex multi-field form interactions (URL, numeric, boolean controls).
- [ ] Lightweight extensibility surface (declarative allowlisted lifecycle hooks `hooks.json` or bidirectional local Unix socket RPC) if real automation needs emerge.

## Non-Goals (Design Boundaries)

To preserve Wanda's lightweight, controllable, zero-bloat single-user focus, the following are explicitly out of scope:

- Inbound voice transcription and optional voice replies: native mobile dictation is already fast and accurate; no extra ASR/TTS pipeline in the bot.
- Generic LLM API gateway and cross-upstream automatic failover: Wanda embeds no LLM SDKs, takes over no OAuth/API proxying, and never silently falls back across engines mid-session; multi-model choice comes naturally via per-profile native agent CLIs (`agy`/`pi`).
- Heavy system diagnostics and built-in backup/migration frameworks: `~/.wanda` is intentionally simple enough that occasional backup or migration can be handled directly via an agent session.
- Kitchen-sink multi-platform chat adapters and multi-user collaboration boards: focused on single-user Telegram private chat + Paseo/ACP shared-brain entry points.
