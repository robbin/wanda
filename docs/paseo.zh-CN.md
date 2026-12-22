# Wanda Paseo 接入与插件配置指南

[English](./paseo.md) | 简体中文 · [返回 README](../README.zh-CN.md) · [日常工作流指南](./usage-guide.zh-CN.md) · [详细参考手册](./reference.zh-CN.md)

本指南说明如何将本机所有 Wanda Bot——无论是 Google Antigravity（`agy`）、Pi Agent（`pi`）、Claude Code（`claude`）还是 Codex CLI（`codex`）——一键接入 [Paseo](https://paseo.sh) 作为桌面端 Provider。接入后，Paseo 桌面会话与 Telegram 手机会话共享同一套个人大脑（`shared/USER.md`、`BOT.md`、`MEMORY.md`、`memory/<topic>.md`、受权限过滤的技能索引、`wanda-brain` MCP 工具与脱敏月度历史 `history/YYYY-MM.jsonl`），同时两边会话彼此独立，且 Paseo 端完全不接触 Telegram 凭据。

## 工作方式（双路径自动分流）

Wanda 会按每个 Bot 的 `AGENT_BACKEND` 自动选择最干净的接入方式：

| Bot 后端 | Paseo Provider 形式 | 共享大脑机制 |
| --- | --- | --- |
| `agy`（已装 `better-paseo-antigravity >= 0.12.0`） | `better-paseo-antigravity-wanda` / `better-paseo-antigravity-<bot>`（不写 `extends`） | 走 `wanda -p <profile> acp-proxy acp ...`，完整复用插件加固与用量源 |
| `agy`（未装该插件） | `wanda` / `wanda-<bot>`（`"extends": "acp"`） | 走 `wanda -p <profile> acp-proxy acp ...`，对接 Paseo 原生通用 ACP |
| `pi` | `wanda-<bot>`（`"extends": "pi"`） | Paseo 原生 Pi 引擎 + 单个内置钩子插件 [`paseo-wanda-brain`](../plugins/paseo-wanda-brain/README.zh-CN.md)，通过 `~/.wanda/paseo-providers.json` 显式映射 |
| `codex` | `wanda-<bot>`（`"extends": "codex"`） | Paseo 原生 Codex 引擎，复用 `paseo-wanda-brain` 映射，运行时发现模型 |
| `claude` | `wanda-<bot>`（`"extends": "claude"`） | 原生 Claude Code 引擎，复用 `paseo-wanda-brain`，模型由 Paseo 发现 |

自动同步对 agy 使用 ACP 代理。Pi Agent、Claude Code 和 Codex 的原生 Paseo 提供方通过 `paseo-wanda-brain` 调用 `wanda brain-context` 与 `wanda history append`，复用 Wanda 的大脑和归档。

如果已有可信的外部 stdio ACP 适配器，也可以手动配置一个独立的 `"extends": "acp"` 提供方，命令数组例如 `["/absolute/path/to/wanda", "-p", "writing", "acp-proxy", "--exec", "claude-agent-acp"]`。任何后端的 Bot 都能提供大脑；适配器需自行安装和认证。不要再给同一提供方挂载大脑钩子，否则会重复注入和归档。`wanda paseo sync` 不会自动选择此路径。详见[代理参数与环境](./reference.zh-CN.md#paseo--通用-acp-共享大脑代理)。

## 前置条件

- macOS 或 Linux 宿主机，已安装 Wanda `>= 1.3.0`（可用 `wanda --version` 核对）
- 本机已安装 [Paseo](https://paseo.sh) `>= 0.20.2`
- 如需接入 Pi、Claude Code 或 Codex Bot（使用 `paseo-wanda-brain`）：请先在 Paseo 开启插件总开关（Settings -> Plugins -> Enable plugins，对应 `~/.paseo/config.json` 中 `"pluginsEnabled": true`）
- 可选（推荐 `agy` Bot 安装）：在 Paseo 启用 `better-paseo-antigravity >= 0.12.0`，自动获得任意命名槽位与套餐用量展示

## 快速上手（一条命令搞定）

日常不需要手改 `~/.paseo/config.json` 或 `~/.wanda/paseo-providers.json`：

```sh
# 1. 只读体检：查看所有 Bot 的 Paseo 接入状态与插件状态
wanda paseo status --all

# 2. 先演练预览变更，不落盘
wanda paseo sync --all --dry-run

# 3. 一键同步全部 Bot、按需安装内置大脑插件并重载 Paseo
wanda paseo sync --all --install-plugin --reload
```

同步完成后核对一次状态：

```sh
wanda paseo status --all
paseo plugin ls
```

随后就可以在 Paseo 里直接选用对应的 Provider（如 `better-paseo-antigravity-wanda`、`better-paseo-antigravity-loki`、`wanda-karen`），或在 Settings -> Profiles 里把它们绑成常用角色 Profile。

## 常用 CLI 操作

```sh
# 只同步单个命名 Bot
wanda -p loki paseo sync --reload
wanda -p karen paseo sync --install-plugin --reload

# 为 agy Bot 显式指定接入模式（auto | plugin | acp）
wanda -p loki paseo sync --mode acp --reload

# 单 Bot 自定义 Provider ID 或显示名
wanda -p karen paseo sync --provider-id wanda-karen --label "Karen · 共享大脑" --reload

# 仅针对自定义 Paseo Home 同步（绝不误操作默认 daemon）
wanda paseo sync --all --paseo-home ~/.paseo-dev

# 安全解绑单个或全部 Bot（保留未托管的 Paseo Provider）
wanda -p karen paseo unlink --reload
wanda paseo unlink --all --reload

# 输出机器可读 JSON
wanda paseo status --all --json
```

### 已有的手动或历史配置

对 `agy` 的插件或 ACP 模式，如果当前 Bot 在该模式下没有托管条目，且规范 ID 不存在，Wanda 会查找启动配置完全匹配、未托管且未绑定的 Provider。例如，v1.3.x 的默认 Bot 可能已使用 `better-paseo-antigravity-custom`。找到一个或多个匹配项时，`status` 显示 `unlinked` 并列出候选项；默认 `sync` 显示 `skip`，既不重复创建，也不自动接管。

- 要原地接管其中一个，运行 `wanda -p <bot> paseo sync --provider-id <id>`，例如 `wanda -p default paseo sync --provider-id better-paseo-antigravity-custom`。接管时保留 ID、标签（除非指定 `--label`）和禁用状态。
- 要另建一个 Provider，显式指定规范 ID，例如 `wanda -p default paseo sync --provider-id better-paseo-antigravity-wanda`。

建议命令会把非默认的 `PASEO_HOME` 显式写入 `--paseo-home` 参数。使用非默认目录或设置了 `PASEO_HOST` 时，请按提示重载目标 Paseo 实例，不要重载默认实例。

可执行文件、参数列表和 `extends` 必须完全一致。`env` 中指定了环境文件、覆盖了大脑配置或运行时路径，或选择了其他 Bot，均不匹配。非空的 `WANDA_HOME` 必须与规范路径逐字一致，不忽略首尾空格。若设置了 `HOME`、`PATH`、`NODE_OPTIONS` 或 `WANDA_RUNTIME_ROUTE`，即使值为空也不匹配。若规范 ID 已被占用，仍按原规则检查冲突。

### `wanda paseo sync` 内部执行流程

1. 自动发现 `~/.wanda`（默认 Bot）与 `~/.wanda/bots/<name>/` 下全部合法 Bot，读取各自 `.env` 的 `AGENT_BACKEND` 与 `PI_MODEL`。
2. 安全读取 `~/.paseo/config.json` 与 `~/.wanda/paseo-providers.json`（带父目录链、符号链接及 POSIX 权限校验），检测插件总开关及两个插件的启用状态。
3. 规划各 Bot 条目，绝不触碰无关或冲突的非 Wanda Provider：
   - `agy` Bot 启动命令统一带上显式 `-p <profile>`（含 `-p default`），杜绝宿主环境 `WANDA_PROFILE`/`WANDA_BOT` 造成选错 Bot。
   - `pi` Bot 首次创建时自动继承原生 `pi` 的模型列表并把该 Bot 的 `PI_MODEL` 标为默认；后续同步保留用户自定义模型列表。
   - `codex` Bot 不复制 `codex.models`，也不把 `CODEX_MODEL` 固定到 Paseo。后续同步保留手写 `models`。切换后端前先检查 `status`；`extends` 或 profile 不符时不会接管旧绑定。
   - `claude` 同样不复制模型，也不固定 `CLAUDE_MODEL`。Paseo 使用自己的审批设置；其会话不会列入 Telegram `/sessions`。
4. 写盘前先完成全部门禁检查（`--install-plugin`、`--reload`、`pluginsEnabled` 与默认 daemon 保护），任何门禁未通过绝不改动磁盘。
5. 用 `managedProviders` 按规范化的 `paseoHome` 记录托管关系，不再从启动参数猜测所有权。从 v2.2 升级时，默认 `sync` 仍会接管规范 ID 下启动配置精确匹配且未绑定的 `agy` 条目，或 `extends` 一致、无 `command` 且已绑定同一 Bot 的原生 Provider。请先检查 `status` 和 `sync --dry-run`。已托管或使用规范 ID 的 Provider 若已禁用，会报告 `drift` 并保持禁用。其他 ID 下已禁用的未托管候选项在接管前仍显示 `unlinked`。`sync` 先写映射再写 Paseo 配置，`unlink` 相反；单文件原子替换，无跨文件事务或全局锁。请勿并发修改，失败后检查两份文件。
6. 按需执行 `paseo plugin install` 安装插件，以及 `paseo plugin reload better-paseo-antigravity` + `paseo reload` 使新槽位立即生效。

## 独立安装 `paseo-wanda-brain` 插件

`paseo-wanda-brain` 已上架 Paseo 插件市场（注册 ID：`robbin/wanda-brain`），同时支持以下安装方式：

1. 通过 Paseo 插件市场安装（推荐独立安装方式）：
   - 在 Paseo 客户端 `Settings -> Plugins` 页面搜索 `wanda-brain`（或 `robbin/wanda-brain`）一键安装并启用。

2. 本机随 Wanda 安装包自带（`wanda paseo sync --install-plugin` 默认走这条路）：

```sh
paseo plugin install ~/.wanda/app/plugins/paseo-wanda-brain
paseo reload
```

3. 直接从 GitHub 仓库安装（不跑 `wanda paseo sync` 也可单独安装）：

```sh
paseo plugin install git:robbin/wanda:plugins/paseo-wanda-brain --ref v2.5.2
paseo reload
```

4. 源码开发目录安装（适合本地调试与跑插件测试）：

```sh
cd /path/to/wanda/plugins/paseo-wanda-brain
pnpm install
pnpm run typecheck && pnpm test
paseo plugin install /path/to/wanda/plugins/paseo-wanda-brain
paseo reload
```

## 手动配置参考

完整可直接复制的模板文件位于：

- [`templates/paseo/paseo.config.providers.example.json`](../templates/paseo/paseo.config.providers.example.json)
- [`templates/paseo/paseo-providers.json.example`](../templates/paseo/paseo-providers.json.example)

### `~/.paseo/config.json` 片段

```json
{
  "agents": {
    "providers": {
      "better-paseo-antigravity-wanda": {
        "label": "Wanda · 共享大脑",
        "command": [
          "/path/to/.local/bin/wanda",
          "-p",
          "default",
          "acp-proxy",
          "acp",
          "--disable-telemetry",
          "--process-per-session"
        ]
      },
      "better-paseo-antigravity-loki": {
        "label": "Loki · 共享大脑",
        "command": [
          "/path/to/.local/bin/wanda",
          "-p",
          "loki",
          "acp-proxy",
          "acp",
          "--disable-telemetry",
          "--process-per-session"
        ]
      },
      "wanda-karen": {
        "extends": "pi",
        "label": "Karen · 共享大脑"
      }
    }
  }
}
```

### `~/.wanda/paseo-providers.json`（权限 `chmod 600`）

```json
{
  "wandaBinary": "/path/to/.local/bin/wanda",
  "providers": {
    "wanda-karen": {
      "profile": "karen",
      "archiveHistory": true
    }
  }
}
```

注意事项：

- `better-paseo-antigravity-*` 条目不要添加 `"extends": "acp"`；若未安装该插件，请改用普通 ID（如 `wanda`、`wanda-loki`）并添加 `"extends": "acp"`。
- 手动增删 `better-paseo-antigravity-*` 槽位后，需运行 `paseo plugin reload better-paseo-antigravity && paseo reload`。
- 请勿在同一个已绑定的 Pi、Claude Code 或 Codex Provider 上重复配置同名 `wanda-brain` MCP 服务，否则 Paseo 会在打开会话时拒绝同名冲突。
- 宿主不要通过 `pnpm` 启动 `wanda acp-proxy`，避免脚本输出污染 ACP stdout。
- Bot `.env` 里的 `AGY_BINARY` 必须指向真正的官方 `agy` CLI，不能指回 `wanda acp-proxy`。

## 安全边界与隔离保证

- 保留内置 Provider（`pi`、`codex`、`claude`、`better-paseo-antigravity` 等）、后台 Agent 与 `purpose: "history"` 打开操作一律由 `paseo-wanda-brain` 自动跳过。
- `~/.wanda/paseo-providers.json` 若出现损坏、符号链接、权限过宽或超过 64 KiB 等全局错误，插件仅记录安全日志并跳过注入，绝不阻断其他原生 Provider 正常对话。
- 插件自身不读取任何 Bot `.env`，启动 `wanda` 子进程时采用最小 OS/运行时环境变量白名单，不透传宿主凭据。
- `agent.open.before` 读取一次绑定和归档开关。运行中删除、改绑或关闭映射归档不会撤销已有会话；要立即停止，请关闭或归档该会话。重新打开才读取新映射。每次写入仍核验 `defaultCwd`。
- Bot 自身 `.env` 中的 `HISTORY_ARCHIVE_ENABLED=false` 与 `WANDA_MCP_ENABLED=false` 始终优先于映射文件配置。
- `wanda paseo unlink` 不会删除未托管的手动 Provider，最多解除其大脑映射。由 Wanda 在当前 `paseoHome` 下创建或接管、配置仍匹配的 Provider 则可被删除。

## 常见问题排查

- `paseo-wanda-brain` 未生效：运行 `paseo plugin ls` 与 `paseo plugin logs paseo-wanda-brain` 检查状态，确认 `~/.paseo/config.json` 中 `"pluginsEnabled": true`。
- 新增的 `better-paseo-antigravity-*` 槽位没出现在 Paseo 列表里：确认 `better-paseo-antigravity` 版本 `>= 0.12.0` 且已启用，再运行 `paseo plugin reload better-paseo-antigravity && paseo reload`。
- 提示 `unsafe_config_permissions`：检查 `~/.wanda/paseo-providers.json` 属主是否为当前用户，并执行 `chmod 600 ~/.wanda/paseo-providers.json`。
- `wanda paseo status --all` 显示 `drift`：运行 `wanda paseo sync --all --reload` 对齐启动命令，或检查对应 Provider 是否在 Paseo 里被设为了 `enabled: false`。
