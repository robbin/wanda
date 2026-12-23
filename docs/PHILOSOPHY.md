# Wanda Design Philosophy

English | [简体中文](./PHILOSOPHY.zh-CN.md) · [README](../README.md) · [Channels & Clients](./channels.md) · [Usage Guide](./usage-guide.md) · [Roadmap](./TODO.md)

## What Actually Compounds in the Agent Era

Models turn over every few months. Agent CLIs and chat clients will keep changing too. In the agent era, what truly compounds in value over years of daily use is not a specific frontend or a single model API—it is the personal data asset you accumulate while working with agents:

1. Your personality, communication preferences, and strengths;
2. Long-term memory distilled across sessions;
3. Dedicated skills refined from your recurring habits and workflows;
4. A redacted, bounded, searchable conversation archive (not complete raw tool logs or full attachment contents);
5. Your routinely used credentials and per-role isolation boundaries;
6. Your recurring schedules (which directly reflect the matters you regularly care about);
7. Your collaboration style and routing preferences (which tool, model, or role handles which kind of work).

Wanda exists for one reason: to capture, protect, and continuously compound this personal data asset in a form that stays clean, transparent, and completely yours.

## Three Design Goals

In the AI era, code is abundant—taste and restraint are scarce. Knowing what not to build matters more than what you add. Every decision in Wanda serves three goals:

1. Radically Simple: Ruthlessly restrained in scope. Only what truly matters. No custom web/desktop UI, no embedded LLM SDKs, no reinvented agent loop, and no sprawling multi-platform gateway—100% focused on the personal bot hub itself.
2. Blazing Fast: Lightning-fast recall, no matter how much your personal data grows. Skip heavy vector databases and drifting RAG pipelines: knowledge search runs natively on `rg` (ripgrep), and conversation history pairs plain-text monthly JSONL truth with a private, rebuildable SQLite FTS5 search cache for millisecond recall at any scale.
3. Effortlessly Intuitive: Fits your intuition. Just talk naturally and get things done. Bot Mode and Agent Mode each stay in their lane while sharing one brain underneath, and three-tier progressive Markdown memory surfaces the right context automatically without manual upkeep.

### Two Layers of Personal Data Assets

With optional knowledge workspace binding (`KNOWLEDGE_ROOT`) and native knowledge primitives, the personal data assets Wanda serves naturally divide into two complementary layers:

1. Layer 1 — Bot runtime assets: shared profile `USER.md`, persona `BOT.md`, three-tier progressive memory (`MEMORY.md` and `memory/<topic>.md`), redacted conversation history (accelerated by a rebuildable SQLite FTS5 cache), human-approved self-evolving skills, credentials and boundaries, and recurring schedules. This layer accumulates automatically through daily use with minimal manual upkeep.
2. Layer 2 — Personal knowledge base (LLM Wiki): deeper personal context, contacts, tasks, client records, original writing, reading notes, and domain research. Here you design the directory structure, supply materials, and author the knowledge base's `AGENTS.md` and domain skills; Wanda adds five built-in local MCP tools (`overview`, `search`, `links`, `health`, `capture`), zero-token `/note` capture, and optional Starter skill templates so your vault becomes a living, millisecond-searchable digital asset.

Keeping the two layers physically separate yet seamlessly connected turns a chat bridge into a true personal bot that stewards your long-term assets.

## The Three-Layer Split: Focus Everything on the Middle Layer

To protect that long-term asset, Wanda does not spend energy building UI/UX, nor does it reinvent an agent loop. It focuses strictly on doing the personal bot hub in the middle exceptionally well:

```text
Agent loop (agy / claude / codex / pi)  <--->  Personal Bot Hub (Wanda)  <--->  UI / Entry (Telegram / Paseo)
```

### No Custom UI/UX on Top: Bot Mode and Agent Mode in Their Lanes

An agent workbench and a personal bot solve different jobs: a workbench is for hands-on sessions where you steer every step; a bot is for quick instructions, async follow-through, and proactive alerts. Cramming both into one interface compromises both.

Wanda keeps each mode natural while sharing one local brain underneath:

- Bot Mode on Telegram: mobile check-ins, quick commands, proactive notifications, and parallel private threads.
- Agent Mode on Paseo: focused desktop heavy lifting via one-command `wanda paseo sync` (`agy` via `wanda acp-proxy`; `claude`, `codex`, and `pi` via the bundled `paseo-wanda-brain` hook plugin), loading the exact same memory, skills, and history and feeding new experience right back into your brain.

### No Custom Agent Loop Underneath: `agy` + `claude` + `codex` + `pi`

Model adapters, subscription reuse, tool calling, sandboxing, MCP servers, and general skill loading belong to native local coding agent CLIs.

Today, Wanda natively bridges the official Google Antigravity CLI (`agy acp`, default), Claude Code (`claude -p`), Codex CLI (`codex app-server --stdio`), and Pi Agent (`pi --mode rpc`), selectable per profile—reusing your existing local logins and subscriptions with zero embedded LLM SDKs.

### What Wanda Owns in the Middle

With the fast-moving outer layers delegated to specialized tools, Wanda invests 100% of its effort in your durable personal hub:

- Progressive long-term memory & instant history recall: L0 always-on frozen core (`USER.md` / `BOT.md` / 16 KiB `MEMORY.md`) hitting Prompt Cache, L1 compact topic index, and L2 cwd/topic auto-loading—paired with anti-entropy `/review`, atomic pre-write backups, and plain-text JSONL + private rebuildable SQLite FTS5 history search.
- Self-evolving bot skills: proposal-first drafting, human approval before writing, supporting scripts and references, usage telemetry, read-only audits (`/skills audit`), and multi-file snapshot rollback—preventing opaque skill bloat.
- Per-role credentials and safety boundaries: strict state/workspace separation, path allowlists, sensitive-file guards, and one-tap confirmation with short IDs.
- Proactive schedules: temporary sessions, `preflight` filters, workspace files for progress, delivery retries and follow-up by direct reply.
- Native personal knowledge base integration: mount an existing local vault via `KNOWLEDGE_ROOT` with five `rg`-powered local MCP primitives and zero-token `/note` capture, surface knowledge skills as direct Telegram `/<skill>` slash commands, and follow the vault's `AGENTS.md` on demand while keeping the default workspace private.
- Multi-role profiles & heterogeneous collaboration: one-process-per-profile isolation, per-profile `agy` / `claude` / `codex` / `pi` backend selection, shared `USER.md` + active roster, and `KNOWLEDGE_ROOT` / `KNOWLEDGE_SKILLS` domain subsets are already in place; cross-bot messaging, task delegation, and shared-resource queueing remain on the roadmap.

## Why Build a Custom Personal Bot System

- Heavy all-in-one personal agent suites (such as Hermes) pack UI, model routing, tool runtimes, plugin ecosystems, dozens of chat adapters, and task boards into a single monolith. They are capable, but heavy to operate, upgrade, and debug.
- Closed hosted bots (such as Grok Bot) are convenient out of the box, but cannot be deeply customized around your local environment, private files, and evolving workflows.
- For someone with the ability to DIY, owning a thin, transparent, deeply customized personal bot layer in the middle is the optimal long-term choice: you ride the best local engines and cleanest existing interfaces while keeping complete sovereignty over your data asset.

## Five Engineering Tenets

1. Keep the core radically thin: minimal production dependencies (`grammy` and `zod`), zero embedded LLM SDKs, and no duplicated tool runtimes or MCP layers.
2. Explicit approval where it matters: offline/scheduled `/review` and skill changes require approval of a specific proposal. The owner controls schedules through `schedules.json`: a valid local edit takes effect according to `enabled`. In `default`, an interactive agent shows the effective job for one confirmation before writing. There is no second approval at run time, and unattended agents cannot rewrite schedules. In interactive sessions, explicit user instructions may authorize cooperative direct `memory_write`, with optimistic version checks, safety scanning and a consecutive-failure circuit breaker—a deliberate single-user usability trade-off, not silent self-modification.
3. Process isolation over in-process multitenancy: multi-profile means one independent Node process per bot, naturally separating runtime state, environment variables, credential configuration and failure blast radius. Processes under the same OS user are not OS-level filesystem sandboxes.
4. Plain local files are durable assets: `USER.md`, `BOT.md`, `MEMORY.md`, `memory/<topic>.md`, `schedules.json`, `.agents/skills/`, and `history/YYYY-MM.jsonl` remain readable, auditable, hand-editable, and portable. The private SQLite FTS5 index used for history search is strictly a rebuildable cache derived from plain-text JSONL—never an opaque lock-in database.
5. Know what not to build: no custom web/desktop UIs, no general-purpose LLM API routing gateways, no audio transcription/TTS pipelines, no multi-platform chat sprawl, and no team collaboration boards.

Automatic read-only review is opt-in (`REVIEW_AUTO_ENABLED=false` by default) and runs on the selected backend (`agy`, `claude`, `codex`, or `pi`) under isolated workspaces and restricted tool policies—defense in depth, not an OS-enforced write-isolation sandbox.

## Built to Evolve Over Years

What makes this architecture compelling is how gracefully it ages. Five years from now—even after underlying agent CLIs are replaced by stronger successors, desktop clients change, and models turn over several generations—your clean filesystem brain, long-term memory, personal skills, schedules, and collaboration protocols remain entirely in your hands: ever closer to your habits, always editable, and always portable.

That is your most valuable data asset in the AI era.
