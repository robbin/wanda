# Wanda Layered Memory Architecture & Progressive Disclosure Guide

English | [简体中文](./memory-architecture.zh-CN.md) · [Back to README](../README.md) · [Usage Guide](./usage-guide.md) · [Detailed Reference](./reference.md)

Wanda's memory architecture stays strictly plain-text: long-term memory uses no vector database, no separate index database that can drift out of sync, and zero LLM SDK dependencies. Every durable memory asset lives as readable Markdown on local disk and loads through a three-tier progressive disclosure pipeline mirroring Wanda's Skills architecture (conversation archives likewise keep redacted monthly JSONL as the sole plain-text source of truth, accelerated only by a private, rebuildable SQLite FTS5 search cache).

## 1. Four-Layer Boundaries (No Duplicate Sources of Truth)

| Layer | Location | Loading & Budget | What Belongs Here | What Stays Out |
| --- | --- | --- | --- | --- |
| Shared User Base | `~/.wanda/shared/USER.md` | L0 always-on (read-only, 8 KiB) | Cross-bot user identity, universal style/delivery preferences, shared host environment | Per-bot persona, single-project details |
| Core Long-Term Memory | `workspace/MEMORY.md` | L0 always-on (16 KiB) | High-signal cross-task facts, preferences, and key decisions for this bot | Project-specific minutiae, copied doc bodies, OTPs/receipt IDs |
| Topic / Project Memory | `workspace/memory/<topic>.md` | L1 minimal index (2 KiB) + L2 on-demand body (16 KiB/file, auto-load cap 8 KiB) | Active context for a specific project, client, course, or domain (goals, contacts, pitfalls, pointers) | Repository `AGENTS.md` rules, full vault articles |
| Knowledge Vault & Repo Docs | `<KNOWLEDGE_ROOT>` / repo `AGENTS.md` | Tool search & on-demand read | Finished notes, structured references, deliverables, and codebase rules | Ephemeral chat state |

In one sentence: the knowledge vault holds reference material and finished outputs; `memory/<topic>.md` holds the working context your bot needs while collaborating with you on that project. Whenever an authoritative note or repo `AGENTS.md` already exists, store a concise path pointer instead of duplicating content.

## 2. Three-Tier Progressive Disclosure (L0 → L1 → L2)

Wanda builds the first instruction snapshot on a new session’s first ordinary message. The snapshot stays frozen between confirmed compactions so later turns can reuse the Prompt Cache. After compaction, the next eligible message gets a fresh, full L0/L1 snapshot: channel instructions, safety rules, the files below (including anything Memory Flush just saved to `MEMORY.md`) and the applicable topic, skill and knowledge indexes. Pending skill changes are announced alongside it.

- Telegram and `wanda/core` refresh after a successful manual `/compact` or an explicit automatic compaction event from Pi, Claude or Codex. A drop in token usage is not a signal. Explicit `/resume` alone does not refresh the snapshot.
- `wanda acp-proxy` only refreshes after forwarding a manual `/compact` and receiving a successful `end_turn` response. This state is local to the proxy process; loading or resuming a session does not trigger injection.

### L0: Always-On Frozen Context

- Shared base: `~/.wanda/shared/USER.md` (zero bytes when absent or comment-only template).
- Bot persona: `workspace/BOT.md` (identity, voice, domain boundaries, up to 32 KiB; may override role-specific tone in `USER.md`, never system safety boundaries).
- Active Bots Roster: dynamically derived from each bot's `BOT.md` opening summary when multiple bots exist (up to 2 KiB; zero bytes on single-bot setups).
- Core memory: `workspace/MEMORY.md` (up to 16 KiB).

### L1: Minimal Topic Index

Each snapshot lists up to 32 topics in a 2 KiB index, e.g. `memory/wanda.md (2026-01-02) — Wanda releases`. File modification time (mtime) approximates activity: newest first, then slug for ties. Dates are UTC. No topics means no index.

To check for new topics or avoid duplicates mid-session, call the read-only `memory_list` tool with no arguments or run `wanda memory topics`. Both list up to 256 recent topics without bodies. The first line serves as the summary; flagged notes show `[unsafe reference omitted]`.

Sleeping topics in `memory/.dormant/` are excluded from the index, automatic loading and Review. Discover them with `memory_list({includeDormant:true})` and read with `memory_read({topic:"wanda",dormant:true})`. A sleeping slug is reserved: active reads, writes and restores return `topic_dormant`. Native backups remain inspectable. If both locations exist, resolve the conflict manually.

For explicit owner actions, `wanda/core` exposes `listDormantTopics`, `memorySleepTopic` and `memoryWakeTopic` (moves require the current version). `memoryMergeTopics` validates both active versions under one lock, backs up each nonempty original and publishes the reviewed text before deleting or sleeping the source. This is not a two-file transaction: on `partial: true`, inspect both files and the returned `targetVersion` and backup IDs before recovery. Never retry automatically on `stopRetry`.

### L2: On-demand reading

Mention `memory/wanda.md` explicitly in the message that triggers the initial or post-compaction injection to preload the body (up to two files, 8 KiB each). Later, call `memory_read` with `topic: "wanda"` for the latest version. A directory, forum thread or keyword alone never triggers preloading.

## 3. Topic files

Each `workspace/memory/<topic>.md` is plain Markdown with a separate 16 KiB budget. Use up to 48 lowercase letters, digits, hyphens and underscores, starting with a letter or digit.

```markdown
# Wanda releases
- Check the offline tests before publishing (as of 2026-06-01; source: release checklist).
```

Keep a date and searchable clue for tracing the original discussion with `session_search`, rather than copying a whole document.

## 4. Creating and maintaining topics

Read the current version with `memory_read` before making exact edits with `memory_write`. For a new note, the version is `missing`. On conflict, reread and review. Direct requests can update memory during a chat. Reviews only propose changes to existing topics and require approval.

A successful `memory_write` that leaves a topic above 4 KiB returns `hint: "topic_growing_large"`. This is advice, not a new limit: keep the current stage, key decisions and pointers in the topic. Store detailed references separately, for example in a configured knowledge base. Wanda does not move or delete anything in response to the hint. It never applies to `MEMORY.md`.

If exact text is missing or matches more than once, the tool can suggest up to five redacted excerpts. Treat them as references, not replacements. They omit line numbers because redaction and pending batch edits can shift lines.

Check older files when upgrading: metadata is now ordinary text, not migrated automatically. Move the title to the first line. Old `locked` fields, read-only file modes, bindings and file-level expiry are not application-level protections. Keep notes you do not want the agent to edit outside managed memory.

## 5. Anti-Entropy Hygiene & Lightweight Pre-Write Backups

### `/review` Anti-Entropy (`MEMORY.md` & `memory/<topic>.md`)

- Time semantics: mutable snapshots carry `(as of YYYY-MM-DD)`; time-bounded items carry an end-of-line `· until YYYY-MM-DD` suffix.
- `/review` proposes removing expired lines ending in `· until YYYY-MM-DD`, skipping fenced examples, ambiguous lines and oversized or safety-flagged topics. Scanning alone costs no model quota. Rejection suppresses the same operation on the same file for 30 days (up to 500 recent fingerprints).
- Pointer over copy, coordinated `batch` cleanup for retired/migrated entities, blocking transient OTPs/receipt IDs, and non-blocking `assistantOnlyTokens` warnings for references appearing only in assistant replies.

### Atomic Pre-Write Plain-Text Backups & Safe Restore

Before replacing any existing non-empty `MEMORY.md` or `memory/<topic>.md` (including approved `/review` proposals), Wanda atomically publishes a `0600` plain-text snapshot (temp file + `fsync` + `rename` + directory `fsync`, checking the target file and cooperative lock before committing) inside strictly private (`0700`) protected `dirname(STATE_FILE)/memory-backups/` outside the workspace:

- Retention: keeps the latest 10 snapshots per target and 100 total, pruning old entries when snapshots are created.
- CLI commands:

```sh
wanda memory topics                         # list topic files and first-line summaries
wanda memory backups [--topic <slug>]       # list pre-write snapshots (newest first)
wanda memory restore <backup-id>            # read-only preview (checks target path, scan, 16 KiB budget)
wanda memory restore <backup-id> --yes      # apply restore (creates a pre-restore snapshot when target differs)
```

Reading or restoring a snapshot checks its SHA-256 prefix; mismatches block restore.
