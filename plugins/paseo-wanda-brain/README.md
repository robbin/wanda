# Wanda Shared Brain (Paseo Hook Plugin)

English | [简体中文](./README.zh-CN.md) · [Full Paseo Guide](../../docs/paseo.md)

A minimal server-only [Paseo](https://paseo.sh) hook plugin that attaches any Wanda bot's shared brain (`shared/USER.md`, `BOT.md`, `MEMORY.md`, topic memory, skills index, `KNOWLEDGE_ROOT` guidance, and `wanda-brain` stdio MCP server) to configured Paseo custom providers—especially Claude Code (`extends: "claude"`), Codex (`extends: "codex"`), and Pi Agent (`extends: "pi"`) or other non-ACP providers that cannot use `wanda acp-proxy`.

## How it works

Rather than reimplementing Wanda's security checks or redaction rules, this plugin is a thin Paseo protocol adapter:

- On `agent.open.before`, it delegates to `wanda [-p <profile>] brain-context --cwd <cwd> --json` to retrieve the shared-brain instructions and `wanda-brain` MCP definition, reusing Wanda's full path isolation, `KNOWLEDGE_SKILLS`, `SHARED_CONTEXT_ENABLED`, and symlink protections.
- On `agent.turn.after`, it fetches the completed turn's `entries[].item` messages (paginating by `turnId` with `wholeTurns: true`) and delegates to `wanda [-p <profile>] history append --stdin --json` with a deterministic idempotency key so Wanda's full redaction and safe append logic are reused without duplication.
- The plugin itself never reads any bot `.env` file.

## Setup

### Quickest way (recommended)

Run one command from Wanda to configure both `~/.paseo/config.json` and `~/.wanda/paseo-providers.json` automatically:

```bash
wanda paseo sync --all --install-plugin --reload
# Preview changes first without writing:
wanda paseo sync --all --dry-run
# Inspect current status:
wanda paseo status --all
```

### Manual setup

### 1. Define a custom provider in `~/.paseo/config.json`

```json
{
  "agents": {
    "providers": {
      "wanda-karen": {
        "extends": "pi",
        "label": "Karen · Shared Brain",
        "models": [
          {
            "id": "ollama-cloud/deepseek-v4.1-flash",
            "label": "DeepSeek V4.1 Flash",
            "isDefault": true,
            "thinkingOptions": [
              { "id": "low", "label": "Low" },
              { "id": "high", "label": "High", "isDefault": true },
              { "id": "max", "label": "Max" }
            ]
          }
        ]
      }
    }
  }
}
```

### 2. Map Paseo provider IDs to Wanda profiles in `~/.wanda/paseo-providers.json`

```json
{
  "wandaBinary": "/path/to/.local/bin/wanda",
  "providers": {
    "wanda-karen": {
      "profile": "karen",
      "archiveHistory": true
    }
  }
}
```

- `profile`: `"default"` maps to Wanda's default bot; a named bot such as `"karen"` invokes `wanda -p karen ...`.
- `archiveHistory` / `mcpEnabled` (optional): can only tighten (disable) features; a bot's own `HISTORY_ARCHIVE_ENABLED=false` or `WANDA_MCP_ENABLED=false` always wins.
- Do not mount another MCP server named `wanda-brain` on the same bound provider, or Paseo will reject the duplicate server name at session open.

### 3. Install the plugin and reload Paseo

From the Paseo Plugin Marketplace (listed as `robbin/wanda-brain`): open `Settings -> Plugins` in Paseo, search for `wanda-brain`, and install it directly.

From a Wanda release install (no `pnpm install` required at runtime):

```bash
paseo plugin install ~/.wanda/app/plugins/paseo-wanda-brain
paseo reload
```

Or directly from GitHub:

```bash
paseo plugin install git:robbin/wanda:plugins/paseo-wanda-brain --ref v2.5.2
paseo reload
```

From a source checkout (when developing or running plugin tests):

```bash
cd /path/to/wanda/plugins/paseo-wanda-brain
pnpm install
pnpm run typecheck
pnpm test
paseo plugin install /path/to/wanda/plugins/paseo-wanda-brain
paseo reload
```

## Security boundaries

- Only provider IDs explicitly listed in `~/.wanda/paseo-providers.json` are touched; built-in `pi`, `codex`, `claude`, `better-paseo-antigravity`, and all other providers are left untouched.
- `~/.wanda/paseo-providers.json` is read with `O_NOFOLLOW | O_NONBLOCK`, single-link regular-file verification, and a 64 KiB cap; parse failures never echo file contents into logs.
- All bot `.env`, memory, skill, path-isolation, redaction, and history-write boundaries are enforced by Wanda's own CLI (`brain-context` and `history append`).
- `agent.open.before` reads the binding and archive policy once. Removing, rebinding or disabling a mapping does not revoke an open agent. Close or archive the agent to stop it immediately; reopen to pick up changes. Each append still checks `defaultCwd`.
- Background agents and `purpose: "history"` opens are skipped automatically.
