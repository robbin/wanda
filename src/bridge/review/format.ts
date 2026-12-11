import type { Locale } from "../../i18n.js";
import type { MemoryOperation } from "../memory/store.js";
import { hasUnsafeDisplayControl, proposalHasUnsafeControl, type ProposalOperation, type ReviewProposal } from "./review.js";

const statusLabels: Record<Locale, Record<ReviewProposal["status"], string>> = {
  zh: { pending: "待审批", approved: "已批准", rejected: "已拒绝", expired: "已过期" },
  en: { pending: "Pending", approved: "Approved", rejected: "Rejected", expired: "Expired" },
};

const opNames: Record<Locale, Record<MemoryOperation["op"], string>> = {
  zh: { add: "新增", patch: "替换", remove: "删除" },
  en: { add: "Add", patch: "Replace", remove: "Remove" },
};

const UNSAFE_CONTROL_GLOBAL_RE = /(?![\n\t\u200D])[\p{Cc}\p{Cf}\u034F\u2028\u2029]/gu;

/** Defense-in-depth escaping: normalizes legitimate CRLF to LF for display, escapes bare CR and unsafe controls. */
export function escapeUnsafeDisplayText(text: string): string {
  const normalized = text.replace(/\r\n/g, "\n");
  if (!hasUnsafeDisplayControl(normalized)) return normalized;
  return normalized.replace(UNSAFE_CONTROL_GLOBAL_RE, ch => {
    if (ch === "\r") return "\\r";
    const code = ch.codePointAt(0)!;
    return code <= 0xffff ? `\\u${code.toString(16).padStart(4, "0")}` : `\\u{${code.toString(16)}}`;
  });
}

export function formatProposalOpBadge(operation: ProposalOperation, locale: Locale): string {
  if (operation.op === "batch") {
    return locale === "zh" ? `批量 · ${operation.operations.length} 项` : `Batch · ${operation.operations.length} ops`;
  }
  return opNames[locale][operation.op];
}

function proposalTargetLabel(proposal: Pick<ReviewProposal, "topic">): string {
  return proposal.topic ? `memory/${proposal.topic}.md` : "MEMORY.md";
}

function warningText(proposal: ReviewProposal, locale: Locale): string {
  const targetLabel = proposalTargetLabel(proposal);
  const lines: string[] = [];
  if (proposal.ungroundedTokens?.length) lines.push((locale === "zh"
    ? "事实引用待核验（输入与原记忆中未找到）：" : "References need verification (not found in input or existing memory): ") +
    proposal.ungroundedTokens.map(escapeUnsafeDisplayText).join(", "));
  if (proposal.assistantOnlyTokens?.length) lines.push((locale === "zh"
    ? "仅出自助手回复待核验（主人原话与原记忆中未出现）：" : "Assistant-only references need verification (not in user quotes or existing memory): ") +
    proposal.assistantOnlyTokens.map(escapeUnsafeDisplayText).join(", "));
  if (proposal.transientDataWarning) lines.push(locale === "zh"
    ? "疑似包含一次性验证码、交易参考号或低价值流水编号，建议留在原始记录中而非写入长期记忆。"
    : "May contain one-off verification codes, transaction references, or transient receipt IDs; keep those in original records instead of long-term memory.");
  if (proposal.largeDeletion !== undefined) lines.push(locale === "zh"
    ? `${targetLabel} 净删减约 ${proposal.largeDeletion}%，请核对是否丢失重要信息。`
    : `${targetLabel} net deletion is about ${proposal.largeDeletion}%; check for lost information.`);
  return lines.length ? (locale === "zh" ? "核验预警（非阻断，请重点审阅）：\n" : "Verification warnings (non-blocking; review carefully):\n") + lines.join("\n") : "";
}

export function formatProposalSummary(proposal: ReviewProposal, index: number, locale: Locale): string {
  const badge = formatProposalOpBadge(proposal.operation, locale);
  const targetLabel = proposalTargetLabel(proposal);
  const shortId = proposal.proposalId.slice(0, 8);
  const compact = (text: string, limit: number) => {
    const chars = Array.from(escapeUnsafeDisplayText(text).replace(/\s+/gu, " ").trim());
    return chars.length > limit ? chars.slice(0, limit - 1).join("") + "…" : chars.join("");
  };
  const operations = proposal.operation.op === "batch" ? proposal.operation.operations : [proposal.operation];
  const heading = operations.flatMap(op => op.op === "patch" ? [op.text, op.oldText] : [op.op === "remove" ? op.oldText : op.text])
    .map(text => /^ {0,3}#{1,3}[\t ]+([^\n]+)$/m.exec(text)?.[1]).find(Boolean);
  const section = heading ? compact(heading.replace(/[\t ]+#+[\t ]*$/, ""), 24) : "";
  return `${index + 1}. [${badge}] ${targetLabel}${section ? ` · ${section}` : ""} · #${shortId}\n${compact(proposal.rationale, 140)}${warningText(proposal, locale) ? "\n" + warningText(proposal, locale) : ""}`;
}

function formatSingleOperation(op: MemoryOperation, locale: Locale, targetLabel: string): string {
  if (op.op === "add") {
    return locale === "zh"
      ? `【追加到 ${targetLabel} 末尾】\n${escapeUnsafeDisplayText(op.text)}`
      : `[Append to ${targetLabel}]\n${escapeUnsafeDisplayText(op.text)}`;
  }
  if (op.op === "patch") {
    return locale === "zh"
      ? `【原内容】\n${escapeUnsafeDisplayText(op.oldText)}\n\n【替换为】\n${escapeUnsafeDisplayText(op.text)}`
      : `[Current text]\n${escapeUnsafeDisplayText(op.oldText)}\n\n[Replace with]\n${escapeUnsafeDisplayText(op.text)}`;
  }
  return locale === "zh"
    ? `【将删除的内容】\n${escapeUnsafeDisplayText(op.oldText)}`
    : `[Text to remove]\n${escapeUnsafeDisplayText(op.oldText)}`;
}

function formatOperationBlock(operation: ProposalOperation, locale: Locale, targetLabel: string): string {
  if (operation.op !== "batch") return formatSingleOperation(operation, locale, targetLabel);
  return operation.operations.map((item, index) => {
    const title = locale === "zh"
      ? `第 ${index + 1} 步 · ${opNames.zh[item.op]}（${item.op}）`
      : `Step ${index + 1} · ${opNames.en[item.op]} (${item.op})`;
    return `${title}\n${formatSingleOperation(item, locale, targetLabel)}`;
  }).join("\n\n");
}

/** Human-readable full proposal view. Never truncates proposed text or hides auditable fields. */
export function formatProposalDetails(
  proposal: ReviewProposal,
  locale: Locale,
  options: { commandPrefix?: string; telegramHint?: boolean; actionable?: boolean } = {},
): string {
  const commandPrefix = options.commandPrefix ?? "/review";
  const unsafe = proposalHasUnsafeControl(proposal);
  const actionable = (options.actionable ?? proposal.status === "pending") && !unsafe;
  const telegramCard = options.telegramHint ?? commandPrefix === "/review";
  const telegramHint = telegramCard && actionable;
  const foldInputAnchors = telegramCard && proposal.inputAnchors.length > 3;
  const status = statusLabels[locale][proposal.status];
  const opLabel = proposal.operation.op === "batch"
    ? (locale === "zh" ? `批量修改 · ${proposal.operation.operations.length} 项（batch）` : `Batch · ${proposal.operation.operations.length} ops (batch)`)
    : (locale === "zh" ? `${opNames.zh[proposal.operation.op]}记忆（${proposal.operation.op}）` : `${opNames.en[proposal.operation.op]} memory (${proposal.operation.op})`);

  const sections: string[] = [];
  const warnings = warningText(proposal, locale);
  if (warnings) sections.push(warnings);
  if (unsafe) {
    sections.push(locale === "zh"
      ? "安全提示：该提案包含不允许的控制字符，已转义显示并禁用审批，请在本机核查。"
      : "Security notice: this proposal contains disallowed control characters. Escaped for display; approval is disabled. Inspect locally.");
  }
  const targetLabel = proposalTargetLabel(proposal);
  if (locale === "zh") {
    sections.push(`记忆修改提案 · ${status}\n类型：${opLabel}${proposal.topic ? `\n目标文件：${targetLabel}` : ""}`);
    sections.push(`理由：\n${escapeUnsafeDisplayText(proposal.rationale)}`);
    sections.push(`拟修改内容：\n${formatOperationBlock(proposal.operation, locale, targetLabel)}`);
    if (proposal.uncertainty.trim()) sections.push(`不确定性：\n${escapeUnsafeDisplayText(proposal.uncertainty)}`);
    const sourceLines = proposal.sourceAnchors.map(a => `- ${escapeUnsafeDisplayText(a)}`).join("\n");
    sections.push(`依据（${proposal.sourceAnchors.length} 条对话 · sourceAnchors）：\n${sourceLines}`);
    const inputLines = proposal.inputAnchors.map(a => `- ${escapeUnsafeDisplayText(a)}`).join("\n");
    sections.push(foldInputAnchors ? `复盘批次范围：${proposal.inputAnchors.length} 条事件（inputAnchors）`
      : `复盘批次范围（${proposal.inputAnchors.length} 条事件 · inputAnchors）：\n${inputLines}`);
    if (proposal.contextSummary.trim()) sections.push(`上下文摘要：\n${escapeUnsafeDisplayText(proposal.contextSummary)}`);
    const auditHeader = telegramHint
      ? "核对信息（一般直接点下方按钮即可，无需复制）："
      : "核对信息：";
    const auditLines = [
      auditHeader,
      `提案 ID：${proposal.proposalId}`,
      `基准记忆：${proposal.baseMemoryHash}`,
      `完整摘要（SHA-256）：${proposal.digest}`,
      `创建时间：${proposal.createdAt}`,
      `过期时间：${proposal.expiresAt}`,
    ];
    if (actionable) auditLines.push(`手动批准：${commandPrefix} approve ${proposal.proposalId} ${proposal.digest}`);
    sections.push(auditLines.join("\n"));
  } else {
    sections.push(`Memory proposal · ${status}\nType: ${opLabel}${proposal.topic ? `\nTarget: ${targetLabel}` : ""}`);
    sections.push(`Rationale:\n${escapeUnsafeDisplayText(proposal.rationale)}`);
    sections.push(`Proposed change:\n${formatOperationBlock(proposal.operation, locale, targetLabel)}`);
    if (proposal.uncertainty.trim()) sections.push(`Uncertainty:\n${escapeUnsafeDisplayText(proposal.uncertainty)}`);
    const sourceLines = proposal.sourceAnchors.map(a => `- ${escapeUnsafeDisplayText(a)}`).join("\n");
    sections.push(`Sources (${proposal.sourceAnchors.length} events · sourceAnchors):\n${sourceLines}`);
    const inputLines = proposal.inputAnchors.map(a => `- ${escapeUnsafeDisplayText(a)}`).join("\n");
    sections.push(foldInputAnchors ? `Reviewed batch scope: ${proposal.inputAnchors.length} events (inputAnchors)`
      : `Reviewed batch scope (${proposal.inputAnchors.length} events · inputAnchors):\n${inputLines}`);
    if (proposal.contextSummary.trim()) sections.push(`Context summary:\n${escapeUnsafeDisplayText(proposal.contextSummary)}`);
    const auditHeader = telegramHint
      ? "Verification details (tap a button below; no need to copy):"
      : "Verification details:";
    const auditLines = [
      auditHeader,
      `Proposal ID: ${proposal.proposalId}`,
      `Base memory: ${proposal.baseMemoryHash}`,
      `SHA-256: ${proposal.digest}`,
      `Created at: ${proposal.createdAt}`,
      `Expires at: ${proposal.expiresAt}`,
    ];
    if (actionable) auditLines.push(`Manual approve: ${commandPrefix} approve ${proposal.proposalId} ${proposal.digest}`);
    sections.push(auditLines.join("\n"));
  }
  return sections.join("\n\n");
}
