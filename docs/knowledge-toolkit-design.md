# Wanda 通用知识库能力底座与可选场景模板设计（Knowledge Toolkit）

[返回 README](../README.zh-CN.md) · [产品设计哲学](../PHILOSOPHY.zh-CN.md) · [知识库绑定设计](./knowledge-workspace-design.md) · [演进路线](../TODO.zh-CN.md)

## 一、背景与设计原则

在完成「大脑私有、知识库显式绑定」（见 [知识库绑定设计](./knowledge-workspace-design.md)）后，Wanda 已经可以通过 `KNOWLEDGE_ROOT` 挂载任意 Markdown / Obsidian 知识库，并通过 `wanda-brain` MCP 提供基于 `rg` 的 `knowledge_search`。

但在日常跨目录协作（手机 Telegram 随手沟通、Paseo 切到代码仓库干活、Cron 后台巡检）中，仅靠一个关键词检索工具仍有明显缺口：

1. 缺乏全局视野：不切 `cwd` 时，Agent 看不清知识库的目录结构与近期编辑焦点，只能盲猜关键词搜索。
2. 缺乏关系能力：Markdown / Obsidian 知识库的核心资产之一是双向链接（`[[wikilink]]` 与相对路径链接），但让模型靠手工 `grep` 查反链、判断断链或评估改名影响面，既慢又容易遗漏。
3. 缺乏安全的跨目录快速输入通道：手机端随手记录碎片想法、链接或对话摘录时，需要一个不依赖当前 `cwd`、不越权碰正式分类目录的轻量收件箱写入入口。
4. 缺乏通用的结构体检：断链、孤立页、损坏的 YAML frontmatter、Syncthing / iCloud 同步冲突文件等结构问题，完全可以通过确定性扫描秒级完成，无需依赖业务目录约定。
5. 跨目录技能索引截断：当前 `src/bridge/skills.ts` 的跨目录技能索引受 4 KiB 预算与字母序排序限制，当知识库技能数量较多时，靠后的维护与领域技能（如 `crm`、`ingest`、`lint`、`query`、`save`）会被省略，导致跨目录不可见。

### 为什么不直接改造用户知识库里的“四件套”

重度用户知识库内原有的维护技能（如 `ingest`、`lint`、`query`、`save`）与个人业务目录、权威文件口径、归档边界深度绑定，且可能被多个外部 Agent（Claude Code、Codex、Pi 等）直接打开知识库时共同使用。

因此，本设计坚持「不动用户私有四件套，另建 Wanda 通用知识库底座」的原则，遵守四条设计边界：

1. 零业务目录假设：Wanda 内置的通用能力绝不硬编码任何业务目录（如 `Writing/`、`Wealth/`、`CRM/`、`LifeOS/`），适用于任何结构的 Markdown / Obsidian Vault。
2. 确定性引擎优先：凡是能用 `rg` 与 Node 确定性扫描解决的结构问题（检索、概览、反链、断链、frontmatter 语法、同步冲突），一律下沉到 Wanda 本地工具完成，把简洁、有界、脱敏后的结构化事实交给模型做判断与总结。
3. 默认只读 + 极小写入面：底座工具以只读为主；唯一写入工具 `knowledge_capture` 严格锁定在收件箱目录内，绝不触碰正式知识目录与 `Archive/`。
4. 完全向下兼容、不与用户技能冲突：未配置 `KNOWLEDGE_ROOT` 时零工具新增、零提示词变化；已配置时与知识库内既有技能和平共处、互补增强。

### 两层能力模型

为了避免把“通用知识库底座”和“个人生活应用”混为一谈，能力清晰拆分为两层：

- L1 通用知识库底座（Core Toolkit）：只要配置了 `KNOWLEDGE_ROOT` 即自动激活。由 `wanda-brain` MCP 提供 5 个正交原语工具（已有 `knowledge_search`，新增 `knowledge_overview`、`knowledge_links`、`knowledge_health`、`knowledge_capture`），覆盖“查、看、联、检、收”闭环。
- L2 可选场景技能模板（Optional Starter Recipes）：针对待办安排（Tasks）、联系人维护（CRM）、通用收件箱整理等强意见型个人助理场景，作为独立模板技能提供，不默认注入、不强制目录规范、不覆盖用户知识库里已有的专属技能。

## 二、整体架构与组件边界

```text
Telegram / Paseo / Cron / Multi-profile Bots
                    │
                    ▼
         Wanda Bridge & ACP / Pi Host
         ├── Session Instructions（精简知识库说明 + 优化后的跨目录技能索引）
         ├── Permission Policy（READ_ONLY 白名单 / 受控写入门控）
         └── wanda-brain MCP Server（仅在配置 KNOWLEDGE_ROOT 时挂载）
                    │
                    ├── knowledge_search   （已有 · 只读 · rg 检索）
                    ├── knowledge_overview （新增 · 只读 · 目录地图与近期动态）
                    ├── knowledge_links    （新增 · 只读 · 出链/反链与改名预览）
                    ├── knowledge_health   （新增 · 只读 · 纯结构健康扫描）
                    └── knowledge_capture  （新增 · 受控写入 · 收件箱快速捕获）
                    │
                    ▼
          src/bridge/knowledge-fs.ts（共享安全遍历、rg 引擎、解析与脱敏层）
                    │
                    ▼
             KNOWLEDGE_ROOT（任意 Markdown / Obsidian Vault）
             ├── AGENTS.md（用户自有结构与业务规范，保持不动）
             ├── Inbox/ 或 Notes/Inbox/（收件箱目录）
             ├── .agents/skills/（用户私有四件套与领域技能，保持不动）
             └── 用户的任意业务目录...
```

### 与用户既有技能的分工关系

| 维度 | Wanda L1 通用知识库底座 | 用户知识库既有技能（如四件套 / `crm`） |
| --- | --- | --- |
| 定位 | 跨目录通用确定性引擎与速记入口 | 贴合个人目录与业务语义的深度工作流 |
| 目录假设 | 仅认识 `KNOWLEDGE_ROOT` 与可选收件箱 | 认识完整业务目录树、权威文件与业务模板 |
| 典型协作 | `query` 调用 `knowledge_search` 与 `knowledge_links` 提速；手机随手用 `knowledge_capture` 落入收件箱，再按需用 `ingest` 深度分发；`lint` 可复用 `knowledge_health` 的结构结果再叠加业务规则 | 保留全部个人定制逻辑，独立于 Wanda 运行时之外也可被其他 Agent 直接使用 |
| 多用户通用性 | 100% 面向所有 Wanda 用户开箱即用 | 由每个用户按自身需求演进 |

## 三、L1 通用知识库底座：MCP 工具详细设计

### 3.1 共享基础层（`src/bridge/knowledge-fs.ts`）

当前 [knowledge-search.ts](file:///Users/robbin/Code/Wanda/src/bridge/knowledge-search.ts) 已包含一套非常严谨的安全读取与 `rg` 调用实现。为避免在 5 个工具中重复拷贝安全逻辑，第一步先将公共能力抽离到 `src/bridge/knowledge-fs.ts`：

1. 根与父链校验：复用 `validateKnowledgeRoot`、`sameMemoryFile`、`directories(path)`（逐级校验父目录 `lstat`、禁止 symlink、`realpathSync` 一致性，以及 `isSensitivePath` / `isProtectedStatePath` 拦截）。
2. 统一排除目录：始终排除 `.git`、`.obsidian`、`.trash`、`.stversions`、`node_modules`、`.agents`、`.claude`、`.stfolder`、`.wrangler`（注意：`knowledge_search` 保持原有行为不变；`knowledge_overview`/`knowledge_links`/`knowledge_health` 默认排除 `Archive/`，支持 `includeArchive: true` 显式放开）。
3. 统一受控读取：`O_RDONLY | O_NOFOLLOW | O_NONBLOCK` + `fstatSync` 与读取前后 inode/mtime 复核 + `readFdBounded(..., { rejectBinary: true })` + UTF-8 严格解码。
4. `rg` 引擎与 Node 降级：统一 `rgExecutable()` 探测与带超时/缓冲区上限的 `spawnSync` 封装；本机无 `rg` 或 `rg` 超时失败时，自动降级为有界 Node 目录遍历。
5. 脱敏与路径清洗：统一 `redactHistory` 与 `textCleaner`，所有工具输出严格使用相对于 `KNOWLEDGE_ROOT` 的 POSIX 路径，不暴露宿主机绝对路径与凭据。
6. 轻量公共解析器（纯 TypeScript，零新增第三方重量级依赖，或按需复用现有轻量依赖）：
   - Frontmatter 提取与结构检查器：识别开头 `---` 块、提取 `title`/`tags`/`date`，检测未闭合块、非法 YAML 语法、疑似重复元数据块、空 `tags` 项。
   - 链接提取器：解析围栏代码块（`` ``` `` / `~~~`）与行内代码之外的以下链接形式：
     - Wikilink 与嵌入：`[[Target]]`、`[[path/Target]]`、`[[Target|Alias]]`、`[[Target#Heading]]`、`![[Target]]`
     - Markdown 相对链接：`[text](relative/path.md)`、`[text](./note.md#sec)`（自动忽略 `http://`、`https://`、`mailto:`、`file://` 与纯页内锚点 `#heading`）
   - 目标解析器：遵循 Obsidian 最短路径匹配 + 相对路径解析规则，支持省略 `.md` 后缀、URL decode 空格以及大小写敏感/不敏感文件系统兼容。

### 3.2 工具一：`knowledge_search`（已有，保持完全兼容）

- 维持现有工具名、入参 Schema 与返回格式完全不变，内部切换复用 `src/bridge/knowledge-fs.ts`。
- 仍作为全文与路径 AND 关键词检索的主入口。

### 3.3 工具二：`knowledge_overview`（目录地图与近期动态）

定位：让 Agent 在任意 `cwd` 下一次只读调用，即可摸清知识库顶层结构、最近活跃笔记、是否有 `AGENTS.md` 以及收件箱概况。

MCP Annotations：`readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false`。

入参 Schema：

```json
{
  "type": "object",
  "additionalProperties": false,
  "properties": {
    "scope": { "type": "string", "maxLength": 256, "description": "Optional relative subdirectory within KNOWLEDGE_ROOT." },
    "depth": { "type": "integer", "minimum": 1, "maximum": 3, "default": 2 },
    "recentLimit": { "type": "integer", "minimum": 0, "maximum": 20, "default": 10 },
    "includeArchive": { "type": "boolean", "default": false }
  }
}
```

返回值结构：

```json
{
  "kind": "ok",
  "scope": ".",
  "hasAgentsGuide": true,
  "inbox": { "path": "Notes/Inbox", "source": "detected", "markdownFiles": 4 },
  "summary": { "markdownFiles": 412, "directories": 38, "truncated": false, "budgetReached": false },
  "tree": [
    { "path": "Knowledge", "markdownFiles": 85, "children": [{ "path": "Knowledge/BookNotes", "markdownFiles": 32 }] },
    { "path": "Notes", "markdownFiles": 12, "children": [{ "path": "Notes/Inbox", "markdownFiles": 4 }] }
  ],
  "recent": [
    { "path": "LifeOS/Reminders/tasks.md", "updatedAt": "2026-12-11T01:20:00Z", "title": "Tasks" }
  ]
}
```

设计要点：

- `recent` 仅对排名前 `recentLimit` 的文件读取前 4 KiB 提取 `title`，不全文扫描，确保千级文件库在 200ms 内返回。
- 明确返回 `hasAgentsGuide` 与 `inbox` 探测结果，帮助 Agent 决定下一步是否需要读 `AGENTS.md` 或查看收件箱。
- 响应体硬上限 7 KiB；目录节点过多时按目录文件数排序保留主要分支并标记 `truncated: true`。

### 3.4 工具三：`knowledge_links`（出链、反链与改名影响面分析）

定位：针对某篇具体笔记（或目录）做确定性链接图谱查询，解决「谁引用了这篇笔记」「这篇引用了哪些不存在的页面」「改名/移动会影响哪些文件与行号」三类高频需求。

MCP Annotations：`readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false`。

入参 Schema：

```json
{
  "type": "object",
  "additionalProperties": false,
  "required": ["path"],
  "properties": {
    "path": { "type": "string", "minLength": 1, "maxLength": 256, "description": "Relative path to a note inside KNOWLEDGE_ROOT." },
    "direction": { "type": "string", "enum": ["backlinks", "outlinks", "both"], "default": "both" },
    "includeArchive": { "type": "boolean", "default": false },
    "limit": { "type": "integer", "minimum": 1, "maximum": 50, "default": 25 }
  }
}
```

返回值结构：

```json
{
  "kind": "ok",
  "engine": "rg",
  "target": { "path": "Writing/内容战略.md", "exists": true },
  "outlinks": [
    { "line": 14, "raw": "[[Writing/Playbook/范凯说AI品牌视觉规范]]", "resolvedPath": "Writing/Playbook/范凯说AI品牌视觉规范.md", "exists": true, "kind": "wikilink" }
  ],
  "backlinks": [
    { "path": "商业战略.md", "line": 42, "raw": "[[Writing/内容战略]]", "kind": "wikilink", "snippet": "具体平台分工见 [[Writing/内容战略]]。" }
  ],
  "counts": { "outlinks": 6, "brokenOutlinks": 0, "backlinks": 5 },
  "truncated": false,
  "budgetReached": false
}
```

实现与性能要点：

- 反链查询使用 `rg --files-with-matches --fixed-strings` 预筛候选文件：以目标笔记的 basename（不含 `.md`）和相对路径作为固定字面量候选词，先由 `rg` 在毫秒级把全库缩小到极少数候选文件，再用共享受控读取器和链接解析器逐行精确校验（过滤代码块内假阳性、确认解析后的目标确实指向该文件）。
- 即使目标文件当前已不存在（`exists: false`），也允许查 `backlinks`，专门用于排查删文件或改名后的历史残留断链。
- 配合安全移动/改名工作流：模型在移动或重命名知识库笔记前，先调用 `knowledge_links(path, direction="backlinks")`，即可拿到精确文件列表与行号，在用户确认后逐一更新非归档引用并再次调用复核归零。

### 3.5 工具四：`knowledge_health`（纯结构健康检查）

定位：不假设任何业务目录含义，用确定性扫描给整个知识库（或指定 `scope`）做结构体检，只读报告、不修改任何文件。

MCP Annotations：`readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false`。

入参 Schema：

```json
{
  "type": "object",
  "additionalProperties": false,
  "properties": {
    "scope": { "type": "string", "maxLength": 256 },
    "checks": {
      "type": "array",
      "items": { "type": "string", "enum": ["broken_links", "orphans", "frontmatter", "conflicts", "stale"] },
      "minItems": 1,
      "maxItems": 5
    },
    "staleDays": { "type": "integer", "minimum": 1, "maximum": 3650, "default": 90 },
    "maxBytes": { "type": "integer", "minimum": 65536, "maximum": 20971520, "default": 524288 },
    "includeArchive": { "type": "boolean", "default": false },
    "limitPerCheck": { "type": "integer", "minimum": 1, "maximum": 30, "default": 15 }
  }
}
```

五项纯结构检查定义：

1. `broken_links`：扫描范围内所有 `.md` 文件中的 wikilink 与相对路径链接，验证目标是否在 `KNOWLEDGE_ROOT` 内存在（目标解析按全库文件表判断，即使只检查某个 `scope` 也不会把跨目录合法引用误报为断链）。
2. `orphans`：在全库建图后，找出 `scope` 内既无入链也无出链的 `.md` 文件；自动豁免根目录 `README.md` / `AGENTS.md` 及收件箱目录内的临时捕获文件。
3. `frontmatter`：检测未闭合 `---` 块、YAML 解析错误（如 `key: -` 或非法缩进）、根对象非映射、疑似重复 frontmatter 块（正文开头分隔线包围的第二段可解析为非空映射）、`tags` 含空值或空字符串。不强制要求每个文件都必须有 frontmatter。
4. `conflicts`：扫描同步工具冲突副本（`*.sync-conflict-*`、`*conflicted copy*`、`* 2.md` 仅按明确冲突模式识别，避免误报）、0 字节空 `.md` 文件、以及超过 `maxBytes`（默认 512 KiB）的超大 Markdown 文件。
5. `stale`：列出 `mtime` 超过 `staleDays`（默认 90 天）未修改的最早 Top N 文件，仅报告路径与最后修改时间，不做业务过时判定。

返回值结构：

```json
{
  "kind": "ok",
  "scope": ".",
  "scanned": { "markdownFiles": 412, "allFiles": 530, "durationMs": 380, "budgetReached": false },
  "summary": {
    "broken_links": 2,
    "orphans": 14,
    "frontmatter": 1,
    "conflicts": 0,
    "stale": 28
  },
  "issues": {
    "broken_links": [
      { "path": "Software/Practice/mcp.md", "line": 19, "raw": "[[旧工具说明]]" }
    ],
    "frontmatter": [
      { "path": "Notes/Inbox/2026-12-10-draft.md", "reason": "unclosed_frontmatter" }
    ],
    "conflicts": [],
    "orphans": ["Knowledge/misc-note.md"],
    "stale": [{ "path": "Software/macOS/old-tool.md", "updatedAt": "2025-08-12T04:00:00Z" }]
  },
  "truncated": { "orphans": false, "stale": true }
}
```

设计要点：

- 仅读一遍文件索引即可并行/单趟完成 `broken_links`、`orphans`、`frontmatter`、`stale` 统计，避免重复 I/O。
- 为避免全库图谱被截断导致假孤立页：若全库索引命中预算上限（`budgetReached: true`），`orphans` 项显式标注 `incomplete: true` 并附提示，不把截断伪装成零入链。
- 天然适配 Cron 周检任务：用户可在 `schedules.json` 配一条每周巡检任务调用 `knowledge_health`，若 `broken_links`/`frontmatter`/`conflicts` 全为 0 则回复 `[[NO_NOTIFY]]` 保持静默，有异常才推送摘要。

### 3.6 工具五：`knowledge_capture`（受控快速捕获到收件箱）

定位：面向手机端与跨目录场景的高频速记入口，把碎片想法、链接、语音转文字或对话摘录安全落盘到知识库收件箱，零 `cwd` 切换成本，不触碰正式目录。

MCP Annotations：`readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false`。

入参 Schema：

```json
{
  "type": "object",
  "additionalProperties": false,
  "required": ["content"],
  "properties": {
    "content": { "type": "string", "minLength": 1, "maxLength": 16384 },
    "title": { "type": "string", "maxLength": 120 },
    "mode": { "type": "string", "enum": ["note", "append"], "default": "note" },
    "tags": { "type": "array", "items": { "type": "string", "maxLength": 48 }, "maxItems": 8 },
    "source": { "type": "string", "maxLength": 512, "description": "Optional http/https source URL." }
  }
}
```

收件箱路径解析规则（确定性、零强制结构）：

1. 若配置了环境变量 `KNOWLEDGE_INBOX`（相对于 `KNOWLEDGE_ROOT` 的安全相对路径，如 `Notes/Inbox`），始终使用该目录。
2. 未配置时，按确定顺序只读探测已存在的常见目录：`Notes/Inbox` -> `Inbox`。命中首个已存在的真实非符号链接目录即复用。
3. 若上述目录均不存在，自动在 `KNOWLEDGE_ROOT` 下创建 `Inbox/`（权限沿用普通目录默认，不触碰任何已有目录），并在返回值中明确返回 `inboxSource: "created_default"` 与相对路径，让用户清晰知情。

两种写入模式：

- `mode: "note"`（默认）：
  - 文件名格式：`YYYY-MM-DD-<slug>.md`（本地日期；`slug` 从 `title` 或正文首行生成，去除空白、斜杠与非法字符，用 `-` 连接，长度限 60 字符；无标题时使用 `YYYY-MM-DD-HHMMSS-note.md`）。
  - 使用 `O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW` 独占创建，绝不覆盖已有文件；重名时自动追加短序号 `-2`..`-99`（超上限报错）。
  - 自动写入简洁标准 frontmatter（`title`、`captured` ISO 时间戳、可选 `source`、可选清洗后的 `tags`）。
- `mode: "append"`：
  - 目标文件为收件箱内当日聚合页 `YYYY-MM-DD-captures.md`（若不存在则先创建带基础标题与 frontmatter 的文件）。
  - 使用与 `memory-store.ts` 同级别的文件锁或原子追加（校验 inode 与非 symlink），追加一条带 `## HH:MM`（或 `## HH:MM 标题`）的独立小节，适合一天内连发多条短灵感。

安全约束与熔断：

- 写入路径严格校验 `within(target, inboxDir)` 与全父链非 symlink / 非 `Archive/` / 非敏感路径，并在 `openSync` 后、写入任何字节前再次复核父链与 inode。需要说明的是，Node.js 标准库不提供内核级 `openat`/`renameat` 原语，因此与 `memory-store.ts` 一致，属于协作式路径护栏而非内核级 OS 沙箱（防常规越界与既定 symlink，不宣称抵抗同用户并发恶意进程在微秒级窗口偷换父目录；外部编辑器也不参与协作锁）。
- 跨 profile 共享锁：沿用 `profiles.ts` 布局将 `<wandaHome>/state/state.json` 与 `<wandaHome>/profiles/<name>/state/state.json` 统一汇聚到 `<wandaHome>/state/locks/capture-<hash>.lock`，在多 profile 共用同一 `KNOWLEDGE_ROOT` 时保证互斥且不污染 Obsidian / Syncthing 目录。
- 单次正文上限 16 KiB；`source` 仅允许 `http://` / `https://`（不含控制字符）。
- 误贴凭据防护：覆盖 PEM 私钥、已知 API Key/Token 前缀、`Bearer`、URL 认证与敏感 query 参数、JSON/YAML/ENV 带引号与不带引号敏感赋值以及 CLI `--token`/`--api-key` 参数；命中直接拒写返回 `error: "sensitive_content"`。
- 失败熔断：在 `McpSession` 中为 `knowledge_capture` 单独维护连续失败计数（与 `memory_write` 隔离），连续 3 次写入失败返回 `circuit_open` + `stopRetry: true`，防止模型无限重试。

## 四、配置、权限与双后端集成

### 4.1 新增可选环境变量：`KNOWLEDGE_INBOX`

在 [src/config.ts](file:///Users/robbin/Code/Wanda/src/config.ts) 与 `.env.example` 增加一个可选配置项：

- `KNOWLEDGE_INBOX`：默认留空。
- 校验规则：
  - 未配置 `KNOWLEDGE_ROOT` 时，若 `KNOWLEDGE_INBOX` 非空，直接报错拒绝启动（与 `KNOWLEDGE_SKILLS` 保持一致）。
  - 必须是相对路径，禁止绝对路径、禁止 `..`、禁止 `\`、禁止空字节、禁止落入排除目录（`.git`、`.obsidian`、`Archive` 等）或敏感/受保护状态路径。
  - 若目标路径已存在但不是普通目录（或是 symlink），启动校验与 `wanda doctor` 报错拒绝。
  - 若目标路径尚未存在，允许配置，`wanda doctor` 输出提示并在首次 `knowledge_capture` 时安全创建。

### 4.2 MCP 挂载与环境透传

- [src/mcp/environment.ts](file:///Users/robbin/Code/Wanda/src/mcp/environment.ts)：`BRAIN_ENV_KEYS` 追加 `"KNOWLEDGE_INBOX"`。
- [src/acp/brain-mcp.ts](file:///Users/robbin/Code/Wanda/src/acp/brain-mcp.ts)：配置了 `knowledgeInbox` 时透传 `{ name: "KNOWLEDGE_INBOX", value: config.knowledgeInbox }`。
- [src/mcp/server.ts](file:///Users/robbin/Code/Wanda/src/mcp/server.ts)：
  - 仅当 `options.knowledgeRoot` 存在时，在 `tools/list` 暴露全部 5 个 `knowledge_*` 工具。
  - 未配置 `KNOWLEDGE_ROOT` 时，`tools/list` 与原版本完全一致，不增加任何 Schema Token 开销。
  - 若单个工具 Schema 描述精简到 120 字符以内，新增 4 个工具的 Schema 总增量可控制在约 1.4 KiB 以内，对上下文预算影响极小。

### 4.3 双后端权限策略同步（关键安全点）

在 [src/backend/pi-extension.ts](file:///Users/robbin/Code/Wanda/src/backend/pi-extension.ts) 中，现有 `SPOOFED_BRAIN_MCP_PATTERN` 会拦截所有未显式登记的 `mcp__wanda_brain__*` 工具。因此必须同步更新权限白名单与策略矩阵：

1. 将以下三个只读工具加入 `READ_ONLY_TOOLS`：
   - `mcp__wanda_brain__knowledge_overview`
   - `mcp__wanda_brain__knowledge_links`
   - `mcp__wanda_brain__knowledge_health`
2. 新增受控写入常量 `KNOWLEDGE_CAPTURE = "mcp__wanda_brain__knowledge_capture"`，纳入与 `MEMORY_WRITE` 对齐的权限矩阵：
   - `plan` 模式：强制禁止（只读模式不允许写入）。
   - `auto` 模式 / `relaxed` 策略（非 `plan`）：放行，保证日常手机端随手记流畅无打断。
   - `default` / `strict` 策略：按一次授权弹窗确认（`onceOnly = true`），摘要仅展示 `mode`、`title` 与长度，不泄露正文细节。
   - `isolated`（非 `auto`）：遵循既有规则拒绝。
3. 同步更新 `SPOOFED_BRAIN_MCP_PATTERN` 判定条件，确保合法的 `KNOWLEDGE_CAPTURE` 不会被误判为伪造 MCP 工具。
4. AGY / ACP 后端权限同步检查：确认 ACP 权限策略（[src/backend/permission-policy.ts](file:///Users/robbin/Code/Wanda/src/backend/permission-policy.ts) 及 bridge 权限处理）对 `knowledge_overview`、`knowledge_links`、`knowledge_health` 视为只读安全工具，对 `knowledge_capture` 归类为受控写入。

### 4.4 首轮指令注入微调

在 [src/bridge/instructions.ts](file:///Users/robbin/Code/Wanda/src/bridge/instructions.ts#L80) 中保持极简，只把现有 `Knowledge:` 单行提示小幅更新为明确列出底座分工，不往首轮提示词塞大段说明：

```text
Knowledge: <KNOWLEDGE_ROOT> (domain notes/projects; read its AGENTS.md when working there); skills: <KNOWLEDGE_ROOT>/.agents/skills/. Use knowledge_search/knowledge_overview/knowledge_links/knowledge_health for cross-cwd lookup and structural checks, and knowledge_capture for quick inbox notes; check backlinks before renaming or moving notes. Save domain knowledge/final outputs there, not copies in MEMORY.md. BOT.md, MEMORY.md, history/, schedules.json remain in <DEFAULT_CWD>.
```

### 4.5 配套修复：解决跨目录技能索引 4 KiB 截断问题

当前 [src/bridge/skills.ts](file:///Users/robbin/Code/Wanda/src/bridge/skills.ts#L18-L19) 存在以下瓶颈：

- `MAX_SKILL_INDEX_BYTES = 4 * 1024`，单条记录包含完整绝对路径与最长 160 字符描述，约占 240–280 字节，实际仅能容纳约 14–16 个技能。
- 知识库技能与 Bot 技能合并后按字母序截断，导致字母靠后的高频技能（如 `crm`、`ingest`、`lint`、`query`、`save`、`wealth-planning`）在非 Workspace 目录下被静默切入 `[… N skills omitted]`。

建议一并做三项低成本改造：

1. 紧凑路径前缀：在 `[Bot Skills Index]` 顶部声明一次 `Bot skills root: <DEFAULT_CWD>/.agents/skills/` 与 `Knowledge skills root: <KNOWLEDGE_ROOT>/.agents/skills/`，单行列表只写相对名（如 `<name>/SKILL.md`），每条立刻节省 50–70 字节。
2. 紧凑描述上限：索引内描述从 160 字符收敛到 96 字符（已足够触发意图识别，详细说明本就按需读 `SKILL.md`）。
3. 提升上限并分级保底：将 `MAX_SKILL_INDEX_BYTES` 提升到 `6 * 1024`，同时支持按 `skill-usage.json` 的近期使用频次（或至少保证 Bot 技能与高频技能优先）排序，避免长期不用的长描述技能把高频维护技能挤出索引。

经测算，仅前两项压缩即可在 6 KiB 内轻松装下 30 个以上技能，彻底消除当前 9 个知识库技能跨目录失联的问题。

## 五、L2 可选场景技能模板（待办、联系人等）

“安排待办事项”和“维护联系人”对个人主力助手极有价值，但它们天然具有强工作流偏好（文件组织、字段格式、外部工具替代品差异巨大），因此放在 L2 作为可选 Starter 技能模板，而不是硬编码进 Wanda 知识库核心。

### 首批模板清单

统一存放在仓库的 `templates/skills/`（纯 Markdown 模板，不随主进程自动生效）：

1. `knowledge-tasks`（轻量待办安排）
   - 适用对象：尚未建立复杂待办体系、希望在知识库里用纯 Markdown 管理今日优先级与跨日待办的新用户。
   - 默认约定：单文件 `Tasks.md`（或用户自定义路径），支持今日聚焦 / 进行中 / 已完成区块，跨目录可结合 `knowledge_search` 与 `knowledge_overview` 查阅。
2. `knowledge-contacts`（轻量联系人维护）
   - 适用对象：希望把人脉档案以一页一人 Markdown 存在 `Contacts/` 下的用户。
   - 默认约定：先查后写、回复先给简洁摘要不展开全文、绝不把联系人资料复制进 `MEMORY.md`、遇到 `.sync-conflict` 立即停手提示。
3. `knowledge-inbox-triage`（通用收件箱整理）
   - 适用对象：配合 `knowledge_capture` 使用，定期扫描收件箱并结合 `knowledge_overview` 给用户出归类建议表，经批准后再移动或合并。

### 安装与避让规则

1. 不默认自动注入：避免污染已有成熟体系（如自建 `crm`、`LifeOS/Reminders/`、`ingest`）的资深用户环境。
2. 按需安装：后续可通过 `wanda skills templates` 查看内置模板，通过 `wanda skills propose` 或 CLI 显式安装到 Bot 私有 `.agents/skills/`（待 `TODO.zh-CN.md` 中的 `~/.wanda/shared/skills/` 落地后，也可一键安装到多 profile 共享层）。
3. 避让说明：每个模板的 `SKILL.md` 首段明确写明“若 `<KNOWLEDGE_ROOT>/AGENTS.md` 或知识库技能已定义专属规则，优先遵循知识库既有规范”。

## 六、安全边界与性能预算总览

### 安全威胁与防护矩阵

| 风险场景 | 防护措施 |
| --- | --- |
| Symlink 逃逸 / 路径误写 | 读写前逐级校验父链 `lstat` + `realpathSync`，打开文件强制 `O_NOFOLLOW`，写入数据前与提交前后复核 `dev`/`ino`（协作式护栏，非内核级 `openat` OS 沙箱） |
| 密钥误入知识库或泄漏给模型 | 只读工具全量经 `redactHistory` + `textCleaner`；`knowledge_capture` 写前检测高危凭据模式，命中直接拒写 |
| 覆盖用户正式笔记或写入归档区 | `knowledge_capture` 物理锁定在收件箱目录，`note` 模式用 `O_EXCL` 禁止覆盖，`Archive/` 与排除目录永远禁止写入 |
| 超大 Vault 导致卡死或上下文爆仓 | 所有工具施加硬超时、最大文件数、最大读取字节与最大响应字节预算，超限优雅截断并置位 `budgetReached: true` |
| Pi 后端权限绕过或误拦 | 明确区分只读白名单与受控写入，不放宽 `SPOOFED_BRAIN_MCP_PATTERN`，`plan` 模式严禁写入 |
| 模型连续写错陷入死循环 | `knowledge_capture` 独立 3 次连续失败熔断，返回 `stopRetry: true` |

### 各工具硬预算汇总

| 工具 | 超时 | 最大扫描文件数 | 最大总读取字节 | 单文件上限 | 最大响应体 |
| --- | --- | --- | --- | --- | --- |
| `knowledge_search`（已有） | 4000 ms | 2000 | 8 MiB | 512 KiB | 7 KiB |
| `knowledge_overview` | 2500 ms | 6000（stat）/ 20（读头） | 256 KiB | 4 KiB（仅读头） | 7 KiB |
| `knowledge_links` | 4000 ms | 2000（候选） | 8 MiB | 512 KiB | 8 KiB |
| `knowledge_health` | 6000 ms | 10000 | 12 MiB | 512 KiB（按 `maxBytes`） | 10 KiB |
| `knowledge_capture` | 2000 ms | 1（单次写入） | — | 16 KiB（单次输入） | 2 KiB |

## 七、分阶段实施路线与验收标准

按“先补基础设施与最高频只读能力 -> 再开受控写入 -> 再做自动化体检 -> 最后补可选模板”的顺序分四阶段落地，每阶段都可独立交付、独立回归测试：

### Phase 1：共享安全层 + 只读导航与链接 + 技能索引修复（建议优先启动）

交付内容：

- 抽离 `src/bridge/knowledge-fs.ts`（含统一安全遍历、`rg` 封装、frontmatter 与链接解析器），`knowledge-search.ts` 切换复用且现有测试全绿。
- 实现 `knowledge_overview` 与 `knowledge_links`，接入 `src/mcp/server.ts`。
- 同步更新 `src/backend/pi-extension.ts` 与相关权限单测。
- 完成 `src/bridge/skills.ts` 跨目录索引紧凑化与预算优化。

验收标准：

- 在无 `rg`（`rgBinary: null`）与有 `rg` 两种模式下结果一致。
- 正确识别 `[[a]]`、`[[dir/a]]`、`[[a|alias]]`、`[[a#h]]`、`![[a]]`、`[t](./a.md)`，并忽略代码块内的假链接。
- 拥有 20 个以上技能时，跨目录 `[Bot Skills Index]` 完整包含 `crm` 与四件套，零静默截断。

### Phase 2：受控快速捕获（`knowledge_capture`）

交付内容：

- 新增 `KNOWLEDGE_INBOX` 配置解析、校验、`wanda doctor` 检查与 MCP 环境透传。
- 实现 `src/bridge/knowledge-capture.ts`（支持 `note` 与 `append` 双模式、自动探测收件箱、防覆盖、凭据拒写与 3 次失败熔断）。
- 接入 `src/mcp/server.ts`、`src/backend/pi-extension.ts` 与 `src/bridge/instructions.ts`。

验收标准：

- 路径穿越（`../`）、symlink 指向收件箱外、写入 `Archive/`、正文包含疑似 API Key 全部在单测中被拒绝。
- `plan` 模式下被拦截；`default` 模式弹一次确认；`relaxed`/`auto` 模式顺滑执行。
- 连续 3 次失败返回 `circuit_open` + `stopRetry: true`。

### Phase 3：纯结构健康检查（`knowledge_health`）

交付内容：

- 实现 `src/bridge/knowledge-health.ts`（五项确定性检查 + 单趟扫描 + 预算截断保护）。
- 接入 `src/mcp/server.ts` 与 `src/backend/pi-extension.ts`。
- 在文档中补充「每周知识库结构体检 Cron + `[[NO_NOTIFY]]`」示例配置。

验收标准：

- 对包含断链、孤立页、损坏 frontmatter、`.sync-conflict` 文件、0 字节文件与旧文件的测试 Vault，全部准确检出且零误报、零文件改动。
- 命中文件数预算上限时，`orphans` 显式标记 `incomplete: true`。

### Phase 4：L2 可选 Starter 技能模板与文档更新

交付内容：

- 在 `templates/skills/` 沉淀 `knowledge-tasks`、`knowledge-contacts`、`knowledge-inbox-triage` 三份高质量模板。
- 更新 `docs/reference.md`、`docs/reference.zh-CN.md`、`docs/usage-guide.zh-CN.md` 与 `TODO.zh-CN.md`。

## 八、已确认决策

1. 无收件箱兜底行为：已定案为开箱即用，未配置 `KNOWLEDGE_INBOX` 且知识库中既无 `Notes/Inbox/` 也无 `Inbox/` 时，首次捕获自动安全创建 `Inbox/` 并在结果中返回路径。
2. Telegram 直达命令：已定案新增 `/note [-a|--append] [标题 | ] <内容>`（支持长按引用回复消息与选中部分引用直接速记），本地零 Token 秒写，不打断运行中任务。
3. 实施节奏：Phase 1 与 Phase 2 合并为第一期一次性打通（共享安全层 `knowledge-fs.ts` + `knowledge_overview` + `knowledge_links` + `knowledge_capture` + `KNOWLEDGE_INBOX` + `/note` + 跨目录技能索引截断修复 + 双后端权限同步），随后按需推进 Phase 3（`knowledge_health`）与 Phase 4（L2 模板）。

## 九、一期落地记录与二期衔接约束（下次续做必读）

### 已交付（Phase 1 + Phase 2，提交 `535ba71`）

- 共享安全与解析底座：`src/bridge/knowledge-fs.ts`（统一根/父链校验、`validateInboxPrefixChain`、`rg` 与 Node 降级、流式 `TextDecoder` 读头 `readHeadUtf8File`、带 `noCloseParenBefore` 与操作计数预算的线性 O(n) 链接解析器 `extractMarkdownLinks`、同目录/精确大小写优先的 `resolveLinkTarget`）。`src/bridge/knowledge-search.ts` 已切换复用。
- 新增 3 个 `wanda-brain` MCP 工具：`src/bridge/knowledge-overview.ts`、`src/bridge/knowledge-links.ts`、`src/bridge/knowledge-capture.ts`，在 `src/mcp/server.ts` 仅当 `KNOWLEDGE_ROOT` 存在时暴露。
- 收件箱与多 profile 协作：`KNOWLEDGE_INBOX` 配置校验（含同目录退化时同步丢弃避免子进程崩溃）、`wanda doctor` 父链巡检、多 profile 统一收件箱锁 `<wandaHome>/state/locks/capture-<hash>.lock`（`note` 与 `append` 共用同一收件箱锁）、高危凭据拒写、安全 YAML tags 序列化与 3 次连续失败独立熔断器。
- 双后端权限与审批链路同步：AGY ACP（`src/backend/permission-policy.ts` + `src/bridge/session-manager.ts`）与 Pi（`src/backend/pi-extension.ts` + `src/backend/pi-ui.ts`）对齐——`knowledge_overview`/`knowledge_links` 按挂载配置只读放行，`knowledge_capture` 在 `plan` 强拒、在 `strict/default` 弹含脱敏摘要（`mode`/`title`/`contentLength`，不含正文）的一次性确认。
- 跨目录技能索引与 Telegram `/note`：`src/bridge/skills.ts` 保持未绑定 `KNOWLEDGE_ROOT` 为 4 KiB 零变化，仅在绑定时扩至 `MAX_KNOWLEDGE_SKILL_INDEX_BYTES = 12 KiB`；`src/telegram/bot.ts` 新增零 Token `/note`，优先捕获 `message.quote.text` 再回退 `reply_to_message`。
- 验收状态：全仓 3165/3165 测试全绿，经 Paseo 独立三轮 code review 批准合入，已通过 `wanda update --local` 部署到本机 4 个运行中 profile。

### 已交付（Phase 3 + Phase 4，目录重构后路径）

- 纯结构健康检查（`src/bridge/knowledge/health.ts`）：复用 `src/bridge/knowledge/fs.ts` 单趟只读扫描任意 Markdown / Obsidian 知识库，完成 5 项确定性体检（`broken_links` 全库建表防跨目录误报，文件清单命中枚举上限时标 `incomplete.broken_links` 并置空防误报；`orphans` 豁免根 `README.md`/`AGENTS.md` 及收件箱，并在命中预算或跳过超大/不可读 `.md` 文件时标 `incomplete.orphans` 并置空防假孤立；纯 TS `inspectFrontmatter` 通过三态扫描与括号栈检查未闭合/YAML 语法与缩进错误/括号错配/尾随垃圾/非映射根/重复 frontmatter/空 `tags` 项；`conflicts` 识别 `.sync-conflict-`/conflicted copy/0 字节空 `.md`/超 `maxBytes` 大文件；`stale` 按最早修改时间列出沉睡笔记），硬预算 6000ms / 10000 文件 / 12 MiB 总读取 / 10 KiB 响应体。完整性判定以 `incomplete` 与 `scanned.budgetReached` 为准。
- MCP、权限与首轮提示同步：`src/mcp/server.ts` 在绑定 `KNOWLEDGE_ROOT` 时暴露全部 5 个 `knowledge_*` 工具（共 8 工具，schema 总计 < 6.5 KiB）；同步接入 `src/backend/permission-policy.ts`、`src/bridge/session/interactions.ts`（`BRAIN_READ_ONLY_TOOLS` + `knowledgeRoot` 门控）、`src/backend/pi/extension.ts`（受 `config.env?.KNOWLEDGE_ROOT` 门控）与 `src/bridge/session/instructions.ts`。
- L2 可选 Starter 技能模板与发行打包：新增 4 份可选模板 `templates/skills/knowledge-tasks/SKILL.md`（轻量行动规划与单文件待办）、`templates/skills/knowledge-contacts/SKILL.md`（个人 Markdown 联系人与四类信息分层）、`templates/skills/knowledge-inbox-triage/SKILL.md`（收件箱先提案后入库 + 对话结构化总结归档）、`templates/skills/relax/SKILL.md`（冷静倾听与澄清现实的个人陪伴）（默认绝不自动注入，首段声明优先遵循 `<KNOWLEDGE_ROOT>/AGENTS.md` 与知识库自有技能）；`scripts/package-release.mjs` 打包发行归档时一并带入 `templates/skills/`。
- 文档与运维范例：在 `docs/reference.zh-CN.md` / `docs/reference.md` 补充每周 `knowledge_health` + `[[NO_NOTIFY]]` 静默知识库园丁 Cron 范例与 `KNOWLEDGE_INBOX` 配置表，并同步更新 `docs/usage-guide.*`、`docs/permissions.*`、`docs/DONE.*` 与 `TODO.*`。

### 已确认的工程边界（持续遵守）

- 文件路径安全继续坚持“协作式护栏 + 写前/写后双重校验”，不追求 Node.js 原生不支持的 `openat`/`renameat` 内核沙箱；
- 链接解析维持常用 Markdown/Obsidian 语法子集，不引入完整 CommonMark 反斜杠转义状态机；
- 凭据拒写定位为高危凭据尽力防护，不构造重型通用 secret scanner。
