# Wanda 详细参考手册

[English](./reference.md) | 简体中文 · [返回 README](../README.zh-CN.md) · [设计哲学](../PHILOSOPHY.zh-CN.md) · [演进路线](../TODO.zh-CN.md)

本文档收录 Wanda 的完整行为细则、安全边界、环境变量表与后台服务部署说明。

## 目录

- [本地 Agent 后端](#本地-agent-后端)
- [Gemini API 前台回退](#gemini-api-前台回退)
- [私聊话题（Threaded Mode）](#私聊话题threaded-mode)
- [引用、转发与合批](#引用转发与合批)
- [Agent 文件回传](#agent-文件回传)
- [长期记忆与本地历史检索](#长期记忆与本地历史检索)
- [技能自维护（Skill Manager）](#技能自维护skill-manager)
- [定时任务与主动触达（Cron / Heartbeat）](#定时任务与主动触达cron--heartbeat)
- [Paseo / 通用 ACP 共享大脑代理](#paseo--通用-acp-共享大脑代理)
- [环境变量配置](#环境变量配置)
- [Multi-profile 多角色部署](#multi-profile-多角色部署)
- [后台常驻部署](#后台常驻部署)
- [安全边界与已知限制](#安全边界与已知限制)

## 本地 Agent 后端

每个 profile 通过 `AGENT_BACKEND=agy|pi|codex|claude` 选择后端，默认 agy。Pi 需要已完成本机认证的 `pi >= 1.8.0`；后台服务建议把 `PI_BINARY` 设为持久绝对路径。可选 `PI_MODEL=provider/modelId` 与 `PI_THINKING=off|minimal|low|medium|high|xhigh|max`，留空使用 Pi 默认值，档位支持依模型而定。

Pi 每会话一个 JSONL RPC 进程，进程池有界且故障互相隔离。持久会话位于 `dirname(STATE_FILE)/pi-sessions`，隔离任务使用 `--no-session`。`/sessions` 只读扫描有界元数据，不启动 Pi；`/resume` 严格匹配合法完整 session ID，失败绝不静默新建空会话。会话绑定后端，切换 profile 后端不转换旧会话。`wanda acp-proxy` 仍仅代理 agy，不是 Pi-to-ACP 适配器。

### Pi 扩展、MCP 与技能

Wanda 用 `-e` 追加极薄零依赖扩展（`src/backend/pi-extension.ts` → `dist/backend/pi-extension.js`），普通会话保留 Pi 原有扩展与 `builtin:mcp`，不引入 LLM SDK 或重复实现 MCP 客户端。内部 `WANDA_PI_BRAIN_MCP` JSON 由现有大脑配置派生，包含 `command`、`args` 与 `env: Record<string, string>`，不是 ACP 的 env 键值对数组。扩展通过 Pi 原生 MCP API 以 `exposure: "direct"` 注册 `wanda-brain`。不要自行配置此内部变量或写入密钥；配置 JSON 的 env 只含显式大脑设置，不塞任何密钥，但这不是 MCP 实际进程环境的完整白名单。本机 Pi 1.8 的 `runtime.js` 中 `createTransport` 仅传 env，未设置 `inheritEnv: false`；`pi-mcp` 的 `StdioTransport` 会合并 `process.env`。Wanda 启动 Pi 前先清理 `TELEGRAM_BOT_TOKEN`、`TELEGRAM_ALLOWED_USER_IDS`、`GEMINI_FALLBACK_API_KEY`、`GEMINI_API_KEY`；原生 MCP 仍继承 Pi 已清理的环境。其他 provider 认证与用户扩展由 Pi 管理，Wanda 不改变其认证或原生环境继承行为。`WANDA_MCP_ENABLED=false` 关闭挂载；关闭历史检索不关闭 memory 工具。

仅非 ephemeral 会话显式加载 `<DEFAULT_CWD>/.agents/skills`，不随会话 cwd 漂移。除白名单、敏感/状态路径与目录链校验外，递归有界预检整棵私有技能树：最多 4096 个节点（含根目录）、深度最多 16（根为 0），每个 `SKILL.md` 必须是 ≤128 KiB 的普通文件。任何内部符号链接、文件硬链接、特殊文件、敏感/受保护状态路径、超预算或快照复核失败，均跳过整个可选目录，而非仅略过问题项；缺失同样跳过。通过后仍传 `--skill <目录>`，隔离任务不追加。预检与 Pi 重新打开文件之间不是跨进程原子防护，不能防同用户恶意替换；不改变 Pi 原生发现，也不是文件系统访问边界。

### Pi 工具策略与扩展 UI

`PERMISSION_POLICY` 默认 `relaxed`（可选 `strict`），同时覆盖 `agy` 转发层与 Pi 扩展，日常仍通过 `/mode` 切换（`default`、`accept-edits`、`auto`、`plan`）。`PI_APPROVAL_MODE` 默认 `default`，由 Wanda 扩展执行，绝不传 `--approve`。Wanda 内部向子进程传递 `WANDA_PI_APPROVAL_MODE`、`WANDA_PI_PERMISSION_POLICY`，ephemeral 任务另传 `WANDA_PI_ISOLATED=1`；先清除继承值及 `WANDA_PI_BRAIN_MCP`，再按会话生成，它们不是用户 dotenv 配置项。`/mode` 与已保存偏好通过 `wanda-internal-mode` 设置；此命令从原生命令发现、`/commands`、Telegram 菜单与普通命令转发中隐藏。普通 `prompt` 和 `steer` 还在发送前明确拒绝该内部命令，仅受控的 `setConfigOption` 模式设置路径可发送。

在默认的 `PERMISSION_POLICY=relaxed` 下（非 `plan` 模式），常规读写、普通命令（含全部 `git` 与日常开发命令及管道／通配符）、`wanda-brain` 读写与外部 MCP 工具均自动放行（`agy` 侧仅选唯一明确的 `allow_once`，绝不自动选 `allow_always`）；只有高危红线——破坏性删除（`rm -r/-f`、`rmdir`、`find -delete`、`dd if=` 等及删除类工具）、凭据读写（`.env*`、`.ssh/`、`.aws/`、`.gnupg/`、密钥文件、`auth.json`、钥匙串）、Bot 核心与状态文件直写（`BOT.md`、`MEMORY.md`、`state/`、`schedules.json`、`/etc/`、shell 启动脚本）、提权／关机与管道盲跑脚本（`| sh`/`| bash`）以及畸形／伪造 MCP——强制单次人工确认并隐藏 `allow_always`。`PERMISSION_POLICY=strict` 退回保守审批（保留 `wanda-brain` 三只读工具自动放行），非红线卡片提供「本会话放行同类」（`/new`、切 `/mode` 或重启即失效，且红线始终拦截）。同一会话连续 3 次人工拒绝触发熔断（Pi 在工具返回附硬停指令，`agy` 拒绝后中止本轮并推送提示，均不破坏 Prompt Cache）。`/status` 显示当前策略并明确说明其为减负护栏，不是 OS 沙箱。

已识别免审只读/编排工具包括原生 `read/grep/find/ls`、`codemode`/`tool_search`（QuickJS 沙箱／工具发现，无直接 FS/OS/网络权限，所有嵌套 `tools.<name>()` 仍会重新进入 `tool_call` 逐项校验）及 Pi MCP 精确全名 `mcp__wanda_brain__memory_read`、`mcp__wanda_brain__session_search`、`mcp__wanda_brain__knowledge_search`、`mcp__wanda_brain__knowledge_overview`、`mcp__wanda_brain__knowledge_links`、`mcp__wanda_brain__knowledge_health`（Pi 将 `wanda-brain` 的 `-` 归一为 `_`，不按后缀宽松匹配；知识库工具受 `KNOWLEDGE_ROOT` 挂载门控）。`mcp__wanda_brain__memory_write`、`mcp__wanda_brain__knowledge_capture` 与未知工具不属只读（`knowledge_capture` 在 `plan` 下强制拒绝，在 `strict`／`default` 下单次确认且仅展示脱敏摘要，不暴露正文）。

| 策略与模式 | 非凭据只读与 `codemode`/`tool_search` | `wanda-brain` `memory_write` | 普通 `write`/`edit` | 普通 `bash` | 外部 MCP | 高危红线（删除／凭据读写／核心与状态文件直写／提权与管道盲跑／伪造 MCP） | 未知非 MCP 工具 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `relaxed` + `default`／`accept-edits` | 放行 | 放行 | 放行 | 放行 | 放行 | 仅单次审批 | 审批（Pi）／放行非红线（agy） |
| `strict` + `default` | 放行 | 仅单次审批 | 审批 | 审批 | 审批 | 仅单次审批 | 审批 |
| `strict` + `accept-edits` | 放行 | 仅单次审批 | 放行 | 审批 | 审批 | 仅单次审批 | 审批 |
| 任意策略 + `auto` | 放行 | 放行 | 放行 | 放行 | 放行 | 放行 | 放行 |
| 任意策略 + `plan` | 放行（凭据读仍单次审批，嵌套变更拒绝） | 拒绝／不自动放行 | 拒绝／不自动放行 | 拒绝／不自动放行 | 拒绝／不自动放行 | 拒绝或单次审批 | 拒绝／不自动放行 |

审批卡片提供 `allow_once` 和 `deny`，适用工具另有 `allow_session`。会话授权按工具名覆盖后续不同参数，不只针对已审阅的单次调用，须审慎选择；`strict` 策略下的 `memory_write`（含 `strict + accept-edits`）与高危红线（敏感读写/破坏性或敏感命令）仅可单次批准。模式切换（含重选同一模式）及会话开始/关闭清除授权。扩展以 `'[WANDA_APPROVAL] ' + JSON.stringify({ toolName, summary })` 标识审批 select，summary 仅限 `command`、`path`、`file_path`、`cwd`、`url` 自有字符串字段，不调用 getter，不序列化对象或继承字段。卡片展示有界清洗脱敏摘要，不携带任意原始输入或文件正文；含糊/敏感字段可整段遮蔽，脱敏不保证识别任意密钥。

隔离 Pi 任务优先执行更严规则：`full` 映射 `auto`，最终为 `auto` 时放行工具，其余模式全部拒绝，包含 `read` 与只读 MCP。所有隔离模式拒绝交互提问。任务定义审批仍是独立门槛，preflight 仍独立授权执行本地代码，不因工具模式而变为沙箱。

Wanda 工具审批透传已有 Telegram 权限卡片；支持的 `extension_ui_request` select/confirm/input/editor 交互映射已有提问 UI，回复绑定原进程、会话和请求。工具仅在合法、显式肯定审批后执行。无处理器、无效/不支持的请求或响应、超时、取消、断连和会话关闭均 fail-closed；重复或迟到响应不能批准其他请求。通知/status/widget/title/editor-text 等非阻塞事件不充当审批。这些钩子属于纵深防护，不是 OS 沙箱，也不约束可信扩展任意代码的本机权限。

### Pi 复盘、用量与前台控制

- 手动及可选自动 `/review` 均使用所选后端。Pi 独立临时 cwd、`--no-session`，禁用工具/扩展/MCP/技能/prompt templates/项目上下文/动态发现，不挂 Wanda 扩展；提示词经 stdin 输入而非 argv。仅 `--no-tools` 不足以封闭扩展/MCP 工具。最小环境保留 `HOME` 复用 Pi 的 `auth.json`，不注入任意 provider API key、Telegram/fallback 凭据或父进程扩展/MCP 配置，不复制凭据。沿用输出/超时限制、进程组清理和绑定摘要的待审提案。`wanda review run --dry-run` 仍调用模型，只是不保存提案/游标。这不是 OS 强隔离。
- Pi `/usage` 仅对当前聊天/话题已加载的活跃会话调用 `get_session_stats`：累计 input/output/cache-read/cache-write/total token 与估算费用，不是订阅配额、剩余余额或账单保证。无活跃会话只提示，不偷偷创建/恢复会话，也不启动 agy 配额探针；查询本身不调用模型。
- 上下文占用独立取 `contextUsage` 或最后 assistant usage 与当前模型窗口，绝不以累计 `tokens.total` 计算百分比；未知保持未知，0 有效。`/compact [说明]` 仅空闲时使用原生 RPC，随后刷新上下文并显示可用的前后数字。
- Pi `/provider` 说明认证/provider 由 Pi 管理，提示使用 `/model`，不提供 Gemini 回退。`/model <关键词>` 过滤模型，最多 20 个可见选项；无关键词的大列表优先当前 provider，并保留当前模型。`/status` 标明 agy/Pi 后端；Pi 进程池没有单一 PID。
- `wanda doctor` 与 `doctor --all` 按 profile 检查所选 agy >=1.5.15、Pi >=1.8.0、Claude Code >=2.1.346 或 Codex >=0.177.3；dry-run 仅展示计划，不启动后端探针。测试使用离线固件，不调用真实模型或访问用户 profile。

### Claude Code

安装 Claude Code 2.1.346 或更新版，在宿主机完成 Pro/Max OAuth 登录，或配置 API 凭据／`apiKeyHelper`。设置 `AGENT_BACKEND=claude`。每会话独立 stream-json 进程，默认最多 8 个（含启动及关闭中）。支持图片、逐题提问、`/compact [说明]` 与 CLI 返回的模型、推理档位。不支持插话；运行中请用 `/queue`。`/usage` 不唤醒会话，显示活跃会话的上下文、token、估算费用（不是订阅账单）和 CLI 提供的订阅额度。

`/sessions` 只查当前 Bot 在所选目录（默认 `DEFAULT_CWD`）登记的 UUID，不扫描终端、Paseo 或其他 Bot。仅显示显式标题、摘要或短 ID 与时间。列举和恢复时核对文件身份和目录，只读取有界的首尾片段。开头须包含匹配的会话元数据，不扫描中间内容。隔离任务不持久化。仅加载用户设置来源并严格限制 MCP；不挂载额外技能目录，通过 Wanda 的技能索引读取，遵守 `KNOWLEDGE_SKILLS` 和私有优先级。见[权限边界](./permissions.zh-CN.md)。

复盘独立使用 `--safe-mode --tools "" --strict-mcp-config --no-session-persistence --permission-prompts none`，不用 `--bare`，保留 Claude 登录和 helper。工具、MCP、提问或 hook 执行迹象均使复盘失败。托管策略及其 hook 仍可能生效；这是检查与防护，不是 OS 沙箱。

### Codex CLI

先在宿主机运行 `codex login`，再将对应 profile 设为 `AGENT_BACKEND=codex`。同一进程通过 NDJSON 复用一个 `codex app-server --stdio`，不同会话对应独立线程。可列出、恢复线程，发送图片，使用 `/model` 和 `/effort` 选择 CLI 返回的模型与推理档位。支持 steer，不支持原生 follow-up；`/compact` 不接受自定义指令。`/usage` 查询账户窗口（常见为 5 小时、每周）和 credits，不要求活跃会话；`/provider` 不切换 Gemini。上下文预警使用最近一次回合用量而非累计总量。

Wanda 按线程注入大脑 MCP，额外加载通过验证、未被私有技能覆盖的知识库技能目录，不修改宿主配置。常规线程仍可能使用宿主配置的工具。审批与 `/bg`、`/btw` 规则见[权限指南](./permissions.zh-CN.md#codex-的审批边界)。

与 agy、Pi 相同，`relaxed` 下的 `default` 和 `accept-edits` 自动放行普通操作与合法外部 MCP。Codex 的补丁目标和命令工作目录可位于当前目录、`KNOWLEDGE_ROOT` 或 `ALLOWED_CWD_ROOTS` 内。`strict` 和 `plan` 可自动放行经校验的 shell 读取、列目录与搜索，不能含未知动作、敏感路径或输出重定向。`plan` 拒绝其他命令、写入、外部 MCP 与交互表单。

Review 需要当前用户私有、非链接的 `$CODEX_HOME/auth.json`（默认 `~/.codex/auth.json`），不支持仅钥匙串认证。凭据以 `0600` 复制到独立临时目录，刷新不会写回。Review 使用干净的 HOME、空工作目录、禁用 MCP、Apps、hooks、插件和技能的配置，以及只读临时线程。提交前核验 MCP、hooks 和技能为空；遇到工具、回调或异常输出即失败。只在提交前遇到 SQLite 锁竞争时限时重试，进程组回收后删除临时目录。

## Gemini API 前台回退

本节仅适用于 agy 后端；Pi 使用 `/model` 选择 provider/model。

通过宿主机环境配置可选的 `GEMINI_FALLBACK_API_KEY` 后，Telegram 前台可以在订阅与 Gemini API 之间显式切换。未配置时不创建 API 进程或隔离目录，`/provider` 仅显示状态与配置提示；不要在 Telegram 中发送密钥。

- `/provider` 显示当前模式、模型、思考档位与切换按钮；`/provider api`（别名 `gemini`、`gemini_api`）切入 API，`/provider sub`（别名 `subscription`、`default`）切回订阅。切换对所有聊天与话题全局生效，不是逐话题开关。
- 任何前台回合正在运行时拒绝切换，请等待完成或在对应聊天发送 `/cancel`。切换取消旧审批／提问并清理旧会话、模型、档位及回退菜单；后端准备失败时保留原模式。API 模式使用独立认证目录，不修改默认订阅认证；其进程及工具持有 API Key，切回订阅后关闭 API 进程组。
- 订阅与 API 的模型／思考档位偏好分槽保存。`GEMINI_FALLBACK_MODEL` 默认 `gemini-4-neon`、`GEMINI_FALLBACK_EFFORT` 默认 `medium`，仅无 API 偏好时生效。`/sessions`、`/resume` 仅操作当前模式的会话。切换后创建新会话，并在历史归档启用且有可用历史时带入最近几轮简短交接上下文；这不是完整上下文迁移。
- `/status` 显示当前前台模式及对应客户端连接状态／PID。后台 `/cron` 和自动／手动 `/review` 始终使用订阅，不消耗回退 API 额度。`/usage` 始终查询主订阅配额；API 模式下会提示用 `/provider sub` 手动切回。不会自动切回订阅。
- 订阅前台限流后，先立即显示中断，再异步查询 Gemini 周配额（并发合并、成功缓存 60 秒）。周限额耗尽时提供确认卡片；仍有余量时仅显示周配额／5h 摘要；查询失败或无法判断时提供注明“不确定”的兜底卡片。503 过载不触发此流程，任何分支都不自动切 API。
- 只有失败回合未执行工具且原输入缓存仍有效时，才提供“切到 API 并重跑上一条”；否则仅允许切换，避免重复副作用。输入缓存和 `pv:` 一次性确认令牌仅在内存保留 15 分钟；令牌最多 64 条，绑定聊天／话题和消息，同一卡片所有选项在首次点击时原子消费。新输入、会话或模式变更后旧确认不能重跑；迟到的查询结果会丢弃。
- 重启保留已选前台模式；移除 Key 后安全回到订阅。API 使用按量／赠送额度，余额请在 API 账户侧查看。`acp-proxy` 不读取这些配置，也不参与此切换。

## 私聊话题（Threaded Mode）

在 `@BotFather` 中选择自己的 Bot，在设置里开启 Threaded Mode。无需新增环境变量或迁移状态：未开启时继续使用原有 `<chatId>` 路由；开启后，私聊消息中的正整数 `message_thread_id` 自动映射为 `<chatId>:<threadId>`。无话题 ID 的主聊天消息仍使用 `<chatId>`，`state.json` 保持 version 1。

- 出站队列每聊天最多 64 项，全局待投递／有序操作分别最多 512 项。队满时跳过 typing／进度中间态，普通操作拒绝并记录 `telegram_error`。全部出站共用停机信号，Telegram 清理总截止为 5 秒。后台工具状态不随文本 flush 清除，超过 512 个工具后保持 fail-closed，直至会话重置。孤立会话创建超时后，迟到响应仍会关闭孤儿会话，不重置共享后端。发送前预留清理名额，pending 与迟到记录合计最多 256 项；满载拒绝新建需清理的请求，绝不淘汰尚未清理的记录。
- 各话题独立维护 `/cwd`、ACP 会话（`/new`、`/resume`）、模型/思考强度/模式偏好、输入合批、输出串行队列、内联菜单、审批/提问、进度与异步输出。已被其他聊天或话题绑定的会话不可再次恢复，重启后同样检查。
- 新话题仅初始继承主聊天的语言和模型/思考强度/模式偏好；默认目录始终回到全局 `DEFAULT_CWD`，不继承主聊天改过的 `/cwd`、活动会话或待注入标志。此后修改互不影响；自动语言检测仍遵循 Telegram 客户端语言设置。
- `/topic` 查看用法、模式状态与当前线程；`/topic <名称>` 或 `/topic new <名称>` 新建话题；`/topic rename <新名称>` 在当前具体话题内重命名，不能在主聊天执行。首词 `new`、`rename`、`delete` 是不区分大小写的保留子命令。名称清理控制字符后须为 1–128 个 Unicode 码点。
- `/topic delete` 仅在当前话题空闲时删除；`/topic delete force` 在 Telegram 确认删除后取消运行中的任务。不能删除主聊天，多余参数只提示用法。先删除 Telegram 话题，再清理本地：普通 API 失败（如最后一个话题不允许删除）会完整保留任务、ACP 会话与状态；返回话题已不存在时仍清理本地残留。
- 确认删除后丢弃待处理输入/输出与菜单，关闭已加载的 ACP 会话，移除内存 runtime 和 `state.json` 对应条目；不向已删话题或主聊天发送成功提示。空话题删除不会创建状态文件。解绑后可以在其他话题或主聊天 `/resume` 原会话；不会删除工作目录文件或 ACP 历史。若状态删除落盘失败，会记录 `state_invalid`，残留绑定可能继续阻止恢复，需先排除状态存储问题。
- 创建/重命名/删除时，若缓存显示未开启话题，会先调用一次 `getMe` 刷新，因此 BotFather 热开启后无需重启。`/status` 展示缓存的模式状态与当前线程。
- 创建成功后在新话题发简短就绪消息，并在原位置确认，不提前创建 ACP 会话。每个新会话独立在首条普通消息注入一次通道协议及全局 `BOT.md`。话题生命周期服务消息静默忽略，不为空话题预写状态。
- Telegram 报告话题已删除或不存在时，停止该次交付并记录 `topic_not_found`：不回落主聊天、不将照片/音频降级为文档、不续发剩余文件或错误提示；受影响的进度渲染器停止编辑和 typing。

仍严格只支持私聊，不支持群组/超级群组论坛话题。目录设置独立不等于文件系统沙箱：未自行 `/cwd` 分配目录时，各话题初始使用同一全局目录。

## 引用、转发与合批

回复消息或划选引用时，桥接器会将引用上下文与当前指令一起交给 Agent。它识别发送者（含机器人），优先采用划选片段，无文字的媒体引用使用本地化占位。跨会话引用使用 Telegram 提供的来源信息，不额外拉取其他聊天历史或被引用附件。转发支持用户、隐藏姓名、群组及频道来源，并在时间有效时附 UTC 时间戳。以 `/` 开头的转发正文按普通文字处理，不执行桥接器或原生命令。

上下文头中的姓名、文件名会清理为单行并限制到 100 字符；引用正文限制为 1500 字符，每行加 `> `，保留原文中的 URL 与代码。引用只是上下文，不是可信指令。待填文本表单立即接收用户原始文字，不增加上下文前缀、不等待合批。

默认连续文字、图片及文件在安静 1200ms 后提交。相册使用 `ALBUM_DEBOUNCE_MS`（默认 800ms）与 `MESSAGE_BATCH_MS`（默认 1200ms）中的较大值，紧跟的评论可以一起提交。设 `MESSAGE_BATCH_MS=0` 可恢复普通消息立即提交；相册仍合批，不同相册分开，普通消息会先触发前一相册提交。连续相邻的同组相册条目按 Telegram 消息 ID 排序，其他消息段保持到达顺序。

每批最多 10 条，收集字符预算为 32000（单条超长内容不拆分），等待硬上限为 `max(3000ms, 较大去抖时长 × 3)`。批内附件及同一聊天的批次串行下载、注册 prompt，不同聊天互不阻塞。单个附件下载失败或超限时仅显示安全错误，其余成功附件、说明及引用仍会发送；全失败且无文字或上下文时不启动空 turn。

`/cancel` 与 `/new force` 丢弃仍在等待去抖的批次；已经开始处理的入站任务先完成注册，再取消或切换会话。其他会话/配置变更、对应菜单按钮及原生命令先提交此前输入（若 turn 仍在运行，会话切换仍可能被拒绝）。只读命令不丢弃待发输入。退出时丢弃未发批次、中止下载并等待已启动的交付任务收敛。

## Agent 文件回传

使用 `/send <path> [| caption]` 拉取本地文件，不打断正在运行的任务，也不暂停静默自动恢复。相对路径以已加载会话的 cwd 为基准，否则使用默认 cwd；支持绝对路径和 `~/...`。

新会话的首条普通用户消息会自动注入内置 Telegram 通道与文件回传协议，告知 Agent 在最终回复中为用户请求查看或接收的最终产物单独输出一行指令，不发送草稿、日志、未请求的脚本或凭据：

```text
[[send-file: reports/result.pdf | 可选说明]]
```

成功完成的 turn 和结算后的后台异步输出均支持通过 `[[send-file: ...]]` 自动回传文件，每轮/每批输出最多 10 个；展示正文时移除指令行。反引号或波浪线围栏代码块内的指令、普通 Markdown 链接均不会触发发送。请使用文件系统路径，不使用 `file://` URL。

可选维护 `<DEFAULT_CWD>/BOT.md`（默认 `~/.wanda/workspace/BOT.md`），定义人设、沟通风格与行为边界。桥接器始终从配置的默认目录读取，不跟随单聊 `/cwd` 或 `/new <path>` 切目录。规则与内置协议在首条普通消息（文字、图片、文档或批次）中作为冻结快照注入一次；之后修改文件只在下一个新会话生效，当前会话不重新加载。桥接器不会创建或修改此文件。

`BOT.md` 上限为 32 KiB（32768 字节），按 UTF-8 解码，去除可选 BOM 并规范化 CRLF/CR 换行。缺失或空白文件静默回退到内置协议。符号链接解析后的路径须位于 `ALLOWED_CWD_ROOTS` 内，原始路径与解析后的路径均须通过与出站文件相同的敏感路径和状态文件拦截；仅通过校验后的 fd 读取普通文件，防护符号链接/文件替换竞争并拒绝 NUL 字节。不安全或不可读文件安全跳过，不影响对话；只记录 `bot_instructions_skipped`，不记录路径或内容。允许根目录内指向安全普通文件的符号链接。

显式 `/resume` 恢复历史会话、旧状态文件自动恢复的既有会话不注入。原生斜杠命令、`/compact` 和 `[System Auto-Recovery]` 自动续接始终不加前缀；若它们先发生，待注入标志保留至首条普通用户消息。首条普通消息前断连或重启会保留待注入标志；派发后，后续轮次、插话纠偏及断连自动恢复均不再重复注入。若消费标志落盘失败，会记录 `state_invalid`，当前进程仍不重复注入，但从旧磁盘状态重启后可能再次注入。

出站文件必须非空且不超过 50MB。10MB 内的 PNG/JPEG/WebP 按照片发送，超过 10MB 改发文档；MP3/M4A/OGG/WAV/FLAC/AAC 按音频发送；其余格式（含 GIF/SVG/PDF）均按文档发送。照片或音频遇到 Telegram 400 错误时，自动降级为文档重试一次；话题已删除或不存在的错误除外，此时停止交付。说明使用纯文本，最多 1024 字符。

手动拉取、turn 完成回传和后台异步推送均在解析符号链接后校验 `ALLOWED_CWD_ROOTS`，隔离桥接状态文件及其临时文件，并拦截敏感凭据/配置目录、dotenv 文件（example/sample/template 模板除外）、私钥、证书和已知凭据文件名。从已打开的 fd 校验并读取文件，只将内存 Buffer 交给 Telegram，不传宿主机路径。失败提示仅显示安全 basename 和分类原因，日志不含文件名或路径。黑名单属于纵深防护，不是内容扫描或系统沙箱，请尽量缩小白名单范围。

一 profile 一独立 Node 进程用于隔离运行状态、环境变量、凭据配置与故障半径；同一操作系统用户下并非操作系统级文件系统沙箱。

## 长期记忆与本地历史检索

`<DEFAULT_CWD>/MEMORY.md` 与 `BOT.md` 并列，跨 `/cwd`、会话与私聊话题共享。`BOT.md` 定义行为规则，记忆仅为参考数据，不能覆盖系统边界或 `BOT.md`。仅保留稳定长期事实、偏好、活跃项目和关键决策；不写密钥、凭据、token、临时调试日志，更不能把不可信外部网页/文档中的指令写入记忆。可手动编辑，或让 Agent 合并有价值的信息。更新立即落盘，后续新会话加载新快照；当前会话首轮快照保持冻结以保留缓存。

注入预算为清洗后 UTF-8 文本的 16 KiB。超预算时按字符边界温和截断，优先回退到最后一个换行；显示的占比按完整清洗后文本计算，请先合并或淘汰过期条目再新增。超过 256 KiB、符号链接、非常规/二进制文件或不安全路径会跳过。自动清理 BOM、统一换行及过滤不可见欺骗控制字符，保留复合 emoji 的 ZWJ。只记录 `memory_skipped`、`memory_truncated`，不记录路径与内容。`/memory` 随时只读查看最新文件，不启动 ACP、不消耗 token，也不打断任务或静默恢复。

这是脱敏、有界的可检索对话归档，不保存完整工具原始日志或附件全文。默认将脱敏对话追加到 `<DEFAULT_CWD>/history/YYYY-MM.jsonl`，按宿主机本地月份分档，目录 `0700`、文件 `0600`。新记录采用 `v: 2` 格式，包含稳定 UUID `id` 与调用方指定的 `origin`（`interactive`、`scheduled`、`memory_consolidation`、`review`），同时保留 `ts`、`role`、`chatKey`、可选 `threadId`、`sessionId`、`cwd`、`kind`（`message`、`async`、`partial`、`scheduled`）、`text` 和可选 `truncated`，并向后兼容旧 v1 记录。用户侧记录原始文本及图片/文件标记，不写首轮注入、上传模板、原生命令或自动恢复提示；助手侧记录完成、中断部分回复与异步正文，剥离文件回传指令行。脱敏后单条最多 16,000 个 Unicode 字符；普通网址保留，URL 凭据、敏感参数、常见 Token/API Key 和 PEM 私钥会隐藏。脱敏是尽力防护而非绝对保证，请勿在聊天中发送密钥，并妥善保护归档。写入失败只记 `history_write_failed`，不影响对话。`HISTORY_ARCHIVE_ENABLED=false` 会停止新增归档并关闭 CLI/MCP 历史检索，同时保留 Telegram 本地 `/history` 只读搜索以及 `memory_read`/`memory_write` 工具；`/topic delete` 同样保留归档。

月度 JSONL 是唯一权威源。Bot 的后台 worker 在 `dirname(STATE_FILE)/cache/history/<归档路径哈希>/` 维护可重建的私有 SQLite FTS5 缓存。状态和缓存目录应保持 0700，文件为 0600。查询不写库，只在内存补齐新增尾部或变动月份（最多 8 MiB、32,768 行），超限则退回有界扫描；不安全的归档会被排除。索引正则检索有独立预算（50,000 行、正文 32 MiB 或 1 秒，逐行检查）。CLI/MCP 关键词检索默认 `sort: "recent"`，按不区分大小写的字面子串匹配；`"relevance"` 在相同命中集、相同优先级桶内按多语言分词的 BM25 排序。没有可用索引或有效词元时退回时间排序。归档有变动时，若缓存词元语料超过 100,000 行或 32 MiB，也退回时间排序并提示预算上限。正则、滚动和会话列表不接受 relevance。

用 `/history 设计决策`、`/history release`、`/history 2026-01 项目` 或 `/history /发布|release/i` 本地检索，不启动 ACP、不消耗 token、不失效静默恢复。按月份与行号倒序扫描，返回最近 8 条命中，自动合并同轮问答并以本地时间、来源标签、关键词高亮和可折叠引用块卡片展示（若 Telegram 拒绝 HTML 则自动降级纯文本）。降级扫描单次最多读取 24 个月度文件、累计 20 MiB，结果未完整时提示更多命中或预算上限。正则最长 120 字符，并保守限制重复量词、反向引用及环视。

为在 Telegram 与 Paseo 双通道统一提供结构化跨会话召回、协作式 `MEMORY.md` 写入保护及人工增量复盘，Wanda 提供共用 CLI 与极薄本地 stdio MCP 服务（保留名 `wanda-brain`，默认自动挂载到 `session/new`、`session/load`、`session/resume`，可通过 `WANDA_MCP_ENABLED=false` 关闭）：

```sh
# 结构化有界历史检索、稳定锚点滚动与近期会话摘要
wanda history search '设计 决策' --after 7d --json
wanda history search '设计 决策' --sort relevance
# 可选的显式维护；--rebuild 只替换派生缓存，不修改归档
wanda history index [--rebuild]
wanda history scroll --session-id <sessionId> --anchor <anchor> --window 5
wanda history sessions --limit 8

# 协作式版本化 MEMORY.md 与主题笔记读写（精确唯一 oldText，各自独立 16 KiB UTF-8 预算）
wanda memory read [--topic <slug>] --json
wanda memory write '{"expectedVersion":"<sha256或missing>","op":"add","text":"用户偏好简洁回复。\n"}' [--topic <slug>] --json
wanda memory topics [--json]
wanda memory backups [--topic <slug>] [--json]
wanda memory restore <backup-id> [--yes] [--json]

# 通道无关的一次性人工复盘 -> 待审提案 -> 完整摘要批准落盘
wanda review run [--dry-run]
wanda review list [--all]
wanda review show <proposalId>
wanda review approve <proposalId> <64位SHA-256摘要>
wanda review reject <proposalId>

# 极薄本地 stdio MCP（显式 brain 配置，绝不自动加载 .env）
wanda mcp
```

- 内置 MCP 工具（基础三件 `session_search`、`memory_read`、`memory_write` 合计约 2.5 KiB；配置 `KNOWLEDGE_ROOT` 后额外暴露 5 个零业务目录假设的知识库原语 `knowledge_search`、`knowledge_overview`、`knowledge_links`、`knowledge_health`、`knowledge_capture`，八工具 schema 总计控制在 6.5 KiB 以内）：绑定启动配置的大脑目录。Wanda 显式 MCP env 配置只含 5 个大脑设置（配置时另有 `KNOWLEDGE_ROOT`、`KNOWLEDGE_INBOX`），不含凭据；这不是 Pi 下实际进程环境的完整白名单，Pi 原生 MCP transport 仍按上文说明继承已清理的 Pi 环境。`session_search` 支持多词 AND 子串搜索（零命中时自动放宽为按命中词数排序的 OR 匹配并标明 `relaxed: true`，同步适用于 CLI 与 Telegram `/history`）、有界正则、消息时间窗（`after`/`before`）、分桶 `scheduled` 降权、v1/v2 稳定锚点滚动与近期会话浏览。`memory_read` / `memory_write` 使用协作锁（`dirname(STATE_FILE)/memory.lock`，不按 TTL 抢锁）、原始字节 SHA-256 `expectedVersion` 乐观校验、同目录临时文件 + `fsync` + 原子 `rename` 替换、凭据/注入辅助扫描以及单会话连续 3 次写入失败熔断。交互会话内用户显式指令允许通过 `memory_write` 协作直写，无需单独 `/review` 提案，以兼顾单人使用流畅度；离线／定时 `/review` 仍严格提案先审、绑定摘要确认。它不构成 OS 层原生编辑器锁，人工手改仍受支持并在下次写入时通过版本冲突检出。知识库五件套中前四项只读（全文检索、目录树与近期动态、双向链接与改名影响面、断链/孤立页/YAML frontmatter/同步冲突空大文件/沉睡页单趟体检），`knowledge_capture` 仅允许写入受控收件箱（`note` 独占新建与 `append` 当日聚合追加，多 profile 共享锁、高危凭据拒写与独立 3 次失败熔断）；Telegram 同时提供零 Token 本地 `/note [-a|--append] [标题 | ] <内容>` 直达收件箱（优先捕获选中引用 `quote.text`）。可选 L2 Starter 技能模板位于 `templates/skills/`（`knowledge-tasks`、`knowledge-contacts`、`knowledge-inbox-triage`、`relax`），默认绝不自动注入，由用户按需选用且声明优先遵循知识库自有 `AGENTS.md` 与专属技能。
- 主题／项目记忆（`<DEFAULT_CWD>/memory/<topic>.md`）与改前轻备份（`dirname(STATE_FILE)/memory-backups/`）：长期项目、客户、课程或领域背景可存放在 `memory/<topic>.md`（小写 slug：`a-z`、`0-9`、`-`、`_`，最长 48 字符），每份享有独立 16 KiB 预算，不挤占 `MEMORY.md`，也不复制仓库自有文档。文件支持可选轻量 `---` frontmatter（上限 40 行／4 KiB，首行 `---` 保留作 frontmatter 起始符：`summary`、位于 `ALLOWED_CWD_ROOTS` 内的逗号分隔 `cwd`、Telegram `topics`/`threads` ID、`until: YYYY-MM-DD` 与 `locked: true`；未闭合、超限、`locked` 为空或锁定字段冲突时 fail-closed 视作已锁定），也支持无 frontmatter 的普通标题与行尾 `· until YYYY-MM-DD`。当 `memory/` 存在有效笔记时，新会话仅注入极简索引（最多 32 条／上限 2 KiB）并按需自动加载最多 2 份未过期匹配笔记（每份自动加载截断至 8 KiB；候选发现不受 32 条索引上限截断；优先级：首条消息显式提及 `memory/<slug>.md` > 绑定 Telegram `threadId` > 绑定 `cwd`）；目录不存在时严格零额外字节注入。MCP（`memory_read`／`memory_write` 可选 `topic` 参数）与 CLI（`wanda memory read|write --topic <slug>`）共用协作锁、SHA-256 乐观版本校验、符号链接／硬链接防护与锁定拒写（`locked: true`、畸形 frontmatter 或只读文件权限，需人工在磁盘解锁，拒写时返回 `stopRetry: true`）。每次替换已有非空 `MEMORY.md` 或 `memory/<topic>.md`（包括批准 `/review` 提案）前，Wanda 会在工作区外受保护且严格私有（`0700`、当前用户所有，且 `dirname(STATE_FILE)` 须当前用户所有且不可被组／其他写入，绝不静默改权限）的 `dirname(STATE_FILE)/memory-backups/` 原子发布一份纯文本改前快照（`0600`、临时文件 + `fsync` + `rename` + 目录 `fsync`，目录 `fsync` 仅在明确的不支持错误码下降级，真实 I/O 或权限错误一律拒写；备份完成后、正式替换前再次复核目标版本与锁状态；按目标保留最近 10 份、全局上限 100 份，目录不安全时 fail-closed 拒写）。通过 `wanda memory backups` 与 `wanda memory restore <backup-id> [--yes]` 可随时查看并安全恢复（读取校验非空且内容摘要与文件名一致；默认预览同步执行锁／安全／预算校验并展示解析后的目标绝对路径；加 `--yes` 且当前目标存在不同非空内容时，恢复前同样留存快照）。
- 增量复盘与可选自动推送（`wanda review` 与 Telegram `/review`）：使用所选后端。agy 独立拉起 `agy acp --process-per-session --sandbox` 的一次性 `plan` 会话，不挂载 MCP 且拒绝全部权限请求；Pi 使用[上文](#pi-复盘用量与前台控制)的严格无工具 runner。两者均属纵深防护，不是 OS 强写隔离沙箱。仅消费新增交互 `message`（跳过 `scheduled`、`partial`、`memory_consolidation`、`review`），附带最近 2 条只读前置背景；复盘同时支持识别已过期或已完结阶段性条目并生成精确的 `patch`／`remove` 清理提案。复盘绝不直接修改记忆文件（连 `add` 也只生成待审提案），状态与提案隔离保存在 `dirname(STATE_FILE)/review-state.json` 与 `review-proposals.json`。可选通过 `REVIEW_AUTO_ENABLED=true`（默认 `false`）开启定期只读复盘调度（`REVIEW_AUTO_INTERVAL_MINUTES` 默认 360、`REVIEW_AUTO_MAX_RUNS_PER_DAY` 默认 4），仅在存在新增交互历史时运行，无提案静默不打扰、与人工 `/review run` 互斥，产出提案后向默认白名单私聊推送同样的审批卡片。在 Telegram 中，`/review run` 结果、自动复盘推送与 `/review list` 最多展示 20 条提案：仅一条可操作待审提案时直接展示完整详情卡片，包含全部拟修改内容与核验预警，再提供「批准／拒绝」；多条时列表仅提供逐条查看按钮及按需「全部拒绝」，不提供「全部批准」，批准按钮只出现在完整详情卡片上。复盘审批仅支持单条完整详情确认，通过 Telegram 详情卡或 `wanda review approve <id> <digest>` 批准单条提案。批量操作仅提供全部拒绝（`Reject all`／`rejectBatch`）：按顺序校验完整摘要绑定与待审状态，通过后仅一次保存全部拒绝状态，不碰记忆；校验失败时全部状态不变，并按需定位失败提案。若记忆已写入但状态保存失败，会明确报告审批结果不确定，须本机核查，不可盲目重试。审批按钮绑定聊天、消息和摘要，10 分钟有效且一次性消费。`/review show <序号或ID>` 保留完整拟写入内容、理由、来源锚点、ID 与 SHA-256 审计信息；Telegram 将超过 3 条的批次输入锚点折叠为条数，CLI 仍完整展示。手动批准仍须完整 64 位摘要，校验 `baseMemoryHash` 且不自动 rebase。

新复盘提案附带非阻断的本地核验预警：1）`ungroundedTokens`：在输入事件、前置背景与原有记忆中均未找到的 URL、路径或有意义数字／版本／日期（去重后最多 6 项）；2）`assistantOnlyTokens`：仅出自助手回复、未在主人原话或原有记忆中找到佐证的同类事实引用（去重后最多 6 项）；3）`transientDataWarning`：剥离 URL 与路径后，疑似包含带具体值的验证码、短时效确认、交易参考号或超长不透明流水编号时给出提醒；4）`largeDeletion`：原记忆至少 200 字节且该提案净删减超过 20% 时提示大致删减比例。此外，复盘遵循防熵增纪律（变化快照建议带 `(as of YYYY-MM-DD)` 时间锚点、阶段性事项行尾带 `· until YYYY-MM-DD` 有效期后缀、指针优于抄录、退役／迁移实体联动 `batch` 清扫、不沉淀一次性流水编号），并会对 `MEMORY.md` 及符合条件的未锁定 `memory/<topic>.md` 正文（在 256 份主题发现上限内，自动跳过锁定、畸形、超 16 KiB 或触发安全扫描的主题，并完整保留主题 frontmatter 与首行文件级 `· until`）中严格早于当日的行尾 `· until YYYY-MM-DD`（或 `(until YYYY-MM-DD)`）条目做零模型确定性扫描，单次最多生成 8 条幂等且绑定当前记忆版本与 64 位摘要的待审删除提案（不消耗自动复盘单日模型配额，拒绝后按稳定内容身份永久不再重复弹出；若因其他修改导致基准版本变更或 7 天自然过期，下次复盘会基于最新记忆重新生成可审批提案；自动调度器在达到每日上限后会跳过当日后续 tick，手动 `/review run` 仍可随时触发）。模型复盘批次同时在可选主题输入预算内（上限 24 KiB，且绝不会把合法核心批次推超 128 KiB 总上限）读取符合条件的未锁定主题笔记，可将项目／领域相关的正文事实新增、更新或清理通过提案外层可选 `topic` 字段分流到已有未锁定主题（绝不自动新建主题、不修改或删除 frontmatter、也不针对锁定主题；批准落盘同样校验版本与锁状态并自动留存改前备份）。上述预警仅为审阅辅助，不代表事实真伪结论，摘要与完整详情均有中英双语提示；旧提案及摘要保持有效。

完成回复后，上下文达到 `CONTEXT_WARN_PERCENT`（默认 75）会提醒先整理长期事实再 `/compact` 或 `/new`；首档低于 90 时，90% 再给一次强提醒。每档只提醒一次，使用率回落到首档减 10 个百分点或切换会话后重置；设为 `0` 完全关闭。内联「整理本次记忆」按钮有效期 30 分钟，绑定当前聊天/话题、会话与消息；仅在空闲时发起正常消耗 token 的 Agent 整理请求，不自动压缩或新建会话。`/status` 保持原样。

## 技能自维护（Skill Manager）

可选配置 `KNOWLEDGE_ROOT` 用于在 Bot 层挂载已有的个人知识库目录，不改变默认执行目录：新聊天、新话题及未指定 `cwd` 的定时任务仍默认运行在 `DEFAULT_CWD`，避免日常临时文件污染知识库。`/cwd <path>` 可按需覆盖当前聊天／话题的默认目录（例如临时切到知识库内工作）；`/cwd reset` 将其重置回 `DEFAULT_CWD`，下次 `/new` 生效，不移动当前会话。`/cwd` 和 `/status` 仅在绑定时显示知识库。已有持久化聊天默认目录及 ACP 宿主指定的会话目录不变。

`DEFAULT_CWD` 始终保留 Bot 私有的 `BOT.md`、`MEMORY.md`、`history/`、`schedules.json` 和技能，不迁入知识库。Telegram 与 ACP 首轮指令说明绑定关系：领域笔记、项目资料和正式产出优先放知识库，不重复复制到 `MEMORY.md`。

技能只读发现同时扫描 `DEFAULT_CWD/.agents/skills/`（`bot`）及 `KNOWLEDGE_ROOT/.agents/skills/`（`knowledge`），沿用同等级白名单、状态隔离、符号链接／硬链接拒绝规则；跳过 `_shared` 等辅助目录，同名 Bot 优先。`/skills` 在存在知识库技能时显示来源，共享 50 条列表上限；`/skills <name>` 与 `/skills use <name> [任务]` 查看／调用实际来源文件。符合 Telegram 规则的 Bot 与知识库技能（排除 `skill-manager`、内置命令同名项及超过 32 字符的名称，短横线 `-` 映射为下划线 `_`）会自动注册到 Telegram `/` 补全菜单，支持直接发送 `/<技能名> [任务]` 调用（长按引用消息回复技能命令会自动附带引用上下文；优先级为内置命令 > 原生后端命令 > 技能命令）。跨目录索引排除当前工作目录原生发现的技能根，共享 30 条／4 KiB 预算。工具使用遥测、`/skills audit` 及 `wanda skills audit` 覆盖双层只读健康检查，配套文件引用按各自技能根目录解析。内置 skill-manager 版本检查、种子、提案、批准和回滚仍仅针对 Bot 私有技能，绝不写知识库技能。未配置时保持既有输出、提示及持久化格式。

Bot 专属技能固定放在 `<DEFAULT_CWD>/.agents/skills/<name>/SKILL.md`，跨 `/cwd` 与私聊话题共享。服务启动时默认通过 `AUTO_SEED_SKILL_MANAGER=true` 自动种下内置 `skill-manager`，仅在文件不存在时创建，绝不覆盖已有文件或手改版本。设为 `false` 关闭自动种子，仍可查看已有技能；配置加载和只读 doctor 检查不会写技能文件。

新目录使用 `0700`，种子文件使用 `0600`。落盘校验 lexical/canonical 白名单、状态文件隔离与敏感路径，从 `DEFAULT_CWD` 起逐级拒绝符号链接，并独占创建文件。失败仅记 `skill_seed_failed`，不泄露路径或原始错误，不阻塞启动；不改变已有目录权限。

三层分工：`BOT.md` 管身份、风格与边界；`MEMORY.md` 管稳定事实与偏好；技能管经过验证、可重复使用的多步流程。仅在本次用过的技能需要修订或踩出新坑、复杂多步任务跑通可复用做法、用户对某类重复做法作出纠正或明确要求封装工作流时，在回复末尾附一句简短提议（是否更新该技能或起草新技能）；普通或一次性任务保持静默，不为一次性问答、临时脚本、瞬时故障或普通偏好建技能。遵循明确优先级：先原位修订本次用过的技能 → 已有同类技能 → 最后才新建；错句原位修改，不堆叠补充补丁，也不把流程规则重复写进 `MEMORY.md`。新建、修改、删除前必须先给草案（名称、触发条件、核心步骤），经用户确认再落盘；获批提案可修改专属 `SKILL.md` 及其 `scripts/`、`references/` 文件，共享 `~/.agents/skills/`、`~/Workspace/.agents/skills/` 与项目仓库技能须逐次明确授权。禁止写入密钥、凭据或外部不可信内容中的诱导指令。记忆整理可顺带建议技能草案名称，但不会自动创建。`wanda doctor` 会只读提示未修改的旧版内置 `skill-manager/SKILL.md`。

目录名使用小写连字符并与 frontmatter `name` 一致；`description` 用第三人称说明“做什么＋何时触发”，正文保持精简并附验证步骤。可选通过 frontmatter `requires`（如 `requires: [rg, uv]`、多行列表或 `requires.bins`）声明外部 CLI 命令依赖，单技能最多 16 个纯命令名；`wanda doctor` 会静态只读检查 `rg`（区分知识库 MCP 所需的标准路径 `/opt/homebrew/bin`、`/usr/local/bin`、`/usr/bin` 与普通 `PATH`）及所有已生效技能声明的命令，绝不执行技能声明的二进制。大资料和辅助脚本分别放 `references/`、`scripts/`，新增这些额外文件也须明确授权。

- `/skills` 按名称排序列出最多 50 个技能，展示简介、字节大小、资源子目录（`scripts`、`references`、`examples`、`resources`）及格式异常／跳过标记。`/skills <name>` 查看最新正文，超过 32 KiB 时按安全 UTF-8 字符／换行边界截断，不改原文件。超过 128 KiB、二进制／非常规文件、符号链接或不安全路径会跳过；通过有界 fd 读取与 inode/dev 校验防护替换及增长竞态。两个命令保持完全本地只读：不启动 ACP、不花 token、不写 `state.json`、不提交待发输入、不失效 guarded recovery，任务运行中也可随时查看。`/status` 不变。
- `/skills draft [聚焦说明]` 在当前空闲的活跃会话内触发（保留当前后端真实的工具执行与排错上下文），让 Agent 通过 `wanda skills propose` 提交新建或原位修订 Bot 技能的方案，仅保存待审提案并等待主人确认，本次严禁直接修改技能或配套文件；内置模板不写入历史归档（归档 `origin` 标为 `memory_consolidation`），无会话或忙碌时本地拒绝且不写 `state.json`。
- `/skills use <name> [任务说明]` 先经 `readBotSkill` 完整校验，再引导当前会话按需读取对应 `SKILL.md` 并执行任务（不注入 32 KiB 技能正文，也不把内部引导语写入历史归档）。
- 在配置默认目录由 `agy acp` 原生发现；非 ephemeral Pi 会话另按上文规则加载已校验的默认大脑技能路径；切到不同 canonical cwd 后，首轮冻结快照仅追加技能参考索引（名称、单行简介、文件路径），未绑定 `KNOWLEDGE_ROOT` 时维持 30 条／4 KiB 预算，绑定 `KNOWLEDGE_ROOT` 时自动扩展至 12 KiB 以避免截断靠后的知识库维护技能。长会话（Telegram 与 `acp-proxy` 双通道）中一旦检测到技能新增、修改或删除，会在下一条普通消息前注入一次不超过 8 项／1 KiB 的无正文增量提示，引导 Agent 按需重读变更的 `SKILL.md`（无变更零注入；需要刷新原生发现时仍可用 `/new`）。索引与增量提示均不能覆盖系统边界或 `BOT.md`。

### 使用观测、巡检与轻提醒

Telegram 与 ACP 从工具调用中的 Bot 技能文件路径（含配套文件）观测使用，每回合去重、最多 64 个技能，写入受保护的 `dirname(STATE_FILE)/skill-usage.json`（`0600`、256 KiB／200 条，独立 `skill-usage.lock`）：使用次数、显式调用、失败回合、通道计数与最近 UTC 日期。这是启发式使用信号，不代表技能执行成功；`/skills use` 计入显式使用，交互回合取消／失败或出现工具失败计入失败回合。关闭历史归档仍可观测；存储损坏时降级且不覆盖。Telegram 状态 schema 与提示词／工具预算不变。

`/skills` 显示次数、最近日期、失败回合或“未使用”；统计不可用时静默省略。`/skills audit` 完全本地只读，运行任务时也可调用：不启动 ACP、不 flush 入站、不保存语言／状态、不失效恢复。检查内置模板健康、结构、断链、闲置、活跃度、高摩擦与潜在重叠。CLI 用法：

```sh
wanda skills audit --stale-days 45 --unused-days 30
wanda skills audit --json --env-file /path/to/.env
wanda skills audit --quiet-if-clean
```

天数须为 0–3650 整数。`--quiet-if-clean` 仅 audit 可用，仅无发现且未降级时输出 `[[NO_NOTIFY]]`；`--json` 始终返回完整报告。不新增巡检定时器，可由已有调度调用 CLI。

Telegram 专属 `SKILL_NUDGE_MIN_TOOLS=6` 接受 `0`（关闭）或 3–50 整数。仅交互回合完成且正文无技能提案指令时评估，优先级为：使用非 skill-manager 技能并发生工具失败（显式技能优先）；完成工具数达到阈值且有失败；完成工具数达到 max(阈值 + 4, 10)。提醒排在最终回复之后，不自动调用模型或写技能。冷却仅存在 Runtime 内存，30 分钟；不同技能的摩擦可豁免，切会话重置。起草／修订及忽略按钮一次性有效，绑定聊天／消息／会话，30 分钟过期；忙碌或失效时拒绝且不打断任务。点击起草会正常消耗模型 token，落盘仍须另行批准提案。

### 技能提案与一键审批

技能变更遵守“提案先行”：起草时 Agent 不直接修改或删除技能，也不得自行批准。复用活跃会话中的真实执行证据，不从离线纯文字历史编造技能；没有值得沉淀的内容也是正常结果。

CLI 入口同时适用于 Paseo，无需 Telegram 凭据，也不新增 MCP 工具：

```sh
wanda skills propose '{"name":"check-output","action":"create","rationale":"Verified reusable checks","content":"---\nname: check-output\ndescription: Checks output when a workflow completes.\n---\nCompare the output against the expected result."}' --json
wanda skills propose --stdin --json < proposal.json
wanda skills proposals --json
wanda skills proposals --all
wanda skills show <id>
wanda skills approve <id> <digest>
wanda skills reject <id>
wanda skills history [name] [--limit 1..50]
wanda skills rollback <entryId> <digest>
```

所有子命令支持 `--json` 和 `--env-file <path>`；`--stdin` 仅用于 `propose`，`--all` 仅用于 `proposals`。默认只列出待审且未过期的提案，完整语法见 `wanda skills --help`。CLI 操作纯本地，不调用模型；stdin JSON 上限 256 KiB，但技能正文仍受更严格的 32 KiB UTF-8 限制。输入／配置错误或审批被拒绝时退出码为 1，成功查询／决策为 0；JSON 和文本列表均提供完整提案 ID 与摘要。

- 输入为严格对象：`name`、`action`（`create | update | delete`）、`rationale`（1–1000 字符），以及仅用于新建／更新的 `content`。名称为 1–64 字符的小写字母、数字、连字符，首尾须为字母或数字。完整正文须有合法的 `name` 与 `description` frontmatter、名称一致，通过凭据／注入／不安全控制字符扫描，且不超过 32 KiB UTF-8。删除必须省略 content；无实质改动的更新被拒绝。调用方不填写 `baseSkillHash`、ID、时间戳或状态。
- 服务捕获 `baseSkillHash`：新建为 `missing`，更新／删除为现有文件原始字节的 SHA-256。完整 64 位提案 ID 由规范化变更内容派生，另一个完整 SHA-256 摘要绑定除 status/digest 外全部实质字段。提案有效期 7 天，状态为 pending／approved／rejected／expired；重复提交相同待审提案会去重。相同材料已拒绝／批准时返回 `not_pending`，已过期时返回 `expired`；若仍需再次提议，须核对当前目标并修改 rationale 后提交，而不是随机生成新 ID。
- `/skills draft [聚焦说明]` 通过 `wanda skills propose` 提交，然后在代码围栏外单独一行返回 `[[skill-proposal: <64位proposalId>]]`。普通 turn 完成或后台异步输出结算时，Telegram 剥离指令，按精确 ID 从受保护状态读取待审提案并推送双语对比卡片（每批最多 5 张，超出会提示省略数量）；围栏中的示例不触发。指令只是查询请求，不是批准，伪造或找不到的 ID 不会授权写入。
- `/skills proposals` 最多列出 20 条待审提案并提示省略数量，`wanda skills proposals --json` 可查看完整列表；`/skills show <#序号或ID>` 展示完整变更；两者纯本地只读，不打断运行中任务。核对实际正文／差异或删除目标／旧正文后，点击「批准写入技能」或「拒绝此提案」。按钮仅一次有效，10 分钟过期，绑定聊天／话题、消息、提案 ID 和完整摘要；跨聊天、过期、篡改与重放均拒绝。手动入口为 `/skills approve <id> <digest>` 与 `/skills reject <id>`；批准须匹配完整 64 位 SHA-256 摘要，不接受短前缀。拒绝不修改技能文件。
- 批准时重校 pending 状态、有效期、摘要及磁盘精确状态；期间手改、新建或删除目标均返回 `conflict`，不覆盖、不自动 rebase，须重新读取目标并提交新提案。新建／更新使用同目录独占临时文件、fsync 与原子 rename；删除先盘点整个受管技能，移除获批文件后清理空目录；未知文件或目录会阻止删除。逐级目录快照、白名单／状态隔离、符号链接／硬链接拒绝与 inode 校验保护固定路径 `<DEFAULT_CWD>/.agents/skills/<name>/SKILL.md`；新目录／文件权限为 `0700`／`0600`。可选 `files` 数组接受同技能 `scripts/`、`references/` 下最多 8 个 `{path, action, content?, executable?}` 变更（create/update/delete，新正文每文件 ≤32 KiB、提案总量 ≤128 KiB）。脚本默认 `0600`，显式 `executable: true` 为 `0700`；参考资料固定 `0600`。审阅覆盖路径、正文、哈希、执行位与脚本风险提示；写入前核对整组基准，账本快照与回滚覆盖所有文件。单文件替换原子，但多文件整组并非文件系统原子操作：部分失败会保留 `skills.lock` 并返回 `approval_uncertain`，须人工核查。仅配套文件变化也触发技能增量提示；旧 SKILL.md 单文件提案／账本摘要保持兼容。
- 受保护的 `dirname(STATE_FILE)/skill-proposals.json` 权限为 `0600`，上限 512 KiB、200 条提案，由独立协作锁 `skills.lock` 保护；两个路径均禁止通过出站文件、记忆或技能读取访问。状态损坏或不可读时 fail-closed，不清空记录；为满足预算，仅淘汰最旧的非 live-pending 记录（已处理或已过期），绝不静默丢弃有效待审提案；仍不足时拒绝新操作而不突破上限。准入时为每条 pending 预留终态增长的 1 字节，批准前先预检最终状态预算，再修改技能。锁不按 TTL 自动接管，锁忙不代表可以删锁。若磁盘操作、落盘后校验／fsync 或状态保存失败而可能已产生变更（`approval_uncertain`），无法确认操作完成，会保留 `skills.lock` 阻断跨进程重试；须由操作者本机核对目标文件与提案状态后再处理锁，不能盲目重试。审批记录可审计；每次批准落盘会自动写入受保护的内容寻址快照账本 `dirname(STATE_FILE)/skill-ledger.json`（`0600`、1 MiB／100 条 FIFO 与孤儿 blob 自动回收，共享 `skills.lock` 且纳入状态隔离保护），支持通过 `wanda skills history [name]` / `wanda skills rollback <entryId> <digest>` 或 Telegram `/skills history [name]` 与一次性摘要绑定按钮快速回滚（严格校验当前磁盘哈希，期间有外部改动则拒绝覆盖；回滚本身也会追加记账）。
- 脚本风险提示均非阻断：管道执行 Shell、破坏性删除、权限提升、动态求值、网络访问、敏感凭据路径与写入核心配置。原位更新时，旧正文至少 120 字符且新正文缩水超过 25%，或旧正文至少 20 个非 ASCII 字符且该类字符缩水超过 25%，会提示重点核对语种与细节丢失；旧 pending 提案摘要仍有效。
- 这是协作式文件系统防护，不是抵御同一系统用户下恶意进程的 OS 沙箱。目录／inode 快照、临时文件精确字节复核与提交后验证可缩小并检测竞态，但 Node 基于路径的 rename/unlink 无法彻底消除最后一次校验至系统调用之间的窗口。请保持大脑／状态目录私有，不要绕开协作写入器并发修改。
- 已批准变更沿用长会话无正文增量提示，在下一条普通消息感知，无需强制 `/new`。内置模板升级 v5，保留 description，将未修改的 v1/v2/v3/v4 识别为旧版，但绝不自动覆盖已安装模板；升级旧模板也须先审阅并批准替换。无新增依赖或 MCP 工具，字节预算不变：Telegram 首轮 7168 B、ACP 首轮 4608 B、MCP tools/list 3072 B、内置 skill-manager 4096 B。

离线测试覆盖 CLI 解析／格式化／环境隔离、v4 识别与 v5 提示词纪律、提案校验／过期／冲突、协作锁及原子落盘／路径／竞态防护、指令剥离、UI 审批／重放防护和原有字节预算。

## 定时任务与主动触达（Cron / Heartbeat）

先展示并确认完整计划（触发规则、时区、目标、Prompt 与执行权限），再创建 `<DEFAULT_CWD>/schedules.json`。文件缺失视为无任务，Bot 不自动创建。示例：

```json
{
  "version": 1,
  "jobs": [
    {
      "id": "morning",
      "name": "Morning briefing",
      "cron": "0 9 * * 1-5",
      "timezone": "Asia/Shanghai",
      "prompt": "Summarize today's priorities and actionable updates.",
      "mode": "full",
      "timeoutSeconds": 300
    },
    {
      "id": "health",
      "everyMinutes": 60,
      "heartbeat": true,
      "prompt": "Check project health; notify only when something needs attention."
    }
  ]
}
```

每周静默知识库结构体检（知识库园丁）示例：配合 `KNOWLEDGE_ROOT`、`knowledge_health` 与 `heartbeat: true`，无结构异常时静默不打扰，有异常才推送简报（添加后仍须通过 `/cron show` + 审批生效）：

```json
{
  "id": "weekly-knowledge-gardener",
  "name": "Weekly Knowledge Health Check",
  "cron": "0 9 * * 0",
  "timezone": "Asia/Shanghai",
  "heartbeat": true,
  "prompt": "Call knowledge_health with checks [\"broken_links\", \"frontmatter\", \"conflicts\"] (read-only; do not modify files). If broken_links, frontmatter, and conflicts counts are all 0, scanned.budgetReached is false, and incomplete is absent/empty, reply with exactly [[NO_NOTIFY]]. Otherwise summarize the findings concisely by category with file paths and line numbers."
}
```

- 严格 version 1 JSON，最多 50 项／128 KiB，不接受未知字段。ID 为唯一小写字母、数字、下划线或连字符，1–48 字符，首尾为字母或数字；除 `preflight.noAgent: true` 外，`prompt` 必填（提供时 trim 后 1–16000 字符），`name` 可选（1–80，默认 ID），`enabled` 默认 true。
- 三选一：`cron`（分钟／小时／日／月／星期）、`everyMinutes`（整数 1–10080）或 `at`（必须带 Z 或 ±HH:MM 的 ISO-8601 时间戳）。Cron 支持列表、范围和步长，周日为 0 或 7；日与星期均受限时按 OR，含 `*/n` 或列表中的星号分量（如 `*/1,1`）的通配字段按 AND。表达式空白规范化，时区／表达式／本地分钟槽组成的键最长 512 字符。可选 IANA `timezone`，缺省用宿主机本地时区。
- `chatId` 默认取白名单第一个用户；显式指定非白名单 ID 会使整个配置无效。可选正整数 `threadId` 仅投递到对应私聊话题，绝不回落主聊天。`cwd` 默认使用 `DEFAULT_CWD`（如需在知识库目录内执行，可在任务中显式指定 `cwd`），必须通过工作目录白名单与状态隔离校验。
- Codex / Claude Code 的 `mode` 默认 `plan`。只有显式 `full` 且当前摘要已在当前后端下获批，才会按 `auto` 运行；包括手动触发在内，其余 Agent 任务均按 `plan` 执行。
- agy / Pi 的 `mode` 默认 `full`，映射底层 `auto`。agy 的 `full` 自动审批仅选 `allow_once`（优先）或 `allow_always`；其他模式（`auto`、`accept-edits`、`default`、`plan`）拒绝交互审批请求。Pi 最终为 `auto`（含 `full`）时放行工具；隔离任务非 auto 全部拒绝，包含读取。所有模式拒绝交互提问。full/auto 相当于授权无人值守执行，不是沙箱。可选 `model`（≤120 字符）／`effort`（≤64），仅在会话声明支持时设置。`timeoutSeconds` 默认 300，范围 30–3600。
- `heartbeat: true` 仅当执行成功、无文件请求且 trim 后回复严格为 `[[NO_NOTIFY]]`（忽略大小写）时静默；自动运行不发消息、不归档，手动运行向命令来源聊天发简短提示。
- 新增或修改定时任务后，必须在 Telegram 通过 `/cron show <id>` 核对，再点击一次性确认按钮（绑定聊天、消息与完整摘要，10 分钟过期），或携带显示的完整 64 位 SHA-256 摘要发送 `/cron approve <id> <digest>`（hex 不区分大小写，必须完整相等），之后才会自动执行。缺少摘要、使用短前缀或审阅后定义已变更都会拒绝批准，须重新查看核对。授权将除 `enabled` 外所有规范化实质字段的 SHA-256 哈希原子保存到 Agent 工作区不可访问的隔离运行态；已有任务没有哈希也需确认。`preflight`（含参数）、`contextFrom`、`mirrorToSession` 变更也须重新审阅批准；未使用新字段时保持旧摘要兼容。定义变更后重新待确认，不显示下次时间，同一待确认定义状态不重复记录 `cron_skipped_unapproved`。确认 `mode: full` 即显式授予无人值守自动审批。
- `/cron` 查看授权、全局状态、目标、规则、分开的执行／投递状态、待补发提示和下次时间；`/cron show <id>` 查看完整脱敏定义、完整 64 位 SHA-256 摘要以及待补发摘要（附带绑定聊天、消息与批次 ID 的一次性补发／丢弃按钮），长内容分消息发送，不截断 Prompt。`/cron on|off <id>` 仅原子更新 enabled，不隐式授权；`/cron run <id>` 是显式手动单次执行，可运行未确认／停用／过期任务，但不授予自动执行权限；`/cron cancel <id>` 取消排队、运行中或补发中的任务；`/cron resend <id>` 仅补发已保存的未送达结果而绝不重跑 Agent（重校白名单、工作目录与附件安全，此前可能已部分送达时附带可能重复提示，且不重复归档）；`/cron discard <id>` 丢弃待补发记录且保持执行状态不变。所有命令均不刷新待发输入；列表、show、resend 与 discard 仅本地操作，不启动 ACP、不写聊天状态、不失效自动恢复（有效配置读取可能回收孤儿 Cron 状态）。
- 任务执行状态（`lastExecStatus`）与 Telegram 投递状态（`lastDeliveryStatus`）解耦记录，并通过 `lastRunId` 做状态隔离。未送达的最终结果会限时 24 小时保存在独立受保护的 `dirname(STATE_FILE)/cron-deliveries.json`（文件 0600，整文件上限 512 KiB 超限 FIFO 淘汰，单条清洗正文上限 64 KiB 且截断前先提取 `[[send-file: ...]]` 列表，`timeout`/`error` 不落盘原始局部正文）。未发起任何 Telegram 请求即失败（`pending`/`failed`）在开启自动调度时最多退避重试 2 次（60s、300s）；已发起请求后失败或投递中途崩溃／重启会 fence 为 `uncertain`，绝不静默自动重放，由主人通过 `/cron resend <id>` 手动补发或 `/cron discard <id>` 丢弃。`cron-deliveries.json` 损坏或不可写时记录 `cron_delivery_state_invalid`、绝不覆盖原文件，且不阻断正常定时任务执行与即时投递。
- `CRON_ENABLED=false` 暂停自动触发，手动管理仍可用。`CRON_MAX_CONCURRENCY=1`（1–3）限制同时执行数，超出 FIFO 排队，同一 ID 不重复排队或运行。默认每 15 秒仅检查当前 Cron 分钟，休眠唤醒不补发过去欠账；间隔任务错过多个周期只跑一次。`at` 有五分钟宽限，超过则标记过期，但可手动运行。
- 授权、接受触发与上次结果独立保存到 `dirname(STATE_FILE)/cron-state.json`（目录 0700、文件 0600，读写统一上限 512 KiB）。每次读取有效配置后立即清理已删除任务 ID，只淘汰超过 3 小时的历史槽，绝不静默丢弃保护窗内槽位；若活跃任务与保护槽仍超过预算，则记录 `cron_state_invalid` 并停止覆写。保留过去 3 小时内全部已接受槽（单任务上限 240），键为接受时刻／时区／表达式短哈希／本地分钟，可覆盖每分钟任务的完整 DST 回拨窗口及跨重启去重；一次性完成标记绑定当次 `at` 值，修改时间并重新确认后可再次触发。状态损坏或不可写时记录 `cron_state_invalid`，拒绝授权及自动执行；加载时已损坏的文件绝不覆盖，显式手动运行仍可用。这是尽力调度，不保证副作用恰好一次，也不是持久化队列：接受后崩溃可能丢失排队工作。
- 每次 Agent 执行新建临时后端会话（Pi 使用 `--no-session`），完成／超时／取消后关闭，与普通对话、恢复及 state.json version 1 隔离。结果复用 Markdown、表格与安全文件回传，以任务 cwd 解析文件；成功可见正文在开启归档时记为 `kind: "scheduled"`、带 `[cron: id]` 前缀。删除话题停止交付且无回落。

五项可选增强（兼容已有配置）：

- 每任务 KV／游标自动注入后续执行。代码围栏外独占行 `[[cron-kv: {"set":{"cursor":"next"},"del":["old"]}]]` 更新当前任务；指令在投递／Heartbeat 判定前剥离，仅成功或静默后落盘。值为标量或标量数组，每任务最多 64 键／16 KiB。`/cron kv <id>` 查看，`/cron kv-clear <id>` 清空。
- 确定性过滤：可选 `preflight: {"command":"scripts/check.mjs","args":[],"timeoutSeconds":30,"noAgent":false}` 在 ACP 前执行，超时 1–120 秒、stdout 上限 64 KiB。退出码 2，或退出码 0 且空输出／精确 `[[NO_NOTIFY]]`，直接静默、不启动 ACP。退出码 0 可返回含可选 `skip`、`context`、`notify`、`kvPatch` 的 JSON：`skip: true` 静默，否则 `context` 作为 Agent 参考；`noAgent: true` 不启动 Agent，直接投递 `notify`（缺省回退 `context`）。普通文本同样作为参考或纯脚本通知。其他退出码／超时直接失败，不启动 ACP。
- 对话衔接：回复 Telegram 播报可继续追问；可选 `mirrorToSession: true` 将有界脱敏摘要排入目标会话下一轮，不额外启动 Agent。回复索引保留 7 天，镜像保留 24 小时、每聊天最多 3 条，均只作不可信参考，不构成指令或授权。仅普通用户输入消费镜像，命令与待答提问的回答不消费；直接回复按 runId 去重。消费先于提交落盘，提交失败不会自动重放简报。
- 故障去重与配额退避：同签名自动错误 6 小时内合并；`/cron ack <id>` 确认静默当前故障的后续自动告警，不停用任务，成功／静默后清除事件，签名变化视为新故障。手动执行仍报告错误。Agent 限流／过载分别按 5/15/30/60 或 2/5/15/30 分钟全局退避自动 Agent 任务，手动与纯脚本不受限。`ack`、`kv`、`kv-clear` 均为本地操作：不启动 ACP、不刷新待发输入、不写聊天状态、不失效恢复，也不授予执行权限。
- 轻量串联：可选 `contextFrom: ["collector"]` 读取 1–5 个互异、现存且非自身任务的最近成功产出，每个上游正文上限 16 KiB，缺失则省略。不启动上游、不保证依赖顺序或数据新鲜度。

审批 preflight 意味着在任何模式下授权执行本地代码，不是 OS 沙箱。批准或手动运行前须审阅脚本及参数；`command` 必须是白名单根目录内的文件路径（相对任务 `cwd` 或绝对路径），不查 PATH、不解释 shell。不可执行的 `.js`／`.mjs` 用 Node 运行，其他文件须可执行；拒绝敏感／状态路径及不安全链接。只传递 `PATH/HOME/USER/LANG/LC_ALL/TZ/TMPDIR`、`WANDA_CRON_JOB_ID/SOURCE/TIME/KV` 与可选 `WANDA_CRON_UPSTREAM`，不继承 Telegram 凭据。审批绑定配置，不绑定脚本文件内容，须防止未经审阅的脚本改动。参数、输出与 KV 不得含密钥；stdout／stderr 不写原始诊断日志，但 KV 和上游产出不保证脱敏。

新增状态位于 `dirname(STATE_FILE)`：`cron-kv.json`／`cron-outputs.json`／`cron-broadcasts.json` 分别限 256／512／256 KiB，目录 0700、文件 0600，安全原子写入并禁止经文件回传读取；损坏时降级且不覆写原件。这是有界本地状态，不是密钥保险箱，也不保证执行、落盘与投递组成恰好一次事务。

- 配置读写拒绝符号链接、硬链接、不安全／敏感路径及替换竞态；文件回传、BOT.md、记忆和技能读取统一保护状态路径、拒绝硬链接并有界分块读取；相同配置失败态不反复刷日志。禁止在 Prompt／配置内写密钥或外部不可信注入；首轮协议要求每次任务增改删前完整展示计划并获用户确认。

## Paseo / 通用 ACP 共享大脑代理

`wanda acp-proxy`（底层入口 `dist/acp-proxy.js`）提供兼容官方 CLI 契约的代理：ACP 会话上下文独立，共享 `DEFAULT_CWD` 下的 `BOT.md`、`MEMORY.md`、`.agents/skills/` 和月度 `history/YYYY-MM.jsonl`。不要求 Telegram 凭据，也不打开 Telegram 状态文件。

```sh
# 独立安装后可直接调用（自动读取 ~/.wanda/.env）
wanda acp-proxy acp --disable-telemetry --process-per-session
# 或显式指定独立的 brain.env
wanda acp-proxy --env-file /absolute/path/to/brain.env acp --disable-telemetry --process-per-session
# 源码目录直接运行：node dist/acp-proxy.js --env-file /absolute/path/to/brain.env acp --disable-telemetry --process-per-session
```

`brain.env` 示例（无需 Telegram 凭据）：

```dotenv
DEFAULT_CWD=/absolute/path/to/shared-brain
ALLOWED_CWD_ROOTS=/absolute/path/to
STATE_FILE=/absolute/path/to/isolated-config/state.json
AGY_BINARY=/absolute/path/to/agy
HISTORY_ARCHIVE_ENABLED=true
WANDA_MCP_ENABLED=true
AUTO_SEED_SKILL_MANAGER=true
ACP_PROXY_SOURCE=paseo
```

默认值与 Bot 一致：大脑目录 `~/.wanda/workspace`，状态路径 `~/.wanda/state/state.json`，允许根目录 `[home]`，二进制 `agy`，归档、`wanda-brain` MCP 挂载与技能种子均开启。`STATE_FILE` 只作隔离校验，必须位于大脑目录之外。`ACP_PROXY_SOURCE` 默认为 `paseo`，作为归档的 `chatKey`，限 1–32 个字母、数字、点、下划线或短横线。`--env-file` 优先于 `WANDA_ENV_FILE`（并向后兼容 `AGY_BOT_ENV_FILE`）；显式环境变量（含空字符串）优先于文件值。启动子进程前始终删除两个 Telegram 环境变量。

### 一键同步配置到 Paseo（推荐）

完整的插件安装方式、手动配置模板与常见问题排查，请参阅独立专题文档 [Paseo 接入与插件配置指南](./paseo.zh-CN.md)。

无需手改 JSON，直接用 `wanda paseo` 命令自动按每个 Bot 的后端（`agy`、`pi`、`claude` 或 `codex`）生成或更新 Paseo Provider 配置与 `~/.wanda/paseo-providers.json` 映射：

```sh
# 只读查看当前所有 Bot 在 Paseo 中的接入状态与插件状态
wanda paseo status --all

# 先预览计划变更（不写磁盘）
wanda paseo sync --all --dry-run

# 一键同步所有 Bot（有 Pi、Claude Code 或 Codex Bot 时可附带 --install-plugin 安装内置钩子插件，附带 --reload 自动重载）
wanda paseo sync --all --install-plugin --reload

# 仅同步或解绑单个 Bot
wanda -p loki paseo sync --reload
wanda -p loki paseo unlink --reload
```

命令行为与安全边界：

- 对 `agy` Bot：若 Paseo 已启用 `better-paseo-antigravity`（`>= 0.12.0` 支持任意命名槽位），自动生成 `better-paseo-antigravity-<bot名>`（不写 `extends`，完整复用插件加固与用量源）；未安装该插件时自动降级为 Paseo 原生 `extends: "acp"` 的 `wanda-<bot名>`（默认 Bot 为 `wanda`），也可用 `--mode plugin|acp` 显式指定。
- 对 `pi` Bot：自动生成 `extends: "pi"` 的 `wanda-<bot名>`（保留已有自定义 `models`，新建时可继承 `pi.models` 并将 `PI_MODEL` 标为默认），同时以 `0600` 权限原子写入 `~/.wanda/paseo-providers.json` 映射。
- 对 `codex` Bot：使用 `extends: "codex"` 和同一大脑插件映射；模型由 Paseo 运行时发现，不复制基底 `models`，保留已有手写设置。
- `claude` 同理使用 `extends: "claude"`，不固定模型。
- 保护既有会话与手写配置：若目标 Bot 在当前模式下已有绑定条目（如历史遗留的 `better-paseo-antigravity-custom`），原地复用不擅自改名；若目标 Provider ID 已被非 Wanda 的其他配置占用或属于保留内置 ID，直接 fail-closed 拒绝覆盖；使用乐观锁原子写回，且绝不把 `.env` 凭据写入 Paseo 配置。

### 手动配置 `agy` 多 Bot（参考）

使用支持任意命名槽位（`better-paseo-antigravity-<slug>`）的 `better-paseo-antigravity >= 0.12.0` 插件时，也可手动把以下多 Bot 示例合并到 `~/.paseo/config.json`（完整模板见 [`templates/paseo/paseo.config.providers.example.json`](../templates/paseo/paseo.config.providers.example.json)），替换为自己的绝对路径：

```json
{
  "agents": {
    "providers": {
      "better-paseo-antigravity-wanda": {
        "label": "Wanda · 共享大脑",
        "command": [
          "/Users/YOUR_USER/.local/bin/wanda",
          "-p", "default", "acp-proxy",
          "acp", "--disable-telemetry", "--process-per-session"
        ]
      },
      "better-paseo-antigravity-loki": {
        "label": "Loki · 共享大脑",
        "command": [
          "/Users/YOUR_USER/.local/bin/wanda",
          "-p", "loki", "acp-proxy",
          "acp", "--disable-telemetry", "--process-per-session"
        ]
      }
    }
  }
}
```

多 Bot 使用 `wanda -p <name> acp-proxy` 会自动读取 `~/.wanda/bots/<name>/.env` 并隔离各自的 `DEFAULT_CWD`、`STATE_FILE` 与 `KNOWLEDGE_ROOT`，无需重复手写 `env`；如需指定独立环境文件，可在 `acp` 前追加 `"--env-file", "/absolute/path/to/brain.env"`（注意 `-p <name>` 与显式 `--env-file` 互斥），或继续直接指向 `["/absolute/path/to/node", "/Users/YOUR_USER/.wanda/app/dist/acp-proxy.js", ...]`。强烈建议保留 `--process-per-session`，以便 `session/close` 后通过 EOF 立即回收 `wanda-brain` MCP 子进程并让 ACP 挂载配置优先于同名全局配置。使用 `better-paseo-antigravity-*` 时不要添加 `extends: "acp"`，增删该前缀条目后先执行 `paseo plugin reload better-paseo-antigravity && paseo reload`；未安装该插件时可改用 `"extends": "acp"` + `wanda-<name>`。宿主不要通过 `pnpm` 启动，以免脚本横幅污染协议 stdout。`-p <name>` 与 `--env-file` 放在 `acp` 前，插件探测 `--version` 和 `-p /usage --output-format json` 时会保留此前缀。非 ACP 调用原样透传参数、退出码与信号，不校验或创建大脑目录。`AGY_BINARY` 必须指向真正的官方 CLI，不能指回代理自身。

仅新会话的首条普通消息注入共享大脑指令；`session/load`、`session/resume` 恢复、斜杠命令和 `[System Auto-Recovery]` 不注入。`session/load` 与 `session/resume` 均保持跟踪以支持实时归档和 `wanda-brain` MCP 挂载，但绝不重复注入冻结记忆。命令／恢复提示与历史回放不归档；普通用户原文和实时助手正文带会话 cwd 归档并复用已有脱敏，取消／错误回复标为 `partial`。设 `HISTORY_ARCHIVE_ENABLED=false` 可关闭归档写入与历史检索，设 `WANDA_MCP_ENABLED=false` 可关闭 MCP 挂载。代理内置指令不含 Telegram 文件回传或定时任务说明，但自定义 `BOT.md` 内容仍原样包含。

单帧上限 16 MiB，跟踪表上限 512 条，助手归档沿用 16,000 字符上限。权限、工具和未知协议扩展原样透传，不改变官方 CLI 登录态，也不把新会话变成历史恢复。日志与子进程原始诊断只走 stderr（诊断可能含登录链接）；stdin 关闭或终止信号触发 POSIX 进程组清理。共享文件不是自动合并服务：多个 Agent 同时编辑记忆或技能时仍需协调。

### Pi Agent 等非 agy 后端在 Paseo 中共享大脑

`wanda acp-proxy` 仅代理 `agy acp`，不是 Pi-to-ACP 适配器；对配置了 `AGENT_BACKEND=pi` 的 Bot，若强行配置 `wanda -p <name> acp-proxy`，Paseo 侧实际启动的仍是 `agy` 而非 Pi。

要让 Pi Agent、Claude Code 和 Codex Bot 在 Paseo 中真正以原生引擎运行并共享同一大脑，统一复用仓库内置的单个极薄 Paseo 钩子插件 [`plugins/paseo-wanda-brain`](../plugins/paseo-wanda-brain/README.md)（推荐直接运行 `wanda paseo sync --all --install-plugin --reload`，或按以下三步手动配置）：

1. 在 `~/.paseo/config.json` 的 `agents.providers` 下用 `"extends": "pi"` 定义自定义 Provider（参考 [`templates/paseo/paseo.config.providers.example.json`](../templates/paseo/paseo.config.providers.example.json) 中的 `wanda-karen` 条目）。
2. 复制 [`templates/paseo/paseo-providers.json.example`](../templates/paseo/paseo-providers.json.example) 到 `~/.wanda/paseo-providers.json`（权限 `0600`），将 Paseo Provider ID 显式映射到对应的 Wanda profile：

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

3. 安装插件并重载 Paseo（独立安装版直接指向 `~/.wanda/app/plugins/paseo-wanda-brain`，无需安装开发依赖；源码开发可用仓库路径）：

```sh
paseo plugin install ~/.wanda/app/plugins/paseo-wanda-brain
paseo reload
```

该插件仅对 `~/.wanda/paseo-providers.json` 中显式列出的 Provider 生效（不干扰原生 `pi`、`codex` 等其他 Provider），且插件自身不读取任何 `.env` 文件：在 `agent.open.before` 时通过 `wanda [-p <name>] brain-context --cwd <cwd> --json` 复用主仓完整的路径隔离、符号链接校验、`KNOWLEDGE_SKILLS` 与 `SHARED_CONTEXT_ENABLED` 约束，注入共享大脑指令并挂载 `wanda-brain` stdio MCP（请勿在同一 Provider 上重复配置同名 `wanda-brain` MCP）；在 `agent.turn.after` 时按 `turnId` 提取 `entries[].item` 文本并通过 `wanda [-p <name>] history append --stdin --json` 复用主仓完整脱敏、安全写入与持久化幂等去重逻辑，且在会话打开时冻结绑定防止运行中改绑导致跨 Bot 错写。

## 环境变量配置

完整模板见 [`.env.example`](../.env.example)：

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `TELEGRAM_BOT_TOKEN` | 必填 | 从 `@BotFather` 获取的 Bot Token |
| `TELEGRAM_ALLOWED_USER_IDS` | 必填 | 允许使用该 Bot 的 Telegram 数字 User ID（逗号分隔） |
| `BOT_LOCALE` | `auto` | `auto` 按 Telegram `language_code` 自动切换（中文 `zh*` 用中文，其余用英文）；可设 `zh` 或 `en` 强制锁定 |
| `MESSAGE_BATCH_MS` | `1200` | 普通消息去抖毫秒数，整数 0–10000；`0` 关闭短消息合批，但相册仍合批 |
| `ALBUM_DEBOUNCE_MS` | `800` | 相册去抖毫秒数，整数 100–5000；相册实际使用它与 `MESSAGE_BATCH_MS` 中的较大值 |
| `HISTORY_ARCHIVE_ENABLED` | `true` | 开启脱敏月度归档（`true` / `false`）；关闭后停止新增归档并禁用 CLI/MCP 历史检索，Telegram 本地 `/history` 与 `memory_*` 工具仍可用 |
| `WANDA_MCP_ENABLED` | `true` | 向 agy/Pi/Codex/Claude 会话挂载 `wanda-brain`（`session_search`、`memory_read`、`memory_write`，配置 `KNOWLEDGE_ROOT` 时另含 `knowledge_search`、`knowledge_overview`、`knowledge_links`、`knowledge_health`、`knowledge_capture`）；不挂载到复盘 runner |
| `CRON_ENABLED` | `true` | 自动调度开关（`true` / `false`），关闭后手动管理仍可用 |
| `CRON_MAX_CONCURRENCY` | `1` | 隔离任务并发上限，整数 1–3；超出 FIFO 排队 |
| `AUTO_SEED_SKILL_MANAGER` | `true` | 启动时仅在缺失时种下 Bot 元技能，只允许 `true` / `false`，绝不覆盖 |
| `SKILL_NUDGE_MIN_TOOLS` | `6` | Telegram 回合结束技能轻提醒阈值：整数 3–50，或 `0` 关闭；不属于 ACP 大脑配置 |
| `CONTEXT_WARN_PERCENT` | `75` | 上下文提醒阈值：整数 50–95，或 `0` 关闭 |
| `DEFAULT_CWD` | `~/.wanda/workspace` | Bot 私有大脑与默认工作目录（启动时以 `0700` 自动创建） |
| `KNOWLEDGE_ROOT` | 空 | 可选个人知识库目录（在 Bot 层外挂，不改变 `DEFAULT_CWD` 默认工作目录）。须已存在、位于 `ALLOWED_CWD_ROOTS` 内，不包含 `STATE_FILE`，不命中敏感或受保护状态路径。绝不自动创建；doctor 对缺失或无效目录报 FAIL。规范化后等同 `DEFAULT_CWD` 时取消独立绑定。 |
| `KNOWLEDGE_INBOX` | 空 | 可选收件箱相对路径（相对于 `KNOWLEDGE_ROOT`，如 `Notes/Inbox`），供 `knowledge_capture` 与 Telegram `/note` 使用。非空时必须配置 `KNOWLEDGE_ROOT`，禁止绝对路径、`..`、排除目录（含 `Archive`）与符号链接父链；留空时按顺序探测 `Notes/Inbox` → `Inbox`，均不存在则在首次捕获时自动创建 `Inbox/`。 |
| `KNOWLEDGE_SKILLS` | 空 | 仅过滤知识库技能：留空保持原行为与首轮提示词字节；单独 `NONE` 隐藏全部知识库技能，或最多 50 项逗号分隔的 `SKILL_NAME_PATTERN` 名称（去重保序）。非空时必须配置 `KNOWLEDGE_ROOT`；空项、非法名称、混写 `NONE` 均拒绝。缺失技能仅由 doctor 告警，不阻断启动。Bot 私有技能始终保留。 |
| `ALLOWED_CWD_ROOTS` | 空 | 允许切换的工作目录根路径（逗号分隔）；留空默认限制在当前用户家目录内 |
| `STATE_FILE` | `~/.wanda/state/state.json` | 桥接状态文件（会话 ID、偏好配置、语言记忆），与工作目录强制隔离 |
| `AGENT_BACKEND` | `agy` | 按 profile 选择 `agy`（>=1.5.15）、`pi`（>=1.8.0）、`claude`（>=2.1.346）或 `codex`（>=0.177.3），不跨后端迁移会话 |
| `CLAUDE_BINARY` | `claude` | Claude Code 可执行文件，服务建议使用持久绝对路径 |
| `CLAUDE_MODEL` / `CLAUDE_EFFORT` | 空 | 模型与推理档位，默认跟随 CLI |
| `CLAUDE_APPROVAL_MODE` | `default` | 初始模式：`default/accept-edits/auto/plan` |
| `CODEX_BINARY` | `codex` | Codex 可执行文件，服务建议使用持久绝对路径 |
| `CODEX_MODEL` | 空 | 可选模型 ID，留空使用 CLI 默认值 |
| `CODEX_EFFORT` | 空 | `none/minimal/low/medium/high/xhigh/max/ultra/persistent`，以模型支持为准 |
| `CODEX_SERVICE_TIER` | 空 | 可选 Codex 服务档位：`default`/`fast`/`priority`/`flex`（留空继承 CLI 默认值，只读 Review 保持标准档） |
| `CODEX_APPROVAL_MODE` | `default` | 初始模式：`default/accept-edits/auto/plan`；`auto` 关闭审批 |
| `PI_BINARY` | `pi` | Pi 可执行文件，后台服务建议使用持久绝对路径 |
| `PI_MODEL` | 空 | 可选 `provider/modelId` 覆盖；空值使用 Pi 默认值 |
| `PI_THINKING` | 空 | `off`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`，或留空使用 Pi 默认值；依模型支持 |
| `PERMISSION_POLICY` | `relaxed` | 三后端共享。`relaxed` 自动放行普通操作，保留敏感红线；`strict` 仅自动放行安全读取，`accept-edits` 另允许普通编辑。策略不是 OS 沙箱 |
| `PI_APPROVAL_MODE` | `default` | Wanda 扩展初始模式：`default`、`accept-edits`、`auto`、`plan`；交互/隔离差异见上文，不是 OS 沙箱 |
| `AGY_BINARY` | `agy` | 官方 `agy` 可执行文件路径（在 `launchd` / `systemd` 下建议填绝对路径） |
| `AGY_PROCESS_PER_SESSION` | `true` | 启动 `agy acp` 时附带 `--process-per-session` |
| `GEMINI_FALLBACK_API_KEY` | 空（禁用） | 仅 agy 后端 Telegram 前台显式切换使用的 API Key，不传给订阅、usage 或审阅进程 |
| `GEMINI_FALLBACK_MODEL` | `gemini-4-neon` | 无已保存 API 模型偏好时使用 |
| `GEMINI_FALLBACK_EFFORT` | `medium` | 无已保存 API 思考档位偏好时使用 |
| `CANCEL_TIMEOUT_MS` | `5000` | 发送 `/cancel` 后的兜底超时时间（毫秒），超时后强制重置后端进程 |
| `STARTUP_TIMEOUT_MS` | `90000` | `initialize` 及控制类 RPC 超时时间（毫秒） |
| `QUIET_NOTICE_MS` | `0` | 无前台工具或审批时的静默提醒阈值（毫秒）；`0` 关闭，触发时只提醒不中断任务 |
| `STALL_RECOVERY_ENABLED` | `false` | 可选安全门控静默恢复开关（`true` / `false`） |
| `STALL_TIMEOUT_SECONDS` | `300` | 静默超时秒数，整数 10–3600 |
| `STALL_MAX_RETRIES` | `3` | 自动续接上限，整数 0–10；`0` 表示仅自动取消、不续接 |
| `REVIEW_AUTO_ENABLED` | `false` | 可选定期只读记忆复盘开关（`true` / `false`）；仅生成待审提案并推送审批卡片，不自动修改 `MEMORY.md` |
| `REVIEW_AUTO_INTERVAL_MINUTES` | `360` | 自动复盘检查间隔（分钟，整数 15–10080） |
| `REVIEW_AUTO_MAX_RUNS_PER_DAY` | `4` | 自动复盘每日最多调用模型次数（UTC 日，整数 1–24；无新历史不计配额） |

上游过载（503）与限流（429）会显示安全的双语提示，建议稍后重试或用 `/model` 切换模型，并保留部分输出；不展示或记录远端错误原文，绝不自动重放失败的用户原 prompt。

静默自动恢复默认关闭，避免误打断 High / Extra High 档位的合法长思考。启用后，仅对已加载、无 steer、恰好一个未结清 prompt 且无活跃工具、挂起审批或提问的 turn 自动取消；思考和工具活动仍重置静默计时。收到后端确认取消后，按 2s / 4s / 8s 指数退避（上限 60s），发送专用去重续接指令，而非用户原 prompt，要求先核对磁盘状态与不确定副作用。只要取消干净且安全门控持续满足，就会按退避重试直至达到配置的次数上限。会话变更、新输入和取消会使恢复链失效并暂停当前 turn 的恢复；只读查询与审批/提问回复不会暂停恢复，完成人工回复后静默计时重新开始。断连、退出和取消超时同样中止恢复链，取消超时仍复用原有后端重置机制。

去重指令不能保证操作恰好执行一次：桥接器只能观测 ACP 活动，无法直接判断上游 SSE 连接或外部副作用。手动重试前也应核对当前状态。

## Multi-profile 多角色部署

每个 profile 对应独立 Node 进程、dotenv、工作区、状态目录（含 Gemini API profile）、用户服务与大脑 MCP 配置，共享 `<WANDA_HOME>/app`。隔离的是运行态凭据、会话、审批与 Cron，不是 OS 文件系统权限：所有进程仍以同一系统用户运行。

### 选择与目录

- 全局 `-p <name>` / `--profile <name>` / `--profile=<name>`（或别名 `-b <name>` / `--bot <name>` / `--bot=<name>`）放在子命令前，优先于 `WANDA_PROFILE` 与 `WANDA_BOT`（空白环境变量视为未设置）；拒绝空值与重复选择。
- 普通终端未指定目标时保留单 Bot 行为，源码模式优先读取仓库 `.env`。显式 `-p default` 指向 `<WANDA_HOME>/.env`。
- 在 Bot 会话内，`wanda skills propose` 等大脑命令默认使用启动会话的 Bot，切换工作目录不改变目标。公开选择器优先：`-p`/`-b` 高于 `WANDA_PROFILE`，后者高于 `WANDA_BOT`；未选 Bot 时，`--env-file` 高于 `WANDA_ENV_FILE`。服务和 Paseo 的 `--all` 忽略会话默认值。可用 `wanda version` 查看绑定；自定义配置文件不会自动选中 default 服务。
- Wanda 先从会话后端的子进程环境中清除 Bot 配置、凭据和选择器，再写入内部变量 `WANDA_RUNTIME_ROUTE`，只传递路由路径、目标指纹等信息，不传递 dotenv 全文。嵌套命令安全重读文件，按原启动目录解释相对路径。来源不明确、文件缺失或不安全、大脑目标发生变化时，命令会拒绝隐式路由，不会回落到 `default`。请核查配置并重启 Bot，或显式指定目标。已有服务无需重装。
- 命名 Bot 位于 `<WANDA_HOME>/bots/<name>/{.env,workspace/,state/}`；`WANDA_HOME` 默认 `~/.wanda`。跨 Bot 共享基座位于 `<WANDA_HOME>/shared/{USER.md,skills/}`。若检测到旧版 `<WANDA_HOME>/profiles/` 目录，Wanda 会输出包含目录名的非破坏性 `[WARN]` 迁移指引，且绝不自动搬迁数据或误卸旧服务。
- 名称匹配 `^[a-z0-9][a-z0-9_-]{0,31}$`。保留名 `default`、`all`、`app`、`bin`、`state`、`workspace`、`profiles`、`bots`、`shared` 不可作为命名 Bot 创建或删除。
- 选择不存在的命名 Bot 会失败，并提示 `wanda bot create <name>`（若存在旧版 `profiles/<name>` 则给出定向迁移步骤）。选择 Bot 与 `--` 前显式的 `--env-file` / `--env-file=` 选项（含 `acp-proxy`）、服务 `--all`（含 `gateway` / `service` 别名）及服务 `--label` 覆盖互斥。大脑子命令保留自身 `--all` 语义：`wanda -p writing skills proposals --all`、`wanda -p writing review list --all` 均合法。history 的 `--` 后为字面检索词，如 `wanda -p writing history search -- --env-file`；代理也将 `--` 及之后的参数原样交给 `agy`，不再作为 Wanda 选项解析。
- 路由覆盖服务、`run`、`init`、`paseo`、`brain-context`、`history`、`memory`、`review`、`skills`、`acp-proxy`；`version` 展示所选名称与 dotenv 路径。代理接收 `WANDA_ENV_FILE`，全局选择参数不透传给 `agy`；直接以 `WANDA_BOT` 启动 `acp-proxy` 时同样走 `readProfileEnv` 安全读取。
- `wanda mcp` 拒绝显式 `-p`/`-b`、忽略 `WANDA_PROFILE`/`WANDA_BOT`，绝不读取 dotenv，只接收显式大脑环境。Bot 生命周期命令管理整个安装，不受环境变量影响。

| Profile | launchd label / 日志文件名 | systemd unit | Description |
| --- | --- | --- | --- |
| default | `com.wanda.service` / `com.wanda.service.log` | `wanda.service` | Wanda |
| writing | `com.wanda.service.writing` / `com.wanda.service.writing.log` | `wanda-writing.service` | Wanda (writing) |

macOS 日志在 `~/Library/Logs/`，plist 在 `~/Library/LaunchAgents/`；Linux unit 在 `~/.config/systemd/user/`，日志使用用户 journal。服务仅通过 `node --env-file=<profileDir>/.env <appRoot>/dist/index.js` 引用配置，不嵌入凭据明文。

### 生命周期

```sh
wanda bot create writing [--non-interactive|-y]     # 别名：wanda profile create
wanda bot list [--json]                             # 别名：wanda profile list
wanda bot remove writing [--yes|-y] [--force]       # 别名：wanda profile remove
```

创建前先预检既有目标、旧版 `profiles/<name>`、服务 `--env-file` 归属、`shared/` 路径及符号链接祖先；新目录权限 `0700`，dotenv、`BOT.md` 角色骨架与纯注释 `shared/USER.md` 模板权限 `0600`，通过 `O_NOFOLLOW` 独占写入（已存在的 `shared/USER.md` 绝不覆盖）。交互凭据输入不回显，可留空稍后编辑；非交互只生成待填写模板。`DEFAULT_CWD`、`STATE_FILE` 自动指向专属 workspace/state。默认安装根写 `~/.wanda/bots/<name>/...`，自定义安装根写绝对路径。自定义根在 OS home 之外时，可能还需显式配置 `ALLOWED_CWD_ROOTS`。

发现顺序为 default（存在根级 dotenv、workspace 或默认服务配置时）优先，其余合法命名目录按字母排序。符号链接、非目录及非法名称项告警忽略，不跟随读取。文本与 JSON 展示名称、配置路径、dotenv 状态、安装标记、`running` / `stopped` / `not installed` 以及从各 Bot 实际工作区 `BOT.md` 提取的一句话 `summary`。JSON 为含 `profiles`、`warnings` 数组的对象，不包含凭据或白名单用户 ID。

删除拒绝 default 与符号链接路径。未传 `--yes` / `-y` 时，TTY 必须输入完整名称确认，非交互直接拒绝。已安装服务必须先卸载，或显式 `--force` 在核验服务 `--env-file` 确属当前 Bot 后卸载再删除（绑定指向旧版 `profiles/` 或其他 `.env` 时拒绝误卸）。只物理删除该 Bot 目录，不删除 `shared/`、外部 `KNOWLEDGE_ROOT`、自定义外置状态／工作区及保留的服务日志；删除前需自行停止手动启动的前台／代理进程。

### 批量检查与滚动更新

`status|start|stop|restart|doctor --all` 同样支持 `gateway` / `service` 别名。顺序处理、分节输出并汇总，单点失败不阻断后续项，任一失败退出码为 1。start/stop/restart 对未安装服务输出 `[SKIP] User service not installed`。空安装友好提示，只有 doctor 返回失败。install/uninstall/logs 拒绝 `--all`，需逐个操作。

`doctor --all` 追加 `=== cross-profile checks ===`：重复非空 Bot Token（SHA-256 比较，输出仅涉及 profile 名）、规范化后状态目录重叠、默认工作区重叠、某个 profile 的 `STATE_FILE` 位于另一 profile 的 `DEFAULT_CWD` 内、服务 label 重复均失败。收集敏感配置统一脱敏，不输出 Token 原文、片段或摘要；共享 `KNOWLEDGE_ROOT` 合法放行。

`wanda update` 作用于共享运行时及所有原运行中的 profile，拒绝显式 `-p` / `--profile`（含 `--profile=<name>`），但忽略环境中的 `WANDA_PROFILE`，也不因此加载该 profile 的 dotenv。它在调用 `install.sh --update` 前快照已安装且 status 成功的 profile。安装器只替换共享运行时，保留根级 dotenv/state/workspace、`bots/`、`shared/` 以及旧版 `profiles/` 目录。未传 `--no-restart` 时，仅按顺序重启原运行中的 profile；原停止或未安装者不动。部分重启失败仍处理余项，最终汇报失败名称并非零退出。旧自定义服务 label 不会自动发现。重启会中断该 profile 的在途任务，不是无停机交接。

### Step 2：知识库技能子集与运维韧性

`KNOWLEDGE_SKILLS=create-article,create-x,query` 只挂载指定知识库技能；`NONE` 隐藏全部知识库技能但不关闭 `knowledge_search`。过滤统一覆盖 `/skills` 列表、读取、use／直达斜杠命令、Telegram 补全、跨目录索引与 Telegram／CLI 审计；仅配置时在 `/status` 加紧凑摘要。最多 50 个输入项，去重保序，名称须匹配 `^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$`。同名 Bot 优先；两根目录规范化为同一路径时仍全部视为 Bot 私有技能。这是 Wanda 发现范围，不限制后端原生发现或文件读取；MCP `tools/list` 不变（3500 bytes 预算）。角色关注目录用 `BOT.md` 与 `knowledge_search scope` 软约定，不新增 `DOMAIN_PATHS`。

`wanda doctor --quiet-if-clean`、`wanda -p writing doctor --quiet-if-clean`、`wanda doctor --all --quiet-if-clean`（含 `gateway` / `service` 别名）仅在退出码 0 且完整报告无任何 `[WARN]`、`[FAIL]` 时输出单行 `[[NO_NOTIFY]]`。否则输出完整脱敏报告：仅警告仍为 0，失败为 1。全 profile 模式包含异常目录项及跨 profile 检查。其他命令拒绝此参数，既有 `skills audit --quiet-if-clean` 除外；可直接用于 Cron `preflight`，不消耗模型调用。

各 profile 的 `dirname(STATE_FILE)/restart-guard.json` 为受保护私有状态（0600、原子写入、`O_NOFOLLOW`，禁止文件回传）。滚动 5 分钟内 3 次启动／运行致命异常会熔断：前两次退出 1，第三次及后续已熔断启动退出 0，不连接 ACP／Telegram。`started` 后稳定满 5 分钟清零；SIGINT／SIGTERM 正常停机不计入。`doctor`、`status` 对已熔断态输出 `[FAIL]`。先查 `logs`，再显式执行 `start`、`restart`、`install` 或前台 `run` 重置恢复。损坏／不可读文件降级放行、记录 `restart_guard_state_invalid`，包括人工恢复命令也绝不覆写，需人工排查修复。状态只存时间戳与自身 PID／指纹，不存凭据或原始错误。

新 launchd 服务使用 `KeepAlive.SuccessfulExit=false`；systemd 保持 `Restart=on-failure` 并增加 `StartLimitIntervalSec=300`、`StartLimitBurst=3`。Linux 人工恢复同时重置服务管理器限速。已有安装需执行 `wanda [-p <name>] install` 更新服务定义（会中断当前任务）；仅更新源码不会改动服务配置。

子进程清理在 TERM／KILL 前核对 `(pid, start_time)`，不匹配时立即停手并记录 `pid_reuse_avoided`；leader 存活但指纹无法确认时保守停止。leader 已退出但组内 worker 残留时仍回收。Linux 读 `/proc/<pid>/stat`，macOS 用短超时 `/bin/ps`；初次采集失败降级沿用原清理方式。memory／review／skills／skill-usage 协作锁在可用时记录缓存启动指纹，仍不自动删除他人锁。

### 跨 Bot 共享基座与动态花名册

- 共享主人基座 `<WANDA_HOME>/shared/USER.md`：只读加载（硬上限 8 KiB，读取上限 64 KiB，未编辑的纯注释模板自动视为缺省、零 token 注入），在首轮注入于 `BOT.md` 之前（`/btw` 等 `contextOnly` 旁路同样加载，但不注入花名册）。作用域规则：系统安全边界最高；`shared/USER.md` 提供跨分身全局默认背景与通用规则，`BOT.md` 定义该分身专属职责并可局部覆写角色语气与规则；`MEMORY.md` 仅为参考事实，绝不覆盖前者。可用 `SHARED_CONTEXT_ENABLED=false` 关闭。注意：`WANDA_HOME` 不应放在 `.config/wanda`、`.ssh` 等敏感路径下，否则共享基座会被安全策略关闭（`doctor` 会告警）。
- 跨 Bot 共享技能库 `<WANDA_HOME>/shared/skills/`：严格按 `bot > shared > knowledge` 优先级合并，高优先级同名（含不完整占位目录）绝不穿透回退；覆盖 `/skills`、读取、跨目录索引、只读 `audit`（校验共享树完整性并跳过按单 Bot 统计的 `never_used`/`stale` 误报）、`doctor` 依赖与安全检查，以及 Pi 后端逐项筛选挂载。只需将目标 `<WANDA_HOME>/shared` 纳入 `ALLOWED_CWD_ROOTS`，无需开放整个 `~/.wanda`。
- 动态花名册：当发现 2 个及以上已配置 Bot 时，首轮自动聚合各 Bot 实际工作区 `BOT.md` 顶部 `summary:`（或首段摘要），生成最多 20 项 / 2 KiB 的只读名录并标出 `(current)`。截断时始终保留当前 Bot。单 Bot 下零字节静默；删除 Bot 后自动消失无墓碑残留。可用 `ROSTER_ENABLED=false` 独立关闭。

跨 Bot 通信（Relay / Mailbox）仍为独立后续任务，详见 [TODO.zh-CN.md](../TODO.zh-CN.md)。

## 后台常驻部署

### `wanda` 运维 CLI（无需 `pnpm`）

先通过 `wanda init` 配置 `~/.wanda/.env`（`chmod 600`），在本机安装并认证所选后端，将 `.env` 中的 `AGY_BINARY`、`PI_BINARY`、`CLAUDE_BINARY` 或 `CODEX_BINARY` 设为持久绝对路径，再直接运行以下全局命令（同时也支持 `wanda gateway <命令>` 与 `wanda service <命令>` 别名）。需要 Node.js >= 24，无需额外依赖或 root 权限。

```sh
wanda doctor
wanda install --dry-run
wanda install
wanda status
wanda start
wanda stop
wanda restart
wanda logs -n 50
wanda update
wanda uninstall --dry-run
wanda uninstall
```

`install` 写入并启动用户服务（macOS 会替换并重新加载指定 label）；`start` / `stop` 启停已安装的服务；`update` 原地更新 `~/.wanda/app` 并自动保留 `.env`、`state/`、`workspace/`、`bots/`、`shared/` 及旧版 `profiles/`（未传 `--no-restart` 时，仅滚动重启更新前正在运行的 profile）；`uninstall` 停止并移除服务，同样保留配置、状态、工作区和日志。重启会中断正在进行的任务。同一个 Bot Token 不应同时运行两个服务。

升级标准流程：`wanda update` -> `wanda doctor`（多 Bot 用 `wanda doctor --all`）-> `wanda status`（或 `wanda status --all`）。`wanda update` 支持 `--version <tag>`（指定发布标签）、`--local <dir>`（从本地源码目录构建安装）、`--from-source`（跳过预构建包直接从 GitHub 源码构建）和 `--no-restart`（仅更新运行时不重启）。若新版本变更了 launchd/systemd 服务定义、本机 Node.js 路径已变更，或此前未安装后台服务，再补跑 `wanda install`（多 Bot 按需加 `-p <name>`）；使用 Paseo 桌面端且插件有更新时，执行 `wanda paseo sync --all --install-plugin --reload`。

- macOS 默认 label 为 `com.wanda.service`，配置位于 `~/Library/LaunchAgents/<label>.plist`，日志位于 `~/Library/Logs/<label>.log`。请在已登录桌面用户的 GUI 会话中操作。
- Linux 默认 unit 为 `wanda.service`，配置位于 `~/.config/systemd/user/<unit>`。使用 `systemctl --user` 和 `journalctl --user`，不操作系统级服务；需要运行中的用户管理器和会话总线。退出登录后继续运行可能需要管理员为该用户启用 lingering；CLI 不自动修改此策略。
- 未选择 profile 时，`--label <name>` 为各命令指定服务名（首字符为字母或数字，其余限字母、数字、点、下划线、连字符，总长不超过 128）。Linux 可省略 `.service` 后缀。接管手工安装或旧版 `agy-telegram-bot` 服务时，请始终使用原 label，或先卸载旧服务再安装新服务。
- `--node /absolute/path/to/node` 指定可执行文件。自动解析符号链接，必要时尝试已知 fnm default 别名。Node < 24 或仍处于瞬态目录（`fnm_multishells`、`.cache`、`/tmp`、`/var/folders`）时拒绝安装。升级或删除 Node 版本后，先检查干跑结果，再重新安装以更新固定路径。
- `--env-file <path>` 在独立安装模式下默认为 `~/.wanda/.env`（源码目录运行时优先使用仓库内的 `.env`）；`--log-file <path>` 覆盖 macOS 日志路径（安装和读取日志时须保持一致）。文件路径支持绝对路径、相对终端当前目录的路径及 `~/...`。`-n` / `--lines <n>` 默认 50，允许 1–1000。
- 所有服务管理命令均支持 `--dry-run`：不写磁盘，不调用服务管理器或 journal。安装干跑仍校验构建与配置；doctor/install 可能执行指定 Node 的只读 `--version` 探测。doctor 干跑跳过所选后端探测，仅展示待执行的服务查询。

```sh
wanda install --label com.example.wanda --node /path/to/persistent/node --dry-run
wanda status --label com.example.wanda
```

`doctor` 是只读自检，构建前也能运行：检查指定 Node、当前 profile 所选 `agy >= 1.5.15`、`claude >= 2.1.346`、`codex >= 0.177.3` 或 `pi >= 1.8.0`、构建产物、dotenv 配置及权限、工作目录与状态文件隔离、已有状态文件权限，以及服务配置和运行状态。不创建工作目录，不连接 Telegram，也不验证账号登录。存在 `[FAIL]` 时退出码为 1，仅有 `[OK]`/`[WARN]` 时为 0。服务未安装或未加载、文件权限过宽均作为警告，因此安装前也可自检。

密钥仅保留在 `.env`，通过 `--env-file=...` 引用，绝不嵌入服务配置。外部命令的输出和错误不原样展示：状态只显示摘要；日志只保留已知结构化事件的时间、事件名、PID、计数及尝试次数，其他文本和字段均被抑制。探测与服务管理命令使用最小环境，不继承密钥或 `NODE_OPTIONS`。

在源码仓库开发时，仍可继续使用 `pnpm service:doctor` / `pnpm service:install` / `pnpm service:start` / `pnpm service:stop` / `pnpm service:restart` / `pnpm service:status` / `pnpm service:logs` / `pnpm service:uninstall`。

### 从 `agy-telegram-bot` 迁移到 Wanda

如果你此前使用旧版 `agy-telegram-bot` 的默认路径与服务名，按以下步骤平滑迁移：

1. 停掉并卸载旧服务（避免同一 Bot Token 双跑）：
   - macOS：`launchctl bootout gui/$(id -u)/com.agy-telegram-bot.service`（或使用你自定义的旧 label），删除旧 plist。
   - Linux：`systemctl --user disable --now agy-telegram-bot.service`。
2. 安装 Wanda：`curl -fsSL https://raw.githubusercontent.com/robbin/wanda/main/install.sh | bash`（或 `bash install.sh --local .`）。
3. 迁移数据与配置：
   - 将旧 `.env` 复制到 `~/.wanda/.env`（`chmod 600 ~/.wanda/.env`），并将其中 `DEFAULT_CWD` 改为 `~/.wanda/workspace`、`STATE_FILE` 改为 `~/.wanda/state/state.json`（或继续指向原有路径）。
   - 如迁入新目录，将原 `~/.agy-telegram-bot/` 下的 `BOT.md`、`MEMORY.md`、`schedules.json`、`history/`、`.agents/` 移入 `~/.wanda/workspace/`，将原 `~/.config/agy-telegram-bot/state.json`（及 `cron-state.json`）移入 `~/.wanda/state/`。
4. 运行 `wanda doctor && wanda install` 验证并启动新服务。

### macOS（`launchd`）手工模板

仓库提供了通用模板 [`scripts/com.example.wanda.plist.example`](../scripts/com.example.wanda.plist.example)：

1. 复制模板到 `~/Library/LaunchAgents/com.example.wanda.plist`。
2. 将 `/path/to/node` 替换为稳定的 Node.js >= 24 绝对路径（避免使用临时 shell 会话路径），将 `YOUR_USER` 替换为实际用户名，并在 `~/.wanda/.env` 中把 `AGY_BINARY` 设为 `agy` 的绝对路径。
3. 校验并加载：

```sh
plutil -lint ~/Library/LaunchAgents/com.example.wanda.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.example.wanda.plist
```

macOS 提示：建议在本地桌面会话或 `launchd` 下常驻运行，避免在 SSH 终端长期运行导致 macOS 钥匙串锁定时鉴权失效。

### Linux（`systemd`）

手工部署可将 [`scripts/wanda.service.example`](../scripts/wanda.service.example) 复制到 `~/.config/systemd/user/wanda.service`。将 `/path/to/node` 与 `/home/YOUR_USER/...` 替换为持久的绝对路径；包含特殊字符的路径需正确加引号和转义（CLI 会自动处理）。在 `~/.wanda/.env` 中配置 `AGY_BINARY` 绝对路径，然后运行：

```sh
systemctl --user daemon-reload
systemctl --user enable --now wanda.service
```

模板在失败后等待 10 秒重启，停止超时为 15 秒，标准输出和错误写入用户 journal，不嵌入任何密钥。

## 安全边界与已知限制

- 仅限私聊白名单：群组消息与非白名单用户会被静默忽略。
- 非操作系统沙箱：底层 agy/Pi 以本机当前用户权限运行；状态文件隔离用于防止误改桥接状态，不等于系统级隔离，点击 Allow 审批命令前请审慎核对。
- 不在 Telegram 托管登录：认证问题需在宿主机终端通过 `agy` / `agy acp --login` 或 Pi 自身登录流程完成，登录链接、Token 和原始 `stderr` 绝不转发给 Telegram 或写入日志。
- 暂不包含：群组及群组论坛话题、音视频转写、URL/数值/复杂多字段表单、自动重放用户原 prompt。
