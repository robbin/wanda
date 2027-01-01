# Wanda 通道与客户端接入指南

[English](./channels.md) | 简体中文 · [返回 README](../README.zh-CN.md) · [Paseo 接入指南](./paseo.zh-CN.md) · [详细参考手册](./reference.zh-CN.md) · [日常工作流指南](./usage-guide.zh-CN.md)

Wanda 把复杂度收敛在本地个人大脑（`~/.wanda/`）这一层，对外清晰区分两种工作模式：面向日常对话与主动触达的 Bot Mode，以及面向桌面重度协作与编辑器会话的 Agent Mode。两种模式各自提供开箱即用的原生入口，同时也为第三方通道和第三方客户端留好了标准化接入方式。

## 接入方式总览

| 工作模式 | 接入方式 | 适用通道 / 客户端 | 是否需要开发 | 核心能力与边界 |
| --- | --- | --- | --- | --- |
| Bot Mode（原生内置） | 内置 Telegram 网关 | Telegram 私聊与私聊话题（Threaded Mode） | 不需要（配置 `.env` 即用） | 完整网关能力：流式预览、多话题、Cron 与主动推送、一键审批与提问卡片、`/review`、`/skills`、`/note`、文件收发、卡死自愈 |
| Bot Mode（第三方扩展） | 无头 SDK（`wanda/core`） | 微信、QQ、飞书、企业微信、钉钉、Discord 等 | 需要（独立仓库编写通道适配层） | 复用完整会话、记忆、技能、历史、知识库、Review 与文件安全内核；接入方自管消息收发、审批交互与定时调度 |
| Agent Mode（原生支持） | Paseo 原生集成（`wanda paseo sync`） | Paseo 桌面端（`agy`、`pi`、`codex`、`claude`） | 不需要（一条命令自动配置） | 共享大脑注入、`wanda-brain` MCP、双向脱敏历史归档，保留 Paseo 原生界面与模型发现 |
| Agent Mode（第三方通用） | 标准 stdio ACP（`wanda acp-proxy`） | Zed 及任何支持自定义 stdio ACP 命令的客户端 | 不需要（纯配置接入） | 共享大脑注入、`wanda-brain` MCP、双向脱敏历史归档；权限交由宿主客户端处理；无 Cron 与主动推送 |
| Agent Mode（轻量工具） | 标准 stdio MCP 与 CLI（`wanda mcp`、`brain-context`、`history`） | Claude Code、Claude Desktop、Cursor 等 | 仅用 MCP 工具无需开发；全自动注入与归档需薄钩子 | 按需读写记忆、检索历史与调用知识库原语（配合钩子可实现完整共享大脑闭环） |

## 1. Bot Mode：消息通道与主动触达

Bot Mode 适合碎片化沟通、多话题并行、交互式确认卡片，以及无人值守的 Cron 定时巡检与主动推送。

### 原生支持：Telegram

Telegram 是 Wanda 内置的一等公民通道，无需任何开发。运行 `wanda init` 填入 `TELEGRAM_BOT_TOKEN` 和 `TELEGRAM_ALLOWED_USER_IDS`，再执行 `wanda install` 即可启用后台服务。

它完整覆盖 `agy`、`claude`、`codex`、`pi` 四个后端，并提供全套网关能力：流式进度刷新、Threaded Mode 多话题隔离、`/cron` 定时任务与主动播报、一键权限审批与提问表单、`/review` 与 `/skills` 审批及回滚卡片、零 Token `/note` 速记、以及安全的 `[[send-file: ...]]` / `/send` 文件回传。

### 第三方渠道扩展：基于 `wanda/core`

Wanda 不在本体内堆砌多平台聊天网关，也不做进程内渠道插件框架。如需接入微信、QQ、飞书、企业微信、钉钉、Discord 等其他消息平台，可在独立项目中直接引入无头核心入口 `wanda/core`：

```ts
import {
  loadCoreRuntimeConfig,
  createSessionClient,
  StateStore,
  SessionManager,
  ReviewService,
  knowledgeCapture,
  prepareOutboundFile,
  saveUpload,
  runGuardedRuntime,
  CORE_UPLOAD_DIR_NAME,
} from "wanda/core";
```

这条路径已经在真实场景中跑通：将 Wanda 作为 SDK 依赖，在独立仓库里基于 `wanda/core` 实现微信通道是完全可行的，无需分叉修改 Wanda 本体。

`wanda/core` 已经提供的核心能力：

- 运行时与配置原语：`loadCoreRuntimeConfig`、`resolveRuntimeBotRouting`、`runGuardedRuntime`、`RestartGuard`、`acquireInstanceLock`、`registerSecret` / `redactSecrets`。
- 会话与后端编排：`createSessionClient`、`StateStore`、`SessionManager`、`singleCardOptions`、`turnText` / `rawTurnText`、`encodeChatKey` / `parseChatKey`。
- 大脑资产与文件安全：`loadLongTermMemory`、`inspectMemoryHealth`、`listMemoryBackups`、`inspectMemoryBackup`、`queryHistory`、`ReviewService` / `autoReview`、`seedSkillManager`、`knowledgeCapture`、`saveUpload`、`prepareOutboundFile`、`extractOutboundFiles`。

可选的 Cron 接入：

- `SessionManagerOptions.cronTools` 默认是 `"none"`。启用 Brain MCP 后，宿主可显式传入 `cronTools: "readonly"` 挂载 `cron_list`，或用 `"full"` 增加 `cron_upsert`、`cron_delete`。须提供非空的投递白名单 `allowedIds: Set<number>`。创建任务时可用可信的 `cronDestination: { chatId, threadId? }` 指定默认目标，不从模型输出推断，也不传渠道凭据。`channelInstructions.includeCron` 只控制提示词，不授予权限。
- 共用类型为 `CronTools`、`CronToolName`、`CronToolOptions` 和 `CronDestination`。`agentBackend` 应与实际执行后端一致，以便正确推导默认模式。`cronEnabled` 表示是否开启自动调度，不授予写权限。
- `wanda/core` 导出 `CRON_LIST_TOOL`、`CRON_UPSERT_TOOL`、`CRON_DELETE_TOOL` 和 `runCronTool(options, name, args)`，对应类型为 `CronHostOptions`、`CronListInput`、`CronUpsertInput`、`CronDeleteInput`、`CronToolResult`。直接调用时使用 `allowedRoots`（会话选项名为 `allowedCwdRoots`）。该函数操作本地文件，不查询实时调度器。每次写入都要将 `cron_list` 返回的文件版本作为 `expectedVersion` 传入；遇到 `file_changed` 须重读并重新核对。
- 直接调用函数时，由宿主负责授权和确认。使用 `SessionManager` 时，渠道应展示审批事件中的实际任务定义，在 `default` 下仅接受单次决定。无人值守会话最多只能读取调度。Telegram 已显式挂载，Paseo 插件、`acp-proxy` 和独立的 `wanda mcp` 默认不挂载。挂载工具不会启动定时器或投递消息。

第三方渠道项目自行负责的部分：

- 平台侧传输层（消息收发、排版适配、媒体上传下载）。
- 构造 `SessionManager` 时显式传入自定义 `channel`、`channelInstructions` 与 `CORE_UPLOAD_DIR_NAME`，避免系统提示词里出现 Telegram 专属指令。
- 启用会话指令时，手动压缩成功或后端明确报告自动压缩完成后，`SessionManager` 会在下一条符合条件的消息中刷新完整 L0/L1 快照，包括自定义通道指令和压缩前整理写入的记忆。手动压缩请调用 `compact()`，通道适配器无需根据 token 用量推断压缩或自行重复添加前缀。
- 审批与提问交互承载，以及该通道自身的定时调度或投递重试逻辑。

渠道在流式输出或回合中断时使用 `turnText(turn, true)`，正常完成后使用 `turnText(turn)`。不要直接转发后端原始数据或序列化整个事件。最终发送前，对拼好的消息（包括渠道追加的文本）再调用一次 `redactSecrets` 兜底，然后再分块、编码和发送。

#### 表情反应与归档锚点（v3.5.0）

用 `parseAgentOutput(text)` 剥离代码围栏外独占一行的提案、文件和 `[[react: 🧧]]` 指令，以最后一个有效反应为准。`normalizeReactionEmoji(raw)` 现在默认接受任意单个标准 Unicode 表情，包括带肤色的表情和 ZWJ 组合。它通过 `normalizeStandardEmoji` 补齐缺失的表情样式选择符（如 `❤` → `❤️`）。`isStandardEmoji` 使用同一套校验规则，`MAX_REACTION_EMOJI_LENGTH` 为 32 个 UTF-16 代码单元。要沿用原来的 15 个表情，先定义 `const allowed = new Set(DEFAULT_REACTION_EMOJIS)`，再调用 `normalizeReactionEmoji(raw, allowed)` 或 `parseAgentOutput(text, { allowedReactions: allowed })`。

收到 `turn-end` 时调用 `resolveTurnReaction(parsed, turnReactionContext(turn, origin, outcome))`。正文取 `text`，纯文本渠道可展示 `displayText`。只有反应时，`displayText` 会提供表情，不把它加进正文。只有正常完成的交互回合才能带反应。文件请求、提案、权限拒绝、取消、输出截断或尝试追加输入都会阻止反应。纯反应要求没有工具调用，不可见控制字符不算正文。有实质正文时，成功完成的只读查询也可附带反应（`readOnlyTools === true`）。工具未结算、失败、取消或有副作用风险，以及启动其他 Agent 或写入大脑资产时，均不附带反应。

- `turn-end.archiveId` 是助手回复的归档锚点，`turn-end.userArchiveId` 是发起该回合的用户消息锚点。各自仅在对应记录成功追加后出现。向已有回合追加输入不会覆盖原用户锚点。这些值不是平台消息 ID。
- `queryHistory` 返回的月度归档（`history/YYYY-MM.jsonl`）助手消息可带 `reaction`、`reactionOnly: true` 和 `reactionTarget`。目标为发起回合的用户消息锚点，缺失时省略。纯反应的 `text` 保留完整表情，混合回复则保留正文。归档记录 Agent 选择的表情，不随平台降级而改变，也不代表投递成功。

#### 记录用户反应

如果助手回复有 `archiveId`，由渠道适配器将平台上的这条回复关联到该锚点。记录用户对这条回复的反应时，不要用 `userArchiveId`。使用 `HistoryOptions`（`defaultCwd`、`allowedRoots`、`stateFile` 和该配置的 `historyArchiveEnabled` 设置）调用以下 `wanda/core` 同步接口：

- `setHistoryReaction(options, { target: archiveId, emoji: "👍", chatKey })` 为该回复设置或替换用户反应，传入 `emoji: null` 即可清除。仅支持 `actor: "user"`（默认值），`chatKey` 可省略。检查返回的 `status`：`saved`、`disabled`、`invalid`、`locked` 或 `failed`。遇到锁冲突可稍后重试。
- `readHistoryReactions(options, [archiveId])` 返回 `{ reactions, unavailable }`，通过 `reactions[archiveId]?.user` 取值；省略目标列表可读取全部当前反应。`history/reactions.jsonl` 只追加，不进入月度索引。每个目标按追加顺序以最后一条完整有效记录为准。读取不创建文件。路径不安全、文件读取期间发生变化、不可读或超过 8 MiB 时，返回空结果并标记 `unavailable: true`。文件缺失或归档关闭时，返回空结果且 `unavailable: false`。可用 `parseReactionRecord(line)` 校验单条 v1 记录。

关于提交 PR：各平台的专属渠道代码建议保持在独立仓库中维护；如果你在扩展 Discord、飞书、微信等新通道时，发现 `wanda/core`（[`src/core-runtime.ts`](../src/core-runtime.ts)）存在通用接口缺口或需要修改 Wanda 源代码，欢迎直接提交聚焦通用能力的 Issue 或 PR 参与评审。

## 2. Agent Mode：桌面工作台、IDE 与第三方 ACP 客户端

Agent Mode 与 Bot Mode 共享同一份本地个人大脑（`shared/USER.md`、`BOT.md`、`MEMORY.md`、`memory/<topic>.md`、技能索引、`wanda-brain` MCP 与月度脱敏 `history/YYYY-MM.jsonl`），两边会话彼此独立，且桌面端完全不接触 Telegram 凭据。

### 原生支持：Paseo

Paseo 是 Wanda 一等支持的 Agent Mode 客户端。按不同后端装好对应插件后，只需一条命令即可自动完成所有 Bot 的 Provider 配置：

```sh
wanda paseo sync --all --install-plugin --reload
```

不同后端的推荐搭配：

- Google Antigravity（`agy`）Bot：推荐在 Paseo 安装 `better-paseo-antigravity` 插件，自动启用加固命名槽位（`better-paseo-antigravity-<bot>`）与套餐用量展示，底层走 `wanda -p <profile> acp-proxy acp ...`；若未安装该插件，`wanda paseo sync` 会自动降级配置 Paseo 原生 `"extends": "acp"`。
- Pi Agent（`pi`）、Codex（`codex`）与 Claude Code（`claude`）Bot：需要安装 `paseo-wanda-brain` 插件（在 Paseo 插件市场已上架，注册 ID 为 `robbin/wanda-brain`，同时也随 `~/.wanda/app/plugins/paseo-wanda-brain` 内置，传 `--install-plugin` 即可自动安装）。安装并执行 `wanda paseo sync` 后，Paseo 中的原生 Provider 就会自动配置就绪，会话打开时自动注入共享大脑，回合结束自动归档历史。
- Paseo 中的其他 Provider：`paseo-wanda-brain` 插件本身按 `~/.wanda/paseo-providers.json` 中的 Provider ID 映射工作，不限定后端类型。只要 Paseo 支持该 Provider 且允许 `appendSystemPrompt` 和 stdio `mcpServers`，手动添加映射即可复用任意 Wanda profile 的大脑。

完整步骤与手动 JSON 模板见 [Paseo 接入指南](./paseo.zh-CN.md)。

### 第三方 ACP 客户端（Zed 等）：基于 `wanda acp-proxy`

如果使用的不是 Paseo，而是 Zed 或其他支持标准 stdio ACP 命令的软件，无需写适配代码，直接把客户端的 ACP 启动命令指向 `wanda acp-proxy` 即可接入 Wanda 大脑。

场景 A：接入 `agy` Bot

```sh
wanda -p default acp-proxy acp --disable-telemetry --process-per-session
```

场景 B：任意 Bot（含 `agy`、`pi`、`codex`、`claude`）搭配外部可信 stdio ACP 适配器（如 `claude-agent-acp`、`codex-acp`）

```sh
# -p 选择提供大脑的 Wanda Bot；--exec 指定外部 stdio ACP 可执行程序
wanda -p writing acp-proxy --exec claude-agent-acp
wanda -p coding acp-proxy --exec codex-acp
wanda acp-proxy --env-file /absolute/path/to/brain.env --exec /path/to/adapter --stdio

# 直接通过 Node 运行时，把 -- 放在脚本前，避免 Node 24 提前扫描适配器参数里的 --env-file
node -- /path/to/.wanda/app/dist/acp-proxy.js --env-file /absolute/path/to/brain.env --exec /path/to/adapter
```

通过 `wanda acp-proxy` 接入时的边界说明：

- 你会获得：新会话首条普通消息自动注入共享大脑指令（`--exec` 模式下同时启用本地技能索引）、自动挂载 `wanda-brain` stdio MCP，以及双向脱敏历史归档（默认 `chatKey`：`agy` 模式为 `paseo`，`--exec` 模式为 `acp`，均可通过 `ACP_PROXY_SOURCE` 覆盖）。
- 两种模式下，代理成功转发手动 `/compact` 且收到无错误的 `stopReason: "end_turn"` 响应后，会在下一条普通消息中注入最新完整指令，并提示尚未告知的技能变更。该状态只保存在代理进程内，`session/load` 和 `session/resume` 本身不触发注入。
- 与 Bot Mode 的差别：权限请求原样透传给宿主客户端决定（不套用 Wanda 的 Telegram 审批门禁）；Cron 定时任务、主动推送、`/review` 与 `/skills` 审批卡片、`/note` 与会话卡死自愈留在 Bot Mode 这一侧。
- 环境隔离与防重入：`--exec` 模式下，选中的 profile 只提供大脑和运行时路由，外部适配器继承调用方客户端的环境（经 Wanda 清理），不会拿到 profile `.env` 里的额外私有变量；外部适配器需自行安装与认证。切勿在 Paseo 中给同一 Provider 同时叠加 `acp-proxy --exec` 和 `paseo-wanda-brain` 钩子，否则会重复注入与重复归档。

详细参数与协议细则见 [详细参考手册 · 外部 stdio ACP 适配器](./reference.zh-CN.md#外部-stdio-acp-适配器)。

### 非 ACP 本地工具：MCP 与 CLI 轻量接入

对于本身不走 ACP 的本地工具（如 Claude Code、Claude Desktop、Cursor 等）：

- 零代码挂载工具：将其 MCP 客户端指向 `wanda mcp`，显式传入大脑环境变量（`DEFAULT_CWD`、`ALLOWED_CWD_ROOTS`、`STATE_FILE` 及可选 `KNOWLEDGE_ROOT`；`wanda mcp` 不读取 `.env`，也不接受 `-p`）。可直接调用记忆、SQLite FTS5 历史检索和知识库五大原语，但不会自动注入首轮人设或归档对话。
- 钩子级完整接入：如果宿主工具支持生命周期钩子，只需在会话打开时调用 `wanda -p <profile> brain-context --cwd <cwd> --json`，在回合结束时调用 `wanda -p <profile> history append --stdin --json`（与 [`plugins/paseo-wanda-brain`](../plugins/paseo-wanda-brain/README.zh-CN.md) 采用同一套极薄协议）。

## 3. 快速选型参考

- 想要开箱即用的手机对话、多话题、Cron 定时任务、主动推送和一键审批卡片：直接用 Telegram（Bot Mode）。
- 想要接入微信、飞书、企业微信、钉钉、QQ、Discord 等其他聊天软件：基于 `wanda/core` 在独立仓库开发通道适配层。
- 想要在桌面端统一驾驭 `agy`、`pi`、`codex`、`claude` 四个后端并共享大脑：用 Paseo，一条 `wanda paseo sync --all --install-plugin --reload` 搞定。
- 想要在 Zed 或其他标准 ACP 客户端里零代码接入 Wanda 大脑：直接配置 `wanda acp-proxy`（`agy` 用 `acp`，外部适配器用 `--exec <adapter>`）。
- 只想在支持 MCP 的本地编辑器里读写记忆、搜历史和查知识库：直接挂载 `wanda mcp`。
