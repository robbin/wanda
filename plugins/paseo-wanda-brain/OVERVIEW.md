# Wanda Shared Brain

Attaches a local Wanda bot's shared brain to explicitly mapped Paseo providers—such as Pi Agent (`extends: "pi"`), Codex, or Claude Code—so desktop sessions in Paseo share the same persona, memory, skills index, `wanda-brain` MCP tools, and monthly history archive as Telegram sessions.

## How it works

This is a server-only Paseo lifecycle hook plugin that acts as a thin protocol adapter around the local `wanda` CLI:

- On `agent.open.before`, the plugin checks `~/.wanda/paseo-providers.json` for the session's provider ID. Unlisted providers are ignored immediately.
- For bound interactive sessions, it runs `wanda [-p <profile>] brain-context --cwd <cwd> --json` to build shared-brain instructions (`shared/USER.md`, `BOT.md`, `MEMORY.md`, topic memory, filtered skills index, and `KNOWLEDGE_ROOT` guidance) and mounts the `wanda-brain` stdio MCP server returned by Wanda.
- On `agent.turn.after`, it reads the completed turn's `entries[].item` messages (paginating by `turnId` with `wholeTurns: true`) and invokes `wanda [-p <profile>] history append --stdin --json` with a deterministic idempotency key so Wanda applies its own redaction, deduplication, and safe file-write checks.

## Setup

Requirements:

- macOS or Linux daemon host with Wanda installed locally (`wanda` CLI on PATH or configured via `wandaBinary`)
- Paseo `>=0.20.2` with plugins enabled on the host
- One or more custom providers configured in `~/.paseo/config.json` (for example, `wanda-karen` with `"extends": "pi"`)
- Provider-to-profile mappings in `~/.wanda/paseo-providers.json` (`0600`), generated automatically by `wanda paseo sync` or edited manually:

```json
{
  "wandaBinary": "/Users/YOUR_USER/.local/bin/wanda",
  "providers": {
    "wanda-karen": {
      "profile": "karen",
      "archiveHistory": true
    }
  }
}
```

## Capabilities, data boundaries, and limits

- Scope: only provider IDs explicitly listed in `~/.wanda/paseo-providers.json` are modified. Built-in `pi`, `codex`, `claude`, `better-paseo-antigravity`, background agents, and `purpose: "history"` opens are skipped; global config read/parse errors are logged and skipped rather than blocking unrelated providers.
- Credentials and `.env`: the plugin never reads any bot `.env` file directly and strips ambient Wanda environment variables before spawning the local `wanda` CLI. Path isolation, `KNOWLEDGE_SKILLS` filtering, `SHARED_CONTEXT_ENABLED` checks, and secret redaction are enforced by the local `wanda` CLI.
- Config safety: `~/.wanda/paseo-providers.json` is read with parent-chain checks, `O_NOFOLLOW | O_NONBLOCK`, single-link regular-file verification, non-group/world-writable ownership checks on POSIX, and a 64 KiB cap; parse failures never echo file contents into logs.
- Mid-session rebinding: active agent bindings are frozen at `agent.open.before` and released on `agent.close.after` / `agent.archive.after`. If no frozen session binding is present (for example after a plugin reload), or if the live mapping is removed, revoked (`archiveHistory: false`), invalid, or changed to another bot, history archiving stops rather than guessing ownership.
- Opt-out precedence: mapping flags (`archiveHistory: false` or `mcpEnabled: false`) can tighten behavior, while bot-level `HISTORY_ARCHIVE_ENABLED=false` or `WANDA_MCP_ENABLED=false` always take precedence.
- MCP naming: do not attach another MCP server named `wanda-brain` to the same bound provider, or Paseo will reject the duplicate server name at session open.
- Network and data flow: the plugin makes no outbound network requests itself; however, shared-brain instructions injected into a bound session are sent to whichever remote or local model provider that session uses.
