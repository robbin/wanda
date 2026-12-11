---
name: knowledge-inbox-triage
description: Processes KNOWLEDGE_ROOT inbox notes via propose-approve-file workflows and saves structured summaries of valuable conversations into the vault when the user asks to triage inbox captures or save a conversation.
---
# Knowledge Inbox Triage & Conversation Save

Pairs with `knowledge_capture` and `/note` to keep the vault inbox flowing into permanent notes, and provides a disciplined way to distill valuable conversations into structured Markdown without dumping raw transcripts.

## Precedence & Vault Compatibility
- If `<KNOWLEDGE_ROOT>/AGENTS.md` or existing vault maintenance skills (such as `ingest`, `save`, `lint`, or `query`) already govern inbox filing or conversation archiving, defer to the vault's own rules and skills instead of this template.
- Never modify any file under `Archive/` (treat `Archive/` as read-only; active notes may link to it one-way only).
- Never copy domain notes or conversation archives into `MEMORY.md`.
- If a `.sync-conflict` or conflicted copy exists in the inbox or target folder, pause and ask the user to reconcile it first.

## Mode A: Triage & File Inbox Captures

Core principle: **propose first, wait for explicit approval, then execute and verify before removing originals.**

### 1. Scan the Inbox
1. Call `knowledge_overview` to inspect the vault directory map, detect `AGENTS.md`, and locate the active inbox (`KNOWLEDGE_INBOX`, `Notes/Inbox`, or `Inbox`). If `AGENTS.md` exists, read it so proposed targets follow the user's own taxonomy.
2. Optionally run `knowledge_health` scoped to the inbox (`checks: ["frontmatter", "conflicts"]`) to surface empty files, broken frontmatter, or sync conflicts early.
3. Skip hidden/config directories and files prefixed with `_`. If the inbox has nothing to process, report that clearly and do not create placeholder files.

### 2. Read Fully & Check for Duplicates
- Read every pending inbox file completely (including daily `YYYY-MM-DD-captures.md` logs).
- Before proposing a destination, run `knowledge_search` to check whether a closely related permanent note already exists:
  - Closely related note exists -> propose **Merge** (integrating into the right section without losing valid content).
  - No related note exists -> propose **Create** in the best-fitting existing folder.
  - Belongs to a specialized workflow (e.g. contacts or tasks) -> propose **Handoff** to that workflow rather than dumping it into an ordinary note.
  - Ambiguous or still raw -> propose **Keep** in the inbox as pending decision.
  - Clearly obsolete/noise -> propose **Delete**.
- Propose one primary destination per item (plus at most 2 strong cross-reference suggestions); do not fragment one capture across many files.

### 3. Present Proposal Table & Wait for Approval
```markdown
| # | Inbox File | Proposed Target | Action | Rationale | Cross-Links |
| --- | --- | --- | --- | --- | --- |
| 1 | `2026-12-11-idea.md` | `Area/Topic.md` | Create / Merge / Handoff / Keep / Delete | One-line reason | `[[Related-Note]]` |
```
Wait for explicit user confirmation ("approve / confirm / OK / go ahead") before moving, merging, or deleting anything. Users may approve selectively, adjust destinations, or ask to retain originals.

### 4. Execute Approved Items, Verify & Report
- **Create**: Use clean frontmatter (`title`, optional `source`, `ingested: YYYY-MM-DD`, `origin`, `tags`) unless the target area uses its own template (read target conventions first).
- **Merge**: Preserve existing valid content; if replacing an active decision or plan entry, confirm the replacement explicitly in the proposal—never let rough notes silently overwrite active decisions.
- **Cross-links**: Add bidirectional `[[wikilink]]` references only for strong long-term connections. Before moving or renaming any note that might already be referenced, check `knowledge_links` (`direction: "backlinks"`).
- **Original cleanup**: Only remove an approved inbox original after verifying the destination write succeeded and all meaningful information was carried over. If a handoff is only partially recorded, keep the original and report it as pending. Never remove originals the user asked to keep.
- **Summary report**: End with a concise count (`Processed N | Created X | Merged Y | Handed off T | Kept Z | Deleted D | Pending U | Originals cleaned C | Links added M`) and list any pending/deferred items with reasons.

## Mode B: Save a Structured Conversation Summary

Use when the user explicitly asks to "save this conversation" or archive a discussion into the vault.

1. Identify the core topic, key takeaways, verified user viewpoints, and decisions; pick a concise title and filename `YYYY-MM-DD-<slug>.md` (space-free, hyphenated). Save under the inbox or a vault conversation folder (e.g. `Notes/Conversation/` if it already exists, otherwise the active inbox). If a same-day, same-topic summary already exists, merge into it cleanly—preserving earlier context and noting revisions instead of creating duplicate timestamped files.
2. Write a distilled Markdown summary (never paste verbatim chat logs):
```markdown
---
title: Concise Title
date: YYYY-MM-DD
type: conversation
tags: [conversation]
---
# Concise Title

> Date: YYYY-MM-DD

## Context
One or two sentences explaining why this discussion happened.

## Key Points
### Topic 1
Structured takeaways (keep useful tables, comparisons, and code blocks intact).

## Decisions & Next Steps
Clearly distinguish:
- Confirmed decisions
- Suggestions / open options (not yet decided)
- Actions already executed vs. items still open
```
3. Rules for conversation saves:
   - Never omit important decisions or the user's stated viewpoints.
   - Never invent details not discussed in the conversation.
   - Saving a conversation summary does **not** automatically alter active plans, strategy docs, or task lists.
   - Report the saved relative path and a brief overview afterward.
