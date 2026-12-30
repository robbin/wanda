# Wanda 分层记忆架构与三级渐进加载指南

[English](./memory-architecture.md) | 简体中文 · [返回 README](../README.zh-CN.md) · [日常工作流指南](./usage-guide.zh-CN.md) · [详细参考手册](./reference.zh-CN.md)

Wanda 的长期记忆体系坚持极简纯文本原则：记忆本身不引入向量数据库，也不维护容易漂移的独立索引数据库，全部记忆资产以可读 Markdown 留在本地磁盘，通过与 Skills 同构的三级渐进加载（Progressive Disclosure）在低 Token 开销与高召回准确度之间取得平衡（对话历史归档同样以月度明文 JSONL 为唯一事实源，仅在受保护状态目录维护可随时重建的私有 SQLite FTS5 搜索缓存）。

## 一、四层边界：各司其职，杜绝双份事实源

| 层级 | 文件位置 | 加载方式与预算 | 放什么 | 不放什么 |
| --- | --- | --- | --- | --- |
| 共享基座 | `~/.wanda/shared/USER.md` | L0 常驻（只读，8 KiB） | 跨所有 Bot 共用的主人画像、通用沟通与交付习惯、本机共享环境 | 单个 Bot 人设、单个项目细节 |
| 核心长期记忆 | `workspace/MEMORY.md` | L0 常驻（16 KiB） | 跨任务、跨目录高频成立的 Bot 专属事实、偏好与关键决策 | 某个项目的琐碎背景、长文档正文、一次性验证码／流水号 |
| 主题／项目记忆 | `workspace/memory/<topic>.md` | L1 索引常驻（2 KiB）+ L2 按需展开（独立 16 KiB／份，自动预载截断至 8 KiB） | 围绕特定长期项目、客户、课程或领域的“活背景”（阶段目标、对接人、环境坑位、关键指针） | 仓库自有 `AGENTS.md` 规范、整篇知识库文章 |
| 知识库与仓库文档 | `<KNOWLEDGE_ROOT>` / 仓库 `AGENTS.md` | 工具检索按需读取 | 正式笔记、结构化资料、项目产物与代码工程规范 | 零散对话状态 |

一句话区分 `memory/<topic>.md` 与知识库：知识库保存“资料与正式产出”，`memory/<topic>.md` 保存“和你一起推进这个项目时，Bot 需要随时记得的协作备忘”。凡是知识库或仓库文档里已经写清的规则，记忆中只留一条路径指针，不抄录正文。

## 二、三级渐进加载（L0 → L1 → L2）

Wanda 在新会话的首条普通消息中注入会话指令快照。两次上下文压缩之间，快照保持冻结，便于后续回合命中 Prompt Cache。压缩后，Wanda 在下一条符合条件的消息中重新读取并注入完整的 L0/L1 快照，包括通道指令、安全基线、下列文件（含 Memory Flush 刚写入 `MEMORY.md` 的内容）及适用的主题、技能和知识库索引。尚未告知的技能变更也会一并提示。

- Telegram 和 `wanda/core` 在手动 `/compact` 成功或收到 Pi、Claude、Codex 明确的自动压缩完成信号后刷新。不会根据 token 用量下降推断压缩，显式 `/resume` 本身也不触发刷新。
- `wanda acp-proxy` 仅在成功转发手动 `/compact` 且收到 `end_turn` 成功响应后刷新。待注入状态只保存在代理进程内，加载或恢复会话本身不触发注入。

### L0 常驻冻结层

- 共享基座：`~/.wanda/shared/USER.md`（若仅含注释模板或为空则零注入）。
- 角色设定：`workspace/BOT.md`（身份、语气、领域边界，上限 32 KiB；局部规则可覆盖 `USER.md` 中的通用语气，但绝不覆盖系统安全边界）。
- 活跃花名册：当存在多个 Bot 时，动态提取各 Bot `BOT.md` 首段生成只读名录（上限 2 KiB；单 Bot 零注入）。
- 核心记忆：`workspace/MEMORY.md`（上限 16 KiB）。

### L1 极简主题目录层

每次生成的索引最多列出 32 个主题，上限 2 KiB，例如 `memory/wanda.md (2026-01-02) — Wanda 发布流程`。用文件修改时间（mtime）近似表示活跃时间，最近修改的排在前面，同一时间按主题名升序排列。日期为 UTC。没有主题时不注入索引。

长会话中要核对新主题或避免重复建题，可不带参数调用只读工具 `memory_list`，或运行 `wanda memory topics`。两者最多列出最近的 256 个主题，不返回正文。摘要取自首行，有安全警告时显示 `[unsafe reference omitted]`。

`memory/.dormant/` 中的休眠主题不参与索引、自动加载和 Review。用 `memory_list({includeDormant:true})` 发现休眠主题，用 `memory_read({topic:"wanda",dormant:true})` 只读查阅。休眠期间保留原名，按活跃路径读取、写入和恢复均返回 `topic_dormant`，仍可预览原生备份。若两处同时存在同名文件，须手动解决冲突。

宿主可用 `wanda/core` 的 `listDormantTopics`、`memorySleepTopic` 和 `memoryWakeTopic` 响应用户明确操作，移动时须带当前版本。`memoryMergeTopics` 在同一把锁内校验两个活跃版本，分别备份非空原件，发布已审阅的正文，再删除或休眠源主题。合并不保证双文件原子性：收到 `partial: true` 时，先核对两份文件、返回的 `targetVersion` 和备份 ID，再决定如何恢复。遇到 `stopRetry` 禁止自动重试。

### L2 按需读取正文

在触发首次注入或压缩后重注的消息中明确提到 `memory/wanda.md` 时，自动带入正文（最多两份，每份最多 8 KiB）。此后可随时用 `memory_read` 传入 `topic: "wanda"` 读取当前版本。目录、论坛话题和普通关键词都不会触发预载。

## 三、主题文件格式

`workspace/memory/<topic>.md` 是普通 Markdown，每份独立 16 KiB。文件名用小写字母、数字、连字符或下划线，以字母或数字开头，最多 48 个字符。

```markdown
# Wanda 发布流程
- 发布前核对离线测试结果（截至 2026-06-01，线索：发布检查清单）。
```

保留日期和能检索到原对话的关键词，必要时用 `session_search` 结合时间范围追溯，不要复制整篇文档。

## 四、创建与维护

先用 `memory_read` 读取版本，再用 `memory_write` 做精确修改；新建时版本为 `missing`。冲突后重新读取并核对。用户可以在对话中直接要求更新；复盘只对已有主题提出修改，批准后才写入。

若 `memory_write` 成功写入后主题文件超过 4 KiB，结果会附带 `hint: "topic_growing_large"`。这是整理建议，不改变容量上限：主题中保留当前阶段、关键决策和指针，详细参考资料可另存，例如放入已配置的知识库。Wanda 不会据此自动迁移或删除内容。`MEMORY.md` 不会收到该提示。

找不到原文或匹配到多处时，工具可提供最多 5 条脱敏片段，仅供定位，不能直接当作替换内容。脱敏和批量操作中的中间修改可能改变行号，因此片段不标行号。

升级时请检查旧文件：旧元数据变成普通正文，不会自动迁移。建议把标题移到第一行。原有的 `locked`、只读文件权限、绑定和文件级过期规则都不再提供应用层保护；不希望 Agent 修改的笔记应放在受管目录之外。

## 五、防熵增纪律与改前轻备份

### `/review` 防熵增（核心 `MEMORY.md` 与 `memory/<topic>.md`）

- 时间锚点：带变化属性的事实快照标 `(as of YYYY-MM-DD)`；有时效的阶段性条目在行尾加 `· until YYYY-MM-DD`。
- `/review` 对已过期的行尾 `· until YYYY-MM-DD` 条目生成待审删除提案，跳过代码围栏、歧义行、过大或安全扫描命中的主题。纯扫描不消耗模型配额；拒绝后 30 天内不再建议对同一文件执行相同操作（最多保留最近 500 条指纹）。
- 指针优于抄录、退役实体联动 `batch` 清扫、拦截一次性验证码／回执流水，以及对仅出自助手回复的数字／路径／URL 标注 `assistantOnlyTokens` 核验预警。

### 改前纯文本轻备份与一键预览恢复

每次替换已有非空 `MEMORY.md` 或 `memory/<topic>.md`（包含 `memory_write` 与 `/review` 审批落盘）前，Wanda 会在工作区外受保护、严格私有（`0700`）的 `dirname(STATE_FILE)/memory-backups/` 目录中原子发布一份 `0600` 纯文本快照（临时文件 + `fsync` + `rename` + 目录 `fsync`，并在备份完成后、替换主文件前检查目标文件与协作锁）：

- 留存策略：每个目标保留最近 10 份，全局上限 100 份，超限自动裁剪最旧快照。
- 常用命令：

```sh
wanda memory topics                         # 查看主题文件与首行摘要
wanda memory backups [--topic <slug>]       # 列出可用改前快照（最新在前）
wanda memory restore <backup-id>            # 只读预览（校验目标路径、安全扫描与 16 KiB 预算）
wanda memory restore <backup-id> --yes      # 执行恢复（若当前目标有不同非空内容，恢复前同样留存快照）
```

读取与恢复会检查快照的 SHA-256 前缀；不匹配时拒绝恢复。
