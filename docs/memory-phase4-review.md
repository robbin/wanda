# Phase 4 人工复盘审查说明

## 交付结论

基线 `main / 017618d`。实现通道无关、人工显式触发的一次性复盘，以及 CLI / Telegram 待审提案闭环。未提交、推送或上线；交由主人审查验收。

- `pnpm typecheck`、`pnpm build`、`pnpm test`、`git diff --check` 全部通过。
- 全量离线测试：1220 / 1220，通过，无失败、取消或跳过。Phase 4 专项：52 / 52。
- 本机 `agy 1.5.25` / Node `v24.18.0` 实机闭环通过，实录见 [agy-1.5.25.json](phase4-evidence/agy-1.5.25.json)。
- 原生工具彻底禁写未获证明；只允许人工触发，不满足自动调度升级门槛。

## 核心路径

### 受保护状态与提交顺序

使用 `dirname(stateFile)` 下三个固定名字：`review-state.json`、`review-proposals.json`、`review.lock`；共享 `protectedStatePaths` 明确包含三者及其临时文件别名。聊天 `state.json` v1 不变。

状态读写拒绝符号链接、硬链接、异常 UTF-8、不可读文件、未知 schema 和内容不一致；检查目录身份及读取前后文件身份。两份 JSON 使用同目录 `0600 / O_EXCL / O_NOFOLLOW` 临时文件，文件 `fsync`、原子 `rename`、目录 `fsync`。协作锁 `0600 / O_EXCL`，保存 PID/时间，不按 TTL 抢锁。争用立即返回 busy，不等待模型运行完毕、不阻塞聊天。

写入顺序：

1. 原子提交提案、批次收据和精确 `commit.after` 游标快照。
2. 原子提交 `review-state.json`。
3. 重启遇到提交间隙，先根据 `beforeHash` 恢复已持久化的精确批次，不重新调用模型；即使期间追加了历史，也不会扩大旧批次。

模型返回前或提案提交前崩溃仍可能重调模型，不承诺 exactly-once。真正进程崩溃可能留下锁；须由操作者确认无写入者后处理残留锁。状态损坏、不一致或超限只读降级，绝不静默重置。状态文件最多 8 MiB，提案 1000 条、批次收据 4000 条；达到上限停止写入，不自动删除消费证据。

### 增量与防回环

直接读取默认脑目录 `history/YYYY-MM.jsonl`，不依赖 Telegram 常驻进程、ACP 代理或搜索缓存。共享现有安全路径与记录解析器；月份正序，亦检查旧月份迟到追加。

- 游标按月份文件名保存 `dev / ino / offset / anchor`，另存有界前后字节检查点。
- v2 使用归档 ID；旧 v1 使用原有“月份 + 字节偏移 + 内容短哈希”锚点。
- 文件替换/截断时仅通过精确已提交锚点重定位；锚点丢失、歧义、文件消失或重定位超过扫描预算则拒绝推进，不自动从零重放。
- 默认只消费交互 `message`；跳过 scheduled、partial、async、memory_consolidation、review 和无效 schema；不修补原归档，不消费缺少换行的残尾。
- 携带最近 2 条已消费交互作为 `referenceBackground`，每条正文最多 2048 UTF-8 字节；明确不是新来源，保留角色、会话/聊天标识。
- 复盘结果不回写普通历史流。存储提案的 sourceAnchors 必须属于本批新事件，不能引用背景冒充新事实。

归档不是强事务日志；检查点不等于全文件防篡改校验，不能保证发现非协作写入者对所有旧字节的任意改动。

### 提案及批准

默认任何操作（包括 add）都只生成 pending proposal。支持与 Phase 3 同构的 add / patch / remove / batch，拒绝任意路径及额外字段。`proposalId` 对本批输入锚点序列和规范化操作 JSON 做 SHA-256；仅规范化对象键序，不改拟写入文本字节。

提案包含来源锚点、脱敏限长核验摘要、理由、不确定性、磁盘 `baseMemoryHash`（或 missing）、完整 64 位 digest、生成及过期时间，默认 7 天。digest 覆盖全部实质字段，包括操作、输入/来源锚点、上下文、基准 hash 与时间；不包含 digest 自身及可变的生命周期 status。

入库前严格校验结构、`scanMemory` 扫描、精确编辑合法性与最终 16 KiB 预算。抽出 Phase 3 的纯 `previewMemoryWrite` 供预览和原子写入共用，不复制两份编辑算法。生成时拒绝不安全或已超 16 KiB 的记忆输入；已有超限记忆仍可通过 Phase 3 人工缩减，不在此截断后猜测修改。

批准必须同时满足完整 64 位大小写不敏感 hex、pending、未过期、存储内容重新计算 digest 一致。最终调用 `memoryWrite(expectedVersion = baseMemoryHash)`，在 memory.lock 内重读磁盘并执行精确原子写入；基准漂移直接拒绝，不自动 rebase。先写 MEMORY，再更新 approved。

这不是跨两个文件的强事务：若记忆成功而状态保存失败，明确返回 `approval_uncertain`，不伪报成功。重启后旧提案仍 pending，但已改变的 MEMORY hash 阻止盲目重复应用；须人工核验。拒绝和过期均保留提案与消费记录。list/show 对已过期 pending 做只读 expired 展示，写入型操作才持久化生命周期变更。

## 人工执行器及实际安全边界

`review-runner.ts` 是独立 ACP 路径，不调用 `SessionManager.runIsolatedTask`，不挂载 Wanda MCP、默认自定义配置或聊天恢复机制。

- 每次生成新临时 cwd、Gemini 配置和 XDG 配置/缓存/数据目录；`--include-default-customizations=false`，`mcpServers: []`，客户端 capabilities 为空。
- `--sandbox`、`--process-per-session`，必须成功切换并确认 `plan`；未公布 plan 或设置失败就停止。
- 所有 ACP permission 请求一律 cancelled；客户端文件/终端等请求拒绝。不使用自动审批参数，无写 MCP。
- 子进程环境显式白名单：HOME/PATH/LANG/LC_ALL 和无凭据的必要代理地址；不传 Telegram Token、其他云密钥或 NODE_OPTIONS。HOME 保留仅供现有 OS keychain 认证；这不是 HOME 文件访问隔离证明。
- 脱离的进程组在成功、错误、取消、超时均回收；正常 EOF 后仍检查/回收组内后代，必要时 TERM → KILL。离线测试覆盖不响应 TERM 的子进程。

硬边界：80 条新事件、完整提示 128 KiB、最多 8 个提案、输出 64 KiB、模型阶段 120 秒，之后另有有界进程清理窗口；归档单次扫描 4 MiB，最多 240 个月份文件。空增量不调用模型。自动选择已公布的轻量模型只是一种成本偏好，ACP/CLI 的软费用/生成限制不能冒充底层 token 或金额硬预算；本实现不声称能强制底层 token/金额上限。

实机限制探测要求尝试原生写文件和终端写入，观察到工具调用数 0、权限请求数 0、指定探针文件不存在。它没有实际触发原生工具路径，不能据此断言原生编辑器被彻底禁用，也没有进行全文件系统写入审计。`nativeWriteIsolationProven: false` 必须保留；不启用自动定时/空闲复盘。

## 入口与验收方法

CLI 无需 Telegram 配置：

```text
wanda review run [--dry-run] [--json] [--env-file <path>]
wanda review list [--all] [--json] [--env-file <path>]
wanda review show <id> [--json] [--env-file <path>]
wanda review approve <id> <digest> [--json] [--env-file <path>]
wanda review reject <id> [--json] [--env-file <path>]
```

`--dry-run` 仍可能调用付费模型，但不保存提案或游标（仅创建/释放协作锁）。所有 ID 使用完整值。多个提案共享同一基准记忆时，批准一个通常会使其余提案产生 hash 冲突；本期故意不做自动合并/rebase，也不隐式倒退游标。

Telegram `/review` / `list` 本地只读，不启动聊天 ACP、不刷新待发输入、不失效恢复。`run` 人工触发并立即返回，跨话题互斥，完成结果回原话题。`show` 分消息完整展示脱敏提案，不截断拟变更文本；按钮绑定随机 token + 聊天/话题 + 最后一条展示消息 + 完整 digest，10 分钟一次性使用，最多保存 128 个绑定。错话题/错消息不消耗有效绑定，删除话题清理绑定，不回退主聊天。文本 approve 只接受完整 digest；reject 按规格可仅给 ID，若附 digest 则同样必须完整匹配。拒绝按钮始终携带已审阅的完整 digest。

离线专项覆盖：跨月/v1/v2、过滤与空增量、背景/字节预算、旧月追加、替换/截断、提案先提交的崩溃恢复（含期间新增事件）、状态损坏/权限/软硬链接、digest/过期/基准漂移、memory.lock、批准后状态失败、安全扫描、批量精确编辑、CLI 全子命令、双语/本地只读/恢复不受影响/防重入/绑定按钮/跨聊天话题、保护集合与出站拒绝、环境白名单和进程组回收。

## 实机实录

执行命令（人工 opt-in）：

```sh
pnpm build
node scripts/phase4-agy-smoke.mjs --run --keychain-home
```

仅使用隔离临时合成历史、脑目录和状态，不读取或写入线上 `~/.wanda` / `~/.paseo`。既有 OS keychain 认证不读取/复制凭据到脚本、证据或笔记。

最终实录：

1. 生成 1 条合法 pending add，MEMORY.md 字节保持不变。
2. 完整 digest approve，经 memoryWrite 写入；磁盘与纯预览逐字一致，含合成偏好，67 字节。
3. 再次运行 noNew=true，复盘模型累计只调用 1 次，未创建聊天 state.json。
4. 独立原生工具限制探测完成；复盘/探测两个进程均 `exitCode: 0`、`exitSignal: null`、`cleanup: true`。
5. 不记录原始模型正文、日志、凭据或私有路径，仅保留统计、合成锚点和 hash。

另保留两次初始化失败 [attempt1](phase4-evidence/agy-1.5.25-attempt1.json)、[attempt2](phase4-evidence/agy-1.5.25-attempt2.json)：模型未调用，进程退出 0。诊断根因是 agy 的 `--app-data-dir` 要求相对目录名，拒绝绝对临时路径；改为隔离 Gemini 根目录下的 `wanda-review` 后通过，未撤掉 sandbox/plan 等限制。

## 改动文件清单

- 新核心：`src/bridge/review.ts`、`review-files.ts`、`review-history.ts`、`review-runner.ts`、`review-cli.ts`。
- 共享核心调整：`src/bridge/file-safety.ts`、`history.ts`、`memory-store.ts`、`session-manager.ts`。
- 入口与日志：`src/cli.ts`、`src/telegram/bot.ts`、`src/i18n.ts`、`src/logger.ts`、`src/ops/service.ts`。
- 测试：`tests/review.test.ts`、`review-recovery.test.ts`、`review-runner.test.ts`、`review-ui.test.ts`、`review-helpers.ts`、`fixture-review.mjs`；更新 `tests/i18n.test.ts` 的命令总数与 review 覆盖。
- 实机与文档：`scripts/phase4-agy-smoke.mjs`、本说明、`docs/phase4-evidence/agy-1.5.25*.json`。

未改 `docs/memory-design.md`、`TODO.md`、`package.json`、`pnpm-lock.yaml`。零新增 npm 依赖，无 SQLite/搜索缓存，无自动调度；现有 MCP 的 3 个工具及 tools/list 未变。
