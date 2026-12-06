import type { Locale } from "../i18n.js";
import { hasUnsafeDisplayControl } from "./review.js";
import { escapeUnsafeDisplayText } from "./review-format.js";
import type { SkillProposal, SkillProposalAction } from "./skill-proposals.js";

function proposalHasUnsafe(p: SkillProposal): boolean {
  return hasUnsafeDisplayControl(p.rationale) ||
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
export function buildSkillDiff(before: string, after: string): string {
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
  const out = [`--- a/SKILL.md`, `+++ b/SKILL.md`, `@@ -${range(oldCount)} +${range(newCount)} @@`];
  for (const op of ops) {
    out.push(op.kind + op.line.replace(/\n$/, ""));
    if (!op.line.endsWith("\n")) out.push("\\ No newline at end of file");
  }
  return out.join("\n");
}

export function formatSkillProposalSummary(proposal: SkillProposal, index: number, locale: Locale): string {
  const badge = shortActionLabels[locale][proposal.action];
  const shortId = proposal.proposalId.slice(0, 8);
  return `${index + 1}. [${badge}] ${proposal.name} · #${shortId}\n${escapeUnsafeDisplayText(proposal.rationale)}`;
}

export function formatSkillProposalDetails(
  proposal: SkillProposal,
  locale: Locale,
  options: { commandPrefix?: string; telegramHint?: boolean; actionable?: boolean } = {},
): string {
  const commandPrefix = options.commandPrefix ?? "/skills";
  const unsafe = proposalHasUnsafe(proposal);
  const actionable = (options.actionable ?? proposal.status === "pending") && !unsafe;
  const telegramHint = (options.telegramHint ?? commandPrefix === "/skills") && actionable;
  const status = statusLabels[locale][proposal.status];
  const action = actionLabels[locale][proposal.action];
  const sections: string[] = [];

  if (unsafe) {
    sections.push(locale === "zh"
      ? "安全提示：该技能提案包含不允许的控制字符，已转义显示并禁用审批，请在本机核查。"
      : "Security notice: this skill proposal contains disallowed control characters. Escaped for display; approval is disabled. Inspect locally.");
  }

  if (locale === "zh") {
    sections.push(`技能变更提案 · ${status}\n技能：${proposal.name}\n类型：${action}（${proposal.action}）`);
    sections.push(`理由：\n${escapeUnsafeDisplayText(proposal.rationale)}`);
    if (proposal.action === "create" && proposal.content !== undefined) {
      sections.push(`拟写入 SKILL.md（${Buffer.byteLength(proposal.content, "utf8")} 字节）：\n${escapeUnsafeDisplayText(proposal.content)}`);
    } else if (proposal.action === "update") {
      if (proposal.diffSummary) sections.push(`变更对比：\n${escapeUnsafeDisplayText(proposal.diffSummary)}`);
      else if (proposal.content !== undefined) sections.push(`拟写入 SKILL.md：\n${escapeUnsafeDisplayText(proposal.content)}`);
    } else if (proposal.action === "delete") {
      sections.push(`拟删除目标：.agents/skills/${proposal.name}/SKILL.md` +
        (proposal.previousPreview ? `\n完整原内容：\n${escapeUnsafeDisplayText(proposal.previousPreview)}` : ""));
    }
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
  } else {
    sections.push(`Skill proposal · ${status}\nSkill: ${proposal.name}\nAction: ${action} (${proposal.action})`);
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

  return sections.join("\n\n");
}
