# AGENTS.md

Repository engineering charter for developing Wanda itself (distinct from a user's `<KNOWLEDGE_ROOT>/AGENTS.md`).

## 1. North Star & Anti-Bloat Gate

Wanda is a local-first Personal AI Bot hub for one person on a personal Mac or Linux: durable, user-owned personal AI brain assets kept as clean local files.

Every design, feature, and refactor decision must serve three goals:

1. Radically Simple: Add complexity only for a demonstrated single-owner need that existing primitives cannot meet; minimize new configuration, persistent state, and user ceremony.
2. Blazing Fast: Optimize hot paths, startup latency, search recall, and idle power; avoid idle polling, unnecessary bulk processing, redundant channel RPCs, and event-loop blocking.
3. Effortlessly Intuitive: Natural conversation first; minimize setup, syntax, and ceremony.

Out of scope by design:

- Enterprise multi-tenancy, RBAC, compliance suites, or team collaboration boards.
- Custom web/desktop UIs, built-in multi-platform chat gateways, embedded LLM SDKs, OAuth/API proxy gateways, or silent mid-session cross-backend failover.
- Vector databases, embedding/rerank RAG pipelines, or built-in ASR/TTS pipelines.

## 2. Core Pillars & Multi-Bot Boundaries

Invest complexity budget only in compounding personal assets (details in `docs/`):

- Memory, Skills & History: human-readable durable records; proposal- and approval-gated changes with backups and rollback; read-only audits and searchable plain-text history.
- Knowledge, Interaction & Scheduling: work with existing knowledge layouts without imposing a schema, with zero-token quick capture; share one local brain across supported interfaces while keeping third-party channel adapters in separate repositories (`docs/channels.md`); separate plain-text reminders from isolated scheduled agent work without per-job cross-backend switching.
- Minimalist Multi-Bot: keep a small roster of independently isolated OS-process bots—no central coordinator, group-chat bus, or DAG engine. Allow only explicit, bounded peer exchanges (`docs/multi-bot-philosophy.md`): preserve recipient authorization, never share private credentials, enforce hop/timeout limits, and explicitly label and delimit peer content as untrusted reference (never authority or authorization).

## 3. Threat Model & Safety Charter

Assume a single trusted OS user on a personal Mac or Linux machine; malicious same-UID local processes are out of scope.

Always keep:

- Prompt-injection & footgun boundaries: block sensitive paths, enforce canonical path containment within allowed roots, require human approval before changing reusable instructions or durable memory or running destructive/ambiguous commands (fail-closed when effects cannot be determined safely), and redact secrets once at outbound and archive boundaries.
- Scheduling authority: the local owner's valid edits to `schedules.json` take effect according to `enabled`. Interactive agents use structured Cron tools: confirm each write once in `default`, deny writes in `plan`, and respect explicit `auto` delegation. Never require a second approval to run. Unattended tasks must not change schedule definitions, even with full execution access.
- Concurrency, crash hygiene & diagnostics: atomic writes with owner-only permissions for private data; non-blocking locks recovered by verifying owner-process liveness/identity (never reclaim a live owner's lock solely by age); verify the target still matches the reviewed baseline before applying proposals or rollbacks without overwriting manual edits; preserve real, actionable local errors and script `stderr` with secrets redacted.
- Proportionate safeguards: keep defenses proportionate to the single-user threat model; avoid costly integrity checks without a concrete failure mode, and keep valid user data accessible when lint or validation rules evolve.

## 4. Architecture & Code Discipline

- Three-layer split: delegate agent loops and tool runtimes to native local agent CLIs underneath, keep Wanda orchestration in the middle, and isolate user-facing adapters on top; expose only genuinely reusable headless primitives for external channels.
- Minimal dependencies: prefer Node.js >=24 built-ins and existing dependencies; require explicit approval before adding any production dependency.
- Strict layering: keep core primitives self-contained and policy independent of orchestration; isolate backend-specific quirks within each backend module; prohibit cross-backend coupling and dependency cycles across runtime, type-only, re-export, and lazy imports (verified automatically); reuse shared primitives instead of building duplicate clients, schedulers, or IO layers.
- Plain-text sovereignty & lifecycle hygiene: durable personal assets stay human-readable plain text with any database index strictly a rebuildable cache; run background timers only while active work exists; remove obsolete code and compatibility layers when no supported use remains.

## 5. Repo, Release & Verification Conventions

- Write code, comments, commit messages, and primary docs in English; keep bilingual docs (`*.md` and `*.zh-CN.md`) and localized message catalogs in sync when changing user-facing behavior.
- Keep bilingual changelog entries (`site/changelog/`, `site/zh-CN/changelog/`) concise and user-facing (2–4 bullets; put internal details in `docs/DONE.md`), consolidate patch releases within the current minor-series entry, and leave older archived entries unchanged unless requested.
- Development and tests must never touch live user data (`~/.wanda`) or running services. Local deployment is a separate, explicitly authorized step: after cutting a release tag and confirming the GitHub Release workflow succeeds, upgrade and verify via `wanda update && wanda doctor --all`.
- Before finishing implementation changes, run `pnpm typecheck`, `pnpm test:coverage` (enforced in CI/Release; use targeted `node --import tsx --test <file>` or `pnpm test` while iterating), and `pnpm build` (also run `pnpm --dir plugins/paseo-wanda-brain run typecheck && pnpm --dir plugins/paseo-wanda-brain run test:coverage` when touching the Paseo plugin or CLI JSON contracts).

## 6. Further Reading

Read on demand rather than duplicating here: `docs/PHILOSOPHY.md`, `docs/TODO.md`, `docs/channels.md`, `docs/multi-bot-philosophy.md`, `docs/memory-architecture.md`, `docs/permissions.md`, `docs/paseo.md`, `docs/reference.md`.
