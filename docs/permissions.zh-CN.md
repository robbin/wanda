# Wanda 权限策略与审批指南

[English](./permissions.md) | 简体中文 · [返回 README](../README.zh-CN.md) · [使用边界指南](./usage-guide.zh-CN.md) · [详细参考手册](./reference.zh-CN.md)

## 选择一种模式

用 `/mode` 切换，随时用 `/status` 查看生效模式，无需先启动会话。已保存的偏好优先于后端的初始设置（`PI_APPROVAL_MODE`、`CLAUDE_APPROVAL_MODE` 或 `CODEX_APPROVAL_MODE`，初始值均为 `default`）。

| 模式 | 安全读取和已挂载的只读 Brain 工具 | 普通编辑、命令、记忆／知识库写入和外部 MCP | 高危操作和定时任务写入 |
| --- | --- | --- | --- |
| `default` 默认护栏 | 放行 | 放行 | 每次单独确认 |
| `auto` 全权限 | 放行 | 放行 | 放行，包括破坏性操作 |
| `plan` 只读 | 放行 | 直接拒绝，不弹卡 | 直接拒绝，不弹卡 |

上表仅适用于交互会话中后端提供的工具。`auto` 仍保留协议和身份校验。日常改代码用 `default` 就够了，不必开全权限。切换模式会让待处理审批失效，卡片只提供本次决定。

四个后端的 `cron_list` 均为只读。在 `default` 下，每次调用 `cron_upsert` 或 `cron_delete` 须确认一次。卡片展示合并修改后的任务，删除时展示当前任务。请核对触发规则、投递目标、提示词、执行模式和 `preflight` 命令。确认仅对本次写入有效。`plan` 直接拒写，不弹卡；交互会话的 `auto` 允许写入，不再询问。投递白名单和文件版本校验始终有效。

审批卡会说明工具为什么需要确认，并在能确定时标出操作和命令行号。长摘要先脱敏再截断；如果脱敏后行号仍然对应，卡片会显示触发审批的命令及其上下文。若参数不一致，或摘要省略了你需要核对的内容，请拒绝并让模型给出更明确的命令。

使用 agy 时，拒绝一次操作后，模型可以换一种方式继续，交互式 `/bg` 后台任务也一样。Wanda 只发送拒绝后的新答复及其请求发送的文件。如果任务结束时没有新答复，Wanda 会提示任务已停止。之前已完成的步骤不会自动撤销。

## 能力限制先于审批

`CapabilityPolicy` 限定会话能使用的能力，`ApprovalMode` 决定范围内的调用是否需要确认。例如，设置 `WANDA_DISABLE_SHELL=true` 后，即使切换到 `auto` 也不能恢复 Bash。未配置策略时，本地默认行为不变。宿主可通过 `wanda/core` 的 `createSessionClient` 或 `SessionManager` 传入结构化的 `capabilityPolicy`。

对能拦截的调用，Wanda 依次执行：

1. 校验协议、工具名、MCP 身份和输入结构，拒绝畸形请求。
2. 检查强制能力限制。越界工具和服务器直接拒绝，不弹审批卡。受控文件服务还会在每次操作时核验实际目标。
3. 在允许范围内应用 `auto`、`plan` 或 `default` 模式。
4. 在 `default` 下判断风险，必要时请求单次确认。策略拒绝不计入人工拒绝次数。
5. 对出站结果、错误、日志和归档文本中的凭据脱敏。

### 各后端能保证什么

| 能力 | Pi | Claude | Codex | agy |
| --- | --- | --- | --- | --- |
| 共享路径和命令风险检查 | enforced | bestEffort | bestEffort | bestEffort |
| Wanda 出站凭据脱敏 | enforced | enforced | enforced | enforced |
| 在提示词中注入共享安全指令 | enforced | enforced | enforced | enforced |
| 禁用原生 Shell | enforced | enforced | unsupported | unsupported |
| 工具及服务器白名单、自动发现限制 | enforced | enforced | unsupported | unsupported |
| 通过 `wanda-fs` 将文件工具限制在指定根目录 | enforced | enforced | unsupported | unsupported |

`enforced` 表示在表中注明的范围内强制执行。例如，即使使用自定义渠道介绍，Wanda 也会注入共享安全指令，但不能保证模型遵从。`bestEffort` 仅能检查后端上报的操作；`unsupported` 表示适配器无法强制实施该限制。

默认 `failClosed: true`，启动、新建或恢复会话时，所要求的每项能力都必须达到 `enforced`。非法策略始终报 `invalid_policy`，能力不足时报 `unsupported_capability`。显式设置 `failClosed: false` 可使用能力不足的后端，但无法获得同等隔离。Codex 和 agy 仍可拒绝收到的审批请求，无法拦截未上报的操作。明确排除 Brain 服务时，两者都不会主动挂载该服务。

休眠重连、后台任务、定时任务、`/compact` 和 `/mode` 均沿用同一策略，历史模式偏好不能放宽限制。Pi 和 Claude 默认在必需的文件服务不可用时拒绝启动。工具或服务器握手不符时，终止对应进程。

### 如何组合白名单

- 省略 `allowedTools` 或设为空数组时，不增加工具过滤；否则按完整名称精确匹配。`disableShell` 等显式禁令优先。
- 省略 `allowedMcpServers` 不增加服务器限制，`[]` 则禁用所有 MCP。未配置服务器列表时，非空工具列表也会过滤 MCP 工具。
- 指定服务器列表后先核对服务器。若工具列表仅含原生工具，则不限制获准服务器上的工具。一旦加入任何 `mcp__` 条目，MCP 工具也必须精确匹配。例如，`wanda-fs` 的读取工具在 Pi 中叫 `mcp__wanda_fs__fs_read`，在 Claude 中叫 `mcp__wanda-fs__fs_read`。加入白名单不会安装工具。

## 从旧版升级

- 请从 `.env` 删除 `PERMISSION_POLICY=strict`。该设置已失效，`default` 下普通编辑、命令和 MCP 调用会自动放行，高危操作仍需确认。如需只读，请切换到 `/mode plan`。
- 旧配置和会话偏好中的 `accept-edits` 自动按 `default` 处理，无需手动修改状态文件。
- 升级至 v3.3 前请检查 `schedules.json`，尤其是使用 `full`、`auto` 或预检脚本的任务。只要定义有效且 `enabled: true`（省略时默认开启），即使过去从未批准过，任务也可按计划执行。希望继续暂停的任务请先设为 `enabled: false`。无需迁移审批记录。

## 文件系统与后端边界

对原生文件工具，Claude 和 Codex 按规范路径检查写入目标，允许范围为当前工作目录、`KNOWLEDGE_ROOT` 和 `ALLOWED_CWD_ROOTS`。已有目标必须是普通文件。普通目录的上级路径和指向范围内的软链可以使用；悬空软链、经软链再回退上级的路径和越界写入不会静默放行。读取可超出上述目录，但仍检查敏感目标和受保护状态路径。命令内部的所有间接访问无法逐一检查。

- agy 检查 ACP 转发的路径和命令字符串，不解析实际文件系统。`plan` 下禁止抓取网页和联网搜索。交互时只会自动选择唯一的单次允许选项。遇到不支持的原生模式时，先切回 `default` 并核实；修复失败则阻止继续提交。
- Pi 用零依赖扩展逐次检查工具调用，包括嵌套调用。未显式配置策略时，Pi 和 agy 均不把文件访问限定在 Wanda 的根目录内。

### 受限 Pi 会话

仅禁用 Shell（`WANDA_DISABLE_SHELL=true`）时保留原有 Pi 配置与资源发现。配置工具或 MCP 白名单、文件访问限制或 `disableUntrustedExtensions` 后，会话使用独立的临时配置目录。以上任一限制生效时，Wanda 都会传入 `--no-approve`，并拒绝投影设置中的 `defaultProjectTrust`，防止工作区在握手前自动获得信任并覆盖 MCP 注册。临时目录默认只复制大小受限、无软链且仅有一个硬链接的普通文件 `auth.json` 和 `models.json`，不回写更改。

受限聊天从 `PI_CODING_AGENT_DIR`（默认 `~/.pi/agent`）复制这两个文件。受限聊天和 Pi 复盘都按 `HOME` 展开 `~` 和 `~/`。设置 `PI_CODING_AGENT_DIR=""` 后，受限聊天跳过这两个文件，复盘使用空的临时配置目录，两者都不会回退到 `~/.pi/agent`。非受限聊天遵循 Pi 的原生行为。

宿主可向 `createSessionClient` 传入 `piProfileFiles`，将最多 32 个 JSON 文件名（忽略大小写后不得重复）映射到可信源文件的绝对路径，例如 `{ "settings.json": "/opt/agent/settings.json" }`。非空映射始终启用独立临时目录。每次启动都重新校验并以 `0600` 权限复制合法的 UTF-8 JSON 文件（每个不超过 1 MiB）。禁止软链、具有多个硬链接的文件、敏感路径、受保护的状态路径、目标子目录及保留文件名 `mcp.json`、`mcp-auth.json`、`auth.json`、`oauth.json`、`models.json`、`models-store.json`、`trust.json`。任何文件投影失败都会阻止启动。

投影的 `settings.json` 必须是对象。即使没有配置策略，Wanda 也一律拒绝 `apiKeys`，因为 Pi 会将该字段迁移到凭据存储。启用 `disableUntrustedExtensions` 时，禁止出现 `packages`、`extensions`、`mcpServers`、`skills`、`prompts`、`themes`，即使值为空也不允许，因为 Pi 即使带有 `--no-extensions` 仍可能安装包。只要配置了 `allowedMcpServers`，也会禁止 `mcpServers`。字段名检查不区分大小写。`compaction` 等合法设置和单独批准的扩展 JSON 文件会原样复制。

`disableUntrustedExtensions` 关闭扩展、技能、模板和上下文文件的自动发现，并忽略项目配置。宿主仍可通过 `createSessionClient` 的 `piExtensions` 传入经审计的扩展绝对路径，扩展工具仍受能力策略约束。持久会话可加载显式指定的技能目录。Pi 会从原生工具集中移除禁用的 Shell 和文件工具；`disableDynamicToolDiscovery` 还会移除 `codemode` 和 `tool_search`。Wanda 在接纳会话前核验扩展、策略摘要、模式和实际工具清单，切换模式和压缩后再次核验。

宿主可通过 `createSessionClient("pi", …)` 的 `piMcpServers` 注册可信 stdio 程序，例如 `[{ name: "doc-tools", command: "node", args: ["/opt/docs.js"] }]`。每个 `PiMcpServerConfig` 还可包含值为字符串的 `env` 和最长 512 个字符的 `description`。为避免 Pi 解释环境变量值，Wanda 拒绝以 `!` 开头或包含 `$` 的 `env` 值。名称必须唯一，最长 48 个字符，符合 `^[a-z0-9]+(?:-[a-z0-9]+)*$`，且不能使用 `wanda-brain` 或 `wanda-fs`。Pi 直接暴露的工具名按 `__` 分隔后必须恰好有三段。`allowedMcpServers` 填写 `doc-tools`，精确工具白名单填写 Pi 直接暴露的名称（如 `mcp__doc_tools__search`）。仅配置白名单不会注册服务。

启用额外服务的会话使用独立临时配置目录，禁用项目批准，并拒绝投影设置中的 `defaultProjectTrust` 和 `mcpServers`。这些会话仅允许已注册服务提供直接工具。宿主需单独审核可执行程序及其参数：Wanda 控制工具调用，无法约束程序内部行为。

### Pi 和 Claude 的受控文件工具

启用 `filesystem.enforceRoots: true` 时，须在 `allowedRoots` 中指定至少一个绝对路径。文件策略关闭原生文件工具。允许独立的 `wanda-fs` 服务后，可通过 `fs_read`、`fs_list`、`fs_search` 限量读取 UTF-8 文本、列目录和按字面量搜索。`fs_write` 原子写入，`fs_edit` 精确替换；`plan` 和没有全权限的无人值守任务不能写入。即使有全权限，无人值守任务也不能通过 `wanda-fs` 写入 `schedules.json`。在 `default` 下，写入 `BOT.md`、`MEMORY.md`、`schedules.json`、`.agents/skills/*/SKILL.md` 等敏感目标须单次确认。禁用该服务不会恢复原生文件工具。

相对路径从会话工作目录起算。每次操作都检查根目录，拒绝软链、多硬链接文件、非普通文件、敏感文件和受保护状态。`deniedPaths` 隐藏整个子树，`readOnlyPaths` 禁止写入。`auto` 也不能绕过这些检查。

回收站默认关闭。宿主可配置 `filesystem.trash` 启用 `fs_trash`，用绝对路径指定私有回收站目录（`dir`）、记录原路径的基准目录（`relativeTo`）、锁文件（`lockPath`）和允许删除的根目录（`includePaths`）。只能移除这些根目录下的文件，可用 `excludePaths` 排除子目录。文件工具不能访问回收站目录和锁文件。

- 仅在用户明确要求删除时使用 `fs_trash`。先调 `fs_read` 取得 `content` 和 `version`。即使只读部分行或内容已脱敏，版本仍是原文件全部字节的 SHA-256。删除时将其作为 `expectedVersion` 传入。文件有变化须重新读取并核对；返回 `stopRetry: true` 时不得重试。
- `default` 下每次删除都须单次确认。交互式 `auto` 免确认，仍校验路径和版本。`plan` 和无人值守任务不能调用 `fs_trash`，即使任务有全权限也不例外。
- 宿主可在 `expiresAt` 前根据 `trashId` 找回副本。默认保留 30 天，单文件上限 50 MiB、总量 200 MiB、最多 500 条。回收站满时拒绝新的删除请求，不提前清除未过期副本。

这些限制作用于工具，不提供操作系统沙箱。隔离文件访问时还须禁用 Shell 和动态发现，并限制扩展及 MCP 服务器。`[[send-file: ...]]` 也须同时满足原有发送范围、文件策略根目录和禁止路径限制。`wanda-brain` 仍有独立的访问范围。

## Pi 扩展工具

未配置能力策略时，在 `default` 下，`web_search`、`fetch_content`、`get_search_content` 等普通 Pi 扩展工具无需确认。Wanda 检查顶层命令和路径参数，包括列表中的每一项。路径按潜在写入目标检查，搜索词、网址和正文不会被当作 Shell 命令。

敏感命令或路径、无法明确判断或超出检查上限的输入、删除工具、文件工具别名、仿冒原生工具的名称、未带前缀的 Brain 工具名和无法核实的 MCP 身份都需要单次确认。工具名格式无效时直接拒绝，不弹卡。`plan` 和无人值守的隔离任务仅放行安全读取，其余调用直接拒绝；隔离任务使用 `auto` 时也只能调用策略允许的工具。

## Claude Code 的审批边界

除 `plan` 外，Claude 使用原生 `default`，通过标准输入输出将已知工具请求交给 Wanda。无效调用、未挂载工具、外部 MCP、子 Agent 和后台执行工具不可用。原生文件访问的审批回调只能尽力检查，不能保证读取范围。

Wanda 用 `--tools` 指定允许的原生工具，用 `--disallowedTools` 排除策略禁用的工具和 `plan` 下的 MCP 写工具。`disableShell` 移除 `Bash`，白名单可排除 `WebFetch` 和 `WebSearch`。文件策略移除 `Read`、`Glob`、`Grep`、`Edit`、`Write`、`NotebookEdit`。`--strict-mcp-config` 始终开启，只按策略挂载 `wanda-brain` 和 `wanda-fs`。

每次收到 `system/init`，Wanda 都会核对工具是否在允许范围内、服务器是否与实际挂载清单完全一致且全部已连接、获准的 `wanda-fs` 工具是否齐全。核验通过前不接受工具调用。`plan` 只开放获准的 `Read`、`Glob`、`Grep` 和只读 MCP 工具。进入或离开 `plan` 时须在空闲状态重启并恢复会话。

## Codex 的审批边界

Codex 检查补丁源路径、移动目标和命令工作目录。`default` 下删除补丁需单次确认。若补丁索引因容量限制淘汰了目标信息，卡片会提示无法核实修改目标；已知无效或重复消费的关联直接拒绝。`plan` 启用断网只读沙箱，仅放行经验证的读取、列目录和搜索命令，不能有未知动作、敏感路径或输出重定向。外部 MCP 和交互表单均拒绝。交互会话的 `auto` 使用原生 `never`，意外收到的审批请求仍需通过协议校验。只读挂载 Cron 的无人值守全权限线程使用 `untrusted`，让 Wanda 在不询问用户的情况下核对上报的补丁目标。

## `default` 的高危红线

### 1. 破坏性删除与毁数据

- 删除类工具（`kind === "delete"`、`delete_file` 等）
- `rm` 带 `-r`、`-f`、`--recursive`、`--force`（含 `/bin/rm`、`-rfv`、`command rm`、`env rm`、`env -S`、复合语句与命令替换中的调用）
- `rmdir`、`shred`、`unlink`、`truncate`、`mkfs*`、`dd if=`、`diskutil erase*`、`find ... -delete`

### 2. 凭据与密钥的读取或写入

- 无论文件工具读／写还是 shell 命令访问均拦截：`.env` 与 `.env.*`（放行 `.env.example`、`.env.sample`、`.env.template`）、`.ssh/`、`.aws/`、`.gnupg/`、`.kube/`、`auth.json`、`mcp-auth.json`、`.netrc`、`.npmrc`、`.pypirc`、`id_rsa`、`id_ed25519`、`id_ecdsa`、`credentials`、`*.pem`、`*.key`、`*.p12`、`*.pfx`
- 进程环境：`/proc/*/env*`，包括 `/proc/self/environ`、`/proc/thread-self/environ` 和数字 PID 对应的路径。
- 环境变量倾倒：裸 `env`、`env -0`、无后续命令的 `env FOO=1`、`printenv`、`export -p`、`declare -x`、`typeset -x` 和无参 `set`。`env NODE_ENV=test pnpm test` 仍按实际命令判断。
- 高置信度的密钥变量展开，如 `$DEEPSEEK_API_KEY`、`${OPENAI_API_KEY}`、`$TELEGRAM_BOT_TOKEN`，以及名称以 `_SECRET_KEY` 或 `_PRIVATE_KEY` 结尾的变量。
- macOS 钥匙串读取：`security find-generic-password`、`security find-internet-password`

### 3. Bot 核心文件、状态目录与系统配置直写

- 读取允许（例如 `cat BOT.md`、`cat /etc/hosts`、`cat schedules.json`、甚至 `cat /etc/hosts > hosts-copy` 等只读导出均放行），仅拦截写入、修改、重定向覆盖或移动删除：
  - `BOT.md`、直接文件写 `MEMORY.md`（走 `wanda-brain` 的 `memory_write` MCP 在 `default` 下自动放行）
  - Wanda 状态目录与状态文件：`state/`、`pi-sessions/`、`schedules.json`、`state.json`、`restart-guard.json`、`cron-*.json`、`review-*.json`、`skill-*.json`
  - 系统与 Shell 启动配置：`/etc/`、`/private/etc/`、`.zshrc`、`.zprofile`、`.zshenv`、`.bashrc`、`.bash_profile`、`.profile`

### 4. 系统提权、关机与管道盲跑脚本

- `sudo`、`doas`、`su`、`launchctl`、`systemctl`、`service`、`shutdown`、`reboot`、`halt`、`poweroff`
- 通过管道（`|`、`|&`，含跨换行与注释）送入 `sh`、`bash`、`zsh`、`dash`、`ksh`、`eval` 执行的命令

### 5. 破坏性 Git 操作

以下操作需要确认：`git push` 带 `-f`、`--force`、`--mirror`、强制推送引用（如 `+main`）、`--force-with-lease` 或 `--force-if-includes`，以及 `git reset --hard` 和 `git clean -f`（含 `-fd`、`-fx`）。仅预览清理结果时（`-n` 或 `--dry-run`）除外。普通提交和非强制推送本身不需要确认。

### 6. Shell 语法和无法确定安全性的请求

- Wanda 最多检查三层嵌套的 `$(...)` 和 `sh -c` 脚本。所有层共用 512 个命令段、65,536 个字符的解析预算，嵌套脚本重复计入字符数。安全的命令替换可以用来取值，但用它决定可执行命令、工作目录或写入目标时仍需确认。
- 每条命令行支持一个使用单引号分隔符的字面量 heredoc，例如 `python3 - <<'PY'` 或 `node - <<'JS'`。结束分隔符必须独占一行，`<<-` 还允许行首有制表符。重定向仍会检查。将 heredoc 交给 shell 执行或用 `trap` 注册动作都需要确认。临时目录不豁免删除检查。
- 对于字面量 heredoc 正文、Python 的 `-c` 和 JavaScript 的 `-e`／`--eval`、`-p`／`--print`，Wanda 会检查直接写出的凭据、受保护状态和核心文件路径。这项防护不能替代编程语言静态分析或操作系统沙箱，无法可靠识别动态拼接的路径。
- 反引号、进程替换、子 shell、算术展开、不支持的 heredoc 和超出预算的命令需要确认。单引号内的 shell 文本按字面量处理，除非它会被当作脚本执行。MCP 身份冲突、缺少命令或文件目标的请求不会静默放行，畸形请求可能被直接拒绝。

## 凭据脱敏

所有模式下，Wanda 都会在出站和归档时遮蔽已注册的密钥及其 JSON 转义形式，并识别常见的 API 密钥、GitHub 令牌、AWS 访问密钥 ID、`Authorization: Bearer` 凭据和 PEM 私钥块。流式输出会暂时遮蔽可能跨片段的凭据前缀，正常结束后再按完整文本判断。模式匹配无法识别所有密钥，不能替代访问限制。

## 连续三次拒绝

四个后端都会在连续三次明确人工拒绝后停止当前回合。手动允许、新输入、切模式或换会话会清零。静默放行、超时和撤回既不计次也不清零。后台任务独立计数，不会中止前台回合。

## 特殊任务

所有隔离任务都会在发送提示词前核实实际模式。后端无法确认目标模式时，任务直接失败。

- `/btw` 固定为 `plan`。`/bg` 使用当前客户端，继承对话模式，审批卡上标明后台任务编号。
- 本机手改 `schedules.json` 后，任务按 `enabled` 生效。`/cron show <id>` 查看详情，`/cron on <id>` 启用任务，均不承担二次审批。
- 自动触发和手动试跑都使用隔离会话，运行时不弹审批卡。agy 和 Pi 默认 `full`，Claude 和 Codex 默认 `plan`。四个后端的 `full` 和旧版 `auto` 均授予无人值守全权限，其他受支持模式按 `plan` 执行。即使是 `plan`，预检脚本也会在本机运行，请另行检查脚本内容。
- 无人值守 Agent 不得修改调度定义，`full` 或 `auto` 也不例外。Cron 工具最多挂载 `cron_list`。Brain 服务端拒绝直接写入请求，`wanda-fs` 保护调度文件，Wanda 在自动放行前拒绝能拦截到的原生工具写入该文件的请求。

这些护栏不是操作系统沙箱。受信任的扩展、脚本和 MCP 服务仍能使用本机账户权限。应用技能和复盘提案前仍须核对具体变更。
