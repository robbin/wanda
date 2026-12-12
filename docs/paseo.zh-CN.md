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

之所以拆成两条路径，是因为 `wanda acp-proxy` 只代理 `agy acp`，不能把 Pi 伪装成 ACP；而 Pi Agent、Claude Code 和 Codex 直接在 Paseo 里跑原生引擎，只需要一个极薄的纯服务端钩子插件 `paseo-wanda-brain`，在会话打开和回合结束时分别调用 `wanda brain-context` 与 `wanda history append`，彻底复用 Wanda 主仓的路径隔离、技能过滤和脱敏逻辑。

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

# 安全解绑单个或全部 Bot（自动保留用户手工创建的 Paseo Provider）
wanda -p karen paseo unlink --reload
wanda paseo unlink --all --reload

# 输出机器可读 JSON
wanda paseo status --all --json
```

### `wanda paseo sync` 内部执行流程

1. 自动发现 `~/.wanda`（默认 Bot）与 `~/.wanda/bots/<name>/` 下全部合法 Bot，读取各自 `.env` 的 `AGENT_BACKEND` 与 `PI_MODEL`。
2. 安全读取 `~/.paseo/config.json` 与 `~/.wanda/paseo-providers.json`（带父目录链、符号链接及 POSIX 权限校验），检测插件总开关及两个插件的启用状态。
3. 规划各 Bot 条目，绝不触碰无关或冲突的非 Wanda Provider：
   - `agy` Bot 启动命令统一带上显式 `-p <profile>`（含 `-p default`），杜绝宿主环境 `WANDA_PROFILE`/`WANDA_BOT` 造成选错 Bot。
   - `pi` Bot 首次创建时自动继承原生 `pi` 的模型列表并把该 Bot 的 `PI_MODEL` 标为默认；后续同步保留用户自定义模型列表。
   - `codex` Bot 不复制 `codex.models`，也不把 `CODEX_MODEL` 固定到 Paseo。后续同步保留手写 `models`。切换后端前先检查 `status`；`extends` 或 profile 不符时不会接管旧绑定。
   - `claude` 同样不复制模型，也不固定 `CLAUDE_MODEL`。Paseo 使用自己的审批设置；其会话不会列入 Telegram `/sessions`。
4. 写盘前先完成全部门禁检查（`--install-plugin`、`--reload`、`pluginsEnabled` 与默认 daemon 保护），任何门禁未通过绝不改动磁盘。
5. 加协作锁（`~/.wanda/paseo-sync.lock`）按收敛顺序原子写盘（`sync` 先写 `~/.wanda/paseo-providers.json` 再写 `~/.paseo/config.json`；`unlink` 顺序相反），并在 `managedProviders` 中按规范化 `paseoHome` 记录 Wanda 创建的所有权。
6. 按需执行 `paseo plugin install` 安装插件，以及 `paseo plugin reload better-paseo-antigravity` + `paseo reload` 使新槽位立即生效。

## 独立安装 `paseo-wanda-brain` 插件

即使不通过 Paseo 插件市场，目前也支持三种安装方式：

1. 本机随 Wanda 安装包自带（推荐，`wanda paseo sync --install-plugin` 默认走这条路）：

```sh
paseo plugin install ~/.wanda/app/plugins/paseo-wanda-brain
paseo reload
```

2. 直接从 GitHub 仓库安装（不跑 `wanda paseo sync` 也可单独安装）：

```sh
paseo plugin install git:robbin/wanda:plugins/paseo-wanda-brain --ref v1.3.0
paseo reload
```

3. 源码开发目录安装（适合本地调试与跑插件测试）：

```sh
cd /path/to/wanda/plugins/paseo-wanda-brain
pnpm install
pnpm run typecheck && pnpm test
paseo plugin install /path/to/wanda/plugins/paseo-wanda-brain
paseo reload
```

待后续上架 Paseo 插件市场后，也可直接在 Paseo 客户端 Settings -> Plugins 页面搜索一键安装。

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
          "/Users/YOUR_USER/.local/bin/wanda",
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
          "/Users/YOUR_USER/.local/bin/wanda",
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
  "wandaBinary": "/Users/YOUR_USER/.local/bin/wanda",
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
- 会话打开时同时冻结绑定关系与规范化大脑目录（`defaultCwd`），每条归档消息写入前均复验实时授权与目标目录；运行中撤销 `archiveHistory`、删除映射、修改 `DEFAULT_CWD` 或把原目录替换成符号链接时立即停止归档，杜绝跨 Bot 错写。
- Bot 自身 `.env` 中的 `HISTORY_ARCHIVE_ENABLED=false` 与 `WANDA_MCP_ENABLED=false` 始终优先于映射文件配置。
- `wanda paseo unlink` 只会删除由 Wanda 创建并记录在当前 `paseoHome` 下的 Provider；用户手工创建的 Provider 只会解除映射，绝不误删。

## 常见问题排查

- `paseo-wanda-brain` 未生效：运行 `paseo plugin ls` 与 `paseo plugin logs paseo-wanda-brain` 检查状态，确认 `~/.paseo/config.json` 中 `"pluginsEnabled": true`。
- 新增的 `better-paseo-antigravity-*` 槽位没出现在 Paseo 列表里：确认 `better-paseo-antigravity` 版本 `>= 0.12.0` 且已启用，再运行 `paseo plugin reload better-paseo-antigravity && paseo reload`。
- 提示 `unsafe_config_permissions`：检查 `~/.wanda/paseo-providers.json` 属主是否为当前用户，并执行 `chmod 600 ~/.wanda/paseo-providers.json`。
- `wanda paseo status --all` 显示 `drift`：运行 `wanda paseo sync --all --reload` 对齐启动命令，或检查对应 Provider 是否在 Paseo 里被设为了 `enabled: false`。
