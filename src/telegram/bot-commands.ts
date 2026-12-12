import { basename } from "node:path";
import { InlineKeyboard, type Context } from "grammy";
import type { AccountRateLimits } from "../backend/types.js";
import { formatUsageResult, type UsageResult } from "../backend/agy/usage.js";
import { searchHistory } from "../bridge/memory/history.js";
import { knowledgeCapture, type KnowledgeCaptureInput } from "../bridge/knowledge/capture.js";
import { loadLongTermMemory, MAX_MEMORY_BYTES } from "../bridge/memory/memory.js";
import { parseOutboundRequest } from "../bridge/outbound-files.js";
import { formatHistoryCards } from "./history-ui.js";
import { listBotSkills, readBotSkill, skillDescription, SKILL_MANAGER_NAME } from "../bridge/skills/skills.js";
import type { FrontendProvider } from "../bridge/state-store.js";
import { backendMessageKeys, commands, help, resolveLocale, type Locale, type MessageKey } from "../i18n.js";
import { log, redact, redactSecrets } from "../logger.js";
import type { BotMemoryAction, BotMenu, BotSessionMenu } from "./bot-events.js";
import type { BotServices } from "./bot.js";
import type { createCronUi } from "./cron-ui.js";
import { formatContextUsage, renderTables, splitText, telegramError, type telegramRetry as retryFn } from "./formatter.js";
import type { ProgressRenderer } from "./progress-renderer.js";
import { parseProviderArgument, type ProviderActionKind, type ProviderActions } from "./provider-actions.js";
import type { createReviewUi } from "./review-ui.js";
import type { createSkillsUi } from "./skills-ui.js";
import { encodeChatKey, isThreadNotFoundError, parseChatKey, sanitizeTopicName } from "./topics.js";
import { MENU_TTL, type SkillFlight, type TelegramUiHost } from "./ui-host.js";
import { readWandaVersion } from "../version.js";

export interface BotCommandsDeps {
  host: TelegramUiHost;
  backend: () => { version: string; pid?: number; connected: boolean };
  services: BotServices;
  getProviderEpoch: () => number;
  providerName: (chatKey: string, provider?: FrontendProvider) => string;
  clearProviderCards: (chatKey?: string) => void;
  providerCard: (chatKey: string, text: string, kinds: ProviderActionKind[], live: () => boolean, revision?: number) => Promise<void>;
  providerActions: ProviderActions;
  sharedUsage: () => Promise<UsageResult>;
  menus: Map<string, BotMenu>;
  sessionMenus: Map<string, BotSessionMenu>;
  memoryActions: Map<string, BotMemoryAction>;
  renderers: Map<string, { chatKey: string; renderer: ProgressRenderer; skillFlight: SkillFlight }>;
  chatActivity: Map<string, number>;
  finalJobs: Map<string, Promise<void>>;
  batcher: { clearChat(chatKey: string): void; drop(chatKey: string): boolean };
  cronUi: ReturnType<typeof createCronUi>;
  reviewUi: ReturnType<typeof createReviewUi>;
  skillsUi: ReturnType<typeof createSkillsUi>;
  telegramRetry: typeof retryFn;
}

export function registerBotCommands(deps: BotCommandsDeps) {
  const wandaVersion = readWandaVersion();
  const {
    host, backend, services, getProviderEpoch, providerName, clearProviderCards,
    providerCard, providerActions, sharedUsage, menus, sessionMenus, memoryActions,
    renderers, chatActivity, finalJobs, batcher, cronUi, reviewUi, skillsUi, telegramRetry,
  } = deps;
  const {
    bot, config, manager, shutdownSignal, isTopicDeleted, markTopicDeleted,
    key, tr, ct, argument, safe, reply, send, sendText, sendFormatted, sendFiles,
    assertTopicOpen, deliveryError, removeProviderButtons, flushInbound,
  } = host;

  const resolveSkillCommand = async (raw: string) => {
    const lowered = raw.toLowerCase(), options = manager.memoryOptions();
    const candidates = lowered.includes("_") ? [lowered, lowered.replace(/_/g, "-")] : [lowered];
    for (const candidate of candidates) {
      const result = await (services.readBotSkill ?? readBotSkill)(options, candidate);
      if (result.kind === "ok") return result;
    }
    return undefined;
  };

  const buildMenuCommands = async (locale: Locale) => {
    const base = commands(locale), seen = new Set(["footer", ...base.map(c => c.command)]);
    const listing = await (services.listBotSkills ?? listBotSkills)(manager.memoryOptions());
    for (const skill of listing.skills) {
      if (skill.skipped || skill.name === SKILL_MANAGER_NAME || base.length >= 100) continue;
      const command = skill.name.replace(/-/g, "_");
      if (!/^[a-z0-9_]{1,32}$/.test(command) || seen.has(command)) continue;
      seen.add(command);
      const prefix = skill.source === "knowledge"
        ? (locale === "zh" ? "[知识库] " : "[knowledge] ") : (locale === "zh" ? "[技能] " : "[skill] ");
      const summaryText = skillDescription(skill.description) || skill.name;
      base.push({ command, description: Array.from(prefix + summaryText).slice(0, 250).join("") });
    }
    return base;
  };

  const summary = (chatKey: string) => {
    assertTopicOpen(chatKey);
    const s = manager.snapshot(chatKey);
    const st = (name: MessageKey) => tr(chatKey, name);
    const missing = st(s.sessionStatus === "hibernated" ? "hibernatedOptions" : s.loaded ? "unsupportedModel" : "notLoaded");
    const session = s.sessionStatus === "none" ? st("none") : tr(chatKey, "sessionWithStatus", {
      id: redactSecrets(s.state.activeSessionId!).slice(0, 8), status: st(s.sessionStatus === "running" ? "sessionRunning" : "sessionHibernated"),
    });
    return tr(chatKey, "summary", { session,
      cwd: s.sessionStatus === "none" ? st("notCreated") : s.state.activeSessionCwd ?? st("notCreated"), defaultCwd: s.state.defaultCwd,
      options: ["model", "thought_level", "mode"].map(id =>
        id + st("separator") + (s.sessionStatus === "hibernated" ? missing : s.options.find(o => o.id === id)?.currentValue ?? missing)).join("\n") });
  };

  reviewUi.registerCommand();
  bot.command("help", safe(ctx => reply(ctx, help(manager.locale(key(ctx))))));
  cronUi.registerCommand();
  skillsUi.registerCommand();

  bot.command("footer", safe(async ctx => {
    const chatKey = key(ctx), arg = argument(ctx).toLowerCase();
    if (arg && !["on", "off", "status"].includes(arg)) return reply(ctx, ct(ctx, "footerUsage"));
    const enabled = arg === "status" ? manager.footerEnabled(chatKey) :
      manager.setFooterEnabled(chatKey, arg ? arg === "on" : !manager.footerEnabled(chatKey));
    return reply(ctx, ct(ctx, enabled ? "footerOn" : "footerOff") + "\n⏱ 4.2s · gemini-4-neon (medium) · 28%");
  }));

  bot.command("memory", safe(async ctx => {
    // Read-only: do not flush pending input, acquire ACP sessions or invalidate recovery.
    const result = await (services.loadLongTermMemory ?? loadLongTermMemory)(manager.memoryOptions());
    if (result.kind !== "ok") { await reply(ctx, ct(ctx, result.kind === "missing" ? "memoryMissing" : "memorySkipped")); return; }
    await reply(ctx, ct(ctx, "memoryHeader", { used: (result.bytes / 1024).toFixed(1),
      limit: (MAX_MEMORY_BYTES / 1024).toFixed(1), percent: result.percent.toFixed(1) }) +
      (result.truncated ? "\n" + ct(ctx, "memoryTruncated") : ""));
    for (const chunk of splitText(renderTables(redactSecrets(result.text || ct(ctx, "memoryEmpty")))))
      await sendFormatted(chunk, (body, mode) => sendText(key(ctx), body, { parse_mode: mode }));
  }));

  bot.command("history", safe(async ctx => {
    const rawQuery = argument(ctx);
    const result = await (services.searchHistory ?? searchHistory)(manager.memoryOptions(), rawQuery);
    if (result.kind !== "ok") { await reply(ctx, ct(ctx, result.kind === "usage" ? "historyUsage" : "historyInvalidRegex")); return; }
    if (!result.matches.length) {
      const parts = [ct(ctx, "historyEmpty"), ...(result.budgetReached ? [ct(ctx, "historyBudget")] : [])];
      await reply(ctx, parts.join("\n\n"));
      return;
    }
    const chunks = formatHistoryCards(rawQuery, result, (code, params) => ct(ctx, code, params));
    for (const chunk of chunks) {
      try {
        await telegramRetry(() => sendText(key(ctx), chunk.html, { parse_mode: "HTML" }));
      } catch (error) {
        const e = telegramError(error);
        if (e.error_code === 400 && /parse entities|entity|unsupported start tag/i.test(e.description ?? "")) {
          await telegramRetry(() => sendText(key(ctx), chunk.plain));
        } else {
          throw error;
        }
      }
    }
  }));

  bot.command("note", safe(async ctx => {
    const options = manager.memoryOptions();
    if (!options.knowledgeRoot) { await reply(ctx, ct(ctx, "noteNoKnowledge")); return; }
    const raw = argument(ctx);
    const appendMatch = /^(?:--append|-a)(?=\s|$)/.exec(raw);
    const mode: KnowledgeCaptureInput["mode"] = appendMatch ? "append" : "note";
    const body = (appendMatch ? raw.slice(appendMatch[0].length) : raw).trim();
    const quoteText = (ctx.message?.quote?.text ?? "").trim();
    const replyMsg = ctx.message?.reply_to_message;
    const replyText = quoteText || (replyMsg?.text ?? replyMsg?.caption ?? "").trim();

    let title: string | undefined;
    let content = "";
    const firstNewline = body.indexOf("\n");
    const firstLine = firstNewline >= 0 ? body.slice(0, firstNewline) : body;
    const restLines = firstNewline >= 0 ? body.slice(firstNewline + 1) : "";
    const sepIndex = firstLine.indexOf(" | ");
    if (sepIndex > 0 && sepIndex + 3 < firstLine.length) {
      title = firstLine.slice(0, sepIndex).trim() || undefined;
      const afterSep = firstLine.slice(sepIndex + 3).trim();
      content = [afterSep, restLines.trim(), replyText].filter(Boolean).join("\n\n");
    } else if (replyText) {
      if (!body) content = replyText;
      else if (firstNewline < 0 && body.length <= 80) { title = body; content = replyText; }
      else content = `${body}\n\n${replyText}`;
    } else {
      content = body;
    }

    if (!content.trim()) { await reply(ctx, ct(ctx, "noteUsage")); return; }
    const result = await (services.knowledgeCapture ?? knowledgeCapture)(options, {
      content,
      ...(title ? { title } : {}),
      mode,
    });
    if (result.kind !== "ok") {
      const keyName = result.error === "sensitive_content" ? "noteSensitive"
        : (result.error === "invalid_input" || result.error === "budget") ? "noteInvalid" : "noteFailed";
      await reply(ctx, ct(ctx, keyName));
      return;
    }
    await reply(ctx, ct(ctx, result.mode === "append" && !result.created ? "noteAppended" : "noteSaved", { path: result.path }));
  }));

  bot.command("send", safe(async ctx => {
    const body = argument(ctx);
    if (!body) { await reply(ctx, ct(ctx, "sendUsage")); return; }
    await sendFiles(key(ctx), [parseOutboundRequest(body)], 0);
  }));

  bot.command("compact", safe(async ctx => {
    await flushInbound(key(ctx));
    const arg = argument(ctx), skip = /^--(?:skip-flush|no-flush)(?:\s|$)/.exec(arg);
    const result = await manager.compact(key(ctx), (skip ? arg.slice(skip[0].length).trim() : arg) || undefined, { skipFlush: !!skip });
    if (result?.skippedReason === "nothing_to_compact") await reply(ctx, ct(ctx, "compactNothingToCompact"));
    else if (result?.skippedReason === "already_compacted") await reply(ctx, ct(ctx, "compactAlreadyCompacted"));
    else if (result) await reply(ctx, ct(ctx, "compactDone") +
      (result.tokensBefore !== undefined || result.estimatedTokensAfter !== undefined ? "\n" + ct(ctx, "compactTokens", {
        before: result.tokensBefore ?? "?", after: result.estimatedTokensAfter ?? "?",
      }) : ""));
  }));

  bot.command("usage", safe(async ctx => {
    const { usageQuery, kind } = manager.backendCapabilities();
    const addWindows = (lines: string[], limits: AccountRateLimits) => {
      for (const w of [limits.primary, limits.secondary]) {
        if (!w) continue;
        const minutes = w.windowDurationMins;
        const window = minutes === 300 ? ct(ctx, "codexFiveHours") : minutes === 10080 ? ct(ctx, "codexWeekly")
          : minutes ? ct(ctx, "codexMinutes", { minutes }) : ct(ctx, "notProvided");
        lines.push(ct(ctx, "codexWindow", { window, used: Number(w.usedPercent.toFixed(1)),
          reset: w.resetsAt == null ? ct(ctx, "notProvided") : new Date(w.resetsAt * 1000).toISOString().replace("T", " ").slice(0, 16) + " UTC" }));
      }
    };
    if (usageQuery === "rate_limits") {
      let limits;
      try { limits = await manager.getRateLimits({ signal: shutdownSignal }); }
      catch { if (!shutdownSignal.aborted) await reply(ctx, ct(ctx, "codexUsageFailed")); return; }
      if (shutdownSignal.aborted) return;
      const lines = [ct(ctx, "codexUsage")];
      addWindows(lines, limits);
      const credits = limits.credits;
      if (credits) lines.push(ct(ctx, "codexCredits", {
        balance: credits.unlimited ? ct(ctx, "codexUnlimited") : credits.balance ?? (credits.hasCredits ? ct(ctx, "notProvided") : "0"),
      }));
      if (lines.length === 1) lines.push(ct(ctx, "notProvided"));
      await reply(ctx, lines.join("\n"));
      return;
    }
    if (usageQuery === "session_stats") {
      let stats;
      try { stats = await manager.getSessionStats(key(ctx), { signal: shutdownSignal }); }
      catch { if (!shutdownSignal.aborted) await reply(ctx, ct(ctx, "piUsageFailed")); return; }
      if (shutdownSignal.aborted) return;
      if (!stats) { await reply(ctx, ct(ctx, "piUsageNoSession")); return; }
      const snapshot = manager.snapshot(key(ctx)), context = stats.contextUsage;
      const lines = [ct(ctx, "sessionUsage", {
        backend: kind === "claude" ? "Claude Code" : "Pi",
        model: snapshot.options.find(o => o.id === "model")?.currentValue || ct(ctx, "notProvided"),
        thinking: snapshot.options.find(o => o.id === "thought_level")?.currentValue || ct(ctx, "notProvided"),
        contextTokens: context?.tokens ?? "?", contextWindow: context?.contextWindow ?? "?",
        percent: context?.percent == null ? "?" : context.percent.toFixed(1),
        ...stats.tokens, cost: stats.cost.toFixed(4),
      })];
      if (stats.totalMessages !== undefined) lines.push(ct(ctx, "sessionMessages", {
        messages: stats.totalMessages, user: stats.userMessages ?? "?", assistant: stats.assistantMessages ?? "?",
        tools: stats.toolCalls ?? "?", results: stats.toolResults ?? "?",
      }));
      if (stats.subscriptionType) lines.push(ct(ctx, "subscriptionType", { type: stats.subscriptionType }));
      if (stats.rateLimits) addWindows(lines, stats.rateLimits);
      await reply(ctx, lines.join("\n"));
      return;
    }
    if (usageQuery === "quota") {
      // Manual queries and quota probes share the same subscription-only process.
      const result = await sharedUsage();
      await reply(ctx, formatUsageResult(result, manager.locale(key(ctx))) +
        (manager.activeProvider() === "gemini_api" ? "\n\n" + ct(ctx, "providerUsageHint") : ""));
      return;
    }
    usageQuery satisfies "none";
    await reply(ctx, ct(ctx, "notProvided"));
  }));

  bot.command("provider", safe(async ctx => {
    if (!manager.backendCapabilities().providerFallback) {
      await reply(ctx, ct(ctx, backendMessageKeys(manager.backendKind()).providerUnsupported));
      return;
    }
    const chatKey = key(ctx), arg = argument(ctx);
    if (arg) {
      const provider = parseProviderArgument(arg);
      if (!provider) { await reply(ctx, ct(ctx, "providerUsage")); return; }
      await flushInbound(chatKey);
      if (shutdownSignal.aborted) return;
      const changed = await manager.switchProvider(provider);
      await reply(ctx, ct(ctx, changed ? "providerSwitched" : "providerSame", { provider: providerName(chatKey, provider) }));
      return;
    }
    const provider = manager.activeProvider(), epoch = getProviderEpoch(), s = manager.snapshot(chatKey);
    const api = provider === "gemini_api";
    const text = ct(ctx, "providerOverview", {
      status: ct(ctx, "providerStatus", { provider: providerName(chatKey, provider) }),
      model: s.options.find(o => o.id === "model")?.currentValue ?? (api ? s.state.apiPreferredModel ?? config.geminiFallbackModel ?? "gemini-4-neon" : s.state.preferredModel) ?? ct(ctx, "notLoaded"),
      effort: s.options.find(o => o.id === "thought_level")?.currentValue ?? (api ? s.state.apiPreferredEffort ?? config.geminiFallbackEffort ?? "medium" : s.state.preferredEffort) ?? ct(ctx, "notLoaded"),
      background: ct(ctx, "providerBackground"),
    });
    clearProviderCards(chatKey);
    if (!config.geminiFallbackApiKey) { await reply(ctx, text + "\n\n" + ct(ctx, "providerUnavailable")); return; }
    await providerCard(chatKey, text, [api ? "sub" : "api"], () => !shutdownSignal.aborted && !isTopicDeleted(chatKey) && epoch === getProviderEpoch());
  }));

  bot.command("commands", safe(async ctx => {
    const list = await manager.listNativeCommands(key(ctx)), locale = manager.locale(key(ctx));
    await reply(ctx, list.length ? ct(ctx, "nativeCommandsTitle") + "\n" + list.map(command => {
      const name = redact(command.name, locale).slice(0, 100);
      const description = command.description ? redact(command.description, locale).slice(0, 120) : "";
      return "/" + name + (description ? " — " + description : "");
    }).join("\n") : ct(ctx, "nativeCommandsEmpty"));
  }));

  bot.command("new", safe(async ctx => {
    let arg = argument(ctx); const force = /^force(?:\s|$)/.test(arg);
    if (force) { arg = arg.replace(/^force\s*/, ""); batcher.drop(key(ctx)); }
    manager.userInput(key(ctx)); await flushInbound(key(ctx));
    await manager.newSession(key(ctx), arg || undefined, force);
    await reply(ctx, ct(ctx, "newSession") + "\n" + summary(key(ctx)));
  }));

  bot.command("cancel", safe(async ctx => {
    const dropped = batcher.drop(key(ctx));
    manager.userInput(key(ctx)); await flushInbound(key(ctx));
    if (!await manager.cancel(key(ctx))) await reply(ctx, ct(ctx, dropped ? "cancelled" : "noTask"));
  }));

  bot.command("cwd", safe(async ctx => {
    await flushInbound(key(ctx));
    const arg = argument(ctx);
    if (arg) { if (arg === "reset") await manager.resetCwd(key(ctx)); else await manager.setCwd(key(ctx), arg); await reply(ctx, ct(ctx, "cwdUpdated")); }
    else { const s = manager.snapshot(key(ctx)).state; await reply(ctx, ct(ctx, "cwdView", { cwd: s.activeSessionCwd ?? ct(ctx, "notCreated"), defaultCwd: s.defaultCwd }) + (config.knowledgeRoot ? "\n" + ct(ctx, "knowledgeRoot", { path: config.knowledgeRoot }) : "")); }
  }));

  const topicsEnabled = () => bot.isInited() && Boolean(bot.botInfo.has_topics_enabled);
  const topicStatus = (ctx: Context) => {
    const { threadId } = parseChatKey(key(ctx));
    return ct(ctx, "topicMode", { mode: ct(ctx, topicsEnabled() ? "topicsEnabled" : "topicsDisabled"),
      thread: threadId === undefined ? ct(ctx, "mainChat") : ct(ctx, "topicThread", { id: threadId }) });
  };

  bot.command("topic", safe(async ctx => {
    const arg = argument(ctx), match = /^(new|rename|delete)(?:\s+([\s\S]*))?$/i.exec(arg);
    const command = match?.[1]?.toLowerCase(), rename = command === "rename", deleting = command === "delete";
    const rawName = match ? (match[2] ?? "").trim() : arg;
    if ((!deleting && !rawName) || (deleting && rawName && rawName.toLowerCase() !== "force")) {
      await reply(ctx, ct(ctx, "topicUsage") + "\n\n" + topicStatus(ctx)); return;
    }
    if (!topicsEnabled()) {
      try { bot.botInfo = await bot.api.getMe(); } catch { /* Treat an unsuccessful refresh as disabled. */ }
    }
    if (!topicsEnabled()) { await reply(ctx, ct(ctx, "topicEnable")); return; }
    const chatKey = key(ctx), { chatId, threadId } = parseChatKey(chatKey);
    if (deleting) {
      if (threadId === undefined) { await reply(ctx, ct(ctx, "topicDeleteInside")); return; }
      const force = rawName.toLowerCase() === "force";
      if (!force && manager.snapshot(chatKey).turn) { await reply(ctx, ct(ctx, "topicDeleteRunning")); return; }
      // Telegram may refuse deletion (e.g. the last topic). Do not cancel or clear anything first.
      try { await telegramRetry(() => bot.api.deleteForumTopic(chatId, threadId)); }
      catch (error) {
        if (isThreadNotFoundError(error)) log("topic_not_found");
        else { log("telegram_error"); await reply(ctx, ct(ctx, "topicDeleteFailed")); return; }
      }
      markTopicDeleted(chatKey);
      batcher.clearChat(chatKey); menus.delete(chatKey); sessionMenus.delete(chatKey); providerActions.clear(chatKey);
      for (const [token, action] of memoryActions) if (action.chatKey === chatKey) memoryActions.delete(token);
      cronUi.clearChat(chatKey); reviewUi.clearChat(chatKey); skillsUi.clearChat(chatKey);
      chatActivity.delete(chatKey);
      finalJobs.delete(chatKey);
      for (const [id, entry] of renderers) {
        if (entry.chatKey !== chatKey) continue;
        void entry.renderer.dispose(true).catch(deliveryError); renderers.delete(id); skillsUi.releaseFlight(entry.skillFlight);
      }
      await manager.deleteChat(chatKey, true);
      return; // No confirmation to the deleted topic or main chat.
    }
    if (rename && threadId === undefined) { await reply(ctx, ct(ctx, "topicRenameInside")); return; }
    const name = sanitizeTopicName(rawName);
    if (!name) { await reply(ctx, ct(ctx, "topicNameInvalid")); return; }
    try {
      if (rename) {
        await telegramRetry(() => bot.api.editForumTopic(chatId, threadId!, { name }));
        await reply(ctx, ct(ctx, "topicRenamed", { name }));
      } else {
        const created = await telegramRetry(() => bot.api.createForumTopic(chatId, name));
        // Do not initialize a runtime or an ACP session for an empty new topic.
        try { await send(encodeChatKey(chatId, created.message_thread_id), ct(ctx, "topicReady")); }
        catch (error) { log(isThreadNotFoundError(error) ? "topic_not_found" : "telegram_error"); }
        await reply(ctx, ct(ctx, "topicCreated", { name, id: created.message_thread_id }));
      }
    } catch (error) {
      if (isThreadNotFoundError(error)) { log("topic_not_found"); return; }
      log("telegram_error");
      await reply(ctx, ct(ctx, "topicFailed"));
    }
  }));

  bot.command("status", safe(async ctx => {
    const b = backend(), snapshot = manager.snapshot(key(ctx)), t = snapshot.turn;
    const ui = backendMessageKeys(manager.backendKind());
    const knowledgeSkills = manager.memoryOptions().knowledgeSkills;
    await reply(ctx, ct(ctx, "wandaVersion", { version: wandaVersion }) + "\n" + ct(ctx, ui.status, { version: b.version,
      connection: ct(ctx, b.connected ? ui.connected : ui.disconnected),
      pid: b.pid ?? ct(ctx, "none"), summary: summary(key(ctx)),
      task: t ? ct(ctx, "taskDetails", { state: ct(ctx, t.canceling ? "canceling" : "running"),
        seconds: Math.max(0, Math.round((Date.now() - t.startedAt) / 1000)), steer: t.steerCount }) : ct(ctx, "idle"),
      approvals: t?.pendingApprovals.size ?? 0, questions: t?.pendingQuestions.size ?? 0,
      context: formatContextUsage(snapshot.contextUsage, manager.locale(key(ctx))) }) + "\n" +
      (!manager.backendCapabilities().providerFallback ? "" : ct(ctx, "providerStatus", { provider: providerName(key(ctx)) }) +
        (manager.activeProvider() === "gemini_api" ? "\n" + ct(ctx, "providerBackground") : "") + "\n") +
      ct(ctx, "permissionPolicyStatus", { policy: manager.permissionPolicy() }) + "\n" + topicStatus(ctx) +
      (config.knowledgeRoot ? "\n" + ct(ctx, "knowledgeRoot", { path: config.knowledgeRoot }) : "") +
      (knowledgeSkills !== undefined ? `\nKNOWLEDGE_SKILLS: ${knowledgeSkills.length ? `${knowledgeSkills.length} ${resolveLocale(ctx.from?.language_code, config.locale ?? "auto", manager.locale(key(ctx))) === "zh" ? "项白名单" : "selected"}` : "NONE"}` : ""));
  }));

  for (const [command, id, prefix] of [["model", "model", "m"], ["effort", "thought_level", "e"], ["mode", "mode", "md"]] as const) {
    bot.command(command, safe(async ctx => {
      const chatKey = key(ctx); await flushInbound(chatKey); await manager.ensureSession(chatKey);
      const epoch = getProviderEpoch(), s = manager.snapshot(chatKey), option = s.options.find(o => o.id === id);
      if (!option) { await reply(ctx, ct(ctx, id === "thought_level" ? "effortUnsupported" : "configUnsupported")); return; }
      const arg = argument(ctx).toLowerCase();
      const matches = option.options.filter(o => command === "model" ? o.value.toLowerCase().includes(arg) || o.name.toLowerCase().includes(arg) : o.value.toLowerCase() === arg);
      if (arg && matches.length === 1) {
        await manager.setConfig(chatKey, id, matches[0]!.value);
        await reply(ctx, ct(ctx, "configSet", { id, value: matches[0]!.value, next: manager.snapshot(chatKey).turn ? ct(ctx, "nextTurn") : "" })); return;
      }
      const keyboard = new InlineKeyboard(), choices = new Map<string, { id: string; value: string }>();
      let visible = option.options, filterHint = false;
      if (command === "model") {
        if (arg) visible = matches;
        else if (option.options.length > 20) {
          const provider = option.currentValue.split("/")[0];
          const local = option.options.filter(o => o.value.startsWith(provider + "/"));
          visible = local.length ? local : option.options;
          // Keep the active model discoverable even when its provider has >20 models.
          visible = [...visible].sort((a, b) => Number(b.value === option.currentValue) - Number(a.value === option.currentValue));
          filterHint = true;
        }
        filterHint ||= visible.length > 20;
        visible = visible.slice(0, 20);
      }
      visible.forEach((o, index) => {
        const data = prefix + ":" + (command === "model" ? index : o.value);
        if (Buffer.byteLength(data) > 64) return;
        choices.set(data, { id, value: o.value }); keyboard.text(redact(o.name, manager.locale(chatKey)).slice(0, 100), data).row();
      });
      const messageId = await reply(ctx, (arg && matches.length === 0 ? ct(ctx, "noMatch") : "") + ct(ctx, "configCurrent", { id, value: option.currentValue }) +
        (filterHint ? "\n" + ct(ctx, "modelFilterHint") : ""), keyboard);
      if (epoch !== getProviderEpoch()) { await removeProviderButtons(chatKey, messageId); return; }
      menus.set(chatKey, { messageId, expires: Date.now() + MENU_TTL, version: s.version, sessionId: s.state.activeSessionId, choices });
    }));
  }

  bot.command("sessions", safe(async ctx => {
    const chatKey = key(ctx), epoch = getProviderEpoch(), sessions = await manager.listSessions(chatKey, argument(ctx) === "all");
    if (epoch !== getProviderEpoch()) return;
    if (!sessions.length) { sessionMenus.delete(chatKey); await reply(ctx, ct(ctx, "noSessions")); return; }
    const keyboard = new InlineKeyboard();
    const text = sessions.map((s, index) => {
      keyboard.text(ct(ctx, "resumeButton", { number: index + 1 }), "r:" + index).row();
      return (index + 1) + ". " + redact(s.title ?? s.sessionId, manager.locale(chatKey)).slice(0, 120) + " [" + basename(s.cwd ?? ct(ctx, "unknownCwd")) + "]\n" + redactSecrets(s.sessionId).slice(0, 8) + " · " + (s.updatedAt ?? ct(ctx, "unknownTime"));
    }).join("\n\n");
    const messageId = await reply(ctx, text, keyboard);
    if (epoch !== getProviderEpoch()) { await removeProviderButtons(chatKey, messageId); return; }
    sessionMenus.set(chatKey, { messageId, expires: Date.now() + MENU_TTL, sessions, version: manager.snapshot(chatKey).version });
  }));

  bot.command("resume", safe(async ctx => {
    const chatKey = key(ctx), cached = sessionMenus.get(chatKey);
    manager.userInput(chatKey); await flushInbound(chatKey);
    const session = await manager.resolveSession(chatKey, argument(ctx), cached && cached.expires > Date.now() ? cached.sessions : []);
    await manager.resumeSession(chatKey, session); await reply(ctx, ct(ctx, "resumed") + "\n" + summary(chatKey));
  }));

  return { summary, buildMenuCommands, resolveSkillCommand };
}
