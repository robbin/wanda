# Wanda 演进清单（TODO）

项目原名 `agy-telegram-bot`，已更名为 Wanda，并支持 `~/.wanda` 独立安装与无 `pnpm` 的 `wanda` CLI。

基于当前稳定的 `Telegram 私聊 <-> agy acp` 轻量桥接架构，逐步将其演进为轻量、可控、开源友好的个人 AI Bot。

设计原则：继续以官方 `agy acp` 作为底层 Agent 运行时，复用原生 Skills、MCP、沙箱、权限与多 Agent 编排能力；网关层保持轻量化，聚焦消息通道、简洁记忆、异步推送、容错与日常交互体验。

## P0：稳定性与核心体验补齐

- [x] 后台异步任务与 turn 外结果主动推送
  - 支持将后台长任务完成后的异步输出主动推送到 Telegram，避免必须用户再次发消息才能看到结果。
- [x] 文件与媒体反向回传（Agent -> Telegram）
  - 支持 Agent 将本机生成的产物直接发送到 Telegram，而不仅返回本地路径；按类型区分发送（图片用 `sendPhoto` 预览，文档/PDF 用 `sendDocument`，音频用 `sendAudio`）。
  - 严格复用路径白名单（`ALLOWED_CWD_ROOTS`）与敏感文件拦截，防止误发凭据或工作区外文件。
- [x] 上游不稳定容错与可选静默自动恢复
  - 引入可选的 SSE 静默自动恢复机制（默认关闭，避免误打断高思考强度下的合法长思考）：超过静默阈值后在安全门控通过时（无前台工具、无待审批、无待回答提问、无未完成后台任务）自动中断并带指数退避续接，不重放用户原话，零进展立即熔断。
  - 优化 503 服务过载等上游错误的提示与可观测性，区分“上游重试/过载”与“本地网关异常”，并评估在无副作用场景下提供快捷重试或切模型引导。
- [x] 原生斜杠命令与多 Agent 协作体验打磨
  - 端到端验证 `/swarm`、`/teamwork` 等通过 `available_commands_update` 公布的原生命令透传表现。
  - 优化多 Agent 协作时的纯文字状态摘要展示，避免刷屏或无反馈等待。

## P1：精简版个人 Bot 核心能力

- [x] 引用回复（Reply-to）与转发消息（Forward）上下文
  - 保留用户长按引用消息的原文以及转发消息的来源上下文，一并传给 Agent，贴合手机端日常聊天习惯。
- [x] 相册多图与连续短消息合批
  - 合并 Telegram 同一 `media_group_id` 的多张图片，并支持极短窗口内（如 1–2 秒）连发图文/短句的合并投递。
- [x] 部署与运维脚本
  - 补充 macOS `launchd` 与 Linux `systemd` 的安装、卸载、重启与自检（`doctor`）脚本，自动排查 Node 稳定路径、`agy` 版本、`.env` 权限、日志与服务运行状态。
- [x] Telegram 友好 Markdown 输出与表格自适应渲染
  - 将常见 Markdown（标题、粗斜体、删除线、引用块、安全链接、代码块与行内代码）渲染为 Telegram 原生 HTML，保留实体解析失败时的纯文本安全回退。
  - 针对 Telegram 不支持复杂 Markdown 表格的问题，按表格形态自动降级为单行紧凑列表、等宽代码块对齐或分组卡片列表，兼顾手机端窄屏阅读与 4096 字符安全分段。
- [x] 会话首轮通道协议注入与 `BOT.md` 规则加载
  - 新会话首条普通消息自动注入内置 Telegram 通道与 `[[send-file: ...]]` 文件回传协议，以及可选 `~/.agy-telegram-bot/BOT.md` 规则冻结快照；固定从配置默认目录加载，跨 `/cwd` 生效。
  - 原 `SOUL.md` 人设与行为规则统一收口到 `BOT.md`；32 KiB 上限，复用出站文件的路径白名单、敏感路径拦截与安全打开校验。显式 `/resume`、原生命令、`/compact` 和自动恢复续接不注入。
- [x] Telegram 私聊话题（Threaded Mode）
  - 零配置按 `chatId:threadId` 隔离私聊话题的会话、目录、偏好、输入合批、输出队列、菜单/审批/提问及进度/异步输出；主聊天兼容原键，状态保持 version 1，不做群组模式。
  - 新话题仅初始继承主聊天语言与模型/思考强度/模式，目录回到全局 `DEFAULT_CWD`；持久化与并发会话占用检查防止跨话题恢复串台。
  - `/topic` 新建/重命名/删除，支持 `getMe` 热刷新；`/status` 展示模式与线程。服务消息静默忽略，首轮协议与 `BOT.md` 独立注入，已删除话题停止交付且绝不回落主聊天，日志 `topic_not_found` 纳入安全白名单。
  - `/topic delete [force]` 先确认 Telegram 删除，再取消任务（force）、关闭 ACP、丢弃队列/菜单并原子删除状态条目；普通删除失败完整保留本地，话题已不存在则清理残留。空话题不创建状态文件，成功后不发额外通知，释放会话绑定供其他话题恢复。
  - 补齐离线隔离/互斥/删除止损、删除失败保留、空话题及延迟输入/输出清理测试和中英双语文档。
- [x] 轻量长期记忆与历史归档检索
  - 固定 `<DEFAULT_CWD>/MEMORY.md` 跨目录/话题共享，16 KiB 首轮冻结注入与温和截断、256 KiB 读取硬保护，清洗欺骗控制字符并声明参考数据边界；与 `BOT.md` 职责分离，`/memory` 本地只读查看容量与正文。
  - 默认按本地月份追加脱敏 `history/YYYY-MM.jsonl`，保留普通 URL、剥离回传指令，记录原始输入及完成/部分/异步回复，不写用户侧注入模板、斜杠命令和自动恢复；支持关闭新增，删除话题仍保留归档。
  - `/history` 本地关键词/受限正则检索、月份过滤、跨话题来源与邻域上下文预览；最多 24 文件/20 MiB、默认最近 8 条命中，零数据库依赖，不启动 ACP 或失效静默恢复。
  - 可配置上下文水位（默认 75%/90%，0 关闭），每档去重与回落重置；最终回复后发送「整理本次记忆」按钮，30 分钟有效、绑定会话/话题并原子校验空闲，再引导 `/compact` 或 `/new`。`/status` 不变。
  - 补齐安全边界、脱敏、检索预算、会话挂载、水位与按钮竞态离线测试及中英双语文档。
- [x] 技能自维护与轻量进化（Skill Manager）
  - 默认在启动阶段安全种下 `<DEFAULT_CWD>/.agents/skills/skill-manager/SKILL.md`，可通过 `AUTO_SEED_SKILL_MANAGER=false` 关闭；独占创建、不覆盖手改文件，拒绝符号链接、越界与敏感路径，失败只记 `skill_seed_failed`。
  - 明确 `BOT.md` 人设边界／`MEMORY.md` 事实偏好／技能可复用多步流程的分工，规范 frontmatter、复用准入与逐次确认；水位整理仅建议草案名称，不自动建技能，保存后提示 `/new`。
  - `/skills [name]` 双语本地只读查看，50 条列表、32 KiB 温和截断与 128 KiB 读取硬保护；不启动 ACP、不写状态、不失效恢复。跨 cwd 首轮仅注入 30 条／4 KiB 参考索引，默认目录仍原生发现，不注入正文。
  - 补齐落盘、解析、路径与 inode 竞态、预算、冻结快照及 Telegram 只读行为离线测试和双语文档。
- [x] 定时任务与主动触达（Cron / Heartbeat）
  - 零依赖 5 字段 Cron / IANA 时区、everyMinutes 与一次性 at；15 秒轮询、同分钟持久化去重、不补发休眠欠账、at 五分钟宽限，1–3 并发与 FIFO、防重入、取消及停机收尾。
  - `<DEFAULT_CWD>/schedules.json` 严格 schema、白名单及路径/符号链接/inode 防护，128 KiB / 50 项上限，原子启停；独立 `cron-state.json` 原子持久化，损坏只读降级且不覆盖，不改聊天 state.json version 1。
  - 临时 ACP 会话隔离执行，默认 full（底层 auto，优先 allow_once / 回退 allow_always）；其他模式拒绝审批，所有模式拒绝交互提问，超时/取消有界收尾并关闭会话，不接入普通会话恢复与异步输出。
  - `/cron` 与 show/approve/on/off/run/cancel 双语本地管理，不刷新待发输入；全局自动调度可暂停而保留手动操作。结果按目标聊天/话题有序投递 Markdown/表格/文件，删除话题绝不回落，成功正文以 scheduled 归档；Heartbeat 精确 [[NO_NOTIFY]] 自动静默、不归档，手动触发通知来源。
  - 首轮协议要求任务增改删前完整计划与逐次确认；补齐闭环日志/运维白名单、双语文档与离线安全、调度、隔离及 UI 测试。

- [x] 第一批代码审查安全与正确性加固（H1/H2/M4/M5/M7/M8/M9/M10/L1/L2）
  - 新增／修改任务必须通过 `/cron show <id>` 审阅完整脱敏定义，再用绑定聊天／消息／完整摘要的 10 分钟一次性按钮或 Telegram `/cron approve <id> <digest>` 携带完整 64 位 SHA-256 摘要确认；仅接受完整摘要相等，拒绝短前缀、缺少摘要及审阅后变更的定义；启用与手动运行不授权，损坏／不可写运行态拒绝授权，full 模式明确提示无人值守审批。
  - 统一状态保护路径、硬链接拒绝与分块读预算；上传校验完整父目录链，服务配置独占临时文件、fsync 与原子替换，转义引号脱敏。
  - at 完成绑定时间值，DST 回拨保留过去 3 小时全部槽（单任务最多 240），DOM/DOW 列表与步长组合中的星号通配符遵循 Vixie 语义；cron-state 立即回收孤儿 ID，读写统一 512 KiB 上限，保护窗超预算停止覆写而非静默裁剪。
  - session/new 发送前预留迟到清理名额，pending 与迟到记录合计最多 256 项，满载拒绝新请求、不淘汰旧记录；取消后全部迟到响应均关闭孤儿会话；后台工具状态独立于文本缓冲，512 项上限溢出后 fail-closed。
  - Telegram 全链路停机 signal、dispose 总截止 5 秒；出站每聊天 64／全局 512 项背压，丢弃 best-effort 中间态、拒绝普通溢出。七项组合反例均由离线回归覆盖。
  - 补齐双语授权 UI、闭环日志与离线安全／竞态／调度回归；零新增 npm 依赖。
- [x] Paseo / 通用 ACP 共享大脑代理（`dist/acp-proxy.js`）
  - 提供零 Telegram 依赖的透明 stdio ACP 代理入口（兼容官方 `agy` 的 `--version`、`-p /usage --output-format json` 与 `acp` 契约），可与 `better-paseo-antigravity-custom` 搭配，实现「共享大脑、独立会话」。
  - 拆分 `channel: "acp"` 通道指令：仅新会话首条普通消息注入 `BOT.md`、`MEMORY.md`、跨目录技能索引与历史检索指引，不含 Telegram 文件回传与 Cron 说明；`session/load`、斜杠命令与 `[System Auto-Recovery]` 跳过注入。
  - 支持双向脱敏写入共享 `history/YYYY-MM.jsonl`（默认 `chatKey: "paseo"`，取消／错误标为 `partial`）；子进程环境始终剔除 Telegram 凭据，代理日志严格走 `stderr`，退出及信号触发 POSIX 进程组回收。
  - 补齐 28 项离线回归测试及中英双语配置文档。

## P2：多场景扩展

- [ ] 记忆管理与历史检索升级（详见 [docs/memory-design.md](docs/memory-design.md)）
  - [x] Phase 1：Prompt 纪律升级（陈述句事实、三层保质期路由、临时故障断言边界、主动先查历史）、`AcpProxy` 补齐 `session/resume` 跟踪，以及 `history/YYYY-MM.jsonl` schema v2（稳定事件 ID、受信 `origin` 分类、协作式追加与残缺尾部诊断边界）。
  - [x] Phase 2：共用只读历史检索核心（四形态查询、稳定锚点滚动、消息时间窗、分桶 `scheduled` 降权）、`wanda history` CLI 与极薄只读 `wanda mcp`（含 `agy` 实机挂载门槛验证）。
  - [x] Phase 3：单一自由格式 `MEMORY.md` 协作式写入保护（`version` hash 乐观并发检查、精确唯一修改、16 KiB UTF-8 字节预算、原子替换、辅助安全扫描与单会话失败熔断）。
  - [x] Phase 4：通道无关的一次性人工复盘执行器（`wanda review` / Telegram 触发）与待审提案（Pending Proposal）审阅落盘闭环。
  - [ ] Phase 5（按实测数据可选）：派生 SQLite trigram 搜索缓存，以及在验证工具隔离后的自动定时复盘触发。
- [x] 技能自维护与学习闭环升级（吸收 Hermes 核心经验，守住 Wanda 轻量代理定位）
  - [x] Step 1：纠错优先原位修订既有技能（优先更新本次用过的技能 → 已有同类技能 → 最后才新建；任务做法纠正原位改旧句，不堆叠补充补丁、不重复写入 `MEMORY.md`；写入前查重；老安装内置 `skill-manager` 模板差异只读提示），并补齐双通道提示词与 MCP 工具定义的增长预算基线测试。
  - [x] Step 2：会话内技能沉淀入口（保留当前 `agy` 真实工具执行上下文，避免离线纯文字复盘编造步骤）、Telegram 显式指定技能调用（如 `/skills use`），以及技能目录变更后的单次轻量提示（不破坏平时 prompt cache、不必每次 `/new`）。
  - [x] Step 3：结构化技能提案与 Telegram 一键审批闭环（`wanda skills propose/proposals/show/approve/reject` CLI、`skill-proposals.json`＋`skills.lock` 协作并发保护与原子落盘、`[[skill-proposal: <id>]]` 自动推送双语 diff 卡片及一次性摘要绑定批准按钮、`skill-manager` v4 模板与 v1/v2/v3 旧版只读检测；零新增依赖或 MCP 工具，原有字节预算不变）。
  - 说明：暂不把技能提案塞进离线纯文字 `/review`，也不向 MCP 新增 `skills_list` / `skill_view` 工具，以守住工具 schema 体积预算。
- [x] 定时任务执行与投递解耦
  - 在 `cron-state.json`（version 1 向后兼容）中区分执行状态（`lastExecStatus`）与投递状态（`lastDeliveryStatus`），以 `lastRunId` 做状态 fencing，防止旧补发覆盖新一次执行状态。
  - 新增独立有界、受保护的 `cron-deliveries.json`（`0600`／`0700`、整文件 512 KiB FIFO 淘汰、单条清洗正文 64 KiB 上限、截断前保留 `[[send-file: ...]]` 列表、24 小时 TTL、损坏只读降级不覆写且不阻断实时执行与首次投递）。
  - 区分未发请求的 `pending`／`failed`（支持 60s／300s 最多 2 次受控自动重试，无重复提示）与已发起请求或重启中断的 `uncertain`（绝不静默自动重放）；新增 `/cron resend <id>`、`/cron discard <id>` 及绑定 `runId` 的一次性双语按钮，补发仅发送已保存结果、带可能重复提示、重校白名单与附件安全且绝不重跑 Agent 或重复归档。
- [ ] 多实例与多人格配置（Multi-profile）与跨 Bot 协同
  - 支持通过独立配置目录运行多个分工不同的 Bot 实例（各自隔离 `.env`、`BOT.md`、`MEMORY.md`、`state.json` 与默认工作目录），并支持统一 CLI 运维管理。
  - 支持多角色分身之间（含本机多实例与远端主机节点）的轻量消息投递与任务交接（Relay / Mailbox 信封协议），避免人工复制粘贴路由。
- [ ] 复杂表单交互支持
  - 补充 README 已知限制中的多字段复杂表单支持（URL、数值、布尔开关等）。

## P3：Bot 平台核心闭环与进阶能力

围绕 Wanda 轻量代理与极简依赖定位，补齐“记忆、定时、技能”三大核心能力的自转闭环，并扩展事件感知、长程状态与运行可观测性。

- [ ] 长期记忆与跨会话上下文闭环补齐
  - [x] 自动复盘触发：新增 opt-in 定期只读复盘调度（`REVIEW_AUTO_ENABLED=false`、`REVIEW_AUTO_INTERVAL_MINUTES=360`、`REVIEW_AUTO_MAX_RUNS_PER_DAY=4`），仅消费新增交互历史，无提案静默、每日配额保护、与人工 `/review run` 互斥，产出待审提案推送 Telegram 审批卡片，绝不自动写入 `MEMORY.md`；并在复盘 Prompt 增补过期／已完结阶段性条目的 `patch`／`remove` 清理纪律。
  - [ ] 中期工作记忆层：在短期月度归档（`history/`）与 16 KiB 长期事实（`MEMORY.md`）之间，结合后续持久任务状态评估独立活跃项目区（当前已先通过复盘过期条目清理规则优化 `MEMORY.md` 空间复用）。
  - [ ] 召回能力增强（按实测数据驱动）：已完成多词 `AND` 零命中自动回退为按命中词数排序的 `OR` 放宽匹配并标注 `relaxed: true`（覆盖 `session_search`、`wanda history` 与 Telegram `/history`）；后续按实测历史体量再评估会话级摘要索引或轻量本地语义召回。
- [x] 定时任务与主动触达增强
  - [x] 每任务持久状态本（Per-job KV / Cursor）：下次执行自动注入 KV；代码围栏外独占行 `[[cron-kv: {"set":{"cursor":"next"},"del":["old"]}]]` 更新当前任务，成功或静默才落盘；`/cron kv|kv-clear <id>` 本地查看／清空。每任务 64 键／16 KiB，整文件 256 KiB。
  - [x] 预执行确定性脚本与零成本过滤：`preflight` 配置白名单内脚本，退出码 2、空输出、`[[NO_NOTIFY]]` 或协议 `skip: true` 静默，不启动 ACP；`noAgent: true` 仅执行脚本。无 shell、最小环境、超时与输出上限；须审阅脚本及参数，不是 OS 沙箱，审批不绑定脚本内容。
  - [x] 定时结果的对话上下文衔接：回复 Telegram 播报可接续追问，`mirrorToSession: true` 将有界脱敏摘要带入目标会话下一轮；消息索引保留 7 天，镜像保留 24 小时／每聊天最多 3 条，只作不可信参考。
  - [x] 故障签名去重与配额退避：同签名自动告警 6 小时内合并；`/cron ack <id>` 确认静默当前故障，不停任务、不授权，成功／静默后清除事件。限流／过载按阶梯全局退避自动 Agent 任务，手动执行与纯脚本不受限。
  - [x] 任务间轻量串联：`contextFrom` 读取最多 5 个现存非自身任务的最近成功产出，只读参考，不触发上游或保证依赖顺序。
  - 落盘边界：`dirname(STATE_FILE)` 下 `cron-kv.json`／`cron-outputs.json`／`cron-broadcasts.json` 分别限 256／512／256 KiB，目录 0700、文件 0600，安全原子写入、损坏不覆写、状态路径禁止回传；KV／产出仍可能含敏感明文，不得存密钥，脚本 stdout／stderr 不写原始诊断日志。新增配置字段变更后须重新 show／approve，旧配置无新字段时保留原摘要。
- [x] 技能自进化生命周期补全
  - [x] 使用观测与衰减巡检：Telegram／ACP 按回合记录使用次数、显式调用、失败及活跃日期到独立受保护的 `skill-usage.json`（关闭归档仍可观测）；`wanda skills audit`／`/skills audit` 本地只读检查闲置、重叠、结构、断链与高摩擦，支持 `--quiet-if-clean` 输出 `[[NO_NOTIFY]]` 供已有调度使用，不新增巡检定时器。Telegram 完成回合按优先级与 30 分钟内存冷却轻提醒，用户点击才在空闲活跃会话起草。
  - [x] 变更快照与快速回滚账本：每次批准技能变更自动写入受保护的内容寻址账本 `dirname(STATE_FILE)/skill-ledger.json`（`0600`、1 MiB／100 条 FIFO 与孤儿 blob GC，共享 `skills.lock`），支持 `wanda skills history [name]`、`wanda skills rollback <entryId> <digest>` 与 Telegram `/skills history`／一次性摘要绑定回滚按钮（严格校验磁盘当前哈希，冲突拒回滚）。
  - [x] 配套脚本与参考资料纳入提案闭环：可选 `files` 支持同技能目录 `scripts/` 与 `references/`（最多 8 个输入变更、单文件新正文 ≤32 KiB），完整 diff／风险提示／执行位、整组冲突校验、多文件快照与回滚；单文件旧摘要兼容，多文件部分失败保留锁并要求人工核查。内置 skill-manager v5，原提示面预算不变。
- [ ] 事件驱动的外部感知（Event / Webhook Trigger）
  - 提供受控的本地事件触发入口（如 `wanda trigger` CLI、loopback HTTP webhook 或 Unix socket），补齐 Cron 之外的事件驱动能力（对接邮件到达、PR/CI 状态、本地目录变更、远端服务告警等）。
  - 支持基于规则的前置过滤、去重与节流，仅在满足条件时唤醒隔离会话处理或推送触达，不向公网裸奔暴露端口。
- [ ] 跨会话、跨重启的持久任务状态（Durable Tasks / Goals）
  - 维护极简、受保护的持久化跟进账本，承接跨越数小时至数天、不能被 `/new`、`/compact` 或重启打断的非周期性长期目标与待办。
  - 支持主会话创建/更新/关闭任务，允许 Heartbeat 巡检时按需检查进展并推进或提醒，完成后归档。
- [ ] 长期运行的可观测性与成本效果洞察
  - 沉淀本地轻量脱敏运行指标（按定时任务、通道 Telegram/Paseo、话题与技能维度记录执行次数、耗时、成功率与异常分类）。
  - 提供 `wanda cron runs <id>` 查看单个任务的近期执行轨迹，以及 `wanda insights` 输出周期汇总与系统健康度体检（异常任务、闲置技能、记忆容量与冲突提示）。

## 远期观察（暂不排期）

- [ ] 模型盲区凭据托管与细粒度权限策略（按需评估）：包括模型不可见明文的本地凭据库（Vault），以及在 `session/request_permission` 层基于工具/命令/路径规则的分级自动放行或拦截策略。
