import { t, type Locale } from "./messages.js";

export const commandRegistry = {
  queue: { en: "[message/list/del/clear/resume] Queue tasks (pause on failure)", zh: "[消息/list/del/clear/resume] 显式排队（失败后暂停）", "zh-TW": "[訊息/list/del/clear/resume] 加入佇列（失敗後暫停）", local: true, reserved: true },
  btw: { en: "<question> Standalone read-only quick ask", zh: "<问题> 独立只读旁路快问", "zh-TW": "<問題> 獨立快問（唯讀）", local: false, reserved: true },
  bg: { en: "[task/list/cancel] Independent background tasks", zh: "[任务/list/cancel] 独立后台任务", "zh-TW": "[任務/list/cancel] 獨立背景任務", local: true, reserved: true },
  provider: { en: "[api|sub] View or switch the global frontend provider", zh: "[api|sub] 查看或切换全局前台模式", "zh-TW": "[api|sub] 檢視或切換全域前景模式", local: false, reserved: true },
  review: { en: "[list/run/show] Review memory proposals and decide on the card", zh: "[list/run/show] 复盘记忆，在卡片上批准或拒绝提案", "zh-TW": "[list/run/show] 回顧記憶，在卡片上核准或拒絕提案", local: true, reserved: true },
  cron: { en: "[show/on/off/run/cancel/model] [id] Manage scheduled tasks", zh: "[show/on/off/run/cancel/model] [id] 管理定时任务", "zh-TW": "[show/on/off/run/cancel/model] [id] 管理排程任務", local: true, reserved: true },
  new: { en: "[force] [path] Start a new session", zh: "[force] [path] 开启新会话", "zh-TW": "[force] [path] 開啟新對話", local: false, reserved: true },
  model: { en: "[keyword] Switch model", zh: "[关键词] 切换模型", "zh-TW": "[關鍵字] 切換模型", local: false, reserved: true },
  effort: { en: "[level] Set thinking effort", zh: "[档位] 调整思考强度", "zh-TW": "[等級] 調整思考強度", local: false, reserved: true },
  mode: { en: "[mode] Set execution mode", zh: "[模式] 调整执行模式", "zh-TW": "[模式] 調整執行模式", local: false, reserved: true },
  sessions: { en: "[all] Recent sessions and resume buttons", zh: "[all] 最近会话与恢复按钮", "zh-TW": "[all] 最近對話與恢復按鈕", local: false, reserved: true },
  resume: { en: "<number or ID> Resume a session", zh: "<ID> 恢复会话", "zh-TW": "<ID> 恢復對話", local: false, reserved: true },
  cancel: { en: "Cancel the current task", zh: "取消当前任务", "zh-TW": "取消目前任務", local: false, reserved: true },
  cwd: { en: "[path] View or change the default working directory", zh: "[path] 查看或修改默认工作目录", "zh-TW": "[path] 檢視或修改預設工作目錄", local: false, reserved: true },
  status: { en: "View connection, session and context usage", zh: "查看连接、会话与上下文占用", "zh-TW": "檢視連線、對話與上下文佔用", local: false, reserved: true },
  compact: { en: "[--skip-flush] [instructions] Save memory, then compact", zh: "[--skip-flush] [说明] 先整理记忆再压缩", "zh-TW": "[--skip-flush] [說明] 先整理記憶再壓縮", local: false, reserved: true },
  send: { en: "<path> [| caption] Fetch a file or media", zh: "<path> [| caption] 拉取文件或媒体", "zh-TW": "<path> [| caption] 取得檔案或媒體", local: false, reserved: true },
  commands: { en: "List native commands for this session", zh: "查看当前会话原生命令", "zh-TW": "檢視目前對話原生指令", local: false, reserved: true },
  topic: { en: "[new/rename] <name> Create/rename; delete [force] Delete topic", zh: "[new/rename] <名称> 创建/重命名；delete [force] 删除话题", "zh-TW": "[new/rename] <名稱> 建立/重新命名；delete [force] 刪除話題", local: false, reserved: true },
  skills: { en: "[audit/name/draft/use/proposals/show/approve/reject/history/rollback] Skill audit, approval & rollback", zh: "[audit/name/draft/use/proposals/show/approve/reject/history/rollback] 技能检查、审批与回滚", "zh-TW": "[audit/name/draft/use/proposals/show/approve/reject/history/rollback] 技能檢查、審核與還原", local: true, reserved: true },
  memory: { en: "View long-term memory (read-only)", zh: "只读查看长期记忆", "zh-TW": "唯讀檢視長期記憶", local: true, reserved: true },
  history: { en: "<keywords or regex> Search archived history", zh: "<关键词或正则> 搜索历史归档", "zh-TW": "<關鍵字或正規表示式> 搜尋歷史封存檔", local: true, reserved: true },
  note: { en: "[-a] [title |] <text> Quick capture to knowledge inbox", zh: "[-a] [标题 |] <内容> 快速记入知识库收件箱", "zh-TW": "[-a] [標題 |] <內容> 快速記入知識庫收件匣", local: false, reserved: true },
  usage: { en: "Query account quotas or current session usage", zh: "查询账号额度或当前会话用量", "zh-TW": "查詢帳號額度或目前對話用量", local: false, reserved: true },
  help: { en: "Command help", zh: "命令帮助", "zh-TW": "指令說明", local: false, reserved: true },
  footer: { en: "[on|off|status] Toggle or check the reply footer (time, model, effort and context usage)", zh: "[on|off|status] 切换或查看回复底栏（耗时、模型、思考强度与上下文占用）", "zh-TW": "[on|off|status] 切換或檢視回覆底欄（耗時、模型、思考強度與上下文佔用）", local: true, reserved: true },
} as const;
export const reservedCommands = new Set(Object.entries(commandRegistry).filter(([, spec]) => spec.reserved).map(([name]) => name));
export function commands(locale: Locale): Array<{ command: string; description: string }> {
  return Object.entries(commandRegistry).map(([command, spec]) => ({ command, description: spec[locale] }));
}
export function help(locale: Locale): string {
  return commands(locale).map(c => "/" + c.command + " " + c.description).join("\n") + "\n\n" + t(locale, "helpHint");
}
