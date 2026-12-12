# Wanda 使用边界与日常工作流指南

[English](./usage-guide.md) | 简体中文 · [返回 README](../README.zh-CN.md) · [Paseo 接入指南](./paseo.zh-CN.md) · [记忆架构指南](./memory-architecture.zh-CN.md) · [产品设计哲学](../PHILOSOPHY.zh-CN.md) · [演进路线](../TODO.zh-CN.md)

## 核心原则：按“资产复利”和“上下文纯度”划分入口

在日常工作流里，我们同时拥有原生 Agent CLI（`agy` / `pi`）和建在其上的 Wanda（Telegram + Paseo 共享大脑）。到底什么时候直接裸用 Agent，什么时候走 Wanda？

最清晰的判断方法是排除法：先划出适合直接裸用 Agent 的三类场景（约占日常 20%–30%）；除此之外，只要这件事围绕你个人的长期事务、希望沉淀可复利的个人数据资产，就一律走 Wanda（约占 70%–80%）。

## 什么场景适合直接裸用 Agent CLI（约 20%–30%）

裸用 `agy` 或 `pi` 不是为了省那点记忆 Token，而是为了保持工作上下文高度纯粹，同时避免把大量一次性工程噪音灌进你的个人历史归档：

### 1. 纯代码仓库内的埋头重活

例如在独立 git worktree 里集中重构一个模块、批量修复几十个单元测试、反复跑编译与日志排查。这类任务的唯一真相来源是代码库本身和项目里的 `AGENTS.md`，不需要掺杂你的个人生活偏好或其他项目背景；大量报错与调试日志写进个人 `history/`，反而会降低日后检索个人历史的信噪比。

### 2. 需要“绝对白纸视角”的任务

例如以陌生读者的视角审阅一份开源文档、对某个新方案做完全中立的评审、或者在干净环境里复现和排查问题，不希望模型被你过往的习惯和历史结论先入为主地带偏。

### 3. 一次性脚本化批处理

例如用 `pi -p` 或 `agy -p` 批量跑几十篇文档摘要、做结构化数据清洗或执行自动化评测。这类单轮、无状态、无需留档的任务直接调用裸 CLI 最轻最快。

## 除此之外：默认一律走 Wanda（约 70%–80%）

只要不属于上面三类场景，并且符合“值得长期积累、越用越懂你”的特征，就应该默认通过 Wanda 完成（手机端用 Telegram，桌面端通过 `wanda paseo` 接入 Paseo——`agy` Bot 走 `wanda acp-proxy`，`pi` Bot 走 `paseo-wanda-brain`，详见 [Paseo 接入指南](./paseo.zh-CN.md)）：

- 日常沟通、灵感捕捉、思考推演、方案决策与信息整理；
- 跨项目统筹、需要依赖你个人偏好和长期背景的工作；
- 任何未来可能回头检索的讨论（自动进入脱敏 `history/YYYY-MM.jsonl`，随时可查）；
- 涉及个人工作流、专属技能打磨、定时巡检与主动触达的任务；
- 未来的异构多 Bot 协作与按专长委派的任务。

每一次通过 Wanda 完成的对话，都在给你的长期记忆、专属技能和历史归档叠加复利。

## 算一笔 Token 账：带着大脑运行其实很轻

很多人担心“默认走 Wanda 会因为携带长期记忆和技能而白白烧掉大量 Token”。按 Wanda 的实际预算与缓存机制算下来，这部分固定开销其实非常克制：

- 硬预算封顶：`acp-proxy` 通道内置指令上限 4.5 KiB（Telegram 通道 7 KiB），`wanda-brain` MCP 基础三个工具定义约 2.4 KiB（配置 `KNOWLEDGE_ROOT` 启用完整五件知识库原语后，八个工具定义总计控制在 6.5 KiB 以内），跨目录技能仅注入极简目录索引（未绑定知识库时上限 4 KiB，绑定 `KNOWLEDGE_ROOT` 后条件扩展至 12 KiB，绝不注入技能正文），`MEMORY.md` 硬顶 16 KiB（日常精简维护通常在 2–6 KiB）。
- 首轮冻结与 Prompt Cache：每次新会话首轮合计仅增加约 3,000–8,000 tokens，不到现代长上下文窗口的 1%。由于 Wanda 严格坚持首轮冻结快照、绝不在中途改写系统前缀，整个会话后续十几轮几乎全部命中 Prompt Cache，边际成本极低。
- 净收益通常为正：真正消耗 Token 的是大文件读取、长工具日志和反复返工。只要 Wanda 凭着长期记忆和既有技能帮你少走一两轮弯路，省下的 Token 就远超首轮注入的成本。

## 主动沉淀：让个人数据资产滚雪球而不膨胀

日常对话会自动归档到 `history/YYYY-MM.jsonl`，但真正把原始对话转化为高密度长期资产，需要定期做两件极轻的主动沉淀动作：

### 1. 用 `/review run` 提炼长期记忆

- 阶段性或每几天运行一次 `/review run`（或在终端运行 `wanda review run`，也可按需开启 `REVIEW_AUTO_ENABLED=true` 定期只读扫描）。
- Wanda 会拉起隔离的只读会话，仅审视新增交互历史，同时面向 `MEMORY.md` 与符合条件的未锁定 `memory/<topic>.md` 主题笔记生成结构化提案——自动将项目／领域级事实分流到对应主题、对过期 `· until YYYY-MM-DD` 条目执行零模型清理扫描，并提出精准的 `patch`／`remove` 清理建议（日常对话中存在已登记未锁定主题时，产出关键项目决策或踩坑后 Bot 也会附一句克制轻提醒，经你确认后写入）。
- 你只需在 Telegram 卡片上审阅后一键批准或拒绝，落盘前自动在 `state/memory-backups/` 留存纯文本改前快照，让 `MEMORY.md` 与各份主题笔记长期保持在各自 16 KiB 以内的高信噪比状态（详见 [记忆架构指南](./memory-architecture.zh-CN.md)）。

### 2. 用 `/skills draft` 与 `/skills audit` 打磨专属技能

- 当你在一次真实任务中跑通了可复用的多步工作流、踩出了新坑，或纠正了某个重复任务的做法时，趁着当前会话里还保留着完整执行上下文，直接发送 `/skills draft`（或点击回合后的轻提醒按钮）。
- Agent 会优先原位修订本次用过的既有技能或同类技能（而非堆叠补丁，更不把流程规则重复塞进 `MEMORY.md`），提交结构化提案后由你在 Telegram 一键审批落盘，并自动写入快照回滚账本。
- 隔一段时间执行一次本地只读的 `/skills audit`（或 `wanda skills audit`），及时发现长期闲置、重叠或高摩擦的技能，保持技能库精干锋利。

### 3. 挂载知识库后的日常速记与结构体检

- 配置 `KNOWLEDGE_ROOT` 后，无需切 `cwd` 即可在任意会话用 `knowledge_overview`、`knowledge_search`、`knowledge_links` 查阅目录与双向链接；手机端随手灵感可直接发 `/note`（零 Token 本地直写收件箱）或让 Agent 调用 `knowledge_capture`。
- 可在 `schedules.json` 配一条每周只读巡检任务调用 `knowledge_health` 并开启 `heartbeat: true`（详见 [完整参考手册](./reference.zh-CN.md#定时任务与主动触达cron--heartbeat)），无断链、损坏 frontmatter 或同步冲突时返回 `[[NO_NOTIFY]]` 保持静默，有异常才推送摘要。
- 若尚未建立自己的待办规划、联系人管理、收件箱整理与对话存档，或日常倾听减压工作流，可按需从仓库 `templates/skills/` 选用 `knowledge-tasks`、`knowledge-contacts`、`knowledge-inbox-triage`、`relax` 四份模板（默认不自动注入，避免与已有知识库技能冲突）。

## 推荐的日常闭环节奏

- 思考、规划、跨项目推进与个人日常助理事务：默认走 Wanda（Telegram 随时聊 + Paseo 共享大脑干重活），自然积累历史与上下文。
- 进入具体代码仓库做纯工程重活、白纸视角评审或批量脚本跑数：在 Paseo 或终端直接开裸 `agy` / `pi`，保持上下文干净不污染个人归档；若期间提炼出跨项目可复用的经验，事后顺手在 Wanda 会话里记入记忆或用 `/skills draft` 沉淀下来。
- 定期通过 `/review run` 收割长期记忆，通过 `/skills draft` 与 `/skills audit` 进化专属技能，让你的个人数据资产越用越准、越用越轻快。
