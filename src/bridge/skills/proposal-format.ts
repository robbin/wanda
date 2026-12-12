import type { Locale } from "../../i18n.js";
import { hasUnsafeDisplayControl } from "../review/review.js";
import { escapeUnsafeDisplayText } from "../review/format.js";
import { scanSkillScriptWarnings, type SkillScriptWarning } from "./supporting-files.js";
import type { SkillLedgerKind } from "./ledger.js";
import type { SkillLedgerEntryView, SkillProposal, SkillProposalAction } from "./proposals.js";

function proposalHasUnsafe(p: SkillProposal): boolean {
  return (p.files ?? []).some(f => [f.path, f.content, f.diffSummary, f.previousPreview].some(s => s !== undefined && hasUnsafeDisplayControl(s))) || hasUnsafeDisplayControl(p.rationale) ||
    (p.content !== undefined && hasUnsafeDisplayControl(p.content)) ||
    (p.diffSummary !== undefined && hasUnsafeDisplayControl(p.diffSummary)) ||
    (p.previousPreview !== undefined && hasUnsafeDisplayControl(p.previousPreview.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n")));
}

const statusLabels: Record<Locale, Record<SkillProposal["status"], string>> = {
  zh: { pending: "待审批", approved: "已批准写入", rejected: "已拒绝", expired: "已过期" },
  en: { pending: "Pending", approved: "Approved & saved", rejected: "Rejected", expired: "Expired" },
};

const actionLabels: Record<Locale, Record<SkillProposalAction, string>> = {
  zh: { create: "新建技能", update: "修订技能", delete: "删除技能" },
  en: { create: "Create skill", update: "Update skill", delete: "Delete skill" },
};

const shortActionLabels: Record<Locale, Record<SkillProposalAction, string>> = {
  zh: { create: "新建", update: "修订", delete: "删除" },
  en: { create: "Create", update: "Update", delete: "Delete" },
};

const MAX_LCS_CELLS = 160_000;
const CONTEXT_LINES = 2;

/** Bounded-work unified diff. Only unchanged edge context is omitted, never edits. */
export function buildSkillDiff(before: string, after: string, filePath = "SKILL.md"): string {
  if (before === after) return "";
  const lines = (text: string) => text ? text.replace(/\r\n?/g, "\n").match(/[^\n]*\n|[^\n]+$/g)! : [];
  const a = lines(before), b = lines(after);
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < a.length - prefix && suffix < b.length - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++;
  const midA = a.slice(prefix, a.length - suffix), midB = b.slice(prefix, b.length - suffix);
  type Op = { kind: " " | "-" | "+"; line: string };
  const ops: Op[] = [];
  const start = Math.max(0, prefix - CONTEXT_LINES);
  for (let i = start; i < prefix; i++) ops.push({ kind: " ", line: a[i]! });
  if ((midA.length + 1) * (midB.length + 1) <= MAX_LCS_CELLS) {
    const m = midA.length, n = midB.length;
    const dp: Int32Array[] = Array.from({ length: m + 1 }, () => new Int32Array(n + 1));
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        dp[i]![j] = midA[i] === midB[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
      }
    }
    const rawOps: Op[] = [];
    let i = 0, j = 0;
    while (i < m && j < n) {
      if (midA[i] === midB[j]) { rawOps.push({ kind: " ", line: midA[i++]! }); j++; }
      else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) rawOps.push({ kind: "-", line: midA[i++]! });
      else rawOps.push({ kind: "+", line: midB[j++]! });
    }
    while (i < m) rawOps.push({ kind: "-", line: midA[i++]! });
    while (j < n) rawOps.push({ kind: "+", line: midB[j++]! });
    for (const op of rawOps) ops.push(op);
  } else {
    for (const line of midA) ops.push({ kind: "-", line });
    for (const line of midB) ops.push({ kind: "+", line });
  }
  const suffixStart = a.length - suffix;
  for (let i = suffixStart; i < Math.min(a.length, suffixStart + CONTEXT_LINES); i++) ops.push({ kind: " ", line: a[i]! });

  const oldCount = ops.filter(op => op.kind !== "+").length;
  const newCount = ops.filter(op => op.kind !== "-").length;
  const range = (count: number) => `${count ? start + 1 : start},${count}`;
  const out = [`--- a/${filePath}`, `+++ b/${filePath}`, `@@ -${range(oldCount)} +${range(newCount)} @@`];
  for (const op of ops) {
    out.push(op.kind + op.line.replace(/\n$/, ""));
    if (!op.line.endsWith("\n")) out.push("\\ No newline at end of file");
  }
  return out.join("\n");
}

const scriptWarnings: Record<Locale, Record<SkillScriptWarning, string>> = {
  en: { pipe_to_shell: "Pipe to shell", destructive_rm: "Destructive removal", privilege_escalation: "Privilege escalation", dynamic_eval: "Dynamic evaluation", network_access: "Network access", sensitive_path: "Sensitive credential path", core_config_write: "Core configuration write" },
  zh: { pipe_to_shell: "管道执行 Shell", destructive_rm: "破坏性删除", privilege_escalation: "权限提升", dynamic_eval: "动态求值", network_access: "网络访问", sensitive_path: "敏感凭据路径", core_config_write: "写入核心配置" },
};
function modeLabel(executable: boolean | undefined, locale: Locale): string {
  return executable ? (locale === "zh" ? " [可执行 0700]" : " [executable 0700]") : " [0600]";
}
function warningText(warnings: SkillScriptWarning[], locale: Locale): string {
  return warnings.length ? "\n" + (locale === "zh" ? "脚本风险提示（非阻断，请重点核查）：" : "Script warnings (non-blocking; review carefully): ") +
    warnings.map(w => scriptWarnings[locale][w]).join("; ") : "";
}
function regressionText(proposal: SkillProposal, locale: Locale): string {
  const labels = locale === "zh"
    ? { content_shrink: "正文字符数缩水超过 25%", non_ascii_shrink: "非 ASCII 字符数缩水超过 25%（请核对语种与细节）" }
    : { content_shrink: "Body shrank by over 25%", non_ascii_shrink: "Non-ASCII text shrank by over 25% (check language and detail loss)" };
  return proposal.regressionWarnings?.length ? "\n" + (locale === "zh" ? "防退化提示（非阻断，请重点核查）：" : "Regression warnings (non-blocking; review carefully): ") +
    proposal.regressionWarnings.map(w => labels[w]).join("; ") : "";
}
function fileWarnings(f: NonNullable<SkillProposal["files"]>[number]): SkillScriptWarning[] {
  return f.path.startsWith("scripts/") && f.content !== undefined ? scanSkillScriptWarnings(f.content) : f.warnings ?? [];
}
function supportingSummary(proposal: SkillProposal, locale: Locale): string {
  return (proposal.files ?? []).map(f => "\n- " + shortActionLabels[locale][f.action] + " " + escapeUnsafeDisplayText(f.path) +
    modeLabel(f.action === "delete" ? f.baseExecutable : f.executable, locale) + warningText(fileWarnings(f), locale)).join("");
}

function formatLocalTimestamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return escapeUnsafeDisplayText(iso);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
function formatSkillButtonLabel(index: number, actionLabel: string, name: string, maxChars = 32): string {
  const raw = `${index + 1}. ${actionLabel} ${escapeUnsafeDisplayText(name).replace(/\s+/gu, " ").trim()}`;
  const chars = Array.from(raw);
  return chars.length > maxChars ? chars.slice(0, maxChars - 1).join("") + "…" : raw;
}
export function formatSkillProposalButton(proposal: SkillProposal, index: number, locale: Locale): string {
  return formatSkillButtonLabel(index, shortActionLabels[locale][proposal.action], proposal.name);
}
export function formatSkillLedgerButton(entry: SkillLedgerEntryView, index: number, locale: Locale): string {
  return formatSkillButtonLabel(index, shortLedgerKindLabels[locale][entry.kind], entry.name);
}

export function formatSkillProposalSummary(
  proposal: SkillProposal,
  index: number,
  locale: Locale,
  options: { compact?: boolean } = {},
): string {
  const badge = shortActionLabels[locale][proposal.action];
  if (options.compact) {
    return `${index + 1}. [${badge}] ${proposal.name}\n${compactLedgerText(proposal.rationale, 140)}${supportingSummary(proposal, locale)}${regressionText(proposal, locale)}`;
  }
  const shortId = proposal.proposalId.slice(0, 8);
  return `${index + 1}. [${badge}] ${proposal.name} · #${shortId}\n${escapeUnsafeDisplayText(proposal.rationale)}${supportingSummary(proposal, locale)}${regressionText(proposal, locale)}`;
}

export function formatSkillProposalDetails(
  proposal: SkillProposal,
  locale: Locale,
  options: { commandPrefix?: string; telegramHint?: boolean; actionable?: boolean; compact?: boolean } = {},
): string {
  const commandPrefix = options.commandPrefix ?? "/skills";
  const compact = options.compact === true;
  const unsafe = proposalHasUnsafe(proposal);
  const actionable = (options.actionable ?? proposal.status === "pending") && !unsafe;
  const telegramHint = (options.telegramHint ?? commandPrefix === "/skills") && actionable;
  const status = statusLabels[locale][proposal.status];
  const action = actionLabels[locale][proposal.action];
  const sections: string[] = [];
  const regression = regressionText(proposal, locale);
  if (regression) sections.push(regression.trim());

  if (unsafe) {
    sections.push(locale === "zh"
      ? "安全提示：该技能提案包含不允许的控制字符，已转义显示并禁用审批，请在本机核查。"
      : "Security notice: this skill proposal contains disallowed control characters. Escaped for display; approval is disabled. Inspect locally.");
  }

  if (locale === "zh") {
    sections.push(compact
      ? `技能提案 · ${action}：${proposal.name}（${status}）`
      : `技能变更提案 · ${status}\n技能：${proposal.name}\n类型：${action}（${proposal.action}）`);
    sections.push(`${compact ? "原因" : "理由"}：\n${escapeUnsafeDisplayText(proposal.rationale)}`);
    if (proposal.action === "create" && proposal.content !== undefined) {
      sections.push(`拟写入 SKILL.md（${Buffer.byteLength(proposal.content, "utf8")} 字节）：\n${escapeUnsafeDisplayText(proposal.content)}`);
    } else if (proposal.action === "update") {
      if (proposal.diffSummary) sections.push(`变更对比：\n${escapeUnsafeDisplayText(proposal.diffSummary)}`);
      else if (proposal.content !== undefined) sections.push(`拟写入 SKILL.md：\n${escapeUnsafeDisplayText(proposal.content)}`);
    } else if (proposal.action === "delete") {
      sections.push(`拟删除目标：.agents/skills/${proposal.name}/SKILL.md` +
        (proposal.previousPreview ? `\n完整原内容：\n${escapeUnsafeDisplayText(proposal.previousPreview)}` : ""));
    }
    if (compact) {
      sections.push(`提案编号：${proposal.proposalId.slice(0, 8)} · 有效期至 ${formatLocalTimestamp(proposal.expiresAt)}`);
    } else {
      const auditHeader = telegramHint
        ? "核对信息（一般直接点下方按钮即可，无需复制）："
        : "核对信息：";
      const auditLines = [
        auditHeader,
        `提案 ID：${proposal.proposalId}`,
        `基准文件：${proposal.baseSkillHash}`,
        `完整摘要（SHA-256）：${proposal.digest}`,
        `创建时间：${proposal.createdAt}`,
        `过期时间：${proposal.expiresAt}`,
      ];
      if (actionable) auditLines.push(`手动批准：${commandPrefix} approve ${proposal.proposalId} ${proposal.digest}`);
      sections.push(auditLines.join("\n"));
    }
  } else {
    sections.push(compact
      ? `Skill proposal · ${action}: ${proposal.name} (${status})`
      : `Skill proposal · ${status}\nSkill: ${proposal.name}\nAction: ${action} (${proposal.action})`);
    sections.push(`Rationale:\n${escapeUnsafeDisplayText(proposal.rationale)}`);
    if (proposal.action === "create" && proposal.content !== undefined) {
      sections.push(`Proposed SKILL.md (${Buffer.byteLength(proposal.content, "utf8")} bytes):\n${escapeUnsafeDisplayText(proposal.content)}`);
    } else if (proposal.action === "update") {
      if (proposal.diffSummary) sections.push(`Diff preview:\n${escapeUnsafeDisplayText(proposal.diffSummary)}`);
      else if (proposal.content !== undefined) sections.push(`Proposed SKILL.md:\n${escapeUnsafeDisplayText(proposal.content)}`);
    } else if (proposal.action === "delete") {
      sections.push(`Target to delete: .agents/skills/${proposal.name}/SKILL.md` +
        (proposal.previousPreview ? `\nComplete previous content:\n${escapeUnsafeDisplayText(proposal.previousPreview)}` : ""));
    }
    if (compact) {
      sections.push(`Proposal #${proposal.proposalId.slice(0, 8)} · expires ${formatLocalTimestamp(proposal.expiresAt)}`);
    } else {
      const auditHeader = telegramHint
        ? "Verification details (usually just tap a button below; no need to copy):"
        : "Verification details:";
      const auditLines = [
        auditHeader,
        `Proposal ID: ${proposal.proposalId}`,
        `Base skill: ${proposal.baseSkillHash}`,
        `Complete digest (SHA-256): ${proposal.digest}`,
        `Created: ${proposal.createdAt}`,
        `Expires: ${proposal.expiresAt}`,
      ];
      if (actionable) auditLines.push(`Manual approval: ${commandPrefix} approve ${proposal.proposalId} ${proposal.digest}`);
      sections.push(auditLines.join("\n"));
    }
  }

  for (const f of proposal.files ?? []) {
    const preview = f.diffSummary || (f.action === "delete" ? f.previousPreview : f.content) || "";
    sections.push((locale === "zh" ? "配套文件: " : "Supporting file: ") + escapeUnsafeDisplayText(f.path) + " · " + shortActionLabels[locale][f.action] +
      modeLabel(f.action === "delete" ? f.baseExecutable : f.executable, locale) +
      (f.action === "update" ? "\n" + (locale === "zh" ? "权限:" : "Mode:") + modeLabel(f.baseExecutable, locale) + " →" + modeLabel(f.executable, locale) : "") +
      warningText(fileWarnings(f), locale) + "\n" + escapeUnsafeDisplayText(preview));
  }
  return sections.join("\n\n");
}

const ledgerKindLabels: Record<Locale, Record<SkillLedgerKind, string>> = {
  zh: { create: "新建技能", update: "修订技能", delete: "删除技能", rollback: "回滚技能" },
  en: { create: "Create skill", update: "Update skill", delete: "Delete skill", rollback: "Rollback skill" },
};

const shortLedgerKindLabels: Record<Locale, Record<SkillLedgerKind, string>> = {
  zh: { create: "新建", update: "修订", delete: "删除", rollback: "回滚" },
  en: { create: "Create", update: "Update", delete: "Delete", rollback: "Rollback" },
};

function ledgerEntryHasUnsafe(entry: SkillLedgerEntryView): boolean {
  return (entry.fileWarnings ?? []).some(f => hasUnsafeDisplayControl(f.path)) || (entry.files ?? []).some(f => hasUnsafeDisplayControl(f.path)) ||
    (entry.filePreviews ?? []).some(f => [f.path, f.beforePreview, f.afterPreview, f.diffSummary].some(s => s !== undefined && hasUnsafeDisplayControl(s))) || hasUnsafeDisplayControl(entry.rationale) ||
    (entry.diffSummary !== undefined && hasUnsafeDisplayControl(entry.diffSummary)) ||
    (entry.beforePreview !== undefined && hasUnsafeDisplayControl(entry.beforePreview.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n"))) ||
    (entry.afterPreview !== undefined && hasUnsafeDisplayControl(entry.afterPreview.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n")));
}

function compactLedgerText(text: string, limit = 120): string {
  const chars = Array.from(escapeUnsafeDisplayText(text).replace(/\s+/gu, " ").trim());
  return chars.length > limit ? chars.slice(0, limit - 1).join("") + "…" : chars.join("");
}

function rollbackEffectText(entry: SkillLedgerEntryView, locale: Locale): string {
  if (entry.beforeHash === entry.afterHash) return locale === "zh" ? "SKILL.md 不变；仅恢复配套文件" : "SKILL.md unchanged; restore supporting files only";
  if (entry.beforeHash === "missing") {
    return locale === "zh"
      ? `删除新建技能 .agents/skills/${entry.name}/SKILL.md（目录变空时同步清理）`
      : `Delete newly created .agents/skills/${entry.name}/SKILL.md (remove directory if empty)`;
  }
  if (entry.afterHash === "missing") {
    return locale === "zh"
      ? `重建目录并恢复被删除的 .agents/skills/${entry.name}/SKILL.md`
      : `Recreate directory and restore deleted .agents/skills/${entry.name}/SKILL.md`;
  }
  return locale === "zh"
    ? `恢复 .agents/skills/${entry.name}/SKILL.md 到变更前的旧版本`
    : `Restore .agents/skills/${entry.name}/SKILL.md to the previous version`;
}

export function formatSkillLedgerSummary(
  entry: SkillLedgerEntryView,
  index: number,
  locale: Locale,
  options: { compact?: boolean } = {},
): string {
  const badge = shortLedgerKindLabels[locale][entry.kind];
  const rollbackTag = entry.canRollback === undefined
    ? ""
    : locale === "zh"
      ? ` · ${entry.canRollback ? "可回滚" : "不可回滚"}`
      : ` · ${entry.canRollback ? "rollbackable" : "not rollbackable"}`;
  if (options.compact) {
    const fileLines = (entry.files ?? []).map(f => {
      const action = f.beforeHash === "missing" ? shortActionLabels[locale].create
        : f.afterHash === "missing" ? shortActionLabels[locale].delete : shortActionLabels[locale].update;
      return `\n- ${action} ${escapeUnsafeDisplayText(f.path)}${warningText(entry.fileWarnings?.find(w => w.path === f.path)?.warnings ?? [], locale)}`;
    }).join("");
    return `${index + 1}. [${badge}] ${entry.name} · ${formatLocalTimestamp(entry.recordedAt)}${rollbackTag}\n${compactLedgerText(entry.rationale, 100)}${fileLines}`;
  }
  const shortId = entry.entryId.slice(0, 8);
  return `${index + 1}. [${badge}] ${entry.name} · #${shortId} · ${entry.recordedAt}${rollbackTag}\n${compactLedgerText(entry.rationale)}` + (entry.files ?? []).map(f => "\n- " + escapeUnsafeDisplayText(f.path) + ": " + f.beforeHash + modeLabel(f.beforeExecutable, locale) + " → " + f.afterHash + modeLabel(f.afterExecutable, locale) + warningText(entry.fileWarnings?.find(w => w.path === f.path)?.warnings ?? [], locale)).join("");
}

export function formatSkillLedgerDetails(
  entry: SkillLedgerEntryView,
  locale: Locale,
  options: { commandPrefix?: string; telegramHint?: boolean; actionable?: boolean; compact?: boolean } = {},
): string {
  const commandPrefix = options.commandPrefix ?? "/skills";
  const compact = options.compact === true;
  const unsafe = ledgerEntryHasUnsafe(entry);
  const actionable = (options.actionable ?? (entry.canRollback ?? false)) && !unsafe;
  const telegramHint = (options.telegramHint ?? commandPrefix === "/skills") && actionable;
  const kindLabel = ledgerKindLabels[locale][entry.kind];
  const rollbackEffect = rollbackEffectText(entry, locale) + (entry.files ?? []).map(f => "\n- " + escapeUnsafeDisplayText(f.path) + ": " +
    (f.beforeHash === "missing" ? (locale === "zh" ? "删除；清理空目录" : "Delete; clean empty directories") :
      (locale === "zh" ? "恢复变更前内容和权限" : "Restore previous content and mode") + modeLabel(f.beforeExecutable, locale))).join("");
  const sections: string[] = [];

  if (unsafe) {
    sections.push(locale === "zh"
      ? "安全提示：该技能变更记录包含不允许的控制字符，已转义显示并禁用回滚，请在本机核查。"
      : "Security notice: this skill history entry contains disallowed control characters. Escaped for display; rollback is disabled. Inspect locally.");
  }

  if (locale === "zh") {
    if (compact) {
      const statusSuffix = entry.canRollback === undefined ? "" : `（${entry.canRollback ? "可回滚" : "不可回滚"}）`;
      sections.push(`${kindLabel} · ${entry.name}${statusSuffix}\n时间：${formatLocalTimestamp(entry.recordedAt)}`);
      sections.push(`原因：\n${escapeUnsafeDisplayText(entry.rationale)}`);
      sections.push(`点回滚将执行：\n${rollbackEffect}`);
    } else {
      const rollbackStatus = entry.canRollback === undefined
        ? ""
        : `\n回滚状态：${entry.canRollback ? "可回滚（当前磁盘内容匹配）" : "不可回滚（磁盘已变更或处于只读状态）"}`;
      sections.push(`技能变更记录\n技能：${entry.name}\n类型：${kindLabel}（${entry.kind}）\n记录时间：${entry.recordedAt}${rollbackStatus}`);
      sections.push(`理由：\n${escapeUnsafeDisplayText(entry.rationale)}`);
      sections.push(`回滚将执行：\n${rollbackEffect}`);
    }
    if (entry.diffSummary) {
      sections.push(`变更对比：\n${escapeUnsafeDisplayText(entry.diffSummary)}`);
    } else if (entry.beforeHash === "missing" && entry.afterPreview !== undefined) {
      sections.push(`变更后 SKILL.md（${Buffer.byteLength(entry.afterPreview, "utf8")} 字节）：\n${escapeUnsafeDisplayText(entry.afterPreview)}`);
    } else if (entry.afterHash === "missing" && entry.beforePreview !== undefined) {
      sections.push(`变更前 SKILL.md（${Buffer.byteLength(entry.beforePreview, "utf8")} 字节）：\n${escapeUnsafeDisplayText(entry.beforePreview)}`);
    }
    if (compact) {
      sections.push(`记录编号：${entry.entryId.slice(0, 8)}（完整审计信息请用 wanda skills history 查看）`);
    } else {
      const auditHeader = telegramHint
        ? "核对信息（一般直接点下方按钮即可，无需复制）："
        : "核对信息：";
      const auditLines = [
        auditHeader,
        `记录 ID：${entry.entryId}`,
        `来源 ID：${entry.sourceId}`,
        `变更前哈希：${entry.beforeHash}`,
        `变更后哈希：${entry.afterHash}`,
        `完整摘要（SHA-256）：${entry.digest}`,
        `记录时间：${entry.recordedAt}`,
      ];
      if (actionable) auditLines.push(`手动回滚：${commandPrefix} rollback ${entry.entryId} ${entry.digest}`);
      sections.push(auditLines.join("\n"));
    }
  } else {
    if (compact) {
      const statusSuffix = entry.canRollback === undefined ? "" : ` (${entry.canRollback ? "rollbackable" : "not rollbackable"})`;
      sections.push(`${kindLabel} · ${entry.name}${statusSuffix}\nTime: ${formatLocalTimestamp(entry.recordedAt)}`);
      sections.push(`Rationale:\n${escapeUnsafeDisplayText(entry.rationale)}`);
      sections.push(`Rollback will:\n${rollbackEffect}`);
    } else {
      const rollbackStatus = entry.canRollback === undefined
        ? ""
        : `\nRollback status: ${entry.canRollback ? "Rollbackable (disk matches)" : "Not rollbackable (disk changed or read-only)"}`;
      sections.push(`Skill change history\nSkill: ${entry.name}\nAction: ${kindLabel} (${entry.kind})\nRecorded: ${entry.recordedAt}${rollbackStatus}`);
      sections.push(`Rationale:\n${escapeUnsafeDisplayText(entry.rationale)}`);
      sections.push(`Rollback effect:\n${rollbackEffect}`);
    }
    if (entry.diffSummary) {
      sections.push(`Diff preview:\n${escapeUnsafeDisplayText(entry.diffSummary)}`);
    } else if (entry.beforeHash === "missing" && entry.afterPreview !== undefined) {
      sections.push(`After SKILL.md (${Buffer.byteLength(entry.afterPreview, "utf8")} bytes):\n${escapeUnsafeDisplayText(entry.afterPreview)}`);
    } else if (entry.afterHash === "missing" && entry.beforePreview !== undefined) {
      sections.push(`Before SKILL.md (${Buffer.byteLength(entry.beforePreview, "utf8")} bytes):\n${escapeUnsafeDisplayText(entry.beforePreview)}`);
    }
    if (compact) {
      sections.push(`Entry #${entry.entryId.slice(0, 8)} (use wanda skills history for full audit hashes)`);
    } else {
      const auditHeader = telegramHint
        ? "Verification details (usually just tap a button below; no need to copy):"
        : "Verification details:";
      const auditLines = [
        auditHeader,
        `Entry ID: ${entry.entryId}`,
        `Source ID: ${entry.sourceId}`,
        `Before hash: ${entry.beforeHash}`,
        `After hash: ${entry.afterHash}`,
        `Complete digest (SHA-256): ${entry.digest}`,
        `Recorded: ${entry.recordedAt}`,
      ];
      if (actionable) auditLines.push(`Manual rollback: ${commandPrefix} rollback ${entry.entryId} ${entry.digest}`);
      sections.push(auditLines.join("\n"));
    }
  }

  for (const f of entry.filePreviews ?? []) {
    const warnings = f.path.startsWith("scripts/") && f.afterPreview !== undefined ? scanSkillScriptWarnings(f.afterPreview) : [];
    const header = compact
      ? (locale === "zh" ? "配套文件：" : "Supporting file: ") + escapeUnsafeDisplayText(f.path) +
        modeLabel(f.afterHash === "missing" ? f.beforeExecutable : f.afterExecutable, locale)
      : (locale === "zh" ? "配套文件: " : "Supporting file: ") + escapeUnsafeDisplayText(f.path) + "\n" +
        f.beforeHash + modeLabel(f.beforeExecutable, locale) + " → " + f.afterHash + modeLabel(f.afterExecutable, locale);
    sections.push(header + warningText(warnings, locale) + "\n" +
      escapeUnsafeDisplayText(f.diffSummary || f.afterPreview || f.beforePreview || ""));
  }
  return sections.join("\n\n");
}
