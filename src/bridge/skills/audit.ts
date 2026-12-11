import { lstatSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { Locale } from "../../i18n.js";
import { escapeUnsafeDisplayText } from "../review/format.js";
import { checkedLedgerStore, SkillLedgerFiles, type SkillLedgerStore } from "./ledger.js";
import { optionalStat } from "../secure-json-file.js";
import { isValidSkillSupportingPath, readSupportingFile } from "./supporting-files.js";
import { readSkillUsage, type SkillUsageRecord } from "./usage.js";
import { checkBuiltinSkillManager, inspectSharedSkillsRoot, listBotSkills, parseSkillFrontmatter, readBotSkillSource, snapshotBotSkills,
  SKILL_MANAGER_NAME, type SkillOptions, type SkillSource } from "./skills.js";

export type SkillAuditCode = "builtin_outdated" | "builtin_unsafe" | "invalid_frontmatter" | "name_mismatch" |
  "unreadable_skill" | "oversized_skill" | "empty_body" | "broken_reference" | "never_used" | "stale" | "high_friction" | "potential_overlap";
export interface SkillAuditFinding {
  code: SkillAuditCode;
  severity: "warning" | "info";
  skill: string;
  relatedSkill?: string;
  path?: string;
  similarity?: number;
}
export interface SkillAuditActivity {
  source?: SkillSource;
  name: string;
  uses: number;
  explicitUses: number;
  turnFailures: number;
  lastUsedAt?: string;
  createdAt?: string;
  rollbacks: number;
}
export interface SkillAuditReport {
  generatedAt: string;
  degraded: boolean;
  degradedSources: Array<"skills" | "usage" | "ledger">;
  findings: SkillAuditFinding[];
  skills: SkillAuditActivity[];
}
const DAY = 86400000;
const stopwords = new Set("a an and are as at be by for from how in into is it of on or the this to use using with workflow skill steps guide when then that your you can all has have not will 的 了 和 与 及 或 在 是 为 将 对 把 用于 使用 进行 一个 以及 可以 通过 如何 需要 技能 流程 步骤".split(" "));
function tokens(text: string): Set<string> {
  const result = new Set<string>();
  for (const word of text.toLowerCase().match(/[a-z][a-z0-9]{1,}|[\p{Script=Han}]+/gu) ?? []) {
    if (/^[a-z]/.test(word)) { if (!stopwords.has(word)) result.add(word); }
    else for (let i = 0; i + 1 < word.length; i++) {
      const pair = word.slice(i, i + 2); if (!stopwords.has(pair)) result.add(pair);
    }
  }
  return result;
}
function stripFrontmatter(text: string): string { return text.replace(/^---\n[\s\S]*?\n---(?:\n|$)/, ""); }
function references(body: string): string[] {
  const result = new Set<string>();
  // Quoted paths, Markdown links and command arguments; not URL path components.
  for (const m of body.matchAll(/(?:^|[\s`"'(\[])((?:scripts|references)\/[^\s`"'<>()[\]{};,]+)/gm)) {
    const path = m[1]!.split(/[?#]/, 1)[0]!.replace(/[.:!]+$/, "");
    // Placeholder tokens (including examples in fences) are never real references.
    if (path.includes("*") || path.includes("...") || !isValidSkillSupportingPath(path)) continue;
    const following = body[m.index! + m[0].length];
    if (following === "<" || following === ">") continue;
    result.add(path);
  }
  return [...result].sort();
}
function activity(name: string, usage: SkillUsageRecord | undefined, ledger: SkillLedgerStore): SkillAuditActivity {
  return { name, uses: usage?.uses ?? 0, explicitUses: usage?.explicitUses ?? 0, turnFailures: usage?.turnFailures ?? 0,
    ...(usage?.lastUsedAt ? { lastUsedAt: usage.lastUsedAt } : {}), rollbacks: ledger.entries.filter(e => e.name === name && e.kind === "rollback").length };
}

/** Local, bounded, read-only diagnostics. No model calls, timers or state repair. */
export function auditBotSkills(options: SkillOptions, opts: { now?: Date; staleDays?: number; unusedGraceDays?: number } = {}): SkillAuditReport {
  const now = opts.now && Number.isFinite(opts.now.getTime()) ? opts.now : new Date();
  const days = (value: number | undefined, fallback: number) => value !== undefined && Number.isFinite(value) && value >= 0 ? value : fallback;
  const report: SkillAuditReport = { generatedAt: now.toISOString(), degraded: false, degradedSources: [], findings: [], skills: [] };
  const degrade = (source: SkillAuditReport["degradedSources"][number]) => {
    report.degraded = true; if (!report.degradedSources.includes(source)) report.degradedSources.push(source);
  };
  const finding = (code: SkillAuditCode, skill: string, severity: "warning" | "info" = "warning", extra: Partial<SkillAuditFinding> = {}) =>
    report.findings.push({ code, skill, severity, ...extra });
  try {
    const usage = readSkillUsage(options);
    if (usage.kind === "degraded" || usage.readOnly) degrade("usage");
    let ledger: SkillLedgerStore = { version: 1, entries: [], blobs: {} };
    try { ledger = checkedLedgerStore(new SkillLedgerFiles(options).load()); }
    catch { degrade("ledger"); }
    const builtin = checkBuiltinSkillManager(options);
    if (builtin.kind === "outdated") finding("builtin_outdated", SKILL_MANAGER_NAME);
    if (builtin.kind === "unsafe") finding("builtin_unsafe", SKILL_MANAGER_NAME);
    if (optionalStat(resolve(dirname(options.stateFile), "skills.lock"))) { degrade("skills"); degrade("ledger"); }
    const listing = listBotSkills(options);
    const sharedStatus = inspectSharedSkillsRoot(options);
    const sharedLayout = sharedStatus.kind === "ok" ? sharedStatus.layout : undefined;
    if (listing.truncatedList || snapshotBotSkills(options) === undefined ||
      sharedStatus.kind === "unsafe" || (sharedLayout && snapshotBotSkills(options, undefined, sharedLayout) === undefined) ||
      (options.knowledgeRoot && options.knowledgeSkills?.length !== 0 &&
        snapshotBotSkills({ ...options, defaultCwd: options.knowledgeRoot }, options.knowledgeSkills) === undefined)) degrade("skills");
    const showSource = listing.skills.some(skill => skill.source === "shared" || skill.source === "knowledge");
    const tokenSets = new Map<string, Set<string>>();
    for (const skill of listing.skills) {
      const record = Object.hasOwn(usage.store.skills, skill.name) ? usage.store.skills[skill.name] : undefined;
      const summary = activity(skill.name, record, ledger);
      if (showSource) summary.source = skill.source;
      report.skills.push(summary);
      if ((summary.uses >= 3 && summary.turnFailures / summary.uses >= 0.4) || summary.rollbacks >= 2)
        finding("high_friction", skill.name);
      const scope = skill.source === "knowledge" ? { ...options, defaultCwd: options.knowledgeRoot! } : options;
      const layout = skill.source === "shared" ? sharedLayout : undefined;
      const read = readBotSkillSource(scope, skill.name, layout);
      if (read.kind !== "ok") { finding("unreadable_skill", skill.name); continue; }
      const fm = parseSkillFrontmatter(read.text), body = stripFrontmatter(read.text);
      if (!fm.valid) finding("invalid_frontmatter", skill.name);
      if (fm.name && fm.name !== skill.name) finding("name_mismatch", skill.name);
      if (read.bytes > 16 * 1024) finding("oversized_skill", skill.name, "info");
      if (body.replace(/[#*`\s_-]/g, "").length < 12) finding("empty_body", skill.name);
      for (const path of references(body)) {
        try { if (!readSupportingFile(scope, skill.name, path, layout)) finding("broken_reference", skill.name, "warning", { path }); }
        catch { finding("broken_reference", skill.name, "warning", { path }); degrade("skills"); }
      }
      const created: number[] = ledger.entries.filter(e => e.name === skill.name).map(e => Date.parse(e.recordedAt));
      try { created.push(lstatSync(skill.filePath).mtimeMs, lstatSync(dirname(skill.filePath)).mtimeMs); }
      catch { degrade("skills"); }
      if (created.length) summary.createdAt = new Date(Math.min(...created)).toISOString();
      // Shared skills are used across multiple bots; per-bot usage ledgers must not flag them as never_used/stale,
      // while content overlap checks still compare across bot, shared and knowledge skills.
      if (skill.source !== "bot" || skill.name !== SKILL_MANAGER_NAME) {
        if (skill.source !== "shared" && usage.kind === "ok" && !usage.readOnly) {
          if (!summary.uses && summary.createdAt && now.getTime() - Date.parse(summary.createdAt) > days(opts.unusedGraceDays, 30) * DAY)
            finding("never_used", skill.name, "info");
          if (summary.uses && summary.lastUsedAt && now.getTime() - Date.parse(summary.lastUsedAt) > days(opts.staleDays, 45) * DAY)
            finding("stale", skill.name, "info");
        }
        const headings = [...body.matchAll(/^#{1,3}\s+(.+)$/gm)].map(m => m[1]).join(" ");
        tokenSets.set(skill.name, tokens(skill.name + " " + fm.description + " " + headings));
      }
    }
    const names = [...tokenSets.keys()].sort();
    for (let i = 0; i < names.length; i++) for (let j = i + 1; j < names.length; j++) {
      const a = tokenSets.get(names[i]!)!, b = tokenSets.get(names[j]!)!;
      const shared = [...a].filter(t => b.has(t)).length, similarity = shared / (a.size + b.size - shared);
      if (shared >= 4 && similarity >= 0.45) finding("potential_overlap", names[i]!, "info", { relatedSkill: names[j]!, similarity });
    }
  } catch { degrade("skills"); }
  return report;
}
const labels: Record<Locale, Record<SkillAuditCode, string>> = {
  en: { builtin_outdated: "Built-in skill-manager is outdated", builtin_unsafe: "Built-in skill-manager is unsafe/unreadable",
    invalid_frontmatter: "Invalid frontmatter", name_mismatch: "Directory/frontmatter name mismatch", unreadable_skill: "Unreadable skill",
    oversized_skill: "SKILL.md exceeds 16 KiB", empty_body: "Empty or very short body", broken_reference: "Missing or unsafe supporting reference",
    never_used: "Never used past grace period", stale: "Not used recently", high_friction: "High turn failure or rollback rate", potential_overlap: "Potential overlap" },
  zh: { builtin_outdated: "内置 skill-manager 已过时", builtin_unsafe: "内置 skill-manager 不安全或不可读",
    invalid_frontmatter: "无效的 frontmatter", name_mismatch: "目录名与 frontmatter 名称不一致", unreadable_skill: "技能不可读",
    oversized_skill: "SKILL.md 超过 16 KiB", empty_body: "正文为空或过短", broken_reference: "配套文件引用缺失或不安全",
    never_used: "超过宽限期仍未使用", stale: "长期未使用", high_friction: "轮次失败或回滚频率较高", potential_overlap: "潜在重叠" },
};
export function formatSkillAuditReport(report: SkillAuditReport, locale: Locale, options: { quietIfClean?: boolean } = {}): string {
  if (options.quietIfClean && !report.degraded && !report.findings.length) return "[[NO_NOTIFY]]";
  const zh = locale === "zh", out = [zh ? `技能体检：${report.skills.length} 个技能，${report.findings.length} 项发现` :
    `Skill audit: ${report.skills.length} skills, ${report.findings.length} findings`];
  if (report.degraded) out.push(zh ? "部分数据不可用或只读降级；本报告不完整，未修改任何状态。" : "Some data is unavailable or read-only; report is incomplete. No state was modified.");
  for (const severity of ["warning", "info"] as const) {
    const items = report.findings.filter(f => f.severity === severity);
    if (!items.length) continue;
    out.push(zh ? (severity === "warning" ? "警告：" : "提示：") : (severity === "warning" ? "Warnings:" : "Notes:"));
    for (const f of items) out.push(`- ${escapeUnsafeDisplayText(f.skill)}${f.relatedSkill ? " / " + escapeUnsafeDisplayText(f.relatedSkill) : ""}: ${labels[locale][f.code]}` +
      (f.path ? " · " + escapeUnsafeDisplayText(f.path) : "") + (f.similarity !== undefined ? ` (${Math.round(f.similarity * 100)}%)` : ""));
  }
  out.push(zh ? "活跃度：" : "Activity:");
  for (const s of report.skills) out.push(zh ?
    `- ${escapeUnsafeDisplayText(s.name)}${s.source ? ` [${s.source}]` : ""}：使用 ${s.uses}，显式 ${s.explicitUses}，失败 ${s.turnFailures}，回滚 ${s.rollbacks}；最近 ${s.lastUsedAt ?? "从未"}` :
    `- ${escapeUnsafeDisplayText(s.name)}${s.source ? ` [${s.source}]` : ""}: uses ${s.uses}, explicit ${s.explicitUses}, failures ${s.turnFailures}, rollbacks ${s.rollbacks}; last ${s.lastUsedAt ?? "never"}`);
  return out.join("\n");
}
