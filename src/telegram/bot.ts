import { Bot, type Context } from "grammy";
import type { CronScheduler } from "../bridge/cron/scheduler.js";
import { ReviewService } from "../bridge/review/review.js";
import { SkillProposalService } from "../bridge/skills/store.js";
import { createOutputQueue } from "./output-queue.js";
import { createUiRegistry } from "./ui-registry.js";
import { isServiceMessage } from "./topics.js";
import type { SessionManager } from "../bridge/session/manager.js";
import { log, logTelegramError } from "../logger.js";
import { createDelivery } from "./delivery.js";
import { createInbound } from "./inbound.js";
import { createFileSender } from "./outbound.js";
import { quotaUsage } from "../backend/registry.js";
import { applyMessageContext, extractMessageContext, hasForwardOrigin } from "./context.js";
import { skillUsePrompt } from "../bridge/session/prompts.js";
import { commands, commandRegistry, resolveLocale } from "../i18n.js";
import type { BotServices, TelegramBotConfig, TelegramUiHost } from "./ui-host.js";
import { createCwdUi } from "./cwd-ui.js";
import { createBusyUi } from "./busy-ui.js";
import { createReviewUi } from "./review-ui.js";
import { createSkillsUi } from "./skills-ui.js";
import { createCronUi } from "./cron-ui.js";
import { createBotEventHandler, type BotEventsDeps } from "./bot-events.js";
import { SLASH_COMMAND } from "../bridge/slash-command.js";
import { registerBotCommands } from "./bot-commands.js";
import { createRetryUi } from "./retry-ui.js";
import { registerBotCallbacks } from "./bot-callbacks.js";

export { MAX_OUTPUT_QUEUE_PER_CHAT, MAX_PENDING_DELIVERIES } from "./ui-host.js";
export { MAX_CRON_REPLY_CONTEXT_BYTES } from "./cron-ui.js";

export function isAuthorized(chat: { type: string } | undefined, from: { id: number } | undefined, allowedIds: Set<number>): boolean {
  return chat?.type === "private" && !!from && allowedIds.has(from.id);
}
export const COMMANDS = commands("en");

export type { BotServices } from "./ui-host.js";

export function createTelegramBot(config: TelegramBotConfig, manager: SessionManager,
  backend: () => { version: string; pid?: number; connected: boolean }, services: BotServices = {}) {
  const bot = new Bot(config.token);
  let scheduler = services.cron;
  const review = services.review ?? new ReviewService({ ...manager.memoryOptions(), agentBackend: manager.backendKind(),
    historyArchiveEnabled: config.historyArchiveEnabled }, services.runReviewPrompt);
  const skillProposals = services.skillProposals ?? new SkillProposalService(manager.memoryOptions());
  const renderers: BotEventsDeps["renderers"] = new Map();
  const output = createOutputQueue();
  const { ordered, deliver, deliveryError, withShutdownSignal, shutdownSignal, isTopicDeleted, assertTopicOpen, bumpActivity } = output;
  const delivery = createDelivery(bot, config, manager, output);
  const { key, ct, argument, safe, reply, tr, send, telegramRetry, typing, deleteMessage, noticeKey, editText } = delivery;
  const { sharedUsage, quotaProbe, pendingUsage } = quotaUsage(config, shutdownSignal, services.queryUsage);
  const getScheduler = () => scheduler;
  const inbound = createInbound({
    bot, config, manager, output, delivery, fetch: services.fetch, getScheduler,
    hasRenderer: chatKey => {
      for (const entry of renderers.values()) if (entry.chatKey === chatKey) return true;
      return false;
    },
  });
  const { enqueue, flushInbound, hasPendingInbound, claimInbound } = inbound;
  const sendFiles = createFileSender({ bot, manager, tr, send }, output);
  let uiPruneTimer: NodeJS.Timeout | undefined;
  function ensureUiPrune() {
    if (uiPruneTimer || shutdownSignal.aborted) return;
    uiPruneTimer = setInterval(() => {
      const remaining = cwdUi.prune() + cronUi.prune() + reviewUi.prune() + skillsUi.prune() + registry.prune() + retryUi.prune();
      if (!remaining) { clearInterval(uiPruneTimer); uiPruneTimer = undefined; }
    }, 60_000).unref();
  }
  const uiHost: TelegramUiHost = {
    bot, config, manager, ...delivery, ensureUiPrune, sendFiles, flushInbound, hasPendingInbound,
    shutdownSignal, isTopicDeleted, markTopicDeleted: output.markTopicDeleted,
    pendingDeliveries: output.pendingDeliveries, getFinalJob: output.getFinalJob,
    ordered, deliver, withShutdownSignal, assertTopicOpen, deliveryError,
  };
  const registry = createUiRegistry(uiHost);
  const retryUi = createRetryUi(uiHost);
  const reviewUi = createReviewUi(uiHost, review);
  const skillsUi = createSkillsUi(uiHost, {
    skillProposals,
    auditBotSkills: services.auditBotSkills,
    readSkillUsage: services.readSkillUsage,
    listBotSkills: services.listBotSkills,
    readBotSkill: services.readBotSkill,
  });
  const cwdUi = createCwdUi(uiHost);
  const busyUi = createBusyUi(uiHost);
  const cronUi = createCronUi(uiHost, getScheduler);

  const clearRenderers = (chatKey: string) => {
    for (const [id, entry] of renderers) {
      if (entry.chatKey !== chatKey) continue;
      void entry.renderer.dispose(true).catch(deliveryError); renderers.delete(id); skillsUi.releaseFlight(entry.skillFlight);
    }
  };
  const unsubscribe = manager.onEvent(createBotEventHandler({
    host: uiHost, registry, output, quotaProbe, retryUi,
    renderers, claimInbound, clearRenderers, batcher: inbound, getScheduler,
    busyUi, cwdUi, cronUi, reviewUi, skillsUi, telegramRetry, typing, deleteMessage, noticeKey,
    editMessage: editText, setMessageReaction: delivery.setMessageReaction,
  }), () => log("telegram_error"));

  bot.use(async (ctx, next) => {
    if (shutdownSignal.aborted) return;
    if (!isAuthorized(ctx.chat, ctx.from, config.allowedIds)) { log("unauthorized_blocked"); return; }
    if (isServiceMessage(ctx.message) || isTopicDeleted(key(ctx))) return;
    if (ctx.message) bumpActivity(key(ctx));
    // Deletion must not create an empty topic's state or change existing state on API failure.
    const deleting = (!ctx.message || !hasForwardOrigin(ctx.message)) && ctx.hasCommand("topic") &&
      /^delete(?:\s|$)/i.test(argument(ctx));
    await safe(async () => {
      const command = ctx.message?.text?.match(/^\/(\w+)(?:@\w+)?(?:\s|$)/)?.[1];
      const spec = command && Object.hasOwn(commandRegistry, command) ? commandRegistry[command as keyof typeof commandRegistry] : undefined;
      if (!deleting && !spec?.local && !ctx.callbackQuery) manager.setLocale(key(ctx), resolveLocale(ctx.from?.language_code, config.locale ?? "auto", manager.locale(key(ctx))));
      // An entity may cover only the first segment of a path (e.g. /help/index).
      if (ctx.message?.text && (hasForwardOrigin(ctx.message) ||
        (ctx.message.text.startsWith("/") && !SLASH_COMMAND.test(ctx.message.text)))) await receiveText(ctx);
      else await next();
    })(ctx);
  });
  busyUi.register();

  const { summary, buildMenuCommands, resolveSkillCommand } = registerBotCommands({
    host: uiHost, registry, backend, services, sharedUsage, batcher: inbound, cwdUi, cronUi, reviewUi, skillsUi, telegramRetry,
    clearRenderers,
  });

  const receiveText = async (ctx: Context) => {
    const text = ctx.message!.text!, chatKey = key(ctx);
    const command = !hasForwardOrigin(ctx.message!) && SLASH_COMMAND.exec(text);
    if (command) {
      if (command[2] && command[2].toLowerCase() !== bot.botInfo.username?.toLowerCase()) return;
      const rawCmd = command[1]!, rest = text.slice(command[0].length), task = rest.trim();
      const native = "/" + rawCmd + rest;
      manager.userInput(chatKey); await flushInbound(chatKey);
      if (await manager.nativeCommand(chatKey, native)) return;
      const skill = await resolveSkillCommand(rawCmd);
      if (skill) {
        const locale = resolveLocale(ctx.from?.language_code, config.locale ?? "auto", manager.locale(chatKey));
        manager.setLocale(chatKey, locale);
        const quoted = extractMessageContext(ctx.message!, { locale, botId: bot.isInited() ? bot.botInfo.id : undefined });
        const fullTask = applyMessageContext(task, quoted || undefined).trim();
        await manager.prompt(chatKey, skillUsePrompt(locale, skill.filePath, fullTask || undefined),
          "/" + rawCmd + (task ? " " + task : ""), skill.name);
        return;
      }
      await reply(ctx, ct(ctx, "unknownCommand"));
      return;
    }
    if (manager.hasPendingTextQuestion(chatKey) && await manager.answerQuestionText(chatKey, text)) return;
    enqueue(ctx);
  };

  registerBotCallbacks({
    host: uiHost, registry, retryUi, busyUi, skillsUi, reviewUi, cwdUi, cronUi, summary, telegramRetry,
  });

  bot.on("message:text", safe(receiveText));
  bot.on(["message:photo", "message:document"], safe(inbound.enqueueAttachment));
  bot.on("message:sticker", safe(inbound.enqueueSticker));
  bot.on("message", safe(ctx => reply(ctx, ct(ctx, "unsupportedMessage"))));
  bot.catch(logTelegramError);

  const stopInbound = () => { retryUi.clear(); inbound.stop(); };
  return {
    bot,
    setCronScheduler: (value: CronScheduler) => { scheduler = value; },
    deliverScheduledResult: cronUi.deliverScheduledResult,
    review, isReviewBusy: reviewUi.isBusy,
    deliverAutoReview: reviewUi.deliverAutoReview,
    registerCommands: async () => {
      const preference = config.locale ?? "auto";
      const primary = await buildMenuCommands(preference === "auto" ? "en" : preference);
      await telegramRetry(() => bot.api.setMyCommands(primary));
      if (preference === "en") {
        await telegramRetry(() => bot.api.deleteMyCommands({ language_code: "zh" }));
      } else {
        const zhCommands = preference === "auto" ? await buildMenuCommands("zh") : primary;
        await telegramRetry(() => bot.api.setMyCommands(zhCommands, { language_code: "zh" }));
      }
    },
    abortPendingOperations: () => {
      stopInbound(); registry.abortPending(); cwdUi.clear(); cronUi.abortPending();
      for (const { renderer } of renderers.values()) void renderer.dispose().catch(deliveryError);
    },
    outputQueueStats: output.stats,
    dispose: async (timeoutMs = 5000) => {
      stopInbound(); registry.dispose(); output.clearActivity();
      cwdUi.clear(); cronUi.dispose(); reviewUi.dispose(); skillsUi.dispose();
      clearInterval(uiPruneTimer); unsubscribe();
      const activeReview = reviewUi.activeJob();
      const cleanup = Promise.allSettled([...inbound.pendingJobs(), pendingUsage(), ...(activeReview ? [activeReview] : []),
        ...[...renderers.values()].map(({ renderer }) => renderer.dispose()), ...output.pendingJobs()]);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([cleanup, new Promise<void>(resolve => { timer = setTimeout(resolve, timeoutMs); timer.unref(); })]);
      } finally { clearTimeout(timer); renderers.clear(); }
    },
  };
}
