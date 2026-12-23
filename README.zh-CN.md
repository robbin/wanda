<div align="center">
  <a href="https://wandabot.app/zh-CN/">
    <img src="./site/favicon.svg" width="68" alt="Wanda logo" />
  </a>
  <h1>Wanda</h1>
  <p>
    <a href="https://github.com/robbin/wanda/actions/workflows/ci.yml"><img src="https://github.com/robbin/wanda/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
    <a href="https://github.com/robbin/wanda/releases/latest"><img src="https://img.shields.io/github/v/release/robbin/wanda" alt="Latest Release" /></a>
    <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License" /></a>
    <img src="https://img.shields.io/badge/node-%3E%3D24-339933.svg" alt="Node.js >= 24" />
  </p>
  <p>
    <a href="https://wandabot.app/zh-CN/">wandabot.app</a> ·
    <a href="./README.md">English</a> | 简体中文
  </p>
  <p>
    <a href="./docs/PHILOSOPHY.zh-CN.md">产品设计哲学</a> ·
    <a href="./docs/channels.zh-CN.md">通道与客户端接入</a> ·
    <a href="./docs/memory-architecture.zh-CN.md">记忆架构</a> ·
    <a href="./docs/permissions.zh-CN.md">权限与安全</a> ·
    <a href="./docs/usage-guide.zh-CN.md">日常工作流</a> ·
    <a href="./docs/TODO.zh-CN.md">演进路线</a> ·
    <a href="./docs/reference.zh-CN.md">详细参考手册</a>
  </p>
</div>

<p align="center">
  <a href="https://wandabot.app/zh-CN/">
    <img src="./site/og-image.png" alt="Wanda — 拥有你的 AI 大脑，长期沉淀个人数据资产" width="100%" />
  </a>
</p>

面向本机原生 Agent CLI 的轻量 Personal Bot 中枢，专注沉淀 AI 时代真正有复利的个人数据资产：性格与偏好、长期记忆、习惯打磨出的专属技能、脱敏、有界的可检索对话归档（不保存完整工具原始日志或附件全文）、独立凭据、常规定时任务与个人知识库。

Wanda 的三大设计目标：

1. 极致简洁：功能极度克制，只做真正必要的。
2. 极快速度：个人数据资产再多，依然快如闪电。
3. 极其易用：符合你的直觉，用最自然的方式对话。

Wanda 不把精力浪费在做 UI/UX 上，也不重复造 Agent loop，只守住中间这层干净的本地大脑——按 profile 选择官方 Google Antigravity CLI（`agy acp`，默认）、Claude Code（`claude -p`）、Codex CLI（`codex app-server --stdio`）或 Pi Agent（`pi --mode rpc`）。即使五年后底层模型、CLI 和客户端都换代，你的个人数据资产依然完全握在自己手里，随时可修改、可迁移。

## 三层架构

```text
Agent loop (agy / claude / codex / pi)  <--->  Personal Bot 中枢 (Wanda)  <--->  交互入口 (Telegram / Paseo)

Telegram（Bot 模式）          <-- 长轮询    --> Wanda（~/.wanda）    <-- ACP / Claude JSONL / Codex NDJSON / Pi RPC --> agy / claude / codex / pi
Paseo（agy Bot · Agent 模式） <-- stdio ACP --> wanda acp-proxy      <-- stdio ACP                   --> 官方 agy CLI
Paseo（claude / codex / pi）  <-- 钩子插件  --> paseo-wanda-brain    <-- wanda CLI                   --> Wanda（~/.wanda）
```

- 上层不做 UI/UX（Bot 模式与 Agent 模式各归其位）：碎片交流、主动推送与多话题并行走 Telegram（Bot 模式），桌面端干重活按任务开独立 session 走 Paseo（Agent 模式），双端共享同一大脑。
- 底层不造 Agent loop：模型适配、订阅复用、工具调用、MCP 和通用技能全部交给 `agy`、`claude`、`codex` 或 `pi`，Wanda 零 LLM SDK 依赖。
- 中间层极致精简：无需公网服务器或反向代理，仅 `grammy` 和 `zod` 两个生产依赖，统一收口在 `~/.wanda/` 下：

```text
~/.wanda/
├── app/            # 独立运行时（dist + 最小生产依赖）
├── bin/wanda       # CLI 入口（同时软链到 ~/.local/bin/wanda）
├── .env            # 凭据与配置（0600，与工作区严格隔离）
├── state/          # 受保护桥接状态（state.json、cron-*、skill-*，0700）
├── workspace/      # 默认大脑资产（BOT.md、MEMORY.md、history/、schedules.json、.agents/skills/）
├── shared/         # 跨 Bot 共享基座（可选只读 USER.md 与共享技能库 skills/）
└── bots/           # 可选命名 Bot：<name>/.env、state/、workspace/
```

Wanda 官方聚焦 Telegram（Bot 模式）与 Paseo（Agent 模式），不在本体内建设多平台聊天网关或进程内渠道插件框架。第三方可在独立项目中通过 `wanda/core` 无头入口复用核心能力，自行负责渠道接入、交互与调度（构造 `SessionManager` 时显式传入自定义 `channel`、`channelInstructions` 与 `CORE_UPLOAD_DIR_NAME`），或通过 `wanda acp-proxy` 直接接入任意 stdio ACP 客户端。如遇到通用能力缺口，欢迎提交聚焦 `wanda/core` 的 Issue 或 PR。完整接入方式见 [通道与客户端接入指南](./docs/channels.zh-CN.md)。

完整的设计理念、复利个人资产视角与边界定义见 [docs/PHILOSOPHY.zh-CN.md](./docs/PHILOSOPHY.zh-CN.md)。

## 核心能力速览

- 复用订阅与原生聊天体验：复用所选本机 Agent CLI 的认证与模型调用；流式进度刷新、Telegram 友好 Markdown 与表格自适应降级、自动分段、轻量原生消息反应与入站贴纸感知、运行中插话纠偏（steer）、引用/转发上下文、相册与短消息合批、交互式审批与提问表单、自动三语本地化（English / 简体中文 / 繁體中文）。（[查看细则](./docs/reference.zh-CN.md#引用转发与合批)）
- 私聊话题与文件回传：零配置支持 Telegram 私聊 Threaded Mode 多话题隔离；支持 10MB 图片/文件入站，以及 `[[send-file: ...]]` / `/send` 安全回传 50MB 内图片、音频与文档，并支持可选 `wanda-fs` 写前快照保护。（[话题细则](./docs/reference.zh-CN.md#私聊话题threaded-mode) · [文件回传](./docs/reference.zh-CN.md#agent-文件回传)）
- 四层记忆边界与 SQLite FTS5 极速历史检索：围绕 `shared/USER.md`、首轮冻结 `BOT.md` 与 16 KiB `MEMORY.md`、支持休眠/唤醒/合并的 `memory/<topic>.md` 与 `KNOWLEDGE_ROOT` 四层个人资产边界，采用 L0–L2 三级渐进加载与改前原子轻备份；月度脱敏归档 `history/YYYY-MM.jsonl` 为唯一明文事实源，后台维护私有可重建 SQLite FTS5 检索缓存，驱动极薄本地 stdio MCP（`wanda-brain`）与 `/history` 紧凑问答卡片毫秒直出，配合支持主题分流、零模型过期清理与一键审批的防熵增 `/review`。（[记忆架构](./docs/memory-architecture.zh-CN.md) · [查看细则](./docs/reference.zh-CN.md#长期记忆与本地历史检索)）
- 原生知识库与 LLM Wiki 工具：可选挂载 `KNOWLEDGE_ROOT`，通过本地 MCP 内置 `rg`（ripgrep）驱动的五大毫秒级原语（`knowledge_overview`、`knowledge_search`、`knowledge_links`、`knowledge_health`、`knowledge_capture`），配合 `/note` 零 Token 速记与周度静默健康体检。（[工作流指南](./docs/usage-guide.zh-CN.md) · [查看细则](./docs/reference.zh-CN.md#长期记忆与本地历史检索)）
- 技能自进化闭环：`.agents/skills/` 提案先行与一键审批、配套 `scripts/` 与 `references/` 联动、使用遥测、本地只读 `/skills audit`及多文件快照回滚。（[查看细则](./docs/reference.zh-CN.md#技能自维护skill-manager)）
- 定时任务与 Heartbeat：在 Telegram 里直接告诉 Wanda 要创建、修改或删除什么任务，`default` 下每次写入只确认一次。手改 `schedules.json` 后，有效定义按 `enabled` 生效。用 `/cron` 查看、启停、试跑或取消任务，支持 `preflight` 前置过滤、投递重试和回复播报续聊。用 `/cron model` 为所有任务统一选择订阅通道下同一供应商的模型和思考强度。[查看细则](./docs/reference.zh-CN.md#定时任务与主动触达cron--heartbeat)
- Paseo / ACP 共享大脑（Agent 模式）：`wanda paseo sync --all --install-plugin --reload` 一键接入桌面端——`agy` Bot 走 `wanda acp-proxy`（装有 `better-paseo-antigravity` 时自动启用命名加固槽位，未装时自动降级原生 ACP），Claude Code、Codex 与 Pi Agent 统一复用内置钩子插件 [`paseo-wanda-brain`](./plugins/paseo-wanda-brain/README.zh-CN.md)，与手机 Telegram 无缝共享记忆、技能与历史且不接触 Telegram 凭据。（[Paseo 接入指南](./docs/paseo.zh-CN.md) · [配置模板](./templates/paseo/paseo.config.providers.example.json)）

## 快速开始

### 运行前提

- 一台保持开机的 macOS 或 Linux 电脑，已安装 Node.js >= 24（仅源码开发需要 `pnpm`）
- 已完成本机认证的后端：官方 Google Antigravity CLI（`agy >= 1.5.15`，默认）、Pi Agent（`pi >= 1.8.0`）、Claude Code（`claude >= 2.1.346`）或 Codex CLI（`codex >= 0.177.3`）
- 一个 Telegram 账号

### 1. 获取 Bot Token 和 User ID

Wanda 启动前必须配置 Bot Token 和允许访问的数字 User ID，缺少任一项都无法运行：

1. 在 Telegram 中打开 `@BotFather`，发送 `/newbot`，按提示创建机器人并复制生成的 Bot Token。
   - 可选：如需在私聊中使用多话题，可在 `@BotFather` 的机器人设置里开启 Threaded Mode。
2. 在 Telegram 中打开 `@userinfobot`，发送任意消息获取自己的纯数字 User ID（允许多个用户时用英文逗号分隔）。

### 2. 一键安装到 `~/.wanda`（推荐）

执行下面这一行脚本即可安装独立运行时和 `wanda` CLI（已有本地克隆可直接运行 `bash install.sh --local .`）：

```sh
curl -fsSL https://raw.githubusercontent.com/robbin/wanda/main/install.sh | bash
```

如果安装后终端提示找不到 `wanda` 命令，将 `~/.local/bin` 加入 `PATH`（例如写入 `~/.zshrc` 或 `~/.bashrc`）：

```sh
export PATH="$HOME/.local/bin:$PATH"
```

### 3. 配置 Bot Token 和 User ID

运行 `wanda init`，按交互提示依次填入 `TELEGRAM_BOT_TOKEN` 和 `TELEGRAM_ALLOWED_USER_IDS`：

```sh
wanda init
```

也可以直接手动编辑 `~/.wanda/.env`（权限保持 `chmod 600`），至少填好这两项：

```dotenv
TELEGRAM_BOT_TOKEN=123456789:AA...
TELEGRAM_ALLOWED_USER_IDS=123456789
```

如果所选 CLI 安装在非系统默认路径，在 `~/.wanda/.env` 中将 `AGY_BINARY`、`PI_BINARY`、`CLAUDE_BINARY` 或 `CODEX_BINARY` 设为持久的绝对路径，避免后台服务找不到命令。

为当前 profile 选择 Pi：

```dotenv
AGENT_BACKEND=pi
PI_BINARY=pi
PI_MODEL=
PI_THINKING=
PI_APPROVAL_MODE=default
```

先在本机 Pi 完成认证。`PI_MODEL` 可填 `provider/modelId`；`PI_THINKING` 支持 `off|minimal|low|medium|high|xhigh|max`，留空使用 Pi 默认值。`/model` 选择 Pi provider/model；`/provider` 提供此提示，不提供 Gemini 回退；`/status` 标明后端。Pi 会话位于 `dirname(STATE_FILE)/pi-sessions`，不与 agy 会话混用。

Pi 通过 `-e` 追加极薄零依赖审批/MCP 扩展，保留原扩展与 `builtin:mcp`。四个后端统一用 `/mode` 选择 `default`（默认护栏）、`auto`（全权限）或 `plan`（只读）。这些检查不是操作系统沙箱。详见[权限策略指南](./docs/permissions.zh-CN.md)与[后端参考](./docs/reference.zh-CN.md#本地-agent-后端)。

使用 Claude Code 时，先在宿主机完成 Pro/Max OAuth 登录（`claude auth login`），或配置 API 凭据／`apiKeyHelper`，再为该 Bot 设置：

```dotenv
AGENT_BACKEND=claude
CLAUDE_BINARY=claude
CLAUDE_MODEL=
CLAUDE_EFFORT=
CLAUDE_APPROVAL_MODE=default
```

模型和推理档位留空时采用 CLI 默认值。运行中的任务不支持插话，请用 `/queue`。Claude 定时任务默认只读；参见[配置与隔离边界](./docs/reference.zh-CN.md#claude-code)。

使用 Codex 时，先在宿主机运行 `codex login`，再为该 Bot 设置：

```dotenv
AGENT_BACKEND=codex
CODEX_BINARY=codex
CODEX_MODEL=
CODEX_EFFORT=
CODEX_APPROVAL_MODE=default
```

模型和推理等级留空时沿用 CLI 默认值。`/mode auto` 会关闭审批和沙箱。Codex 定时任务默认只读。`mode: "full"` 和旧版 `mode: "auto"` 均授予无人值守全权限，但定时 Agent 不得修改调度定义。

### 4. 自检与启动

```sh
# 检查 Node >= 24、所选 agy >= 1.5.15 / Pi >= 1.8.0 / Claude Code >= 2.1.346 / Codex >= 0.177.3、配置与隔离
wanda doctor

# 方式一：先在前台试跑
wanda run

# 方式二：安装并启动后台常驻服务（macOS launchd / Linux systemd --user）
wanda install
wanda status
```

启动后在 Telegram 私聊中找到你的 Bot，发送 `/help` 或 `/status` 即可确认联通。

### 5. 日常升级

```sh
# 原地更新共享运行时，保留所有配置与数据，并自动滚动重启更新前运行中的 Bot
wanda update

# 健康检查与状态确认（多 Bot 请加 --all）
wanda doctor
wanda status
```

- 按需补跑：如果新版本调整了服务定义、升级了本机 Node.js 路径，或此前尚未安装后台服务，再执行 `wanda install`（多 Bot 为 `wanda -p <name> install`）；如已接入 Paseo 桌面端且更新了内置插件，可顺手执行 `wanda paseo sync --all --install-plugin --reload`。
- 常用选项：`wanda update --no-restart`（仅更新不重启）、`wanda update --version v2.1.0`（指定版本）、`wanda update --local .`（从本地源码目录更新）。

### 多 Bot（Shared Base + Active Roster）

每个 Bot 使用独立 Node 进程、凭据、大脑、状态与用户服务，共享同一份已安装运行时与 `~/.wanda/shared/` 公共基座（只读 `USER.md` 与共享技能库 `skills/`，优先级 `bot > shared > knowledge`，可用 `SHARED_CONTEXT_ENABLED=false` 关闭）。存在 2 个及以上已配置 Bot 时，首轮自动注入极简活跃花名册（直接提取各 Bot `BOT.md` 一句话摘要，单 Bot 下零字节静默，可用 `ROSTER_ENABLED=false` 单独关闭）。

```sh
wanda bot create writing            # 隐藏凭据输入；自动生成 BOT.md 骨架与 shared/（别名：profile）
wanda -p writing doctor
wanda -p writing install
wanda bot list --json               # 展示各 Bot 状态与 BOT.md 一句话摘要
wanda status --all
wanda doctor --all                  # 追加跨 Bot 冲突检查
wanda -p writing acp-proxy acp      # 桌面会话共享该 Bot 的大脑
```

`-p`/`--profile`（或 `-b`/`--bot`）优先于 `WANDA_PROFILE`/`WANDA_BOT`；不选择时保留原单 Bot 行为，`-p default` 明确读取 `~/.wanda/.env`。命名 Bot 位于 `~/.wanda/bots/<name>/`（若检测到旧版 `profiles/` 目录会发出非破坏性迁移提醒）。`wanda update` 完整保留 `bots/` 与 `shared/`，仅对更新前运行中的 Bot 依次滚动重启（`--no-restart` 跳过重启）。共享更新拒绝显式 `-p` / `--profile`，忽略环境中的 `WANDA_PROFILE`。删除须确认：`wanda bot remove writing --yes`；已安装服务须先卸载，或显式加 `--force` 先卸载再删除。

同一 OS 用户下的进程不是文件系统沙箱。允许共享 `KNOWLEDGE_ROOT`，并用 `KNOWLEDGE_SKILLS` 选择知识库技能：留空完全沿用原行为，`NONE` 只隐藏知识库技能，逗号分隔白名单最多 50 项；Bot 私有技能不受影响。角色关注目录由 `BOT.md` 与 `knowledge_search scope` 软约定，不新增 `DOMAIN_PATHS`。

`wanda doctor --all --quiet-if-clean` 全部健康时仅输出 `[[NO_NOTIFY]]`。5 分钟内累计 3 次致命异常会持久熔断自动恢复；先检查 `doctor` / `logs`，再用 `start`、`restart`、`install` 或前台 `run` 重置。详见[多 profile 参考](./docs/reference.zh-CN.md#multi-profile-多角色部署)。

### 从源码开发运行

```sh
git clone https://github.com/robbin/wanda.git
cd wanda
pnpm install --frozen-lockfile
cp .env.example .env && chmod 600 .env
# 编辑 .env，填入必填的 TELEGRAM_BOT_TOKEN 和 TELEGRAM_ALLOWED_USER_IDS
pnpm build && pnpm start    # 调试可直接 pnpm dev
```

## 常用命令

### Telegram 斜杠命令

| 命令 | 参数 | 说明 |
| --- | --- | --- |
| `/new` | `[force] [path]` | 开启干净新会话并继承模型、思考档位与模式偏好 |
| `/model`、`/effort`、`/mode` | `[值]` | 切换模型、思考强度或执行模式（`default`、`auto`、`plan`） |
| `/sessions`、`/resume` | `[all]` / `<序号或ID>` | 查看近期会话并一键恢复 |
| `/cancel` | | 取消当前任务；排队任务保留并暂停 |
| `/queue` | `<消息> / list / del <n> / clear / resume` | 显式内存队列（最多 10 条）；空闲时直接开始 |
| `/btw` | `<问题>` | 独立只读快问（120 秒），带 BOT.md + MEMORY.md 与当前会话近期只读参考，不写历史 |
| `/bg` | `<任务> / list / cancel <id 或 all>` | 独立后台任务，专属审批/取消卡片，完成后自动回传产物 |
| `/cwd` | `[path \| reset]` | 查看、修改或重置下次新会话的默认工作目录 |
| `/status`、`/usage`、`/compact` | `[--skip-flush] [说明]` | 查看后端/上下文、查询 agy 配额、Codex 账户额度、Claude 会话用量与可用订阅额度或 Pi 活跃会话累计 token/估算费用（非配额）、压缩上下文 |
| `/topic` | `[new/rename] <名称>` / `delete [force]` | 管理 Telegram 私聊话题（Threaded Mode） |
| `/send` | `<path> [\| caption]` | 拉取 50MB 内本地文件或媒体，不打断运行中的任务 |
| `/commands` | | 查看当前会话公布的原生命令（如 `/swarm`、`/plan`） |
| `/memory`、`/history`、`/review` | `[子命令]` | 本地只读查看 `MEMORY.md`、检索历史归档或复盘审批记忆提案 |
| `/skills` | `[audit \| name \| draft \| use \| proposals \| history \| rollback]` | 查看、调用、起草、审批、巡检或回滚 Bot 及可选 `KNOWLEDGE_ROOT` 知识库技能；符合规则的技能也会自动注册到 Telegram `/` 菜单并支持 `/<技能名> [任务]` 直达调用 |
| `/cron` | `[show \| on \| off \| run \| cancel \| model]` | 查看和控制定时任务，设置统一模型 |
| `/help` | | 查看全部命令与使用说明 |

任务运行中直接发送普通文字即可插话纠偏（steer）。需要后续执行时使用 `/queue`：正常完成后按顺序出队；取消、报错、工具循环中止或断连后暂停并保留。`/new`、`/resume`、删除、切换 provider 及重启会清空队列。未暂停的队列阻止空闲休眠，暂停队列则不阻止。

`/compact` 对已有上下文先执行极薄的记忆落盘轮；取消或失败会中止整个流程。`--skip-flush`（兼容 `--no-flush`）可跳过；双后端均拒绝在活跃回合期间压缩。`TOOL_LOOP_GUARD_ENABLED=true` 默认在连续三次相同工具调用时提醒换路、第五次时中止，覆盖前台、Cron 与临时任务。

`/btw`、`/bg` 跟随当前 provider，继承 cwd/model/effort，不插话主回合。快问并发上限为单聊天 2 / 全局 4，后台任务为单聊天 3 / 全局 6。`/bg` 继承审批模式，以 `origin: background` 归档，默认超时 20 分钟（`BG_TIMEOUT_SECONDS=1200`，范围 1–86400）。后台审批与取消只作用于对应任务；`/cancel` 仍只控制前台。前台切换 provider 不会转移后台任务的审批或取消权限。`/btw` 固定使用 `plan`。两种任务都会在提交前核实模式。只读模式属于后端工具策略，不是 OS 沙箱。

闲置会话进程默认在 `SESSION_IDLE_TIMEOUT_MINUTES=120`（120 分钟）后自动休眠；设为 `0` 可关闭，正整数范围为 `5`–`10080`。只累计系统运行期间的闲置时间，检测到合盖休眠或时钟跳变时跳过该段；活跃回合、审批／提问、后台输出缓冲及恢复链会阻止休眠。新消息、命令、技能起草与记忆整理会自动续接已保存的会话和偏好；恢复失败会明确报错，不会静默新建空白会话。`/status` 显示运行／休眠状态而不唤醒会话，Pi 的 `/usage` 同样只读。休眠不会主动发送通知。边界：agy 原生后台子任务若完全静默超过阈值，网关层无法感知。

### `wanda` 命令行工具

```sh
# 后台服务运维（launchd / systemd --user）
wanda doctor | install | status | start | stop | restart | logs -n 50 | update | uninstall

# 共享大脑、Paseo 与自动化工具
wanda paseo status|sync|unlink [--all] [--install-plugin] [--reload]
wanda acp-proxy acp --disable-telemetry --process-per-session
wanda -p writing acp-proxy --exec claude-agent-acp  # 适用于任意 Bot，需另装可信的 stdio ACP 适配器
wanda brain-context [--cwd <path>] [--json]
wanda history search|scroll|sessions|append|index ...
wanda memory read|write|topics|backups|restore ...
wanda review [list|run|show <id>|approve <id>|reject <id>|reject-all]
wanda skills propose|proposals|show|approve|reject|history|rollback|audit ...
wanda mcp
```

完整环境变量表、服务运维选项与旧版 `agy-telegram-bot` 迁移步骤，请参阅 [docs/reference.zh-CN.md](./docs/reference.zh-CN.md)。

## 文档索引

| 文档 | 内容说明 |
| --- | --- |
| [docs/PHILOSOPHY.zh-CN.md](./docs/PHILOSOPHY.zh-CN.md) | 产品设计哲学、三层边界与工程铁律 |
| [docs/multi-bot-philosophy.zh-CN.md](./docs/multi-bot-philosophy.zh-CN.md) | 多 Bot 形态取舍与点对点极简协作哲学 |
| [docs/channels.zh-CN.md](./docs/channels.zh-CN.md) | Bot Mode / Agent Mode 通道接入指南与无头核心 `wanda/core` 说明 |
| [docs/paseo.zh-CN.md](./docs/paseo.zh-CN.md) | Paseo 多 Bot 一键接入（`agy` + `pi` + `claude` + `codex`）与 `paseo-wanda-brain` 插件安装指南 |
| [docs/memory-architecture.zh-CN.md](./docs/memory-architecture.zh-CN.md) | 四层记忆与知识边界、L0–L2 三级渐进加载与改前原子轻备份 |
| [docs/usage-guide.zh-CN.md](./docs/usage-guide.zh-CN.md) | 裸用 Agent CLI 与 Wanda 的使用边界及日常资产沉淀节奏 |
| [docs/permissions.zh-CN.md](./docs/permissions.zh-CN.md) | `/mode` 三档权限、高危红线与熔断说明 |
| [docs/reference.zh-CN.md](./docs/reference.zh-CN.md) | 全部功能规格、环境变量表、ACP 代理与后台运维细则 |
| [docs/TODO.zh-CN.md](./docs/TODO.zh-CN.md) | 核心引擎待办、远期规划与设计边界 |
| [docs/DONE.zh-CN.md](./docs/DONE.zh-CN.md) | 已完成交付的历史里程碑归档 |
| [AGENTS.zh-CN.md](./AGENTS.zh-CN.md) | 仓库自身开发与贡献的工程宪章（架构分层、安全边界与测试规范） |

## 安全边界与开发测试

- 严格私聊白名单：群组消息与非白名单用户均静默忽略。
- 非操作系统沙箱：底层 Agent CLI 以本机当前用户权限运行，请审慎核对权限请求和定时任务定义。
- 一 profile 一进程隔离运行状态、环境变量、凭据配置与故障半径；同一操作系统用户下并非文件系统沙箱。
- 手动和定时复盘都需要明确批准，并校验目标版本。Telegram `/review` 直接展示单条差异或多条编号列表，可在详情卡片上批准或拒绝；CLI 使用 8 位提案 ID。交互会话内显式指令允许通过 `memory_write` 协作直写，具备乐观版本锁、安全扫描与连续失败熔断，兼顾单人使用流畅度。
- 自动复盘默认关闭（`REVIEW_AUTO_ENABLED=false`），使用所选后端。agy 采用临时工作区、`plan`、`--sandbox`、无 MCP 与拒绝审批；Pi 禁用工具、扩展、MCP、技能与上下文发现，stdin 输入提示词，最小环境保留 `HOME` 复用 `auth.json`，不注入任意 API 密钥。两者均为纵深防护，不是 OS 强隔离。
- 全套测试完全离线运行（不联网、不消耗真实额度、不触碰真实系统服务）：

```sh
pnpm typecheck
pnpm build
pnpm test
pnpm release:pack
```

## 开源协议

[MIT](./LICENSE)
