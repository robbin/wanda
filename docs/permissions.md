# Wanda Permission Policy & Approval Guide

English | [简体中文](./permissions.zh-CN.md) · [Back to README](../README.md) · [Usage Guide](./usage-guide.md) · [Detailed Reference](./reference.md)

## Choose one mode

Use `/mode` to switch and `/status` to check the effective mode, even before a session starts. A saved preference takes precedence over the backend's initial setting (`PI_APPROVAL_MODE`, `CLAUDE_APPROVAL_MODE` or `CODEX_APPROVAL_MODE`, all initially `default`).

| Mode | Safe reads and mounted read-only Brain tools | Ordinary edits, commands, memory/knowledge writes and external MCP | High-risk actions and Cron writes |
| --- | --- | --- | --- |
| `default` | Allow | Allow | Ask once per call |
| `auto` | Allow | Allow | Allow, including destructive operations |
| `plan` | Allow | Deny without a card | Deny without a card |

The table applies to interactive sessions and tools the backend exposes. Protocol and identity checks still apply in `auto`. Use `default` for everyday work; you do not need full access to edit code. Switching modes expires outstanding approvals. Approval cards offer only one-time decisions, not persistent grants.

On all four backends, `cron_list` is read-only. Each `cron_upsert` or `cron_delete` in `default` needs one confirmation. The card shows the job after merging the patch, or the current job for deletion. Check the trigger, destination, prompt, execution mode and any `preflight` command. Approval covers that write only. `plan` denies it without a card; interactive `auto` delegates the write without prompting. Neither mode bypasses the destination allowlist or file version check.

Cards show why the tool needs approval and, when known, the operation and command line number. Long summaries are redacted before truncation. When line numbers still match, the card shows the lines around the flagged command. If the arguments conflict or the summary omits details you need, deny the request and ask for a clearer command.

On agy, denying one action lets the model continue with an alternative, including in an interactive `/bg` task. Only the new reply and its file requests are delivered. If the task ends without a new reply, Wanda reports that it stopped. Earlier steps are not automatically undone.

## Capability limits come before approval

`CapabilityPolicy` sets the outer limit on what a session can do. `ApprovalMode` decides which calls inside that limit need confirmation. For example, with `WANDA_DISABLE_SHELL=true`, switching to `auto` cannot restore Bash. Without a policy, the normal local defaults are unchanged. Hosts can pass a structured `capabilityPolicy` to `createSessionClient` or `SessionManager` from `wanda/core`.

For each call Wanda can intercept:

1. Validate the protocol, tool name, MCP identity and input schema. Reject malformed calls.
2. Check mandatory capabilities. Reject excluded tools and servers without an approval card. The controlled file server also checks the actual target on every operation.
3. Apply `auto`, `plan` or `default` within those limits.
4. In `default`, classify risk and ask once when necessary. Policy denials do not count as human refusals.
5. Redact credentials from outbound results, errors, logs and archived text.

### What each backend can guarantee

| Capability | Pi | Claude | Codex | agy |
| --- | --- | --- | --- | --- |
| Shared path and command risk checks | enforced | bestEffort | bestEffort | bestEffort |
| Outbound credential redaction in Wanda | enforced | enforced | enforced | enforced |
| Shared security instructions in the prompt | enforced | enforced | enforced | enforced |
| Disable native shell | enforced | enforced | unsupported | unsupported |
| Tool/server allowlists and discovery restrictions | enforced | enforced | unsupported | unsupported |
| Restrict file tools to approved roots via `wanda-fs` | enforced | enforced | unsupported | unsupported |

`enforced` applies at the stated boundary. For example, Wanda inserts the security instructions even with a custom channel introduction; it cannot guarantee model compliance. `bestEffort` covers only reported operations. `unsupported` means the adapter cannot impose that restriction.

With `failClosed: true` (the default), startup and session creation or resume require `enforced` for every requested constraint. Invalid policies always fail (`invalid_policy`); insufficient capabilities fail with `unsupported_capability`. Explicit `failClosed: false` permits unsupported backends, not equivalent isolation. Codex and agy can still deny callbacks they receive, but cannot block calls they never see. Neither mounts Wanda's Brain server when it is explicitly excluded.

The same policy applies after idle reconnects, to background and scheduled tasks, and across `/compact` and `/mode`. Saved mode preferences cannot relax it. On Pi and Claude, an unavailable required file server blocks launch by default. A mismatched tool or server handshake terminates the affected process.

### Combining allowlists

- Omitted or empty `allowedTools` adds no tool filter. Otherwise names must match exactly. Explicit bans such as `disableShell` take precedence.
- Omitted `allowedMcpServers` adds no server filter; `[]` disables all MCP. Without a server list, a nonempty tool list also filters MCP tools.
- With a server list, check the server first. A native-only tool list leaves approved servers' tools available. Including any `mcp__` entry also requires an exact MCP tool match. For example, server `wanda-fs` exposes `mcp__wanda_fs__fs_read` on Pi and `mcp__wanda-fs__fs_read` on Claude. Allowlisting a tool does not install it.

## Upgrading from earlier versions

- Remove `PERMISSION_POLICY=strict` from `.env`. It no longer prompts for ordinary edits, commands or MCP calls in `default`. High-risk actions still require confirmation. Choose `/mode plan` for read-only work.
- The old `accept-edits` setting and saved session preferences map to `default`. No manual state editing is needed.
- Before upgrading to v3.3, inspect `schedules.json`, especially jobs with `full`, `auto` or a preflight script. Valid jobs with `enabled: true` (also the default when omitted) are eligible to run even if never previously approved. Set `enabled: false` on anything you want to keep paused. No approval migration is required.

## Filesystem and backend boundaries

For native file tools, Claude and Codex check canonical write targets against the working directory, `KNOWLEDGE_ROOT` and `ALLOWED_CWD_ROOTS`. Existing targets must be regular files. Normal parent navigation and in-scope links work; dangling links, ambiguous link/parent traversal and escapes do not qualify for silent approval. Reads may reach outside those roots, but sensitive and protected state targets are checked. These checks cannot inspect every indirect access inside a command.

- agy checks the paths and commands forwarded over ACP, not the resolved filesystem. In `plan`, it blocks web fetches and web searches. Only a unique one-time allow option can be selected automatically in interactive use. An unsupported native mode is reset to `default` and verified; a failed reset blocks further prompts.
- Pi checks each tool call, including nested calls, through a dependency-free extension. Without an explicit policy, neither Pi nor agy restricts file access to Wanda roots.

### Restricted Pi sessions

Disabling only the shell (`WANDA_DISABLE_SHELL=true`) preserves the normal Pi profile and resource discovery. Tool or MCP allowlists, filesystem restrictions and `disableUntrustedExtensions` use a temporary private profile. Under any of these restrictions Wanda passes `--no-approve` and rejects `defaultProjectTrust` in projected settings so a workspace cannot gain automatic trust and override MCP registrations before the handshake. By default only bounded, regular, single-link `auth.json` and `models.json` files are copied; changes are not written back.

When copying these files for restricted chat, Wanda reads from `PI_CODING_AGENT_DIR` (default `~/.pi/agent`). Both restricted chat and Pi review expand `~` and `~/` against `HOME`. With `PI_CODING_AGENT_DIR=""`, restricted chat skips both provider files and review uses an empty temporary profile. Neither falls back to `~/.pi/agent`. Unrestricted chat follows Pi's native behavior.

Hosts can pass `piProfileFiles` to `createSessionClient`, mapping up to 32 unique, case-insensitive JSON filenames to trusted absolute source paths (e.g. `{ "settings.json": "/opt/agent/settings.json" }`). A non-empty map always creates a private profile. Each launch copies valid UTF-8 JSON (≤ 1 MiB per file) with mode `0600`. Symlinks, multiply linked files, sensitive or protected state paths, destination subdirectories and the reserved names `mcp.json`, `mcp-auth.json`, `auth.json`, `oauth.json`, `models.json`, `models-store.json` and `trust.json` are rejected. Any projection failure prevents startup.

Projected `settings.json` must be an object. Wanda always rejects `apiKeys`, even without a policy, because Pi migrates this field into credential storage. With `disableUntrustedExtensions`, omit `packages`, `extensions`, `mcpServers`, `skills`, `prompts` and `themes`, even if empty: Pi can install packages despite `--no-extensions`. Any `allowedMcpServers` list also forbids `mcpServers`. These checks ignore case. Settings such as `compaction` and separately approved extension JSON files are copied unchanged.

`disableUntrustedExtensions` disables extension, skill, template and context discovery and ignores project settings. Hosts can still provide audited absolute `piExtensions` paths to `createSessionClient`; their tools remain subject to policy. Persistent sessions can load explicitly supplied skill directories. Pi removes prohibited shell and file tools from its native set; `disableDynamicToolDiscovery` also removes `codemode` and `tool_search`. Wanda verifies the extension, policy digest, mode and exposed tools before accepting the session and rechecks after mode changes and compaction.

Hosts can register trusted stdio programs with `piMcpServers` on `createSessionClient("pi", …)`, for example `[{ name: "doc-tools", command: "node", args: ["/opt/docs.js"] }]`. Each `PiMcpServerConfig` may also include string-valued `env` and a `description` of up to 512 characters. To keep values literal, Wanda rejects `env` values starting with `!` or containing `$` before Pi can interpret them. Names must be unique, at most 48 characters, match `^[a-z0-9]+(?:-[a-z0-9]+)*$` and exclude `wanda-brain` and `wanda-fs`. Direct tool names must have exactly three `__`-separated segments. Use `doc-tools` in `allowedMcpServers` and the direct name (e.g. `mcp__doc_tools__search`) in an exact tool list. An allowlist alone never registers a server.

Active registrations use a private profile, disable project approval and reject projected `defaultProjectTrust` and `mcpServers`. Only registered servers can expose direct tools in these sessions. Approve the executable and its arguments separately from the tool policy: Wanda controls tool calls, not the program’s internal behavior.

### Controlled file tools on Pi and Claude

With `filesystem.enforceRoots: true`, specify at least one absolute path in `allowedRoots`. A filesystem policy disables native file tools. Allow the separate `wanda-fs` server for bounded UTF-8 reads (`fs_read`), listings (`fs_list`) and literal searches (`fs_search`). Atomic writes (`fs_write`) and exact replacements (`fs_edit`) are unavailable in `plan` and in unattended tasks without full execution access. Even with full access, unattended tasks cannot write `schedules.json` through `wanda-fs`. In `default`, sensitive writes (including `BOT.md`, `MEMORY.md`, `schedules.json` and `.agents/skills/*/SKILL.md`) require one-time approval. Disabling the server does not restore native file tools.

Relative paths start at the session working directory. Each operation checks containment and blocks symlinks, multiply linked files, non-regular files, sensitive files and protected state. `deniedPaths` hides whole subtrees and `readOnlyPaths` prevents writes. These checks also apply in `auto`.

Recoverable deletion is off by default. To enable `fs_trash`, configure `filesystem.trash` with absolute paths for its private store (`dir`), metadata base (`relativeTo`), lock (`lockPath`) and permitted roots (`includePaths`). Only files below those roots qualify. Use `excludePaths` to protect subtrees. The store and lock are off limits to file tools.

- Use `fs_trash` only when the user explicitly requests deletion. Read first: `fs_read` returns `content` and a `version` (SHA-256 of all original bytes, even for a masked or partial read). Pass that version as `expectedVersion`. If the file changed, reread and review. Never retry a result with `stopRetry: true`.
- Each call needs one-time approval in `default`. Interactive `auto` skips confirmation, not the path or version checks. `plan` and unattended tasks cannot use `fs_trash`, even with full execution access.
- The host can recover the copy using `trashId` before `expiresAt`. Defaults: 30 days, 50 MiB per file, 200 MiB total, 500 entries. A full store rejects new deletions rather than evicting unexpired copies.

These are tool boundaries, not an OS sandbox. For file isolation also disable shell and dynamic discovery and restrict extensions and MCP servers. The same filesystem roots and denied paths also restrict `[[send-file: ...]]`, in addition to the normal outbound roots. `wanda-brain` retains its own access scope.

## Pi extension tools

Without a capability policy, in `default`, ordinary Pi extensions such as `web_search`, `fetch_content` and `get_search_content` run without a prompt. Wanda checks top-level command and path arguments, including lists. It treats paths as potential write targets, but does not interpret search terms, URLs or body text as shell commands.

Sensitive commands or paths, ambiguous or oversized inputs, delete tools, file-tool aliases, spoofed native names, bare Brain names and unverified MCP identities require one-time approval. Invalid tool identifiers are denied without a card. In `plan` and unattended isolated tasks, only safe reads pass without a card; other calls are blocked unless the mode is `auto`.

## Claude Code approval boundaries

Claude uses native `default` outside `plan` and routes known tool requests to Wanda over stdio. Invalid calls, unmounted tools, external MCP, subagents and background execution tools stay unavailable. Native file approval callbacks are best effort and cannot guarantee read confinement.

Wanda selects native tools with `--tools` and uses `--disallowedTools` for policy exclusions and MCP writes in `plan`. `disableShell` removes `Bash`; an allowlist can exclude `WebFetch` and `WebSearch`. A filesystem policy removes `Read`, `Glob`, `Grep`, `Edit`, `Write` and `NotebookEdit`. `--strict-mcp-config` is always on; only permitted `wanda-brain` and `wanda-fs` servers are mounted.

On every `system/init`, Wanda checks that all advertised tools are allowed, that the connected servers exactly match the mounts and that every permitted `wanda-fs` tool is present. No tool call is accepted before verification. In `plan`, only permitted `Read`, `Glob`, `Grep` and read-only MCP tools are exposed. Crossing the plan boundary requires an idle restart and resume.

## Codex approval boundaries

Codex checks patch sources, move destinations and shell working directories. Deletions require confirmation in `default`. If the bounded patch index evicts metadata, the card warns that targets are unverified. Known invalid or reused associations are denied. In `plan`, Codex uses a read-only sandbox with networking off. Only verified shell reads, listings and searches without unknown actions, sensitive paths or output redirection qualify. External MCP and interactive forms are denied. Interactive `auto` uses native `never`; unexpected approval requests still undergo protocol checks. An unattended full-access thread with a read-only Cron mount uses `untrusted` so Wanda can check reported patch targets without asking the user.

## High-risk actions in `default`

### 1. Destructive Deletes & Data Wipes

- Delete tools (`kind === "delete"`, `delete_file`, etc.)
- `rm` with `-r`, `-f`, `--recursive`, or `--force` (including absolute paths, combined flags like `-rfv`, `command`/`env`/`env -S` wrappers, compound statements, and command substitutions)
- `rmdir`, `shred`, `unlink`, `truncate`, `mkfs*`, `dd if=`, `diskutil erase*`, `find ... -delete`

### 2. Credential & Secret Reads or Writes

- Flagged for both file tools and shell commands: `.env` and `.env.*` (exempting `.env.example`, `.env.sample`, `.env.template`), `.ssh/`, `.aws/`, `.gnupg/`, `.kube/`, `auth.json`, `mcp-auth.json`, `.netrc`, `.npmrc`, `.pypirc`, `id_rsa`, `id_ed25519`, `id_ecdsa`, `credentials`, `*.pem`, `*.key`, `*.p12`, `*.pfx`
- Process environments: `/proc/*/env*`, including `/proc/self/environ`, `/proc/thread-self/environ` and numeric PID paths.
- Environment dumps: bare `env`, `env -0`, `env FOO=1` without a command, `printenv`, `export -p`, `declare -x`, `typeset -x` and argument-free `set`. A wrapper such as `env NODE_ENV=test pnpm test` is still assessed by the command it runs.
- High-confidence credential expansions such as `$DEEPSEEK_API_KEY`, `${OPENAI_API_KEY}`, `$TELEGRAM_BOT_TOKEN` and variables ending in `_SECRET_KEY` or `_PRIVATE_KEY`.
- macOS Keychain lookups: `security find-generic-password`, `security find-internet-password`

### 3. Direct Writes to Bot Core Files, State, and System Config

- Plain reads are allowed (`cat BOT.md`, `cat /etc/hosts`, `cat schedules.json`, even `cat /etc/hosts > hosts-copy`); writes, edits, output redirections, moves, and deletes are gated:
  - `BOT.md` and direct file edits to `MEMORY.md` (cooperative `wanda-brain` `memory_write` MCP is allowed in `default`)
  - Wanda state paths: `state/`, `pi-sessions/`, `schedules.json`, `state.json`, `restart-guard.json`, `cron-*.json`, `review-*.json`, `skill-*.json`
  - System & shell startup files: `/etc/`, `/private/etc/`, `.zshrc`, `.zprofile`, `.zshenv`, `.bashrc`, `.bash_profile`, `.profile`

### 4. Privilege Escalation, Power Control & Piped Shell Execution

- `sudo`, `doas`, `su`, `launchctl`, `systemctl`, `service`, `shutdown`, `reboot`, `halt`, `poweroff`
- Commands piped (`|`, `|&`, including across newlines/comments) into `sh`, `bash`, `zsh`, `dash`, `ksh`, or `eval`

### 5. Destructive Git operations

Wanda asks before `git push` with `-f`, `--force`, `--mirror`, a forced refspec such as `+main`, `--force-with-lease` or `--force-if-includes`, as well as `git reset --hard` and `git clean -f` (including `-fd` and `-fx`). A clean dry run (`-n` or `--dry-run`) is exempt. Ordinary commits and non-forced pushes do not need approval by themselves.

### 6. Shell syntax and ambiguous requests

- Wanda checks `$(...)` and nested `sh -c` scripts up to three levels deep, sharing a budget of 512 segments and 65,536 characters, counting nested scripts again. A benign substitution can supply a value, but not the executable, working directory or a write destination.
- One literal heredoc per command line is supported with a single-quoted delimiter, such as `python3 - <<'PY'` or `node - <<'JS'`. The closing delimiter must stand alone; `<<-` also permits leading tabs. Redirections are still checked. Feeding a heredoc to a shell or registering a `trap` action requires approval. Temporary directories are not exempt from deletion checks.
- Literal heredoc bodies, Python `-c` and JavaScript `-e`/`--eval` or `-p`/`--print` are checked for direct credential, protected state and core file paths. This guardrail is not a language static analyzer or OS sandbox; it cannot reliably recognize dynamically constructed paths.
- Backticks, process substitutions, subshells, arithmetic expansion, unsupported heredocs and over-budget commands require approval. Single-quoted shell text stays literal unless passed for execution. Conflicting MCP identities and missing commands or file targets are not silently approved; malformed requests may be rejected outright.

## Credential redaction

In every mode Wanda masks registered secrets and their JSON-escaped forms at outbound and archive boundaries. It also recognizes common API keys, GitHub tokens, AWS access key IDs, `Authorization: Bearer` credentials and PEM private-key blocks. Streaming output temporarily masks possible credential prefixes across chunks and reassesses the complete text on normal completion. Pattern matching cannot recognize every secret and does not replace access controls.

## Three consecutive denials

Three explicit denials stop the current turn on all four backends. A manual allow, new input, mode switch or new session resets the streak. Silent approvals, timeouts and withdrawals neither count nor reset it. A background job has its own counter and cannot cancel the foreground turn.

## Special tasks

Each isolated task verifies its actual mode before sending the prompt. If the backend cannot confirm the requested mode, the task fails.

- `/btw` always uses `plan`. `/bg` runs on the current client and inherits the chat's mode. Its cards are labeled with the task ID.
- Local edits to `schedules.json` take effect according to `enabled`. `/cron show <id>` inspects a job; `/cron on <id>` enables it. Neither is a second approval step.
- Scheduled and manual Cron runs use isolated sessions without interactive approval. agy and Pi default to `full`; Claude and Codex default to `plan`. On every backend, `full` and legacy `auto` grant unattended full access. Other supported modes run as `plan`. Preflight scripts run locally even in `plan`; inspect their contents separately.
- Unattended agents must not change schedules, even in `full` or `auto`. At most `cron_list` is mounted. The Brain server rejects direct write calls, `wanda-fs` protects the schedule file, and Wanda denies intercepted native writes to it before auto-approval.

These are guardrails, not an OS sandbox. Trusted extensions, scripts and MCP servers can act with your OS account's permissions. Apply skill and review proposals only after checking the proposed changes.
