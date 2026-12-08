# Wanda Design Philosophy

English | [简体中文](./PHILOSOPHY.zh-CN.md) · [README](./README.md) · [Usage Guide](./docs/usage-guide.md) · [Roadmap](./TODO.md)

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

### Two Layers of Personal Data Assets

With optional knowledge workspace binding (`KNOWLEDGE_ROOT`), the personal data assets Wanda serves naturally divide into two complementary layers:

1. Layer 1 — Bot runtime assets: long-term memory, redacted conversation history, self-evolving skills, credentials and boundaries, and recurring schedules. This layer accumulates automatically through daily use with minimal manual upkeep.
2. Layer 2 — Personal knowledge base: deeper personal context, contacts, tasks, client records, original writing, reading notes, and domain research. Here you design the directory structure, supply materials, and author the knowledge base's `AGENTS.md` and domain skills; the bot reads those rules on demand to get work done and actively helps maintain the vault alongside you.

Keeping the two layers physically separate yet seamlessly connected turns a chat bridge into a true personal bot that stewards your long-term assets.

## The Three-Layer Split: Focus Everything on the Middle Layer

To protect that long-term asset, Wanda does not spend energy building UI/UX, nor does it reinvent an agent loop. It focuses strictly on doing the personal bot hub in the middle exceptionally well:

```text
Agent loop (agy / pi)  <--->  Personal Bot Hub (Wanda)  <--->  UI / Entry (Telegram / Paseo)
```

### No Custom UI/UX on Top: Telegram + Paseo

Telegram owns mobile life—daily check-ins, proactive notifications, quick exchanges, and long-running private threads. Paseo owns desktop heavy lifting—simple, restrained, and purpose-built for opening a clean session per real piece of work. Both share the exact same Wanda brain. There is no need to build another half-baked web dashboard or desktop shell.

### No Custom Agent Loop Underneath: `agy` + `pi`

Model adapters, subscription reuse, tool calling, sandboxing, MCP servers, and general skill loading belong to native local coding agent CLIs.

Today, Wanda integrates natively with the official Google Antigravity CLI (`agy acp`), letting you use your local Gemini / Antigravity subscription directly with zero extra API keys or unofficial protocols. Next, adding Pi Agent (`pi --mode rpc`) brings GPT subscriptions, DeepSeek, Grok, and nearly every other mainstream model into the same thin architecture. Wanda never has to chase dozens of vendor SDKs and OAuth flows, yet still gives you every model you want.

### What Wanda Owns in the Middle

With the fast-moving outer layers delegated to specialized tools, Wanda invests 100% of its effort in your durable personal hub:

- Long-term memory governance: bounded `MEMORY.md`, redacted monthly history archives, cross-session recall, and human-reviewed incremental proposals.
- Self-evolving bot skills: proposal-first drafting, supporting scripts and references, usage telemetry, read-only audits, and content-addressed snapshot rollback.
- Per-role credentials and safety boundaries: strict state/workspace separation, path allowlists, sensitive-file guards, and full-digest confirmation flows.
- Proactive schedules and event response: isolated Cron jobs, zero-cost preflight filtering, per-job KV state, decoupled delivery, durable tasks, and local event triggers.
- Optional knowledge workspace integration: mount an existing local knowledge base via `KNOWLEDGE_ROOT` while keeping the default working directory private; automatically surface knowledge skills as direct Telegram `/<skill>` slash commands and follow the vault's `AGENTS.md` on demand.
- Heterogeneous multi-bot collaboration (roadmap): multi-bot + multi-model (`agy` + `pi`) + per-subdomain knowledge binding forms a personal super-assistant team. Each bot runs in its own process, pairs with a chosen model, and focuses on a chosen slice of the knowledge base (for example, a writing bot on DeepSeek bound to a writing folder, a consulting bot on GPT bound to a consulting folder, an investing bot on a local model bound to a wealth folder, and a main bot on Gemini bound to the full vault—purely illustrative scenarios; roles, models, and directory bindings are completely flexible rather than fixed templates).

## Why Build a Custom Personal Bot System

- Heavy all-in-one personal agent suites (such as Hermes) pack UI, model routing, tool runtimes, plugin ecosystems, dozens of chat adapters, and task boards into a single monolith. They are capable, but heavy to operate, upgrade, and debug.
- Closed hosted bots (such as Grok Bot) are convenient out of the box, but cannot be deeply customized around your local environment, private files, and evolving workflows.
- For someone with the ability to DIY, owning a thin, transparent, deeply customized personal bot layer in the middle is the optimal long-term choice: you ride the best local engines and cleanest existing interfaces while keeping complete sovereignty over your data asset.

## Five Engineering Tenets

1. Keep the core radically thin: minimal production dependencies (`grammy` and `zod`), zero embedded LLM SDKs, and no duplicated tool runtimes or MCP layers.
2. Explicit approval where it matters: offline/scheduled `/review`, skill changes and unattended schedules require proposal/definition review and digest-bound confirmation. In interactive sessions, explicit user instructions may authorize cooperative direct `memory_write`, with optimistic version checks, safety scanning and a consecutive-failure circuit breaker—a deliberate single-user usability trade-off, not silent self-modification.
3. Process isolation over in-process multitenancy: multi-profile means one independent Node process per bot, naturally separating runtime state, environment variables, credential configuration and failure blast radius. Processes under the same OS user are not OS-level filesystem sandboxes.
4. Plain local files are durable assets: `BOT.md`, `MEMORY.md`, `schedules.json`, `.agents/skills/`, and `history/YYYY-MM.jsonl` remain readable, auditable, hand-editable, and portable—never locked inside an opaque database.
5. Know what not to build: no custom web/desktop UIs, no general-purpose LLM API routing gateways, no audio transcription/TTS pipelines, no multi-platform chat sprawl, and no team collaboration boards.

Automatic read-only review is opt-in (`REVIEW_AUTO_ENABLED=false` by default). Its temporary workspace, `plan` mode, `--sandbox`, no MCP servers and denial of ACP permission requests are defense in depth, not an OS-enforced write-isolation sandbox.

## Built to Evolve Over Years

What makes this architecture compelling is how gracefully it ages. Five years from now—even after underlying agent CLIs are replaced by stronger successors, desktop clients change, and models turn over several generations—your clean filesystem brain, long-term memory, personal skills, schedules, and collaboration protocols remain entirely in your hands: ever closer to your habits, always editable, and always portable.

That is your most valuable data asset in the AI era.
