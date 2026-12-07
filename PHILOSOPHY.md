# Wanda Design Philosophy

English | [简体中文](./PHILOSOPHY.zh-CN.md) · [README](./README.md) · [Roadmap](./TODO.md)

## One Sentence

Wanda does not spend energy building UI/UX, nor does it reinvent an agent loop. It focuses entirely on doing one thing exceptionally well: being the personal bot layer in the middle.

```text
Agent loop (agy / pi)  <--->  Personal Bot (Wanda)  <--->  UI / Entry (Telegram / Paseo)
```

## Why This Three-Layer Split

Modern personal AI setups tend to break down when one project tries to own everything—chat clients, desktop dashboards, model SDKs, tool runtimes, memory, scheduling, and multi-bot routing. Wanda deliberately draws sharp boundaries and lets each layer do what it is already best at:

### 1. UI / Entry Layer: Telegram + Paseo

- Telegram handles mobile life: push notifications, daily check-ins, quick questions, voice-keyboard input, and long-running private chats (with Threaded Mode topics when you want parallel tracks).
- Paseo handles desktop heavy lifting: clean, restrained, and purpose-built for opening a dedicated session per real piece of work.
- Both surfaces connect to the same Wanda brain (`BOT.md`, `MEMORY.md`, skills, and archived history). Wanda has no need to build another half-baked web dashboard or Electron shell.

### 2. Agent Loop Layer: Local Native Agent CLIs (`agy` today, `pi` next)

- Tool calling, sandboxing, MCP servers, general skills, context management, and provider authentication belong to the underlying coding agent CLI, not the bot daemon.
- Today, Wanda integrates natively with the official Google Antigravity CLI (`agy acp`), letting you use your Gemini / Antigravity subscription directly with zero unofficial protocols and zero extra API keys.
- Next, Wanda will add a pluggable backend interface with Pi Agent (`pi --mode rpc`) as the second backend—bringing GPT subscriptions, DeepSeek, Grok, and nearly every other mainstream model into the same lightweight architecture without adding a single LLM SDK to Wanda.
- Complex toolchains (MCP servers, shared coding skills, model auth) stay configured once at the `agy` / `pi` layer.

### 3. The Personal Bot Layer: What Wanda Owns

With both ends delegated to specialized tools, Wanda concentrates 100% of its complexity budget on the things that actually make an assistant feel personal, reliable, and yours:

- Long-term memory governance: bounded `MEMORY.md`, redacted monthly history archives, cross-session recall, and human-reviewed incremental proposals.
- Bot-specific skill self-evolution: proposal-first drafting, supporting files, usage observation, read-only audits, and content-addressed rollback ledgers.
- Isolated credentials and safety boundaries: strict state/workspace separation, path allowlists, sensitive-file guards, and digest-bound confirmations.
- Proactive automation: resilient Cron schedules, zero-cost preflight filtering, per-job KV state, decoupled delivery, and event-driven triggers.
- Heterogeneous multi-bot collaboration (roadmap): independent per-profile bots that can each run a different agent backend and model, delegating tasks to one another by strength—and even participating in multi-bot conversations.

## Why Build Your Own Instead of Using an Existing Platform

- Heavy all-in-one personal agent suites (such as Hermes) pack UI, model routing, tool runtimes, plugin marketplaces, dozens of chat adapters, and coordination boards into one monolith. They are capable, but heavy to operate, upgrade, and debug.
- Hosted closed bots (such as Grok Bot) are convenient out of the box, but cannot be deeply customized around your local machine, private files, and evolving personal workflows.
- For someone with the ability to DIY, owning a thin, transparent, deeply customized middle layer gives the best of both worlds: full sovereignty over memory, skills, schedules, and workflows, while riding the fastest-moving local agent engines underneath.

## Engineering Tenets

1. Keep the core radically thin: minimal runtime dependencies (`grammy` and `zod`), zero embedded LLM SDKs, zero duplicated tool runtimes.
2. Human-in-the-loop by default: mutating long-term memory, modifying skills, or authorizing unattended scheduled tasks requires explicit review and digest-bound confirmation—the bot never silently rewrites its own brain.
3. Process isolation over in-process multitenancy: multi-profile means one independent Node process per bot. Let the OS enforce isolation of tokens, environment variables, memory, and failure domains rather than fighting cross-profile state leaks in memory.
4. Plain local files are durable assets: `BOT.md`, `MEMORY.md`, `schedules.json`, `.agents/skills/`, and `history/YYYY-MM.jsonl` are readable, inspectable, auditable, and portable across machines and decades.
5. Know what not to build: Wanda explicitly stays out of custom web/desktop UIs, general-purpose LLM API gateways, audio transcription/TTS pipelines, all-in-one multi-platform chat bridges, and team collaboration boards.

## Long-Term Horizon

Models will change, agent CLIs will evolve, and chat clients will come and go. By keeping Wanda focused strictly on the personal bot layer—memory, self-evolving skills, credentials isolation, schedules/events, and multi-bot collaboration—your personal workflow stays durable, legible, and completely under your control.
