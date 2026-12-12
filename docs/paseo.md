# Wanda Paseo Integration & Plugin Setup Guide

English | [简体中文](./paseo.zh-CN.md) · [Back to README](../README.md) · [Usage Guide](./usage-guide.md) · [Detailed Reference](./reference.md)

Connect every local Wanda bot—whether powered by Google Antigravity (`agy`) / Pi Agent (`pi`) / Claude Code (`claude`) / Codex CLI (`codex`)—as a dedicated desktop provider in [Paseo](https://paseo.sh). Desktop sessions in Paseo and mobile threads in Telegram share the exact same brain (`shared/USER.md`, `BOT.md`, `MEMORY.md`, `memory/<topic>.md`, filtered skills index, `wanda-brain` MCP tools, and redacted monthly `history/YYYY-MM.jsonl`), while sessions stay cleanly isolated and Telegram credentials never touch Paseo.

## How It Works (Two Clean Paths)

Wanda automatically picks the right integration path for each bot based on its `AGENT_BACKEND`:

| Bot Backend | Paseo Provider Strategy | Shared Brain Mechanism |
| --- | --- | --- |
| `agy` (with `better-paseo-antigravity >= 0.12.0`) | `better-paseo-antigravity-wanda` / `better-paseo-antigravity-<bot>` (no `extends`) | Launches `wanda -p <profile> acp-proxy acp ...` with plugin hardening & quota reporting |
| `agy` (without `better-paseo-antigravity`) | `wanda` / `wanda-<bot>` (`"extends": "acp"`) | Launches `wanda -p <profile> acp-proxy acp ...` via Paseo's built-in generic ACP |
| `pi` | `wanda-<bot>` (`"extends": "pi"`) | Native Pi engine + single bundled [`paseo-wanda-brain`](../plugins/paseo-wanda-brain/README.md) hook plugin mapped via `~/.wanda/paseo-providers.json` |
| `codex` | `wanda-<bot>` (`"extends": "codex"`) | Native Codex engine, the same `paseo-wanda-brain` mapping, runtime model discovery |
| `claude` | `wanda-<bot>` (`"extends": "claude"`) | Native Claude Code engine, `paseo-wanda-brain` mapping and runtime model discovery |

Why two paths? `wanda acp-proxy` speaks `agy acp` natively; Pi Agent, Claude Code and Codex run natively inside Paseo, so one thin server-only hook plugin (`paseo-wanda-brain`) attaches Wanda's shared brain without duplicating security or redaction logic—delegating directly to `wanda brain-context` and `wanda history append`.

## Prerequisites

- macOS or Linux host with Wanda `>= 1.3.0` installed (`wanda --version`)
- [Paseo](https://paseo.sh) `>= 0.20.2` installed locally
- For Pi, Claude Code or Codex bots (or any bot using `paseo-wanda-brain`): enable plugins in Paseo first (`Settings -> Plugins -> Enable plugins`, i.e. `"pluginsEnabled": true` in `~/.paseo/config.json`)
- Optional (recommended for `agy` bots): `better-paseo-antigravity >= 0.12.0` enabled in Paseo for dynamic named slots and plan-quota reporting

## Quick Start (One Command)

You do not need to hand-edit `~/.paseo/config.json` or `~/.wanda/paseo-providers.json`:

```sh
# 1. Inspect current status across all discovered bots (read-only)
wanda paseo status --all

# 2. Preview planned changes without touching any files
wanda paseo sync --all --dry-run

# 3. Sync all bots, install the bundled paseo-wanda-brain plugin if Pi, Claude Code or Codex bots need it, and reload Paseo
wanda paseo sync --all --install-plugin --reload
```

After syncing, verify everything is green:

```sh
wanda paseo status --all
paseo plugin ls
```

In Paseo, select your new provider (for example `better-paseo-antigravity-wanda`, `better-paseo-antigravity-loki`, or `wanda-karen`) directly or bind it in `Settings -> Profiles`.

## Common CLI Operations

```sh
# Sync a single named bot
wanda -p loki paseo sync --reload
wanda -p karen paseo sync --install-plugin --reload

# Override agy mode explicitly (auto | plugin | acp)
wanda -p loki paseo sync --mode acp --reload

# Customize provider ID or display label (single-bot only)
wanda -p karen paseo sync --provider-id wanda-karen --label "Karen · Shared Brain" --reload

# Target a non-default Paseo home directory (without touching the default daemon)
wanda paseo sync --all --paseo-home ~/.paseo-dev

# Unlink one bot or all bots (preserves manually created Paseo providers)
wanda -p karen paseo unlink --reload
wanda paseo unlink --all --reload

# Machine-readable JSON output for scripts
wanda paseo status --all --json
```

### What `wanda paseo sync` Actually Does

1. Discovers `~/.wanda` (`default`) and every valid bot under `~/.wanda/bots/<name>/`, inspecting `AGENT_BACKEND` (`agy`, `pi`, `claude` or `codex`) and `PI_MODEL`.
2. Checks Paseo's `~/.paseo/config.json` for `pluginsEnabled`, `better-paseo-antigravity`, and `paseo-wanda-brain`, and reads `~/.wanda/paseo-providers.json` with strict symlink and POSIX permission checks.
3. Plans provider entries without touching unrelated providers or overwriting non-Wanda collisions:
   - `agy` bots always include explicit `-p <profile>` (including `-p default`) on the launch command so ambient `WANDA_PROFILE`/`WANDA_BOT` env vars never cause drift.
   - `pi` bots inherit `models` from Paseo's native `pi` provider on creation (marking the bot's `PI_MODEL` as default when present) while preserving custom model edits on updates.
   - `codex` bots never copy `codex.models` or pin `CODEX_MODEL` in Paseo. Later syncs preserve manually configured `models`. Check `status` before switching backends; mismatched `extends` or profile bindings are not taken over.
   - `claude` likewise does not copy models or pin `CLAUDE_MODEL`. Paseo keeps its own permissions and its sessions are not listed by Telegram `/sessions`.
4. Preflights all external gates (`--install-plugin`, `--reload`, `pluginsEnabled`, default daemon guard) before writing any file.
5. Writes files atomically under a cooperative lock (`~/.wanda/paseo-sync.lock`) in convergence order (`sync`: `~/.wanda/paseo-providers.json` then `~/.paseo/config.json`; `unlink`: reversed), recording Wanda-created entries in `managedProviders` scoped to the canonical `paseoHome`.
6. Installs `paseo-wanda-brain` (when `--install-plugin` is passed and needed) and reloads `better-paseo-antigravity` + Paseo config (when `--reload` is passed).

## Installing `paseo-wanda-brain` Independently

You do not need the Paseo Plugin Registry to install `paseo-wanda-brain`. Three installation sources work out of the box:

1. Bundled local copy (recommended, used automatically by `wanda paseo sync --install-plugin`):

```sh
paseo plugin install ~/.wanda/app/plugins/paseo-wanda-brain
paseo reload
```

2. Directly from GitHub (works even without running `wanda paseo sync`):

```sh
paseo plugin install git:robbin/wanda:plugins/paseo-wanda-brain --ref v1.3.0
paseo reload
```

3. From a local source checkout (for plugin development or testing):

```sh
cd /path/to/wanda/plugins/paseo-wanda-brain
pnpm install
pnpm run typecheck && pnpm test
paseo plugin install /path/to/wanda/plugins/paseo-wanda-brain
paseo reload
```

Once published to the Paseo Plugin Registry, users will also be able to install it directly from Paseo's `Settings -> Plugins` UI.

## Manual Configuration Reference

Complete ready-to-copy templates live in:

- [`templates/paseo/paseo.config.providers.example.json`](../templates/paseo/paseo.config.providers.example.json)
- [`templates/paseo/paseo-providers.json.example`](../templates/paseo/paseo-providers.json.example)

### `~/.paseo/config.json` (excerpt)

```json
{
  "agents": {
    "providers": {
      "better-paseo-antigravity-wanda": {
        "label": "Wanda · 共享大脑",
        "command": [
          "/Users/YOUR_USER/.local/bin/wanda",
          "-p",
          "default",
          "acp-proxy",
          "acp",
          "--disable-telemetry",
          "--process-per-session"
        ]
      },
      "better-paseo-antigravity-loki": {
        "label": "Loki · 共享大脑",
        "command": [
          "/Users/YOUR_USER/.local/bin/wanda",
          "-p",
          "loki",
          "acp-proxy",
          "acp",
          "--disable-telemetry",
          "--process-per-session"
        ]
      },
      "wanda-karen": {
        "extends": "pi",
        "label": "Karen · 共享大脑"
      }
    }
  }
}
```

### `~/.wanda/paseo-providers.json` (`chmod 600`)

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

Notes:

- Do not add `"extends": "acp"` to `better-paseo-antigravity-*` entries. Without `better-paseo-antigravity`, use `"extends": "acp"` under a normal ID such as `wanda` or `wanda-loki`.
- After adding or removing `better-paseo-antigravity-*` slots, run `paseo plugin reload better-paseo-antigravity && paseo reload`.
- Do not attach a second MCP server named `wanda-brain` to a bound Pi, Claude Code or Codex provider, or Paseo will reject the duplicate server name at session open.
- Never launch `wanda acp-proxy` via `pnpm`, whose banners can corrupt ACP stdout.
- Point `AGY_BINARY` to the official `agy` binary—never back to `wanda acp-proxy`.

## Security & Operational Boundaries

- Reserved built-in providers (`pi`, `codex`, `claude`, `better-paseo-antigravity`, etc.), background agents, and `purpose: "history"` opens are always skipped by `paseo-wanda-brain`.
- Global config errors in `~/.wanda/paseo-providers.json` (corrupt JSON, symlinks, wrong permissions, oversize > 64 KiB) are logged and skipped without blocking unrelated native providers.
- `paseo-wanda-brain` never reads bot `.env` files and spawns `wanda` with a minimal OS/runtime environment allowlist (zero host credential leakage).
- Session bindings and canonical brain directories (`defaultCwd`) are frozen at `agent.open.before` and re-verified before every archived message; revoking `archiveHistory`, removing a mapping, changing `DEFAULT_CWD`, or swapping the directory with a symlink stops archiving immediately.
- Bot-level `HISTORY_ARCHIVE_ENABLED=false` and `WANDA_MCP_ENABLED=false` always take precedence over mapping flags.
- Manual Paseo providers not created by Wanda are never deleted by `wanda paseo unlink` (for manual Pi, Claude Code or Codex providers, only the `~/.wanda/paseo-providers.json` mapping is removed).

## Troubleshooting

- `paseo-wanda-brain` not loading: check `paseo plugin ls` and `paseo plugin logs paseo-wanda-brain`; verify `"pluginsEnabled": true` in `~/.paseo/config.json`.
- New `better-paseo-antigravity-*` slot does not appear in Paseo: ensure `better-paseo-antigravity >= 0.12.0` is enabled and run `paseo plugin reload better-paseo-antigravity && paseo reload`.
- `unsafe_config_permissions` on `paseo-providers.json`: verify file ownership matches your user and run `chmod 600 ~/.wanda/paseo-providers.json`.
- `wanda paseo status --all` reports `drift`: run `wanda paseo sync --all --reload` to align launch commands or check whether a provider is marked `enabled: false`.
