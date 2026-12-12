# Wanda 共享大脑

为 `~/.wanda/paseo-providers.json` 中显式映射的 Paseo 自定义 Provider（如基于 `extends: "pi"` 的 Pi Agent，以及后续 Codex、Claude Code 等非 ACP 后端）接入对应本机 Wanda Bot 的共享大脑，使 Paseo 桌面会话与 Telegram 共用同一套人设、长期记忆、技能索引、`wanda-brain` MCP 工具与月度归档历史。

## 工作方式

本插件是纯服务端 Paseo 生命周期钩子插件，仅作为本机 `wanda` CLI 的极薄协议适配层：

- 在 `agent.open.before` 时检查 `~/.wanda/paseo-providers.json`，未列出的 Provider 直接放行，不做任何修改。
- 对已绑定的交互会话，调用 `wanda [-p <profile>] brain-context --cwd <cwd> --json` 获取共享大脑指令（`shared/USER.md`、`BOT.md`、`MEMORY.md`、主题记忆、受权限约束的技能索引与 `KNOWLEDGE_ROOT` 指引），并挂载 Wanda 返回的 `wanda-brain` stdio MCP 服务。
- 在 `agent.turn.after` 时按 `turnId` 拉取该回合的 `entries[].item` 文本（使用 `wholeTurns: true` 有界回溯），附带确定性幂等键调用 `wanda [-p <profile>] history append --stdin --json`，复用 Wanda 主仓的完整脱敏、去重与安全写入校验。

## 配置前提

- macOS 或 Linux 宿主，本机已安装 `wanda` CLI（位于 `PATH` 或在映射文件中通过 `wandaBinary` 指定绝对路径）
- Paseo `>=0.20.2`，且已在宿主开启插件功能
- 在 `~/.paseo/config.json` 中定义了对应的自定义 Provider（例如 `"extends": "pi"` 的 `wanda-karen`）
- 在 `~/.wanda/paseo-providers.json`（`0600`）中配置 Provider ID 到 Wanda Bot 的映射，可通过 `wanda paseo sync` 自动生成或手工维护：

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

## 能力、数据边界与限制

- 影响范围：仅作用于 `~/.wanda/paseo-providers.json` 中显式列出的 Provider ID；内置 `pi`、`codex`、`claude`、`better-paseo-antigravity`、后台 Agent 以及 `purpose: "history"` 打开操作一律跳过；遇到全局配置文件损坏或超限时只记安全日志并跳过，不阻断无关 Provider 打开。
- 凭据与 `.env` 边界：插件自身不读取任何 Bot `.env` 文件，并在启动 `wanda` 子进程前清理宿主环境中的 Wanda／大脑配置变量；路径隔离、符号链接防护、`KNOWLEDGE_SKILLS` 过滤、`SHARED_CONTEXT_ENABLED` 开关与全量密钥脱敏均由本机 `wanda` CLI 统一执行。
- 配置文件安全：读取 `~/.wanda/paseo-providers.json` 时启用父目录链校验、`O_NOFOLLOW | O_NONBLOCK`、常规单链文件校验、POSIX 属主与不可同组／全局可写校验与 64 KiB 上限，解析失败绝不向日志回显文件内容。
- 运行中改绑防护：在 `agent.open.before` 时冻结会话绑定并在关闭或归档时释放；若无有效冻结快照（如插件重载后），或实时映射被删除、损坏、撤销（`archiveHistory: false`）或改绑到其他 Bot，自动停止归档而不靠实时配置猜测。
- 关闭优先级：映射中的 `archiveHistory: false` 或 `mcpEnabled: false` 只能收紧能力；Bot 自身的 `HISTORY_ARCHIVE_ENABLED=false` 或 `WANDA_MCP_ENABLED=false` 始终优先。
- MCP 命名限制：请勿在同一已绑定 Provider 上重复挂载同名 `wanda-brain` MCP 服务，否则 Paseo 会在打开会话时拒绝同名冲突。
- 网络与数据流向：插件自身不发起任何外部网络请求；但注入会话的共享大脑指令会随对话发送至该会话所选用的远程或本机模型服务。
