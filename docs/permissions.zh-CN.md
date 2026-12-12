# Wanda 权限策略与审批指南

[English](./permissions.md) | 简体中文 · [返回 README](../README.zh-CN.md) · [使用边界指南](./usage-guide.zh-CN.md) · [详细参考手册](./reference.zh-CN.md)

## 一句话快速上手

日常使用不需要背各种模式组合，记住三件事就够了：

- 平时保持默认即可（`PERMISSION_POLICY=relaxed` + `/mode default`）：正常读写代码、跑 `git`、调外部 MCP都不弹窗，只有撞上高危红线才弹单次确认。
- 临时想彻底放飞、连红线也不弹窗：在 Telegram 发 `/mode auto`。
- 只需读取和分析，不允许写入或执行其他命令：发 `/mode plan`。

四个后端在默认 `relaxed` 策略下都尽量放行普通操作。日常用 `/mode default` 即可，不必为了编辑文件改用 `auto`。

## Claude Code 的审批边界

- `CLAUDE_APPROVAL_MODE` 设置初始模式，保存的本后端模式优先。非计划模式一律使用 Claude 原生 `default`，通过会话级 `permissions.ask` 和 stdio 交给 Wanda 决策。审批只限本次，连续拒绝三次中断本回合。外部 MCP、子代理和后台执行工具不开放。
- `default` 和 `accept-edits` 遵循下表的策略与红线。`auto` 由 Wanda 放行有效的已知工具（包括红线），不用 Claude 分类器、`acceptEdits` 或 `bypassPermissions`。未知、畸形或不属于当前回合的请求仍拒绝。无人值守任务不发卡片，提问一律拒绝。
- `plan`、`/btw` 和未获全权限的定时任务只开放 `Read,Glob,Grep` 与 Brain 只读工具，禁止 shell、写入、联网工具和退出计划。仅空闲时可跨计划边界切换，切换会重启并恢复。本限制约束工具，不隔离文件系统；搜索可能触及敏感内容，用户级或托管设置仍须可信。

## Codex 的审批边界

`CODEX_APPROVAL_MODE` 设置初始模式，已保存的 Codex `/mode` 优先。不继承其他后端的 `auto`。Codex 的审批卡片只授权本次操作。

- `relaxed` + `default` 或 `accept-edits`：在当前工作目录、`KNOWLEDGE_ROOT` 和 `ALLOWED_CWD_ROOTS` 内，普通补丁和命令自动放行。合法的外部 MCP 工具也可直接调用；伪造 `wanda-brain` 大小写的请求直接拒绝。
- Codex 通过 shell 读取本地文件。`strict` 和 `plan` 只把非空、全部为 `read`、`listFiles` 或 `search` 的动作列表视为只读，还要检查原路径、解析后的路径及命令。含敏感路径、未知动作或输出重定向的命令不算纯读取。
- `plan` 启用只读沙箱并关闭沙箱网络，拒绝写入、非只读命令、外部 MCP 和交互表单。`auto` 关闭审批，其他模式使用 `untrusted`。除 `plan` 外没有文件系统沙箱，Wanda 只能检查 CLI 发来的请求。
- 同一补丁逐个检查全部路径及移动两端；缺失、冲突、过期或超限的关联直接拒绝。单次授权不跨回合，连续三次人工拒绝只中断该回合。

## 两层设计：为什么分为策略与模式

`agy`、Pi、Claude Code 和 Codex 都将 profile 级策略与会话执行模式分开设置：

### 1. Profile 级策略（`.env` 中的 `PERMISSION_POLICY`，共 2 档）

决定这个 Bot 分身的长期性格，配置一次即可，日常不需要改：

- `relaxed`（默认，便利优先）：常规读写、普通命令与外部 MCP 全部静默放行，只守高危红线。
- `strict`（保守审批）：只自动放行非凭据只读和 `wanda-brain` 只读工具，其余写文件、执行命令、`memory_write`、`knowledge_capture` 与外部 MCP 均弹窗确认。

### 2. 会话级模式（Telegram 中的 `/mode`，共 4 档）

映射底层 Agent CLI（`agy` / `pi` / `claude` / `codex`）的会话执行模式，方便在手机上按当前任务临时切换：

- `default`：默认交互模式（配合默认 `relaxed` 就是“宽松守红线”）。
- `accept-edits`：在 `relaxed` 下与 `default` 等价；在 `strict` 下自动放行普通文件编辑，但命令和外部 MCP 仍需审批。
- `auto`：全自动模式，不论 `relaxed` 还是 `strict` 均直接放行，连高危红线也不拦截。
- `plan`：无论采用哪种策略，只允许安全读取，不自动放行写入、其他命令或外部 MCP。

### 组合速查表

| 策略与模式 | 非凭据只读 | 普通写文件 | 普通命令（含 git/dev） | `wanda-brain` `memory_write` | 外部 MCP | 高危红线 |
| --- | --- | --- | --- | --- | --- | --- |
| `relaxed` + `default`（默认主力） | 放行 | 放行 | 放行 | 放行 | 放行 | 仅单次确认 |
| `relaxed` + `accept-edits` | 放行 | 放行 | 放行 | 放行 | 放行 | 仅单次确认 |
| `strict` + `default` | 放行 | 弹窗 | 弹窗 | 仅单次确认 | 弹窗 | 仅单次确认 |
| `strict` + `accept-edits` | 放行 | 放行 | 弹窗 | 仅单次确认 | 弹窗 | 仅单次确认 |
| 任意策略 + `auto` | 放行 | 放行 | 放行 | 放行 | 放行 | 放行 |
| 任意策略 + `plan` | 放行 | 拦截 | 拦截 | 拦截 | 拦截 | 拦截或单次确认 |

小提示：使用 `agy` 后端时，推荐日常停在 `default`（配合默认 `relaxed`），而不是 `accept-edits`。因为在 `accept-edits` 下 `agy` 会在内部静默放行文件写入，请求不会发到 Wanda，Wanda 就无法帮你拦截误改 `.env` 或 `BOT.md`；停在 `default` + `relaxed` 既不弹窗，又能兜住敏感文件红线。

## 高危红线清单（始终强制单次确认）

在非 `auto` 模式下，只要命中以下任一红线，绝不自动放行，审批卡片隐藏永久允许（`allow_always`）按钮，且不允许加入会话级临时放行：

### 1. 破坏性删除与毁数据

- 删除类工具（`kind === "delete"`、`delete_file` 等）
- `rm` 带 `-r`、`-f`、`--recursive`、`--force`（含 `/bin/rm`、`-rfv`、`command rm`、`env rm`、`env -S`、复合语句与命令替换中的调用）
- `rmdir`、`shred`、`unlink`、`truncate`、`mkfs*`、`dd if=`、`diskutil erase*`、`find ... -delete`

### 2. 凭据与密钥的读取或写入

- 无论文件工具读／写还是 shell 命令访问均拦截：`.env` 与 `.env.*`（放行 `.env.example`、`.env.sample`、`.env.template`）、`.ssh/`、`.aws/`、`.gnupg/`、`.kube/`、`auth.json`、`mcp-auth.json`、`.netrc`、`.npmrc`、`.pypirc`、`id_rsa`、`id_ed25519`、`id_ecdsa`、`credentials`、`*.pem`、`*.key`、`*.p12`、`*.pfx`
- macOS 钥匙串读取：`security find-generic-password`、`security find-internet-password`

### 3. Bot 核心文件、状态目录与系统配置直写

- 读取允许（例如 `cat BOT.md`、`cat /etc/hosts`、`cat schedules.json`、甚至 `cat /etc/hosts > hosts-copy` 等只读导出均放行），仅拦截写入、修改、重定向覆盖或移动删除：
  - `BOT.md`、直接文件写 `MEMORY.md`（走 `wanda-brain` 的 `memory_write` MCP 在 `relaxed` 下自动放行）
  - Wanda 状态目录与状态文件：`state/`、`pi-sessions/`、`schedules.json`、`state.json`、`restart-guard.json`、`cron-*.json`、`review-*.json`、`skill-*.json`
  - 系统与 Shell 启动配置：`/etc/`、`/private/etc/`、`.zshrc`、`.zprofile`、`.zshenv`、`.bashrc`、`.bash_profile`、`.profile`

### 4. 系统提权、关机与管道盲跑脚本

- `sudo`、`doas`、`su`、`launchctl`、`systemctl`、`service`、`shutdown`、`reboot`、`halt`、`poweroff`
- 通过管道（`|`、`|&`，含跨换行与注释）送入 `sh`、`bash`、`zsh`、`dash`、`ksh`、`eval` 执行的命令

### 5. 畸形、伪造或超预算请求（Fail-Closed）

- 畸形或字段不一致的 MCP 调用（如 `rawInput`/`args`/`title` 冲突、大小写伪造 `Wanda-Brain`）、重复碰撞的 `optionId`
- 写文件工具缺失目标路径，或 shell 工具缺失命令文本
- 超过解析安全预算的命令（长度 > 64 KiB、嵌套深度 > 16、命令段 > 512、命令替换内含 heredoc 或未闭合引号／括号／`case` 结构）

### 明确不拦截的常规开发操作（`relaxed` 下静默放行）

- 全部 `git` 命令（含 `git push`、`git rebase`、`git reset`、`git clean`、`git branch -D` 等）
- 常规开发、网络与远端运维命令（`npm`/`pnpm`/`uv`、`curl`/`wget`、`gh`、`ssh`/`scp`/`rsync`、`rg`/`grep`、普通管道与通配符）
- `wanda-brain` 全部工具（只读 `memory_read`、`session_search`、`knowledge_search`、`knowledge_overview`、`knowledge_links`、`knowledge_health`，以及非 `plan` 模式下的受控写入 `memory_write`、`knowledge_capture`）以及已挂载的外部 MCP 工具（如 `chrome-devtools`、`paseo`）

## 会话级临时放行与连续拒绝熔断

### 会话级临时放行

- 在支持会话授权的后端，`strict` 模式下（或其他触发非红线弹窗的场景），审批卡片会提供「本会话放行同类」按钮。
- 授权仅保存在当前会话内存中，按具体工具或具体 MCP 工具粒度生效；切换 `/mode`、`/new` 新建会话或重启服务后立即清空，且旧卡片同步失效。
- 即使某个工具已开启本会话放行（例如 `run_command` 或 `bash`），后续调用一旦命中高危红线，仍会强制弹窗单次确认。
- `agy` 侧转发层自动放行或会话放行时，始终只向底层回复唯一且无歧义的 `allow_once`，绝不向底层发送 `allow_always`。

### 连续 3 次拒绝熔断器

- 同一会话内连续 3 次人工点击「拒绝」时自动触发熔断（中间只要放行一次、主人发送新消息、切换模式或换新会话，计数立即清零；超时或程序取消不计入人工拒绝）：
  - `pi` 后端：在工具拦截返回中附带硬停提示，要求模型立刻停手向主人请示。
  - `agy` 后端：拒绝该次调用后主动中止当前回合，并在 Telegram 发送停手提示等你指示下一步。
  - `codex` 后端：中断当前回合，不影响其他线程。
- 熔断不修改系统提示词，不破坏 Prompt Cache。

## 特殊任务（`/btw`、`/bg`、Cron）的权限规则

- `/btw`（快问）：固定以只读 `plan` 隔离会话运行。允许安全的只读操作（包括 Codex 经校验的本地读取），拒绝写入及其他命令。
- `/bg`（后台任务）：继承当前聊天的 `/mode` 与 `PERMISSION_POLICY`，在 `relaxed` 下常规操作直接执行，命中红线时在 Telegram 弹出带 `[后台任务 #id]` 标识的单次确认卡片；拥有独立的 3 次连续拒绝熔断，触发后只中止该后台任务，不影响前台对话。
- agy / Pi Cron（定时任务）：隔离无交互会话执行，默认任务模式为 `full`（映射 `auto`）；定时任务本身的创建与变更仍强制走 64 位 SHA-256 摘要审批。
- Codex / Claude Code Cron：省略模式、指定 `auto` 或手动触发未批准的任务均按 `plan` 执行。只有显式 `mode: "full"` 且当前摘要已批准才会关闭审批，其他后端的旧授权无效。`/bg` 继承前台模式，`/btw` 强制 `plan`。

## 边界说明

Wanda 的权限策略层是面向单人日常使用的减负与防误操作护栏，不是操作系统级沙箱（OS Sandbox）。复杂脚本文件内部执行的间接操作、已授权可信扩展或 MCP 进程内部逻辑，以及切到 `/mode auto` 后的操作，均不受静态命令规则约束。发 `/status` 可随时查看当前生效的策略档位与提醒。
