# Wanda Multi-profile Step 2 设计方案（知识库技能子集与运维韧性）

[返回 README](../README.zh-CN.md) · [演进路线](../TODO.zh-CN.md) · [Step 1 设计契约](./multi-profile-design.md) · [知识库绑定设计](./knowledge-workspace-design.md)

## 目标与范围

在 Step 1（一 profile 一进程 + CLI 编排）之上，补齐 4 项轻量高价值能力：

1. 知识库技能子集过滤（`KNOWLEDGE_SKILLS`）：多个 profile 共享同一 `KNOWLEDGE_ROOT` 时，各自按需挂载知识库技能子集（或 `NONE`），保持 Telegram `/` 菜单与首轮技能索引清爽。
2. `wanda doctor --quiet-if-clean`（单 profile 与 `--all` 均支持），可直接作为既有 Cron `preflight` 零成本巡检。
3. 重启循环熔断器（5 分钟内连续 3 次异常重启暂停自动恢复，防无限重启空转）。
4. `(pid, start_time)` 进程指纹校验（避免 PID 复用误杀无关进程，增强锁文件可诊断性）。

设计取舍与边界（明确不做）：

- 不新增 `DOMAIN_PATHS` 硬子域配置：个人知识库检索已足够快，硬限子域容易割裂跨领域素材并增加目录改名维护成本；特定角色的默认关注目录交由 `BOT.md` 软约定与 `knowledge_search` 按需传 `scope` 解决。
- 不在本阶段做跨多个独立知识库根目录、跨 Bot 通信（Relay / Mailbox）、跨 profile 共享技能库（`~/.wanda/shared/skills/`）或 Pi Agent 后端适配。

## 一、知识库技能子集（`KNOWLEDGE_SKILLS`）

### 环境变量与校验规则

- `KNOWLEDGE_SKILLS`（可选，默认空字符串）：
  - 留空：100% 保持既有行为，挂载 `<KNOWLEDGE_ROOT>/.agents/skills/` 下全部合法技能，首轮提示词零字节变化。
  - `NONE`（单独一个全大写词，与小写 `SKILL_NAME_PATTERN` 无歧义）：该 profile 仍可使用 `KNOWLEDGE_ROOT` 与 `knowledge_search`，但不挂载任何知识库技能（Bot 私有 `.agents/skills/` 不受影响）。
  - 逗号分隔的技能名白名单（如 `create-article,create-x,query`）：仅挂载列出的知识库技能。
- 校验规则（fail-closed）：
  1. 未配置 `KNOWLEDGE_ROOT` 但配置了非空 `KNOWLEDGE_SKILLS` 时，配置加载直接失败（防止用户误以为过滤已生效）。
  2. 非 `NONE` 时每项必须匹配 `SKILL_NAME_PATTERN`（且禁止 `NONE` 与其他技能名混写），最多 50 项，自动去重保序。
  3. 列出的技能名若当前在知识库磁盘上不存在，不阻断启动（知识库可能跨设备同步增删），但在 `wanda doctor` 中输出 `[WARN]` 提示缺失的指定技能名，方便排查拼写错误。
- 纳入 `BrainConfig` 与 `Config`（[src/config.ts](file:///Users/robbin/Code/Wanda/src/config.ts)），供 Telegram、Paseo `acp-proxy`、`/skills`、`/skills audit`、`doctor` 统一消费。不修改 `wanda-brain` MCP `tools/list` schema（零字节增长）。

### 生效范围

仅过滤 `source === "knowledge"` 的技能，绝不影响 Bot 私有 `.agents/skills/`：

1. [src/bridge/skills.ts](file:///Users/robbin/Code/Wanda/src/bridge/skills.ts)：`discoverSkills`、`listBotSkills`、`readBotSkill`、`buildCrossCwdSkillIndex` 统一按 `knowledgeSkills` 过滤知识库技能（同步生效于 Telegram `/skills`、`/skills <name>`、`/skills use`、`/` 补全菜单、直达斜杠命令与跨目录技能索引）。
2. [src/bridge/skill-audit.ts](file:///Users/robbin/Code/Wanda/src/bridge/skill-audit.ts)：`/skills audit` 与 `wanda skills audit` 只审计当前 profile 可见的知识库技能，避免无关领域技能产生闲置噪音。
3. [src/telegram/bot.ts](file:///Users/robbin/Code/Wanda/src/telegram/bot.ts)：`/status` 在配置了 `KNOWLEDGE_SKILLS` 时补充紧凑摘要展示（如已过滤数量或 `NONE`）。
4. [src/ops/service.ts](file:///Users/robbin/Code/Wanda/src/ops/service.ts)：`wanda doctor`（含 `doctor --all`）检查 `KNOWLEDGE_SKILLS` 中是否有磁盘未找到的知识库技能并给出 `[WARN]`；多个 profile 共享同一 `KNOWLEDGE_ROOT` 继续合法放行。

## 二、运维韧性补齐

### 1. `wanda doctor --quiet-if-clean`

- 支持范围：`wanda doctor --quiet-if-clean`、`wanda -p <name> doctor --quiet-if-clean`、`wanda doctor --all --quiet-if-clean`（含 `gateway` / `service` 别名）。
- 非 `doctor` 命令（如 `status`、`install`、`restart` 等）传入 `--quiet-if-clean` 直接报错拒绝。
- 判定口径：
  - Clean 条件：退出码为 `0`，且整个检查输出中既无 `[FAIL]` 也无 `[WARN]`（`--all` 模式下同时包含跨 profile 冲突检查与异常目录项警告，任一异常即非 clean）。
  - Clean 时：stdout 仅输出单行 `[[NO_NOTIFY]]`，退出码为 `0`（与 `wanda skills audit --quiet-if-clean` 完全一致，可直接用作 Cron `preflight` 巡检）。
  - 非 Clean 时：输出完整脱敏体检报告，退出码保持原语义（有 `[FAIL]` 为 `1`，仅 `[WARN]` 为 `0`）。

### 2. 重启循环熔断器（5 分钟内连续 3 次异常重启暂停自动恢复）

跨 macOS `launchd` 与 Linux `systemd --user` 的统一方案（零额外常驻进程、零新增依赖）：

1. 受保护状态文件：
   - 存放于各 profile 独立状态目录 `dirname(STATE_FILE)/restart-guard.json`（权限 `0600`、原子写入、`O_NOFOLLOW`、加入 `protectedStatePaths` 禁止回传与工作区重叠）。
   - 结构：`{ version: 1, failures: string[], trippedAt?: string, lastStart?: { pid: number, startTime?: string, startedAt: string } }`（仅记录时间戳与自身 PID/指纹，绝不写任何凭据或原始错误文本）。
   - 文件损坏或不可读时降级放行并记 `restart_guard_state_invalid` 日志，绝不覆写损坏文件。
2. 服务单元对齐（[src/ops/service.ts](file:///Users/robbin/Code/Wanda/src/ops/service.ts)）：
   - Linux `systemd` 保持 `Restart=on-failure`（退出码 `0` 停止自动重启），并增加 `StartLimitIntervalSec=300`、`StartLimitBurst=3` 作为 OS 层双保险。
   - macOS `launchd` 将 `KeepAlive` 从 `<true/>` 改为 `<dict><key>SuccessfulExit</key><false/></dict>`：仅在非零异常退出时由 `launchd` 自动拉起，退出码 `0` 时停止自动重启，与 `systemd` 语义对齐。
3. 运行时熔断逻辑（[src/index.ts](file:///Users/robbin/Code/Wanda/src/index.ts) + 新增 `src/ops/restart-guard.ts`）：
   - 滑动窗口 `300_000 ms`（5 分钟），阈值 `3` 次。
   - 启动入口检查：若 `restart-guard.json` 已标记 `trippedAt`，立即记录脱敏事件 `restart_circuit_open`，不初始化 ACP 与 Telegram，以退出码 `0` 退出。
   - 异常退出记账：发生未捕获启动/运行致命失败（非 `SIGINT`/`SIGTERM` 正常停机）时，清理 5 分钟窗口外旧记录并追加当前时间戳：
     - 窗口内累计 `< 3` 次：落盘记录，以退出码 `1` 退出，由 `launchd` / `systemd` 自动拉起恢复；
     - 窗口内累计 `>= 3` 次：写入 `trippedAt`，记 `restart_circuit_open` 日志，以退出码 `0` 退出，暂停自动恢复。
   - 稳定运行自动重置：服务在 `started` 后持续稳定运行满 5 分钟（`300_000 ms`），自动清空历史异常计数，避免跨日零星故障累加误触发。
   - 人工排查与恢复：
     - `wanda doctor`（及 `doctor --all`、`status`）检查 `restart-guard.json`，若已熔断输出 `[FAIL] Restart circuit breaker tripped (3 abnormal restarts within 5 minutes); inspect logs then run start/restart to resume`（也会让 `--quiet-if-clean` 报出故障而非静默）。
     - 人工执行 `wanda start`、`wanda restart`、`wanda install`（及前台 `wanda run`）时自动重置 `restart-guard.json` 中的熔断标记与失败计数，恢复运行。
   - 闭环日志白名单新增：`restart_circuit_open`、`restart_guard_state_invalid`、`pid_reuse_avoided`（同步更新 `safeLogs` 白名单）。

### 3. `(pid, start_time)` 进程指纹校验

新增轻量模块 `src/ops/process-fingerprint.ts`（纯 Node 标准库，零新增依赖）：

1. 指纹采集 `captureProcessFingerprint(pid, deps?)`：
   - 返回 `{ pid, startTime }`（`startTime` 为归一化字符串）。
   - Linux：优先只读 `/proc/<pid>/stat` 提取第 22 字段 `starttime`（内核 jiffies，无子进程开销；解析时正确处理 `comm` 字段中包含空格或右括号的情况，定位最后一个 `)` 后按空格切分）。
   - macOS（及非 `/proc` POSIX 回退）：通过绝对路径 `/bin/ps`（最小白名单环境、无 shell、短超时 2s）读取 `ps -o lstart= -p <pid>` 并归一化空白。
   - 采集失败或进程已退出返回 `undefined`（优雅降级不阻断启动）。
2. 指纹比对 `isSameProcess(expected, current)`：严格比对 `pid` 与非空 `startTime` 完全一致。
3. 落地保护点：
   - `stopProcessGroup`（[src/acp/process-group.ts](file:///Users/robbin/Code/Wanda/src/acp/process-group.ts)）：扩展 `GroupStopOptions` 支持 `expectedStartTime?: string` 与可注入的 `probeStartTime?: (pid: number) => string | undefined`。
     - 发送 `SIGTERM` 与 `SIGKILL` 前，若传入 `expectedStartTime`，先探测当前 `pid` 的 `startTime`：
       - 若 `pid` 仍存在但当前 `startTime` 与 `expectedStartTime` 不一致，判定 PID 已被 OS 复用于其他无关进程，立即停止发信号、记录 `pid_reuse_avoided` 并安全返回，绝不误杀。
       - 若 `pid` 自身已退出（`probeStartTime` 返回 `undefined` 且 `kill(pid, 0)` 为 `ESRCH`），而进程组 `-pid` 仍有残留孤儿 worker，仍按既有逻辑安全清理组内残留子进程。
   - 所有子进程管理点（[src/acp/transport.ts](file:///Users/robbin/Code/Wanda/src/acp/transport.ts)、[src/acp/proxy.ts](file:///Users/robbin/Code/Wanda/src/acp/proxy.ts)、[src/acp/usage.ts](file:///Users/robbin/Code/Wanda/src/acp/usage.ts)、[src/bridge/review-runner.ts](file:///Users/robbin/Code/Wanda/src/bridge/review-runner.ts)、[src/bridge/cron-preflight.ts](file:///Users/robbin/Code/Wanda/src/bridge/cron-preflight.ts)）：在 `spawn` 取得 `child.pid` 后立即捕获 `startTime` 并在停止时传入 `stopProcessGroup`。
   - 协作锁文件（`memory.lock`、`review.lock`、`skills.lock`、`skill-usage.lock`）：在写入 `{ pid, createdAt }` 时一并记录进程启动时缓存的 `startTime`（如可用），增强陈旧锁人工排障确定性；继续坚守不自动删除他人锁的保守安全原则。

## 代码模块规划

1. 知识库技能子集：
   - [src/config.ts](file:///Users/robbin/Code/Wanda/src/config.ts)：解析与校验 `KNOWLEDGE_SKILLS`。
   - [src/bridge/skills.ts](file:///Users/robbin/Code/Wanda/src/bridge/skills.ts) & [src/bridge/skill-audit.ts](file:///Users/robbin/Code/Wanda/src/bridge/skill-audit.ts)：按 `knowledgeSkills` 过滤知识库技能。
   - [src/bridge/session-manager.ts](file:///Users/robbin/Code/Wanda/src/bridge/session-manager.ts)、[src/telegram/bot.ts](file:///Users/robbin/Code/Wanda/src/telegram/bot.ts)、[src/acp/proxy.ts](file:///Users/robbin/Code/Wanda/src/acp/proxy.ts)、[src/bridge/instructions.ts](file:///Users/robbin/Code/Wanda/src/bridge/instructions.ts)：透传 `knowledgeSkills` 并在 `/status` 紧凑展示。
2. 运维韧性：
   - 新增 `src/ops/process-fingerprint.ts`（Linux `/proc` + macOS `/bin/ps` 采集与比对）。
   - 新增 `src/ops/restart-guard.ts`（受保护 `restart-guard.json` 滑动窗口熔断器与重置）。
   - [src/bridge/file-safety.ts](file:///Users/robbin/Code/Wanda/src/bridge/file-safety.ts)：将 `restart-guard.json` 加入 `protectedStatePaths`。
   - [src/acp/process-group.ts](file:///Users/robbin/Code/Wanda/src/acp/process-group.ts) 及各子进程调用点：接入 `(pid, startTime)` 防复用校验。
   - [src/index.ts](file:///Users/robbin/Code/Wanda/src/index.ts)：接入启动熔断检查、异常退出记账与 5 分钟稳定运行重置。
   - [src/ops/service.ts](file:///Users/robbin/Code/Wanda/src/ops/service.ts) & [src/cli.ts](file:///Users/robbin/Code/Wanda/src/cli.ts)：支持 `doctor --quiet-if-clean`（含 `--all`）、`KNOWLEDGE_SKILLS` 缺失技能 `[WARN]`、`restart-guard` 熔断告警与 `start`/`restart`/`install` 自动重置、`launchd` `SuccessfulExit=false` 与 `systemd` `StartLimit*`、以及日志白名单更新。
3. 文档与清单同步：
   - 更新 `README.md`、`README.zh-CN.md`、`docs/reference.md`、`docs/reference.zh-CN.md`、`.env.example`、`docs/knowledge-workspace-design.md`（同步说明 `DOMAIN_PATHS` 留作 `BOT.md` 软约定而非配置项）和 `TODO.md`。

## 验收与测试要求

全部离线回归测试（零真实网络、零真实服务管理器调用）：

1. `KNOWLEDGE_SKILLS` 校验与过滤：留空时行为与首轮字节 100% 不变；无 `KNOWLEDGE_ROOT` 时配置 `KNOWLEDGE_SKILLS` 报错拒绝；`NONE` 隐藏全部知识库技能且保留 Bot 私有技能；白名单过滤覆盖 `/skills`、`/skills <name>`、`/` 补全菜单、跨目录技能索引与 `/skills audit`；缺失技能名在 `doctor` 输出 `[WARN]` 且不阻断启动；MCP `tools/list` 体积预算不变。
2. `doctor --quiet-if-clean`：单 profile 与 `--all` 全 `[OK]` 时仅输出 `[[NO_NOTIFY]]`（退出码 0）；任一 `[WARN]` 或 `[FAIL]`（含跨 profile 冲突、缺失技能名或熔断告警）输出完整脱敏报告；非 `doctor` 命令拒绝 `--quiet-if-clean`。
3. 重启循环熔断器：5 分钟内第 1、2 次异常退出返回码 1 并落盘记录；第 3 次写入 `trippedAt`、记 `restart_circuit_open` 并返回码 0 暂停自动恢复；超出 5 分钟的旧失败滑出窗口；稳定运行满 5 分钟自动清零；`doctor`/`status` 报告熔断 `[FAIL]`；`start`/`restart`/`install` 自动清除熔断状态；损坏文件不覆写且记 `restart_guard_state_invalid`；校验 `launchd` `SuccessfulExit=false` 与 `systemd` `StartLimitIntervalSec=300`/`StartLimitBurst=3`。
4. `(pid, start_time)` 进程指纹：覆盖 Linux `/proc/<pid>/stat`（含带空格与括号的 `comm`）与 macOS `/bin/ps` 解析；正常停止与 PID 复用场景（`startTime` 不一致时绝不发送 `SIGTERM`/`SIGKILL` 并记 `pid_reuse_avoided`）；孤儿进程组 leader 退出后仍安全清理；协作锁文件记录 `startTime`。
5. 构建与全量回归：`pnpm typecheck && pnpm build && pnpm test && git diff --check` 全绿。
