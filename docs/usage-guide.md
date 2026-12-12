# Wanda Usage Boundaries & Daily Workflow Guide

English | [简体中文](./usage-guide.zh-CN.md) · [Back to README](../README.md) · [Paseo Setup](./paseo.md) · [Memory Architecture](./memory-architecture.md) · [Philosophy](../PHILOSOPHY.md) · [Roadmap](../TODO.md)

## Core Principle: Decide by Asset Compounding and Context Purity

When you have both native local agent CLIs (`agy` / `pi`) and Wanda (Telegram + Paseo shared brain) on the same machine, when should you invoke the raw agent directly, and when should you go through Wanda?

The cleanest rule is exclusion: reserve raw agent CLIs for three specific situations (~20%–30% of daily usage). For everything else—whenever an interaction touches your ongoing work or can compound your personal data assets—go through Wanda by default (~70%–80%).

## When to Use Raw Agent CLIs Directly (~20%–30%)

Using raw `agy` or `pi` is not about pinching a few kilobytes of memory tokens. It is about keeping execution context pure and preventing one-off engineering noise from diluting your personal archive:

### 1. Heads-Down Work Inside a Single Code Repository

Examples: large module refactors in an isolated git worktree, fixing dozens of unit tests, or iterative compiler/log debugging. The single source of truth is the repository and its `AGENTS.md`. Carrying personal preferences or unrelated project context adds no value here, and logging verbose debugging turns into personal `history/` only lowers recall signal later.

### 2. Tasks Requiring a True Blank-Slate Perspective

Examples: reviewing open-source documentation as a first-time reader, evaluating a proposal objectively without prior bias, or reproducing a bug in a clean environment where historical preferences could skew judgment.

### 3. One-Off Scripted Batch Processing

Examples: running `pi -p` or `agy -p` across dozens of documents for extraction, data cleaning, or automated evals. Stateless, single-turn batch jobs belong directly on the bare CLI.

## Everything Else: Default to Wanda (~70%–80%)

Outside those three cases, default to Wanda (Telegram on mobile, or Paseo via `wanda paseo`—using `wanda acp-proxy` for `agy` bots and `paseo-wanda-brain` for `pi` bots—on desktop; see [Paseo Setup Guide](./paseo.md)) so every session compounds your personal data asset:

- Daily thinking, idea exploration, decision-making, planning, and information triage;
- Cross-project coordination and work that benefits from knowing your personal habits and history;
- Any conversation you might want to search months later (automatically archived in redacted `history/YYYY-MM.jsonl`);
- Recurring workflows, skill refinement, scheduled briefings, and proactive follow-ups;
- Future heterogeneous multi-bot collaboration and strength-based task delegation.

## The Token Reality Check: Carrying Your Brain Is Cheap

A common hesitation is that loading long-term memory and skills on every Wanda session might burn too many tokens. Under Wanda's strict budgets and caching design, the fixed overhead is small:

- Hard ceilings: built-in `acp-proxy` instructions are capped at 4.5 KiB (7 KiB for Telegram), `wanda-brain` MCP tool schemas total ~2.4 KiB for the three base tools (capped under 6.5 KiB for all 8 tools when the 5 knowledge primitives are enabled via `KNOWLEDGE_ROOT`), cross-cwd skills inject only a compact index (≤ 4 KiB unbound, conditionally expanded to 12 KiB when `KNOWLEDGE_ROOT` is bound, never full skill bodies), and `MEMORY.md` is capped at 16 KiB (typically 2–6 KiB in active use).
- Frozen first-turn snapshot for prompt caching: total overhead per new session is roughly 3,000–8,000 tokens—under 1% of modern long context windows. Because Wanda freezes the first-turn snapshot and never mutates it mid-session, subsequent turns hit prompt cache at a fraction of base cost.
- Net token savings: real token burn comes from reading huge files, noisy tool logs, and multi-turn retries. Avoiding even one or two rounds of re-explaining your setup or repeating a known pitfall saves far more than the initial snapshot costs.

## Actively Compounding Your Assets Without Bloat

While chats are archived automatically into `history/YYYY-MM.jsonl`, turning raw conversations into high-signal durable assets relies on two lightweight habits:

### 1. Distill Long-Term Memory with `/review run`

- Periodically run `/review run` in Telegram (or `wanda review run` in the terminal, or enable opt-in `REVIEW_AUTO_ENABLED=true`).
- Wanda spawns an isolated read-only session over only the newly added interactive history and drafts structured proposals across both `MEMORY.md` and eligible unlocked `memory/<topic>.md` notes—routing project-specific updates to the matching topic, running zero-model `· until YYYY-MM-DD` expiry scans, and proposing `patch`/`remove` cleanups for stale entries (while regular chats with listed unlocked topics can also add a brief closing-line nudge offering to save durable project decisions after confirmation).
- One-tap approval writes through `memoryWrite` with automatic pre-write snapshots in `state/memory-backups/`, keeping `MEMORY.md` and every topic file sharp, accurate, and cleanly inside their 16 KiB budgets (see [Memory Architecture](./memory-architecture.md)).

### 2. Refine Dedicated Skills with `/skills draft` and `/skills audit`

- Whenever a live task uncovers a reusable multi-step workflow, hits a new pitfall, or corrects how a recurring task should be done, run `/skills draft` (or tap the post-turn suggestion button) while real execution context is still live in the session.
- The agent prioritizes patching the skill just used or a related existing skill in place—never stacking redundant patches or duplicating procedures in `MEMORY.md`—and submits a proposal for one-tap approval with automatic rollback ledger snapshots.
- Periodically run local, read-only `/skills audit` (or `wanda skills audit`) to spot stale, unused, overlapping, or high-friction skills and keep your skill library lean.

### 3. Quick Capture & Structural Gardening for Mounted Knowledge Vaults

- With `KNOWLEDGE_ROOT` configured, any session can inspect vault layout, search notes, and check backlinks across working directories via `knowledge_overview`, `knowledge_search`, and `knowledge_links`; on mobile, `/note` saves quick captures directly to the inbox at zero token cost (alongside `knowledge_capture`).
- Add an optional weekly `heartbeat: true` Cron job calling `knowledge_health` (see the [full reference](./reference.md#scheduled-tasks-and-heartbeat)) to stay silent with `[[NO_NOTIFY]]` when clean and notify only when broken links, malformed frontmatter, or sync conflicts appear.
- If you have not built your own task planning, contact management, inbox-triage / conversation-save, or calm decompression workflows yet, opt-in starter skill templates are provided under `templates/skills/` (`knowledge-tasks`, `knowledge-contacts`, `knowledge-inbox-triage`, `relax`); they are never auto-injected and defer to your vault's `AGENTS.md` and existing skills.

## Recommended Daily Loop

- Thinking, planning, cross-project work, and personal assistant tasks: run through Wanda (Telegram + Paseo shared brain) to continuously compound memory, skills, and searchable history.
- Isolated single-repo coding, blank-slate reviews, or scripted batch runs: use raw `agy` / `pi` directly for maximum context purity; if a broadly reusable lesson emerges, capture it afterward in Wanda via memory or `/skills draft`.
- Periodically harvest durable facts with `/review run` and sharpen workflows with `/skills draft` and `/skills audit` so your personal brain gets sharper over years rather than heavier.
