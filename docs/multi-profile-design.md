# Wanda Multi-profile 基础架构设计（Step 1）

[返回 README](../README.zh-CN.md) · [演进路线](../TODO.zh-CN.md) · [知识库绑定设计](./knowledge-workspace-design.md)

## 目标与范围

建立「一 profile 一独立 Node 进程」的多 Bot 基础架构，同时对现有单 Bot 用户保持 100% 向下兼容。

本阶段（Step 1）聚焦多 Bot 核心底座：

1. 统一的 profile 目录约定与向后兼容语义。
2. 独立用户服务单元（`launchd` / `systemd`）与日志隔离。
3. Profile 生命周期命令（`wanda profile create/list/remove`）。
4. 全局 profile 路由（`wanda -p <name> <cmd>` / `WANDA_PROFILE`）与 `acp-proxy` 集成。
5. 批量编排（`wanda status|start|stop|restart|doctor --all`）、`doctor --all` 跨 profile 冲突检测与 `wanda update` 滚动重启。

以下内容留在 Step 2，不在本次变更范围内：

- 知识库子域与技能子集过滤（`DOMAIN_PATHS`、`KNOWLEDGE_SKILLS`）。
- `wanda doctor --quiet-if-clean`、重启循环熔断器与 `(pid, start_time)` 进程指纹校验。
- 跨 Bot 通信与共享技能库（属于后续任务）。

## 目录布局与兼容原则

```text
~/.wanda/
├── app/                     # 所有 profile 共享的运行时代码
├── bin/wanda                # 统一 CLI 入口
├── .env                     # default profile 配置（0600），与单 Bot 完全兼容
├── state/                   # default profile 状态目录（0700）
├── workspace/               # default profile 大脑目录（0700）
└── profiles/                # 命名 profile 根目录（按需创建，0700）
    ├── writing/             # 命名 profile 目录（0700）
    │   ├── .env             # 独立凭据与配置（0600）
    │   ├── state/           # 独立状态目录（0700）
    │   └── workspace/       # 独立大脑目录（0700）
    └── wealth/
        ├── .env
        ├── state/
        └── workspace/
```

兼容与命名规则：

1. 根级 `~/.wanda` 即隐式的 `default` profile。未传 `-p` 且未设 `WANDA_PROFILE` 时，行为与单 Bot 版本完全一致（包括源码仓库下 `resolveEnvFile` 优先读取仓库 `.env` 的既有逻辑）。
2. 命名 profile 名称必须匹配 `^[a-z0-9][a-z0-9_-]{0,31}$`（1–32 位小写字母、数字、连字符、下划线，以小写字母或数字开头），避免 macOS 大小写不敏感文件系统冲突，并可直接嵌入服务名与日志文件名。
3. 保留禁用名：`default`、`all`、`app`、`bin`、`state`、`workspace`、`profiles`、`shared`。禁止在 `profiles/` 下创建这些名称的目录。
4. 运行时隔离边界：每个 profile 拥有独立 Node 进程、独立 `.env`、`state/`（含 `gemini-api-profile`）、`workspace/` 与独立 `wanda-brain` MCP 参数。文档与文案中明确说明：同一 OS 用户下进程隔离的是运行态、凭据环境、会话、审批与 Cron，不构成 OS 级文件系统沙箱。

## 服务单元与日志命名

| Profile | macOS launchd Label | macOS 日志路径 | Linux systemd Unit | systemd Description |
| --- | --- | --- | --- | --- |
| `default` | `com.wanda.service` | `~/Library/Logs/com.wanda.service.log` | `wanda.service` | `Wanda` |
| `<name>` | `com.wanda.service.<name>` | `~/Library/Logs/com.wanda.service.<name>.log` | `wanda-<name>.service` | `Wanda (<name>)` |

- `default` profile 的 plist、systemd unit 与日志路径保持原样，不破坏现有单 Bot 安装与单测。
- 命名 profile 的服务启动参数与单 Bot 相同：`node --env-file=<profileDir>/.env <appRoot>/dist/index.js`，不向服务文件写入任何密钥明文。

## CLI 契约设计

### 全局 profile 选择

支持在子命令前指定 `-p <name>`、`--profile <name>` 或 `--profile=<name>`（拒绝空值与重复指定），并支持环境变量 `WANDA_PROFILE=<name>`。

优先级：CLI `-p` / `--profile` > `WANDA_PROFILE` > 默认单 Bot 模式。

```bash
wanda -p writing doctor
wanda -p writing install
wanda -p writing status
wanda -p writing logs -n 100
wanda -p writing run
wanda -p writing history search "关键词"
wanda -p writing memory read
wanda -p writing review list
wanda -p writing skills audit
wanda -p writing acp-proxy acp
```

校验与互斥规则（fail-closed）：

1. `-p default` 显式指向根级 `~/.wanda`（`~/.wanda/.env` 与默认服务 label）。
2. `-p <name>` 指向不存在的命名 profile 目录时直接报错退出，提示先运行 `wanda profile create <name>`。
3. Profile 选择与 `--` 前显式的 `--env-file` / `--env-file=` 同时使用时报错拒绝（含 `acp-proxy`），避免目标文件歧义；history 的 `--` 后为字面检索词，代理的 `--` 及其后参数原样透传给 `agy`，不再解析为 Wanda 选项。
4. 仅服务命令（含 `gateway` / `service` 别名）的 `--all` 与 profile 选择互斥；`skills proposals --all`、`review list --all` 等大脑子命令仍可选择 profile。
5. `wanda mcp` 保持既有安全契约（仅读取显式传入的脑环境，绝不加载 `.env`），传入 `-p` 或设置了 `WANDA_PROFILE` 时不读取 `.env`；显式传 `-p` 给 `wanda mcp` 时直接报错拒绝。
6. `wanda -p <name> acp-proxy [args...]` 在代理环境变量中注入该 profile 的 `WANDA_ENV_FILE`，且不把 `-p <name>` 透传给底层 `agy`。
7. `wanda -p <name> version` 展示当前 profile 名称及解析后的 `.env` 路径。
8. `wanda update` 作用于共享运行时及所有原运行中的 profile，拒绝显式 `-p` / `--profile`（含等号写法）；环境中的 `WANDA_PROFILE` 被忽略，不加载其指定 profile 的 `.env`。

### Profile 生命周期命令

`wanda profile create <name> [--non-interactive|-y]`

- 校验 `<name>` 合法且非保留名，检查 `<WANDA_HOME>/profiles` 与 `<WANDA_HOME>/profiles/<name>` 不为符号链接且目标尚不存在（已存在则失败，不覆盖）。
- 以 `0700` 创建 `<profileDir>`、`<profileDir>/workspace`、`<profileDir>/state`。
- 基于 `.env.example`（或内置模板）以 `0600` 和 `O_NOFOLLOW` 写入 `<profileDir>/.env`，自动填入该 profile 专属的 `DEFAULT_CWD` 和 `STATE_FILE`（`WANDA_HOME` 为 `~/.wanda` 时写 `~/.wanda/profiles/<name>/workspace` 和 `~/.wanda/profiles/<name>/state/state.json`；自定义 `WANDA_HOME` 时写绝对路径）。
- 交互模式（TTY 且未传 `--non-interactive` / `-y`）下提示输入 `TELEGRAM_BOT_TOKEN` 和 `TELEGRAM_ALLOWED_USER_IDS`，允许留空稍后编辑；绝不在 stdout/stderr 回显密钥。
- 输出后续指引：`wanda -p <name> doctor` 与 `wanda -p <name> install`。

`wanda profile list [--json]`

- 按统一发现逻辑列出所有 profile：`default`（若根级 `.env`、默认服务配置或默认 `workspace/` 存在）排第一，其余合法命名 profile 按字母序排列。
- 展示名称、配置路径、`.env` 状态、服务安装状态、运行状态（running / stopped / not installed）。
- `--json` 输出无密钥的结构化 JSON。

`wanda profile remove <name> [--yes|-y] [--force]`

- 拒绝删除 `default`。
- 校验 `<name>` 合法、目标存在于 `<WANDA_HOME>/profiles/<name>`、目录及其父级均非符号链接且规范路径严格位于 `<WANDA_HOME>/profiles` 下。
- 若该 profile 已安装用户服务：
  - 未传 `--force` 时拒绝删除，提示先运行 `wanda -p <name> uninstall` 或加 `--force`。
  - 传入 `--force` 时先调用该 profile 的 `uninstall` 停止并移除服务单元，再继续删除。
- 确认门控：交互模式要求确认（如输入 profile 名确认），非交互模式必须显式传 `--yes` / `-y`。
- 删除范围严格限定于 `<WANDA_HOME>/profiles/<name>`，绝不触碰外部目录（如 `KNOWLEDGE_ROOT`）。

### 批量服务编排（`--all`）与 `wanda update`

支持 `--all` 的命令：

- `wanda status --all`
- `wanda start --all`
- `wanda stop --all`
- `wanda restart --all`
- `wanda doctor --all`
- 同样兼容 `wanda gateway <cmd> --all` 与 `wanda service <cmd> --all`。
- `install`、`uninstall`、`logs` 不支持 `--all`，传入时报错提示逐个操作。

执行行为：

1. 使用统一的 `discoverProfiles()` 发现目标列表（`default` 优先，其余按字母序）；列表为空时 `doctor --all` 返回失败提示尚未初始化，其余命令输出友好提示。
2. 顺序遍历每个 profile，输出清晰分节头（如 `=== profile: default ===`）。单个失败不阻断后续 profile 执行；末尾打印汇总，任一项失败则进程退出码为 `1`。
3. `start --all`、`stop --all`、`restart --all` 遇到未安装用户服务的 profile 时输出 `[SKIP] User service not installed` 并视为跳过而非失败。
4. `wanda update` 滚动重启：
   - 更新 `~/.wanda/app` 前先通过 `discoverProfiles()` 探测当前已安装且正在运行（`status` 返回 `exitCode === 0`）的 profile 列表。
   - 调用 `install.sh --update` 替换 `~/.wanda/app`（保留 `.env`、`state/`、`workspace/` 与整个 `profiles/` 目录）。
   - 未传 `--no-restart` 时，依次对更新前处于运行状态的 profile 执行 `restart`；未运行或未安装的 profile 保持不动；若部分重启失败，继续处理剩余 profile 并在末尾汇报失败项与非零退出码。

### `wanda doctor --all` 跨 Profile 冲突检测

在完成各 profile 独立体检后，追加 `=== cross-profile checks ===` 区块，发现以下任一冲突即输出 `[FAIL]` 并返回非零退出码：

1. 重复 `TELEGRAM_BOT_TOKEN`：读取各 profile `.env` 的非空 Token 并计算 SHA-256 摘要比对；若多个 profile 摘要相同，仅输出冲突的 profile 名称，绝不输出 Token 原文或片段。同时将所有已读敏感值加入统一脱敏集合做纵深保护。
2. 状态目录冲突：对各 profile 解析出的 `STATE_FILE` 父目录做 `canonicalPath` 规范化；若任意两个 profile 的状态目录相同或互为包含（`within`），报 `[FAIL]`。
3. 默认工作目录冲突：对各 profile 解析出的 `DEFAULT_CWD` 做 `canonicalPath` 规范化；若任意两个 profile 相同或互为包含，报 `[FAIL]`（防止多 Bot 共写同一份 `BOT.md`/`MEMORY.md`/`history/`/`schedules.json`）。多个 profile 共享同一个 `KNOWLEDGE_ROOT` 属于合法用法，不报冲突。
4. 服务 Label 冲突：若任意两个 profile 映射出相同服务 label，报 `[FAIL]`。
5. 异常目录条目告警：若 `<WANDA_HOME>/profiles/` 下存在符号链接、非目录文件或非法命名的子目录，输出 `[WARN]` 提示已忽略，绝不跟随读取。

## 代码模块规划

1. 新增 [src/profiles.ts](file:///Users/robbin/Code/Wanda/src/profiles.ts)（纯 Node 标准库，零新增依赖）：
   - `validateProfileName(name)`：名称正则与保留名校验。
   - `resolveProfileLayout(wandaHome, name, platform, home)`：计算 `profileDir`、`envFile`、`workspace`、`stateFile`、`label`、`unit`、`logFile`。
   - `discoverProfiles(wandaHome, deps)`：安全枚举 `default` 与合法命名 profile，同时收集异常目录项告警。
   - `checkCrossProfileConflicts(profiles, deps)`：跨 profile 的 Token 摘要去重、状态目录重叠、默认工作目录重叠与 label 冲突检测，带完整敏感值脱敏。
2. 更新 [src/cli.ts](file:///Users/robbin/Code/Wanda/src/cli.ts)：
   - 解析全局 `-p` / `--profile` 与 `WANDA_PROFILE`，实施冲突与存在性检查。
   - 实现 `wanda profile create|list|remove`。
   - 为 `status|start|stop|restart|doctor` 增加 `--all` 编排与跨 profile 检查聚合。
   - 更新 `runUpdate()` 为多 profile 滚动重启。
   - 更新 `help` / `version` 输出，并打通 `run`、`init`、`acp-proxy`、`history`、`memory`、`review`、`skills` 的 profile 路径解析（`mcp` 拒绝 `-p`）。
3. 更新 [src/ops/service.ts](file:///Users/robbin/Code/Wanda/src/ops/service.ts)：
   - `RenderOptions` 支持可选 `description`（仅命名 profile 设为 `Wanda (<name>)`，`default` 保持 `Wanda`）。
   - 保持现有参数与输出格式向后兼容，按需导出轻量辅助方法（如检查服务配置文件是否存在、判断服务是否运行、读取解析 `.env`），避免逻辑重复。
4. 文档与清单同步：
   - 同步更新 `README.md`、`README.zh-CN.md`、`docs/reference.md`、`docs/reference.zh-CN.md` 和 `TODO.md`。

## 验收与测试要求

全部测试沿用 `node:test` 离线回归风格（零真实网络、零真实 `launchctl` / `systemctl` 调用）：

1. 向下兼容：不传 `-p` 且无 `profiles/` 目录时，所有既有测试零改动通过，`default` 服务 label/plist/unit/log 路径保持完全一致。
2. 名称与路径安全：覆盖非法 profile 名、保留名、大写字母、路径穿越、`profiles/` 或子目录为符号链接时的拒绝逻辑。
3. Profile 生命周期：覆盖 `create`（`0700`/`0600` 权限、不回显密钥、不覆盖已存在）、`list`（文本与 `--json`、无密钥泄露）、`remove`（拒绝删 `default`、拒绝删已安装服务除非 `--force`、非交互要求 `--yes`、不触碰外部 `KNOWLEDGE_ROOT`）。
4. 全局 `-p <name>` 路由：覆盖服务命令、`run`、`acp-proxy`（确认 `-p` 不透传给 `agy`）、大脑 CLI（`history`/`memory`/`review`/`skills`）、`version`，以及 `-p` 与显式 `--env-file`、服务 `--all`、`mcp`、`update` 的冲突拒绝和缺失 profile 报错；覆盖大脑子命令合法 `--all`、`--` 后字面参数、等号选择写法及协议启动错误写 stderr。
5. `--all` 编排与跨 profile 冲突检测：覆盖多 profile 顺序执行、未安装服务跳过、单点失败不中断且整体返回 1；覆盖重复 Token（验证输出不含 Token 原文）、重叠 `STATE_FILE` 目录、重叠 `DEFAULT_CWD`、允许共享 `KNOWLEDGE_ROOT`、异常 symlink 条目告警。
6. 更新与保留：覆盖 `wanda update` 只滚动重启更新前正在运行的 profile、`--no-restart` 跳过重启，以及 `install.sh --update` 完整保留 `~/.wanda/profiles/`。
7. 构建与全量测试：`pnpm typecheck && pnpm build && pnpm test` 全部通过。
