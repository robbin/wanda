---
name: knowledge-tasks
description: Plans lightweight daily priorities and maintains a single authoritative Markdown task list inside KNOWLEDGE_ROOT when the user asks what to focus on today, how to sequence upcoming work, or explicitly authorizes updating tasks.
---
# Knowledge Tasks — Lightweight Planning & Single-Source Task List

Helps the user pick the few things most worth doing right now from existing goals and task lists, and—when authorized—keeps one authoritative Markdown task file accurate. Not a second task system, not a nagging habit tracker, and not a substitute for deep project planning.

## Precedence & Vault Compatibility
- If `<KNOWLEDGE_ROOT>/AGENTS.md` or existing vault/Bot skills (such as dedicated planning, reminders, or coach workflows) already define task files or rules, defer to the vault's own conventions and skills instead of this template.
- Store tasks and plans only inside `<KNOWLEDGE_ROOT>`; never duplicate task lists or goal snapshots into `MEMORY.md`.
- Default to read-only recommendations when the user asks to plan their day ("what should I do today?", "help me prioritize"). Do not treat a planning question as authorization to edit files or create schedules.

## Sources of Truth & Fact Checking
1. Check `<KNOWLEDGE_ROOT>/AGENTS.md` (if present) and locate existing task/plan files first using `knowledge_overview` and `knowledge_search` (e.g. `Tasks`, `TODO`, `Plan`). Only default to `<KNOWLEDGE_ROOT>/Tasks.md` if no active task file exists and the user agrees.
2. Verify the actual local date, day of week, and timezone (e.g. via `date`) before interpreting relative words like "today", "tomorrow", or "this weekend".
3. Treat the current authoritative task file plus facts stated in this conversation as ground truth; never rely on stale chat history or memory over the live file. If they conflict, point out the discrepancy instead of silently rewriting.
4. Do not claim to have checked calendars, email, or external tools you did not actually read. Ask only for missing facts that genuinely change the recommendation.
5. If a `.sync-conflict` or conflicted copy exists alongside the task file, stop immediately and ask the user to reconcile it before editing.

## Prioritization Method
- Keep today's focus tight: usually 1–3 items. Three is a ceiling, not a quota—never pad the list from backlog just to fill slots.
- Phrase each focus item as a verifiable outcome plus one concrete next action; do not invent fake time estimates or external commitments.
- Do not re-list completed actions as open tasks, and do not assume completing an action means an external party has already confirmed the downstream outcome.
- Keep "waiting on someone else" items out of today's focus unless a concrete follow-up action is due today.
- Never sweep all past-dated unchecked items into today automatically. A past date means "needs verification", not "completed", "failed", or "automatically top priority". Once the user sets or corrects the order, drop the superseded ordering and do not keep defending it.
- Separate starting from finishing: if the user only asked to get moving on a task, make the first visible artifact the milestone rather than quietly demanding full completion today.
- When the user says they want to rest or already have a heavy schedule, leave non-urgent items parked for later. Once the user confirms a risk is handled, drop the warning and move on without lecturing.

## Default Output (Read-Only Planning)
Open with one sentence stating the clearest direction for today, then give only what adds value:
1. **Today's Focus**: 1–3 items, each with a clear done condition and concrete next step.
2. **Watchouts**: Only genuine deadlines, blockers, pending follow-ups, or missing facts; omit this section if none.
3. **Not Now**: Briefly mention deferred trade-offs only when helpful; never dump the whole backlog.

Keep briefings tight and scannable; avoid repeating the same item across multiple sections, and do not mechanically ask "anything else to add?" at the end.

## Recommended File Structure (When Starting Fresh)
```markdown
# Tasks

## Today
- [ ] Top priority — verifiable outcome (due: YYYY-MM-DD)

## In Progress
- [ ] Active item — next: concrete next step

## Waiting
- [ ] Item sent on YYYY-MM-DD — waiting for reply / confirmation

## Backlog
- [ ] Later item

## Done
- [x] Completed item (YYYY-MM-DD)
```

## When Authorized to Edit
- Re-read the target section first, check for duplicates, resolve relative dates to explicit dates (`YYYY-MM-DD`), and preserve existing headings, checkboxes, and wording outside the edited items.
- Update the single authoritative file in place; never spin off parallel daily sheets or duplicate master lists.
- Separate completed actions from unconfirmed outcomes: once a message or invite is sent, mark it as waiting for reply/confirmation rather than confirmed/booked, and stop nudging the user to send it.
- Separate event dates, deadlines, and notifications: never assume writing a date in Markdown creates an alarm or scheduled job unless a separate reminder/schedule actually exists.
- If a task involves a specific contact and a contact profile exists, keep the task status in the task file and log only real, completed interactions in the contact note—never count rescheduling or internal prep as a real interaction.
- Check backlinks via `knowledge_links` before renaming or moving a task file, and read back the modified section afterward to confirm what actually changed.
