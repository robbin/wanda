# Wanda 共享大脑（Paseo 钩子插件）

[English](./README.md) | 简体中文 · [Paseo 完整接入指南](../../docs/paseo.zh-CN.md)

这是一个极薄的纯服务端 [Paseo](https://paseo.sh) 生命周期钩子插件，用于在 Paseo 中把本机 Wanda Bot 的共享大脑（`shared/USER.md`、`BOT.md`、`MEMORY.md`、主题记忆、技能索引、`KNOWLEDGE_ROOT` 指引与 `wanda-brain` stdio MCP 工具）挂载到显式映射的自定义 Provider——主要面向 Claude Code（`extends: "claude"`）、Codex（`extends: "codex"`）与 Pi Agent（`extends: "pi"`）等不走 `wanda acp-proxy` 的非 ACP 引擎。

## 工作原理

本插件不重复实现 Wanda 的安全校验或脱敏逻辑，而是作为本机 `wanda` CLI 的极薄协议适配层：

- 在 `agent.open.before` 时调用 `wanda [-p <profile>] brain-context --cwd <cwd> --json` 获取共享大脑指令与 `wanda-brain` MCP 配置，完整复用 Wanda 主仓的路径隔离、`KNOWLEDGE_SKILLS`、`SHARED_CONTEXT_ENABLED` 与符号链接校验。
- 在 `agent.turn.after` 时按 `turnId` 分页提取 `entries[].item` 文本（使用 `wholeTurns: true`），携带冻结的 `expectedDefaultCwd` 与确定性幂等键调用 `wanda [-p <profile>] history append --stdin --json`，复用 Wanda 主仓的完整脱敏、安全写入与跨月去重。
- 插件自身绝不读取任何 Bot 的 `.env` 文件，并以最小 OS/运行时环境变量白名单拉起 `wanda` 子进程。

## 安装与配置

### 推荐方式：通过 Wanda CLI 一键配置

运行一条命令即可自动对齐 `~/.paseo/config.json` 与 `~/.wanda/paseo-providers.json` 并按需安装本插件：

```bash
wanda paseo sync --all --install-plugin --reload
# 仅预览变更不落盘：
wanda paseo sync --all --dry-run
# 查看当前接入状态：
wanda paseo status --all
```

### 手动配置

1. 在 `~/.paseo/config.json` 定义自定义 Provider（以 `pi` 为例，`claude` / `codex` 同理指定对应 `extends`）：

```json
{
  "agents": {
    "providers": {
      "wanda-karen": {
        "extends": "pi",
        "label": "Karen · 共享大脑",
        "models": [
          {
            "id": "ollama-cloud/deepseek-v4.1-flash",
            "label": "DeepSeek V4.1 Flash",
            "isDefault": true,
            "thinkingOptions": [
              { "id": "low", "label": "Low" },
              { "id": "high", "label": "High", "isDefault": true },
              { "id": "max", "label": "Max" }
            ]
          }
        ]
      }
    }
  }
}
```

2. 在 `~/.wanda/paseo-providers.json`（`chmod 600`）中将 Provider ID 映射到 Wanda profile：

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

- `profile`：`"default"` 对应默认 Bot，命名 Bot（如 `"karen"`）对应 `wanda -p karen ...`。
- `archiveHistory` / `mcpEnabled`（可选）：只可进一步收紧（关闭）；Bot 自身的 `HISTORY_ARCHIVE_ENABLED=false` 或 `WANDA_MCP_ENABLED=false` 始终优先。
- 请勿在同一绑定 Provider 上重复挂载同名 `wanda-brain` MCP，否则 Paseo 打开会话时会拒绝重复的 MCP 名称。

3. 安装插件并重载 Paseo：

随 Wanda 发行版安装（推荐，运行时无需 `pnpm install`）：

```bash
paseo plugin install ~/.wanda/app/plugins/paseo-wanda-brain
paseo reload
```

从 Paseo 插件市场或 GitHub 仓库安装：

```bash
# Paseo 插件市场（已上架为 robbin/wanda-brain），或直接按仓库路径安装：
paseo plugin install git:robbin/wanda:plugins/paseo-wanda-brain --ref v2.5.2
paseo reload
```

源码开发与测试：

```bash
cd /path/to/wanda/plugins/paseo-wanda-brain
pnpm install
pnpm run typecheck
pnpm test
paseo plugin install /path/to/wanda/plugins/paseo-wanda-brain
paseo reload
```

完整手动 JSON 模板与常见问题排查见 [docs/paseo.zh-CN.md](../../docs/paseo.zh-CN.md)。

## 安全边界

- 仅作用于 `~/.wanda/paseo-providers.json` 中显式列出的自定义 Provider ID；内置 `pi`、`codex`、`claude`、`better-paseo-antigravity`、后台 Agent 及 `purpose: "history"` 打开操作一律跳过。
- 读取 `~/.wanda/paseo-providers.json` 启用父目录链校验、`O_NOFOLLOW | O_NONBLOCK`、常规单链文件、POSIX 属主与非同组/全局可写校验及 64 KiB 上限；解析失败绝不向日志回显文件内容，也不会阻断其他原生 Provider。
- `agent.open.before` 读取一次绑定和归档开关。运行中删除、改绑或关闭映射归档不会撤销已有会话；要立即停止，请关闭或归档该会话。重新打开才读取新映射。每次写入仍核验 `defaultCwd`。
- Bot 自身的 `HISTORY_ARCHIVE_ENABLED=false` 与 `WANDA_MCP_ENABLED=false` 始终优先于映射文件配置。
