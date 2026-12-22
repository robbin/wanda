# Contributing to Wanda

Thank you for your interest in Wanda. Before opening a PR, please read [AGENTS.md](./AGENTS.md) and [docs/PHILOSOPHY.md](./docs/PHILOSOPHY.md)—Wanda is intentionally restrained in scope.

## Scope & Restraint

- **In scope**: reliability, security boundaries, local memory/knowledge/skill/schedule primitives, backend adapter parity (`agy`, `claude`, `codex`, `pi`), and general-purpose gaps in `wanda/core` or `wanda acp-proxy`.
- **Out of scope**: multi-tenant RBAC, custom web/desktop UIs, built-in multi-platform chat gateways, embedded LLM SDKs, or vector/RAG pipelines.
- **Minimal dependencies**: production dependencies remain limited to `grammy` and `zod`; discuss first before proposing any new dependency.

## Local Development & Verification

Requirements: macOS or Linux, Node.js >= 24, `pnpm` (via `corepack enable`).

```sh
pnpm install --frozen-lockfile
pnpm check
```

`pnpm check` runs `pnpm typecheck`, `pnpm test:coverage` (including per-file coverage floor and architecture boundary checks), `pnpm build`, and `pnpm check:release`.

When touching `plugins/paseo-wanda-brain` or CLI JSON contracts, also run:

```sh
pnpm --dir plugins/paseo-wanda-brain install --frozen-lockfile
pnpm --dir plugins/paseo-wanda-brain run typecheck
pnpm --dir plugins/paseo-wanda-brain run test:coverage
```

## Guidelines

- Development and tests must never read or modify live `~/.wanda` data or running services.
- Keep code, comments, commit messages, and primary docs in English; sync bilingual docs and trilingual message catalogs when changing user-facing behavior.
- Keep PRs focused and include regression tests covering edge cases and failure paths.
