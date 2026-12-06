import { readFdBounded } from "./file-safety.js";
import type { Locale } from "../i18n.js";
import { formatSkillProposalDetails, formatSkillProposalSummary } from "./skill-proposal-format.js";
import type { SkillProposalResult, SkillProposalService } from "./skill-proposals.js";

export const SKILLS_USAGE = `Usage: wanda skills propose '<JSON>' [--json] [--env-file <path>]
       wanda skills propose --stdin [--json] [--env-file <path>]
       wanda skills proposals [--all] [--json] [--env-file <path>]
       wanda skills show <proposalId> [--json] [--env-file <path>]
       wanda skills approve <proposalId> <64-hex-digest> [--json] [--env-file <path>]
       wanda skills reject <proposalId> [--json] [--env-file <path>]
Propose JSON: {"name":"my-skill","action":"create|update|delete","rationale":"Why","content":"---\\nname: my-skill\\n..."}
create/update require complete SKILL.md content with matching name and description frontmatter (UTF-8 <= 32 KiB).
delete must omit content; rationale is required (<= 1000 characters). The service captures baseSkillHash.
Creating a proposal never writes SKILL.md; approval requires the complete 64-character SHA-256 digest.
Proposals expire after 7 days. Disk conflicts are refused; no automatic rebase. No model calls.
--all includes resolved/expired proposals. --stdin accepts bounded UTF-8 JSON (<= 256 KiB).`;

export type ParsedSkillsArgs =
  | { action: "propose"; input?: unknown; stdin: boolean; json: boolean; envFile?: string }
  | { action: "proposals"; all: boolean; json: boolean; envFile?: string }
  | { action: "show"; id: string; json: boolean; envFile?: string }
  | { action: "approve"; id: string; digest: string; json: boolean; envFile?: string }
  | { action: "reject"; id: string; json: boolean; envFile?: string };

export function parseSkillsArgs(args: string[]): ParsedSkillsArgs {
  const action = args[0];
  if (!action || !["propose", "proposals", "show", "approve", "reject"].includes(action)) throw new Error("usage");
  let json = false, all = false, stdin = false, envFile: string | undefined;
  const positional: string[] = [];
  for (let i = 1; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--json" && !json) json = true;
    else if (arg === "--all" && action === "proposals" && !all) all = true;
    else if (arg === "--stdin" && action === "propose" && !stdin) stdin = true;
    else if (arg === "--env-file" && envFile === undefined) {
      envFile = args[++i];
      if (!envFile || envFile.startsWith("--")) throw new Error("usage");
    } else if (!arg.startsWith("--")) positional.push(arg);
    else throw new Error("usage");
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
  if (positional.length !== 2) throw new Error("usage");
  return { action: "approve", id: positional[0]!, digest: positional[1]!, json, envFile };
}

export function executeSkillsArgs(
  service: SkillProposalService,
  parsed: ParsedSkillsArgs,
  readStdin: () => string = () => new TextDecoder("utf-8", { fatal: true }).decode(readFdBounded(0, 256 * 1024)),
): SkillProposalResult {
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
  return "OK";
}
