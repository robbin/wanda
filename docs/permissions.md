# Wanda Permission Policy & Approval Guide

English | [简体中文](./permissions.zh-CN.md) · [Back to README](../README.md) · [Usage Guide](./usage-guide.md) · [Detailed Reference](./reference.md)

## Quick Start

You do not need to memorize combinations for daily use—three rules cover almost everything:

- Leave the default as-is (`PERMISSION_POLICY=relaxed` + `/mode default`): ordinary file reads/edits, `git` commands, dev tools, and external MCP tools run silently without prompts, while high-risk redlines ask for once-only confirmation.
- Want zero prompts temporarily (even for redlines): send `/mode auto` in Telegram.
- For read-only analysis without writes or other commands, send `/mode plan`.

All four backends favor ordinary work under `relaxed`. Keep `/mode default` for everyday edits; you do not need `auto`.

## Claude Code approval boundaries

- `CLAUDE_APPROVAL_MODE` sets the initial mode; a saved Claude mode wins. Outside plan, native mode stays `default`. Session `permissions.ask` rules route decisions over stdio to Wanda. Grants are once-only; three consecutive denials interrupt the turn. External MCP, subagents and background execution tools are unavailable.
- `default` and `accept-edits` follow the matrix and redlines below. In `auto`, Wanda allows known valid tools (even redlines), not Claude's classifier, `acceptEdits` or `bypassPermissions`. Unknown, malformed and unscoped calls remain denied. Unattended runs never send cards and deny all questions.
- `plan`, `/btw` and non-full Cron expose only `Read,Glob,Grep` and read-only Brain tools. No shell, edits, web or exit-plan tools. Crossing the plan boundary requires an idle restart and resume. This restricts tools, not filesystem access: searches can still encounter secrets. User and managed settings must be trusted.

## Codex approval boundaries

`CODEX_APPROVAL_MODE` sets the initial mode. A saved Codex `/mode` takes precedence; another backend’s `auto` is not inherited. Codex approvals are once-only.

- `relaxed` + `default` or `accept-edits`: ordinary patches and shell commands in the working directory, `KNOWLEDGE_ROOT` or `ALLOWED_CWD_ROOTS` run without prompts. Valid external MCP calls also pass; case-spoofed `wanda-brain` names are rejected.
- Codex reads local files through the shell. In `strict` and `plan`, a pure read requires a nonempty list of `read`, `listFiles` or `search` actions. Wanda checks raw and resolved paths and the command itself. Sensitive paths, unknown actions or output redirection disqualify the read.
- `plan` uses a read-only sandbox with networking off. It denies writes, non-read-only commands, external MCP and interactive forms. `auto` disables approvals; other modes use `untrusted`. Only `plan` has filesystem sandboxing. Wanda can only check requests the CLI sends.
- Every patch path and both sides of a move are checked. Missing, ambiguous, expired or over-budget associations are denied. Grants are once-only; three consecutive manual denials interrupt just that turn.

## Two Layers: Policy vs. Mode

On `agy`, Pi, Claude Code and Codex, the profile policy and the current session mode are separate settings:

### 1. Profile Policy (`PERMISSION_POLICY` in `.env`, 2 levels)

Sets the profile's baseline behavior once:

- `relaxed` (default, convenience-first): silently allows ordinary reads/writes, regular shell commands, `wanda-brain` tools, and external MCP tools; prompts only on high-risk redlines.
- `strict` (conservative): auto-allows only non-credential reads and read-only `wanda-brain` tools; prompts on writes, shell commands, `memory_write`, `knowledge_capture`, and external MCP tools.

### 2. Session Mode (`/mode` in Telegram, 4 levels)

Maps to the underlying agent CLI's session mode so you can adjust on the fly:

- `default`: standard interactive mode (with `relaxed`, this is the daily convenience-first guardrail).
- `accept-edits`: same as `default` under `relaxed`; under `strict`, auto-allows ordinary file writes while still prompting on shell commands and external MCP tools.
- `auto`: full auto-approve regardless of `relaxed` or `strict` (bypasses redlines).
- `plan`: allow safe reads only, regardless of policy. Never auto-approve writes, other commands or external MCP.

### Behavior Matrix

| Policy & mode | Non-credential reads | Ordinary writes | Ordinary shell (incl. `git`/dev) | `wanda-brain` `memory_write` | External MCP | High-risk redlines |
| --- | --- | --- | --- | --- | --- | --- |
| `relaxed` + `default` (default) | Allow | Allow | Allow | Allow | Allow | Ask (once-only) |
| `relaxed` + `accept-edits` | Allow | Allow | Allow | Allow | Allow | Ask (once-only) |
| `strict` + `default` | Allow | Ask | Ask | Ask (once-only) | Ask | Ask (once-only) |
| `strict` + `accept-edits` | Allow | Allow | Ask | Ask (once-only) | Ask | Ask (once-only) |
| Any policy + `auto` | Allow | Allow | Allow | Allow | Allow | Allow |
| Any policy + `plan` | Allow | Block | Block | Block | Block | Block / once-only |

Tip for `agy`: stay on `default` (with `PERMISSION_POLICY=relaxed`) rather than `accept-edits`. In `accept-edits`, `agy` approves file edits internally before sending requests to Wanda, so Wanda cannot intercept direct edits to `.env` or `BOT.md`. Staying on `default` + `relaxed` gives the same zero-friction experience while still guarding sensitive file writes.

## High-Risk Redlines (Always Once-Only)

Outside `auto` mode, matching any redline below always requires explicit once-only approval, hides `allow_always`, and cannot be added to session-level temporary grants:

### 1. Destructive Deletes & Data Wipes

- Delete tools (`kind === "delete"`, `delete_file`, etc.)
- `rm` with `-r`, `-f`, `--recursive`, or `--force` (including absolute paths, combined flags like `-rfv`, `command`/`env`/`env -S` wrappers, compound statements, and command substitutions)
- `rmdir`, `shred`, `unlink`, `truncate`, `mkfs*`, `dd if=`, `diskutil erase*`, `find ... -delete`

### 2. Credential & Secret Reads or Writes

- Flagged for both file tools and shell commands: `.env` and `.env.*` (exempting `.env.example`, `.env.sample`, `.env.template`), `.ssh/`, `.aws/`, `.gnupg/`, `.kube/`, `auth.json`, `mcp-auth.json`, `.netrc`, `.npmrc`, `.pypirc`, `id_rsa`, `id_ed25519`, `id_ecdsa`, `credentials`, `*.pem`, `*.key`, `*.p12`, `*.pfx`
- macOS Keychain lookups: `security find-generic-password`, `security find-internet-password`

### 3. Direct Writes to Bot Core Files, State, and System Config

- Plain reads are allowed (`cat BOT.md`, `cat /etc/hosts`, `cat schedules.json`, even `cat /etc/hosts > hosts-copy`); writes, edits, output redirections, moves, and deletes are gated:
  - `BOT.md` and direct file edits to `MEMORY.md` (cooperative `wanda-brain` `memory_write` MCP auto-allows under `relaxed`)
  - Wanda state paths: `state/`, `pi-sessions/`, `schedules.json`, `state.json`, `restart-guard.json`, `cron-*.json`, `review-*.json`, `skill-*.json`
  - System & shell startup files: `/etc/`, `/private/etc/`, `.zshrc`, `.zprofile`, `.zshenv`, `.bashrc`, `.bash_profile`, `.profile`

### 4. Privilege Escalation, Power Control & Piped Shell Execution

- `sudo`, `doas`, `su`, `launchctl`, `systemctl`, `service`, `shutdown`, `reboot`, `halt`, `poweroff`
- Commands piped (`|`, `|&`, including across newlines/comments) into `sh`, `bash`, `zsh`, `dash`, `ksh`, or `eval`

### 5. Malformed, Spoofed, or Over-Budget Requests (Fail-Closed)

- Malformed or inconsistent MCP payloads (`rawInput`/`args`/`title` mismatch, case-spoofed `Wanda-Brain`), or duplicate colliding `optionId` entries
- Missing path on write/edit/move tools or missing command on shell tools
- Commands exceeding parser budgets (> 64 KiB, nesting depth > 16, > 512 segments, heredocs inside `$(...)`, or unclosed quotes/parens/`case`)

### Ordinary Dev Operations Allowed Silently Under `relaxed`

- All `git` commands (`git push`, `git rebase`, `git reset`, `git clean`, `git branch -D`, etc.)
- Regular build, test, network, and remote ops tools (`npm`/`pnpm`/`uv`, `curl`/`wget`, `gh`, `ssh`/`scp`/`rsync`, `rg`/`grep`, ordinary pipes and globs)
- All `wanda-brain` tools (read-only `memory_read`, `session_search`, `knowledge_search`, `knowledge_overview`, `knowledge_links`, `knowledge_health`, plus controlled writes `memory_write` and `knowledge_capture` outside `plan` mode) and mounted external MCP tools (such as `chrome-devtools`, `paseo`)

## Session Temporary Grants & Consecutive-Denial Circuit Breaker

### Session Temporary Grants

- On backends supporting session grants, non-redline approval cards (such as under `strict`) offer an "Allow similar for session" button.
- Grants live only in memory per session (scoped to the tool or specific MCP server/tool), clear automatically on `/mode` changes, `/new`, or restart, and invalidate stale pending cards.
- Even when a tool has an active session grant (e.g. `bash` or `run_command`), any later invocation hitting a redline still requires once-only confirmation.
- Wanda's `agy` forwarding layer always selects a single unambiguous `allow_once` option (never `allow_always`).

### Consecutive 3-Denial Circuit Breaker

- Three consecutive explicit user denials in the same session trip the breaker (reset by any approval, new user input, mode switch, or session boundary; timeouts and cancels do not count):
  - `pi` backend: returns a hard-stop tool reason instructing the model to pause and ask the user.
  - `agy` backend: responds with the denial, cancels the active turn, and notifies you in Telegram to guide the next step.
  - `codex` backend: interrupts only the current turn, leaving other threads running.
- The breaker does not change system prompts or invalidate the prompt cache.

## Special Tasks (`/btw`, `/bg`, Cron)

- `/btw` (quick ask): always uses an isolated `plan` session. Safe reads, including verified Codex local reads, are allowed; writes and other commands are declined.
- `/bg` (background task): inherits the chat's `/mode` and `PERMISSION_POLICY`; ordinary work runs silently under `relaxed`, redlines pop up `[Background Task #id]` once-only cards, and an independent 3-denial breaker stops only that background job without disturbing foreground turns.
- agy / Pi Cron (scheduled tasks): runs in unattended isolated sessions defaulting to `full` (mapped to `auto`); schedule creation/updates remain gated by 64-char SHA-256 digest review.
- Codex / Claude Code Cron: omitted mode, `auto`, and manually triggered unapproved jobs run as `plan`. Only explicit `mode: "full"` with the current digest approved disables approvals. Old grants from other backends do not count. `/bg` inherits the foreground mode; `/btw` always uses `plan`.

## Honest Boundary

Wanda's permission layer is a convenience and footgun-prevention guardrail for single-user workflows—not an OS sandbox. Indirect actions inside scripts, trusted extensions or MCP servers, and sessions switched to `/mode auto` are outside static rule checks. Run `/status` at any time to verify the active policy.
