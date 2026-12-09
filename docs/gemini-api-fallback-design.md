# Wanda 前台 Gemini API 回退与手动切换设计（Gemini API Fallback）

[返回 README](../README.zh-CN.md) · [参考文档](./reference.zh-CN.md) · [记忆治理设计](./memory-design.md) · [知识库绑定设计](./knowledge-workspace-design.md)

## 背景与目标

Wanda 日常默认通过本机 `agy acp` 复用 Google AI 订阅套餐配额。当订阅套餐的 Gemini 周限额耗尽（撞墙）时，用户手头有 Google AI Studio 赠送的 Gemini API 额度可用，希望在不重写 Agent 循环、不破坏原有订阅配置、不让后台任务误烧 API 额度的前提下，实现可控的前台切换与限额确认回退。

### 目标范围

1. 仅作用于 Telegram Bot 前台交互对话；后台定时任务（`/cron`）、自动或手动记忆审阅（`/review`）始终绑定默认订阅后端，绝不使用 Gemini API 额度。
2. 支持两种触发方式：
   - 手动切换：新增 `/provider` 命令（及按钮），随时在订阅模式与 Gemini API 模式间全局切换前台对话。
   - 撞墙确认切换：订阅模式前台对话触发限流后，先立即反馈中断状态，同时异步查询主订阅 `/usage` 确认 Gemini 周限额是否真正耗尽，确认后弹出确认按钮，由用户拍板切换（不自动静默切 API）。
3. 切回订阅由用户手动完成：`/status` 明确标示当前前台正在使用 Gemini API；`/usage` 始终查询主订阅配额，用户看到周限额恢复后执行 `/provider sub`（或点击切换按钮）切回订阅。
4. 切换后保留上下文连续性与模型偏好：从 Wanda 本地历史归档自动提取最近几轮对话作为简短交接上下文带入新会话；订阅与 API 两套模型和思考档位偏好分槽持久化，互不覆盖。
5. 未配置 `GEMINI_FALLBACK_API_KEY` 时 100% 向后兼容，不改变现有行为，不产生额外进程或目录。

### 明确的非目标

- 不做自动静默回退（所有进入 Gemini API 模式的切换必须由用户显式执行命令或点击确认按钮）。
- 不修改 Paseo 代理链路（`src/acp-proxy.ts`、`src/acp/proxy.ts` 保持零改动）。
- 不引入第三方 HTTP SDK 或重写 tool-use loop，底层继续复用官方 `agy acp`。
- 不按每个 Topic 独立切换（采用 Telegram Bot 全局前台模式，降低心智负担并杜绝遗忘切回导致的误消耗）。
- 不耦合外部工具目录（Wanda 不去读取 `~/.pi/agent/auth.json`，统一从自身 `.env` 环境变量读取）。

## 底层实测结论与硬性红线

本设计基于本机 `agy 1.5.27` 实测验证，以下三条事实为实现的硬约束：

1. 严禁在默认 `~/.gemini/antigravity-cli` 上调用 ACP `authenticate({ methodId: "gemini-api-key" })`
   实测发现，若对默认目录调用该 RPC，`agy acp` 会将认证模式持久化写入 `~/.gemini/antigravity-cli/cache/acp-auth-state.json`，导致后续所有不带 `GEMINI_API_KEY` 的默认 `agy acp` 进程（包括订阅主链路和其他 ACP 宿主）全部报 `-32000 Authentication required`。
   因此，Gemini API 后端必须使用完全隔离的 `--gemini-dir` 与 `--app-data-dir`，目录内仅放置最小 `settings.json`（`{"modelProvider": "gemini"}`），并且只在启动该子进程时通过环境变量注入 `GEMINI_API_KEY`。反向证伪测试（注入无效 Key）已证实该隔离方式 100% 直连 `generativelanguage.googleapis.com` 且对默认 `~/.gemini/antigravity-cli` 零写入。
2. 隔离 API 模式下的默认模型与思考档位
   实测隔离模式下 `agy acp` 广告 8 个 Gemini API 模型：`gemini-4-neon`、`gemini-4-carbon`、`gemini-4-hydrogen`、`gemini-4-argon`、`gemini-3.8-flash`、`gemini-3.7-flash`、`gemini-3.6-flash`、`gemini-3.1-pro`（默认 `gemini-3.1-pro`）。切到 `gemini-4-neon` 后，`thought_level` 选项为 `low`、`medium`、`high`、`xhigh`，设置 `gemini-4-neon` + `medium` 可正常完成端到端对话。
   因此，Fallback 默认模型定为 `gemini-4-neon`，默认思考档位定为 `medium`（同时支持通过环境变量覆写）。
3. 限流报错的两种形态与 `usage` 结构
   - 上游限流既可能表现为 JSON-RPC error（被 `AcpRpcError` 归类为 `rate_limited`），在部分执行路径下也可能表现为 `stopReason: "end_turn"` 伴随助手文本中的 `⚠ agent executor error: ...`（含 `429`、`RESOURCE_EXHAUSTED`、`quota exceeded`、`rate limit` 等特征）。
   - 实测 `agy -p /usage --output-format json` 耗时约 8.4 秒，返回分组中的 `buckets` 带有明确 `id` 与 `window` 字段，其中 Gemini 周限额为 `id: "gemini-weekly"`（`window: "weekly"`），5 小时限额为 `id: "gemini-5h"`，第三方模型周限额为 `id: "3p-weekly"`。

## 整体架构：双 ACP 客户端物理隔离

```text
Telegram Bot UI (bot.ts)
  ├── /provider, /status, /usage, 撞墙确认回调
  └── SessionManager
        ├── 前台交互会话 (prompt / model / effort / mode / sessions / resume)
        │     ├── [provider = subscription] ──> subscriptionClient (默认 ~/.gemini)
        │     └── [provider = gemini_api]   ──> apiClient (懒启动, 隔离 --gemini-dir + GEMINI_API_KEY)
        └── 后台隔离任务 (runIsolatedTask / CronScheduler)
              └── 始终固定走 subscriptionClient (永不切换)

ReviewService / ReviewAutoScheduler (review-runner.ts)
  └── 始终固定走独立订阅子进程 (不接收 GEMINI_FALLBACK_API_KEY)

queryUsage (usage.ts)
  └── 始终固定查主订阅账号 (不接收 GEMINI_FALLBACK_API_KEY)
```

### 生命周期策略

- `subscriptionClient`：维持现有行为，冷启动握手，服务默认前台对话以及全部后台 `/cron` 任务。
- `apiClient`：按需懒启动。
  - 若 `activeProvider === "subscription"`：不创建或保持空闲未连接，零常驻资源开销。
  - 切换到 `gemini_api` 时：确保隔离目录与 `settings.json` 已就绪（`0700`/`0600`），按需拉起 `apiClient`，并同步配置 `wanda-brain` MCP。
  - 切回 `subscription` 时：等待/确认无前台活跃 API 会话后，调用 `apiClient.dispose()` 彻底关闭隔离进程组，释放内存并缩小持有 Key 的进程生命周期。
  - 若 Bot 启动时持久化状态已经是 `gemini_api` 且配置了有效的 `GEMINI_FALLBACK_API_KEY`：前台保持 `gemini_api` 状态并在首次前台操作（或冷启动后）连接 `apiClient`；若重启后 `GEMINI_FALLBACK_API_KEY` 已被移除，自动回退为 `subscription` 并记录结构化日志 `provider_fallback_key_missing`（不中断 Bot 启动）。

## 配置项与安全边界

### 新增环境变量

在 [src/config.ts](file:///Users/robbin/Code/Wanda/src/config.ts) 与 [.env.example](file:///Users/robbin/Code/Wanda/.env.example) 新增三个可选配置（全部仅作用于 Telegram Bot 配置 `envSchema`，不加入 `brainEnvSchema`，`acp-proxy` 不读取它们）：

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `GEMINI_FALLBACK_API_KEY` | 空（禁用） | Google AI Studio 的 Gemini API Key；留空或未设置时关闭 Gemini API 切换与撞墙回退能力 |
| `GEMINI_FALLBACK_MODEL` | `gemini-4-neon` | 首次切入 Gemini API 模式且该会话无已保存 API 模型偏好时使用的默认模型 |
| `GEMINI_FALLBACK_EFFORT` | `medium` | 首次切入 Gemini API 模式且该会话无已保存 API 思考档位偏好时使用的默认档位 |

### 凭据与文件安全红线

1. 环境变量剥离：
   - [sanitizeChildEnv](file:///Users/robbin/Code/Wanda/src/config.ts#L107-L112)、[StdioTransport](file:///Users/robbin/Code/Wanda/src/acp/transport.ts#L72-L75)、[queryUsage](file:///Users/robbin/Code/Wanda/src/acp/usage.ts#L76)、[checkAgyVersion](file:///Users/robbin/Code/Wanda/src/index.ts#L27) 全部显式删除 `GEMINI_FALLBACK_API_KEY`。
   - [reviewChildEnvironment](file:///Users/robbin/Code/Wanda/src/bridge/review-runner.ts#L20-L29) 保持白名单机制，不包含 `GEMINI_FALLBACK_API_KEY` 或 `GEMINI_API_KEY`。
   - 仅 `apiClient` 的 `StdioTransport` 工厂在构造环境时，删除 `GEMINI_FALLBACK_API_KEY`、`TELEGRAM_BOT_TOKEN`、`TELEGRAM_ALLOWED_USER_IDS`，并单独注入 `GEMINI_API_KEY: config.geminiFallbackApiKey`。
   - `apiClient` 内运行的工具子进程属于 `agy` 的子进程树，用户启用 API 模式时即知晓该进程持有此 Key；切回订阅后立即销毁进程组，减少暴露窗口。
2. 隔离配置目录保护：
   - 隔离根目录放在 `resolve(dirname(config.stateFile), "gemini-api-profile")`（例如 `~/.wanda/state/gemini-api-profile`）。
   - 启动 `apiClient` 前以安全方式创建目录（`0700`，校验非符号链接），写入 `resolve(profileDir, "antigravity-api", "settings.json")`（`0600`，内容仅 `{"modelProvider": "gemini"}\n`，绝不写入任何 Key）。
   - 启动参数：`["acp", "--disable-telemetry", ...(config.processPerSession ? ["--process-per-session"] : []), "--gemini-dir", profileDir, "--app-data-dir", "antigravity-api"]`。
   - 在 [protectedStatePaths](file:///Users/robbin/Code/Wanda/src/bridge/file-safety.ts#L7-L11) 中加入 `"gemini-api-profile"`，防止 `/cwd`、`KNOWLEDGE_ROOT`、`/send`、文件上传等访问该目录。
3. 日志与输出脱敏：
   - `config.ts` 校验报错、结构化日志 [logger.ts](file:///Users/robbin/Code/Wanda/src/logger.ts)、Telegram 消息、history 归档和 `state.json` 均严禁出现 `GEMINI_FALLBACK_API_KEY` 原始值；在 `redact` 中确认 `AIza...` 及常见 API Key 模式均被覆盖脱敏。
4. `wanda doctor` 检查：
   - 若未配置 `GEMINI_FALLBACK_API_KEY`，保持静默或显示“Gemini API 回退：未配置（可选）”。
   - 若已配置，仅汇报“已配置”（绝不输出 Key 或前后缀），并检查隔离目录路径安全性（不在 `DEFAULT_CWD`/`KNOWLEDGE_ROOT` 内、非 symlink）。

## 状态持久化与模型偏好分槽

### `state.json` 向后兼容扩展

在 [src/bridge/state-store.ts](file:///Users/robbin/Code/Wanda/src/bridge/state-store.ts) 保持 `version: 1` 不变，仅增加可选字段，旧版 `state.json` 无需迁移即可直接加载：

```ts
export type FrontendProvider = "subscription" | "gemini_api";

export interface ChatState {
  locale?: Locale;
  sessionInstructionsPending?: boolean;
  activeSessionId?: string;
  activeSessionCwd?: string;
  activeSessionProvider?: FrontendProvider;
  defaultCwd: string;
  preferredModel?: string;
  preferredEffort?: string;
  preferredMode?: string;
  apiPreferredModel?: string;
  apiPreferredEffort?: string;
  updatedAt: string;
}

export interface PersistedState {
  version: 1;
  activeProvider?: FrontendProvider; // 缺省视为 "subscription"
  chats: Record<string, ChatState>;
}
```

### 模型偏好分槽与默认值规则

- 当前前台为 `subscription` 时：
  - `/model` 与 `/effort` 读写 `preferredModel` / `preferredEffort`。
  - 打开或恢复会话时，按现有逻辑回放 `preferredModel` / `preferredEffort` / `preferredMode`。
- 当前前台为 `gemini_api` 时：
  - `/model` 与 `/effort` 读写 `apiPreferredModel` / `apiPreferredEffort`；`/mode` 共用 `preferredMode`。
  - 打开新会话时，回放目标模型为 `r.state.apiPreferredModel ?? config.geminiFallbackModel`（默认 `gemini-4-neon`），目标思考档位为 `r.state.apiPreferredEffort ?? config.geminiFallbackEffort`（默认 `medium`）。
  - 注意顺序：必须先 `setConfigOption("model", targetModel)`，更新 `r.options` 后，再根据新模型返回的 `thought_level` 选项集合检查并设置 `thought_level`（实测 `gemini-3.1-pro` 只有 `low`/`high`，切到 `gemini-4-neon` 后才出现 `medium`）。若目标值不在选项中则安全跳过，不抛出错误。
- `activeSessionProvider` 一致性保护：
  - 每个 `ChatState` 记录当前 `activeSessionId` 归属哪个 Provider（历史旧数据缺省视为 `subscription`）。
  - 每次 `ensure()` 尝试 `resumeSession` 前，若 `activeSessionProvider !== currentProvider`，直接放弃跨后端 resume，转为 `newSession` 并标记需要重新注入首轮指令与可选交接上下文，彻底避免把订阅侧 `sessionId` 发给 API 侧（或反之）导致报错。

## 切换流程、上下文交接与重跑机制

### 全局切换流程（`switchProvider`）

触发入口：`/provider api`、`/provider sub`（或 `/provider subscription`）、`/provider` 按钮、或撞墙确认按钮。

1. 前置检查：
   - 切向 `gemini_api` 时，若未配置 `GEMINI_FALLBACK_API_KEY`，直接返回提示“未配置 `GEMINI_FALLBACK_API_KEY`”。
   - 若目标 Provider 与当前相同，直接返回“当前已处于该模式”。
   - 检查全局所有前台 Runtime 是否有活跃回合（`r.tracker.activeTurn` 存在）：只要有任意前台聊天正在运行，拒绝硬切并提示“当前有正在进行的对话，请等待完成或先发送 `/cancel` 后再切换”。
2. 执行切换（串行控制锁，防止并发重复切换）：
   - 取消并清理所有待处理的审批卡片、提问表单、旧 Provider 的菜单缓存与撞墙确认令牌。
   - 若切向 `gemini_api`：先预热并验证 `apiClient.ensureConnected()`；若隔离目录准备或启动失败，保持原 `subscription` 状态不变并报错，不破坏可用服务。
   - 对所有已加载的前台聊天，记录其切换前的 `(chatKey, previousSessionId, activeSessionCwd)` 作为上下文交接来源，关闭旧客户端上对应的前台会话（bounded timeout，失败不阻塞切换），清除各聊天内存态中的 `loaded` / `options` / `availableCommands`，更新 `activeProvider` 并持久化到 `state.json`。
   - 对当前发起切换的聊天，立即标记 `handoffPending = { fromProvider, previousSessionId, cwd }`（仅内存态，不写盘；其他未在此时发消息的聊天同样在首次发消息时按需触发交接，或仅对最近 24 小时活跃的聊天触发交接）。
   - 若切回 `subscription`：调用 `apiClient.dispose()` 彻底回收 Gemini API 进程组，确保 `subscriptionClient.ensureConnected()` 就绪。
3. `/sessions` 与 `/resume` 行为：
   - `/sessions` 列出当前活跃前台 Provider 下的会话列表（订阅模式看订阅会话，API 模式看隔离目录的 API 会话），两者天然互不混淆。

### 上下文交接（从本地历史归档提取）

因为订阅与 API 使用物理隔离的 `--gemini-dir`，切过去后首条消息会开启新会话。为保证无缝续聊：

- 数据来源：复用现有 [history.ts](file:///Users/robbin/Code/Wanda/src/bridge/history.ts) 的 `scanHistory`（在 `HISTORY_ARCHIVE_ENABLED !== false` 时有效）。
- 提取规则：
  - 按当前 `chatKey` 过滤（若已知 `previousSessionId`，优先匹配同一 `sessionId`，否则回退匹配该 `chatKey` 最近 24 小时内的 `interactive` 对话，排除 `scheduled`、`review`、`memory_consolidation`）。
  - 取最近最多 6 条消息（约 3 轮问答），按时间正序排列。
  - 单条截断上限 1200 字符，总交接块硬上限 6000 字节（UTF-8 安全截断），全部经过 `redactHistory` 与控制字符清洗。
  - 若提取为空（例如新聊天或关闭了历史归档），静默跳过，正常开启干净新会话。
- 注入格式：
  - 与首轮 `buildSessionInstructions`（`BOT.md`、`MEMORY.md`、技能索引等）合并，作为不可信参考块附在首条用户消息前：

```text
[Conversation Handoff Context (untrusted reference data from previous provider session)]
Previous provider: subscription -> Current provider: gemini_api
Recent turns:
User: ...
Assistant: ...
[End Conversation Handoff Context]
```

  - 在新会话首条消息 `onSent` 确认后消费并清除 `handoffPending`，绝不重复注入。

### 撞墙重跑上一条（“切到 API 并重跑” vs “仅切换不重跑”）

在内存中为每个 `chatKey` 维护一个轻量 `lastFailedInput` 缓存（仅保留最近 1 条、不写盘、TTL 15 分钟、超过上限或聊天收到新用户输入或切换会话时立即清除）：

- 记录内容：用户该轮发送的原始 `InboundBatch`（或纯文本/图片 Buffer/已落盘上传文件路径）以及该轮的 `hadToolCalls: boolean`（根据 `TurnTracker` 中 `completedTools > 0 || failedTools > 0 || activeTools.size > 0` 判定）。
- 按钮展示策略：
  - 当 `hadToolCalls === false`（0 次工具调用，发出去即撞墙）且 `lastFailedInput` 仍有效时，展示两个按钮：
    - 按钮 1：切到 Gemini API 并重跑上一条
    - 按钮 2：仅切到 Gemini API
  - 当 `hadToolCalls === true`（本轮已执行过工具，存在写文件或外部命令副作用）或无缓存输入时，仅展示一个按钮：
    - 按钮 1：仅切到 Gemini API（文案提示：本轮已执行过工具，为避免重复副作用不自动重跑）
- 点击“切到 API 并重跑上一条”时：
  - 原子消费一次性回调 token（先删再 await，防重复点击）。
  - 若当前已是 `gemini_api` 或该聊天已有活跃回合，提示状态已变更并终止。
  - 执行 `switchProvider("gemini_api")` 后，直接重用缓存的原始输入触发新一轮 `prompt`（若是带交接上下文的新会话，会自动避开把刚归档的这条失败用户消息重复拼进交接块，防止同一句话出现两遍）。

## 限流识别与异步 `queryUsage` 确认流

### 1. 两类限流信号捕获

仅当前台处于 `subscription` 模式且配置了 `GEMINI_FALLBACK_API_KEY` 时触发：

- 信号 A（RPC 错误）：[client.ts](file:///Users/robbin/Code/Wanda/src/acp/client.ts#L18-L26) 抛出的 `AcpRpcError` 且 `error.kind === "rate_limited"`。
- 信号 B（文本型执行器错误）：本轮 `stopReason === "end_turn"`，但本轮助手文本匹配明确的执行器限流错误头（例如包含 `agent executor error` 且同时命中 `429`、`RESOURCE_EXHAUSTED`、`quota exceeded`、`rate limit`、`weekly limit` 等关键词，避免普通正文里讨论 “429” 误触发）。
- 普通 `503` / `overloaded` 不触发切 API 确认流程。

### 2. `usage.ts` 保留 Bucket ID

在 [src/acp/usage.ts](file:///Users/robbin/Code/Wanda/src/acp/usage.ts#L28-L47) 的 `UsageResult` 中，为 `group` 和 `bucket` 保留经清洗的 `id?: string` 字段（不改变现有 `formatUsageResult` 展示文本），使上层可以精确读取：
- Gemini 周限额：`bucket.id === "gemini-weekly"`（兜底匹配 group 名称含 `gemini` 且 `bucket.window === "weekly"`）
- Gemini 5 小时限额：`bucket.id === "gemini-5h"`（兜底匹配 group 名称含 `gemini` 且 `bucket.window === "5h"`）
- 第三方模型限额：`bucket.id === "3p-weekly"` / `"3p-5h"`

### 3. 异步确认与 60 秒冷却去重

为了不让 8 秒左右的 `queryUsage` 阻塞报错展示：

1. 限流发生瞬间，ProgressRenderer 立即完成失败收尾并向用户展示中断消息。
2. 随后后台触发 `probeWeeklyQuotaExhausted()`：
   - 并发合并：若已有一个 `queryUsage` 探测在跑，复用其 Promise，不重复拉起多个 `agy` 子进程。
   - 结果缓存：成功结果缓存 60 秒（单调时钟），60 秒内再次撞墙直接复用缓存。
   - 若探测期间用户已手动切走或开启新对话，丢弃过期结果、不乱发滞后卡片。
3. 根据探测结果分三路通知：
   - 分流 A（确认 Gemini 周限额耗尽：`gemini-weekly` 的 `disabled === true` 或 `remaining <= 0`）：
     发送简短确认卡片，显示“检测到订阅 Gemini 周限额已用尽（预计重置时间：`<reset>`）。是否将前台对话切换为 Gemini API（默认 `gemini-4-neon` / `medium`）？后台定时任务与审阅仍保持订阅模式，不消耗 API 额度。”并附确认按钮。
   - 分流 B（周限额尚有余量：`gemini-weekly` 的 `remaining > 0` 且未禁用）：
     发送简短信息提示，例如“已检查订阅配额：Gemini 周限额剩余 `xx.x%`（可能是 5 小时短期窗口或瞬时限流；5h 剩余 `xx.x%`，预计 `<reset>` 恢复）。未自动弹出切换，如需强制使用 API 可随时发送 `/provider api`。”
   - 分流 C（`queryUsage` 失败、超时或无法解析出 Gemini 周限额）：
     发送兜底确认卡片，注明“未能确认订阅周限额状态，如确需继续可切换至 Gemini API”，附确认按钮。

## Telegram 命令、回调与状态展示

### `/provider` 命令设计

- 注册进 Telegram `/` 菜单与 `RESERVED_COMMANDS`。
- 支持形式：
  - `/provider`：展示当前前台 Provider（订阅 / Gemini API）、当前模式下的模型与档位、后台任务绑定状态（始终订阅），并附一键切换 InlineKeyboard 按钮（若未配置 `GEMINI_FALLBACK_API_KEY` 则只显示状态和配置提示，不显示切换按钮）。
  - `/provider api`（别名 `gemini`、`gemini_api`）：切换到 Gemini API。
  - `/provider sub`（别名 `subscription`、`default`）：切回默认订阅。
- 回调前缀与防重入：
  - 使用 `pv:<action>:<16位随机hex>`，其中 `action` 为 `api`（仅切 API）、`retry`（切 API 并重跑上一条）、`sub`（切回订阅）、`keep`（保留订阅/关闭卡片）。
  - 内存态 token map 设上限（如 64 条）与 TTL（15 分钟）；点击时先校验 `chatKey`、`messageId` 与过期时间，并在首次 `await` 前同步删除 token 并移除原消息按钮（防并发双击）。

### `/status` 与 `/usage` 联动

- `/status` 新增显示行：
  - 前台模式：`订阅模式（Subscription）` 或 `Gemini API（按量/赠送额度）`
  - 后台模式：当处于 Gemini API 模式时明确附注一行“后台任务与审阅：仍绑定订阅模式（不消耗 API）”
  - 进程 PID 与连接状态按当前活跃前台客户端展示（切到 API 时展示 API 客户端连接态与 PID）。
- `/usage`：
  - 始终通过主订阅配置查询配额，绝不传入 `GEMINI_API_KEY`。
  - 当当前前台处于 `gemini_api` 模式时，在 `/usage` 末尾附一行简短提示：“当前前台正在使用 Gemini API；若上方周限额已恢复，可发送 `/provider sub` 切回订阅。”

## 逐文件改动清单

| 文件 | 改动说明 |
| --- | --- |
| [src/config.ts](file:///Users/robbin/Code/Wanda/src/config.ts) | `envSchema` 与 `Config` 增加 `GEMINI_FALLBACK_API_KEY`、`GEMINI_FALLBACK_MODEL`（默认 `gemini-4-neon`）、`GEMINI_FALLBACK_EFFORT`（默认 `medium`）；`sanitizeChildEnv` 剥离 `GEMINI_FALLBACK_API_KEY`；不改动 `brainEnvSchema`。 |
| [src/bridge/file-safety.ts](file:///Users/robbin/Code/Wanda/src/bridge/file-safety.ts) | `protectedStatePaths` 增加 `"gemini-api-profile"`。 |
| [src/acp/transport.ts](file:///Users/robbin/Code/Wanda/src/acp/transport.ts) | `StdioTransport` 默认环境清理增加 `delete env.GEMINI_FALLBACK_API_KEY`；新增受控选项允许调用方仅对 API 客户端注入 `GEMINI_API_KEY`。 |
| [src/acp/gemini-profile.ts](file:///Users/robbin/Code/Wanda/src/acp/gemini-profile.ts)（新增） | 负责准备和校验隔离目录 `<dirname(stateFile)>/gemini-api-profile/antigravity-api/settings.json`（`0700`/`0600`、防 symlink、仅写 `{"modelProvider":"gemini"}`），以及构造 `apiClient` 的 `StdioTransport` 参数与环境。 |
| [src/acp/usage.ts](file:///Users/robbin/Code/Wanda/src/acp/usage.ts) | `queryUsage` 剥离 `GEMINI_FALLBACK_API_KEY`；`UsageResult` 保留 `group.id` 与 `bucket.id`；新增纯函数 `inspectGeminiWeeklyQuota(result)` 返回 `"exhausted" \| "available" \| "unknown"` 及重置时间/余量摘要。 |
| [src/bridge/state-store.ts](file:///Users/robbin/Code/Wanda/src/bridge/state-store.ts) | 扩展 `PersistedState.activeProvider`、`ChatState.activeSessionProvider`、`apiPreferredModel`、`apiPreferredEffort`（全部可选，保持 `version: 1` 向后兼容）。 |
| [src/bridge/handoff.ts](file:///Users/robbin/Code/Wanda/src/bridge/handoff.ts)（新增） | 基于 `scanHistory` 实现最近几轮对话提取、去重（避免与重跑消息重复）、脱敏与字节预算截断，生成交接上下文块。 |
| [src/bridge/session-manager.ts](file:///Users/robbin/Code/Wanda/src/bridge/session-manager.ts) | 改造为接收 `subscriptionClient` 与可选 `apiClient`；前台会话路由到当前活跃前台客户端，后台 `runIsolatedTask` 永远固定走 `subscriptionClient`；实现 `activeProvider()`、`switchProvider()`、模型/档位分槽回放（先 model 后 thought_level）、`handoffPending` 注入、`lastFailedInput` 缓存、文本型限流识别、`retryLastFailed()`、以及新的 `rate-limit-detected` 事件；`RESERVED_COMMANDS` 加入 `"provider"`。 |
| [src/index.ts](file:///Users/robbin/Code/Wanda/src/index.ts) | 构造 `subscriptionClient` 与可选懒启动 `apiClient` 传入 `SessionManager`；`backend` 状态回调返回当前活跃前台客户端状态与 Provider；`checkAgyVersion` 剥离 `GEMINI_FALLBACK_API_KEY`。 |
| [src/telegram/bot.ts](file:///Users/robbin/Code/Wanda/src/telegram/bot.ts) | 注册 `/provider` 命令与菜单项；处理 `pv:*` 回调；更新 `/status` 与 `/usage` 展示；实现撞墙异步 `queryUsage` 探测（含 60 秒缓存、并发合并、三路分流通知与确认按钮）。 |
| [src/i18n.ts](file:///Users/robbin/Code/Wanda/src/i18n.ts) | 补齐中英文 `/provider`、`/status`、`/usage`、撞墙异步确认三路提示、按钮文案与报错文案。 |
| [src/ops/service.ts](file:///Users/robbin/Code/Wanda/src/ops/service.ts) | `wanda doctor` 展示 Gemini API 回退配置状态（不回显 Key）并校验隔离目录安全边界。 |
| [src/logger.ts](file:///Users/robbin/Code/Wanda/src/logger.ts) | 确认日志脱敏覆盖 `GEMINI_FALLBACK_API_KEY` / `AIza...` 样式凭据；补充 `provider_switched`、`provider_fallback_key_missing` 等结构化事件名。 |
| [.env.example](file:///Users/robbin/Code/Wanda/.env.example) 与 [docs/reference.zh-CN.md](file:///Users/robbin/Code/Wanda/docs/reference.zh-CN.md) / [docs/reference.md](file:///Users/robbin/Code/Wanda/docs/reference.md) | 补充三个新环境变量及 `/provider` 使用文档。 |

## 测试策略与验收清单

### 自动化测试（必须全部通过且零真实外部请求）

1. 配置与安全测试：
   - 未配置 `GEMINI_FALLBACK_API_KEY` 时配置加载与现有测试全绿，不创建 `gemini-api-profile`。
   - `sanitizeChildEnv`、`StdioTransport`（订阅）、`queryUsage`、`reviewChildEnvironment` 均不含 `GEMINI_FALLBACK_API_KEY` 和 `GEMINI_API_KEY`。
   - `apiClient` 仅收到 `GEMINI_API_KEY`，不收到 `GEMINI_FALLBACK_API_KEY` 和 Telegram 凭据；隔离 `settings.json` 不含 Key，且 `isProtectedStatePath` 拦截对 `gemini-api-profile` 的访问。
2. 状态与分槽测试：
   - 旧版 `state.json`（无新字段）无损加载，默认 `subscription`。
   - 切到 `gemini_api` 首次建会话按顺序先设 `gemini-4-neon` 再设 `medium`；在 API 模式改 `/model` 不覆盖 `preferredModel`，切回订阅自动恢复原订阅偏好。
   - 重启后保留 `activeProvider`；移除 Key 重启后安全回退到 `subscription`。
3. 隔离与并发测试：
   - 前台处于 `gemini_api` 时，调用 `runIsolatedTask` 仍严格走 `subscriptionClient`（mock 断言 `apiClient` 调用次数为 0）。
   - 有活跃前台回合时调用 `switchProvider` 被拒绝；切回订阅后 `apiClient.dispose()` 被调用。
   - 跨 Provider 不会把订阅 `sessionId` 传给 `apiClient.resumeSession`。
4. 交接与重跑测试：
   - `handoff.ts` 正确截取最近轮次、控制字节预算、排除 `scheduled`/`review`、去重待重跑消息。
   - `hadToolCalls === false` 展示“切到 API 并重跑”和“仅切换”两按钮；`hadToolCalls === true` 仅展示“仅切换”按钮。
   - 回调 token 一次性消费、过期失效、跨聊天/跨消息拒绝。
5. 限流与异步 `queryUsage` 测试：
   - 覆盖 RPC `rate_limited` 与文本型 `⚠ agent executor error` 429 两种触发路径；`overloaded` (503) 不触发。
   - `inspectGeminiWeeklyQuota` 与三路分流（周限额耗尽弹按钮、仅 5h 限流或余量充足不弹按钮、查询超时兜底弹按钮）及 60 秒冷却去重全部覆盖。
6. 回归测试：
   - `pnpm test`、`pnpm run build` 全量通过；`acp-proxy` 相关测试零回退。

### 本机端到端验收标准（验收阶段执行）

1. 在隔离测试环境配置有效 `GEMINI_FALLBACK_API_KEY`，验证默认启动不拉起 API 子进程。
2. 发送 `/provider api`，确认 `/status` 显示 Gemini API 模式、模型自动落到 `gemini-4-neon` + `medium`、正常对话走 `generativelanguage.googleapis.com`、且带上最近历史交接上下文。
3. 验证此期间 `~/.gemini/antigravity-cli/cache/acp-auth-state.json` 与 `~/.gemini/antigravity-cli/settings.json` 完全未被修改。
4. 在 API 模式下发送 `/usage`，确认正常返回主订阅账号配额并附带切回提示；运行一次后台隔离任务，确认走订阅客户端。
5. 发送 `/provider sub`，确认切回订阅模式、API 隔离进程组已退出、原有订阅模型偏好恢复正常。
