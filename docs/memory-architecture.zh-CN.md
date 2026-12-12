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

每次开启新会话（`/new` 或新 ACP session）的首条普通消息时，Wanda 按三级结构组装冻结快照，后续回合全程命中 Prompt Cache：

### L0 常驻冻结层

- 共享基座：`~/.wanda/shared/USER.md`（若仅含注释模板或为空则零注入）。
- 角色设定：`workspace/BOT.md`（身份、语气、领域边界，上限 32 KiB；局部规则可覆盖 `USER.md` 中的通用语气，但绝不覆盖系统安全边界）。
- 活跃花名册：当存在多个 Bot 时，动态提取各 Bot `BOT.md` 首段生成只读名录（上限 2 KiB；单 Bot 零注入）。
- 核心记忆：`workspace/MEMORY.md`（上限 16 KiB）。

### L1 极简主题目录层

- 仅当 `workspace/memory/` 存在有效 `.md` 主题笔记时才会注入；目录不存在时严格零额外字节注入。
- 网关直接扫描目录内各文件顶部元信息，拼出极简清单（最多展示 32 条、上限 2 KiB，超出部分以 `[… N more topics omitted]` 标明）：
  `- wanda: Wanda 个人 AI 网关项目 [cwd-bound, until 2026-12-31]`
- 不加载正文，仅占几百字节，让 Bot 知道自己手头有哪些主题口袋，聊到相关内容时可自主调用 `memory_read({ topic })` 按需展开。

### L2 按需正文展开层

无需向量检索，按确定性信号自动预载最多 2 份未过期主题正文（每份自动加载上限 8 KiB，不挤占 `MEMORY.md` 的 16 KiB 核心预算；需要全文时随时调用 `memory_read({ topic })` 读取完整 16 KiB）：

1. 显式提及（最高优先级）：首条消息明确提到 `memory/<slug>.md` 时直接解析并加载（不受 32 条索引展示上限限制）。
2. 话题绑定：Telegram 私聊开启 Threaded Mode 时，当前 `threadId` 命中主题 frontmatter 中的 `topics`（或 `threads`）。
3. 目录绑定：当前会话 `cwd` 等于或位于主题 frontmatter 声明的 `cwd` 目录之下（且该目录位于 `ALLOWED_CWD_ROOTS` 内、不命中敏感或受保护路径）。

若主题已超过 `until` 日期，L1 目录中仍会标出 `expired YYYY-MM-DD` 提醒可见，但不再自动预载正文，避免过期项目占用上下文。

## 三、主题文件格式（`workspace/memory/<topic>.md`）

文件名必须是小写 ASCII slug（`a-z`、`0-9`、`-`、`_`，最长 48 字符，如 `wanda.md`、`client-acme.md`）。

顶部支持可选的轻量 `---` frontmatter（上限 40 行／4 KiB，零外部 YAML 依赖；首行 `---` 保留作 frontmatter 起始符）：

```markdown
---
summary: Wanda 个人 AI 网关项目背景
cwd: ~/Code/Wanda
topics: 42, 88
until: 2026-12-31
locked: false
---

- 默认后端为 agy acp，保留 pi --mode rpc 备选（as of 2026-12-11）
- 发布前核对 docs/reference.md 与 site/ 首页文案
```

字段说明：

- `summary`（可选）：L1 极简索引展示的一行摘要；省略时自动取正文首个非空标题或文本行。
- `cwd`（可选）：逗号分隔的绑定工作目录，支持绝对路径与 `~/...`。
- `topics` / `threads`（可选）：逗号分隔的 Telegram 话题 `threadId` 数字。
- `until`（可选）：`YYYY-MM-DD` 有效期；也可直接写在正文首行标题末尾的 `· until YYYY-MM-DD`。
- `locked`（可选）：设为 `true`（或文件权限设为只读如 `chmod 400`）后，拒绝一切协作写入与恢复覆盖，返回 `locked` 与 `stopRetry: true`；需人工在磁盘解锁。若首行开启 `---` 但未闭合、超 40 行／4 KiB、或 `locked` 为空／存在冲突值，系统一律 fail-closed 视作已锁定，绝不静默放行覆盖。

## 四、主题记忆何时写入、更新、锁定与删除？

- 创建与更新：
  - 对话内协作写入与主动轻提醒：在聊天中直接告诉 Bot“把这条记进 `wanda` 项目记忆”，Bot 调用 `memory_read({ topic: "wanda" })` 与 `memory_write({ topic: "wanda", expectedVersion, ... })` 精确写入；当存在已登记的未锁定主题且某回合产出关键项目决策或踩坑时，Bot 还会在回复末尾附一句克制的轻提醒询问是否记入对应 `memory/<topic>.md`（普通日常保持静默、跳过 `[locked]` 主题、绝不未经确认暗中写盘）。
  - `/review` 增量复盘与审批落盘：运行 `/review run`（或自动复盘）时，模型会看到现有未锁定主题笔记，自动把项目／领域相关的稳定事实、更新或清理分流为带 `topic` 标记的待审提案，同时对未锁定主题正文执行零模型 `· until YYYY-MM-DD` 过期扫描；提案经你在 Telegram 卡片或 CLI 批准后落盘并自动留存改前备份（锁定主题与未知 slug 一律拒绝）。
  - 命令行与手动编辑：支持 `wanda memory write '<JSON>' --topic <slug>` 或任意编辑器直接修改。
- 过期停用：frontmatter 中的 `until: YYYY-MM-DD` 过期后自动停止 L2 预载并在 L1 标出 `expired`；正文中的阶段性行尾 `· until YYYY-MM-DD` 条目还会由 `/review` 零模型扫描产出删除提案供你审批，但绝不会静默删除整份主题文件。
- 锁定保护：写入 `locked: true` 或 `chmod 400` 即可防止任何协作写入、`/review` 审批与恢复覆盖。
- 删除清理：Wanda 绝不会在后台静默删除整份主题文件。项目结束后可由你手动删除或归档，或通过 `memory_write`／`/review` 的 `remove`/`patch` 精简条目。

## 五、防熵增纪律与改前轻备份

### `/review` 防熵增（核心 `MEMORY.md` 与未锁定 `memory/<topic>.md`）

- 时间锚点：带变化属性的事实快照标 `(as of YYYY-MM-DD)`；有时效的阶段性条目在行尾加 `· until YYYY-MM-DD`。
- 零模型确定性过期扫描：运行 `/review run`（或自动复盘）时，对 `MEMORY.md` 与符合条件的未锁定 `memory/<topic>.md` 正文（完整保留主题 frontmatter 及首行文件级 `· until`，自动跳过锁定／畸形／超 16 KiB／安全扫描命中的主题，遵循 256 份发现上限与单轮 8 条提案上限）中严格早于当日的行尾 `· until YYYY-MM-DD` 条目，无需调用大模型即自动生成待审 `remove` 提案（不消耗单日模型配额）；拒绝后按稳定内容身份永久抑制，不再重复打扰。
- 指针优于抄录、退役实体联动 `batch` 清扫、拦截一次性验证码／回执流水，以及对仅出自助手回复的数字／路径／URL 标注 `assistantOnlyTokens` 核验预警。

### 改前纯文本轻备份与一键预览恢复

每次替换已有非空 `MEMORY.md` 或 `memory/<topic>.md`（包含 `memory_write` 与 `/review` 审批落盘）前，Wanda 会在工作区外受保护、严格私有（`0700`）的 `dirname(STATE_FILE)/memory-backups/` 目录中原子发布一份 `0600` 纯文本快照（临时文件 + `fsync` + `rename` + 目录 `fsync`，并在备份完成后、替换主文件前再次复核目标版本与锁定状态）：

- 留存策略：每个目标保留最近 10 份，全局上限 100 份，超限自动裁剪最旧快照。
- 常用命令：

```sh
wanda memory topics                         # 查看当前所有主题记忆及绑定／锁定／过期状态
wanda memory backups [--topic <slug>]       # 列出可用改前快照（最新在前）
wanda memory restore <backup-id>            # 只读预览（校验目标路径、锁、安全扫描与 16 KiB 预算）
wanda memory restore <backup-id> --yes      # 执行恢复（若当前目标有不同非空内容，恢复前同样留存快照）
```

读取与恢复均强制校验快照非空且实际 SHA-256 前缀与文件名一致，彻底拒绝截断或损坏快照。
