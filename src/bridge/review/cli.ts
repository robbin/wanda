import { ReviewService, type ReviewResult } from "./review.js";
import { formatProposalDetails, formatProposalSummary } from "./format.js";
export const REVIEW_USAGE = `wanda review run [--dry-run] [--json] [--env-file <path>]
wanda review list [--all] [--json] [--env-file <path>]
wanda review show <id> [--json] [--env-file <path>]
wanda review approve <id> <digest> [--json] [--env-file <path>]
wanda review reject <id> [--json] [--env-file <path>]
Manual only; run may call a paid model. --dry-run calls the model but saves neither proposals nor cursor.
Approval requires the full 64-character SHA-256 digest. No automatic rebase.`;
export function parseReviewArgs(args: string[]) {
  const action = args[0];
  if (!["run", "list", "show", "approve", "reject"].includes(action ?? "")) throw new Error("usage");
  let json = false, dryRun = false, all = false, envFile: string | undefined;
  const positional: string[] = [], seen = new Set<string>();
  for (let i = 1; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith("--")) { positional.push(arg); continue; }
    if (seen.has(arg)) throw new Error("usage"); seen.add(arg);
    if (arg === "--json") json = true;
    else if (arg === "--dry-run" && action === "run") dryRun = true;
    else if (arg === "--all" && action === "list") all = true;
    else if (arg === "--env-file") { envFile = args[++i]; if (!envFile || envFile.startsWith("--")) throw new Error("usage"); }
    else throw new Error("usage");
  }
  if (positional.length !== (action === "approve" ? 2 : ["show", "reject"].includes(action!) ? 1 : 0)) throw new Error("usage");
  return { action: action as "run" | "list" | "show" | "approve" | "reject", id: positional[0] ?? "", digest: positional[1] ?? "", json, dryRun, all, envFile };
}
export function formatReviewResult(result: ReviewResult): string {
  if (result.kind === "error") return result.message;
  if (result.proposal) return formatProposalDetails(result.proposal, "en", {
    commandPrefix: "wanda review",
    telegramHint: false,
    actionable: result.proposal.status === "pending" && !result.readOnly,
  });
  return [result.readOnly ? "Read-only degradation: inspect protected review state locally." : "",
    result.noNew ? "No new interactive events; model not called."
      : result.consumed === 0 && (result.proposals?.length ?? 0) > 0 ? "Reviewed 0 events (expired memory cleanup; model not called)."
        : result.consumed !== undefined ? `Reviewed ${result.consumed} events${result.recovered ? " (recovered durable receipt; model not called)" : ""}.` : "Pending proposals",
    result.dryRun ? "Dry run: no proposal/cursor changes." : "",
    ...(result.proposals ?? []).map((p, i) => `${formatProposalSummary(p, i, "en")} (${p.status})\nID: ${p.proposalId}\nSHA-256: ${p.digest}`),
    result.budgetReached ? "Input/scan budget reached; run manually again for the remainder." : ""].filter(Boolean).join("\n\n");
}
export function executeReviewArgs(service: ReviewService, args: ReturnType<typeof parseReviewArgs>): ReviewResult | Promise<ReviewResult> {
  switch (args.action) {
    case "run": return service.run({ dryRun: args.dryRun });
    case "list": return service.list(args.all);
    case "show": return service.show(args.id);
    case "approve": return service.approve(args.id, args.digest);
    case "reject": return service.reject(args.id);
  }
}
