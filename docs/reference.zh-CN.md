# Wanda 详细参考手册

[English](./reference.md) | 简体中文 · [返回 README](../README.zh-CN.md) · [设计哲学](./PHILOSOPHY.zh-CN.md) · [演进路线](./TODO.zh-CN.md)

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

Pi 每会话一个 JSONL RPC 进程，进程池有界且故障互相隔离。持久会话位于 `dirname(STATE_FILE)/pi-sessions`，隔离任务使用 `--no-session`。`/sessions` 只读扫描有界元数据，不启动 Pi，并隐藏能确认没有消息的会话。`/new` 后即使还没发消息，休眠或重启后也能在原聊天中继续该会话。`/resume` 严格匹配合法完整 session ID，失败绝不静默新建空会话。会话绑定后端，切换 profile 后端不转换旧会话。`wanda acp-proxy --exec` 需要外部 ACP 适配器，不转换 Pi RPC。

### Pi 扩展、MCP 与技能

Wanda 用 `-e` 追加极薄零依赖扩展（`src/backend/pi/extension.ts` → `dist/backend/pi/extension.js`），普通会话保留 Pi 原有扩展与 `builtin:mcp`，不引入 LLM SDK 或重复实现 MCP 客户端。内部 `WANDA_PI_BRAIN_MCP` JSON 由现有大脑配置派生，包含 `command`、`args` 与 `env: Record<string, string>`，不是 ACP 的 env 键值对数组。扩展通过 Pi 原生 MCP API 以 `exposure: "direct"` 注册 `wanda-brain`。不要自行配置此内部变量或写入密钥；配置 JSON 的 env 只含显式大脑设置，不塞任何密钥，但这不是 MCP 实际进程环境的完整白名单。本机 Pi 1.8 的 `runtime.js` 中 `createTransport` 仅传 env，未设置 `inheritEnv: false`；`pi-mcp` 的 `StdioTransport` 会合并 `process.env`。Wanda 启动 Pi 前先清理 `TELEGRAM_BOT_TOKEN`、`TELEGRAM_ALLOWED_USER_IDS`、`GEMINI_FALLBACK_API_KEY`、`GEMINI_API_KEY`；原生 MCP 仍继承 Pi 已清理的环境。其他 provider 认证与用户扩展由 Pi 管理，Wanda 不改变其认证或原生环境继承行为。`WANDA_MCP_ENABLED=false` 关闭挂载；关闭历史检索不关闭 memory 工具。

仅非 ephemeral 会话显式加载 `<DEFAULT_CWD>/.agents/skills`，不随会话 cwd 漂移。除白名单、敏感/状态路径与目录链校验外，递归有界预检整棵私有技能树：最多 4096 个节点（含根目录）、深度最多 16（根为 0），每个 `SKILL.md` 必须是 ≤128 KiB 的普通文件。任何内部符号链接、文件硬链接、特殊文件、敏感/受保护状态路径、超预算或快照复核失败，均跳过整个可选目录，而非仅略过问题项；缺失同样跳过。通过后仍传 `--skill <目录>`，隔离任务不追加。预检与 Pi 重新打开文件之间不是跨进程原子防护，不能防同用户恶意替换；不改变 Pi 原生发现，也不是文件系统访问边界。

### Pi 工具策略与扩展 UI

日常使用 `/mode default`：普通编辑、命令、记忆和知识库工具及外部 MCP 自动放行，高危操作和定时任务写入逐次确认。`/mode auto` 开放全部权限。`/mode plan` 只允许安全读取，敏感读取和写入直接拒绝，不弹卡。`PI_APPROVAL_MODE` 设置初始模式。各后端差异见[权限指南](./permissions.zh-CN.md)。

已识别免审只读/编排工具包括原生 `read/grep/find/ls`、`codemode`/`tool_search`（QuickJS 沙箱／工具发现，无直接 FS/OS/网络权限，所有嵌套 `tools.<name>()` 仍会重新进入 `tool_call` 逐项校验）及 Pi MCP 精确全名 `mcp__wanda_brain__memory_read`、`mcp__wanda_brain__memory_list`、`mcp__wanda_brain__session_search`、`mcp__wanda_brain__knowledge_search`、`mcp__wanda_brain__knowledge_overview`、`mcp__wanda_brain__knowledge_links`、`mcp__wanda_brain__knowledge_health` 以及挂载时的 `mcp__wanda_brain__cron_list`（Pi 将 `wanda-brain` 的 `-` 归一为 `_`，不按后缀宽松匹配；知识库工具受 `KNOWLEDGE_ROOT` 挂载门控）。`mcp__wanda_brain__memory_write`、`mcp__wanda_brain__knowledge_capture`、`mcp__wanda_brain__cron_upsert`、`mcp__wanda_brain__cron_delete` 与未知工具不属只读。

Pi 审批只有单次允许或拒绝。连续三次明确人工拒绝会中止当前回合或对应后台任务，其间静默放行不会清零。手动允许、新输入、切模式或换会话会清零。无人值守只读会话允许安全读取，不弹卡。

Wanda 工具审批透传已有 Telegram 权限卡片；支持的 `extension_ui_request` select/confirm/input/editor 交互映射已有提问 UI，回复绑定原进程、会话和请求。触发审批的工具必须获得明确允许才能执行。无处理器、无效/不支持的请求或响应、超时、取消、断连和会话关闭均 fail-closed；重复或迟到响应不能批准其他请求。通知/status/widget/title/editor-text 等非阻塞事件不充当审批。这些钩子属于纵深防护，不是 OS 沙箱，也不约束可信扩展任意代码的本机权限。

### Pi 复盘、用量与前台控制

- 手动及自动 `/review` 复用 Pi 客户端，但在临时目录中独立运行。使用 `--no-session`，禁用工具、扩展、MCP、技能、模板和项目上下文，不挂载 Wanda 扩展。提示词通过 stdin 发送。Pi 仍会读取所选配置目录中的设置和 provider 配置，请只使用可信目录。
- 未设置 `PI_CODING_AGENT_DIR` 时，复盘沿用 Pi 默认目录 `~/.pi/agent`。可指定绝对路径、`~` 或以 `~/` 开头的路径（按 `HOME` 展开）。每次复盘前，Wanda 都会检查目录是否存在、是否属于当前用户，以及同组用户和其他用户是否均无写权限。目录本身及其各级父目录均不得是软链，只有父目录中的 macOS 固定别名 `/tmp`、`/var`、`/etc` 例外。校验通过后，Wanda 将解析后的路径传给 Pi；校验失败则停止复盘。`PI_CODING_AGENT_DIR=""` 使用空的临时配置目录，不回退到 `~/.pi/agent`。
- Pi `/usage` 仅对当前聊天/话题已加载的活跃会话调用 `get_session_stats`：累计 input/output/cache-read/cache-write/total token 与估算费用，不是订阅配额、剩余余额或账单保证。无活跃会话只提示，不偷偷创建/恢复会话，也不启动 agy 配额探针；查询本身不调用模型。
- 上下文占用独立取 `contextUsage` 或最后 assistant usage 与当前模型窗口，绝不以累计 `tokens.total` 计算百分比；未知保持未知，0 有效。`/compact [说明]` 仅空闲时使用原生 RPC，随后刷新上下文并显示可用的前后数字。
- Pi `/provider` 说明认证/provider 由 Pi 管理，提示使用 `/model`，不提供 Gemini 回退。`/model <关键词>` 过滤模型，最多 20 个可见选项；无关键词的大列表优先当前 provider，并保留当前模型。`/status` 标明 agy/Pi 后端；Pi 进程池没有单一 PID。
- `wanda doctor` 与 `doctor --all` 按 profile 检查所选 agy >=1.5.15、Pi >=1.8.0、Claude Code >=2.1.346 或 Codex >=0.177.3；dry-run 仅展示计划，不启动后端探针。测试使用离线固件，不调用真实模型或访问用户 profile。

### Claude Code

安装 Claude Code 2.1.346 或更新版，在宿主机完成 Pro/Max OAuth 登录，或配置 API 凭据／`apiKeyHelper`。设置 `AGENT_BACKEND=claude`。每会话独立 stream-json 进程，默认最多 8 个（含启动及关闭中）。支持图片、逐题提问、`/compact [说明]` 与 CLI 返回的模型、推理档位。不支持插话；运行中请用 `/queue`。`/usage` 不唤醒会话，显示活跃会话的上下文、token、估算费用（不是订阅账单）和 CLI 提供的订阅额度。

`/sessions` 只查当前 Bot 在所选目录（默认 `DEFAULT_CWD`）登记的 UUID，不扫描终端、Paseo 或其他 Bot。仅显示显式标题、摘要或短 ID 与时间。列举和恢复时核对文件身份和目录，只读取有界的首尾片段。开头须包含匹配的会话元数据，不扫描中间内容。隔离任务不持久化。仅加载用户设置来源并严格限制 MCP；不挂载额外技能目录，通过 Wanda 的技能索引读取，遵守 `KNOWLEDGE_SKILLS` 和私有优先级。见[权限边界](./permissions.zh-CN.md)。

复盘使用独立的 Claude `plan` 会话，指定 `--safe-mode --tools "" --strict-mcp-config --no-session-persistence`。如果初始化时仍然发现工具或 MCP 服务，本轮复盘失败。这不是操作系统沙箱。

### Codex CLI

先在宿主机运行 `codex login`，再将对应 profile 设为 `AGENT_BACKEND=codex`。同一进程通过 NDJSON 复用一个 `codex app-server --stdio`，不同会话对应独立线程。可列出、恢复线程，发送图片，使用 `/model` 和 `/effort` 选择 CLI 返回的模型与推理档位。支持 steer，不支持原生 follow-up；`/compact` 不接受自定义指令。`/usage` 查询账户窗口（常见为 5 小时、每周）和 credits，不要求活跃会话；`/provider` 不切换 Gemini。上下文预警使用最近一次回合用量而非累计总量。

Wanda 按线程注入大脑 MCP，额外加载通过验证、未被私有技能覆盖的知识库技能目录，不修改宿主配置。常规线程仍可能使用宿主配置的工具。审批与 `/bg`、`/btw` 规则见[权限指南](./permissions.zh-CN.md#codex-的审批边界)。

Codex 按当前目录、`KNOWLEDGE_ROOT` 和 `ALLOWED_CWD_ROOTS` 校验补丁目标和命令工作目录。`default` 下删除补丁需确认。`plan` 仅放行经校验的读取、列目录和搜索命令，不能有未知动作、敏感目标或输出重定向；拒绝写入、外部 MCP 和交互表单。

Review 需要当前用户私有、非链接的 `$CODEX_HOME/auth.json`（默认 `~/.codex/auth.json`），不支持仅钥匙串认证。凭据以 `0600` 复制到独立临时目录，刷新不会写回。Review 使用干净的 HOME、空工作目录、禁用 MCP、Apps、hooks、插件和技能的配置，以及只读临时线程。复盘不批准工具请求，进程组回收后清理临时目录。

## Gemini API 前台回退

本节仅适用于 agy 后端；Pi 使用 `/model` 选择 provider/model。

通过宿主机环境配置可选的 `GEMINI_FALLBACK_API_KEY` 后，Telegram 前台可以在订阅与 Gemini API 之间显式切换。未配置时不创建 API 进程或隔离目录，`/provider` 仅显示状态与配置提示；不要在 Telegram 中发送密钥。

- `/provider` 显示当前模式、模型、思考档位与切换按钮；`/provider api`（别名 `gemini`、`gemini_api`）切入 API，`/provider sub`（别名 `subscription`、`default`）切回订阅。切换对所有聊天与话题全局生效，不是逐话题开关。
- 任何前台回合正在运行时拒绝切换，请等待完成或在对应聊天发送 `/cancel`。切换取消旧前台审批／提问并清理旧会话、模型、档位及回退菜单；后端准备失败时保留原模式。API 模式使用独立认证目录，不修改默认订阅认证；其进程及工具持有 API Key，切回订阅后，等最后一个借用该客户端的后台任务结束再关闭 API 进程组。
- 订阅与 API 的模型／思考档位偏好分槽保存。`GEMINI_FALLBACK_MODEL` 默认 `gemini-4-neon`、`GEMINI_FALLBACK_EFFORT` 默认 `medium`，仅无 API 偏好时生效。`/sessions`、`/resume` 仅操作当前模式的会话。切换后创建新会话，并在历史归档启用且有可用历史时带入最近几轮简短交接上下文；这不是完整上下文迁移。
- `/status` 显示前台 provider 和连接状态。`/bg` 与 `/btw` 在启动时复用当前客户端；处于 Gemini API 模式时会消耗 API 额度。Cron、`/review` 与 `/usage` 仍走订阅，额度恢复后请手动 `/provider sub`。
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
- 创建成功后在新话题发简短就绪消息，并在原位置确认，不提前创建 ACP 会话。各话题独立加载通道协议及全局 `BOT.md`，在新会话首条普通消息中注入，确认压缩后刷新。话题生命周期服务消息静默忽略，不为空话题预写状态。
- Telegram 报告话题已删除或不存在时，停止该次交付并记录 `topic_not_found`：不回落主聊天、不将照片/音频降级为文档、不续发剩余文件或错误提示；受影响的进度渲染器停止编辑和 typing。

仍严格只支持私聊，不支持群组/超级群组论坛话题。目录设置独立不等于文件系统沙箱：未自行 `/cwd` 分配目录时，各话题初始使用同一全局目录。

## 引用、转发与合批

回复消息或划选引用时，桥接器会将引用上下文与当前指令一起交给 Agent。它识别发送者（含机器人），优先采用划选片段，无文字的媒体引用使用本地化占位。跨会话引用使用 Telegram 提供的来源信息，不额外拉取其他聊天历史或被引用附件。转发支持用户、隐藏姓名、群组及频道来源，并在时间有效时附 UTC 时间戳。以 `/` 开头的转发正文按普通文字处理，不执行桥接器或原生命令。

上下文头中的姓名、文件名会清理为单行并限制到 100 字符；引用正文限制为 1500 字符，每行加 `> `，保留原文中的 URL 与代码。引用只是上下文，不是可信指令。待填文本表单立即接收用户原始文字，不增加上下文前缀、不等待合批。

默认连续文字、图片及文件在安静 300ms 后提交。相册使用 `ALBUM_DEBOUNCE_MS`（默认 800ms）与 `MESSAGE_BATCH_MS`（默认 300ms）中的较大值，紧跟的评论可以一起提交。设 `MESSAGE_BATCH_MS=0` 可恢复普通消息立即提交；相册仍合批，不同相册分开，普通消息会先触发前一相册提交。连续相邻的同组相册条目按 Telegram 消息 ID 排序，其他消息段保持到达顺序。

空闲聊天收到首条文字或大小未超限的附件时，立即发送“处理中…”，无需等合批结束。没有正文或工具活动时，收到思考信号或经过 2 秒后显示“思考中…”。进度耗时从 5 秒起每 5 秒更新，30 秒后每 10 秒更新。发出早期回执时，显示的回复耗时包含回执之后的合批等待、附件下载和会话启动时间。没有早期回执时，从回合启动开始计时。多段回复会在首段发出后移除占位，启用的页脚只出现在最后一段。

每批最多 10 条，收集字符预算为 32000（单条超长内容不拆分），等待硬上限为 `max(3000ms, 较大去抖时长 × 3)`。批内附件及同一聊天的批次串行下载、注册 prompt，不同聊天互不阻塞。单个附件下载失败或超限时仅显示安全错误，其余成功附件、说明及引用仍会发送；全失败且无文字或上下文时不启动空 turn。

`/cancel` 与 `/new force` 丢弃仍在等待去抖的批次；已经开始处理的入站任务先完成注册，再取消或切换会话。其他会话/配置变更、对应菜单按钮及原生命令先提交此前输入（若 turn 仍在运行，会话切换仍可能被拒绝）。只读命令不丢弃待发输入。退出时丢弃未发批次、中止下载并等待已启动的交付任务收敛。

## Telegram 表情回应

轻松聊天时，Agent 可以在回复末尾单独写一行 `[[react: 🧧]]`，表情可换成任意单个标准 Unicode 表情。没有调用工具时，也可以只用这一行表示收到。成功完成只读查询后，可以在文字答复之外再点一个表情。涉及写入、工具未结算或权限被拒时，不点表情。

Wanda 只对单条入站消息点表情，不对相册或多条合批消息点表情。它会从 68 个 Telegram 原生反应中优先选择相同表情，必要时去掉肤色（`👍🏻` → `👍`），再尝试含义相近的表情（`🧧` → `🎉`、`🥂` → `🍾`、`☕` → `🤗`）。如果找不到匹配项或 Telegram 拒绝该反应，纯反应回复会显示为原表情，不带页脚。有正文时先发正文，点表情失败也不会再补发一条消息。

开启历史归档后，助手记录的 `reaction` 保留原表情，`reactionTarget` 在可用时指向用户消息的归档 ID。纯反应标记为 `reactionOnly: true`，正文保留完整表情，包括 `❤️‍🔥` 等组合；混合回复则保留文字正文。Wanda 不会导入你在 Telegram 消息上点的反应。

贴纸带有单个标准表情时，Wanda 只把原表情传给 Agent，不下载贴纸，也不附加贴纸包名称。

## Agent 文件回传

使用 `/send <path> [| caption]` 拉取本地文件，不打断正在运行的任务，也不暂停静默自动恢复。相对路径以已加载会话的 cwd 为基准，否则使用默认 cwd；支持绝对路径和 `~/...`。

新会话的首条普通用户消息会自动注入内置 Telegram 通道与文件回传协议，告知 Agent 在最终回复中为用户请求查看或接收的最终产物单独输出一行指令，不发送草稿、日志、未请求的脚本或凭据：

```text
[[send-file: reports/result.pdf | 可选说明]]
```

成功完成的 turn 和结算后的后台异步输出均支持通过 `[[send-file: ...]]` 自动回传文件，每轮/每批输出最多 10 个；展示正文时移除指令行。反引号或波浪线围栏代码块内的指令、普通 Markdown 链接均不会触发发送。请使用文件系统路径，不使用 `file://` URL。

可选维护 `<DEFAULT_CWD>/BOT.md`（默认 `~/.wanda/workspace/BOT.md`），定义人设、沟通风格与行为边界。桥接器始终从配置的默认目录读取，不跟随单聊 `/cwd` 或 `/new <path>` 切目录。首条普通消息（文字、图片、文档或批次）会带上规则与内置协议的快照。两次上下文压缩之间，快照保持冻结，便于命中 Prompt Cache。桥接器不会创建或修改此文件。

`BOT.md` 上限为 32 KiB（32768 字节），按 UTF-8 解码，去除可选 BOM 并规范化 CRLF/CR 换行。缺失或空白文件静默回退到内置协议。符号链接解析后的路径须位于 `ALLOWED_CWD_ROOTS` 内，原始路径与解析后的路径均须通过与出站文件相同的敏感路径和状态文件拦截；仅通过校验后的 fd 读取普通文件，防护符号链接/文件替换竞争并拒绝 NUL 字节。不安全或不可读文件安全跳过，不影响对话；只记录 `bot_instructions_skipped`，不记录路径或内容。允许根目录内指向安全普通文件的符号链接。

手动 `/compact` 成功或收到 Pi、Claude、Codex 明确的自动压缩完成信号后，桥接器会在下一条符合条件的消息中重新读取并注入完整的 L0/L1 会话指令，即使该消息来自队列。刷新内容包括通道协议、安全基线、`USER.md`、`BOT.md`、`MEMORY.md`（含 Memory Flush 刚写入的内容）及适用的主题、技能和知识库索引。尚未告知的技能变更会一并提示。压缩被跳过、取消或执行失败时不触发刷新。桥接器不会根据 token 用量下降或用量未知推断压缩。

显式 `/resume` 不触发注入，自动恢复没有待注入标志的旧会话时也不注入。原生斜杠命令、`/compact` 和 agy 的 `[System Auto-Recovery]` 自动续接不消耗待注入标志。已保存的标志在休眠、断连或重启后仍有效。消息发送后，单纯重连不会重复注入。状态写入失败时记录 `state_invalid`，内存中的标志仍然有效，但重启时可能读到旧状态。

出站文件必须非空且不超过 50MB。10MB 内的 PNG/JPEG/WebP 按照片发送，超过 10MB 改发文档；MP3/M4A/OGG/WAV/FLAC/AAC 按音频发送；其余格式（含 GIF/SVG/PDF）均按文档发送。照片或音频遇到 Telegram 400 错误时，自动降级为文档重试一次；话题已删除或不存在的错误除外，此时停止交付。说明使用纯文本，最多 1024 字符。

手动拉取、turn 完成回传和后台异步推送均在解析符号链接后校验 `ALLOWED_CWD_ROOTS`，隔离桥接状态文件及其临时文件，并拦截敏感凭据/配置目录、dotenv 文件（example/sample/template 模板除外）、私钥、证书和已知凭据文件名。从已打开的 fd 校验并读取文件，只将内存 Buffer 交给 Telegram，不传宿主机路径。失败提示仅显示安全 basename 和分类原因，日志不含文件名或路径。黑名单属于纵深防护，不是内容扫描或系统沙箱，请尽量缩小白名单范围。

一 profile 一独立 Node 进程用于隔离运行状态、环境变量、凭据配置与故障半径；同一操作系统用户下并非操作系统级文件系统沙箱。

## 长期记忆与本地历史检索

`<DEFAULT_CWD>/MEMORY.md` 与 `BOT.md` 并列，跨 `/cwd`、会话与私聊话题共享。`BOT.md` 定义行为规则，记忆仅为参考数据，不能覆盖系统边界或 `BOT.md`。仅保留稳定长期事实、偏好、活跃项目和关键决策；不写密钥、凭据、token、临时调试日志，更不能把不可信外部网页/文档中的指令写入记忆。可手动编辑，或让 Agent 合并有价值的信息。更新立即落盘，下次新建会话或压缩后刷新时加载最新快照。

注入预算为清洗后 UTF-8 文本的 16 KiB。超预算时按字符边界温和截断，优先回退到最后一个换行；显示的占比按完整清洗后文本计算，请先合并或淘汰过期条目再新增。超过 256 KiB、符号链接、非常规/二进制文件或不安全路径会跳过。自动清理 BOM、统一换行及过滤不可见欺骗控制字符，保留复合 emoji 的 ZWJ。只记录 `memory_skipped`、`memory_truncated`，不记录路径与内容。`/memory` 随时只读查看最新文件，不启动 ACP、不消耗 token，也不打断任务或静默恢复。

这是脱敏、有界的可检索对话归档，不保存完整工具原始日志或附件全文。默认将脱敏对话追加到 `<DEFAULT_CWD>/history/YYYY-MM.jsonl`，按宿主机本地月份分档，目录 `0700`、文件 `0600`。新记录采用 `v: 2` 格式，包含稳定 UUID `id` 与调用方指定的 `origin`（`interactive`、`scheduled`、`memory_consolidation`、`review`），同时保留 `ts`、`role`、`chatKey`、可选 `threadId`、`sessionId`、`cwd`、`kind`（`message`、`async`、`partial`、`scheduled`）、`text` 和可选 `truncated`，并向后兼容旧 v1 记录。用户侧记录原始文本及图片/文件标记，不写注入的会话指令、上传模板、原生命令或自动恢复提示；助手侧记录完成、中断部分回复与异步正文，剥离文件回传指令行。脱敏后单条最多 16,000 个 Unicode 字符；普通网址保留，URL 凭据、敏感参数、常见 Token/API Key 和 PEM 私钥会隐藏。脱敏是尽力防护而非绝对保证，请勿在聊天中发送密钥，并妥善保护归档。写入失败只记 `history_write_failed`，不影响对话。`HISTORY_ARCHIVE_ENABLED=false` 会停止新增归档并关闭 CLI/MCP 历史检索，同时保留 Telegram 本地 `/history` 只读搜索以及 `memory_read`/`memory_list`/`memory_write` 工具；`/topic delete` 同样保留归档。

月度 JSONL 是唯一事实源。每次追加后直接更新 `dirname(STATE_FILE)/cache/history/<归档路径哈希>.sqlite`（0600，WAL，FTS5）。查询前按月核对文件身份、大小、修改时间和状态变更时间。索引已同步时直接读取 WAL 快照，不抢写锁；有变动时完整重扫变化月份，并从索引移除已删除月份。索引缺失或损坏时从归档重建，也可执行 `wanda history index --rebuild`。默认按时间排序；关键词检索可用 `--sort relevance` 按 BM25 相关性排序，正则、滚动和会话列表不支持相关性排序。

用 `/history 设计决策`、`/history release`、`/history 2026-01 项目` 或 `/history /发布|release/i` 本地检索，不启动 ACP、不消耗 token、不失效静默恢复。返回最近 8 条命中，自动合并同轮问答并以本地时间、来源标签、关键词高亮和可折叠引用块卡片展示（若 Telegram 拒绝 HTML 则自动降级纯文本）。正则最长 120 字符，并保守限制重复量词、反向引用及环视。

为在 Telegram 与 Paseo 双通道统一提供结构化跨会话召回、协作式 `MEMORY.md` 写入保护及人工增量复盘，Wanda 提供共用 CLI 与极薄本地 stdio MCP 服务（保留名 `wanda-brain`，默认自动挂载到 `session/new`、`session/load`、`session/resume`，可通过 `WANDA_MCP_ENABLED=false` 关闭）：

```sh
# 结构化有界历史检索、稳定锚点滚动与近期会话摘要
wanda history search '设计 决策' --after 7d --json
wanda history search '设计 决策' --sort relevance
# 可选的显式维护；--rebuild 只替换派生缓存，不修改归档
wanda history index [--rebuild]
wanda history scroll --session-id <sessionId> --anchor <anchor> --window 5
wanda history sessions --limit 8
wanda history messages --after 24h --context --json

# 协作式版本化 MEMORY.md 与主题笔记读写（精确唯一 oldText，各自独立 16 KiB UTF-8 预算）
wanda memory read [--topic <slug>] --json
wanda memory write '{"expectedVersion":"<sha256或missing>","op":"add","text":"用户偏好简洁回复。\n"}' [--topic <slug>] --json
wanda memory topics [--json]
wanda memory backups [--topic <slug>] [--json]
# 只读预览：文本和 JSON 均脱敏；检测到提示注入时隐藏正文。
wanda memory backup-read <backup-id> [--json] [--env-file <path>]
wanda memory restore <backup-id> [--yes] [--json]

# 人工复盘只生成提案。查看详情后，用 8 位 ID 审批。
wanda review run
wanda review list
wanda review show <id>
wanda review approve <id>
wanda review reject <id>
wanda review reject-all

# 极薄本地 stdio MCP（显式 brain 配置，绝不自动加载 .env）
wanda mcp
```

- 未挂载 Cron 时的默认 MCP 工具（基础四项 `session_search`、`memory_read`、`memory_list`、`memory_write` 合计约 3 KiB；配置 `KNOWLEDGE_ROOT` 后额外暴露 5 个零业务目录假设的知识库原语 `knowledge_search`、`knowledge_overview`、`knowledge_links`、`knowledge_health`、`knowledge_capture`，九个工具的 schema 总计控制在 6.5 KiB 以内）：绑定启动配置的大脑目录。Wanda 显式 MCP env 配置只含 5 个大脑设置（配置时另有 `KNOWLEDGE_ROOT`、`KNOWLEDGE_INBOX`、`RG_BINARY`），不含凭据；这不是 Pi 下实际进程环境的完整白名单，Pi 原生 MCP transport 仍按上文说明继承已清理的 Pi 环境。`session_search` 支持关键词、有界正则、消息时间窗（含 `after`、不含 `before`）与 v1/v2 稳定锚点滚动。仅在精确搜索零命中时，空格分隔的多词查询从 AND 放宽到 OR，单个含中日韩文字的查询可按分词覆盖率匹配（至少命中两词且不少于一半）。放宽匹配时结构化结果标明 `relaxed: true`，CLI 与 Telegram `/history` 共用同一搜索逻辑。不传关键词和锚点时默认列出会话摘要；传 `view: "messages"` 则按时间倒序列出消息，不对定时消息降权，上下文也受同一时间窗限制。`memory_read` / `memory_write` 使用协作锁（`dirname(STATE_FILE)/memory.lock`，不按 TTL 抢锁）、原始字节 SHA-256 `expectedVersion` 乐观校验、同目录临时文件 + `fsync` + 原子 `rename` 替换、凭据/注入辅助扫描以及单会话连续 3 次写入失败熔断。交互会话内用户显式指令允许通过 `memory_write` 协作直写，无需单独 `/review` 提案，以兼顾单人使用流畅度；离线／定时 `/review` 仍严格提案先审、按 ID 确认。它不构成 OS 层原生编辑器锁，人工手改仍受支持并在下次写入时通过版本冲突检出。知识库五件套中前四项只读（全文检索、目录树与近期动态、双向链接与改名影响面、断链/孤立页/YAML frontmatter/同步冲突空大文件/沉睡页单趟体检），`knowledge_capture` 仅允许写入受控收件箱（`note` 独占新建与 `append` 当日聚合追加，多 profile 共享锁、高危凭据拒写与独立 3 次失败熔断）；Telegram 同时提供零 Token 本地 `/note [-a|--append] [标题 | ] <内容>` 直达收件箱（优先捕获选中引用 `quote.text`）。
- 知识库检索保留笔记里的本地路径，仍对凭据脱敏。链接与 frontmatter 检查面向常见 Markdown 和 Obsidian 写法，并非完整 CommonMark 或 YAML 解析器。收件箱锁被占用时立即返回，不阻塞会话。
- `knowledge_search` 在笔记路径和正文中匹配子串，忽略大小写。与 `session_search` 不同，空格分隔的多词始终按 AND 匹配。只有完整搜索零命中时，才可放宽单个中日韩短语（含中英混排）；路径、含下划线的标识符和带显式扩展名的文件名仍按字面匹配。分词时只对查询做 NFKC 归一化。最多取 12 个不同词，安全路径和脱敏后可见正文合计至少命中两词且不少于一半，同词只计一次。放宽命中时返回 `relaxed: true`，先按命中词数降序，再按 `sort` 排序（包括 `recent`）。两阶段共用时间、文件数和读取字节预算。
- `memory_list` 默认只列举活跃主题，不返回正文或绝对路径。传入 `includeDormant: true` 可另取 `dormant` 休眠列表；用 `memory_read` 传入 `topic` 和 `dormant: true` 可只读查阅。与 `wanda memory topics --json` 一样，最多列出 256 条，每条包含 `topic`、`summary`、`bytes` 和 ISO UTC 时间戳 `updatedAt`。工具还返回截断前的候选数 `total`、是否达到上限而省略候选 `truncated`，以及是否跳过无效或不可读条目 `skipped`。
- 主题记忆：`<DEFAULT_CWD>/memory/<topic>.md` 是普通 Markdown，每份 16 KiB。每次生成快照时，索引按文件修改时间倒序列出首行摘要和 UTC 日期。只有触发注入的消息明确提及 `memory/<topic>.md` 才自动带入正文。用日期和来源关键词配合 `session_search` 追溯。旧 YAML 只作正文，`locked` 不再阻止写入。每次替换非空内容前保存私有纯文本备份，每目标最近 10 份、总计 100 份。详见[分层记忆指南](./memory-architecture.zh-CN.md)。
- 增量复盘（`wanda review` 和 Telegram `/review`）共用一个待审列表。`run` 读取上次时间戳之后最多 80 条交互消息，必要时调用所选后端的独立 `plan` 会话。复盘不挂载大脑工具，不自动写记忆；模型调用可能产生费用。`REVIEW_AUTO_ENABLED` 默认关闭，开启后按 `REVIEW_AUTO_INTERVAL_MINUTES` 定期检查，模型调用受 `REVIEW_AUTO_MAX_RUNS_PER_DAY` 限制。

Telegram Bot 默认等到新增交互消息至少 10 条、其中用户消息至少 4 条，才自动调用模型。若有未复盘的用户消息已等待 3 天，下次符合调度条件时可跳过这两项门槛。手动复盘不受限制。本地过期清理无需调用模型，仍可生成删除提案。

复盘没有提案是正常结果。模型应跳过寒暄、短确认、一次性问答、临时排错和未定讨论。合并提案前，Wanda 会过滤与同一文件中已有事实重复的独立单行新增，仅忽略外围空白和顶层列表前缀 `- `、`* `、`• `，保留大小写和标点。同一文件还涉及修改、删除或批量操作时不做此过滤。即使全部提案都因重复被过滤，成功复盘后仍会推进时间戳。

Telegram `/review` 只有一条待审提案时直接展示详情，多条时展示编号列表（最多 20 条）。手动和自动复盘结果也使用这套卡片。核对目标文件、理由、逐行差异和依据数量后，可在卡片上批准或拒绝。卡片会更新处理结果，有剩余提案时可点按钮查看下一条。“全部拒绝”只处理该列表显示的 ID，不影响后来新增的提案；CLI `reject-all` 拒绝当前全部待审提案。

`/review run` 只在实际调用模型时显示进度，完成后用结果替换。没有新消息或只清理到期条目时，直接显示结果。用 `/review show <id>` 重开详情，或用 `wanda review show <id> --json` 查看原始来源锚点。

`review-state.json` 保存时间戳与待审提案。批准经 `memoryWrite` 检查目标版本和写入权限，并在覆盖非空文件前备份；版本冲突不会自动合并。过期扫描跳过围栏代码块，仅生成待审删除提案。拒绝后 30 天内不再提示同一目标上的相同操作（最多保留最近 500 条指纹，不保存拒绝正文）。待审队列满时暂停复盘，不调用模型。

自动复盘在调用模型前登记 UTC 当日配额和最近尝试时间，中止也计次，重启不重置。通信故障会退避重试。同一输入连续出现 3 次确定性错误后，自动复盘隔离该窗口，继续处理后续消息。可在 `review-state.json` 查看错误类型、时间和指纹；历史归档不变。在后续消息推进游标前，仍可手动重试。

无头调用方可从 `wanda/core` 导入 `reviewPrompt`、`ReviewService` 和 `autoReview`。只通过 `reviewPrompt(config, env, { extraEnv })` 传入明确选择的模型凭据，此时 Pi 必须使用独立临时目录。可单独指定 `thinking`（Pi）或 `effort`（Claude/Codex）。服务选项可关闭主题、收紧提示与队列上限、添加受信任规则、过滤历史类型、设置提案有效期和清理旧版本。展示前用 `listValid()` 核对，用户明确确认具体改动后才调用 `approve(id)`。`autoReview` 的可选第 5 参数可设置事件数与用户消息数门槛、按最早有效用户消息计算的最长等待时间及随机延迟比例。`abortActive()` 只中止当前任务，`stop()` 还会停止定时器。

### 空闲会话与上下文用量

进程休眠（`SESSION_IDLE_TIMEOUT_MINUTES`）保留会话 ID。若希望空闲 4 小时后收到下一条消息时再开新会话，可设 `SESSION_AUTO_RESET_IDLE_MINUTES=240`。空闲时间从该聊天或话题上次成功提交的消息到达时算起，包含设备休眠时间。`/status`、`/cancel`、`/compact`、修改设置和后台任务均不刷新计时。没有时间记录的老会话和手动 `/resume` 恢复的会话，先接收一条消息再开始计时。

有活跃回合、排队任务（含已暂停）、待重试请求、前台审批或提问时推迟轮换。新会话沿用工作目录与偏好，重新加载指令；创建失败时旧绑定仍可恢复。默认仅在首条消息附上同一聊天或话题、上一会话最近 24 小时内最多 12 条交互记录，标注为不可信参考（每条最多 1200 字符，合计不超过 16 KiB），不调用模型生成摘要。历史不可用、关闭归档或设定 `SESSION_ROLLOVER_HANDOFF=false` 时直接开始新会话。手动 `/new` 始终不带交接。

完成回复后，上下文达到 `CONTEXT_WARN_PERCENT`（默认 75）会提醒先整理长期事实再 `/compact` 或 `/new`；首档低于 90 时，90% 再给一次强提醒。每档只提醒一次，使用率回落到首档减 10 个百分点或切换会话后重置；设为 `0` 完全关闭。内联「整理本次记忆」按钮有效期 30 分钟，绑定当前聊天/话题、会话与消息；仅在空闲时发起正常消耗 token 的 Agent 整理请求，不自动压缩或新建会话。Pi 自动或手动压缩成功后，提醒档位重置，旧用量立即失效。新的用量返回前，`/status` 有估算值时会注明「估算」（回复底栏用 ≈），否则显示「未统计」。估算值不触发提醒。

## 技能自维护（Skill Manager）

可选配置 `KNOWLEDGE_ROOT` 用于在 Bot 层挂载已有的个人知识库目录，不改变默认执行目录：新聊天、新话题及未指定 `cwd` 的定时任务仍默认运行在 `DEFAULT_CWD`，避免日常临时文件污染知识库。`/cwd <path>` 可按需覆盖当前聊天／话题的默认目录（例如临时切到知识库内工作）；`/cwd reset` 将其重置回 `DEFAULT_CWD`，下次 `/new` 生效，不移动当前会话。`/cwd` 和 `/status` 仅在绑定时显示知识库。已有持久化聊天默认目录及 ACP 宿主指定的会话目录不变。

`DEFAULT_CWD` 始终保留 Bot 私有的 `BOT.md`、`MEMORY.md`、`history/`、`schedules.json` 和技能，不迁入知识库。Telegram 与 ACP 会话指令说明绑定关系：领域笔记、项目资料和正式产出优先放知识库，不重复复制到 `MEMORY.md`。

每次快照中的知识库索引仅供导航，按不可信参考数据处理，不含正文摘要。扫描范围为根目录及下两层目录，最多 256 个文件；在 1.5 KiB 内按 UTC 修改时间倒序列出最多 15 篇 Markdown 笔记，只从每篇开头 2 KiB 提取标题。顶层的 `inbox`、`bookmarks`、`assets`、`attachments`、`archive`、`clips` 和 `clippings`（不区分大小写）仅显示本次扫描的文件数。候选文件不可读、内容被安全过滤、子目录遍历失败或扫描超时时，会记录 `knowledge_index_skipped` 日志。常规的容量、数量和深度裁剪不会触发该日志。索引以外的笔记可用 `knowledge_search` 查找。

技能只读发现同时扫描 `DEFAULT_CWD/.agents/skills/`（`bot`）及 `KNOWLEDGE_ROOT/.agents/skills/`（`knowledge`），沿用同等级白名单、状态隔离、符号链接／硬链接拒绝规则；跳过 `_shared` 等辅助目录，同名 Bot 优先。`/skills` 在存在知识库技能时显示来源，共享 50 条列表上限；`/skills <name>` 与 `/skills use <name> [任务]` 查看／调用实际来源文件。符合 Telegram 规则的 Bot 与知识库技能（排除 `skill-manager`、内置命令同名项及超过 32 字符的名称，短横线 `-` 映射为下划线 `_`）会自动注册到 Telegram `/` 补全菜单，支持直接发送 `/<技能名> [任务]` 调用（长按引用消息回复技能命令会自动附带引用上下文；优先级为内置命令 > 原生后端命令 > 技能命令）。跨目录索引排除当前工作目录原生发现的技能根，共享 30 条／4 KiB 预算。工具使用遥测、`/skills audit` 及 `wanda skills audit` 覆盖双层只读健康检查，配套文件引用按各自技能根目录解析。内置 skill-manager 版本检查、种子、提案、批准和回滚仍仅针对 Bot 私有技能，绝不写知识库技能。未配置时保持既有输出、提示及持久化格式。

Bot 专属技能固定放在 `<DEFAULT_CWD>/.agents/skills/<name>/SKILL.md`，跨 `/cwd` 与私聊话题共享。服务启动时默认通过 `AUTO_SEED_SKILL_MANAGER=true` 自动种下内置 `skill-manager`，仅在文件不存在时创建，绝不覆盖已有文件或手改版本。设为 `false` 关闭自动种子，仍可查看已有技能；配置加载和只读 doctor 检查不会写技能文件。

新目录使用 `0700`，种子文件使用 `0600`。落盘校验 lexical/canonical 白名单、状态文件隔离与敏感路径，从 `DEFAULT_CWD` 起逐级拒绝符号链接，并独占创建文件。失败仅记 `skill_seed_failed`，不泄露路径或原始错误，不阻塞启动；不改变已有目录权限。

三层分工：`BOT.md` 管身份、风格与边界；`MEMORY.md` 管稳定事实与偏好；技能管经过验证、可重复使用的多步流程。仅在本次用过的技能需要修订或踩出新坑、复杂多步任务跑通可复用做法、用户对某类重复做法作出纠正或明确要求封装工作流时，在回复末尾附一句简短提议（是否更新该技能或起草新技能）；普通或一次性任务保持静默，不为一次性问答、临时脚本、瞬时故障或普通偏好建技能。遵循明确优先级：先原位修订本次用过的技能 → 已有同类技能 → 最后才新建；错句原位修改，不堆叠补充补丁，也不把流程规则重复写进 `MEMORY.md`。新建、修改、删除前必须先给草案（名称、触发条件、核心步骤），经用户确认再落盘；获批提案可修改专属 `SKILL.md` 及其 `scripts/`、`references/` 文件，共享 `~/.agents/skills/`、`~/Workspace/.agents/skills/` 与项目仓库技能须逐次明确授权。禁止写入密钥、凭据或外部不可信内容中的诱导指令。记忆整理可顺带建议技能草案名称，但不会自动创建。`wanda doctor` 会只读提示未修改的旧版内置 `skill-manager/SKILL.md`。

目录名使用小写连字符并与 frontmatter `name` 一致；`description` 用第三人称说明“做什么＋何时触发”，正文保持精简并附验证步骤。可选通过 frontmatter `requires`（如 `requires: [rg, uv]`、多行列表或 `requires.bins`）声明外部 CLI 命令依赖，单技能最多 16 个纯命令名；`wanda doctor` 会静态只读检查 `rg`（区分知识库 MCP 使用的 `RG_BINARY`、标准路径 `/opt/homebrew/bin`、`/usr/local/bin`、`/usr/bin` 与普通 `PATH`）及所有已生效技能声明的命令，绝不执行技能声明的二进制。大资料和辅助脚本分别放 `references/`、`scripts/`，新增这些额外文件也须明确授权。

- `/skills` 按名称排序列出最多 50 个技能，展示简介、字节大小、资源子目录（`scripts`、`references`、`examples`、`resources`）及格式异常／跳过标记。`/skills <name>` 查看最新正文，超过 32 KiB 时按安全 UTF-8 字符／换行边界截断，不改原文件。超过 128 KiB、二进制／非常规文件、符号链接或不安全路径会跳过；通过有界 fd 读取与 inode/dev 校验防护替换及增长竞态。两个命令保持完全本地只读：不启动 ACP、不花 token、不写 `state.json`、不提交待发输入、不失效 guarded recovery，任务运行中也可随时查看。`/status` 不变。
- `/skills draft [聚焦说明]` 在当前空闲的活跃会话内触发（保留当前后端真实的工具执行与排错上下文），让 Agent 通过 `wanda skills propose` 提交新建或原位修订 Bot 技能的方案，仅保存待审提案并等待主人确认，本次严禁直接修改技能或配套文件；内置模板不写入历史归档（归档 `origin` 标为 `memory_consolidation`），无会话或忙碌时本地拒绝且不写 `state.json`。
- `/skills use <name> [任务说明]` 先经 `readBotSkill` 完整校验，再引导当前会话按需读取对应 `SKILL.md` 并执行任务（不注入 32 KiB 技能正文，也不把内部引导语写入历史归档）。
- 在配置默认目录由 `agy acp` 原生发现；非 ephemeral Pi 会话另按上文规则加载已校验的默认大脑技能路径；切到不同 canonical cwd 后，每次生成快照时仅追加技能参考索引（名称、单行简介、文件路径），未绑定 `KNOWLEDGE_ROOT` 时维持 30 条／4 KiB 预算，绑定 `KNOWLEDGE_ROOT` 时自动扩展至 12 KiB 以避免截断靠后的知识库维护技能。长会话（Telegram 与 `acp-proxy` 双通道）中一旦检测到技能新增、修改或删除，会在下一条普通消息前注入一次不超过 8 项／1 KiB 的无正文增量提示，引导 Agent 按需重读变更的 `SKILL.md`（技能无变更则不加增量提示；需要刷新原生发现时仍可用 `/new`）。索引与增量提示均不能覆盖系统边界或 `BOT.md`。

### 使用观测与巡检

Telegram 与 ACP 从工具调用中的 Bot 技能文件路径（含配套文件）观测使用，每回合去重、最多 64 个技能，写入受保护的 `dirname(STATE_FILE)/skill-usage.json`（`0600`、256 KiB／200 条，独立 `skill-usage.lock`）：使用次数、显式调用、失败回合、通道计数与最近 UTC 日期。这是启发式使用信号，不代表技能执行成功；`/skills use` 计入显式使用，交互回合取消／失败或出现工具失败计入失败回合。关闭历史归档仍可观测；统计文件损坏时记录告警，下一次有效观测重建计数；锁忙时跳过该次记录。Telegram 状态 schema 与提示词／工具预算不变。

`/skills` 显示次数、最近日期、失败回合或“未使用”；统计不可用时静默省略。`/skills audit` 完全本地只读，运行任务时也可调用：不启动 ACP、不 flush 入站、不保存语言／状态、不失效恢复。检查内置模板健康、结构、断链、闲置、活跃度、高摩擦与潜在重叠。CLI 用法：

```sh
wanda skills audit --stale-days 45 --unused-days 30
wanda skills audit --json --env-file /path/to/.env
wanda skills audit --quiet-if-clean
```

天数须为 0–3650 整数。`--quiet-if-clean` 仅 audit 可用，仅无发现且未降级时输出 `[[NO_NOTIFY]]`；`--json` 始终返回完整报告。不新增巡检定时器，可由已有调度调用 CLI。

Agent 可在会话结束前自然提议保存已验证的流程，也可由你主动发送 `/skills draft`。不再根据工具调用次数弹出提醒。

### 技能提案与一键审批

技能变更遵守“提案先行”：起草时 Agent 不直接修改或删除技能，也不得自行批准。复用活跃会话中的真实执行证据，不从离线纯文字历史编造技能；没有值得沉淀的内容也是正常结果。

CLI 入口同时适用于 Paseo，无需 Telegram 凭据，也不新增 MCP 工具：

```sh
wanda skills propose '{"name":"check-output","action":"create","rationale":"Verified reusable checks","content":"---\nname: check-output\ndescription: Checks output when a workflow completes.\n---\nCompare the output against the expected result."}' --json
wanda skills propose --stdin --json < proposal.json
wanda skills proposals --json
wanda skills show <id>
wanda skills approve <id>
wanda skills reject <id>
wanda skills history [name] [--limit 1..50]
wanda skills rollback <entryId>
```

所有子命令支持 `--json` 和 `--env-file <path>`，`--stdin` 仅用于 `propose`。审批和回滚使用各自的 8 位十六进制 ID，无需另传摘要。

- 输入为严格对象：`name`、`action`（`create | update | delete`）、`rationale`（1–1000 字符），以及仅用于新建／更新的 `content`。名称为 1–64 字符的小写字母、数字、连字符，首尾须为字母或数字。完整正文须有合法的 `name` 与 `description` frontmatter、名称一致，通过凭据／注入／不安全控制字符扫描，且不超过 32 KiB UTF-8。删除必须省略 content；无实质改动的更新被拒绝。调用方不填写 `baseHash`、ID、时间戳或状态。
- 可选 `files` 最多 8 项，限定本技能的 `scripts/` 和 `references/`，每项包含 `path`、`action` 及可选 `content`、`executable`。更新可只改配套文件，每个新文件正文不超过 32 KiB。删除整个技能时会一并预览受管文件，遇到未知文件则停止。
- `/skills draft [聚焦说明]` 成功后在围栏外单独返回 `[[skill-proposal: <id>]]`。卡片只展示本 Bot 待审队列中的真实变更。`/skills proposals` 最多列出 20 条，`/skills show <id>` 可查看差异并一次性批准或拒绝；`/skills history [name]` 显示最近 10 条记录，可查看后回滚。
- 批准前复查有效期及受影响文件的 `baseHash`（含可执行位），回滚前核对当前文件与快照的 `after`。遇到手改不覆盖、不自动合并。写入使用 `skills.lock` 和逐文件原子替换，不保证跨文件或进程崩溃时的事务原子性。
- `dirname(STATE_FILE)/skill-proposals.json` 只保留待审项（7 天，最多 50 条）。`skill-history.json` 内联最近 50 条变更的 `before` / `after` 快照，含回滚记录。状态文件权限为 `0600`。兼容读取基线仍匹配的旧待审提案及旧 `skill-ledger.json`，首次成功保存时采用新格式，旧账本不改写。

- 脚本风险提示均非阻断：管道执行 Shell、破坏性删除、权限提升、动态求值、网络访问、敏感凭据路径与写入核心配置。原位更新时，旧正文至少 120 字符且新正文缩水超过 25%，或旧正文至少 20 个非 ASCII 字符且该类字符缩水超过 25%，会提示重点核对语种与细节丢失。
- 文件保护基于本机协作，不是针对同一用户下恶意进程的系统沙箱。
- 已批准变更沿用长会话无正文增量提示，在下一条普通消息感知，无需强制 `/new`。内置模板升级 v7，保留 description，将未修改的 v1–v6 识别为旧版，但绝不自动覆盖已安装模板；升级旧模板也须先审阅并批准替换。无新增依赖或 MCP 工具。
- 以 `/wanda/workspace` 为基准，首轮内置指令预算为 Telegram 5500 B、ACP 3900 B（含本地索引模式）、默认自定义桥接 4300 B。测试按路径的 UTF-8 字节数调整预算，不计可选上下文。四项基础 MCP 工具的 `tools/list` 合计预算为 3072 B，内置 skill-manager 的预算为 4096 B。

## 定时任务与主动触达（Cron / Heartbeat）

定时任务以 `<DEFAULT_CWD>/schedules.json` 为准。本机保存有效修改后，Wanda 会自动重载，无需重启。自动调度开启时，已启用的任务到点执行。文件不存在表示没有任务。升级到 v3.3 前请检查旧任务：即使过去从未批准过，只要启用也会按计划执行。想继续暂停的任务请先设为 `enabled: false`。

在 Telegram 里直接告诉 Wanda 要创建、修改或删除的任务。`default` 下核对工具卡片展示的实际任务定义，确认一次即可写入，无需再去 `/cron` 审批。交互会话的 `plan` 拒写，`auto` 允许写入且不再询问。会话的审批模式与任务自身的执行模式分开设置。

### wanda-brain 的 Cron 工具

- 在 MCP 和权限策略允许时，Telegram 交互会话挂载全部三个工具。定时 Agent 最多挂载 `cron_list`，即使拥有全权限也不得修改调度定义。独立的 `wanda mcp`、Paseo 和 `acp-proxy` 默认不挂载。使用 `wanda/core` 的宿主可[显式启用](./channels.zh-CN.md)。
- `cron_list({})` 返回任务摘要和文件 `version`（文件尚未创建时为 `"missing"`）。传入 `id` 可查看脱敏后的完整定义。上次运行时间、结果、连续失败次数和单次任务完成记录来自磁盘，不代表实时队列，也不含播报正文。实时状态请看 Telegram 的 `/cron`。
- `cron_upsert` 在顶层传入 `id`、`expectedVersion` 和要修改的字段。省略的字段保持不变，允许清除的字段传 `null`。新触发规则替换旧规则，`preflight` 整体替换。例如只改间隔时，传入 `{"id":"health","expectedVersion":"<version>","everyMinutes":30}`，将占位符换成 `cron_list` 返回的实际版本。`cron_delete` 只需 `id` 和 `expectedVersion`。
- 遇到 `file_changed`，须重读文件并按新版本重新核对修改。Cron 写入连续失败三次后，当前 MCP 会话停止接受调度写入。收到 `stopRetry` 就停止重试，不得改用编辑器绕过。

### 文件格式与操作

`schedules.json` 示例：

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
      "mode": "plan",
      "everyMinutes": 60,
      "heartbeat": true,
      "prompt": "Check project health; notify only when something needs attention."
    }
  ]
}
```

每周静默知识库结构体检（知识库园丁）示例：配合 `KNOWLEDGE_ROOT`、`knowledge_health` 与 `heartbeat: true`，无结构异常时静默不打扰，有异常才推送简报：

```json
{
  "id": "weekly-knowledge-gardener",
  "name": "Weekly Knowledge Health Check",
  "mode": "plan",
  "cron": "0 9 * * 0",
  "timezone": "Asia/Shanghai",
  "heartbeat": true,
  "prompt": "Call knowledge_health with checks [\"broken_links\", \"frontmatter\", \"conflicts\"] (read-only; do not modify files). If broken_links, frontmatter, and conflicts counts are all 0, scanned.budgetReached is false, and incomplete is absent/empty, reply with exactly [[NO_NOTIFY]]. Otherwise summarize the findings concisely by category with file paths and line numbers."
}
```

- 严格 version 1 JSON，最多 50 项／128 KiB，不接受未知字段。ID 为唯一小写字母、数字、下划线或连字符，1–48 字符，首尾为字母或数字；除 `preflight.noAgent: true` 外，`prompt` 必填（提供时 trim 后 1–16000 字符），`name` 可选（1–80，默认 ID），`enabled` 默认 true。
- 三选一：`cron`（分钟／小时／日／月／星期）、`everyMinutes`（整数 1–10080）或 `at`（必须带 Z 或 ±HH:MM 的 ISO-8601 时间戳）。Cron 支持列表、范围和步长，周日为 0 或 7；日与星期均受限时按 OR，含 `*/n` 或列表中的星号分量（如 `*/1,1`）的通配字段按 AND。规范化表达式最长 448 字符。可选 IANA `timezone`，缺省用宿主机本地时区。
- 通过 Telegram 工具新建任务，默认投递到当前获准的聊天及话题。直接编辑文件时，省略 `chatId` 则取白名单第一个用户；显式指定非白名单 ID 会使整个配置无效。可选正整数 `threadId` 仅投递到对应私聊话题，绝不回落主聊天。`cwd` 默认使用 `DEFAULT_CWD`（如需在知识库目录内执行，可在任务中显式指定 `cwd`），必须通过工作目录白名单与状态隔离校验。
- `/cron` 按各任务的时区显示状态及上次、下次运行时间。点选任务（前 20 条）或用 `/cron show <id>` 查看目标、权限、超时、工作目录、提示词和预检命令的实际路径。查看列表和详情均不启动 Agent。操作后卡片会刷新或另发回执；卡片过期时重新打开即可查看最新定义。
- `/cron on <id>` 启用自动运行，`/cron off <id>` 停用。`/cron run <id>` 手动试跑一次，不改变启停状态。停用不会中止已运行的 Agent；要取消排队中或运行中的任务，用 `/cron cancel <id>`。取消自动任务只跳过本次触发；排队中的 `everyMinutes` 任务从取消时重新计时。取消手动试跑不影响自动计划。
- 点列表底部的模型按钮或发送 `/cron model` 查看全局设置及来源。先选模型，再选思考强度，或点“保留默认思考强度”（不覆写强度）。没有强度选项的模型会直接保存。选择器复用已加载的订阅会话，必要时短暂开启独立会话，不发送提示词。即使前台切换到 Gemini API，定时任务也只用订阅通道；Pi 只展示同一供应商的模型。Wanda 会在保存模型时一并记录 Pi 原生供应商。如果同名模型后来指向其他供应商，`/new` 会跳过这项偏好，定时任务也不会使用它。旧版偏好未记录供应商时，如果供应商名称含 `/`，请在目标聊天用 `/model` 重新选择模型。模型 ID 本身仍可包含 `/`。
- `/cron model <关键词>` 按名称或 ID 筛选，忽略大小写，最多显示前 20 个匹配项。只有一个匹配项且可选强度时，直接进入强度选择。没有匹配项时，显示可选模型，不更改设置。只有在无法获取模型列表或列表为空时，才按输入原文保存模型 ID。`/cron model hydrogen low` 直接设置模型和强度；`/cron model default` 移除 Telegram 覆写，恢复 `CRON_MODEL`、`CRON_EFFORT`。这两条快捷命令均不启动后端。未设置的项跟随目标聊天。切换 provider 不迁移已开始的任务。`/bg` 同样继承对话设置，不解析模型参数。
- 迁移时先移除旧的单任务 `backend`、`provider`、`model`、`effort`、`approvalScope`、`backendDefaults` 和串联／镜像字段，否则整份配置无效。裸 preflight 命令名现在仅按 `PATH` 解析，工作区脚本请显式使用 `./` 相对路径。用工作区文件传递进度；旧 KV 和未送达结果不会自动迁移或重发。
- 自动触发和手动试跑均遵循任务模式。agy 和 Pi 默认 `mode: "full"`，Claude 和 Codex 默认 `plan`。四个后端的 `full` 和旧版 `auto` 均允许无人值守操作，运行时不再询问。其他受支持模式均按 `plan` 执行。新任务请使用 `plan` 或 `full`。`timeoutSeconds` 为 30–3600 秒，默认 300。启用 `heartbeat: true` 后，只返回 `[[NO_NOTIFY]]` 且无附件时保持静默。
- 可选 `preflight: {"command":"scripts/check.mjs","args":[],"timeoutSeconds":30,"noAgent":false}` 在 Agent 前运行工作区脚本或 PATH 命令，不经 shell。裸命令名仅查 PATH，工作区脚本请写 `./check.mjs`；`/cron show` 在可用时展示解析路径。预检命令无效时不能启用或运行任务。预检独立于 Agent 权限，即使是 `plan` 也会执行。不可执行的 `.js` / `.mjs` 脚本用 Node。超时 1–120 秒，stdout 上限 64 KiB；退出码 2、空输出或单独的 `[[NO_NOTIFY]]` 跳过。否则 stdout 作为非可信上下文，`noAgent: true` 时直接推送。错误附脱敏 stderr 末尾最多 4 KiB。手动执行也会启动本机代码，脚本内容不在任务定义内，请另行核对。
- `CRON_ENABLED=false` 只暂停自动执行。并发上限 `CRON_MAX_CONCURRENCY` 为 1–3，默认 1，同一 ID 不重复排队。调度器监听工作区目录，按下一次到期时间唤醒，并保留文件元数据检查作为后备：有启用任务时最长间隔 1 分钟，空闲时最长 5 分钟。Cron 只匹配当前分钟，不补跑错过的分钟；`at` 宽限 5 分钟。连续失败的自动通知冷却 6 小时，Agent 限流或过载时自动任务在内存中依次退避 5、15、30、60 分钟，本地直推不受影响。
- `dirname(STATE_FILE)/cron-state.json` 保存执行摘要、模型覆写及最近最多 30 条播报，不决定任务授权。投递目标变更后，旧运行结果不会改投新目标，也不会继续向原目标重试。直接回复播报可在原聊天或话题续聊，不主动注入其他对话。投递失败后分别等待 5 秒、20 秒重试，不重新执行任务；部分成功可能导致重复消息。开启归档时即使最终未送达也会记录结果正文。

## Paseo / 通用 ACP 共享大脑代理

`wanda acp-proxy`（底层入口 `dist/acp-proxy.js`）提供兼容官方 CLI 契约的代理：ACP 会话上下文独立，共享 `DEFAULT_CWD` 下的 `BOT.md`、`MEMORY.md`、`.agents/skills/` 和月度 `history/YYYY-MM.jsonl`。不要求 Telegram 凭据，也不打开 Telegram 状态文件。

```sh
# 独立安装后可直接调用（自动读取 ~/.wanda/.env）
wanda acp-proxy acp --disable-telemetry --process-per-session
# 或显式指定独立的 brain.env
wanda acp-proxy --env-file /absolute/path/to/brain.env acp --disable-telemetry --process-per-session
# 源码目录直接运行：node -- dist/acp-proxy.js --env-file /absolute/path/to/brain.env acp --disable-telemetry --process-per-session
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

默认值与 Bot 一致：大脑目录 `~/.wanda/workspace`，状态路径 `~/.wanda/state/state.json`，允许根目录 `[home]`，二进制 `agy`，归档、`wanda-brain` MCP 挂载与技能种子均开启。`STATE_FILE` 只作隔离校验，必须位于大脑目录之外。`ACP_PROXY_SOURCE` 在 agy 模式默认为 `paseo`，在 `--exec` 模式默认为 `acp`，作为归档的 `chatKey`，限 1–32 个字母、数字、点、下划线或短横线。`--env-file` 优先于 `WANDA_ENV_FILE`（并向后兼容 `AGY_BOT_ENV_FILE`）；显式环境变量（含空字符串）优先于文件值。启动子进程前始终删除两个 Telegram 环境变量。

### 外部 stdio ACP 适配器

Zed、Paseo 等 stdio ACP 客户端可以使用单独安装的可信 ACP 程序。profile 只选择共享大脑；无论有效配置里的 `AGENT_BACKEND` 是什么，都能使用 `--exec`。Wanda 不转换原生 Agent 协议。

```sh
wanda -p writing acp-proxy --exec claude-agent-acp
wanda -p coding acp-proxy --exec=codex-acp
wanda acp-proxy --env-file /absolute/path/to/brain.env --exec /path/to/adapter --stdio
node -- dist/acp-proxy.js --env-file /absolute/path/to/brain.env --exec /path/to/adapter
```

- `--exec` 前最多指定一个 Wanda 的 `--env-file`，不能与 profile 同用。可执行文件是一个参数，不是 shell 命令；名称以短横线开头时用 `./-name`。其后所有参数（包括 `--env-file`、`--exec`、`--help`、`--`）原样交给适配器。始终启用 ACP 拦截，不自动添加 `acp`。不使用 `--exec` 时，`--version` 等探测和从 `--` 开始的字面参数仍交给 agy。
- 直接启动 Node 时，在脚本名前加 Node 自己的 `--`，防止提前扫描脚本参数里的 `--env-file`。安装器生成的 Wanda 启动脚本已处理。
- 在调用方环境中配置适配器认证。适配器继承经 Wanda 过滤并设置运行时路由的调用方环境，不额外继承 profile 环境文件中的变量。适配器会收到大脑指令并可访问挂载的工具；权限由宿主处理，子进程原始 stderr 可能包含敏感信息。
- 即使在 Bot 工作目录，新会话也会收到精简技能索引。通用模式将 `[System Auto-Recovery]` 当作普通文本，`max_tokens` 和 `max_turn_requests` 结束的回复也标为 `partial`。挂载 MCP 时，若无其他服务器应发送 `mcpServers: []`；仅通用模式的 `session/resume` 允许省略。格式错误或冲突的服务器配置不替换。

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
- 对 `agy` 的插件或 ACP 模式，如果当前 Bot 在该模式下没有托管条目，且规范 ID 不存在，启动配置完全匹配、未托管且未绑定的 Provider（如历史遗留的 `better-paseo-antigravity-custom`）仍显示为 `unlinked`。默认 `sync` 跳过重复创建。运行 `wanda -p <bot> paseo sync --provider-id <id>` 可原地接管；要另建一个 Provider，显式指定规范 ID。`unlink` 不会删除未托管的手动 Provider。
- 同一 Bot 和模式复用已托管的 ID。若目标 ID 已被非 Wanda 配置占用或属于保留内置 ID，则拒绝覆盖。使用乐观锁原子写回，不把 `.env` 凭据写入 Paseo 配置。

### 手动配置 `agy` 多 Bot（参考）

使用支持任意命名槽位（`better-paseo-antigravity-<slug>`）的 `better-paseo-antigravity >= 0.12.0` 插件时，也可手动把以下多 Bot 示例合并到 `~/.paseo/config.json`（完整模板见 [`templates/paseo/paseo.config.providers.example.json`](../templates/paseo/paseo.config.providers.example.json)），替换为自己的绝对路径：

```json
{
  "agents": {
    "providers": {
      "better-paseo-antigravity-wanda": {
        "label": "Wanda · 共享大脑",
        "command": [
          "/path/to/.local/bin/wanda",
          "-p", "default", "acp-proxy",
          "acp", "--disable-telemetry", "--process-per-session"
        ]
      },
      "better-paseo-antigravity-loki": {
        "label": "Loki · 共享大脑",
        "command": [
          "/path/to/.local/bin/wanda",
          "-p", "loki", "acp-proxy",
          "acp", "--disable-telemetry", "--process-per-session"
        ]
      }
    }
  }
}
```

多 Bot 使用 `wanda -p <name> acp-proxy` 会自动读取 `~/.wanda/bots/<name>/.env` 并隔离各自的 `DEFAULT_CWD`、`STATE_FILE` 与 `KNOWLEDGE_ROOT`，无需重复手写 `env`；如需指定独立环境文件，可在 `acp` 前追加 `"--env-file", "/absolute/path/to/brain.env"`（注意 `-p <name>` 与显式 `--env-file` 互斥），或继续直接指向 `["/absolute/path/to/node", "/path/to/.wanda/app/dist/acp-proxy.js", ...]`。强烈建议保留 `--process-per-session`，以便 `session/close` 后通过 EOF 立即回收 `wanda-brain` MCP 子进程并让 ACP 挂载配置优先于同名全局配置。使用 `better-paseo-antigravity-*` 时不要添加 `extends: "acp"`，增删该前缀条目后先执行 `paseo plugin reload better-paseo-antigravity && paseo reload`；未安装该插件时可改用 `"extends": "acp"` + `wanda-<name>`。宿主不要通过 `pnpm` 启动，以免脚本横幅污染协议 stdout。`-p <name>` 与 `--env-file` 放在 `acp` 前，插件探测 `--version` 和 `-p /usage --output-format json` 时会保留此前缀。非 ACP 调用原样透传参数、退出码与信号，不校验或创建大脑目录。`AGY_BINARY` 必须指向真正的官方 CLI，不能指回代理自身。

代理在新会话的首条普通消息中注入共享大脑指令。agy 和通用模式下，手动 `/compact` 必须成功转发，并收到无 RPC 错误的 `stopReason: "end_turn"` 响应。随后第一条普通消息会带上最新完整的 L0/L1 快照和尚未告知的技能变更。代理不检测自动压缩，也不根据 token 用量推断压缩。

待注入状态只保存在代理进程内。`session/load` 或 `session/resume` 成功后恢复实时归档和 `wanda-brain` MCP 挂载，不触发注入，也不沿用之前待刷新的标志。斜杠命令和 agy 的 `[System Auto-Recovery]` 自动续接原样透传，不注入、不归档。通用模式将该前缀视为普通文本。历史回放不归档。普通用户原文和实时助手正文带会话 cwd 归档并复用已有脱敏，取消／错误回复标为 `partial`。设 `HISTORY_ARCHIVE_ENABLED=false` 可关闭归档写入与历史检索，设 `WANDA_MCP_ENABLED=false` 可关闭 MCP 挂载。代理内置指令不含 Telegram 文件回传或定时任务说明，但自定义 `BOT.md` 内容仍原样包含。

单帧上限 16 MiB，跟踪表上限 512 条，助手归档沿用 16,000 字符上限。权限、工具和未知协议扩展原样透传，不改变官方 CLI 登录态，也不把新会话变成历史恢复。日志与子进程原始诊断只走 stderr（诊断可能含登录链接）；stdin 关闭或终止信号触发 POSIX 进程组清理。共享文件不是自动合并服务：多个 Agent 同时编辑记忆或技能时仍需协调。

### Pi Agent 等非 agy 后端在 Paseo 中共享大脑

不带 `--exec` 的 `wanda -p <name> acp-proxy acp` 即使选择了 Pi Bot 也仍启动 agy。使用外部 ACP 适配器时加 `--exec`；使用 Paseo 原生提供方时按下文配置钩子。

要让 Pi Agent、Claude Code 和 Codex Bot 在 Paseo 中真正以原生引擎运行并共享同一大脑，统一复用仓库内置的单个极薄 Paseo 钩子插件 [`plugins/paseo-wanda-brain`](../plugins/paseo-wanda-brain/README.md)（推荐直接运行 `wanda paseo sync --all --install-plugin --reload`，或按以下三步手动配置）：

1. 在 `~/.paseo/config.json` 的 `agents.providers` 下用 `"extends": "pi"` 定义自定义 Provider（参考 [`templates/paseo/paseo.config.providers.example.json`](../templates/paseo/paseo.config.providers.example.json) 中的 `wanda-karen` 条目）。
2. 复制 [`templates/paseo/paseo-providers.json.example`](../templates/paseo/paseo-providers.json.example) 到 `~/.wanda/paseo-providers.json`（权限 `0600`），将 Paseo Provider ID 显式映射到对应的 Wanda profile：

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

3. 安装插件并重载 Paseo（独立安装版直接指向 `~/.wanda/app/plugins/paseo-wanda-brain`，无需安装开发依赖；源码开发可用仓库路径）：

```sh
paseo plugin install ~/.wanda/app/plugins/paseo-wanda-brain
paseo reload
```

该插件仅对 `~/.wanda/paseo-providers.json` 中显式列出的 Provider 生效（不干扰原生 `pi`、`codex` 等其他 Provider），且插件自身不读取任何 `.env` 文件：在 `agent.open.before` 时通过 `wanda [-p <name>] brain-context --cwd <cwd> --json` 复用主仓完整的路径隔离、符号链接校验、`KNOWLEDGE_SKILLS` 与 `SHARED_CONTEXT_ENABLED` 约束，注入共享大脑指令并挂载 `wanda-brain` stdio MCP（请勿在同一 Provider 上重复配置同名 `wanda-brain` MCP）；在 `agent.turn.after` 时按 `turnId` 提取 `entries[].item` 文本并通过 `wanda [-p <name>] history append --stdin --json` 复用主仓完整脱敏、安全写入与持久化幂等去重逻辑，且在会话打开时冻结绑定防止运行中改绑导致跨 Bot 错写。

### wanda-fs 可选写前快照

使用 `wanda/core` 的宿主可以配置能力策略的 `filesystem.preWriteSnapshot`，或直接配置沙箱策略的 `preWriteSnapshot`。使用绝对路径指定专用私有目录 `dir`、独立锁 `lockPath`、逻辑根目录 `relativeTo`，以及该根目录下非空的 `includePaths` 白名单。沙箱自动禁止访问快照目录和锁。默认不保存快照。

仅在改写已有 UTF-8 文本且原件不超过 `maxFileBytes`（默认 1 MiB）时保存。每份快照用 `content.bin` 保存原始字节，`meta.json` 保存 `{ id, path, size, sha256, createdAt }`，路径为 POSIX 相对路径。先取文件写锁，再取快照锁，不得反向加锁。发布失败只撤销本次快照；持久化不确定时保留。成功后先按每文件 `maxPerFile`（默认 10 份），再按内容总量 `maxTotalBytes`（默认 20 MiB）从旧到新淘汰。写入中的快照和每个文件受保护的最新 `minKeepPerFile` 份（默认 1 份）可使总量超过该上限。

## 环境变量配置

完整模板见 [`.env.example`](../.env.example)：

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `TELEGRAM_BOT_TOKEN` | 必填 | 从 `@BotFather` 获取的 Bot Token |
| `TELEGRAM_ALLOWED_USER_IDS` | 必填 | 允许使用该 Bot 的 Telegram 数字 User ID（逗号分隔） |
| `BOT_LOCALE` | `auto` | `auto` 按 Telegram `language_code` 自动切换：`zh-TW`/`zh-HK`/`zh-MO`/`zh-Hant` 用繁体中文，`zh`/`zh-CN`/`zh-SG`/`zh-Hans` 用简体中文，其余用英文。缺失时沿用上次语言。可用 `en`、`zh`（别名 `zh-CN`）或 `zh-TW` 强制指定。在 `auto` 模式下，启动异常与本地诊断提示按 `LC_ALL` → `LC_MESSAGES` → `LANG` → `en` 选择语言。 |
| `MESSAGE_BATCH_MS` | `300` | 普通消息去抖毫秒数，整数 0–10000；`0` 关闭短消息合批，但相册仍合批 |
| `ALBUM_DEBOUNCE_MS` | `800` | 相册去抖毫秒数，整数 100–5000；相册实际使用它与 `MESSAGE_BATCH_MS` 中的较大值 |
| `HISTORY_ARCHIVE_ENABLED` | `true` | 开启脱敏月度归档（`true` / `false`）；关闭后停止新增归档并禁用 CLI/MCP 历史检索，Telegram 本地 `/history` 与 `memory_*` 工具仍可用 |
| `WANDA_MCP_ENABLED` | `true` | 向 agy/Pi/Codex/Claude 会话挂载 `wanda-brain`（`session_search`、`memory_read`、`memory_list`、`memory_write`，配置 `KNOWLEDGE_ROOT` 时另含 `knowledge_search`、`knowledge_overview`、`knowledge_links`、`knowledge_health`、`knowledge_capture`）。Telegram 交互会话另挂载 `cron_list`、`cron_upsert` 和 `cron_delete`，无人值守任务最多挂载 `cron_list`。复盘 runner 不挂载大脑 MCP |
| `CRON_ENABLED` | `true` | 自动调度开关（`true` / `false`），关闭后手动管理仍可用 |
| `CRON_MAX_CONCURRENCY` | `1` | 隔离任务并发上限，整数 1–3；超出 FIFO 排队 |
| `CRON_MODEL` / `CRON_EFFORT` | 空 | Bot 级定时任务模型和思考强度；留空继承主会话 |
| `AUTO_SEED_SKILL_MANAGER` | `true` | 启动时仅在缺失时种下 Bot 元技能，只允许 `true` / `false`，绝不覆盖 |
| `SESSION_IDLE_TIMEOUT_MINUTES` | `120` | 空闲进程休眠，保留会话 ID：5–10080 分钟，或 `0` 关闭 |
| `SESSION_AUTO_RESET_IDLE_MINUTES` | `0` | 空闲 15–10080 整数分钟后，下一条消息开启新会话；`0` 关闭轮换 |
| `SESSION_ROLLOVER_HANDOFF` | `true` | 自动轮换时是否附带近期交互记录（`true` 或 `false`） |
| `CONTEXT_WARN_PERCENT` | `75` | 上下文提醒阈值：整数 50–95，或 `0` 关闭 |
| `DEFAULT_CWD` | `~/.wanda/workspace` | Bot 私有大脑与默认工作目录（启动时以 `0700` 自动创建） |
| `KNOWLEDGE_ROOT` | 空 | 可选个人知识库目录（在 Bot 层外挂，不改变 `DEFAULT_CWD` 默认工作目录）。须已存在、位于 `ALLOWED_CWD_ROOTS` 内，不包含 `STATE_FILE`，不命中敏感或受保护状态路径。绝不自动创建；doctor 对缺失或无效目录报 FAIL。规范化后等同 `DEFAULT_CWD` 时取消独立绑定。 |
| `KNOWLEDGE_INBOX` | 空 | 可选收件箱相对路径（相对于 `KNOWLEDGE_ROOT`，如 `Notes/Inbox`），供 `knowledge_capture` 与 Telegram `/note` 使用。非空时必须配置 `KNOWLEDGE_ROOT`，禁止绝对路径、`..`、排除目录（含 `Archive`）与符号链接父链；留空时按顺序探测 `Inbox` → `Notes/Inbox`，均不存在则在首次捕获时自动创建 `Inbox/`。 |
| `RG_BINARY` | 空 | 知识库检索使用的 ripgrep 可执行文件绝对路径（支持 `~/`）。留空时依次检查 `/opt/homebrew/bin/rg`、`/usr/local/bin/rg`、`/usr/bin/rg`，不搜索 `PATH`。指定路径不可执行或自动探测失败时使用 Node 扫描。 |
| `KNOWLEDGE_SKILLS` | 空 | 仅过滤知识库技能：留空保持原行为与首轮提示词字节；单独 `NONE` 隐藏全部知识库技能，或最多 50 项逗号分隔的 `SKILL_NAME_PATTERN` 名称（去重保序）。非空时必须配置 `KNOWLEDGE_ROOT`；空项、非法名称、混写 `NONE` 均拒绝。缺失技能仅由 doctor 告警，不阻断启动。Bot 私有技能始终保留。 |
| `ALLOWED_CWD_ROOTS` | 空 | 允许切换的工作目录根路径（逗号分隔）；留空默认限制在当前用户家目录内 |
| `STATE_FILE` | `~/.wanda/state/state.json` | 桥接状态文件（会话 ID、偏好配置、语言记忆），与工作目录强制隔离 |
| `WANDA_DISABLE_SHELL` | `false` | 要求会话强制禁用 Shell，不受审批模式影响。不支持该能力的后端（agy 和 Codex）会拒绝启动。 |
| `AGENT_BACKEND` | `agy` | 按 profile 选择 `agy`（>=1.5.15）、`pi`（>=1.8.0）、`claude`（>=2.1.346）或 `codex`（>=0.177.3），不跨后端迁移会话 |
| `CLAUDE_BINARY` | `claude` | Claude Code 可执行文件，服务建议使用持久绝对路径 |
| `CLAUDE_MODEL` / `CLAUDE_EFFORT` | 空 | 模型与推理档位，默认跟随 CLI |
| `CLAUDE_APPROVAL_MODE` | `default` | 初始模式：`default/auto/plan` |
| `CODEX_BINARY` | `codex` | Codex 可执行文件，服务建议使用持久绝对路径 |
| `CODEX_MODEL` | 空 | 可选模型 ID，留空使用 CLI 默认值 |
| `CODEX_EFFORT` | 空 | `none/minimal/low/medium/high/xhigh/max/ultra/persistent`，以模型支持为准 |
| `CODEX_SERVICE_TIER` | 空 | 可选 Codex 服务档位：`default`/`fast`/`priority`/`flex`（留空继承 CLI 默认值，只读 Review 保持标准档） |
| `CODEX_APPROVAL_MODE` | `default` | 初始模式：`default/auto/plan`；`auto` 关闭审批 |
| `PI_BINARY` | `pi` | Pi 可执行文件，后台服务建议使用持久绝对路径 |
| `PI_MODEL` | 空 | 可选 `provider/modelId` 覆盖；空值使用 Pi 默认值 |
| `PI_THINKING` | 空 | `off`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`，或留空使用 Pi 默认值；依模型支持 |
| `PI_APPROVAL_MODE` | `default` | Wanda 扩展初始模式：`default`、`auto`、`plan`；交互/隔离差异见上文，不是 OS 沙箱 |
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

上游过载（503）与限流（429）会提示稍后重试或用 `/model` 切换模型；余额不足或需要付费（402）会提示检查余额或切换模型。均保留部分输出，不展示或记录远端错误原文，绝不自动重放失败的用户原 prompt。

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
- 选择不存在的命名 Bot 会失败，并提示 `wanda bot create <name>`（若存在旧版 `profiles/<name>` 则给出定向迁移步骤）。选择 Bot 与 `--` 前（`acp-proxy` 还以 `--exec` 为界）显式的 `--env-file` / `--env-file=` 选项、服务 `--all`（含 `gateway` / `service` 别名）及服务 `--label` 覆盖互斥。使用 `wanda -p writing skills proposals` 或 `wanda -p writing review list` 查看待审提案。history 的 `--` 后为字面检索词，如 `wanda -p writing history search -- --env-file`；代理也将 `--` 及之后的参数原样交给 `agy`，不再作为 Wanda 选项解析。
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

- 共享主人基座 `<WANDA_HOME>/shared/USER.md`：只读加载（硬上限 8 KiB，读取上限 64 KiB，未编辑的纯注释模板自动视为缺省、零 token 注入），在会话指令中排在 `BOT.md` 之前（`/btw` 等 `contextOnly` 旁路同样加载，但不注入花名册）。作用域规则：系统安全边界最高；`shared/USER.md` 提供跨分身全局默认背景与通用规则，`BOT.md` 定义该分身专属职责并可局部覆写角色语气与规则；`MEMORY.md` 仅为参考事实，绝不覆盖前者。可用 `SHARED_CONTEXT_ENABLED=false` 关闭。注意：`WANDA_HOME` 不应放在 `.config/wanda`、`.ssh` 等敏感路径下，否则共享基座会被安全策略关闭（`doctor` 会告警）。
- 跨 Bot 共享技能库 `<WANDA_HOME>/shared/skills/`：严格按 `bot > shared > knowledge` 优先级合并，高优先级同名（含不完整占位目录）绝不穿透回退；覆盖 `/skills`、读取、跨目录索引、只读 `audit`（校验共享树完整性并跳过按单 Bot 统计的 `never_used`/`stale` 误报）、`doctor` 依赖与安全检查，以及 Pi 后端逐项筛选挂载。只需将目标 `<WANDA_HOME>/shared` 纳入 `ALLOWED_CWD_ROOTS`，无需开放整个 `~/.wanda`。
- 动态花名册：若有 2 个及以上已配置 Bot，每次构建快照时自动聚合各 Bot 实际工作区 `BOT.md` 顶部 `summary:`（或首段摘要），生成最多 20 项 / 2 KiB 的只读名录并标出 `(current)`。截断时始终保留当前 Bot。单 Bot 下零字节静默；删除 Bot 后自动消失无墓碑残留。可用 `ROSTER_ENABLED=false` 独立关闭。

跨 Bot 通信（Relay / Mailbox）仍为独立后续任务，详见 [TODO.zh-CN.md](./TODO.zh-CN.md)。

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

从 v2.2.x 或更早版本升级到 v2.3.0 及以上版本时，若出现 `Incomplete release runtime: dist/ops/service.js`，说明旧安装器仍在检查已移动的内部模块。将 `<tag>` 替换为目标发布标签，任选一种方式恢复：

1. 已安装 pnpm 或 Corepack：运行 `wanda update --from-source --version <tag>`，仍只滚动重启升级前正在运行的 profile。
2. 无需 pnpm 的预构建包：先用 `wanda status --all` 记下正在运行的 profile。将目标标签的 `https://raw.githubusercontent.com/robbin/wanda/refs/tags/<tag>/install.sh`（不要用 `main`）下载到空目录，在该目录运行 `bash install.sh --update --version <tag>`。随后仅对原先运行的 profile 逐个执行 `wanda -p <name> restart`。若有已安装但刻意停用的 Bot，不要运行 `wanda restart --all`。

- macOS 默认 label 为 `com.wanda.service`，配置位于 `~/Library/LaunchAgents/<label>.plist`，日志位于 `~/Library/Logs/<label>.log`。请在已登录桌面用户的 GUI 会话中操作。
- Linux 默认 unit 为 `wanda.service`，配置位于 `~/.config/systemd/user/<unit>`。使用 `systemctl --user` 和 `journalctl --user`，不操作系统级服务；需要运行中的用户管理器和会话总线。退出登录后继续运行可能需要管理员为该用户启用 lingering；CLI 不自动修改此策略。
- 未选择 profile 时，`--label <name>` 为各命令指定服务名（首字符为字母或数字，其余限字母、数字、点、下划线、连字符，总长不超过 128）。Linux 可省略 `.service` 后缀。接管手工安装或旧版 `agy-telegram-bot` 服务时，请始终使用原 label，或先卸载旧服务再安装新服务。
- `--node /absolute/path/to/node` 指定可执行文件。自动解析符号链接，必要时尝试已知 fnm default 别名。Node < 24 或仍处于瞬态目录（`fnm_multishells`、`.cache`、`/tmp`、`/var/folders`）时拒绝安装。升级或删除 Node 版本后，先检查干跑结果，再重新安装以更新固定路径。
- `--env-file <path>` 在独立安装模式下默认为 `~/.wanda/.env`（源码目录运行时优先使用仓库内的 `.env`）；`--log-file <path>` 覆盖 macOS 日志路径（安装、读取日志和自检时须保持一致）。文件路径支持绝对路径、相对终端当前目录的路径及 `~/...`。`-n` / `--lines <n>` 默认 50，允许 1–1000。
- 在 macOS 上，`wanda logs` 只读取普通日志文件末尾最多 512 KiB，拒绝符号链接，返回行数可能少于请求值。日志超过 20 MiB 时，`wanda doctor` 会发出警告；两个命令都不会轮转或截断日志。
- 所有服务管理命令均支持 `--dry-run`：不写磁盘，不调用服务管理器或 journal。安装干跑仍校验构建与配置；doctor/install 可能执行指定 Node 的只读 `--version` 探测。doctor 干跑跳过所选后端探测，仅展示待执行的服务查询。

```sh
wanda install --label com.example.wanda --node /path/to/persistent/node --dry-run
wanda status --label com.example.wanda
```

`doctor` 是只读自检，构建前也能运行：检查指定 Node、当前 profile 所选 `agy >= 1.5.15`、`claude >= 2.1.346`、`codex >= 0.177.3` 或 `pi >= 1.8.0`、构建产物、dotenv 配置及权限、工作目录与状态文件隔离、已有状态文件权限，以及服务配置和运行状态。不创建工作目录，也不验证账号登录。存在 `[FAIL]` 时退出码为 1，仅有 `[OK]`/`[WARN]` 时为 0。服务未安装或未加载、文件权限过宽均作为警告，因此安装前也可自检。

除 `--dry-run` 外，`doctor` 会向 `https://api.telegram.org/` 发送不含凭据的 HEAD 请求，总超时为 5000 毫秒。HEAD 请求在当前 Node 进程中执行，沿用该进程的启动选项，不应用 Bot `.env` 中的 `NODE_OPTIONS`。后台服务、`wanda run` 和 `doctor` 都将 Node 的 Happy Eyeballs 单地址尝试超时下限设为 2000 毫秒，已有更大的默认值会保留。

密钥仅保留在 `.env`，通过 `--env-file=...` 引用，绝不嵌入服务配置。外部命令的输出和错误不原样展示：状态只显示摘要；结构化 Bot 日志可包含经过校验的网络或 HTTP／Telegram 错误码，不记录原始异常。对另起子进程执行的探测和服务管理命令，`childEnvironment()` 会排除密钥和 `NODE_OPTIONS`。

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
