# Wanda 已完成里程碑（DONE）

[English](./DONE.md) | 简体中文 · [README](../README.zh-CN.md) · [产品设计哲学](./PHILOSOPHY.zh-CN.md) · [演进路线](./TODO.zh-CN.md)

本文档归档 Wanda 已完成交付的阶段性里程碑；接下来的待办规划见 [TODO.zh-CN.md](./TODO.zh-CN.md)。

项目原名 `agy-telegram-bot`，已更名为 Wanda，并支持 `~/.wanda` 独立安装与无 `pnpm` 的 `wanda` CLI。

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

- [x] 记忆管理与历史检索升级（Phase 1–4 已完成；可选 Phase 5 已移入远期观察，详见 [记忆架构指南](./memory-architecture.zh-CN.md)）
  - [x] Phase 1：Prompt 纪律升级（陈述句事实、三层保质期路由、临时故障断言边界、主动先查历史）、`AcpProxy` 补齐 `session/resume` 跟踪，以及 `history/YYYY-MM.jsonl` schema v2（稳定事件 ID、受信 `origin` 分类、协作式追加与残缺尾部诊断边界）。
  - [x] Phase 2：共用只读历史检索核心（四形态查询、稳定锚点滚动、消息时间窗、分桶 `scheduled` 降权）、`wanda history` CLI 与极薄只读 `wanda mcp`（含 `agy` 实机挂载门槛验证）。
  - [x] Phase 3：单一自由格式 `MEMORY.md` 协作式写入保护（`version` hash 乐观并发检查、精确唯一修改、16 KiB UTF-8 字节预算、原子替换、辅助安全扫描与单会话失败熔断）。
  - [x] Phase 4：通道无关的一次性人工复盘执行器（`wanda review` / Telegram 触发）与待审提案（Pending Proposal）审阅落盘闭环。
- [x] 技能自维护与学习闭环升级（吸收 Hermes 核心经验，守住 Wanda 轻量代理定位）
  - [x] Step 1：纠错优先原位修订既有技能（优先更新本次用过的技能 → 已有同类技能 → 最后才新建；任务做法纠正原位改旧句，不堆叠补充补丁、不重复写入 `MEMORY.md`；写入前查重；老安装内置 `skill-manager` 模板差异只读提示），并补齐双通道提示词与 MCP 工具定义的增长预算基线测试。
  - [x] Step 2：会话内技能沉淀入口（保留当前 `agy` 真实工具执行上下文，避免离线纯文字复盘编造步骤）、Telegram 显式指定技能调用（如 `/skills use`），以及技能目录变更后的单次轻量提示（不破坏平时 prompt cache、不必每次 `/new`）。
  - [x] Step 3：结构化技能提案与 Telegram 一键审批闭环（`wanda skills propose/proposals/show/approve/reject` CLI、`skill-proposals.json`＋`skills.lock` 协作并发保护与原子落盘、`[[skill-proposal: <id>]]` 自动推送双语 diff 卡片及一次性摘要绑定批准按钮、`skill-manager` v4 模板与 v1/v2/v3 旧版只读检测；零新增依赖或 MCP 工具，原有字节预算不变）。
  - 说明：暂不把技能提案塞进离线纯文字 `/review`，也不向 MCP 新增 `skills_list` / `skill_view` 工具，以守住工具 schema 体积预算。
- [x] 定时任务执行与投递解耦
  - 在 `cron-state.json`（version 1 向后兼容）中区分执行状态（`lastExecStatus`）与投递状态（`lastDeliveryStatus`），以 `lastRunId` 做状态 fencing，防止旧补发覆盖新一次执行状态。
  - 新增独立有界、受保护的 `cron-deliveries.json`（`0600`／`0700`、整文件 512 KiB FIFO 淘汰、单条清洗正文 64 KiB 上限、截断前保留 `[[send-file: ...]]` 列表、24 小时 TTL、损坏只读降级不覆写且不阻断实时执行与首次投递）。
  - 区分未发请求的 `pending`／`failed`（支持 60s／300s 最多 2 次受控自动重试，无重复提示）与已发起请求或重启中断的 `uncertain`（绝不静默自动重放）；新增 `/cron resend <id>`、`/cron discard <id>` 及绑定 `runId` 的一次性双语按钮，补发仅发送已保存结果、带可能重复提示、重校白名单与附件安全且绝不重跑 Agent 或重复归档。

## P3：三大闭环收口

已完成“记忆自动复盘、定时任务增强、技能自进化生命周期”三大核心闭环，以及知识库绑定与只读免审检索：

- [x] 记忆自动复盘与检索放宽回退
  - [x] 自动复盘触发：新增 opt-in 定期只读复盘调度（`REVIEW_AUTO_ENABLED=false`、`REVIEW_AUTO_INTERVAL_MINUTES=360`、`REVIEW_AUTO_MAX_RUNS_PER_DAY=4`），仅消费新增交互历史，无提案静默、每日配额保护、与人工 `/review run` 互斥，产出待审提案推送 Telegram 审批卡片，绝不自动写入 `MEMORY.md`；并在复盘 Prompt 增补过期／已完结阶段性条目的 `patch`／`remove` 清理纪律。
  - [x] 多词检索放宽回退：多词 `AND` 零命中自动回退为按命中词数排序的 `OR` 放宽匹配并标注 `relaxed: true`（覆盖 `session_search`、`wanda history` 与 Telegram `/history`）。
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
- [x] 脱敏、提案核验与文档口径加固（P3.5 收口）
  - [x] 两遍式学习型出口脱敏：`redactHistory` 在第一遍正则遮蔽时收集非平凡密钥明文（跳过短值、占位符与常见普通词），第二遍按长度降序字面量回扫，拦截模型在正文里换格式复述的裸露密钥。
  - [x] 技能修订防退化与脚本风险扩展：原位更新旧正文 ≥120 字符缩水超 25% 或 ≥20 非 ASCII 字符缩水超 25% 触发非阻断防退化预警；配套脚本扫描新增 `sensitive_path`（敏感凭据路径）与 `core_config_write`（核心配置写入）提示，保持旧 pending 提案摘要兼容。
  - [x] `/review` 事实引用核验与 Telegram 详情审批收紧：本地核验拟写入的 URL、路径与有意义数字／版本／日期并标注未在输入与原记忆中找到的条目（最多 6 项），原记忆 ≥200 字节且净删减超 20% 触发大比例删除预警；Telegram 单条待审提案直接展示完整 diff 卡片，多条列表移除盲目「全部批准」按钮并拒绝伪造批量批准回调（底层／CLI 批量批准接口保留）。
  - [x] 双语文档承诺口径校准：同步更新 `PHILOSOPHY`、`README` 与 `docs/reference` 中英文版本，明确历史归档范围、交互 `memory_write` 与离线 `/review` 的审批分工、同 OS 用户下进程隔离边界与自动复盘纵深防护口径。
- [x] 可选个人知识库绑定（`KNOWLEDGE_ROOT` 第一阶段）
  - [x] 配置与完全向下兼容：新增可选环境变量 `KNOWLEDGE_ROOT`（留空时 100% 沿用 `DEFAULT_CWD`，首轮字节零变化）；校验目录存在性、白名单、状态与敏感路径隔离、同目录归一化且绝不自动建目录，`wanda doctor` 同步校验。
  - [x] Bot 层外挂与 `/cwd reset`：新聊天、`/topic new` 与未指定 `job.cwd` 的 Cron 任务默认工作目录继续保持在 `DEFAULT_CWD`（避免日常杂活污染 Obsidian／Syncthing 知识库），`/cwd reset` 重置回 `DEFAULT_CWD` 并在 `/cwd`、`/status` 分别展示 `默认目录` 与 `知识库目录`；Bot 运行资产（`BOT.md`、`MEMORY.md`、`history/`、`schedules.json`）仍留在私有大脑目录。
  - [x] 双层技能只读协同、直达斜杠命令与 Paseo 去重：Telegram `/skills`、`/skills <name>`、`/skills use`、遥测统计、`/skills audit` 及跨目录技能索引统一覆盖 Bot 私有技能与 `<KNOWLEDGE_ROOT>/.agents/skills/`（同名以 Bot 优先、跳过 `_shared` 等辅助目录）；符合规则的技能自动注册进 Telegram `/` 补全菜单（`-` 映射为 `_`），支持直接 `/<技能名> [任务]` 一键调用并在引用回复时自动附带原消息上下文；Paseo `acp-proxy` 保留宿主 `cwd`，在知识库内不重复注入知识库技能，跨目录时按需提供索引；提案写入与回滚账本保持严格限定在 Bot 私有目录。
- [x] `wanda-brain` 只读免审批与知识库只读检索（`knowledge_search`）
  - [x] Telegram 交互会话精确 `allow_once` 放行：在 `SessionManager.permission()` 中对 `wanda-brain` 三个只读 MCP 工具（`memory_read`、`session_search`、`knowledge_search`）严格匹配 `call_mcp_tool` 元数据与 `args` 一致性后自动选择唯一 `allow_once`（绝不回退 `allow_always`）；`memory_write`、未配置对应功能、异名服务或字段异常一律 fail-closed 走审批卡片，`acp-proxy` 保持纯透传。
  - [x] `wanda-brain` MCP 新增 `knowledge_search`：仅在配置 `KNOWLEDGE_ROOT` 时经最小环境白名单（不含 `PATH` 与凭据）条件注册，四工具 `tools/list` 维持在 3500 bytes 预算内；底层支持可信绝对路径 `rg` 锚定词“路径 ∪ 正文”两步只读文件名预筛与有界 Node 降级，统一经过 `O_NOFOLLOW`、符号链接/硬链接/敏感路径防护、二进制早停与全量脱敏；支持 `scope`、`includeArchive`、`limit`、`sort: "relevance" | "recent"`、`updatedAt`、同 `mtime` 按路径／frontmatter 日期倒序兜底，以及 7 KiB 内联紧凑响应预算。

## P4：通用多角色底座与可插拔 Agent 后端

- [x] Multi-profile Step 1 基础架构（一 profile 一独立 Node 进程）
  - [x] 共享 `~/.wanda/app`，默认 profile 保持根级 `.env`、`state/`、`workspace/`；命名 profile 位于 `profiles/<name>/`，新目录 `0700`、`.env` `0600`，名称与保留名校验、符号链接拒绝和 `O_NOFOLLOW` 写入，不覆盖既有 profile。
  - [x] 独立 `launchd` / `systemd --user` 服务与日志、独立凭据／记忆／会话／审批／Cron／Gemini API profile，保留原单 Bot 服务名与源码 `.env` 优先级；同 OS 用户下不构成文件系统沙箱。
  - [x] `wanda profile create/list/remove`、全局 `-p` / `--profile` / `WANDA_PROFILE`，服务／前台／大脑 CLI／ACP 代理路由；MCP 不读 dotenv。删除确认与已安装服务门控，`--force` 先卸载，只删 profile 物理目录，不碰外部知识库。
  - [x] `status|start|stop|restart|doctor --all` 顺序编排、未安装服务跳过、失败继续与汇总；doctor 检测 Token 摘要重复、状态／工作区重叠、label 重复及异常目录项，共享 `KNOWLEDGE_ROOT` 合法放行；输出统一脱敏。
  - [x] `wanda update` 在更新前探测运行中 profile，更新后仅滚动重启这些 profile，支持 `--no-restart`；安装器完整保留 `profiles/`，补齐离线回归与双语文档。
- [x] Multi-profile Step 2：知识库技能子集与运维韧性
  - [x] `KNOWLEDGE_SKILLS` 留空零变化，`NONE` 或最多 50 项技能名白名单，仅过滤知识库技能；覆盖菜单、直达调用、跨目录索引、审计与状态摘要，doctor 缺失名称告警；不增加 MCP schema。目录关注交由 `BOT.md` 与 `knowledge_search scope`，不做 `DOMAIN_PATHS`。
  - [x] `wanda doctor --quiet-if-clean` 支持单 profile、`--all` 与别名；完整报告无 WARN/FAIL 且退出码 0 时才输出 `[[NO_NOTIFY]]`。
  - [x] 5 分钟内 3 次致命异常熔断，稳定 5 分钟清零；受保护原子状态、损坏不覆写、doctor/status 告警与人工恢复；launchd/systemd 重启策略对齐。
  - [x] `(pid, start_time)` 指纹覆盖子进程清理与协作锁，防 PID 复用误杀并保留孤儿 worker 回收；离线回归与双语文档同步。
- [x] 可插拔本地 Agent 后端抽象与 Pi Agent 适配（Step 1–2 已交付）
  - [x] 将现有 `AcpClient` 抽离为通用的本地 `AgentBackend` 接口，`agy` 保持默认实现与 100% 向后兼容，支持 per-profile 通过 `AGENT_BACKEND=agy|pi` 独立选择底层 Agent 与默认模型／思考档位（零 LLM SDK 依赖）。
  - [x] 显式声明后端能力矩阵（是否支持 `steer`、交互审批透传、`compact`、图片输入、原生会话恢复），原生 session ID 绑定后端不跨引擎混用；恢复失败明确提示，绝不静默降级为空白新会话；`steer` 区分三态（已送达／确认未送达可排队／可能已送达禁止重复排队），跳过未启动串行工具调用时补齐配对合成结果以维持上下文结构合法。
  - [x] 新增 `PiRpcClient` 适配本机 `pi --mode rpc`（JSONL 长驻子进程协议）：按会话／话题与隔离任务维护轻量 `pi` 子进程池，将事件流、图片块、`steer`/`follow_up`/`abort`、模型与思考档位切换、`compact` 及 `--session-dir` 会话恢复统一映射到 Wanda 接口。
  - [x] 大脑生态与私有技能发现：`-e` 追加极薄零依赖扩展，保留原扩展与 `builtin:mcp`；内部 `WANDA_PI_BRAIN_MCP` 使用 command/args/env Record，以 `exposure: "direct"` 注册；私有 `<defaultCwd>/.agents/skills` 整树有界预检（4096 节点/16 层、SKILL.md ≤128 KiB，内部链接/特殊文件/敏感或状态路径/超预算整目录跳过），仍传 `--skill` 目录，ephemeral 不追加，不传 `--approve`；不是跨进程原子防替换，不改变 Pi 原生发现。
  - [x] 审批与提问闭环：交互 default 放行已识别只读、`codemode`/`tool_search`、内置护栏的 `wanda-brain` `memory_write`、普通 `write`/`edit` 与非破坏性 `bash`，对敏感写入（含绕过直接改 `MEMORY.md`）、破坏性/敏感 `bash`（仅单次）及未知工具弹审批；accept-edits 对全部 `bash` 与 `memory_write`（仅单次）弹审批，auto 全放行，plan 仅只读与 `codemode`/`tool_search`（嵌套变更仍拒绝）。隔离任务 full→auto，非 auto 含 read 全拒；所有隔离任务拒绝提问。内部模式命令隐藏且普通 prompt/steer 明确拒绝，仅 setConfigOption 可发送；UI 透传且异常、取消、超时与迟到回复 fail-closed，不宣称 OS 沙箱。
  - [x] Review 与用量：Pi 严格禁用工具、扩展、MCP、技能、模板、上下文及动态发现，最小 env 保留 HOME/auth.json、不注入任意 API key，stdin prompt；复用待审提案闭环，不借 agy 代跑。`/usage` 仅活跃会话累计 token／估算费用，不是 quota，与上下文占用独立；`/provider` 提示 `/model`，`/status` 标明后端。
  - [x] 配置与验收：`AGENT_BACKEND`、`PI_BINARY`、`PI_MODEL`、`PI_THINKING`、`PI_APPROVAL_MODE`；doctor 按 profile 探测对应 CLI，离线固件（2739 项全绿）与本机 `pi 1.8.0` 实机冒烟验收通过，保留 agy 回归。MCP 配置 JSON 仅显式大脑设置、不塞密钥，原生 MCP 仍继承已清理的 Pi 环境。

## P5：运行底座与高频日常体验

- [x] 闲置会话进程自动休眠与按需唤醒（Idle Session Hibernation）
  - [x] 可配置活跃闲置回收：新增 `SESSION_IDLE_TIMEOUT_MINUTES`（默认 120 分钟，`0` 关闭，正值范围 `5–10080`），覆盖 `pi --mode rpc` 子进程池与 `agy` 会话进程（含 `AGY_PROCESS_PER_SESSION=true`）；仅累计系统运行期间的闲置时间，检测到合盖休眠或时钟跳变时跳过该段；纯只读 `/status`、`pi` 的 `/usage`、`/sessions` 与隔离 Cron 不唤醒也不重置计时，且引入 `readOnlyInFlight` 保证只读查询与 `switchProvider` 互斥。
  - [x] 严格安全门控与无损静默休眠：入队前后双重复核门控（无活跃回合、无待审批／待提问、无 `asyncOutput` 活跃工具或未 flush 缓冲、无活跃 stall recovery 链、无 `instructionsInFlight`、非停机／切换中）；完整保留持久化会话 ID、工作目录、后端／provider 归属及模型／思考强度／模式偏好与 `handoffPending`，关闭操作有界超时且强制 `resetOnTimeout: false`（绝不连坐触发 `agy` 全局重置），全程静默写 `session_hibernated` 日志、不发打扰通知，并在文档中诚实说明无法感知完全静默的 `agy` 原生后台子任务边界。
  - [x] 透明按需唤醒与状态展示：普通消息、图文文档、命令、`/skills draft`、技能推荐卡片与记忆整理卡片（含重启后直接触发场景）均自动按需恢复原会话并重放偏好，恢复失败显式报错且绝不静默新建空白会话；休眠态 `outboundBaseCwd` 仍保留同归属会话目录；中英文 `/status` 清晰标出运行中／休眠中状态并隐藏异后端遗留 cwd；补齐 2866 项离线全量回归与本机 `agy acp --process-per-session` 实测。
- [x] 繁忙态流畅控制与事件流运行时守卫
  - [x] 工具重复调用守卫（`TOOL_LOOP_GUARD_ENABLED=true`）：在事件流层通过纯观察者 `ToolLoopGuard` 覆盖前台回合、Cron、`/btw` 与 `/bg`，按 `toolCallId` 去重且仅保存规范化工具名与参数的 SHA-256 摘要；连续第 3 次相同调用注入换路提示（`pi` 走 `steer`、`agy` 走内部 prompt，不计入 `steerCount` 也不归档），第 5 次自动中止并发明确通知（隔离会话标记 `errorKind: "tool_loop"`），绝不误触发自动恢复。
  - [x] 压缩前记忆落盘提醒（Memory Flush）：自动恢复续接提示追加极薄落盘提醒；`/compact` 在 `agy` 与 `pi` 双后端执行前均自动先跑一轮极薄一次性前置提示（不归档、锁外等待同时禁止休眠，支持 `/compact --skip-flush`／`--no-flush` 跳过，全新会话自动跳过），若前置轮被取消、失败或循环中止则阻断后续压缩。
  - [x] 显式任务排队（`/queue`）：单聊天 10 条纯内存有界队列（支持 `list`/`del`/`clear`/`resume` 及内联按钮，只读查看不唤醒会话，空闲态直发）；正常回合完成后按 FIFO 自动出队，遇 `/cancel`、报错、断连或死循环中止保留队列并暂停（弹「继续下一条／清空队列」按钮，删空时自动取消暂停），`/new`、`/resume`、删话题或切 provider 时清空。
  - [x] 旁路快问（`/btw`）与轻量后台任务（`/bg`）：提炼共用临时会话执行器，跟随当前前台 provider、保留 Cron 原策略与有界并发上限且不干扰主回合与恢复链；`/btw` 为 120s 独立只读短会话（带 `BOT.md`、`MEMORY.md` 及当前会话近期轮次与进行中输出的有界 4 KiB 脱敏只读参考，不写入 `history/`），`/bg`（`BG_TIMEOUT_SECONDS=1200`）继承聊天权限模式并支持带 `[后台任务 #id]` 标识的独立审批与取消卡片，以 `origin: "background"` 归档并在完成后把脱敏结果和经校验的 `[[send-file: ...]]` 产物推回原聊天／话题。
- [x] 权限审批减负（双端共享策略、精简高危红线、会话临时放行与连续拒绝熔断）
  - [x] 抽离共享策略模块（`src/policy/permission-policy.ts`），新增 `PERMISSION_POLICY`（默认 `relaxed` 宽松，可选 `strict` 严格），在 `agy` 权限转发层与 `pi` 扩展拦截钩子保持一致行为，日常仍通过 `/mode` 切换（`default`／`accept-edits`／`auto`／`plan`）。
  - [x] 便利优先与高危红线口径：`relaxed` 下常规读写、普通命令（含全部 `git` 与日常开发命令及管道/通配符）、`wanda-brain` 读写及外部 MCP 自动以单次 `allow_once` 放行；破坏性删除、凭据读写（`.env*`/`.ssh/`/密钥/`auth.json`/钥匙串）、Bot 核心与状态文件直写（`BOT.md`/`MEMORY.md`/`state/`/`schedules.json`）、系统提权与管道盲跑脚本（`| sh`/`| bash`）以及畸形/伪造 MCP 仍强制单次人工确认并隐藏 `allow_always`；`plan` 模式下绝不自动放行写与执行。
  - [x] 会话级临时放行与连续拒绝熔断器：`agy` 审批卡片对非红线操作提供「本会话放行同类」按钮（内存态随 `/new`、切 `/mode` 或重启失效，且红线仍强制拦截）；同一会话连续 3 次被拒触发熔断（`pi` 在工具返回附硬停指令，`agy` 拒绝后中止本轮并推送提示，均不破坏 Prompt Cache）；`/status` 与文档透明标明其为防误操作护栏而非 OS 沙箱。
- [x] 通用知识库能力底座一期（Knowledge Toolkit Phase 1 & 2）
  - [x] 共享安全与解析底座（`src/bridge/knowledge/fs.ts`）：统一抽离根/父链校验、统一收件箱前缀校验 `validateInboxPrefixChain`、`rg` 探测与 Node 降级、原生流式 `TextDecoder` 读头 `readNote`（读头模式），以及支持跨行 code span、平衡括号与操作计数超时的线性 O(n) 链接解析器 `extractMarkdownLinks`；`knowledge_search` 无回归切换复用。
  - [x] 新增 3 个零业务目录假设的 `wanda-brain` MCP 工具（仅配置 `KNOWLEDGE_ROOT` 时挂载）：`knowledge_overview`（目录地图、近期动态及 >4 KiB 笔记标题、收件箱概况）、`knowledge_links`（`rg` 含百分号编码超集预筛 + 出链/反链/残留断链查询）、`knowledge_capture`（支持 `note` 防覆盖独占新建与 `append` 日聚合原子追加，跨 profile 共享收件箱协作锁、高危凭据拒写、安全 YAML tags 序列化与 3 次连续失败独立熔断）。
  - [x] 配置、权限、索引与直达速记：新增可选 `KNOWLEDGE_INBOX`（启动校验、同目录退化防错配、`wanda doctor` 父链巡检、MCP 透传）；AGY/Pi 双后端同步按挂载配置动态授权（`plan` 强拒 capture，`strict/default` 展示脱敏 `mode`/`title`/`contentLength` 审批摘要并隐藏正文）；跨目录技能索引在绑定 `KNOWLEDGE_ROOT` 时条件扩展至 12 KiB（未绑定维持 4 KiB 零变化）；Telegram 新增纯本地零 Token `/note [-a|--append] [标题 | ] <内容>`，支持长按选中引用 `quote.text` 优先捕获；3165 项全量回归通过。
- [x] 通用知识库能力底座二期（Knowledge Toolkit Phase 3 & 4）
  - [x] 纯结构健康检查工具 `knowledge_health`（`src/bridge/knowledge/health.ts`）：复用 `src/bridge/knowledge/fs.ts` 单趟只读扫描任意 Markdown / Obsidian 知识库的 5 类通用结构问题（全库建表校验、文件索引截断时标 `incomplete.broken_links` 防误报的 `broken_links`；豁免根指引与收件箱且命中预算或跳过超大/不可读笔记时标 `incomplete.orphans` 并置空防假孤立的 `orphans`；零依赖纯 TS 三态栈校验的 `frontmatter`；识别同步冲突/空文件/超限大文件的 `conflicts`；按最早修改时间排序的 `stale`），严守 6000ms / 10000 文件 / 12 MiB 读取 / 10 KiB 响应体预算且零写入。
  - [x] MCP、权限与首轮提示同步：`src/mcp/server.ts` 绑定 `KNOWLEDGE_ROOT` 时暴露全部 5 个 `knowledge_*` 工具（共 8 工具，schema 总计 < 6.5 KiB）；`src/policy/permission-policy.ts`、`src/bridge/session/interactions.ts` 与 `src/backend/pi/extension.ts` 共用 `src/policy/brain-tools.ts` 的只读工具定义，首轮提示位于 `src/bridge/session/instructions.ts`。
  - [x] L2 可选 Starter 技能模板、发行归档与文档：在 `templates/skills/` 沉淀 4 份可选模板（`knowledge-tasks`、`knowledge-contacts`、`knowledge-inbox-triage`、`relax`，默认不自动注入，首段声明优先遵循 `<KNOWLEDGE_ROOT>/AGENTS.md` 与知识库既有技能）；`scripts/package-release.mjs` 发行打包一并带入 `templates/skills/`；同步更新双语参考手册（含每周 `knowledge_health` + `[[NO_NOTIFY]]` 静默知识库园丁 Cron 范例）、使用指南与权限说明。
- [x] 技能外部命令依赖声明、`wanda doctor` `rg` 必检与检索提示微调
  - [x] `SKILL.md` 外部命令依赖解析与汇总（`src/bridge/skills/metadata.ts`、`src/bridge/skills/discovery.ts`）：新增 `parseSkillDependencies` 与只读 `collectSkillDependencies`，支持可选 frontmatter `requires`（行内数组、逗号列表、多行列表与 `requires.bins` 嵌套写法），严格校验纯命令名（拦截路径穿越与 shell 元字符，单技能上限 16 项），自动汇总 Bot 私有技能与受白名单约束的知识库技能并遵循 Bot 优先遮蔽规则。
  - [x] `wanda doctor` 静态可执行探测与 `rg` 必检（`src/commands/service/doctor.ts`、`src/commands/service/environment.ts`）：新增零子进程执行的 `findExecutableCommand` 静态文件探测；每次 `wanda doctor` 必检 `rg`（区分标准无 PATH 路径 `/opt/homebrew/bin`、`/usr/local/bin`、`/usr/bin` 与普通 `PATH` 命中，缺失或绑定 `KNOWLEDGE_ROOT` 且不在标准路径时给出 `[WARN]` 及平台安装建议），并按命令聚合巡检所有生效技能声明的外部 CLI 依赖与非法声明告警。
  - [x] `knowledge_search` 同义词／跨语言检索提示微调（`src/brain-tool-schemas.ts`）：在保持 6.5 KiB 工具 schema 预算和零向量依赖前提下，明确告知模型按空格执行精确词法 AND 匹配，结果稀疏或跨语言概念时应拆词分次检索。
- [x] 多 Bot 共享基座、`bots/` 目录重命名与动态花名册（v1.1.0 第一期）
  - [x] 将命名分身目录从 `~/.wanda/profiles/<name>/` 升级为 `~/.wanda/bots/<name>/`，CLI 主命令升级为 `wanda bot`（保留 `wanda profile` 别名），对旧版 `profiles/` 保持非破坏性告警并加入严格按服务文件类型解析的归属校验，防止误卸载或覆盖仍在运行的旧服务。
  - [x] 新增跨 Bot 共享基座 `~/.wanda/shared/USER.md`（只读、8 KiB 预算、纯注释启动模板零注入）与 `~/.wanda/shared/skills/`（`bot > shared > knowledge` 不穿透覆盖，Pi 挂载按实际 frontmatter 名称逐项校验遮蔽），并在 `wanda doctor` 加入共享基座只读体检。
  - [x] 动态生成只读活跃花名册（上限 2 KiB，按各 Bot `BOT.md` 首段自动摘要，单 Bot 零字节注入），让多角色分身天然感知彼此职责。
- [x] `/review` 防熵增升级、时间锚点与主人原话核验（v1.1.0 第二期）
  - [x] 确立轻量时间语义（`(as of YYYY-MM-DD)` 快照锚点与行尾 `· until YYYY-MM-DD` 有效期后缀）、指针优于抄录、退役／迁移实体联动 `batch` 清扫与禁止一次性验证码／回执流水沉淀的防熵增纪律。
  - [x] 新增零模型确定性过期清理：精确行偏移绑定（防代码块误删、支持 CRLF 全链路），与持久化待审模型提案双向协调覆盖／自动失效旧删除，拒绝按稳定内容身份永久抑制，版本变更或 7 天自然过期可基于最新记忆重提，且不消耗自动复盘单日模型配额。
  - [x] 新增双语非阻断核验预警 `assistantOnlyTokens`（区分主人原话与助手回复）与 `transientDataWarning`（先剥离 URL／路径并豁免普通政策说明、时间戳与 commit 哈希）。
- [x] 主题／项目记忆（`memory/<topic>.md`）三级渐进加载与改前原子轻备份（v1.1.0 第三期；[记忆架构指南](./memory-architecture.zh-CN.md)）
  - [x] 实现 L0（`shared/USER.md` + `BOT.md` + `MEMORY.md`）→ L1（`memory/` 极简索引，最多 32 条／2 KiB，无目录严格零额外字节）→ L2（按显式 `memory/<slug>.md` 提及 > 绑定 Telegram `threadId` > 绑定 `cwd` 按需预载最多 2 份、每份 8 KiB）的三级渐进加载；每份主题笔记享有独立 16 KiB 预算，支持 `locked: true`、只读权限锁及畸形／空锁值 fail-closed。
  - [x] 新增 `dirname(STATE_FILE)/memory-backups/` 受保护严格私有（`0700`）改前纯文本轻备份：采用临时文件 + `fsync` + 原子 `rename` + 目录 `fsync`（不吞真实 I/O 错误），备份后替换前二次复核目标版本与锁状态，按目标留存 10 份／全局上限 100 份，自动覆盖 `memory_write` 与 `/review` 审批落盘。
  - [x] MCP `memory_read`／`memory_write` 扩展可选 `topic`（保持三工具与 2,556 B schema 预算），CLI 新增 `wanda memory topics`、`wanda memory backups` 与带完整安全／预算预检预览的 `wanda memory restore [--yes]`；全量验证 3,215 项测试全绿。
- [x] 主题记忆写／改／删全闭环：`/review` 主题分流、主题过期清扫与轻量主动提议（v1.1.1）
  - [x] `/review` 扩展提案外层可选 `topic` 路由：严格白名单校验拦截 `operation.topic` 夹带、兼容旧版 v1.1.0 存储与摘要、锁定原有 frontmatter 字节完整性（仅允许正文编辑）、并在审批落盘时复用改前备份与 Telegram 双语 `reviewLocked` 提示。
  - [x] 零模型确定性 `· until YYYY-MM-DD` 过期清扫覆盖符合条件的未锁定 `memory/<topic>.md` 正文（完整保留 frontmatter 与首行标题文件级 `· until`，主题 slug 哈希化避免撞上凭据脱敏，按目标隔离覆盖／拒绝／失效，并将可选主题正文与过期提示严格纳入 24 KiB／128 KiB 预算且不向模型泄漏被排除主题）。
  - [x] 仅在存在有效 `[Topic Memory Index]` 时于头部附带单行主动提议引导（引导针对未锁定主题提出记入建议，无 `memory/` 时严格 0 字节增量）；全量验证 3,222 项测试全绿。
- [x] 多 Bot Paseo 一键接入：`wanda paseo` 同步 CLI 与引擎无关 `paseo-wanda-brain` 钩子插件（v1.3.0；[Paseo 接入指南](./paseo.zh-CN.md)）
  - [x] 新增 `wanda paseo status | sync | unlink`（支持 `--all`、`--dry-run`、`--mode auto|plugin|acp`、`--provider-id`、`--label`、`--install-plugin`、`--reload`、`--paseo-home`、`--json`），自动将 `agy` Bot 配到 `better-paseo-antigravity-<slug>` 动态槽位（未装插件时自动降级原生 `extends: "acp"`，统一带显式 `-p <profile>`），将 `pi` Bot 配为 `extends: "pi"` 并写入 `0600` 权限的 `~/.wanda/paseo-providers.json`。
  - [x] 加固双文件管理：协作锁、乐观锁原子写入、跨文件冲突拦截、按规范化 `paseoHome` 绑定的所有权记录（`managedProviders`，`unlink` 绝不误删手工 Provider 且重试自动清理孤立映射）、CLI 与插件统一 POSIX 权限信任边界（不改外部父目录权限）及写盘前全门禁检查。
  - [x] 新增内置极薄纯服务端钩子插件 `plugins/paseo-wanda-brain/`（含中英文 README 与 Overview、发行白名单打包及 CI 校验），直接委托主仓 `wanda brain-context` 与 `wanda history append`，具备最小 OS/运行时子进程环境变量白名单、内置保留 Provider 跳过、Pi 延迟 MCP 挂载、会话冻结 `defaultCwd` 防漂移与防符号链接替换、逐条消息撤销复验及跨月幂等去重（`history/.idempotency.json`）；通过 3,244 项主仓测试与 4 项插件测试。
- [x] 历史归档只读 SQLite 检索缓存与 `/history` 紧凑问答卡片（v1.4.0）
  - [x] 为脱敏 JSONL 历史建立私有只读 SQLite 检索缓存，保留精确词法匹配过滤与隔离 worker 标志，保持 JSONL 作为唯一事实源。
  - [x] 优化 Telegram `/history` 展示为手机端友好的紧凑问答卡片。
- [x] 后端能力位注册表重构、原生 Codex 后端集成与运维自检增强（v1.4.0）
  - [x] 将外围残留的 `agy`/`pi` 二元分支收拢为统一后端能力位与类型化注册表，为多原生 Agent 后端扩展打平底座。
  - [x] 新增原生 Codex 后端（`AGENT_BACKEND=codex`）：基于 `codex app-server --stdio` JSON-RPC 协议集成，支持审批护栏、`plan` 模式只读校验、完整思考强度档位、`CODEX_SERVICE_TIER` 配置、Brain MCP 挂载、会话恢复与无工具只读 `/review`，并补齐 Paseo 发现与双语文档。
  - [x] 新增 `versions.json` 版本清单并在 `wanda --version`、`wanda doctor`、Telegram `/status` 与启动日志中展示校验后的版本号；`wanda doctor` 增补 Telegram Bot API 连通性检查。
- [x] 原生 Claude Code 后端集成（`AGENT_BACKEND=claude`，v2.0.0）
  - [x] 基于原生 `claude -p --input-format/output-format stream-json` 协议接入 Claude Code，保持零 LLM SDK 依赖；覆盖流式对话、分级作用域审批、受限 transcript 读取与脱敏、Brain MCP 挂载、仅限 Bot 归属回执的会话恢复、非插话回合处理、无工具隔离 `/review` 及 Paseo 集成与双语文档。
- [x] 移动端微交互打磨：Telegram 相册交付、可选回复元数据底栏（`/footer`）、`/cwd` 工作区书签与失败快捷恢复按钮
  - [x] Telegram Media Group 相册交付：沿用既有 `[[send-file: ...]]` 语法，连续 2–10 张外发图片自动打包为相册发送，支持 45 MiB multipart 预算（计入文件名与 JSON 转义后 caption 开销）自动拆组、图文音文档严格保序，以及 400 逐张降级（坏图保真回退为文档，好图仍发图片）。
  - [x] 可选回复元数据底栏（`/footer`）：支持全局默认开关 `REPLY_FOOTER_ENABLED`（默认 `false`）与会话／话题级零 token 切换 `/footer [on|off|status]`（子话题继承，保持 `state.json` version 1）；在 `turn-end` 同步快照耗时、当前模型与思考强度及上下文占用百分比，仅在成功完成的主对话回复末尾以安全转义的 HTML 斜体展示，不写入 `history/` 归档。
  - [x] 常用工作区书签切换（`/cwd` 内联按钮）：支持自动内置书签（Bot 默认目录与可选知识库目录）及可选 `.env` 配置 `CWD_BOOKMARKS`（最多 20 项，双检原始与真实路径的敏感／状态隔离与白名单，非法项跳过并脱敏告警、不阻断启动，`sanitizeChildEnv` 自动剥离）；无参数 `/cwd` 保持既有正文不变并附带一次性整卡消费的 10 分钟内联按钮，运行时复核目标防软链接替换并顺手补齐 `setCwd` 保存失败回滚。
  - [x] 失败快捷恢复按钮：四后端（`agy`／`pi`／`codex`／`claude`）显式区分主人主动 `/cancel`、安全熔断与上游静默中断；新增独立副作用分类器 `src/backend/replay-risk.ts` 与有界失败输入缓存 `src/bridge/session/failed-inputs.ts`（15 分钟 TTL、64 条、单条 10 MiB、全局 32 MiB）；通过单一受保护事务 `retryFailed` 与统一合并恢复卡片 `src/telegram/retry-ui.ts` 提供一次性「重新发送」（含副作用风险警告）与两阶段「切换模型后重试」，并与现有 429 Gemini API 切换卡片共享消费域、严守既有跨 provider 重跑红线。
- [x] 个人 Bot 定位架构大瘦身与全仓简化重构（Phase 0–3）
  - [x] 统一安全文件与原子锁底座：文件安全 IO 集中在 `src/core/safe-fs.ts`，PID 指纹锁位于 `src/core/file-lock.ts`（完整元数据 `fsync` + 硬链接原子发布、串行化陈旧锁回收、放开用户可编辑文件硬链接读取）；精简 `src/policy/shell-lexer.ts` 与 `src/policy/permission-policy.ts` 并补齐 Agent 自批拦截与受管技能写入门禁；清除 `attention` 死代码，恢复本地脱敏真实日志与 preflight stderr 诊断。
  - [x] 四后端共享传输层与 Agy 怪癖彻底收口：在 `agy`/`pi`/`claude`/`codex` 间共享 `JsonlProcess`（统一有界退出排空与发送前撤销）、`RpcChannel` 与版本注册表；将 Gemini API 回退、双通道切换与 `STALL_RECOVERY` 严格收口至 `src/backend/agy/`；剥离 `src/acp-proxy/`；Claude 会话索引收敛为单文件 `.claude-sessions.json` 并自动兼容迁移 v2.2 旧回执目录。
  - [x] History 直写 SQLite WAL 与 Review 复用真实客户端：移除 `worker_threads`、`fs.watch` 与内存全表 FTS 拷贝，改为明文月度 JSONL 直写同步 SQLite WAL/FTS5（读前释放写锁、SQLite 忙／损时幂等回退不丢明文）与统一 `queryHistory`；删除 4 套独立 Review wire runner，复用真实后端客户端在隔离 `plan` 无工具模式下运行，改用 8 位短 ID 审批、锁内版本复核与同文件多操作原子 `batch` 合并。
  - [x] Skills、Knowledge、Cron 与 Topic Memory 全面减负：Skills 改为 8 位短 ID 审批、内联快照回滚（`skill-history.json`）、整树预算校验与自然提议（移除机械 `skill-nudge`）；Knowledge 统一 `walkVault` 与轻量 Obsidian 语法检查；Cron 5 套存储合一为 `cron-state.json`、移除 KV／DAG／outbox 改为 2 次内联退避重试，`/bg` 直接继承主会话设置，新增 Bot 级同 provider `CRON_MODEL`／`CRON_EFFORT`（`/cron model`，定时任务固定绑定订阅客户端），审批绑定执行后端与规范化 preflight 目标路径；主题记忆 `memory/<topic>.md` 回归纯 Markdown + 首轮索引，移除复杂 YAML 绑定规则。
  - [x] Session、Telegram、Paseo 与 CLI 收口：实现 `LiveSession` 原子发布、按需启停 `Watch`、不阻塞 polling 且严格校验 `plan` 的 `/btw`、首发按钮卡片与单一 `commandRegistry`；`src/commands/paseo/planner.ts` 与 `paseo-wanda-brain` 插件大幅瘦身并支持 v2.2 旧配置精确接管；CLI 收敛为 `node:util` `parseArgs` 直连入口（生产代码净减 36.9%，主仓 2,702/2,702 与插件 5/5 全绿，零未使用声明诊断）。
- [x] 知识库写入可靠性、初始化防护与测试体系加固（v2.5.4）
  - [x] 新建笔记写入失败时清理残缺文件；写入后若无法确认落盘，则保留文件并返回 `uncertain` 和 `stopRetry`。Telegram `/note` 提醒先检查收件箱再决定是否重发。frontmatter 检查统一处理不同缩进下带行尾注释的空标签；交互式 `wanda init` 在去除首尾空白前拒绝凭据中的控制字符，不回显输入。
  - [x] 新增 Node 原生覆盖率命令 `pnpm test:coverage`，隔离子进程启动环境并协调测试进程退出，兼容跨进程 `NODE_V8_COVERAGE`。ACP 插话夹具改为显式同步交接，消除对定时窗口的依赖。
  - [x] 补齐知识库和 CLI 边界、Telegram 卡片与回调竞态、Linux VPS 用户服务测试。使用编译后的 CLI 验证 Paseo 插件跨包契约，并验证 `wanda/core` 离线重启恢复。主仓测试入口从 154 个合并为 135 个，保留全部 3,177 个用例，提取仅依赖 Node 内置模块的基础夹具和隔离的 CLI 输出捕获助手。
- [x] 核心热路径性能优化与空载功耗收敛（v2.6.0）
  - [x] 空闲唤醒与按需定时器：Cron 调度器由固定 15 秒轮询改为按最近到期时刻单次 `setTimeout` 唤醒（缓存 `cronSlots` 日历计算，无已审批任务时每 5 分钟仅校验文件 stat，有已审批任务时设 60 秒防休眠漂移上限，到期后再校验 preflight，并按具体触发实例持久化消费排队取消且不干扰手动测试）；`SessionLifecycle` `idleTimer` 仅在存在活跃会话时运行，Telegram `uiPruneTimer` 仅在存在待清理卡片时运行（空表唤醒降 97.1%，远期任务降 85.7%，未到期零 preflight 校验）。
  - [x] 知识库大库扫描、检索与安全读取链：`knowledge_health` 改为仅发现坏链时惰性全文脱敏，并校验上报链接片段在文档/行脱敏上下文中存活；`knowledge_search` 消除多层嵌套 `redactHistory`、重复转小写与无界 `Array.from` 分配；`readNote` 的全量与 `head` 前缀读取统一收敛到 `readBoundedFile`（`noFollow: "all"` + `checkOpened`），遍历元数据仅作提前拒绝（2,000 篇模拟库 Health 降 31%，密集 Node Search 降 42%，每篇少 2 次 `realpathSync` 与 1 次 `lstatSync`）。
  - [x] 内置提示词瘦身、Skill 扫描复用与 Topic 摘要缓存：内置首轮指令压缩 21%–22%（预算护栏收紧至 Telegram 4,800 B / ACP 3,200 B / 自定义桥接 3,584 B），动态按首句加载的主题正文移至末尾以保持稳定前缀；`skillScan` 消除重复根目录与状态路径构造，`snapshotAndIndex` 复用首轮私有技能扫描（50 技能首轮降 76.9%、后续轮次降 71.9%）；Topic 索引引入带 `getSecretRegistryRevision()` 失效的有界安全摘要缓存，同时 `readMemoryFile` 改用 `noFollow: "all"` 确保祖先目录替换读取外部零字节（256 Topic 热扫描降 91.0%）。
  - [x] History SQLite 免写锁 WAL 读取与 FTS5 评分物化：`history-db.ts` 为无变更查询增加 `query_only` WAL 快照读快路径（结合 `dev:ino:ctime` 文件身份校验，跳过重复 DDL，避免重开已有库 fd 误释 POSIX 锁），v2 追加将解析与分词移出写锁（长消息写锁持有降 55%–58%）；`history-query.ts` 使用 `WITH scores AS MATERIALIZED` 一次性物化 FTS5 评分（持写锁并发查询 2,192 ms → 6.5 ms，relevance 查询降 79%、全量命中提速 421 倍；3,342/3,342 主仓测试与 5/5 插件测试全绿）。
- [x] 通用安全护栏、正交能力约束与受控文件 MCP（v2.7.0）
  - [x] 跨后端共享安全底线：扩展 `sensitive-paths.ts`、`shell-lexer.ts` 与 `permission-policy.ts`，覆盖 `/proc/*/environ`、裸 `env`／`printenv`／`export -p`／`declare -x`／无参 `set` 环境变量倾倒及敏感密钥变量引用；增强 `core/secrets.ts` 高置信度厂商密钥、Bearer 授权头与 PEM 私钥块的单块及流式跨块脱敏；在 `instructions.ts` 抽离独立于自定义渠道介绍的共享反间接注入与不泄密底线 `securityBaselineInstructions()`。
  - [x] 正交 `CapabilityPolicy` 与四后端能力矩阵：保留 `default`／`auto`／`plan` 既有审批语义不变，新增更高优先级的强制能力约束（`disableShell`、`disableDynamicToolDiscovery`、`disableUntrustedExtensions`、`allowedTools`、`allowedMcpServers`、`filesystem`、`failClosed`）与 `BACKEND_CAPABILITY_MATRIX`（`enforced`／`bestEffort`／`unsupported`），贯穿新会话、恢复、休眠重连、后台任务、`/compact` 与 `/mode` 切换。
  - [x] 受控文件原语（`wanda-fs`）与 Pi／Claude 强制落地：基于 `core/safe-fs.ts`（`O_NOFOLLOW`、单硬链接、inode 校验及 `allowedRoots`／`readOnlyPaths`／`deniedPaths`）实现 `sandboxedRead`／`sandboxedWrite`／`sandboxedEdit`／`sandboxedList`／`sandboxedSearch` 及独立 `wanda-fs` MCP 服务；落地 Pi 受限启动（`--tools`、`--exclude-tools`、`--no-extensions`、`--no-approve`、显式 `piExtensions` 及 Fail-Closed `piProfileFiles` 配置投影，封禁间接覆写文件与 `settings.json` 不安全字段）和 Claude 工具裁剪（`--tools`、`--disallowedTools`、`--strict-mcp-config`），全量经 `wanda/core` 导出并同步中英文权限与参考文档（3,639/3,639 主仓测试与 5/5 插件测试全绿）。
- [x] 中文历史召回补强、时间范围消息回看、`/review` 降噪与 CI 覆盖率门禁（v2.8.0）
  - [x] 中文（CJK）历史零命中回退与高亮：在 `src/bridge/memory/history-query.ts` 新增 `expandCjkFallbackTerms`，复用 `tokenizeForFts` 并对连续单字与超长汉字词按 Unicode 码点补滑动双字词（上限 12 词），仅在单个无空格中文查询零精确命中时执行一次按覆盖度排序的回退查询（门槛 `max(2, ceil(n/2))`），保留既有严格命中、定时降权与排序语义；Telegram `history-ui.ts` 同步按回退词高亮。
  - [x] 纯时间范围消息回看（`view: "messages"` 与 `wanda history messages`）：为 `historyQuerySchema` 与 `SESSION_SEARCH_TOOL`（严守三工具与八工具字节预算）新增 `view: "messages"` 与 `month`，复用 `mode: "search"` 按时间倒序返回区间消息及受同时间窗约束的相邻上下文，并同步提供 `wanda history messages` CLI 子命令。
  - [x] `/review` 降噪与 CI 质量门禁：在 `src/app.ts` 装配层设置自动复盘默认门槛（10 条交互事件、4 条用户消息、最长等待 3 天，不改公共 SDK 默认行为）；收紧 `anti-entropy.ts` 提示词确立 `{"proposals":[]}` 为推荐默认结果；在 `src/bridge/review/planner.ts` 新增保守单行 `add` 确定性去重（保护代码块、Markdown 结构、字面续写与同目标混合修改）；CI 与发版工作流强制校验测试覆盖率门禁并精简中英文演进路线（3,663/3,663 主仓测试与 5/5 插件测试全绿）。
- [x] 启动异常与本地诊断日志提示双语化（v2.8.1）
  - [x] 在 `src/i18n.ts` 新增 `systemLocale(env)`（精确识别 `BOT_LOCALE=zh/en`，否则按 `LC_ALL` → `LC_MESSAGES` → `LANG` → `en` 回退）并在 `src/i18n/messages.ts` 补齐 7 个双语消息键；替换 `src/app.ts`、`src/config.ts`、`src/bridge/state-store.ts`、`src/backend/agy/client.ts` 与 `src/logger.ts` 中全部残存的硬编码中文异常与日志提示，通过可选 `locale` 参数显式透传启动语言（`src/runtime/create-core.ts`、`src/runtime/guarded-runtime.ts`、`src/session-client.ts`），保持 `wanda/core` 契约与日志白名单不变，并同步双语参考文档与跨语言回归测试（3,669/3,669 主仓测试全绿）。
- [x] `knowledge_search` 零状态中文（CJK）零命中降级检索（v2.8.2）
  - [x] 将共享分词与中日韩展开原语（`tokenizeForFts`、`expandCjkFallbackTerms`、`cjkFallbackMinimum`）下沉至 `src/core/search-terms.ts`（保留 `history-db.ts` 与 `history-query.ts` 兼容导出），并泛化 `walkVault` 支持 `anyOf` 与可选绝对 `deadline`（保留 `links` 独立语义）；在 `src/bridge/knowledge/search.ts` 为单个无空格中日韩查询（排除路径、下划线及显式扩展名，覆盖 NFKC 前后分隔符）新增完整严格零命中后的覆盖率降级匹配，保持空格多词 AND 严格不变，双引擎共享时间／文件数／读取字节预算（Node 单趟、rg 按需二趟），仅承认安全路径与脱敏可见行中的真实命中并排除脱敏占位符，按去重覆盖率优先于 `sort` 排序、支持 `relaxed` 片段词多样性与 `relaxed: true` 标记，同步更新 MCP 工具描述（严守 6.5 KiB 预算）、双语参考文档与全量回归测试（3,691/3,691 主仓测试全绿）。
- [x] 可审计审批卡片、受控 Shell 解析、破坏性 Git 红线与 `agy` 拒绝中止语义（v2.9.0）
  - [x] 结构化风险模型与四后端可审计卡片：在 `src/policy/permission-policy.ts`、`src/policy/shell-lexer.ts`、`src/backend/approval-safety.ts` 及全部四个后端（agy、含严格 `decodePiDialog` 校验的 Pi、Claude、Codex）引入结构化 `ApprovalRiskReason`（分类、子原因、1-based 行号与安全静态操作名）；新增 `src/bridge/session/approval-display.ts` 并更新 `src/telegram/bot-events.ts` 与双语 i18n，坚持先脱敏后截断（1400 字符按行窗口，围绕触发行展示上下文），审批卡顶部固定展示工具名、拦截原因与行号。
  - [x] 受控 Shell 词法器、统一状态路径校验与破坏性 Git 红线：通过注入 `isExtraProtectedPath` 回调与全局共享 `ParseBudget`（3 层深度、512 命令段、65,536 字符）统一 `assessSensitiveShell` 与 `assessShellCommand`；支持引号感知扫描、带外层角色校验的受控 `$(...)`、单引号字面量 heredoc（`python3 - <<'PY'`、`node - <<'JS'`）、`-c`／`-e`／heredoc 统一高置信度路径检查、`trap` 保守拦截，以及破坏性 Git 审批（`git push -f`／`--force`／`--force-with-lease`／`--force-if-includes`／`+refspec`／`--mirror`、`git reset --hard`、`git clean -f` 排除 dry-run）。
  - [x] `agy` 单次拒绝回合收尾与 `/bg` 对齐：在前台回合（`turn-tracker.ts`、`turn-completion.ts`、`progress-format.ts`）与交互式 `/bg` 后台任务（`isolated-runner.ts`、`busy-ui.ts`）统一记录人工 `reject_once` 边界并跨边界脱敏，修复追问插话清除待审批回调及拒绝后纯文本 429/503 错误漏检问题，无新答复时明确提示已因拒绝停止并丢弃旧输出与文件／技能指令，同步更新双语权限文档与回归测试（3,732/3,732 主仓测试与 5/5 插件测试全绿）。
- [x] 主题记忆索引按最近更新排序与只读 `memory_list` 工具（v2.9.1）
  - [x] 升级 `src/bridge/memory/topics.ts`（`scanTopics`、`listTopicMemories`、`fitTopicIndex`、`buildTopicMemoryContext`）：按文件 `mtimeMs` 倒序排列（同时间按 slug 升序）后再截取 256 个正文读取，在 `[Topic Memory Index]` 与 `wanda memory topics` 中附带 `updatedAt`／`(YYYY-MM-DD)` 日期；兼容 CRLF／CR／LF 首行切分并对清洗截断后的摘要做二次安全校验，同时在输出边界以 `displayableTopic`（`redactHistory`）过滤敏感主题名并保持 `validTopicSlug` 纯语法以兼容历史待审队列。
  - [x] 为 `wanda-brain` 新增只读 `memory_list` 工具（`src/policy/brain-tools.ts`、`src/brain-tool-schemas.ts`、`src/mcp/server.ts`、`src/backend/replay-risk.ts`、`src/backend/claude/approvals.ts`、`src/bridge/session/instructions.ts`），严守 MCP 工具定义字节预算，同步双语记忆／参考／使用文档与冷热缓存、超限截断和历史队列兼容性回归测试（3,741/3,741 主仓测试与 5/5 插件测试全绿）。
- [x] 非 ASCII 上传文件名扩展名保留与受控 Pi MCP 注册（v2.9.2）
  - [x] 修复 `src/bridge/uploads.ts` 中 `sanitizeFilename` 对纯非 ASCII 文件名抹去扩展名点号的问题：保留末尾合法扩展名（1–16 位字母数字，排除隐藏点文件），主文件名为空时回退 `document`，防止截断拼接形成 `..`，保持幂等性与 `sweepUploads` 过期清理兼容。
  - [x] 为 `PiRpcClient`、`createSessionClient` 与 `wanda/core` 新增通用受控 stdio MCP Server 注册能力（`PiMcpServerConfig`、`piMcpServers`，覆盖 `src/backend/pi/{mcp,capabilities,extension,resources,rpc-client}.ts`、`src/session-client.ts`、`src/core-runtime.ts`）：统一校验服务器名（`^[a-z0-9]+(?:-[a-z0-9]+)*$`，禁连续与尾随连字符）、拒绝 `env` 中 `!` 开头或 `$` 模板防止 Pi 启动前命令执行与变量展开、在 `piCapabilityTool` 强制三段唯一归属并全链路纳入 `CapabilityPolicy`／`allowedMcpServers`／`failClosed` 握手与拦截，同步双语权限文档与回归测试（3,754/3,754 主仓测试全绿）。
- [x] 隔离 Pi Review 新增 `piModelsFile` 支持（v2.9.3）
  - [x] 为 `ReviewPromptOptions`（`src/backend/review.ts`、`src/backend/pi/resources.ts`，由 `wanda/core` 导出）新增可选 `piModelsFile`：隔离 Pi Review 支持消费私有受控 `models.json` 且不继承宿主 `auth.json` 等其他文件；强制初始化路径校验与自动隔离（拒绝 `isolatedPiAgentDir: false`），通过 `readBoundedFile(noFollow: "all", singleLink: true)` 校验属主与 `0600` 权限，拦截 `providers`／`models`／`modelOverrides` 中 `!command` 凭据与请求头语法，原子写入 `0600` 并清零内存缓冲，失败一律 Fail-Closed 并补齐回归测试（3,759/3,759 主仓测试全绿）。
- [x] 修复 Pi 空 `/new` 会话休眠／重启恢复与精准不可恢复提示（v2.9.4，修复 #11）
  - [x] 修复 Pi 后端通过 `/new` 创建但尚未发消息的会话在休眠、重启或子进程崩溃后因 `pi_session_not_found` 失败的问题：`PiRpcClient.newSession`（`src/backend/pi/rpc-client.ts`、`src/backend/pi/sessions.ts`）在经校验的 `pi-sessions` 目录独占创建 `0600` 零字节文件交由 Pi 写入原生会话头（启动或握手失败立即清理种子文件，隔离任务保持无文件），仅新建透传默认 `--model`／`--thinking`，恢复时校验规范化 `cwd`，并在确认无消息的空会话恢复时通过 RPC 精确恢复原生 `{ provider, modelId }` 与 `thinkingLevel`（失败时原子回滚 Pi 追加的默认条目；超过 256 KiB 的首条图片消息会话结合 `messageCount` 正常放行恢复）。
  - [x] `listPiSessions`（`/sessions`）过滤确认无消息的空会话；保持 `pi_session_not_found` 错误契约向下兼容 headless 与 Wanda Cloud，并在 Telegram 命令、普通消息与记忆回调展示层（`src/i18n.ts`、`src/i18n/messages.ts`、`src/telegram/{delivery,inbound,bot-callbacks}.ts`）精准映射为双语 `sessionUnavailable` 提示，同步更新 `docs/reference*.md`、`tests/fixture-pi.mjs` 与全量回归测试（3,778/3,778 主仓测试全绿）。
- [x] 隔离 Pi Review 新增 `piDisableRetries` 选项（v2.9.5）
  - [x] 为 `ReviewPromptOptions`（`src/backend/review.ts`，由 `wanda/core` 导出）新增可选 `piDisableRetries`：启用时自动隔离 Pi 配置目录并以 `0600` 原子写入 `settings.json` 关闭自动重试与空闲缓存预热（拒绝 `isolatedPiAgentDir: false`），与 `piModelsFile` 兼容并补齐回归测试（3,782/3,782 主仓测试全绿）。
- [x] `wanda/core` 导出无头记忆读写与移除接口（v2.9.6）
  - [x] 在 `src/bridge/memory/store.ts` 新增通用的 `memoryReplace` 与 `memoryRemove`，复用 `state/memory.lock`、版本冲突校验、`scanMemory()`、16 KiB 与历史超预算严格缩小规则、原生写前备份及 `uncertain` 刷盘语义；通过 `wanda/core`（`src/core-runtime.ts`）统一导出 `memoryRead`、`memoryWrite`、`memoryReplace`、`memoryRemove`、`memoryRestore` 与 `TOPIC_NAME_RE`，补齐完整单测（3,797/3,797 主仓测试全绿）。
- [x] 分级 `[Knowledge Index]` 知识库首轮渐进加载（v2.9.7）
  - [x] 新增 `buildKnowledgeIndexContext`（`src/bridge/knowledge/index-context.ts`）并接入 `buildSessionInstructions` 稳定前缀区（紧接 `Knowledge:` 行之后）：复用安全文件读取（`O_NOFOLLOW`、单硬链接、深度 ≤ 2、≤ 256 文件），按最近 UTC `mtime` 倒序输出最多 15 条、总预算 ≤ 1.5 KiB 的活跃笔记标题导航；将 `inbox`/`bookmarks`/`assets`/`attachments`/`archive`/`clips`/`clippings` 折叠为纯目录计数；仅读 2 KiB UTF-8 码点安全头部取标题，并对笔记前缀与候选行做联合脱敏校验，阻断凭据泄漏与间接注入（3,809/3,809 主仓测试全绿）。
- [x] 三语界面、四层记忆生命周期与两阶段文件快照（v3.0.0）
  - [x] 在 `en` 和 `zh`（别名 `zh-CN`）基础上新增 `zh-TW`，覆盖 Telegram 命令、审批、进度、异步通知和本机诊断。自动模式识别繁体中文语言及地区标记，按聊天保存语言偏好，本机诊断跟随系统语言。官网与更新日志新增繁中页面、三语互链和站点地图条目。
  - [x] 在共享资料、核心记忆、主题记忆、知识库四层中补齐主题管理。`wanda/core` 导出 `memorySleepTopic`、`memoryWakeTopic` 和 `listDormantTopics`。移动前校验版本，休眠主题在 `memory/.dormant/` 保留原名，不参与自动加载或复盘。MCP 可通过 `memory_list({includeDormant:true})` 和 `memory_read({topic, dormant:true})` 显式列出和读取休眠主题。
  - [x] `memoryMergeTopics` 在同一把锁下校验两个活跃主题的版本，备份非空原文，写入已审核的目标内容后再删除或休眠源主题。两个文件并非原子事务，部分成功时返回恢复所需信息，遇到 `stopRetry` 禁止自动重试。
  - [x] `wanda-fs` 新增可选的 `preWriteSnapshot`。修改符合条件的文件时，先取写锁再取快照锁，将原有 UTF-8 字节及 SHA-256 元数据保存在沙箱不可访问的位置，写入成功后才清理旧快照。写入失败只回滚本次快照，持久化结果不确定时保留快照。默认原文件上限 1 MiB，每个路径保留 10 份，总内容预算 20 MiB，保护各路径最新一份及写入中的快照。
- [x] 明确 `[Knowledge Index]` 有界采样口径并接入异常跳过日志（v3.0.1，#12）
  - [x] 在 `walkVault`（`src/bridge/knowledge/fs.ts`：单调锁存 `expired()` 并新增独立 `walkError`，保留 `search`/`health`/`links`/`overview` 原有 `budgetReached` 契约）与 `buildKnowledgeIndexContext`（`src/bridge/knowledge/index-context.ts`）中解耦常规裁剪与异常跳过：深度 > 2、15 条、1.5 KiB、256 文件、1024 目录项上限及非候选不可读文件不再误报 `skipped`，并在返回前补齐尾段超时检测。
  - [x] 通过 `buildSessionInstructions`（`src/bridge/session/instructions.ts`，`contextOnly` 固定返回 `false`）透传 `knowledgeIndexSkipped`，更新 `[Knowledge Index]` 标题明确有界样本与扫描计数范围；在 `src/logger.ts` 登记无附加细节的封闭事件 `knowledge_index_skipped` 并接入 Telegram（`src/bridge/session/prompt-delivery.ts`）与 ACP（`src/acp-proxy/proxy.ts`）首轮注入，同步双语 `docs/reference*.md` 与回归测试（3,862/3,862 主仓测试全绿）。
- [x] 修复 Pi 复盘遵循 `PI_CODING_AGENT_DIR` 并统一 Pi 配置目录 `~/` 展开（v3.0.2，#13）
  - [x] 在 `reviewSourceEnvironment`（`src/backend/review.ts`）中仅为 `pi` 保留 `PI_CODING_AGENT_DIR`（含空串），同时保持 `reviewChildEnvironment` 隔离不变；在 `src/backend/pi/resources.ts` 新增共享路径展开（按 `HOME` 展开 `~`/`~/`）与 `resolvePiReviewAgentDir`（复用逐级祖先软链检查及 macOS 固定系统别名白名单，并校验目标目录存在、非软链、属主一致及无 group/other 写权限，每次运行重新校验并 fail-closed 抛 `pi_unsafe_agent_dir`）。
  - [x] 将 Pi 复盘中的 `PI_CODING_AGENT_DIR=""` 映射为空的临时配置目录（拒绝与 `isolatedPiAgentDir: false` 冲突），初始化阶段拒绝 `extraEnv` 与 `isolatedPiAgentDir: false` 组合（`invalid_review_env`），保持显式隔离模式优先级；同步让受限 Pi 聊天（`copyPiProviderFiles` / `PiRpcClient`）按 `env.HOME` 展开 `~/`，更新双语 `docs/reference*.md` 与 `docs/permissions*.md` 并补齐单测、`createCore` 与 CLI 集成测试（3,869/3,869 主仓测试全绿）。
- [x] 统一反应指令协议、纯反应安全归档与 Telegram 原生消息反应（v3.1.0）
  - [x] 在 `src/bridge/agent-output.ts` 新增精选 15 表情白名单 `DEFAULT_REACTION_EMOJIS`、`normalizeReactionEmoji`、`extractReactionDirectives`、`turnToolCount`、`turnReactionContext` 与 `resolveTurnReaction`，并连同 `parseAgentOutput` 经 `wanda/core`（`src/core-runtime.ts`）正式导出；保持真实正文与纯反应兼容回退分离，严防权限拒绝误判，排除权限拒绝（`hadPermissionDenial`）、异常中止（`abnormalStop`/`cancelSource`）、工具调用、附件、技能提案与异步追加输入（`steerAttempted`），纯反应以规范 Emoji 归档而不改动历史 v2 结构，并在异步、后台、隔离任务与 Cron 中剥离意外反应指令。
  - [x] 补齐 Telegram 流式预览隐藏（`src/telegram/progress-format.ts`）、单次 2 秒原生 `setMessageReaction` 与占位消息清理/降级（`src/telegram/delivery.ts`、`progress-renderer.ts`、`bot-events.ts`）、入站贴纸关联 Emoji 提取（`src/telegram/inbound.ts`、`bot.ts`）、默认通道说明、双语文档（`docs/channels*.md`、`docs/reference*.md`）与回归测试（3,910/3,910 项测试全绿）。
- [x] 通用 `payment_required`（HTTP 402）后端错误分类（v3.1.1）
  - [x] 为 `BackendErrorKind` 新增通用 `"payment_required"` 分类（`src/backend/types.ts`、`src/backend/agy/quirks.ts`、`src/bridge/session/types.ts`），精准识别 HTTP/1.1/2 402、Pi/SDK 行首状态格式及余额不足提示而不保留远端正文或误匹配普通计量数字，并确保 `agy` 显式 402 优先于限流关键词。
  - [x] 补齐三语 `failedPaymentRequired` 提示（`src/telegram/progress-format.ts`、`src/i18n/messages.ts`），402 不触发自动重放或限流额度查询且保留部分输出与手动重试/切换模型入口，同步双语 `docs/reference*.md` 与完整回归测试（3,925/3,925 项测试全绿）。
