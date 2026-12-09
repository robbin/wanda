# Wanda Agent Backend Step 1–2 设计契约

## 目标与范围

在保留 `agy acp` 行为的前提下，增加可插拔本地后端接口及 `pi >= 1.8.0 --mode rpc` 核心对话闭环。零新增 npm 依赖、零 LLM SDK；由本机 CLI 管理模型认证与调用。

Step 1：新建/恢复/只读列举会话、模型与思考档位、文本/图片、流式输出与工具状态、取消、三态 steer、原生 compact、隔离 Cron、配置与 doctor。

Step 2：极薄零依赖 Pi 扩展、Wanda MCP、审批/elicitation、只读 Review 和活跃会话 `/usage`，实现待验收。Pi 路径不借用 agy 偷代功能，不接入 Gemini frontend fallback；现有 agy 功能及 ACP 代理保持不变。

## 抽象层与能力矩阵

`src/backend/types.ts` 定义 `AgentBackend`、`BackendCapabilities`、`SteerResult`、`CompactResult` 和匹配 Pi `get_session_stats` 的 `SessionUsageStats`。

`AcpClient` 保留为兼容接口；旧 mock 可不提供 capabilities，SessionManager 按 agy 矩阵处理。`AcpRpcError` 是 `BackendRpcError` 的同一构造器导出，保留原消息、name、code/kind 与 `instanceof` 行为。

| 能力 | agy | Pi Step 2 |
| --- | --- | --- |
| kind | agy | pi |
| steer | 是（既有 prompt 路径） | 是 |
| followUp | 否 | 是（Pi 协议能力，暂无单独 UI） |
| permissionApproval / elicitation | 是 / 是 | 是 / 是（扩展 UI 桥接，异常 fail-closed） |
| compact | 是（`/compact` prompt） | 是（原生 RPC） |
| imageInput | 是 | 是 |
| sessionResume / sessionList | 是 / 是 | 是 / 是 |
| usageQuery | quota | session_stats（仅活跃会话累计用量，不是 quota） |
| providerFallback | 是 | 否 |

新增配置：`AGENT_BACKEND=agy`、`PI_BINARY=pi`、`PI_MODEL=`、`PI_THINKING=`、`PI_APPROVAL_MODE=default`。模型覆盖为 `provider/modelId`；切换按首个 `/` 拆分。thinking 可为空或 `off|minimal|low|medium|high|xhigh|max`；approval mode 为 `default|accept-edits|auto|plan`。

`PI_APPROVAL_MODE` 是 Wanda 扩展执行的工具审批策略，绝不传 `--approve`。Pi 原生工具与扩展仍具有启动用户的本机权限；工具钩子、目录隔离及 plan 均不是 OS 沙箱，不限制可信扩展自行执行的代码。

## Step 2：扩展、MCP 与审批

- 扩展源码为 `src/backend/pi-extension.ts`，构建产物为 `dist/backend/pi-extension.js`；普通 Pi RPC 进程用 `-e <Wanda extension>` 加载对应扩展（源码测试可加载 `.ts`，安装包使用相邻编译产物）。扩展极薄零依赖，不导入 LLM SDK，不替代 Agent loop，不禁用用户原有扩展或 `builtin:mcp`。Review 例外，见后文。
- 内部子进程环境变量 `WANDA_PI_APPROVAL_MODE` 传递已校验的审批模式，`WANDA_PI_ISOLATED=1` 标识 ephemeral 隔离任务。启动前清除父环境中同名变量与 `WANDA_PI_BRAIN_MCP`，再由 Wanda 按当前会话生成；它们不是用户 dotenv 配置项。
- 复用 `buildBrainMcp` 生成 `wanda-brain` 配置，经内部环境变量 `WANDA_PI_BRAIN_MCP` 传给扩展：JSON 对象包含 `command: string`、`args: string[]`、`env: Record<string, string>`；ACP 的 `{name,value}[]` 必须转为 Record，不可原样传递。扩展通过 Pi 原生 MCP 注册接口挂载，`exposure: "direct"`，不自己实现 MCP 客户端。配置 JSON 的 env 只含显式大脑设置，不塞任何密钥或整个父环境；`WANDA_MCP_ENABLED=false` 关闭挂载。
- 配置 JSON 的 env 不是 MCP 实际进程环境的完整白名单。本机 Pi 1.8 的 `runtime.js` 中 `createTransport` 仅传 env，未设置 `inheritEnv: false`；`pi-mcp` 的 `StdioTransport` 会合并 `process.env`。Wanda 启动 Pi 前先用 `sanitizeChildEnv` 移除 `TELEGRAM_BOT_TOKEN`、`TELEGRAM_ALLOWED_USER_IDS`、`GEMINI_FALLBACK_API_KEY`、`GEMINI_API_KEY`，原生 MCP 仍继承 Pi 已清理的环境。其他 provider 认证及用户扩展由 Pi 管理；不宣称 MCP 整体环境白名单，也不改变原生继承或认证行为。
- 仅非 ephemeral 会话显式加载 `<defaultCwd>/.agents/skills`（即配置 `DEFAULT_CWD`，不随当前会话 cwd 漂移）。除白名单、敏感/受保护状态路径与目录链校验外，递归有界预检整棵私有技能树：最多 4096 个节点（含根目录）、深度最多 16（根为 0），每个 `SKILL.md` 必须是 ≤128 KiB 的普通文件。任何内部符号链接、文件硬链接、特殊文件、敏感/状态路径、超预算或快照复核失败，均跳过整个可选技能目录，而非仅略过问题文件；缺失同样不加载。通过后仍传 `--skill <目录>`，Cron 临时会话不追加。预检与 Pi 重新打开路径之间不是跨进程原子操作，不能防同用户恶意替换；不改变 Pi 原生发现，也不宣称隔离全部本机技能。
- 模式通过内部扩展命令 `wanda-internal-mode` 切换；适配器映射 `/mode` 与偏好回放。内部命令从 `/commands`、Telegram 菜单和可转发原生命令列表隐藏；普通 `prompt` / `steer` 还须在发送前明确拒绝此命令，不仅靠菜单隐藏。仅受控的 `setConfigOption` 模式设置路径可发送它。

交互会话的免审只读集合包括原生 `read/grep/find/ls`、QuickJS 沙箱/工具发现 `codemode/tool_search`（无直接 FS/OS/网络权限，所有嵌套 `tools.<name>()` 调用仍会重新进入 `tool_call` 逐项校验）及 Pi MCP 精确全名 `mcp__wanda_brain__memory_read`、`mcp__wanda_brain__session_search`、`mcp__wanda_brain__knowledge_search`（Pi 将 `wanda-brain` 的 `-` 归一为 `_`，不按后缀宽松匹配）。`mcp__wanda_brain__memory_write` 与未知工具不属只读。

| 模式 | 只读与 `codemode`/`tool_search` | `wanda-brain` `memory_write` | 普通 `write`/`edit` | 普通 `bash` | 敏感写入（含直接改 `MEMORY.md`）/ 破坏性或敏感 `bash` | 未知工具 |
| --- | --- | --- | --- | --- | --- | --- |
| `default` | 放行 | 放行 | 放行 | 放行 | 仅单次审批 | 审批 |
| `accept-edits` | 放行 | 仅单次审批 | 放行 | 审批 | 仅单次审批 | 审批 |
| `auto` | 放行 | 放行 | 放行 | 放行 | 放行 | 放行 |
| `plan` | 放行（嵌套变更仍拒绝） | 拒绝 | 拒绝 | 拒绝 | 拒绝 | 拒绝 |

审批卡片提供 `allow_once`、`deny`，适用工具可另选 `allow_session`；会话授权按工具名放行，覆盖该工具后续不同参数，须审慎选择。`accept-edits` 下的 `memory_write` 与敏感写入/敏感命令仅允许单次批准，不提供会话授权。模式切换（含重选同一模式）、会话开始/关闭清除临时授权，旧审批不能注入新授权。扩展以 `'[WANDA_APPROVAL] ' + JSON.stringify({ toolName, summary })` 作为 `select` 标题标识审批；`summary` 仅接受 `command`、`path`、`file_path`、`cwd`、`url` 白名单中的自有字符串字段，不调用 getter，不序列化对象或继承字段。卡片只显示有界清洗脱敏摘要，不携带文件正文或任意原始输入；敏感/含糊字段宁可整段遮蔽，脱敏仍不是任意密钥检测保证。

隔离任务优先应用更严策略：`full` 映射 `auto`；最终模式为 `auto` 时放行工具，其余模式全部拒绝，包含 `read` 和上述只读 MCP，不能沿用交互只读豁免。所有隔离任务拒绝交互提问。任务定义审批仍独立存在，`preflight` 仍是显式授权的本地代码执行，不受工具模式伪装为沙箱。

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

`extension_ui_request` 经会话绑定透传已有 Telegram 审批与提问 UI：Wanda 工具审批映射 PermissionRequest，普通 `select/confirm/input/editor` 映射适用的 elicitation；回复按原请求 ID 回 `extension_ui_response`。只接受有效选项和合法响应，审批须显式肯定，不能把取消或任意文本当批准。请求 ID 按进程/会话隔离，重复、无处理器、超时、未知/无效交互、断连、取消或会话销毁均 fail-closed，取消挂起请求并拒绝迟到回复；通知/状态/widget/title/editor-text 等非阻塞 UI 不伪装成审批。隔离会话不向聊天泄漏待答问题。

## 状态与文件安全

- `state.json` 保持 version 1；`activeSessionBackend` 缺省解释为 agy。adopt 写当前后端；ensure 遇到不同后端清除旧绑定，显式恢复已知跨后端会话拒绝。
- `pi-sessions` 加入统一 protectedStatePaths，包括 canonical/lexical 别名与临时文件后缀。DEFAULT_CWD 在 mkdir 之前做隔离校验；KNOWLEDGE_ROOT 和出站文件同样不可指向此目录。
- 创建会话目录前验证目录链与叶节点非符号链接，目录权限 0700。遵循现有安全文件模块：允许经过已快照验证的系统祖先别名（如 macOS `/var`），拒绝直接父目录/叶节点链接替换。
- 只读扫描不启动 Pi，不递归子目录。文件须 O_NOFOLLOW、常规文件、nlink=1，打开前后校验 inode/目录身份和修改状态。
- 首行 header 上限 64 KiB，每文件最多读取 256 KiB、最多解释 128 条后续记录。名称/首条用户摘要先脱敏再截断至 120 字符；按 mtime 降序，重复 ID 视为歧义，不能恢复。查找严格等于 header.id，不使用前缀或模糊新建。
- 扫描是有界元数据校验，不是整份大型会话日志的完整性审计；超出前缀部分由 Pi 加载处理。扫描至 Pi 重新按路径打开之间无法提供跨进程原子 no-follow 保证，依靠私有目录和握手 ID 校验；不宣称能防御同用户恶意进程持续替换文件。
- JSONL 按 LF 字节分帧，支持 CRLF；U+2028/U+2029 不作分隔符，完整帧后严格解码 UTF-8。16 MiB 硬上限，截断末帧拒绝。不使用 readline。
- stderr 仅 drain；不新增日志事件，沿用闭环日志白名单。模型错误、握手错误不写原始内容。

## Step 2：无工具 Review 与用量

- `ReviewService` 按 `AGENT_BACKEND` 选择独立 runner。Pi 手动、自动 Review 均不启动 agy；共用已有有界历史输入、增量游标、互斥、待审提案与完整摘要批准流程，不直接写 `MEMORY.md`。`--dry-run` 仍会调用所选模型，只是不保存提案与游标。
- Pi Review 使用独立临时 cwd，参数为 `--mode rpc --no-session --no-tools --no-extensions --no-mcp --no-skills --no-prompt-templates --no-themes --no-context-files --no-approve`，严格禁用工具、扩展、技能、prompt templates、项目上下文、MCP 与动态发现；不挂 Wanda 扩展，也不能仅靠 `--no-tools` 而留下扩展/MCP 工具。提示词经 stdin 输入，不放 argv。模型/思考覆盖使用 `PI_MODEL` / `PI_THINKING`；工具调用或交互请求不能变成放行路径。
- Review 子进程环境采用显式最小白名单，保留 `HOME` 以复用 Pi 的 `auth.json` 登录态；不注入任意 provider API key、Telegram 凭据、fallback key、父进程扩展/MCP 配置或 `NODE_OPTIONS`。不复制凭据、不新建登录 profile。临时目录、资源禁用和最小环境是纵深防护，不代表同用户 OS 强隔离；认证仍由本机 Pi 管理。
- stdout/stderr、输出与时间均有界；异常只报安全分类，失败/取消/超时及正常退出都回收进程组，沿用 PID 启动指纹防复用。
- Pi `/usage` 只查询当前聊天/话题已加载的活跃会话 `get_session_stats`，不偷偷创建或恢复会话、不启动 agy、不花模型 token。展示累计 input/output/cacheRead/cacheWrite/total token 与估算费用；不是订阅配额、余额、剩余次数或预算承诺。无活跃会话明确提示，失败不回退 quota。
- 上下文占用独立取 `contextUsage` 或最后 assistant usage 与当前模型窗口；累计 `tokens.total` 绝不能用于上下文百分比。未知/null 显示未知，0 保持有效；压缩后独立刷新。

## UI 与运维

- `/compact`：agy 保持旧 prompt；Pi 仅空闲时原生 compact，按 locale 确认并展示可用的前后 token 数字；未知数字显示 `?`，不伪造压缩效果。
- Pi `/provider` 提示由 Pi 管理认证/provider，请使用 `/model` 选择 `provider/modelId`；不提供 Gemini API 回退按钮，不创建 fallback 进程。`/status` 明确显示 `agy` 或 `pi` 后端，Pi 进程池无单一 PID，不伪装成 agy 连接。
- `/model <关键词>` 多匹配仅展示匹配项，最多 20。无关键词且大列表时优先当前 provider，并保持当前模型可见；提示关键词过滤。callback 只绑定本次可见选项，沿用菜单 session/version/TTL 检查。
- `wanda doctor`、`doctor --all` 根据每个 profile 后端检查 agy >=1.5.15 或 Pi >=1.8.0；dry-run 仅报告对应计划，不启动 CLI 探针。

## 离线验收口径

`tests/fixture-pi.mjs` 通过注入 spawn 代替真实 Pi：零网络、零真实模型、零用户 profile 访问。

覆盖 JSONL 的分隔符/多字节/上限；版本与配置；安全扫描、损坏/不存在/ID 不一致恢复；并发池上限、临时会话、故障隔离、进程组与指纹；ACK/settled、文本/思考/工具/usage、错误分类、三态 steer、同 chunk started 竞态、原生 compact、UI 取消兜底；SessionManager 后端隔离、Cron 与 fallback 禁用；Telegram 大菜单/双语确认；doctor 单 profile 与 --all/dry-run。

Step 2 补充验收：`-e` 保留原扩展与 `builtin:mcp`；MCP Record env 与 direct 注册；整棵私有技能树 4096 节点/16 层/128 KiB SKILL.md 预检、内部链接/特殊文件/敏感路径及超预算整目录跳过、ephemeral 排除；四模式与隔离任务非 auto 含 read 全拒；内部模式命令隐藏且普通 prompt/steer 拒绝；审批/提问透传与超时、取消、重复 ID、迟到响应 fail-closed；Review 严格无工具/扩展/MCP/技能/上下文、最小 env 保留 HOME、不注入 API key、stdin prompt、进程清理；活跃会话 usage 与上下文独立、无会话不创建；双语 provider/model/status 和 agy 回归。

验收命令：`pnpm typecheck && pnpm build && pnpm test && git diff --check`。全部使用离线固件与临时目录，零网络、零真实模型、零用户 profile 访问；既有 agy 回归全部保留，并已通过本机 `pi 1.8.0` 实机协议、扩展加载、MCP `direct` 连接、私有技能发现与模式热切换冒烟验收。
