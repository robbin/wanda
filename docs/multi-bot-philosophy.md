# Wanda Bot Design Philosophy

English | [简体中文](./multi-bot-philosophy.zh-CN.md) · [Back to README](../README.md) · [Product Philosophy](../PHILOSOPHY.md) · [Paseo Setup](./paseo.md) · [Memory Architecture](./memory-architecture.md)

This document captures Wanda's design stance on multi-bot architecture and multi-bot collaboration, serving as a guiding reference when implementing inter-bot communication.

Wanda's minimalist principle for multi-bot design comes down to one sentence: never make something simple and clear unnecessarily complex.

## 1. Two Schools of Multi-Bot Design

Multi-bot systems generally fall into two distinct schools: lightweight bots and heavyweight bots.

### 1.1 Lightweight Bots (e.g., Grok Bot)

- Creating and tearing down a bot is effortless—often just a single sentence.
- Each bot has its own role, independent long-term memory, and can hold its own scheduled tasks, but it lacks dedicated skills as well as an isolated runtime environment and credentials.
- In essence, it behaves more like a long-lived session used to separate conversations and tasks rather than a truly independent, specialized assistant.
- Because you end up creating a separate bot for every kind of task, the number of bots quickly proliferates. When a complex task requires multiple bots to participate or hand off work, cross-bot collaboration becomes complicated.

### 1.2 Heavyweight Bots (e.g., Hermes, Wanda Bot)

- Creating and retiring a bot is intentionally heavier. In Wanda, creating a bot means provisioning a long-running operating system process.
- Each bot is a fully independent, specialized assistant: beyond separate long-term memory and conversation history, it has its own dedicated skills, isolated credentials, and isolated runtime environment. A single bot can also host multiple sessions on its own.
- Because each bot can independently handle many different tasks, you do not need many of them—a handful of bots is usually enough.
- Each bot works like a real teammate who can own substantial work end to end. Collaboration between bots therefore stays simple: straightforward task delegation and handoffs are enough.

### 1.3 Side-by-Side Comparison

| Dimension | Lightweight Bot | Heavyweight Bot |
| --- | --- | --- |
| Creation & teardown | Very light, one-sentence setup | Heavier, such as a long-running OS process |
| Isolation & capabilities | Separate role, long-term memory, schedules; no dedicated skills or env/credential isolation | Separate long-term memory, history, dedicated skills, isolated credentials and environment |
| Core nature | Closer to a persistent session for isolating tasks and context | An independent, specialized assistant akin to a real teammate |
| Sessions & scale | One bot per task type; bot count grows rapidly | Multiple sessions and tasks per bot; a few bots suffice |
| Collaboration complexity | Multi-bot coordination gets complex quickly | Simple delegation and handoffs are sufficient |

Wanda firmly follows the heavyweight bot model: keep the roster small, capable, and cleanly isolated instead of spawning dozens of thin bots just to partition context.

## 2. Minimalist Principles for Multi-Bot Collaboration

Because each heavyweight bot is already an independent, specialized assistant, direct peer-to-peer task delegation is sufficient. Wanda draws two clear lines:

1. No Chief bot: do not introduce a central coordinator bot to dispatch all work. Adding a mandatory middle layer complicates otherwise direct workflows and introduces unnecessary abstraction.
2. No complex multi-bot orchestration: do not build group-chat orchestration or heavy workflow engines. Simple peer-to-peer task delegation and handoffs cover what is needed.

In most situations, having one bot delegate work to one or more peer bots and then synthesize their feedback itself is already enough.

## 3. Three Collaboration Patterns (Inspired by Paseo)

Drawing inspiration from Paseo's multi-agent patterns (`handoff`, `advisor`, and `committee`), Wanda distills multi-bot collaboration into three clear, restrained peer-to-peer patterns.

### Pattern Overview

| Pattern | Core Action | Participants | Target Bot Boundary | Synthesis & Decision |
| --- | --- | --- | --- | --- |
| Delegation & Handoff | Delegate execution or pass the baton | 1-to-1 (or 1-to-N as needed) | Executes within task scope and returns deliverables | Initiating bot (or receiving bot after handoff) |
| Advisor Review | Request guidance, review, or a second opinion | 1-to-1 | Read-only analysis by default; no direct edits | Initiating bot |
| Committee | Send the same problem to multiple peers in parallel | 1-to-N (typically 2 peers) | Read-only independent analysis without cross-talk | Initiating bot synthesizes and decides |

### 3.1 Task Delegation & Handoff

Used when a concrete piece of work should be executed by a better-suited bot, or when one stage is complete and the baton is passed to the next specialist bot.

- Self-contained briefing: peer bots do not share live session context, so the initiating bot provides a self-contained brief covering the objective, relevant background, file paths or pointers, current state, constraints, and acceptance criteria.
- Delegation or handoff: for delegated subtasks, the peer returns its output for the initiating bot to integrate; for staged handoffs, the receiving bot takes over cleanly along well-defined boundaries.

### 3.2 Advisor Review (Inspired by Paseo Advisor)

Used when the initiating bot wants another bot to guide, audit, or give a second opinion on a plan, problem, or artifact—without handing over ownership of the work.

- Judgment over execution: the advisor receives a sharp problem statement, options already considered or ruled out, and relevant file pointers, then returns a clear recommendation with reasoning and risk callouts.
- Read-only by default: an advisor analyzes and reviews rather than editing files or taking over execution.
- Contrasting perspective, single owner: prefer a peer with a complementary specialty or a different underlying model family so the second opinion is genuinely fresh; final decisions always stay with the initiating bot.

### 3.3 Committee (Inspired by Paseo Committee)

Used for high-stakes design choices, difficult root-cause investigations, or moments of tunnel vision—sending the exact same problem to two (or more) bots in parallel and having the initiating bot synthesize the outcome.

- Parallel, independent analysis: each member receives the same problem-level brief and works independently without seeing the others' initial answers.
- Complementary viewpoints: pick members with different domains, reasoning styles, or model families to avoid echo-chamber agreement.
- Read-only analysis and convergence: committee members analyze without mutating the workspace. When members diverge, the initiating bot may relay their key arguments across one another for a follow-up round, then synthesize consensus and trade-offs into the final decision.

## 4. Guidelines for Implementing Multi-Bot Communication

When implementing Wanda's inter-bot communication layer, keep the engineering aligned with this philosophy:

1. Favor peer-to-peer primitives: focus on direct bot-to-bot messaging, self-contained task briefs, and result delivery—no central Chief dispatcher and no group-chat broadcast bus.
2. Preserve process and asset isolation: pass only explicitly assembled briefs and responses across bots; never share private credentials, merge runtime environments, or implicitly expose full conversation histories.
3. Separate execution from read-only review: make task semantics explicit at the communication boundary so execution-oriented delegation and read-only Advisor/Committee reviews cannot be confused.
4. Prefer asynchronous completion over polling: heavyweight bots may need substantial time to reason or execute; rely on completion notifications or async callbacks rather than aggressive polling or interruptions.
5. Keep synthesis with the initiator: whether delegating a subtask, consulting an Advisor, or convening a Committee, the initiating bot owns context integration, conflict resolution, and reporting back to the user.
