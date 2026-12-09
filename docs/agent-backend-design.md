# Wanda Agent Backend Step 1 设计契约

## 目标与范围

在保留 `agy acp` 行为的前提下，增加可插拔本地后端接口及 `pi >= 1.8.0 --mode rpc` 核心对话闭环。零新增 npm 依赖、零 LLM SDK；由本机 CLI 管理模型认证与调用。

Step 1：新建/恢复/只读列举会话、模型与思考档位、文本/图片、流式输出与工具状态、取消、三态 steer、原生 compact、隔离 Cron、配置与 doctor。

Step 2：Pi 扩展挂载、Wanda MCP、审批/elicitation、Review 和 `/usage`。Step 1 不用 agy 偷代这些 Pi 功能；Pi 下相关 Telegram 入口提示尚未开放，自动 Review 不启动。现有 agy 功能不变。

## 抽象层与能力矩阵

`src/backend/types.ts` 定义 `AgentBackend`、`BackendCapabilities`、`SteerResult`、`CompactResult` 和匹配 Pi `get_session_stats` 的 `SessionUsageStats`。

`AcpClient` 保留为兼容接口；旧 mock 可不提供 capabilities，SessionManager 按 agy 矩阵处理。`AcpRpcError` 是 `BackendRpcError` 的同一构造器导出，保留原消息、name、code/kind 与 `instanceof` 行为。

| 能力 | agy | Pi Step 1 |
| --- | --- | --- |
| kind | agy | pi |
| steer | 是（既有 prompt 路径） | 是 |
| followUp | 否 | 是（Pi 协议能力，暂无单独 UI） |
| permissionApproval / elicitation | 是 / 是 | 否 / 否 |
| compact | 是（`/compact` prompt） | 是（原生 RPC） |
| imageInput | 是 | 是 |
| sessionResume / sessionList | 是 / 是 | 是 / 是 |
| usageQuery | quota | session_stats（保留 Step 2 API） |
| providerFallback | 是 | 否 |

新增配置：`AGENT_BACKEND=agy`、`PI_BINARY=pi`、`PI_MODEL=`、`PI_THINKING=`、`PI_APPROVAL_MODE=default`。模型覆盖为 `provider/modelId`；切换按首个 `/` 拆分。thinking 可为空或 `off|minimal|low|medium|high|xhigh|max`；approval mode 为 `default|accept-edits|auto|plan`。

`PI_APPROVAL_MODE` 本阶段仅解析校验，不是已生效的审批或沙箱策略，绝不盲传 `--approve`。Pi 没有暴露 ACP 的 `mode` 选项，因此 Cron 的 `mode` 同样不能在本阶段强制执行审批/plan 策略。Pi 原生工具仍具有其启动用户的本机权限；Step 1 不能替代 OS 沙箱或审批扩展。

## Pi 进程与会话生命周期

- 按 sessionId 维护进程池，上限 32，启动中和回收中的进程也计入容量。不驱逐健康会话来腾空间；超限明确失败。
- 普通会话使用 `--mode rpc --session-dir <dirname(STATE_FILE)/pi-sessions>`；恢复增加 `--session <validatedFile>`。可选 model/thinking 参数仅用于新建会话；恢复保留原会话记录，聊天偏好由 SessionManager.replay 按需回放。
- Cron `newSession(..., { ephemeral: true })` 使用 `--no-session`，不写会话日志。
- 握手依次 `get_state → get_available_models → get_available_thinking_levels → get_commands`。恢复校验 get_state.sessionId；文件缺失、不安全、握手失败或 ID 不一致均拒绝，绝不空白新建。
- 命令元数据只接受合法名称，过滤 Wanda 保留命令；描述先脱敏再截断。
- 子进程 `detached: true`，环境统一 `sanitizeChildEnv`，不继承 Telegram 凭据与 Gemini fallback key。spawn 后立即采集 `(pid, startTime)`。
- 关闭先 end stdin，短暂等待退出，再 `stopProcessGroup(pid, { expectedStartTime })` 回收整组。恢复同一 ID 先等待已有关闭完成，避免重叠写同一日志。
- 单子进程崩溃、管道错误、协议错误或默认 RPC 超时只淘汰该进程；仅已成功注册的会话通知 `onDisconnect(reason, sessionId)`，握手失败只向创建/恢复调用者报错；无 ID 的通知只用于显式全池 reset/dispose。取消 watchdog 同样只回收 Pi 目标会话。
- 进程池没有单一 PID；`pid` 为 undefined。`connected` 表示池可接受操作，不承诺所有模型已认证；真正握手在会话创建/恢复时发生。

## 对话闭环与三态 steer

普通 prompt 的 ACK 不等于回合完成。`handled` 立即结束；`started` 保持 promise 至 `agent_settled`，不能用 `agent_end` 或 `turn_end` 提前结束自动重试/工具后续回合。

- `agent_settled.aborted` → cancelled。
- 最后 assistant `message_end.stopReason=error` 或 `auto_retry_end.success=false` → `BackendRpcError`。只保留 `rate_limited|overloaded|unknown`；不保存或透传原始错误体。
- 正常结束 → end_turn，usage 仅保留校验过的数值。
- text/thinking delta 映射现有 chunk；工具 start/end 映射 tool_call/update。`turn_end` 和 `agent_settled` 补齐未闭合工具的 cancelled 更新，避免 TurnTracker/AsyncOutputBuffer 卡死。
- message_end 的 input/output/cacheRead/cacheWrite 合计用于 context usage；窗口取当前模型。`get_session_stats.contextUsage` 用于显式查询和 compact 后刷新，不能把累计 tokens.total 当上下文占用。compact 优先使用刷新后的 tokens（含 0）；tokens 为 null 或查询失败时保留 compact 响应的 estimatedTokensAfter，供确认文案使用。

steer 使用 `prompt + streamingBehavior: "steer"`，绝不自动重发：

| 结果 | 判断 | 桥接动作 |
| --- | --- | --- |
| delivered / queued | 成功 ACK，已排队 | 原回合 steerCount +1，不新增悬挂 prompt |
| delivered / handled | 成功 ACK，扩展已处理 | 同上 |
| delivered / started | 原回合刚结束，ACK 新建回合 | 返回 rpcId/promise，登记新生命周期 |
| not_delivered | 写入前失败或显式 success:false | 明确提示未送达 |
| possibly_delivered | 已尝试写入，随后退出/断管/超时/无效 ACK | 提示先检查会话，不重复排队 |

started-steer 的事件短暂有界缓冲至下一个事件循环阶段，确保上层已登记新回合；覆盖 ACK、输出和 settled 同在一个 stdout chunk 的竞态。删除聊天的 generation 与 session epoch 阻止迟到 ACK 复活旧会话。

阻塞 extension UI (`select/confirm/input/editor`) 直接回 `cancelled:true`；通知/状态/widget/title/editor-text 类忽略。Step 1 不把未知交互变为自动批准。

## 状态与文件安全

- `state.json` 保持 version 1；`activeSessionBackend` 缺省解释为 agy。adopt 写当前后端；ensure 遇到不同后端清除旧绑定，显式恢复已知跨后端会话拒绝。
- `pi-sessions` 加入统一 protectedStatePaths，包括 canonical/lexical 别名与临时文件后缀。DEFAULT_CWD 在 mkdir 之前做隔离校验；KNOWLEDGE_ROOT 和出站文件同样不可指向此目录。
- 创建会话目录前验证目录链与叶节点非符号链接，目录权限 0700。遵循现有安全文件模块：允许经过已快照验证的系统祖先别名（如 macOS `/var`），拒绝直接父目录/叶节点链接替换。
- 只读扫描不启动 Pi，不递归子目录。文件须 O_NOFOLLOW、常规文件、nlink=1，打开前后校验 inode/目录身份和修改状态。
- 首行 header 上限 64 KiB，每文件最多读取 256 KiB、最多解释 128 条后续记录。名称/首条用户摘要先脱敏再截断至 120 字符；按 mtime 降序，重复 ID 视为歧义，不能恢复。查找严格等于 header.id，不使用前缀或模糊新建。
- 扫描是有界元数据校验，不是整份大型会话日志的完整性审计；超出前缀部分由 Pi 加载处理。扫描至 Pi 重新按路径打开之间无法提供跨进程原子 no-follow 保证，依靠私有目录和握手 ID 校验；不宣称能防御同用户恶意进程持续替换文件。
- JSONL 按 LF 字节分帧，支持 CRLF；U+2028/U+2029 不作分隔符，完整帧后严格解码 UTF-8。16 MiB 硬上限，截断末帧拒绝。不使用 readline。
- stderr 仅 drain；不新增日志事件，沿用闭环日志白名单。模型错误、握手错误不写原始内容。

## UI 与运维

- `/compact`：agy 保持旧 prompt；Pi 仅空闲时原生 compact，按 locale 确认并展示可用的前后 token 数字；未知数字显示 `?`，不伪造压缩效果。
- `/model <关键词>` 多匹配仅展示匹配项，最多 20。无关键词且大列表时优先当前 provider，并保持当前模型可见；提示关键词过滤。callback 只绑定本次可见选项，沿用菜单 session/version/TTL 检查。
- `wanda doctor`、`doctor --all` 根据每个 profile 后端检查 agy >=1.5.15 或 Pi >=1.8.0；dry-run 仅报告对应计划，不启动 CLI 探针。

## 离线验收口径

`tests/fixture-pi.mjs` 通过注入 spawn 代替真实 Pi：零网络、零真实模型、零用户 profile 访问。

覆盖 JSONL 的分隔符/多字节/上限；版本与配置；安全扫描、损坏/不存在/ID 不一致恢复；并发池上限、临时会话、故障隔离、进程组与指纹；ACK/settled、文本/思考/工具/usage、错误分类、三态 steer、同 chunk started 竞态、原生 compact、UI 取消兜底；SessionManager 后端隔离、Cron 与 fallback 禁用；Telegram 大菜单/双语确认；doctor 单 profile 与 --all/dry-run。

完成命令：`pnpm typecheck && pnpm build && pnpm test && git diff --check`。既有 agy 回归保留，不通过重写旧测试掩盖接口差异。
