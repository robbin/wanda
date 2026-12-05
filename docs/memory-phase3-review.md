# Phase 3 审查与验收说明

## 范围与状态

基线：`main` / `ff3f3fb`，开始时工作区干净。仅实施单一自由格式 `MEMORY.md` 的协作式写入保护；所有修改留在工作区，未 commit、push 或部署。

未修改 `docs/memory-design.md`、`TODO.md`、`package.json`、`pnpm-lock.yaml`，零新增 npm 依赖。未读写线上 `~/.wanda` / `~/.paseo` 文件。未实现 Phase 4–5 的 review、proposal、SQLite 或自动调度。

## 核心契约

### 读取与版本

- `memory_read` / `wanda memory read` 每次从配置绑定的脑目录安全重读 `MEMORY.md`，不使用首轮 Prompt 快照，不接受路径参数。
- 成功返回 `kind: "ok"`、`text`、`bytes`、`limit: 16384`、四舍五入整数 `percent`、`truncated`、`exists`、`version`；命中辅助检测时另附 `warnings`。
- `bytes` 与完整小写 SHA-256 `version` 均以磁盘原始字节计算，不剥除 BOM，不归一化 CRLF/空白。
- 不存在：`exists: false`、`version: "missing"`。空文件：`exists: true`，版本为 SHA-256 空内容摘要；两者不能混用。
- 最多读取 256 KiB；返回正文为不超过 16 KiB 的原始 UTF-8 前缀（尽可能在换行处截断）。超限时 `bytes`/`version` 仍描述完整文件。修改未显示部分需要另外核对原文，不能猜测或盲写。
- 复用路径白名单、词法/规范路径检查，拒绝符号链接叶节点、符号链接脑目录、硬链接、非普通文件、无读权限、NUL、非法 UTF-8、超过 256 KiB 的文件；检查父目录与文件 inode/dev、读取前后状态及并发增长。只有经验证叶节点的 ENOENT 被视为不存在。
- 读取及首轮加载的凭据/注入检测只给警告，不自动改写文件。正文是用户原始记忆，不承诺已脱敏；警告不是安全证明。首轮加载原有清理/显示逻辑与冻结生命周期保留。

### 写入

所有请求必须带 `expectedVersion`。允许以下四种 JSON：

```json
{"expectedVersion":"missing","op":"add","text":"用户偏好简洁回复。\n"}
```

```json
{"expectedVersion":"<memory_read 返回的完整 SHA-256>","op":"patch","oldText":"旧事实","text":"新事实"}
```

```json
{"expectedVersion":"<memory_read 返回的完整 SHA-256>","op":"remove","oldText":"过期事实"}
```

```json
{"expectedVersion":"<memory_read 返回的完整 SHA-256>","op":"batch","operations":[{"op":"remove","oldText":"过期事实"},{"op":"add","text":"\n新事实。\n"}]}
```

- `add` 仅按字面追加，调用者自行提供换行；`patch`/`remove` 的非空 `oldText` 必须精确且唯一，重叠匹配也算多匹配。不存在自动模糊替换、分段标记、重排或 Markdown 格式化。
- 无匹配/多匹配拒写，最多给 3 条只读参考，每条最多 160 个 Unicode 字符。先对完整参考内容脱敏再裁剪；不回显调用者的敏感 `oldText`。
- `batch` 最多 32 步，内存中顺序验证，任何一步失败都不写正文；最终结果扫描及容量校验通过后只执行一次原子替换。单文本字段最多 256 KiB，中间结果最多 512 KiB，避免无界内存放大。
- 最终 UTF-8 字节数不超过 16 KiB；原文件本已超限时允许严格净缩减，即使缩减后仍超限。超过 16 KiB 时等长替换与增长均拒绝。读取失败绝不当作空文件。
- 锁为 `dirname(stateFile)/memory.lock`，以 `O_CREAT | O_EXCL | O_NOFOLLOW`、`0600` 创建并写入 PID/时间戳。20 ms 间隔短等待，总等待上限约 400 ms；CLI/MCP 的同步入口在此期间会短暂阻塞。
- 不按 TTL 抢锁，即使元信息 PID 看似已退出也不自动删除。超时报 `lock_timeout`；维护者必须确认没有写入者、排除 PID 复用及多主机风险后，才可手动清理遗留锁。读取不需要获得写锁。
- 锁内重读比较版本；不一致返回 `conflict` 及最新 `version`。同目录独占 `0600` 临时文件，校验身份后写入并 `fsync`，再次重读正文/验证父目录、临时文件与持有锁，最后 `rename`。常规失败清理本次临时文件和本次锁。
- 清理也受身份检查约束：若文件/父目录被非协作进程替换、硬链接化或无法确认身份，宁可留下待人工检查的临时文件/锁，也不通过已变路径删除别人的文件。
- 成功返回新 `version`、字节数/容量/百分比及 `exists: true`。错误使用固定代码/消息，不暴露原生异常路径或敏感原文。
- 这是协作式保护，不是 OS 写入沙箱。同脑目录的协作写入者必须使用同一状态目录。最终重读尽量发现手改漂移，但无法原子阻止原生编辑在最后检查与 `rename` 之间插入写入；也不承诺目录项断电持久性或跨网络文件系统锁语义。

### 辅助扫描与熔断

- 使用 `redactHistory` 是否改变文本检测明显凭据，并检测常见中英文越权提示、系统角色标记等。扫描针对批次最终结果；命中时拒写，只返回类别，不回显敏感文本。检测可能误报/漏报，不提供完备安全保证。
- 每个 `McpSession` 独立记录连续 `memory_write` 失败次数；成功清零，读取不会清零。第 3 次失败附 `stopRetry: true`，之后该会话所有写请求返回 `circuit_open`，不触盘；提示停止重试、不得换编辑器绕过、直接回复用户。
- 不影响其他会话、CLI 或通道。CLI 是独立人工维护入口，不伪造跨 CLI 进程的会话熔断。
- 写入立即改变磁盘，新会话能加载新记忆；活跃会话首轮冻结快照不变。

## 状态保护、MCP 与 CLI

- 统一状态集合覆盖自定义 `stateFile`、`cron-state.json`、`memory.lock`，以及设计第五节规定的保留名称 `review-state.json`、`review-proposals.json`、`cache`。这里只保留路径，未创建这些未来功能。
- 同时保护词法/规范路径别名、`.`/`-` 后缀（临时/锁、`-wal`/`-shm`/`-journal` 等）及子树。记忆、历史读写、出站文件、指令、Skill 与现有 Cron 配置读取统一使用此判定；Cron/Skill 仅替换保护判定，没有新增调度或授权行为。
- MCP 保持极薄 NDJSON 适配，三工具 `tools/list` 的结果 JSON 实测 2,416 字节，回归预算小于 3,500 字节。写工具 schema 只描述紧凑形状，细分操作的必填字段/未知字段拒绝在核心再次执行。
- `memory_read` 为只读；`memory_write` 的 `readOnlyHint`、`destructiveHint`、`idempotentHint` 均为 false。
- `WANDA_MCP_ENABLED=false` 禁止自动挂载与 MCP 工具执行；显式启动关闭状态的 MCP 不列出工具。`HISTORY_ARCHIVE_ENABLED=false` 只关闭归档和 `session_search`，记忆工具仍可挂载和使用。CLI 人工入口不受 MCP 挂载开关连带禁用。
- 已核对 `src/mcp/environment.ts` 与 `src/config.ts`：现有五项最小脑环境白名单和配置开关足够，无需修改。没有添加 Telegram Token 或其他凭据传递。

```sh
wanda memory read --json --env-file /path/to/test.env
wanda memory write '{"expectedVersion":"missing","op":"add","text":"A durable fact.\n"}' --json --env-file /path/to/test.env
wanda memory write --help
```

`--json` 控制结果输出；写入参数是单个 JSON 字符串，与 MCP 相同。不要把凭据放进命令行（也不要存入记忆）。CLI 不自动创建脑目录、不修改调用者环境；写入时可创建配置的私有状态目录以取得锁。

## 验证

最终离线检查：

| 命令 | 结果 |
| --- | --- |
| `pnpm typecheck` | 通过 |
| `pnpm build` | 通过 |
| `pnpm test` | 1,168 / 1,168 通过；0 失败、跳过或取消 |
| `git diff --check` | 通过 |

新增测试覆盖原始字节/hash、缺失/空文件、精确编辑、重叠多匹配、脱敏候选、批次顺序/回滚、最终容量及超限缩减、权限/符号链接/硬链接/FIFO/非法 UTF-8/并发增长 fail-closed、扫描与原文不回显、手改版本冲突、四进程同版本唯一获胜及重读重试不丢更新、跨进程锁等待、遗留锁保守拒写、锁替换保护、fsync/rename 故障、父目录/inode 替换、临时文件硬链接竞态、会话熔断隔离与清零、开关四组合、CLI/MCP 共用契约与状态集合跨入口保护。现有首轮冻结、双通道、指令纪律及最小环境测试全部保留并通过。

## agy 1.5.25 真实会话实录

命令：

```sh
node scripts/phase3-agy-smoke.mjs --keychain-home --process-per-session
```

使用独立临时 `--gemini-dir`、脑目录、历史、状态和 XDG 目录；禁用默认 customizations 和 telemetry。HOME 只保留给 agy 自行访问已有系统钥匙串，不复制凭据、不运行登录、不读取生产脑数据。仅授权这次合成脑工具调用，不允许原生文件/命令降级。

实录见 [phase3-evidence/agy-1.5.25.json](phase3-evidence/agy-1.5.25.json)。记录工具名称、版本摘要、字节数、合成哨兵命中、环境变量名称及 EOF/退出事件，不记录原始模型回复、凭据或 agy 原始日志。

首轮实机于 `2026-12-05T20:18:27Z` 开始，实际 MCP 子进程于最终当时构建完成后启动，模型回合耗时约 21.6 秒：

1. `tools/list` 可见 `session_search`、`memory_read`、`memory_write`，2,416 字节。
2. `session_search` 真实命中合成历史哨兵，`kind: "ok"`。
3. `memory_read` 返回 `version: "missing"`、0 字节。
4. `memory_write` 使用 `expectedVersion: "missing"`、`op: "add"` 成功，29 字节。
5. 再次 `memory_read` 看到合成记忆哨兵，hash 与写入返回完全一致；脚本另检查磁盘正文逐字一致。
6. `session/close` 后 MCP 收到 EOF 并以 0 退出，宿主 EOF 后也以 0 退出、无信号、stderr 为 0 字节、无残留 MCP；未调用强制清理。

最终构建复核于 `2026-12-05T20:24:34.825Z` 开始，模型回合耗时约 25.2 秒；三工具调用、29 字节写入/回读、MCP 与宿主 EOF 退出、零残留再次全部通过。两次独立轻量实机记录均保存在同一证据文件中，以每次运行的 `completed`、`session_close`、`host_exit` 与 `cleanup` 事件为准。

## 改动文件清单

### 业务、安全与适配

- `src/bridge/memory.ts`：共用原始安全读取、版本/字节基础、辅助扫描、首轮加载警告。
- `src/bridge/memory-store.ts`（新增）：读写契约、精确操作、批次、锁、版本冲突、预算和原子替换。
- `src/bridge/memory-cli.ts`（新增）：CLI 参数、帮助与结果展示。
- `src/bridge/file-safety.ts`：统一受保护状态集合及匹配器。
- `src/bridge/history.ts`：归档读写接入统一保护。
- `src/bridge/outbound-files.ts`：出站文件接入统一保护。
- `src/bridge/cron.ts`、`src/bridge/skills.ts`：仅同步共用保护判定。
- `src/bridge/instructions.ts`、`src/i18n.ts`：版本化维护、降级/熔断纪律与加载警告，保留事实/路由/确认边界。
- `src/acp/brain-mcp.ts`：修正挂载开关正交性，传递实际归档开关。
- `src/mcp/server.ts`：两项紧凑工具及单 McpSession 熔断。
- `src/mcp/entry.ts`：保留显式关闭配置供服务端拒绝工具执行。
- `src/cli.ts`：`wanda memory read/write` 入口。

### 测试与验收材料

- `tests/memory-store.test.ts`（新增）：核心安全、精确性、回滚、并发及故障注入。
- `tests/memory-adapters.test.ts`（新增）：MCP/CLI、开关、熔断、统一保护及指令契约。
- `tests/mcp.test.ts`、`tests/brain-mcp.test.ts`：更新工具数量/体积及开关预期。
- `scripts/phase3-agy-smoke.mjs`（新增）：可复跑的 opt-in 隔离实机门禁。
- `docs/phase3-evidence/agy-1.5.25.json`（新增）：轻量实机事件实录。
- `docs/memory-phase3-review.md`（本文件）：契约、限制、检查结果和审查入口。
