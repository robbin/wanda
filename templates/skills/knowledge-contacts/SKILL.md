---
name: knowledge-contacts
description: Maintains one-note-per-person Markdown contact profiles inside KNOWLEDGE_ROOT when the user mentions a contact, searches people by city/industry/tag/recency, plans a trip to meet people, drafts an outreach message, or adds/updates contact interactions.
---
# Knowledge Contacts — Personal CRM in Markdown

Lightweight, single-source contact management using one Markdown file per person inside `<KNOWLEDGE_ROOT>`.

## Precedence & Vault Compatibility
- If `<KNOWLEDGE_ROOT>/AGENTS.md` or an existing vault skill (such as `crm` or a dedicated people directory) already defines contact directories, fields, or workflows, defer to the vault's own rules and skills instead of this template.
- Always read the relevant files before editing; never operate from memory alone or leave half-finished edits.
- Never copy contact profiles, phone numbers, emails, or interaction history into `MEMORY.md`.
- If a `.sync-conflict` or conflicted copy exists in the contacts folder, stop immediately and alert the user; never auto-merge or delete conflict files.

## Four-Way Separation of Information
Keep each kind of information in its proper place so contact files stay clean and trustworthy:

| Information Type | Where It Belongs | Rule |
| --- | --- | --- |
| Current intent to reconnect | Contact note (`tags` + optional `## Upcoming Outreach` section) | Use a tag such as `reconnect` and an optional note on why/what to discuss; remove the section once done or expired. Never add empty sections across all files. |
| Committed outreach or meetings | Authoritative task file (e.g. `Tasks.md`) | Only when the user has decided to act **and** has a clear timeframe (a date, "this weekend", "late next month"). Until the other person confirms, explicitly mark as `pending invite / pending confirmation`—never write as confirmed. Do not put `next_meeting` / `next_contact` fields in contact notes or build a second tracking spreadsheet. |
| Real interactions | Contact note `## Interactions` + `last_contact` | Log only contact that actually happened (in-person meeting, call, message, reply). Update `last_contact` to the most recent real interaction date. |
| Internal notes & background | Contact note `## About` / `## Context` | Unsent drafts, research, internal plans, or evaluations never go into `## Interactions` and never update `last_contact`. |

## Locate Before Creating
1. Call `knowledge_search` (and `knowledge_overview` if layout is unclear) to check existing contacts before creating a new note.
2. Reuse the existing contacts directory if present; otherwise default to `<KNOWLEDGE_ROOT>/Contacts/<Name>.md` (confirm on first creation).
3. Keep filenames space-free (replace spaces with hyphens, e.g. `Jane-Doe.md`); disambiguate identical names with company or role only after confirming if unclear.

## Recommended Contact Template
```markdown
---
name: Full Name
location: ''          # City; leave empty if unknown
industry: ''
company: ''
title: ''
relationship: ''      # friend / partner / colleague / community / etc.
source: ''            # How you met
phone: ''
email: ''
handle: ''            # Messaging / social handle
last_contact: ''      # YYYY-MM-DD of latest REAL interaction only
status: ''            # active / warm / inactive / dormant; leave empty if unknown
tags: []
---
# Full Name

## About
Brief verified background.

## Connections
- Connected with [[Other-Person]] (how they know each other)

## Interactions
- YYYY-MM-DD: Brief factual summary of what actually happened (newest first).
```

Include an optional `## Upcoming Outreach` section only when there is an active reason to reach out; omit it otherwise. Leave unknown fields empty `''`—never fabricate contact details or store credentials/tokens.

## Core Workflows
- **Search & lookup**: Search by filename/name, `location`, `industry`, `company`, `tags`, or `last_contact` recency (check local date via `date` before calculating elapsed days). Reply with a concise summary (role, key context, last touchpoint, open intent) rather than dumping the entire file.
- **Add / update contact**: Extract only facts stated by the user; read existing files before editing. When recording a relationship between two people, add bidirectional `[[wikilink]]` references in **both** contact files.
- **Interaction & `last_contact` rules**: Keep `## Interactions` in reverse chronological order (newest on top) without duplicating the same interaction. When backfilling older history, never let `last_contact` move backward. Sending a message or holding a call today counts; internal prep, reading notes, or drafting an unsent message does not.
- **Trip planning**: Clarify whether the trip is business, personal, or mixed; search contacts by `location` and active `reconnect` tags, and cross-check committed meetings in the task file without turning every local contact into a mandatory todo.
- **Drafting messages**: Read the contact note first so tone and references match real history; drafting is never sending.
- **Renaming / moving**: Run `knowledge_links` (`direction: "backlinks"`) before renaming or moving any contact file, and update non-archived references after user confirmation.
