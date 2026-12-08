import { readFdBounded } from "./file-safety.js";
import type { Locale } from "../i18n.js";
import {
  formatSkillLedgerDetails, formatSkillLedgerSummary,
  formatSkillProposalDetails, formatSkillProposalSummary,
} from "./skill-proposal-format.js";
import type { SkillProposalResult, SkillProposalService } from "./skill-proposals.js";

export const SKILLS_USAGE = `Usage: wanda skills propose '<JSON>' [--json] [--env-file <path>]
       wanda skills propose --stdin [--json] [--env-file <path>]
       wanda skills audit [--stale-days <0-3650>] [--unused-days <0-3650>] [--quiet-if-clean] [--json] [--env-file <path>]
       wanda skills proposals [--all] [--json] [--env-file <path>]
       wanda skills show <proposalId> [--json] [--env-file <path>]
       wanda skills approve <proposalId> <64-hex-digest> [--json] [--env-file <path>]
       wanda skills reject <proposalId> [--json] [--env-file <path>]
       wanda skills history [name] [--limit <1-50>] [--json] [--env-file <path>]
       wanda skills rollback <entryId> <64-hex-digest> [--json] [--env-file <path>]
Propose JSON: {"name":"my-skill","action":"create|update|delete","rationale":"Why","content":"---\\nname: my-skill\\n..."}
create/update require complete SKILL.md content with matching name and description frontmatter (UTF-8 <= 32 KiB).
Optional files: up to 8 {path, action: create|update|delete, content?, executable?} changes under this skill's scripts/ or references/; <=32 KiB per new file content. Scripts default to 0600; executable:true uses 0700.
delete must omit content; rationale is required (<= 1000 characters). The service captures baseSkillHash.
Creating a proposal never writes SKILL.md; approval and rollback require the complete 64-character SHA-256 digest.
Proposals expire after 7 days. Disk conflicts are refused; no automatic rebase. No model calls.
--all includes resolved/expired proposals. --stdin accepts bounded UTF-8 JSON (<= 256 KiB). --limit accepts 1-50 (default 20).`;

export type ParsedSkillsArgs =
  | { action: "audit"; staleDays?: number; unusedGraceDays?: number; quietIfClean: boolean; json: boolean; envFile?: string }
  | { action: "propose"; input?: unknown; stdin: boolean; json: boolean; envFile?: string }
  | { action: "proposals"; all: boolean; json: boolean; envFile?: string }
  | { action: "show"; id: string; json: boolean; envFile?: string }
  | { action: "approve"; id: string; digest: string; json: boolean; envFile?: string }
  | { action: "reject"; id: string; json: boolean; envFile?: string }
  | { action: "history"; name?: string; limit: number; json: boolean; envFile?: string }
  | { action: "rollback"; id: string; digest: string; json: boolean; envFile?: string };

export function parseSkillsArgs(args: string[]): ParsedSkillsArgs {
  const action = args[0];
  if (!action || !["audit", "propose", "proposals", "show", "approve", "reject", "history", "rollback"].includes(action)) throw new Error("usage");
  let json = false, all = false, stdin = false, envFile: string | undefined, limit: number | undefined;
  let staleDays: number | undefined, unusedGraceDays: number | undefined, quietIfClean = false;
  const positional: string[] = [];
  for (let i = 1; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--json" && !json) json = true;
    else if (arg === "--quiet-if-clean" && action === "audit" && !quietIfClean) quietIfClean = true;
    else if ((arg === "--stale-days" || arg === "--unused-days") && action === "audit") {
      if ((arg === "--stale-days" ? staleDays : unusedGraceDays) !== undefined) throw new Error("usage");
      const raw = args[++i];
      if (!raw || !/^(0|[1-9]\d*)$/.test(raw) || Number(raw) > 3650) throw new Error("usage");
      if (arg === "--stale-days") staleDays = Number(raw); else unusedGraceDays = Number(raw);
    }
    else if (arg === "--all" && action === "proposals" && !all) all = true;
    else if (arg === "--stdin" && action === "propose" && !stdin) stdin = true;
    else if (arg === "--limit" && action === "history" && limit === undefined) {
      const raw = args[++i];
      if (!raw || !/^[1-9]\d*$/.test(raw)) throw new Error("usage");
      const n = Number(raw);
      if (!Number.isSafeInteger(n) || n < 1 || n > 50) throw new Error("usage");
      limit = n;
    } else if (arg === "--env-file" && envFile === undefined) {
      envFile = args[++i];
      if (!envFile || envFile.startsWith("--")) throw new Error("usage");
    } else if (!arg.startsWith("--")) positional.push(arg);
    else throw new Error("usage");
  }
  if (action === "audit") {
    if (positional.length) throw new Error("usage");
    return { action, staleDays, unusedGraceDays, quietIfClean, json, envFile };
  }
  if (action === "propose") {
    if (stdin && positional.length) throw new Error("usage");
    if (!stdin && positional.length !== 1) throw new Error("usage");
    let input: unknown;
    if (!stdin) {
      try {
        if (Buffer.byteLength(positional[0]!, "utf8") > 256 * 1024) throw new Error();
        input = JSON.parse(positional[0]!);
      } catch { throw new Error("usage"); } // Never expose JSON parser snippets from untrusted input.
    }
    return { action, stdin, json, envFile, ...(stdin ? {} : { input }) };
  }
  if (action === "proposals") {
    if (positional.length) throw new Error("usage");
    return { action, all, json, envFile };
  }
  if (action === "show" || action === "reject") {
    if (positional.length !== 1) throw new Error("usage");
    return { action, id: positional[0]!, json, envFile };
  }
  if (action === "history") {
    if (positional.length > 1) throw new Error("usage");
    return { action, name: positional[0], limit: limit ?? 20, json, envFile };
  }
  if (action === "rollback") {
    if (positional.length !== 2) throw new Error("usage");
    return { action, id: positional[0]!, digest: positional[1]!, json, envFile };
  }
  if (positional.length !== 2) throw new Error("usage");
  return { action: "approve", id: positional[0]!, digest: positional[1]!, json, envFile };
}

export function executeSkillsArgs(
  service: SkillProposalService,
  parsed: ParsedSkillsArgs,
  readStdin: () => string = () => new TextDecoder("utf-8", { fatal: true }).decode(readFdBounded(0, 256 * 1024)),
): SkillProposalResult {
  // Audit is dispatched separately with read-only brain options (including KNOWLEDGE_ROOT).
  // Proposal/approval/rollback storage remains strictly under DEFAULT_CWD.
  if (parsed.action === "audit") return { kind: "error", error: "invalid_input", message: "Audit requires the read-only audit dispatcher." };
  if (parsed.action === "propose") {
    let input = parsed.input;
    if (parsed.stdin) {
      try {
        const raw = readStdin();
        if (Buffer.byteLength(raw, "utf8") > 256 * 1024) throw new Error();
        input = JSON.parse(raw) as unknown;
      } catch { return { kind: "error", error: "invalid_input", message: "Invalid or oversized JSON on stdin (limit: 256 KiB)." }; }
    }
    return service.propose(input);
  }
  if (parsed.action === "proposals") return service.list(parsed.all);
  if (parsed.action === "show") return service.show(parsed.id);
  if (parsed.action === "approve") return service.approve(parsed.id, parsed.digest);
  if (parsed.action === "history") return service.history(parsed.name, parsed.limit);
  if (parsed.action === "rollback") return service.rollback(parsed.id, parsed.digest);
  return service.reject(parsed.id);
}

export function formatSkillsCliResult(result: SkillProposalResult, locale: Locale = "en"): string {
  if (result.kind === "error") return `Error (${result.error}): ${result.message}`;
  if (result.proposals) {
    if (!result.proposals.length) return locale === "zh" ? "当前没有待审技能提案。" : "No pending skill proposals.";
    return result.proposals.map((p, i) => `${formatSkillProposalSummary(p, i, locale)}\nStatus: ${p.status}\nID: ${p.proposalId}\nSHA-256: ${p.digest}`).join("\n\n");
  }
  if (result.proposal) {
    return formatSkillProposalDetails(result.proposal, locale, {
      commandPrefix: "wanda skills", telegramHint: false, actionable: result.proposal.status === "pending" && !result.readOnly,
    });
  }
  if (result.entries) {
    if (!result.entries.length) return locale === "zh" ? "当前没有技能变更记录。" : "No skill change history.";
    return result.entries.map((e, i) => `${formatSkillLedgerSummary(e, i, locale)}\nID: ${e.entryId}\nSHA-256: ${e.digest}`).join("\n\n");
  }
  if (result.entry) {
    return formatSkillLedgerDetails(result.entry, locale, {
      commandPrefix: "wanda skills", telegramHint: false, actionable: !!result.entry.canRollback && !result.readOnly,
    });
  }
  return "OK";
}
