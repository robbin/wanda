import { InlineKeyboard, type Context } from "grammy";
import { resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { SkillProposalService, MAX_SKILL_PROPOSALS_PER_TURN, skillProposalHasUnsafeControl, type SkillProposal, type SkillProposalResult } from "../bridge/skills/proposals.js";
import { formatSkillLedgerSummary, formatSkillLedgerDetails, formatSkillProposalDetails, formatSkillProposalSummary } from "../bridge/skills/proposal-format.js";
import { auditBotSkills, formatSkillAuditReport } from "../bridge/skills/audit.js";
import { readSkillUsage } from "../bridge/skills/usage.js";
import { listBotSkills, readBotSkill, skillDescription } from "../bridge/skills/skills.js";
import { isThreadNotFoundError, parseChatKey } from "./topics.js";
import type { BridgeEvent } from "../bridge/session/manager.js";
import { log, redactSecrets } from "../logger.js";
import { checkAbort, splitText, splitPlainText, renderTables } from "./formatter.js";
import { t, resolveLocale, cleanSkillFocus, skillDraftPrompt, skillUsePrompt, type Locale, type MessageKey } from "../i18n.js";
import { MEMORY_TTL, MENU_TTL, type SkillFlight, type TelegramUiHost } from "./ui-host.js";

interface SkillAction { chatKey: string; messageId: number; proposalId: string; digest: string; expires: number }
interface SkillShowAction { chatKey: string; messageId: number; proposalId: string; digest: string; expires: number }
interface SkillMenu { proposalIds: string[]; expires: number }
interface SkillNudgeAction { chatKey: string; sessionId: string; messageId: number; skillName?: string; expires: number }

const MAX_SKILL_ACTIONS = 128;
const MAX_SKILL_SHOW_ACTIONS = 256;
const MAX_SKILL_MENUS = 128;
const MAX_SKILL_HISTORY_ACTIONS = 128;
const MAX_SKILL_HISTORY_SHOW_ACTIONS = 256;

export interface SkillsUiDependencies {
  skillProposals: Pick<SkillProposalService, "list" | "show" | "approve" | "reject"> &
    Partial<Pick<SkillProposalService, "history" | "showHistory" | "rollback">>;
  auditBotSkills?: typeof auditBotSkills;
  readSkillUsage?: typeof readSkillUsage;
  listBotSkills?: typeof listBotSkills;
  readBotSkill?: typeof readBotSkill;
}

export function createSkillsUi(host: TelegramUiHost, deps: SkillsUiDependencies) {
  const { skillProposals } = deps;
  const skillNudgeActions = new Map<string, SkillNudgeAction>();
  const skillActions = new Map<string, SkillAction>();
  const skillShowActions = new Map<string, SkillShowAction>();
  const skillHistoryShowActions = new Map<string, { chatKey: string; messageId: number; entryId: string; expires: number }>();
  const skillHistoryActions = new Map<string, { chatKey: string; messageId: number; entryId: string; digest: string; expires: number }>();
  const skillMenus = new Map<string, SkillMenu>();
  const inFlightSkillSends = new Set<SkillFlight>();

  const isFlightLive = (flight: SkillFlight) =>
    !flight.invalidated && !flight.signal?.aborted && !host.shutdownSignal.aborted && !host.isTopicDeleted(flight.chatKey);
  const createFlight = (chatKey: string, signal?: AbortSignal): SkillFlight => {
    const flight: SkillFlight = { chatKey, invalidated: false, ...(signal ? { signal } : {}) };
    inFlightSkillSends.add(flight);
    return flight;
  };
  const releaseFlight = (flight: SkillFlight) => { inFlightSkillSends.delete(flight); };

  const prune = () => {
    const now = Date.now();
    for (const [token, action] of skillNudgeActions) if (action.expires <= now) skillNudgeActions.delete(token);
    for (const [token, action] of skillActions) if (action.expires <= now) skillActions.delete(token);
    for (const [token, action] of skillShowActions) if (action.expires <= now) skillShowActions.delete(token);
    for (const [token, action] of skillHistoryShowActions) if (action.expires <= now) skillHistoryShowActions.delete(token);
    for (const [token, action] of skillHistoryActions) if (action.expires <= now) skillHistoryActions.delete(token);
    for (const [chatKey, menu] of skillMenus) if (menu.expires <= now) skillMenus.delete(chatKey);
  };
  const clearChat = (chatKey: string) => {
    for (const [token, action] of skillNudgeActions) if (action.chatKey === chatKey) skillNudgeActions.delete(token);
    for (const entry of inFlightSkillSends) if (entry.chatKey === chatKey) entry.invalidated = true;
    for (const [token, action] of skillActions) if (action.chatKey === chatKey) skillActions.delete(token);
    for (const [token, action] of skillShowActions) if (action.chatKey === chatKey) skillShowActions.delete(token);
    for (const [token, action] of skillHistoryShowActions) if (action.chatKey === chatKey) skillHistoryShowActions.delete(token);
    for (const [token, action] of skillHistoryActions) if (action.chatKey === chatKey) skillHistoryActions.delete(token);
    skillMenus.delete(chatKey);
  };
  const clearNudges = () => {
    for (const action of skillNudgeActions.values()) host.deliver(() => host.removeProviderButtons(action.chatKey, action.messageId));
    skillNudgeActions.clear();
  };

  const skillProposalErrorKey = (result: Extract<SkillProposalResult, { kind: "error" }>): MessageKey => {
    const keys: Record<string, MessageKey> = {
      busy: "skillProposalBusy", state_invalid: "skillProposalReadOnly", state_budget: "skillProposalReadOnly",
      digest_mismatch: "skillProposalFingerprint", conflict: "skillProposalConflict", expired: "skillProposalExpired",
      not_pending: "skillProposalExpired", missing: "skillProposalMissing", approval_uncertain: "skillProposalUncertain",
    };
    if (result.readOnly || result.error === "state_invalid") log("skill_proposal_state_invalid");
    return keys[result.error] ?? "skillProposalFailed";
  };
  const skillLedgerErrorKey = (result: Extract<SkillProposalResult, { kind: "error" }>): MessageKey => {
    const keys: Record<string, MessageKey> = {
      missing: "skillLedgerMissing", conflict: "skillLedgerConflict", digest_mismatch: "skillLedgerFingerprint",
      busy: "skillProposalBusy", state_invalid: "skillLedgerReadOnly", state_budget: "skillLedgerReadOnly",
      approval_uncertain: "skillLedgerUncertain",
    };
    if (result.readOnly || result.error === "state_invalid") log("skill_ledger_state_invalid");
    return keys[result.error] ?? "skillLedgerFailed";
  };
  const sendSkillChunks = async (flight: SkillFlight, text: string, keyboard?: InlineKeyboard) => {
    let messageId: number | undefined;
    const chunks = splitPlainText(redactSecrets(text));
    for (let i = 0; i < chunks.length; i++) {
      if (!isFlightLive(flight)) return undefined;
      messageId = (await host.send(flight.chatKey, chunks[i]!, i === chunks.length - 1 ? keyboard : undefined, flight.signal)).message_id;
    }
    return isFlightLive(flight) ? messageId : undefined;
  };
  const resolveSkillId = (chatKey: string, raw: string): string => {
    if (!/^#?[1-9]\d*$/.test(raw)) return raw;
    const menu = skillMenus.get(chatKey);
    if (!menu || menu.expires <= Date.now()) return raw;
    return menu.proposalIds[Number(raw.replace(/^#/, "")) - 1] ?? raw;
  };
  const sendSkillDetail = async (
    chatKey: string, locale: Locale, p: SkillProposal, readOnly: boolean,
    parentFlight?: SkillFlight,
  ) => {
    const flight = parentFlight ?? { chatKey, invalidated: false };
    if (!parentFlight) inFlightSkillSends.add(flight);
    try {
      if (!isFlightLive(flight)) return;
      if (readOnly) log("skill_proposal_state_invalid");
      const actionable = p.status === "pending" && Date.parse(p.expiresAt) > Date.now() && !readOnly && !skillProposalHasUnsafeControl(p);
      // Store already validates and scans all material; show the ENTIRE proposal verbatim, split
      // across plain-text chunks without rewriting Markdown. The button binds only after all sends succeed.
      const details = formatSkillProposalDetails(p, locale, { commandPrefix: "/skills", telegramHint: true, actionable });
      prune();
      let token: string; do { token = randomBytes(8).toString("hex"); } while (skillActions.has(token));
      const keyboard = actionable ? new InlineKeyboard().text(t(locale, "skillProposalApproveButton"), "sp:a:" + token).text(t(locale, "reviewRejectButton"), "sp:r:" + token) : undefined;
      const messageId = await sendSkillChunks(flight, (readOnly ? t(locale, "skillProposalReadOnly") + "\n\n" : "") + details, keyboard);
      if (messageId !== undefined && actionable && isFlightLive(flight)) {
        prune(); if (skillActions.size >= MAX_SKILL_ACTIONS) skillActions.delete(skillActions.keys().next().value!);
        skillActions.set(token, { chatKey, messageId, proposalId: p.proposalId, digest: p.digest, expires: Date.now() + MENU_TTL });
      }
    } finally { if (!parentFlight) inFlightSkillSends.delete(flight); }
  };
  const sendSkillList = async (
    chatKey: string, locale: Locale, proposals: SkillProposal[], header: string, footer: string, readOnly: boolean,
    parentFlight?: { chatKey: string; invalidated: boolean },
  ) => {
    const flight = parentFlight ?? { chatKey, invalidated: false };
    if (!parentFlight) inFlightSkillSends.add(flight);
    try {
      if (!isFlightLive(flight)) return;
      if (readOnly) log("skill_proposal_state_invalid");
      const shown = proposals.slice(0, 20);
      prune();
      const pendingTokens: Array<{ token: string; proposalId: string; digest: string }> = [];
      const keyboard = shown.length ? new InlineKeyboard() : undefined;
      shown.forEach((p, index) => {
        let token: string; do { token = randomBytes(8).toString("hex"); } while (skillShowActions.has(token) || pendingTokens.some(item => item.token === token));
        pendingTokens.push({ token, proposalId: p.proposalId, digest: p.digest });
        keyboard!.text(t(locale, "reviewShowButton", { number: index + 1 }), "sp:s:" + token);
        if (index % 2 === 1 && index < shown.length - 1) keyboard!.row();
      });
      const text = [
        readOnly ? t(locale, "skillProposalReadOnly") : "",
        header,
        ...shown.map((p, index) => formatSkillProposalSummary(p, index, locale)),
        proposals.length > shown.length ? t(locale, "skillProposalsListTruncated", { count: proposals.length - shown.length }) : "",
        shown.length ? footer : "",
      ].filter(Boolean).join("\n\n");
      const messageId = await sendSkillChunks(flight, text, keyboard);
      if (messageId === undefined || !isFlightLive(flight)) return;
      prune();
      if (!shown.length) { skillMenus.delete(chatKey); return; }
      const expires = Date.now() + MENU_TTL;
      for (const item of pendingTokens) {
        if (skillShowActions.size >= MAX_SKILL_SHOW_ACTIONS) skillShowActions.delete(skillShowActions.keys().next().value!);
        skillShowActions.set(item.token, { chatKey, messageId, proposalId: item.proposalId, digest: item.digest, expires });
      }
      skillMenus.delete(chatKey);
      while (skillMenus.size >= MAX_SKILL_MENUS) skillMenus.delete(skillMenus.keys().next().value!);
      skillMenus.set(chatKey, { proposalIds: shown.map(p => p.proposalId), expires });
    } finally { if (!parentFlight) inFlightSkillSends.delete(flight); }
  };
  const sendSkillProposals = async (chatKey: string, ids: string[], truncated: number, signal?: AbortSignal, parentFlight?: SkillFlight) => {
    const flight = parentFlight ?? { chatKey, invalidated: false, signal };
    flight.signal ??= signal;
    if (!parentFlight) inFlightSkillSends.add(flight);
    try {
      // locale() may allocate a runtime: never touch it after deletion/abort, even for empty IDs.
      if (!isFlightLive(flight) || (!ids.length && !truncated)) return;
      const locale = resolveLocale(undefined, host.config.locale ?? "auto", host.manager.locale(chatKey));
      const unique = [...new Set(ids)].filter(id => /^[a-f0-9]{64}$/.test(id));
      for (const id of unique.slice(0, MAX_SKILL_PROPOSALS_PER_TURN)) {
        if (signal) checkAbort(signal);
        if (!isFlightLive(flight)) return;
        // Only exact protected-store records can become cards; model text never supplies material.
        const result = skillProposals.show(id);
        if (result.kind === "error") { await host.send(chatKey, t(locale, skillProposalErrorKey(result)), undefined, signal); continue; }
        if (result.proposal?.proposalId !== id || result.proposal.status !== "pending") continue;
        await sendSkillDetail(chatKey, locale, result.proposal, !!result.readOnly, flight);
      }
      const count = truncated + Math.max(0, unique.length - MAX_SKILL_PROPOSALS_PER_TURN);
      if (count && isFlightLive(flight)) await host.send(chatKey, t(locale, "skillProposalsTruncated", { count }), undefined, signal);
    } finally { if (!parentFlight) inFlightSkillSends.delete(flight); }
  };

  const handleNudgeEvent = (e: Extract<BridgeEvent, { kind: "skill-nudge" }>) => {
    const final = host.getFinalJob(e.chatKey) ?? Promise.resolve();
    host.deliver(async () => {
      const flight: SkillFlight = { chatKey: e.chatKey, invalidated: false };
      inFlightSkillSends.add(flight);
      const live = () => isFlightLive(flight) && host.manager.snapshot(e.chatKey).loaded &&
        host.manager.snapshot(e.chatKey).state.activeSessionId === e.sessionId;
      try {
        await final;
        await host.ordered(e.chatKey, async () => {
          if (!live()) return;
          prune();
          let token: string;
          do { token = randomBytes(8).toString("hex"); } while (skillNudgeActions.has(token));
          const text = host.tr(e.chatKey, e.reason === "skill_friction" ? "skillNudgeFriction" :
            e.reason === "complex_recovery" ? "skillNudgeRecovery" : "skillNudgeWorkflow",
            { name: e.skillName ?? "", completed: e.completedTools, failed: e.failedTools });
          const keyboard = new InlineKeyboard().text(host.tr(e.chatKey, e.skillName ? "skillNudgeRevise" : "skillNudgeDraft"), "sn:d:" + token)
            .text(host.tr(e.chatKey, "skillNudgeDismiss"), "sn:x:" + token);
          const message = await host.send(e.chatKey, text, keyboard);
          if (!live()) {
            // Even an invalidated in-flight card must not leave actionable buttons.
            try { await host.bot.api.editMessageReplyMarkup(parseChatKey(e.chatKey).chatId, message.message_id, { reply_markup: { inline_keyboard: [] } }); }
            catch (error) { host.deliveryError(error); }
            return;
          }
          prune();
          if (skillNudgeActions.size >= 64) skillNudgeActions.delete(skillNudgeActions.keys().next().value!);
          skillNudgeActions.set(token, { chatKey: e.chatKey, sessionId: e.sessionId, messageId: message.message_id,
            skillName: e.skillName, expires: Date.now() + MEMORY_TTL });
        });
      } finally { inFlightSkillSends.delete(flight); }
    });
  };

  const registerCommand = () => {
    host.bot.command("skills", host.safe(async ctx => {
      const name = host.argument(ctx), options = host.manager.memoryOptions(), chatKey = host.key(ctx);
      const parts = name.split(/\s+/).filter(Boolean), proposalAction = parts[0]?.toLowerCase();
      if (proposalAction === "audit") {
        if (parts.length !== 1) { await host.reply(ctx, host.ct(ctx, "skillAuditUsage")); return; }
        const locale = resolveLocale(ctx.from?.language_code, host.config.locale ?? "auto", host.manager.locale(chatKey));
        const report = (deps.auditBotSkills ?? auditBotSkills)(options);
        const flight: SkillFlight = { chatKey, invalidated: false };
        inFlightSkillSends.add(flight);
        try { await sendSkillChunks(flight, formatSkillAuditReport(report, locale)); }
        finally { inFlightSkillSends.delete(flight); }
        return;
      }
      if (proposalAction === "history" || proposalAction === "rollback") {
        // Purely local: never flush inbound input, start ACP or persist session state.
        if (!(proposalAction === "history" && parts.length <= 2 || proposalAction === "rollback" && (parts.length === 2 || parts.length === 3))) {
          await host.reply(ctx, host.ct(ctx, "skillProposalsUsage")); return;
        }
        const result = proposalAction === "history" ? skillProposals.history?.(parts[1], 11) : skillProposals.rollback?.(parts[1]!, parts[2] ?? "");
        if (!result) { await host.reply(ctx, host.ct(ctx, "skillLedgerFailed")); return; }
        if (result.kind === "error") { await host.reply(ctx, host.ct(ctx, skillLedgerErrorKey(result))); return; }
        if (proposalAction === "rollback") { await host.reply(ctx, host.ct(ctx, "skillRollbackDone")); return; }
        const locale = resolveLocale(ctx.from?.language_code, host.config.locale ?? "auto", host.manager.locale(chatKey));
        const flight = { chatKey, invalidated: false };
        inFlightSkillSends.add(flight);
        try {
          if (result.readOnly) log("skill_ledger_state_invalid");
          prune();
          const entries = result.entries ?? [], shown = entries.slice(0, 10);
          const pending: Array<{ token: string; entryId: string }> = [];
          const keyboard = shown.length ? new InlineKeyboard() : undefined;
          shown.forEach((entry, index) => {
            let token: string; do { token = randomBytes(8).toString("hex"); } while (skillHistoryShowActions.has(token) || pending.some(item => item.token === token));
            pending.push({ token, entryId: entry.entryId });
            keyboard!.text(t(locale, "reviewShowButton", { number: index + 1 }), "sh:s:" + token);
            if (index % 2 === 1 && index < shown.length - 1) keyboard!.row();
          });
          const text = [result.readOnly ? t(locale, "skillLedgerReadOnly") : "",
            t(locale, shown.length ? "skillHistoryTitle" : "skillHistoryEmpty"),
            ...shown.map((entry, index) => formatSkillLedgerSummary(entry, index, locale)),
            entries.length > 10 ? t(locale, "skillHistoryTruncated") : "", shown.length ? t(locale, "skillHistoryHint") : ""].filter(Boolean).join("\n\n");
          const messageId = await sendSkillChunks(flight, text, keyboard);
          if (messageId === undefined || !isFlightLive(flight)) return;
          prune();
          for (const item of pending) {
            if (skillHistoryShowActions.size >= MAX_SKILL_HISTORY_SHOW_ACTIONS) skillHistoryShowActions.delete(skillHistoryShowActions.keys().next().value!);
            skillHistoryShowActions.set(item.token, { chatKey, messageId, entryId: item.entryId, expires: Date.now() + MENU_TTL });
          }
        } finally { inFlightSkillSends.delete(flight); }
        return;
      }
      if (proposalAction && ["proposals", "show", "approve", "reject"].includes(proposalAction)) {
        if (!(proposalAction === "proposals" && parts.length === 1 || proposalAction === "show" && parts.length === 2 ||
          proposalAction === "approve" && (parts.length === 2 || parts.length === 3) || proposalAction === "reject" && parts.length === 2)) {
          await host.reply(ctx, host.ct(ctx, "skillProposalsUsage")); return;
        }
        const locale = resolveLocale(ctx.from?.language_code, host.config.locale ?? "auto", host.manager.locale(chatKey));
        const id = parts[1] ?? "";
        const result = proposalAction === "proposals" ? skillProposals.list() :
          proposalAction === "show" ? skillProposals.show(resolveSkillId(chatKey, id)) :
          proposalAction === "approve" ? skillProposals.approve(id, parts[2] ?? "") : skillProposals.reject(id);
        if (result.kind === "error") { await host.reply(ctx, host.ct(ctx, skillProposalErrorKey(result))); return; }
        if (proposalAction === "proposals") {
          const proposals = result.proposals ?? [];
          await sendSkillList(chatKey, locale, proposals, t(locale, proposals.length ? "skillProposalsTitle" : "skillProposalsEmpty"),
            t(locale, "skillProposalsHint"), !!result.readOnly);
        } else if (proposalAction === "show") {
          if (result.proposal) await sendSkillDetail(chatKey, locale, result.proposal, !!result.readOnly);
        } else await host.reply(ctx, host.ct(ctx, proposalAction === "approve" ? "skillProposalApproved" : "skillProposalRejected"));
        return;
      }
      const action = /^(draft|use)(?:\s+([\s\S]*))?$/.exec(name);
      if (action) {
        const locale = resolveLocale(ctx.from?.language_code, host.config.locale ?? "auto", host.manager.locale(chatKey));
        if (action[1] === "draft") {
          const snapshot = host.manager.snapshot(chatKey), sessionId = snapshot.state.activeSessionId;
          if (!sessionId || (snapshot.state.activeSessionBackend ?? "agy") !== host.manager.backendKind() ||
            (snapshot.state.activeSessionProvider ?? "subscription") !== host.manager.activeProvider()) {
            await host.reply(ctx, host.ct(ctx, "skillDraftNoSession")); return;
          }
          if (snapshot.turn) { await host.reply(ctx, host.ct(ctx, "skillDraftBusy")); return; }
          host.manager.setLocale(chatKey, locale);
          const focus = cleanSkillFocus(action[2] ?? "");
          host.manager.userInput(chatKey); await host.flushInbound(chatKey);
          const result = await host.manager.promptSkillDraft(chatKey, sessionId,
            skillDraftPrompt(locale, resolve(options.defaultCwd, ".agents", "skills"), focus),
            "/skills draft" + (focus ? " " + focus : ""));
          if (result !== "started") await host.reply(ctx, host.ct(ctx, result === "busy" ? "skillDraftBusy" : "skillDraftNoSession"));
          return;
        }
        const args = /^(\S+)(?:\s+([\s\S]*))?$/.exec((action[2] ?? "").trim());
        if (!args) { await host.reply(ctx, host.ct(ctx, "skillUseUsage")); return; }
        const result = await (deps.readBotSkill ?? readBotSkill)(options, args[1]!);
        if (result.kind !== "ok") {
          await host.reply(ctx, host.ct(ctx, result.kind === "invalid-name" ? "skillInvalidName" : result.kind === "missing" ? "skillMissing" : "skillSkipped")); return;
        }
        const task = args[2];
        host.manager.setLocale(chatKey, locale);
        host.manager.userInput(chatKey); await host.flushInbound(chatKey);
        await host.manager.prompt(chatKey, skillUsePrompt(locale, result.filePath, task),
          "/skills use " + result.name + (task ? " " + task : ""), result.name);
        return;
      }
      // Listing/detail remain entirely local: no input flush, state write or recovery invalidation.
      if (!name) {
        const result = await (deps.listBotSkills ?? listBotSkills)(options);
        const usage = (deps.readSkillUsage ?? readSkillUsage)(options);
        const showSource = !!options.knowledgeRoot && result.skills.some(skill => skill.source === "knowledge");
        const entries = result.skills.map(skill => {
          const record = Object.hasOwn(usage.store.skills, skill.name) ? usage.store.skills[skill.name] : undefined;
          const activity = usage.kind === "degraded" ? "" : "\n" + (record
            ? host.ct(ctx, "skillUsage", { uses: record.uses, date: record.lastUsedAt.slice(0, 10), failures: record.turnFailures })
            : host.ct(ctx, "skillUnused"));
          const flags = [skill.invalidFrontmatter ? host.ct(ctx, "skillsInvalidFrontmatter") : "",
            skill.nameMismatch ? host.ct(ctx, "skillsNameMismatch") : "", skill.skipped ? host.ct(ctx, "skillsSkipped") : ""].filter(Boolean);
          return host.ct(ctx, "skillsHeader", { name: skill.name + (showSource ? ` [${skill.source}]` : ""), bytes: skill.bytes, subdirs: skill.subdirs.join(", ") || host.ct(ctx, "none") }) +
            "\n" + (skillDescription(skill.description) || host.ct(ctx, "skillsNoDescription")) + (flags.length ? "\n[" + flags.join("; ") + "]" : "") + activity;
        });
        await host.reply(ctx, [host.ct(ctx, entries.length ? (showSource ? "skillsCombinedTitle" : "skillsTitle") : "skillsEmpty"), ...entries,
          ...(result.truncatedList ? [host.ct(ctx, "skillsListTruncated")] : []), host.ct(ctx, "skillsHint")].join("\n\n"));
        return;
      }
      const result = await (deps.readBotSkill ?? readBotSkill)(options, name);
      if (result.kind !== "ok") {
        await host.reply(ctx, host.ct(ctx, result.kind === "invalid-name" ? "skillInvalidName" : result.kind === "missing" ? "skillMissing" : "skillSkipped")); return;
      }
      await host.reply(ctx, host.ct(ctx, "skillsHeader", { name: result.name + (options.knowledgeRoot && result.source === "knowledge" ? " [knowledge]" : ""), bytes: result.bytes, subdirs: result.subdirs.join(", ") || host.ct(ctx, "none") }) +
        (result.truncated ? "\n" + host.ct(ctx, "skillTruncated") : ""));
      for (const chunk of splitText(renderTables(redactSecrets(result.text || host.ct(ctx, "skillEmpty")))))
        await host.sendFormatted(chunk, (body, mode) => host.sendText(host.key(ctx), body, { parse_mode: mode }));
    }));
  };

  const handleCallback = (ctx: Context, data: string, chatKey: string, ack: (text: string) => Promise<unknown>): Promise<void> | undefined => {
    const nudge = /^sn:([dx]):([a-f0-9]{16})$/.exec(data);
    if (nudge) return (async () => {
      const token = nudge[2]!, action = skillNudgeActions.get(token);
      prune();
      if (!action || action.chatKey !== chatKey || action.messageId !== ctx.callbackQuery!.message?.message_id) {
        await ack(host.ct(ctx, "skillNudgeExpired")); return;
      }
      skillNudgeActions.delete(token); // Consume both choices synchronously before any await.
      try { await host.bot.api.editMessageReplyMarkup(parseChatKey(chatKey).chatId, action.messageId, { reply_markup: { inline_keyboard: [] } }); }
      catch (error) { host.deliveryError(error); if (isThreadNotFoundError(error)) return; }
      const live = () => {
        const { state } = host.manager.snapshot(chatKey);
        return !host.shutdownSignal.aborted && !host.isTopicDeleted(chatKey) && action.expires > Date.now() &&
          state.activeSessionId === action.sessionId && (state.activeSessionBackend ?? "agy") === host.manager.backendKind() &&
          (state.activeSessionProvider ?? "subscription") === host.manager.activeProvider();
      };
      if (!live()) { await ack(host.ct(ctx, "skillNudgeExpired")); return; }
      if (nudge[1] === "x") { await ack(host.ct(ctx, "skillNudgeDismissed")); return; }
      if (host.manager.snapshot(chatKey).turn) { await ack(host.ct(ctx, "skillDraftBusy")); return; }
      await ack(host.ct(ctx, "skillNudgeRequested"));
      if (!live()) return;
      host.manager.userInput(chatKey); await host.flushInbound(chatKey);
      if (!live()) { await host.reply(ctx, host.ct(ctx, "skillNudgeExpired")); return; }
      const locale = resolveLocale(ctx.from?.language_code, host.config.locale ?? "auto", host.manager.locale(chatKey));
      const focus = action.skillName ? t(locale, "skillNudgeFocus", { name: action.skillName }) : "";
      const result = await host.manager.promptSkillDraft(chatKey, action.sessionId,
        skillDraftPrompt(locale, resolve(host.manager.memoryOptions().defaultCwd, ".agents", "skills"), focus),
        "/skills draft" + (focus ? " " + focus : ""));
      if (result !== "started" && !host.isTopicDeleted(chatKey))
        await host.reply(ctx, host.ct(ctx, result === "busy" ? "skillDraftBusy" : "skillNudgeExpired"));
    })();
    if (data.startsWith("sn:")) return (async () => { await ack(host.ct(ctx, "skillNudgeExpired")); })();
    const historyShow = /^sh:s:([a-f0-9]{16})$/.exec(data);
    if (historyShow) return (async () => {
      prune(); const token = historyShow[1]!, action = skillHistoryShowActions.get(token);
      if (!action || action.chatKey !== chatKey || action.messageId !== ctx.callbackQuery!.message?.message_id) { await ack(host.ct(ctx, "skillLedgerExpired")); return; }
      skillHistoryShowActions.delete(token);
      const result = skillProposals.showHistory?.(action.entryId);
      if (!result || result.kind === "error") { await ack(host.ct(ctx, result ? skillLedgerErrorKey(result) : "skillLedgerFailed")); return; }
      const entry = result.entry;
      if (!entry || entry.entryId !== action.entryId) { await ack(host.ct(ctx, "skillLedgerMissing")); return; }
      const locale = resolveLocale(ctx.from?.language_code, host.config.locale ?? "auto", host.manager.locale(chatKey));
      const flight = { chatKey, invalidated: false };
      inFlightSkillSends.add(flight);
      try {
        if (result.readOnly) log("skill_ledger_state_invalid");
        const actionable = !!entry.canRollback && !result.readOnly;
        const details = formatSkillLedgerDetails(entry, locale, { commandPrefix: "/skills", telegramHint: true, actionable });
        let decisionToken: string; do { decisionToken = randomBytes(8).toString("hex"); } while (skillHistoryActions.has(decisionToken));
        const keyboard = actionable ? new InlineKeyboard().text(t(locale, "skillRollbackButton"), "sh:r:" + decisionToken) : undefined;
        await ack(t(locale, "reviewOpened"));
        const messageId = await sendSkillChunks(flight, (result.readOnly ? t(locale, "skillLedgerReadOnly") + "\n\n" : "") + details, keyboard);
        if (messageId !== undefined && actionable && isFlightLive(flight)) {
          prune();
          if (skillHistoryActions.size >= MAX_SKILL_HISTORY_ACTIONS) skillHistoryActions.delete(skillHistoryActions.keys().next().value!);
          skillHistoryActions.set(decisionToken, { chatKey, messageId, entryId: entry.entryId, digest: entry.digest, expires: Date.now() + MENU_TTL });
        }
      } finally { inFlightSkillSends.delete(flight); }
    })();
    const historyRollback = /^sh:r:([a-f0-9]{16})$/.exec(data);
    if (historyRollback) return (async () => {
      prune(); const token = historyRollback[1]!, action = skillHistoryActions.get(token);
      if (!action || action.chatKey !== chatKey || action.messageId !== ctx.callbackQuery!.message?.message_id) { await ack(host.ct(ctx, "skillLedgerExpired")); return; }
      skillHistoryActions.delete(token); // Atomic one-shot consumption before any await or disk mutation.
      const result = skillProposals.rollback?.(action.entryId, action.digest);
      const receipt = host.ct(ctx, !result ? "skillLedgerFailed" : result.kind === "error" ? skillLedgerErrorKey(result) : "skillRollbackDone");
      try {
        // Leave room for the receipt even when the original detail fills a chunk.
        const original = ctx.callbackQuery!.message;
        const text = original && "text" in original ? original.text ?? "" : "";
        const prefix = splitPlainText(redactSecrets(text), 4096 - receipt.length - 4)[0] ?? "";
        const updated = prefix + (prefix.length < text.length ? "…" : "") + "\n\n" + receipt;
        await host.editText(chatKey, action.messageId, updated, { reply_markup: { inline_keyboard: [] } });
      } catch (error) { host.deliveryError(error); await host.reply(ctx, receipt); }
      await ack(receipt.slice(0, 200));
    })();
    if (data.startsWith("sh:")) return (async () => { await ack(host.ct(ctx, "skillLedgerExpired")); })();
    const skillShow = /^sp:s:([a-f0-9]{16})$/.exec(data);
    if (skillShow) return (async () => {
      prune(); const token = skillShow[1]!, action = skillShowActions.get(token);
      if (!action || action.chatKey !== chatKey || action.messageId !== ctx.callbackQuery!.message?.message_id) { await ack(host.ct(ctx, "skillProposalExpired")); return; }
      skillShowActions.delete(token); // Every sp action is one-shot, including opening a stored revision.
      const flight = { chatKey, invalidated: false };
      inFlightSkillSends.add(flight);
      try {
        // Serialize edits and re-check live tokens: concurrent clicks may carry stale keyboards.
        // Remove consumed buttons even when loading or digest validation subsequently fails.
        try {
          await host.ordered(chatKey, async () => {
            if (!isFlightLive(flight)) return;
            const rows = (ctx.callbackQuery!.message?.reply_markup?.inline_keyboard ?? []).map(row => row.filter(button => {
              if (!("callback_data" in button)) return true;
              const match = /^sp:s:([a-f0-9]{16})$/.exec(button.callback_data);
              if (!match) return true;
              const remaining = skillShowActions.get(match[1]!);
              return !!remaining && remaining.chatKey === chatKey && remaining.messageId === action.messageId && remaining.expires > Date.now();
            })).filter(row => row.length);
            await host.bot.api.editMessageReplyMarkup(parseChatKey(chatKey).chatId, action.messageId, { reply_markup: { inline_keyboard: rows } });
          });
        } catch (error) { host.deliveryError(error); }
        if (!isFlightLive(flight)) return;
        const locale = resolveLocale(ctx.from?.language_code, host.config.locale ?? "auto", host.manager.locale(chatKey));
        const result = skillProposals.show(action.proposalId);
        if (result.kind === "error") {
          const message = t(locale, skillProposalErrorKey(result));
          await ack(message); if (isFlightLive(flight)) await host.reply(ctx, message); return;
        }
        if (result.proposal?.proposalId !== action.proposalId || result.proposal.digest !== action.digest) {
          await ack(t(locale, "skillProposalFingerprint")); return;
        }
        await ack(t(locale, "reviewOpened"));
        if (!isFlightLive(flight)) return;
        await sendSkillDetail(chatKey, locale, result.proposal, !!result.readOnly, flight);
      } finally { inFlightSkillSends.delete(flight); }
    })();
    const skillApproval = /^sp:([ar]):([a-f0-9]{16})$/.exec(data);
    if (skillApproval) return (async () => {
      prune(); const token = skillApproval[2]!, action = skillActions.get(token);
      if (!action || action.chatKey !== chatKey || action.messageId !== ctx.callbackQuery!.message?.message_id) { await ack(host.ct(ctx, "skillProposalExpired")); return; }
      skillActions.delete(token); // Consume both choices before any await; full digest stays server-side.
      const result = skillApproval[1] === "a" ? skillProposals.approve(action.proposalId, action.digest) : skillProposals.reject(action.proposalId, action.digest);
      try { await host.bot.api.editMessageReplyMarkup(parseChatKey(chatKey).chatId, action.messageId, { reply_markup: { inline_keyboard: [] } }); }
      catch (error) { host.deliveryError(error); }
      await ack(host.ct(ctx, result.kind === "ok" ? "approvalSubmitted" : "skillProposalExpired"));
      await host.reply(ctx, host.ct(ctx, result.kind === "error" ? skillProposalErrorKey(result) : skillApproval[1] === "a" ? "skillProposalApproved" : "skillProposalRejected"));
    })();
    if (data.startsWith("sp:")) return (async () => { await ack(host.ct(ctx, "skillProposalExpired")); })();
    return undefined;
  };

  const dispose = () => {
    skillNudgeActions.clear(); skillActions.clear(); skillShowActions.clear();
    skillHistoryActions.clear(); skillHistoryShowActions.clear(); skillMenus.clear();
    for (const entry of inFlightSkillSends) entry.invalidated = true;
    inFlightSkillSends.clear();
  };

  return {
    registerCommand, handleCallback, handleNudgeEvent, sendSkillProposals,
    createFlight, releaseFlight, isFlightLive, clearNudges, prune, clearChat, dispose,
    inFlightCount: () => inFlightSkillSends.size,
  };
}
