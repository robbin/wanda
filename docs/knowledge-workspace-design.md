# Wanda 知识库绑定与资产分工设计（Knowledge Workspace Binding）

[返回 README](../README.zh-CN.md) · [产品设计哲学](../PHILOSOPHY.zh-CN.md) · [演进路线](../TODO.zh-CN.md) · [记忆治理设计](./memory-design.md)

## 问题背景：为什么 Bot 大脑和个人知识库必须“解耦又绑定”

在长期使用 AI 的过程中，重度用户往往已经拥有一座独立维护的个人知识库（例如基于 Obsidian + Syncthing 的 `~/Workspace`，沉淀了领域笔记、项目资料、客户记录、写作素材、核心思想文档，以及围绕这些目录打磨的 `.agents/skills/` 专属工作流技能）。

如果直接把 Wanda 的运行目录（`DEFAULT_CWD`）指向个人知识库，或者让两者完全隔离，各自都会出现明显问题：

1. 直接合并的代价：Wanda 的 `history/YYYY-MM.jsonl`、`schedules.json`、`BOT.md`、`MEMORY.md` 会混入 Obsidian 与 Syncthing 同步目录；一旦演进到 Multi-profile 多角色架构，多个 Bot 的运行状态与记忆更不可能混写在同一个知识库根目录里。
2. 完全隔离的代价：默认工作目录停在 `~/.wanda/workspace` 时，每次在 Telegram 聊业务、写作、理财或客户都要先手敲 `/cwd ~/Workspace`；Wanda 的 `/skills`、`/skills use`、使用遥测和 `/skills audit` 也完全看不见个人知识库 `.agents/skills/` 里已有的十几个领域技能。

因此，Wanda 采用「大脑私有、知识库显式绑定」的架构：两者物理目录分离、职责清晰，同时通过轻量配置把它们有机接在一起。

### 两层个人数据资产视角

打通这两层后，个人数据资产形成清晰的上下分工：

1. 第一层（Bot 运行大脑）：长期记忆、会话历史、自进化技能、个人凭据与安全边界、定时任务——随日常对话自然积累，不需要人手工整理。
2. 第二层（个人知识库）：更多个人背景资料、联系人、待办事项、客户资料、个人创作作品、读书笔记与领域研究——由人提供资料、设计目录结构、编写知识库 `AGENTS.md` 与领域技能，Bot 按这些规则自主读取干活并协助长期维护，人机共同深度参与。

## 核心架构：两层目录与完全向下兼容

```text
~/.wanda/[profiles/<name>/]                 ~/Workspace（可选 KNOWLEDGE_ROOT）
├── .env              # 凭据与配置          ├── AGENTS.md           # 知识库规范
├── state/            # 锁、账本、运行态     ├── 个人哲学.md / 商业战略.md
└── workspace/        # Bot 私有大脑         ├── CRM / Wealth / Writing / LifeOS / ...
    ├── BOT.md        # 性格、偏好与红线     └── .agents/skills/   # 领域工作流技能
    ├── MEMORY.md     # 16 KiB 跨会话记忆        ├── ingest / save / query / lint
    ├── history/      # 脱敏对话归档             ├── crm / wealth-planning
    ├── schedules.json                           └── create-article / create-x / ...
    └── .agents/skills/  # Bot 私有技能
```

### 默认兼容原则（无知识库用户零负担）

- `KNOWLEDGE_ROOT` 是完全可选的环境变量，默认留空。
- 未配置 `KNOWLEDGE_ROOT` 时，Wanda 的所有行为 100% 保持原样：默认工作目录、Cron 默认执行目录与技能发现仍指向 Bot 自己的 `DEFAULT_CWD`（`~/.wanda/workspace`），首轮提示词不增加任何额外字节。
- 仅在用户显式配置 `KNOWLEDGE_ROOT`（例如 `KNOWLEDGE_ROOT=~/Workspace`）时，才启用解耦绑定模式；若 `KNOWLEDGE_ROOT` 指向的路径与 `DEFAULT_CWD` 规范化后相同，自动退化为单目录模式避免重复扫描。

### 个人资产归属边界表

| 归属位置 | 存放什么 | 治理与同步方式 |
| --- | --- | --- |
| 个人知识库（`KNOWLEDGE_ROOT`，例如 `~/Workspace`） | 领域笔记与长期知识（客户、财富、写作、生活、项目、研究）、核心思想文档、正式作品、围绕知识库与业务的领域技能（`<KNOWLEDGE_ROOT>/.agents/skills/`） | 用户的长期知识真相；由 Obsidian 可视化浏览手改、Syncthing 跨端同步，可被多个 Wanda Bot 按域共享挂载 |
| Bot 私有大脑（`DEFAULT_CWD`，例如 `~/.wanda/workspace`） | 角色身份与红线（`BOT.md`）、跨会话交互沉淀的长期事实与偏好（`MEMORY.md`）、脱敏对话归档（`history/`）、定时任务（`schedules.json`）、持久待办与收件箱、Bot 自身交互技能（如 `skill-manager`） | 由 Wanda 独立管理与权限隔离（`0700`/`0600`），不污染 Obsidian 与网盘同步目录 |

### 与主题／项目记忆（`memory/<topic>.md`）的配合关系

- 凡是个人知识库（`KNOWLEDGE_ROOT`）里已经落盘维护的领域目录与文档（如客户、理财、写作、软件项目），知识库文档就是唯一真相来源：Wanda 只通过目录上下文与技能按需读取和引用，绝不把整份内容复制进 `MEMORY.md` 或 `memory/<topic>.md` 制造双份冲突。
- `MEMORY.md` 保持 16 KiB 精简，只放跨场景的交互偏好与全局稳定事实；未来的 `memory/<topic>.md` 只承接那些尚未建入个人知识库的轻量临时主题。

## 第一阶段（立即可用）：单 Bot 知识库绑定

第一阶段以最小改动直接打通单 Bot（Telegram + Paseo `acp-proxy`）与个人知识库的日常协同：

1. 配置与安全校验
   - 在 `~/.wanda/.env` 增加可选 `KNOWLEDGE_ROOT`（必须已存在且为目录、位于 `ALLOWED_CWD_ROOTS` 白名单内、不得包含 `STATE_FILE`、不得命中敏感路径或受保护状态路径）。
   - `wanda doctor` 在配置了 `KNOWLEDGE_ROOT` 时自动核验上述约束，未配置时静默跳过。
2. 默认工作目录保持私有（不污染知识库）与 `/cwd reset`
   - 新会话、Telegram `/topic new` 以及未指定 `job.cwd` 的 Cron 任务，默认工作目录继续保持在 `DEFAULT_CWD`（`~/.wanda/workspace`），日常随手聊、草稿与临时脚本都落在 Bot 自己院子里，绝不向 `~/Workspace`（Obsidian / Syncthing）掉杂文件。
   - 知识库由 Wanda 在 Bot 层外挂提供（首轮绑定说明 + 跨目录技能索引 + `/skills` 双层发现与调用）；需要直接站在知识库目录内操作时，可通过 `/cwd ~/Workspace` 或在 Cron 任务里显式设置 `cwd`，用完随时 `/cwd reset` 一键回到 `DEFAULT_CWD`。`/cwd` 与 `/status` 清晰分别展示 `cwd`、`默认目录` 与 `知识库目录`。
3. 首轮指令注入与跨目录技能索引（Telegram + Paseo 同步）
   - 首轮指令注入精简的知识库绑定说明，明确 `BOT.md`/`MEMORY.md`/`history/`/`schedules.json` 归属大脑目录、领域笔记与产出归属知识库。
   - 切到其他代码仓库（例如 `~/Code/...` 或在 Paseo 打开项目）时，跨目录技能索引自动合并 Bot 私有技能与知识库技能（共享 30 条 / 4 KiB 预算，同名以 Bot 优先，标注 `[knowledge]` 来源与精确 `SKILL.md` 路径）；当前就在 `KNOWLEDGE_ROOT` 中时依赖底层原生发现，不重复注入。
4. 双层技能只读发现、直达斜杠命令、遥测与审计
   - Telegram `/skills`、`/skills <name>`、`/skills use <name> [task]` 同时覆盖 Bot 私有技能与 `<KNOWLEDGE_ROOT>/.agents/skills/`（按现有 `SKILL_NAME_PATTERN` 自动忽略 `_shared` 等辅助目录，同名以 Bot 优先，展示来源标签）。
   - 符合 Telegram 规则的 Bot 与知识库技能（短横线 `-` 自动映射为下划线 `_`，排除 `skill-manager`、内置命令冲突项及超 32 字符名称）会在启动时自动注册进 Telegram `/` 补全菜单，支持直接发送 `/<技能名> [任务]` 一键调用，长按引用消息回复技能命令时自动附带被引用原文上下文（优先级：内置命令 > 原生后端命令 > 技能命令）。
   - 技能使用遥测（`skill-usage.json`）与 `/skills audit` 同步覆盖两层技能，帮助及时发现高频技能与闲置／断链技能。
   - 写入安全边界：`seedSkillManager` 与 `SkillProposalService`（提案写入、快照与回滚）在第一阶段继续严格限定于 Bot 私有大脑目录，避免与 Syncthing／Obsidian 产生并发写竞争；知识库技能的修改仍按原有约定经用户显式确认在工作区内进行。

## 典型日常工作流（立刻激活知识库资产）

第一阶段落地并在 `~/.wanda/.env` 配好 `KNOWLEDGE_ROOT=~/Workspace` 后，手机 Telegram 即可成为个人知识库的随身控制台：

1. 碎片一键采集（Telegram → `ingest` / `save`）：随手转发链接、帖子、截图或语音转文字灵感给 Wanda，调用知识库采集技能按既有规范整理打标签、直接落盘到 `Notes/`、`Thoughts/` 或 `Knowledge/`。
2. 随时随地查自己沉淀的资产（Telegram → `query` / `crm`）：出门或写稿前直接在手机提问，Bot 检索知识库原笔记作答，不再从零回忆。
3. 后台知识库园丁（Cron + `lint` + `[[NO_NOTIFY]]`）：配置一条每周只读巡检任务调用知识库 `lint` 技能检查断链与未归类草稿，干净即静默，发现异常才推送 Telegram 摘要。

## 第二阶段（与 Multi-profile + Pi 后端协同演进）：个人超级助理团队

Multi-profile（一 profile 一进程）与知识库技能子集已落地；多 Agent 后端（接入 Pi Agent 后覆盖绝大多数主流与本地模型）仍为后续工作。多 Bot + 多模型 + 知识库角色软约定将逐步形成个人的超级助理团队。

例如，可以按实际需要自由编排不同专长的角色组合（以下仅为场景示例，不绑定固定角色清单）：

- 写作 Bot：使用 DeepSeek 模型，绑定知识库的写作目录及创作类技能；
- 咨询 Bot：使用 GPT 模型，绑定知识库的 `Consulting/` 目录；
- 投资／财富 Bot：使用本地模型，绑定知识库的 `Wealth/` 目录；
- 主 Bot：使用 Gemini 模型，绑定整个知识库目录统筹全局。

在第一阶段基础上，同一座个人知识库通过以下约定成为多个专长 Bot 的共享底座：

1. 不新增 `DOMAIN_PATHS` 硬子域配置：目录改名与跨域素材不应受硬边界限制。每个 profile 在 `BOT.md` 中软约定关注目录与参考锚点，检索时按需传 `knowledge_search scope`；这不是文件访问沙箱，也不自动预加载子域 `AGENTS.md`。
2. 按角色挂载技能子集（已实现 `KNOWLEDGE_SKILLS`）：留空时行为与首轮提示词零字节变化；单独 `NONE` 隐藏全部知识库技能；否则为最多 50 项、去重保序的小写合法技能名白名单。禁止混写 `NONE`，未配 `KNOWLEDGE_ROOT` 时非空配置直接拒绝。仅过滤 `knowledge` 来源，Bot 私有技能不受影响；同目录归一化后仍视为 Bot 私有技能。统一覆盖 `/skills` 列表／读取／调用、Telegram `/` 菜单与直达命令、跨目录索引、审计，`/status` 展示紧凑摘要，doctor 对磁盘缺失的指定名称输出 WARN 而不阻断启动。它不限制底层后端的原生发现或文件读取，也不改 MCP schema。
3. 对话资产三分流沉淀：结合未来的 `/review` 与统一收件箱 `/inbox`，把对话产出清晰分流——个人交互偏好进 `MEMORY.md`，领域知识与业务记录归入 `KNOWLEDGE_ROOT` 对应目录，通用可复用流程沉淀为技能。
