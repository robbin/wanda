# Wanda Layered Memory Architecture & Progressive Disclosure Guide

English | [简体中文](./memory-architecture.zh-CN.md) · [Back to README](../README.md) · [Usage Guide](./usage-guide.md) · [Detailed Reference](./reference.md)

Wanda's memory architecture stays strictly plain-text: no vector database, no separate index database that can drift out of sync, and zero LLM SDK dependencies. Every durable asset lives as readable Markdown on local disk and loads through a three-tier progressive disclosure pipeline mirroring Wanda's Skills architecture.

## 1. Four-Layer Boundaries (No Duplicate Sources of Truth)

| Layer | Location | Loading & Budget | What Belongs Here | What Stays Out |
| --- | --- | --- | --- | --- |
| Shared User Base | `~/.wanda/shared/USER.md` | L0 always-on (read-only, 8 KiB) | Cross-bot user identity, universal style/delivery preferences, shared host environment | Per-bot persona, single-project details |
| Core Long-Term Memory | `workspace/MEMORY.md` | L0 always-on (16 KiB) | High-signal cross-task facts, preferences, and key decisions for this bot | Project-specific minutiae, copied doc bodies, OTPs/receipt IDs |
| Topic / Project Memory | `workspace/memory/<topic>.md` | L1 minimal index (2 KiB) + L2 on-demand body (16 KiB/file, auto-load cap 8 KiB) | Active context for a specific project, client, course, or domain (goals, contacts, pitfalls, pointers) | Repository `AGENTS.md` rules, full vault articles |
| Knowledge Vault & Repo Docs | `<KNOWLEDGE_ROOT>` / repo `AGENTS.md` | Tool search & on-demand read | Finished notes, structured references, deliverables, and codebase rules | Ephemeral chat state |

In one sentence: the knowledge vault holds reference material and finished outputs; `memory/<topic>.md` holds the working context your bot needs while collaborating with you on that project. Whenever an authoritative note or repo `AGENTS.md` already exists, store a concise path pointer instead of duplicating content.

## 2. Three-Tier Progressive Disclosure (L0 → L1 → L2)

On the first ordinary message of a new session (`/new` or a new ACP session), Wanda assembles a frozen instruction snapshot so subsequent turns hit Prompt Cache:

### L0: Always-On Frozen Context

- Shared base: `~/.wanda/shared/USER.md` (zero bytes when absent or comment-only template).
- Bot persona: `workspace/BOT.md` (identity, voice, domain boundaries, up to 32 KiB; may override role-specific tone in `USER.md`, never system safety boundaries).
- Active Bots Roster: dynamically derived from each bot's `BOT.md` opening summary when multiple bots exist (up to 2 KiB; zero bytes on single-bot setups).
- Core memory: `workspace/MEMORY.md` (up to 16 KiB).

### L1: Minimal Topic Index

- Injected only when `workspace/memory/` contains valid `.md` topic notes; literally zero extra bytes are injected when `memory/` is absent.
- Scans the directory directly at session start (no external index file) and renders a compact list (up to 32 entries / 2 KiB, with `[… N more topics omitted]` when truncated):
  `- wanda: Wanda personal AI hub project [cwd-bound, until 2026-12-31]`
- Costs only a few hundred bytes while letting the agent see every topic pocket and call `memory_read({ topic })` on demand whenever relevant.

### L2: On-Demand Body Preloading

Without vector embeddings, Wanda deterministically preloads up to 2 matching non-expired topic bodies (capped at 8 KiB each on auto-load, separate from `MEMORY.md`'s 16 KiB budget; full 16 KiB text is always available via `memory_read({ topic })`):

1. Explicit mention (highest priority): first user message mentions `memory/<slug>.md` (resolved directly even beyond the 32-entry index cap).
2. Topic binding: Telegram Threaded Mode `threadId` matches `topics` (or `threads`) in frontmatter.
3. Working directory binding: session `cwd` equals or is inside a bound `cwd` declared in frontmatter (validated within `ALLOWED_CWD_ROOTS` and outside sensitive/protected paths).

Expired topics (`until < today`) remain visible in the L1 index marked `expired YYYY-MM-DD`, but are skipped during L2 auto-loading so stale projects do not waste context.

## 3. Topic File Format (`workspace/memory/<topic>.md`)

Filenames must use lowercase ASCII slugs (`a-z`, `0-9`, `-`, `_`, max 48 characters, e.g. `wanda.md`, `client-acme.md`).

An optional lightweight `---` frontmatter header is supported (up to 40 lines / 4 KiB, zero YAML library dependency; line-1 `---` is reserved as a frontmatter opener):

```markdown
---
summary: Wanda personal AI hub context
cwd: ~/Code/Wanda
topics: 42, 88
until: 2026-12-31
locked: false
---

- Default backend is agy acp with pi --mode rpc available (as of 2026-12-11)
- Sync docs/reference.md and site/ copy before releases
```

Fields:

- `summary` (optional): one-line L1 index summary; defaults to the first non-empty heading or line.
- `cwd` (optional): comma-separated bound working directories (absolute or `~/...`).
- `topics` / `threads` (optional): comma-separated numeric Telegram `threadId` values.
- `until` (optional): `YYYY-MM-DD` expiry date (also recognized from an inline `· until YYYY-MM-DD` suffix on the opening heading).
- `locked` (optional): setting `locked: true` (or making the file read-only via `chmod 400`) rejects all cooperative writes and restores with `locked` and `stopRetry: true`; unlock manually on disk. Unclosed, oversized (>40 lines / 4 KiB), empty-`locked`, or conflicting-`locked` frontmatter fails closed as locked.

## 4. Topic Memory Lifecycle: Create, Update, Lock, Delete

- Create & update:
  - Interactive chat: ask the bot to record a note into topic `wanda`; it calls `memory_read({ topic: "wanda" })` to fetch `version` (`"missing"` for a new file) and writes exact edits via `memory_write({ topic: "wanda", expectedVersion, op, ... })`.
  - CLI: `wanda memory write '<JSON>' --topic <slug>` shares the exact same cooperative lock, optimistic SHA-256 version check, and safety scan.
  - Manual editing: edit `~/.wanda/workspace/memory/<slug>.md` (or `~/.wanda/bots/<name>/workspace/memory/<slug>.md`) in any editor; takes effect on the next new session.
- Expiry: once `until` is strictly before today, L2 auto-loading stops automatically while L1 flags `expired`; Wanda never silently deletes topic files.
- Locking: add `locked: true` or `chmod 400` to protect hand-curated project notes from overwrites.
- Deletion: Wanda never deletes topic files behind your back. When a project finishes, delete or archive the Markdown file manually, or trim entries with `memory_write` (`remove` / `patch`).

Current scope note: incremental `/review` proposals and zero-model expiry cleanup currently target core `MEMORY.md`, while `memory/<topic>.md` is maintained via `memory_read`/`memory_write`, CLI, and manual edits. Automatic `/review` routing into specific topic files is an optional future enhancement.

## 5. Anti-Entropy Hygiene & Lightweight Pre-Write Backups

### `/review` Anti-Entropy (`MEMORY.md`)

- Time semantics: mutable snapshots carry `(as of YYYY-MM-DD)`; time-bounded items carry an end-of-line `· until YYYY-MM-DD` suffix.
- Zero-model deterministic expiry cleanup: `/review run` scans end-of-line `· until YYYY-MM-DD` entries strictly before today and generates digest-bound pending `remove` proposals without invoking a model (preserving daily auto-review model quota; explicit rejections suppress that entry permanently by stable content identity).
- Pointer over copy, coordinated `batch` cleanup for retired/migrated entities, blocking transient OTPs/receipt IDs, and non-blocking `assistantOnlyTokens` warnings for references appearing only in assistant replies.

### Atomic Pre-Write Plain-Text Backups & Safe Restore

Before replacing any existing non-empty `MEMORY.md` or `memory/<topic>.md` (including approved `/review` proposals), Wanda atomically publishes a `0600` plain-text snapshot (temp file + `fsync` + `rename` + directory `fsync`, re-verifying target version and lock state before committing) inside strictly private (`0700`) protected `dirname(STATE_FILE)/memory-backups/` outside the workspace:

- Retention: keeps the latest 10 snapshots per target and 100 total, pruning oldest entries after commit.
- CLI commands:

```sh
wanda memory topics                         # list topic notes with bindings, lock and expiry status
wanda memory backups [--topic <slug>]       # list pre-write snapshots (newest first)
wanda memory restore <backup-id>            # read-only preview (checks target path, lock, scan, 16 KiB budget)
wanda memory restore <backup-id> --yes      # apply restore (creates a pre-restore snapshot when target differs)
```

Reads and restores reject empty or digest-mismatched snapshots (`corrupt_backup`) and fail closed if the backup directory permissions or ownership are unsafe.
