# Wanda 演进清单（TODO）

项目原名 `agy-telegram-bot`，已更名为 Wanda，并支持 `~/.wanda` 独立安装与无 `pnpm` 的 `wanda` CLI。

基于当前稳定的 `Telegram 私聊 <-> agy acp` 轻量桥接架构，逐步将其演进为轻量、可控、开源友好的个人 AI Bot。

设计原则：以本机原生 Agent CLI（默认官方 `agy acp`，已按后端接口接入 `pi --mode rpc`）作为底层运行时，复用原生 Skills、MCP、沙箱、权限与多 Agent 编排能力；网关层保持轻量化与零 LLM SDK 依赖，聚焦消息通道、简洁记忆、异步推送、容错与日常交互体验。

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

## P2：多场景扩展（已收口）

- [x] 记忆管理与历史检索升级（Phase 1–4 已完成；可选 Phase 5 已移入远期观察，详见 [docs/memory-design.md](docs/memory-design.md)）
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

## P3：三大闭环收口（已交付）

已完成“记忆自动复盘、定时任务增强、技能自进化生命周期”三大核心闭环：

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
- [x] 可选个人知识库绑定（`KNOWLEDGE_ROOT` 第一阶段，详见 [docs/knowledge-workspace-design.md](docs/knowledge-workspace-design.md)）
  - [x] 配置与完全向下兼容：新增可选环境变量 `KNOWLEDGE_ROOT`（留空时 100% 沿用 `DEFAULT_CWD`，首轮字节零变化）；校验目录存在性、白名单、状态与敏感路径隔离、同目录归一化且绝不自动建目录，`wanda doctor` 同步校验。
  - [x] Bot 层外挂与 `/cwd reset`：新聊天、`/topic new` 与未指定 `job.cwd` 的 Cron 任务默认工作目录继续保持在 `DEFAULT_CWD`（避免日常杂活污染 Obsidian／Syncthing 知识库），`/cwd reset` 重置回 `DEFAULT_CWD` 并在 `/cwd`、`/status` 分别展示 `默认目录` 与 `知识库目录`；Bot 运行资产（`BOT.md`、`MEMORY.md`、`history/`、`schedules.json`）仍留在私有大脑目录。
  - [x] 双层技能只读协同、直达斜杠命令与 Paseo 去重：Telegram `/skills`、`/skills <name>`、`/skills use`、遥测统计、`/skills audit` 及跨目录技能索引统一覆盖 Bot 私有技能与 `<KNOWLEDGE_ROOT>/.agents/skills/`（同名以 Bot 优先、跳过 `_shared` 等辅助目录）；符合规则的技能自动注册进 Telegram `/` 补全菜单（`-` 映射为 `_`），支持直接 `/<技能名> [任务]` 一键调用并在引用回复时自动附带原消息上下文；Paseo `acp-proxy` 保留宿主 `cwd`，在知识库内不重复注入知识库技能，跨目录时按需提供索引；提案写入与回滚账本保持严格限定在 Bot 私有目录。
- [x] `wanda-brain` 只读免审批与知识库只读检索（`knowledge_search`）
  - [x] Telegram 交互会话精确 `allow_once` 放行：在 `SessionManager.permission()` 中对 `wanda-brain` 三个只读 MCP 工具（`memory_read`、`session_search`、`knowledge_search`）严格匹配 `call_mcp_tool` 元数据与 `args` 一致性后自动选择唯一 `allow_once`（绝不回退 `allow_always`）；`memory_write`、未配置对应功能、异名服务或字段异常一律 fail-closed 走审批卡片，`acp-proxy` 保持纯透传。
  - [x] `wanda-brain` MCP 新增 `knowledge_search`：仅在配置 `KNOWLEDGE_ROOT` 时经最小环境白名单（不含 `PATH` 与凭据）条件注册，四工具 `tools/list` 维持在 3500 bytes 预算内；底层支持可信绝对路径 `rg` 锚定词“路径 ∪ 正文”两步只读文件名预筛与有界 Node 降级，统一经过 `O_NOFOLLOW`、符号链接/硬链接/敏感路径防护、二进制早停与全量脱敏；支持 `scope`、`includeArchive`、`limit`、`sort: "relevance" | "recent"`、`updatedAt`、同 `mtime` 按路径／frontmatter 日期倒序兜底，以及 7 KiB 内联紧凑响应预算。

## 下一阶段 · 第一梯队：通用多角色底座与高频交互体验升级

先立“一 profile 一进程 + 可插拔本地 Agent 后端”的通用底座，再在此之上补齐单人高频交互体验与记忆/技能资产进阶，避免后续返工。本阶段各 profile 之间保持彻底隔离，跨 Bot 通信留到第二梯队实现。

- [x] Multi-profile Step 1 基础架构（一 profile 一独立 Node 进程；[设计与验收契约](docs/multi-profile-design.md)）
  - [x] 共享 `~/.wanda/app`，默认 profile 保持根级 `.env`、`state/`、`workspace/`；命名 profile 位于 `profiles/<name>/`，新目录 `0700`、`.env` `0600`，名称与保留名校验、符号链接拒绝和 `O_NOFOLLOW` 写入，不覆盖既有 profile。
  - [x] 独立 `launchd` / `systemd --user` 服务与日志、独立凭据／记忆／会话／审批／Cron／Gemini API profile，保留原单 Bot 服务名与源码 `.env` 优先级；同 OS 用户下不构成文件系统沙箱。
  - [x] `wanda profile create/list/remove`、全局 `-p` / `--profile` / `WANDA_PROFILE`，服务／前台／大脑 CLI／ACP 代理路由；MCP 不读 dotenv。删除确认与已安装服务门控，`--force` 先卸载，只删 profile 物理目录，不碰外部知识库。
  - [x] `status|start|stop|restart|doctor --all` 顺序编排、未安装服务跳过、失败继续与汇总；doctor 检测 Token 摘要重复、状态／工作区重叠、label 重复及异常目录项，共享 `KNOWLEDGE_ROOT` 合法放行；输出统一脱敏。
  - [x] `wanda update` 在更新前探测运行中 profile，更新后仅滚动重启这些 profile，支持 `--no-restart`；安装器完整保留 `profiles/`，补齐离线回归与双语文档。
- [x] Multi-profile Step 2：知识库技能子集与运维韧性（[设计契约](docs/multi-profile-step2-design.md)）
  - [x] `KNOWLEDGE_SKILLS` 留空零变化，`NONE` 或最多 50 项技能名白名单，仅过滤知识库技能；覆盖菜单、直达调用、跨目录索引、审计与状态摘要，doctor 缺失名称告警；不增加 MCP schema。目录关注交由 `BOT.md` 与 `knowledge_search scope`，不做 `DOMAIN_PATHS`。
  - [x] `wanda doctor --quiet-if-clean` 支持单 profile、`--all` 与别名；完整报告无 WARN/FAIL 且退出码 0 时才输出 `[[NO_NOTIFY]]`。
  - [x] 5 分钟内 3 次致命异常熔断，稳定 5 分钟清零；受保护原子状态、损坏不覆写、doctor/status 告警与人工恢复；launchd/systemd 重启策略对齐。
  - [x] `(pid, start_time)` 指纹覆盖子进程清理与协作锁，防 PID 复用误杀并保留孤儿 worker 回收；离线回归与双语文档同步。
- [x] 可插拔本地 Agent 后端抽象与 Pi Agent 适配（Step 1–2 已交付；[设计契约](docs/agent-backend-design.md)）
  - [x] 将现有 `AcpClient` 抽离为通用的本地 `AgentBackend` 接口，`agy` 保持默认实现与 100% 向后兼容，支持 per-profile 通过 `AGENT_BACKEND=agy|pi` 独立选择底层 Agent 与默认模型／思考档位（零 LLM SDK 依赖）。
  - [x] 显式声明后端能力矩阵（是否支持 `steer`、交互审批透传、`compact`、图片输入、原生会话恢复），原生 session ID 绑定后端不跨引擎混用；恢复失败明确提示，绝不静默降级为空白新会话；`steer` 区分三态（已送达／确认未送达可排队／可能已送达禁止重复排队），跳过未启动串行工具调用时补齐配对合成结果以维持上下文结构合法。
  - [x] 新增 `PiRpcClient` 适配本机 `pi --mode rpc`（JSONL 长驻子进程协议）：按会话／话题与隔离任务维护轻量 `pi` 子进程池，将事件流、图片块、`steer`/`follow_up`/`abort`、模型与思考档位切换、`compact` 及 `--session-dir` 会话恢复统一映射到 Wanda 接口。
  - [x] 大脑生态与私有技能发现：`-e` 追加极薄零依赖扩展，保留原扩展与 `builtin:mcp`；内部 `WANDA_PI_BRAIN_MCP` 使用 command/args/env Record，以 `exposure: "direct"` 注册；私有 `<defaultCwd>/.agents/skills` 整树有界预检（4096 节点/16 层、SKILL.md ≤128 KiB，内部链接/特殊文件/敏感或状态路径/超预算整目录跳过），仍传 `--skill` 目录，ephemeral 不追加，不传 `--approve`；不是跨进程原子防替换，不改变 Pi 原生发现。
  - [x] 审批与提问闭环：交互 default 放行已识别只读、`codemode`/`tool_search`、内置护栏的 `wanda-brain` `memory_write`、普通 `write`/`edit` 与非破坏性 `bash`，对敏感写入（含绕过直接改 `MEMORY.md`）、破坏性/敏感 `bash`（仅单次）及未知工具弹审批；accept-edits 对全部 `bash` 与 `memory_write`（仅单次）弹审批，auto 全放行，plan 仅只读与 `codemode`/`tool_search`（嵌套变更仍拒绝）。隔离任务 full→auto，非 auto 含 read 全拒；所有隔离任务拒绝提问。内部模式命令隐藏且普通 prompt/steer 明确拒绝，仅 setConfigOption 可发送；UI 透传且异常、取消、超时与迟到回复 fail-closed，不宣称 OS 沙箱。
  - [x] Review 与用量：Pi 严格禁用工具、扩展、MCP、技能、模板、上下文及动态发现，最小 env 保留 HOME/auth.json、不注入任意 API key，stdin prompt；复用待审提案闭环，不借 agy 代跑。`/usage` 仅活跃会话累计 token／估算费用，不是 quota，与上下文占用独立；`/provider` 提示 `/model`，`/status` 标明后端。
  - [x] 配置与验收：`AGENT_BACKEND`、`PI_BINARY`、`PI_MODEL`、`PI_THINKING`、`PI_APPROVAL_MODE`；doctor 按 profile 探测对应 CLI，离线固件（2739 项全绿）与本机 `pi 1.8.0` 实机冒烟验收通过，保留 agy 回归。MCP 配置 JSON 仅显式大脑设置、不塞密钥，原生 MCP 仍继承已清理的 Pi 环境。
- [ ] 繁忙态流畅控制与事件流运行时守卫
  - 显式任务排队（`/queue`）：在当前会话忙碌时支持把下一条消息排入有界待执行队列（待当前 turn 完成后按序自动送出），并提供查看、删除与清空操作，与直接发消息的 `steer` 插话明确分工。
  - 旁路快问（`/btw`）：不打断当前正在运行的长任务、不污染当前会话上下文，在轻量独立短会话中快速回答临时插问。
  - 轻量后台任务（`/bg`）：无需手动新建或清理 `/topic`，一键派发到独立临时后端会话后台执行，完成后主动把结果和产物推送回当前聊天／话题。
  - 压缩前记忆落盘提醒（Memory Flush）：执行 `/compact` 或自动恢复续接前，插入极薄的一次性提醒，引导模型先把本轮尚未沉淀的关键结论落盘或提交提案，避免压缩糊掉上下文。
  - 工具重复调用守卫：在事件流层做纯观察者检测（覆盖前台回合与隔离 Cron 会话），同一工具与相同规范化参数连续第 3 次附换路提示、第 5 次中止并通知主人，防止死循环空烧额度。
- [ ] 权限审批减负（分级策略、规则放行与熔断；`wanda-brain` 三只读工具已先行落地精确 `allow_once`）
  - 在权限请求转发层（`agy` 的 `session/request_permission` 与 `pi` 的扩展拦截钩子）引入可配置的轻量分级策略，解决 `default`／`accept-edits` 下手机频繁点 Allow 与 `auto` 下过度放行之间的两难。
  - 明确可执行放行口径：只读 Bot 自身资产（`BOT.md`、`MEMORY.md`、技能与会话目录）可自动放行，但命令须为纯词构成，凡含管道、重定向、变量展开或通配符仍需人工确认；破坏性删除、强推、写敏感配置或外发操作即使在宽松模式下仍强制人工确认。
  - 审批卡片支持按当前会话临时放行同类安全操作，并加入连续拒绝熔断器（同一会话连续 3 次被拒则在工具返回中附硬停指令要求模型停手向主人请示，不破坏 Prompt Cache）；保持边界清晰透明，不伪装为操作系统沙箱。
- [ ] 移动端微交互打磨
  - 失败快捷恢复按钮：上游 503／429 或异常中断时，明确区分“主人主动 `/cancel`”与“上游静默 abort”；继续坚持不自动静默重放，在提示卡片上提供绑定当次上下文、一次性有效且带时效的「重新发送」与「切换模型后重试」按钮，且若本轮已观测到写文件／执行命令等对外副作用，在重发按钮上显式提示可能重复执行。
  - 常用工作区书签切换：支持配置常用目录书签，`/cwd` 弹出内联按钮一键切换工作目录，免去手机端手敲长路径。
  - 可选回复元数据底栏（`/footer`）：按需在最终回复末尾附带极简运行状态（耗时、当前模型与思考强度、上下文占用比），默认可开关。
- [ ] 主题／项目记忆（`memory/<topic>.md`）与记忆快照回滚账本
  - 保持克制的三层明文分工，不新增 `USER.md`：`BOT.md`（人工维护的核心“认识我”、稳定偏好与全局约束）+ `MEMORY.md`（16 KiB 跨场景事实层）+ `workspace/memory/<topic>.md`（围绕特定长期项目、客户、课程或领域的已确认背景知识，带极简索引与可选 `· until YYYY-MM-DD` 有效期后缀，按当前目录、话题绑定或显式提及按需加载，不复制仓库自有文档、不挤占每轮固定预算，支持人工锁定防覆盖）。
  - 在工作区外 `state/` 维护受保护的记忆快照回滚账本（`memory-ledger.json`），记录每次 `MEMORY.md`（及主题笔记）变更前快照，支持 `/memory history` 与一次性摘要绑定回滚，为交互直写 `memory_write` 与复盘审批提供可追溯撤销兜底。
  - 记忆提案主人原话逐项核验：强化 `/review` 事实核验，区分主人原话与助手回复；拟写入的数字、路径、URL 等关键事实若仅出自助手推断、未在主人原话或原记忆中找到佐证，明确标出核验预警，减少把助手推测固化为主人事实。
- [ ] 会话级隐私模式
  - 支持 `/new --private`（及话题级开关），该会话明确不写入 `history/`、不进入 `/review`、不触发技能沉淀提醒，让主人自主决定哪些经历进入个人资产。
  - 在文案与文档中诚实说明边界：Wanda 隐私模式仅约束 Wanda 自身资产层，不代表底层 CLI、Telegram 或模型服务商不留存记录。
- [ ] 跨 Profile 共享技能库与个人分支（Multi-profile 后续）
  - 建立 `~/.wanda/shared/skills/` 本地共享技能库，与各 profile 私有 `.agents/skills/` 清晰分离；单个 profile 打磨成熟的通用技能经主人审批后可提升（promote）为带内容寻址版本的共享技能。
  - 其他 profile 显式启用并固定共享版本，上游更新时展示 diff 由主人决定是否升级；允许基于共享技能建立角色专属本地分支，并展示技能来源与本地偏移。
- [ ] 指定工作目录的任务级检查点与一键撤销
  - 面向 `KNOWLEDGE_ROOT` 及白名单中显式指定的普通工作目录（不做全机备份），在任务修改文件前创建独立影子 Git 快照，绝不触碰目标目录原有的 `.git`。
  - 支持查看本次任务修改差异与按单文件／整次任务恢复；通过写入前后内容哈希检测后续人工手改，遇到冲突时保留现场、拒绝静默覆盖。

## 下一阶段 · 第二梯队：个人助理主动性、注意力治理与异构多 Bot 协作

补齐从“被动应答桥接”到“主动跟进个人事务 + 统一注意力治理 + 异构多 Bot 分工协作”的核心拼图，并建立长期运行的可观测与预算基线。

- [ ] 跨会话、跨重启的持久待办与目标账本（Durable Tasks / Goals）
  - 维护极简、受保护的持久化跟进账本（承接原规划中的中期工作记忆层），记录跨越数小时至数天、不能被 `/new`、`/compact` 或重启打断的活跃待办、阶段目标与等待事项（状态、下一步行动、截止／下次跟进时间、关联路径、来源消息与交付回执），完成后归档，避免挤占 16 KiB `MEMORY.md`。
  - 扩展状态机支持“执行中 → 等待主人（`waiting_for_user`）→ 收到回答 → 恢复继续”，与统一收件箱联动，无需长期挂着存活的 Agent 进程；明确区分“记录承诺 / 允许提醒 / 允许自动执行”三种授权。
  - 融入时间型／事件型／目标型三分法：时间型走 Cron；事件型支持零 LLM 成本的关键词＋中文子串匹配“前瞻条件触发（Standing Intents，带过期、冷却、触发次数上限与显式取消）”；长期目标可选挂接无 shell 验收脚本门控（复用 `preflight` 机制），并允许 Heartbeat 按需巡检到期或停滞事项。
- [ ] “需要主人处理”的统一收件箱（`/inbox`）
  - 通过 Telegram `/inbox` 与 `wanda inbox` 统一汇总跨话题、跨 profile 等待主人介入的注意力项：等待回答的问题、待审批项（记忆／技能／Cron／权限）、需重新登录或人工介入的阻塞、失败待决策的任务，以及已完成但尚未查看的异步结果。
  - 每项关联原话题与任务上下文，支持标记已处理、稍后提醒与跳回原上下文，不自建新 UI，也不把已过期的权限请求伪装成重启后依然有效。
- [ ] 日常轻量提醒的零摩擦通道
  - 区分“纯文本定时提醒”（无工具调用、不启动 Agent、零外部副作用、到点仅推送提醒文案）与具备执行权限的隔离 Cron 任务。
  - 支持自然语言对话一步生成轻量提醒的待确认卡片（展示触发时间、时区、投递目标与提醒文案），点击一次按钮即可生效，省去手改 `schedules.json` 与两步命令审阅的摩擦。
  - 严格守住原有安全红线：凡涉及 Agent 执行、工具调用或 `preflight` 脚本的定时任务，仍强制走完整 64 位 SHA-256 摘要审阅审批流程。
- [ ] 主动通知治理（免打扰、汇总与频率上限）
  - 在扩大事件触发与跨 Bot 主动性之前补齐通知闸门，解决“有变化但此刻是否值得打断主人”的问题。
  - 支持按用户时区配置免打扰时段（明确区分“任务照常执行但延后汇总”与“任务本身仅在活跃时段执行”）、紧急类别显式白名单例外、同一任务连续更新合并、每小时主动通知上限与可选晨间／晚间摘要。
- [ ] 文件与产物资产索引及选择性遗忘
  - 文件与产物资产索引：在 `state/` 维护有界明文索引（`artifacts.json`），记录明确保存的输入资料与正式交付产物（标题、本地原路径、类型、时间、所属任务／项目、来源会话与“替代旧版本”指针），支持跨会话检索与通过 `/send` 再次回传；文件保留在本地原位置，不索引临时文件，不造网盘。
  - 选择性遗忘（`wanda forget`）：支持按会话、时间范围＋关键词或记忆／主题条目预览并执行删除，在 `state/forgotten.json` 写入血缘抑制规则，确保后续 `/review`、`/history` 与检索全部跳过命中项，防止已遗忘内容在下次复盘中被重新提炼回来。
- [ ] 受控的外部事件触发入口（Event / Webhook Trigger）
  - 提供受控的本地事件触发入口（如 `wanda trigger` CLI、loopback HTTP webhook 或 Unix socket），补齐 Cron 轮询之外的事件驱动能力（对接邮件到达、PR／CI 状态、本地目录或长任务变更、远端主机告警等）。
  - 明确安全模型：受信发送方／来源白名单、每条外部事件起独立隔离会话、不回补历史、默认只读不静默外发、绝不向公网裸奔暴露端口；支持前置过滤、事件去重、节流与冷却，并接入统一来源声明语法与历史写入污点标记（标为 `untrusted`，不直接晋升长期记忆）。
- [ ] 跨 Bot 通信与异构任务委派（Relay / Mailbox）
  - 复用 `wanda trigger` 或轻量受保护信封协议，打通本机多 profile 以及远端主机节点之间的定向消息投递、任务委派与结果回执，让绑定不同 Agent 与模型（如 `agy`/Gemini 与 `pi`/GPT/DeepSeek）的分身按专长协作，避免人工复制粘贴路由。
  - 守住协作安全边界与协作体验：信封强制携带跳数上限（防循环委派烧额度）与有界超时，采用统一来源声明语法（`[From 来源 · 类型 · 权限等级]` + 防伪造转义）与 `untrusted` 污点标记，跨 Bot 请求不享有免审特权，始终受目标 Bot 自身权限与白名单约束；支持多子任务委派的扇出汇聚屏障（全部结案合并一轮唤醒主 Bot，主人消息随时插队）、子 Bot 漏调回执时的静默自动回传，以及停止指令沿委派链生效（记住主人取消的任务意图，阻止主 Bot 收到失败回执后通过自动重试或重新委派绕回，直到主人重新发起）。
- [ ] 跨 Bot 共享资源排队（与 Multi-profile / Relay 配套）
  - 为 Wanda 调度的协作任务建立轻量独占资源声明机制（如本机 Chrome CDP 浏览器、共享知识库子目录或具体文件），并非操作系统级全局文件锁。
  - 检测到资源冲突时自动排队并向主人展示当前占用者，待占用任务完成或取消后自动释放并依次续跑，避免多 Bot 或 Cron 与交互会话同时操作同一浏览器／目录互相踩踏。
- [ ] 长期运行的可观测性、`/stats` 轻量统计面板与无人值守用量预算（Observability & Budget）
  - 沉淀本地轻量脱敏运行指标，按 profile、定时任务、通道（Telegram／Paseo）、话题与技能维度记录执行次数、耗时、成功率与异常分类（保持文件有界、权限 `0600` 与严格脱敏）。
  - 补齐事前刹车（无人值守预算控制）：支持按 profile／任务设置日／月自动运行次数、累计执行时长及（后端支持时的）token／估算费用上限；超限仅暂停自动无人值守任务并静默记账，始终保留主人手动聊天畅通（明确为调度准入控制，不保证硬性截断上游账单）。
  - 提供纯本地只读、零 token 消耗的 Telegram `/stats [7d|30d|all]` 斜杠命令与 `wanda stats` CLI，作为不造 Web UI 的轻量“文字版统计面板”：按手机端友好卡片汇总个人资产体量（`MEMORY.md` 占比、主题笔记数、技能活跃／闲置分布、历史归档规模、待审提案与 `/inbox` 计数）、通道与话题交互次数／耗时／异常分布，以及 Cron 执行统计与无人值守预算进度，不打断运行中任务。
  - 提供 `wanda cron runs <id>`（及对应只读查询）查看单个任务的近期执行轨迹、跳过原因、投递状态与耗时分布，不做重型系统体检。
- [ ] 行为回归基准（Golden Set，随时可做）
  - 维护 20–30 条脱敏真实历史对话切片（覆盖记忆提炼边界、技能原位修订、敏感路径拦截、边界拒答等高频退化点），支持离线跑 ACP 模拟供改动提示词或模板前快速人工复核，防止代码单测全绿但提示词质量静默退化；不建重型评测平台。

## 远期观察（暂不排期）

以下方向按未来实际需求或数据体量再评估，当前不进入排期：

- [ ] 历史检索与轻量语义召回增强（含原 P2 Phase 5 派生 SQLite trigram 搜索缓存、会话级摘要索引或轻量本地语义召回，待真实历史体量明显增大后再评估）。
- [ ] 从指定消息分支会话（如 `/topic fork`；后端支持原生 fork 时利用原生能力，不支持时不把摘要重建伪装成精确分支）。
- [ ] 模型盲区凭据托管（Vault，本机凭据库对模型不可见明文）。
- [ ] 复杂多字段表单交互支持（URL、数值、布尔开关等）。
- [ ] 轻量扩展面（声明式白名单生命周期钩子 `hooks.json` 或双向本地 Unix socket RPC），视真实自动化需求再评估。

## 明确不做（设计边界）

为守住 Wanda 轻量、可控、零冗余依赖的单人定位，以下能力明确不做：

- 语音消息入站转写与可选语音回复：移动端系统自带语音输入法已足够高效准确，不在 Bot 侧引入额外的音频转写或语音合成链路。
- 通用 LLM API 路由网关与跨上游自动故障切换：Wanda 不内置模型 SDK、不接管 OAuth 凭据或 API 转发，也不做单会话内跨引擎静默回退；多模型生态通过 per-profile 绑定本机原生 Agent CLI（`agy`／`pi`）自然获得。
- 重型系统体检与内置一键备份迁移工具：依赖极简目录结构（`~/.wanda`）本身的清晰性，偶发备份迁移直接通过与 Agent 对话打包即可，不额外构建重型诊断或迁移框架。
- 多平台聊天适配器大杂烩与多人协作看板：聚焦单人 Telegram 私聊 + Paseo/ACP 共享大脑双入口，不扩展为全平台消息网关或多人团队协作系统。
