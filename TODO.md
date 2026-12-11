# Wanda Roadmap (TODO)

English | [简体中文](./TODO.zh-CN.md) · [README](./README.md) · [Product Philosophy](./PHILOSOPHY.md) · [Completed Milestones](./docs/DONE.md)

Building on Wanda's stable single-user AI Bot hub and native local agent backend architecture (default `agy acp`, with `pi --mode rpc` and multi-profile process isolation), this document tracks upcoming evolution items. Completed milestones are archived in [docs/DONE.md](./docs/DONE.md).

Design principle: rely on native local agent CLIs as the underlying runtime to reuse native Skills, MCP, permissions, and multi-agent orchestration; keep the gateway lightweight with zero LLM SDK dependencies, focusing on messaging channels, concise memory, async push, resilience, and everyday UX.

## P0: Runtime Foundation & High-Frequency Daily UX

Focusing on the shared multi-bot foundation, high-signal layered personal memory, everyday mobile ergonomics, and explicit privacy boundaries.

- [ ] `/review` anti-entropy upgrades, time anchors & user-quote verification (Phase 2)
  - Lightweight time semantics & expiry cleanup: adopt `(as of YYYY-MM-DD)` time anchors for mutable fact snapshots and `· until YYYY-MM-DD` expiry suffixes for time-bounded entries; scan existing memory during `/review` to proactively propose `remove` or update actions for expired `until` entries.
  - Pointer over copy: when a conversation references knowledge-vault notes, repo `AGENTS.md`, or skill files, propose storing a path pointer instead of duplicating summaries as a second source of truth.
  - Coordinated cleanup for retired/migrated entities: when new events mark a bot, tool, domain, or workflow as deleted, retired, or migrated, scan existing memory for stale references to the old entity and bundle cleanup into a single `batch` proposal.
  - Filter transient receipts & verify user quotes: forbid persisting one-off verification codes, transaction reference IDs, receipts, or unnecessary account/license IDs into long-term memory; distinguish user utterances from assistant replies and flag numbers, paths, URLs, or key facts that appear only in assistant inferences without grounding in user quotes or prior memory.
- [ ] Topic/project memory (`memory/<topic>.md`) & lightweight pre-write backups (Phase 3)
  - Extend the shared-base + `BOT.md` + `MEMORY.md` architecture with `workspace/memory/<topic>.md` (confirmed background for long-running projects, clients, courses, infrastructure, or domains, with a minimal index and optional `· until YYYY-MM-DD` expiry, loaded on demand by cwd, topic binding, or explicit mention without duplicating repo docs or crowding the 16 KiB core budget, and lockable against overwrites).
  - Lightweight change backups: before modifying `MEMORY.md` or topic notes, keep the last few plain-text snapshots under `state/` outside the workspace for quick recovery without introducing a heavy ledger mechanism.
- [ ] Mobile micro-interaction polish
  - Quick failure recovery buttons: on upstream 503/429 or unexpected aborts, clearly distinguish user-initiated `/cancel` from silent upstream aborts; never silently auto-replay—render context-bound, single-use, expiring "Resend" and "Switch model & retry" buttons, with an explicit duplicate-execution warning whenever the turn already observed side effects (file writes, shell commands).
  - Workspace directory bookmarks: configure frequently used directories so `/cwd` offers inline buttons for one-tap switching on mobile without typing long paths.
  - Optional reply metadata footer (`/footer`): toggleable compact status line at the end of final replies (latency, active model & reasoning effort, context usage).
  - Telegram album delivery for multi-image/multi-file outputs: extend outbound file delivery so grouped images (such as multi-slide previews or carousel PNGs) can be sent as a Telegram Media Group album instead of flooding chat, making mobile swipe review and iterative feedback effortless.
- [ ] Knowledge vault ergonomics (multimodal quick capture & batch-cleanup undo safety net)
  - Multimodal `/note` & `knowledge_capture`: preserve the zero-token capture path while accepting images, PDFs, and common attachments from Telegram, storing them under the inbox `assets/` subdirectory and writing a linked Markdown note card with source metadata.
  - Lightweight undo safety net for batch vault cleanup: when `<KNOWLEDGE_ROOT>` is a Git repository, offer lightweight pre-cleanup snapshot reminders or quick restore hooks before large renames or inbox triage, with zero intrusion on non-Git vaults.
- [ ] Session-level privacy mode
  - Support `/new --private` (and a per-topic toggle) that explicitly skips `history/`, `/review`, and skill-extraction prompts so the user decides what enters personal assets.
  - Honest boundary copy: clearly state that Wanda privacy mode governs Wanda's own asset layer only and does not stop underlying CLIs, Telegram, or model providers from retaining logs.
- [ ] Per-job backend, provider & model override for background/scheduled tasks
  - Allow individual `schedules.json` jobs and background tasks (`/bg`) to explicitly override the agent backend (e.g., main bot on `agy`, lightweight scheduled tasks on `pi`), provider/model (e.g., DeepSeek or other lightweight models), and reasoning effort so routine checks do not burn primary model quota.
  - Preserve the zero-LLM-SDK principle: execute in isolation via native local agent CLIs on demand with no silent mid-session cross-engine fallback; bind `backend`, `provider`, and `model` fields into `/cron show` and the 64-char SHA-256 approval digest.

## P1: Proactive Personal Assistant, Attention Governance & Lightweight Follow-ups

Evolving from passive chat bridge to zero-friction everyday reminders, minimal quiet-hours control, and lightweight cross-session follow-ups.

- [ ] Zero-friction channel for lightweight reminders
  - Distinguish plain-text scheduled reminders (no tool calls, no agent startup, zero external side effects—just delivering reminder text on time) from isolated Cron jobs with execution privileges.
  - Generate a one-tap confirmation card from natural conversation (showing fire time, timezone, delivery target, and reminder text) so lightweight reminders take effect with a single tap instead of editing `schedules.json`.
  - Keep existing security boundaries intact: any scheduled job involving agent execution, tool calls, or `preflight` scripts still requires the full 64-char SHA-256 digest approval flow.
- [ ] Proactive notification governance (quiet hours & anti-spam merging)
  - Solve "something changed, but should it interrupt the user right now?" with a minimal design rather than a heavy notification rule engine.
  - Support user-timezone quiet hours (explicitly distinguishing "run on schedule but defer delivery" vs. "only run during active hours") and coalescing consecutive updates from the same job.
- [ ] Lightweight cross-session, cross-restart task & follow-up list (Durable Tasks)
  - Maintain a minimal, protected persistent follow-up list for active tasks and pending user replies spanning hours to days that must survive `/new`, `/compact`, and restarts (status, next action, due/follow-up time, related paths, source message), archived upon completion so they never bloat the 16 KiB `MEMORY.md`.
  - Support lightweight `running → waiting_for_user → resumed` transitions integrated with `/inbox` without keeping live agent processes parked, and without building a complex conditional-trigger engine or verification-script gating.
- [ ] Unified "Needs Attention" inbox (`/inbox`)
  - Aggregate cross-topic, cross-profile items awaiting user action via Telegram `/inbox` and `wanda inbox`: unanswered questions, pending approvals (memory/skill/Cron/permissions), blocked sessions needing re-login or intervention, failed tasks awaiting decisions, and unread async deliverables.
  - Each item links back to its original topic/context and supports marking handled, snoozing, or jumping back—without building a custom UI or pretending expired permission prompts remain valid after restarts.

## P2: Cross-Bot Collaboration & Long-Term Ops Baseline

Prioritizing heterogeneous multi-bot delegation, shared resource queueing, and cross-profile shared skills, followed by long-term observability and runaway circuit breakers.

- [ ] Cross-bot messaging & heterogeneous task delegation (Relay / Mailbox)
  - Use a lightweight protected envelope protocol to route messages, delegate tasks, and return receipts across local profiles and remote host nodes so bots bound to different agents/models (e.g., `agy`/Gemini and `pi`/GPT/DeepSeek) collaborate by specialty without manual copy-paste routing.
  - Collaboration safety boundaries: enforce hop limits (anti-loop) and bounded timeouts, unified provenance framing (`[From source · type · privilege]` with anti-spoofing escaping) and `untrusted` tainting, and zero privilege bypass (the target bot's own permissions and allowlists always apply).
  - Phased ergonomics: ship basic directed delegation and receipt round-trips first; add parallel fan-out/fan-in barriers, automatic fallback receipts when a sub-bot forgets to report back, and cascading cancellation along the delegation chain as real usage warrants.
- [ ] Cross-bot shared resource queueing (paired with Multi-profile / Relay)
  - Lightweight exclusive resource declarations for Wanda-scheduled collaborative tasks (e.g., local Chrome CDP browser, shared knowledge subdirectories, or specific files)—explicitly not an OS-level global file lock.
  - Automatically queues conflicting tasks, displays the current holder to the user, and resumes queued work in order once the holder completes or cancels.
- [ ] Long-term observability, lightweight `/stats` panel & runaway circuit breakers
  - Collect bounded, redacted local metrics (`0600`) across profiles, Cron jobs, channels (Telegram/Paseo), topics, and skills covering run counts, latency, success rates, and error categories.
  - Unattended runaway circuit breaker: per-profile/per-job daily automated run caps; hitting a cap pauses only unattended runs and notifies the user while keeping interactive chat unrestricted—skipping complex usage-based billing estimates.
  - Read-only, zero-token `/stats [7d|30d|all]` and `wanda stats` CLI summarizing personal asset size (`MEMORY.md` usage, topic notes, skill distribution, archive size, pending proposals, `/inbox` count), channel/topic activity, and Cron stats without interrupting running turns.
  - Add `wanda cron runs <id>` for per-job recent execution traces, skip reasons, delivery states, and latency distributions without building a heavy health-monitoring suite.
- [ ] Knowledge-vault skill catalog & safe install workflow (Wanda Skill Catalog)
  - Build on the five directory-agnostic L1 knowledge primitives (`knowledge_search`, `knowledge_overview`, `knowledge_links`, `knowledge_health`, `knowledge_capture`) and L2 starter templates to offer a lightweight, zero-backend Git-curated skill catalog (`catalog.json` + website showcase) covering common personal-vault workflows (reading notes, weekly reviews, travel planning, personal CRM, habit logs, etc.); keep early starter templates inside the main repo's `templates/skills/` and split out a dedicated curated repo (e.g. `wanda-skills`) only once the catalog scales or opens to external PRs.
  - Add local `wanda skills templates` browsing and `wanda skills install <name>` targeting either profile-private skills or the shared `~/.wanda/shared/skills/` layer; route every install through the existing digest-bound proposal and rollback ledger (`propose -> show -> approve -> rollback`), never silently overwriting existing skills or auto-updating, with explicit risk warnings for bundled `scripts/`.
  - Keep community submissions PR-curated with automated CI checks (frontmatter validity, secret/PII lint, `<KNOWLEDGE_ROOT>/AGENTS.md` precedence rule, and script risk audit) while staying standard Markdown compatible with other native agent CLIs.

## Backlog (Unscheduled)

Re-evaluate based on real usage; not currently scheduled:

- [ ] Claude Code local agent backend integration (e.g., `AGENT_BACKEND=claude`): alongside `agy` and `pi`, this would cover virtually all mainstream model subscription plans; deferred to Backlog for now since Claude Code is not currently in active personal use.
- [ ] Controlled external event trigger entry (Event / Webhook Trigger): local event entry (`wanda trigger` CLI, loopback HTTP webhook, or Unix socket) with trusted sender allowlists, isolated per-event sessions, read-only default with no silent egress, `untrusted` tainting, and never exposed to the public internet; deferred due to low personal frequency and prompt-injection complexity.

## Non-Goals (Design Boundaries)

To preserve Wanda's lightweight, controllable, zero-bloat single-user focus, the following are explicitly out of scope:

- Inbound voice transcription and optional voice replies: native mobile dictation is already fast and accurate; no extra ASR/TTS pipeline in the bot.
- Generic LLM API gateway and cross-upstream automatic failover: Wanda embeds no LLM SDKs, takes over no OAuth/API proxying, and never silently falls back across engines mid-session; multi-model choice comes naturally via explicit per-profile or per-task native agent CLI bindings (`agy`/`pi`).
- Heavy system diagnostics, cross-process disconnect watchdogs, and built-in backup/migration frameworks: rely on `~/.wanda` simplicity and `wanda status --all` instead of building a cross-process watchdog; occasional backup or migration can be handled directly via an agent session.
- Built-in embedding/rerank vector search for the knowledge vault: keep the zero-dependency lexical search core and let the LLM issue separate synonym/bilingual follow-up queries rather than embedding vector stores or extra retrieval services.
- Automated Telegram ↔ Paseo cross-client session handoff: both clients share the same brain while staying decoupled; when moving a task from mobile to desktop, asking the bot to summarize a handoff prompt to copy over is simpler and cleaner than building automated cross-client orchestration.
- Kitchen-sink multi-platform chat adapters and multi-user collaboration boards: focused on single-user Telegram private chat + Paseo/ACP shared-brain entry points.
