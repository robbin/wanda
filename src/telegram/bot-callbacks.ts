import { resolve } from "node:path";
import { MEMORY_FILENAME } from "../bridge/memory/memory.js";
import { sessionBackend, type FrontendProvider } from "../bridge/state-store.js";
import { memoryConsolidationPrompt } from "../i18n.js";
import { log } from "../logger.js";
import type { BotMemoryAction, BotMenu, BotSessionMenu } from "./bot-events.js";
import type { createCwdUi } from "./cwd-ui.js";
import type { createCronUi } from "./cron-ui.js";
import type { telegramRetry as retryFn } from "./formatter.js";
import type { createRetryUi } from "./retry-ui.js";
import type { ProviderActions } from "./provider-actions.js";
import type { createReviewUi } from "./review-ui.js";
import type { createSkillsUi } from "./skills-ui.js";
import { isThreadNotFoundError } from "./topics.js";
import type { TelegramUiHost } from "./ui-host.js";

export interface BotCallbacksDeps {
  host: TelegramUiHost;
  getProviderEpoch: () => number;
  retryUi: ReturnType<typeof createRetryUi>;
  providerActions: ProviderActions;
  providerName: (chatKey: string, provider?: FrontendProvider) => string;
  menus: Map<string, BotMenu>;
  sessionMenus: Map<string, BotSessionMenu>;
  memoryActions: Map<string, BotMemoryAction>;
  skillsUi: ReturnType<typeof createSkillsUi>;
  reviewUi: ReturnType<typeof createReviewUi>;
  cwdUi: ReturnType<typeof createCwdUi>;
  cronUi: ReturnType<typeof createCronUi>;
  summary: (chatKey: string) => string;
  telegramRetry: typeof retryFn;
}

export function registerBotCallbacks(deps: BotCallbacksDeps): void {
  const {
    host, getProviderEpoch, providerActions, providerName,
    menus, sessionMenus, memoryActions, skillsUi, reviewUi, cwdUi, cronUi, summary, telegramRetry,
  } = deps;
  const {
    bot, manager, shutdownSignal, isTopicDeleted, key, ct, safe, reply,
    editText, deliveryError, removeProviderButtons, flushInbound,
  } = host;

  bot.on("callback_query:data", safe(async ctx => {
    if (shutdownSignal.aborted) return;
    const data = ctx.callbackQuery!.data!, chatKey = key(ctx);
    const ack = (text: string) => telegramRetry(() => ctx.answerCallbackQuery({ text }));
    if (data.startsWith("fr:")) return deps.retryUi.handleCallback(ctx, data, ack);
    if (data.startsWith("cwd:")) return cwdUi.handleCallback(ctx, data.slice(4), ack);
    if (data.startsWith("pv:")) {
      // Validate binding, expiry and action; remove every sibling synchronously before the first await.
      const action = providerActions.consume(data, chatKey, ctx.callbackQuery!.message?.message_id);
      if (!action) { await ack(ct(ctx, "menuExpired")); return; }
      const live = () => action.epoch === getProviderEpoch() && action.provider === manager.activeProvider() &&
        !shutdownSignal.aborted && !isTopicDeleted(chatKey) &&
        (action.revision === undefined || manager.isRateLimitCurrent(chatKey, action.revision));
      const valid = live();
      const removal = removeProviderButtons(chatKey, action.messageId);
      await Promise.all([removal, ack(ct(ctx, valid ? "setting" : "providerChanged"))]);
      if (!valid || !live()) return;
      if (action.kind === "keep") { await reply(ctx, ct(ctx, "providerKept")); return; }
      if (action.kind === "retry") {
        if (manager.activeProvider() !== "subscription" || manager.snapshot(chatKey).turn || !manager.canRetryLastFailed(chatKey)) {
          await reply(ctx, ct(ctx, "providerChanged")); return;
        }
        await manager.retryLastFailed(chatKey); // Switch + replay is one guarded backend operation.
      } else {
        const provider: FrontendProvider = action.kind === "api" ? "gemini_api" : "subscription";
        const changed = await manager.switchProvider(provider);
        await reply(ctx, ct(ctx, changed ? "providerSwitched" : "providerSame", { provider: providerName(chatKey, provider) }));
      }
      return;
    }
    const skillsHandled = skillsUi.handleCallback(ctx, data, chatKey, ack);
    if (skillsHandled) { await skillsHandled; return; }
    const reviewHandled = reviewUi.handleCallback(ctx, data, chatKey, ack);
    if (reviewHandled) { await reviewHandled; return; }
    const cronHandled = cronUi.handleCallback(ctx, data, chatKey, ack);
    if (cronHandled) { await cronHandled; return; }
    const memory = /^mem:([a-f0-9]{8})$/.exec(data);
    if (memory) {
      const token = memory[1]!, action = memoryActions.get(token), messageId = ctx.callbackQuery!.message?.message_id;
      const snapshot = manager.snapshot(chatKey);
      if (!action || action.chatKey !== chatKey || action.messageId !== messageId || action.expires <= Date.now() ||
        sessionBackend(snapshot.state) !== manager.backendKind() ||
        (snapshot.state.activeSessionProvider ?? "subscription") !== manager.activeProvider() ||
        action.sessionId !== snapshot.state.activeSessionId || shutdownSignal.aborted || isTopicDeleted(chatKey)) {
        // A forged cross-topic/message callback must never remove the valid card's button.
        if (action && action.chatKey === chatKey && action.messageId === messageId) {
          memoryActions.delete(token);
          try { await editText(chatKey, action.messageId, action.text, { reply_markup: { inline_keyboard: [] } }); }
          catch (error) { deliveryError(error); }
        }
        await ack(ct(ctx, "memoryExpired")); return;
      }
      if (snapshot.turn) { await ack(ct(ctx, "memoryBusy")); return; }
      // Consume before the first await: simultaneous deliveries cannot start duplicate prompts.
      memoryActions.delete(token);
      const locale = manager.locale(chatKey), prompt = memoryConsolidationPrompt(locale, resolve(manager.memoryOptions().defaultCwd, MEMORY_FILENAME));
      try { await editText(chatKey, action.messageId, action.text + "\n\n" + ct(ctx, "memoryPreparing"), { reply_markup: { inline_keyboard: [] } }); }
      catch (error) { deliveryError(error); if (isThreadNotFoundError(error)) return; }
      if (shutdownSignal.aborted || isTopicDeleted(chatKey)) return;
      try { await ack(ct(ctx, "memoryPreparing")); } catch (error) { deliveryError(error); }
      if (shutdownSignal.aborted || isTopicDeleted(chatKey)) return;
      // Do not claim success before session restore and prompt admission succeed.
      let result: "started" | "busy" | "expired" | "failed";
      try { result = await manager.promptMemory(chatKey, action.sessionId, prompt); }
      catch { log("telegram_error"); result = "failed"; }
      if (shutdownSignal.aborted || isTopicDeleted(chatKey)) return;
      const status = ct(ctx, result === "started" ? "memoryTriggered" : result === "busy" ? "memoryRetry" :
        result === "failed" ? "memoryFailed" : "memoryExpired");
      try { await editText(chatKey, action.messageId, action.text + "\n\n" + status, { reply_markup: { inline_keyboard: [] } }); }
      catch (error) { deliveryError(error); }
      if (result !== "started") await reply(ctx, status);
      return;
    }
    const question = /^q:([a-f0-9]{8}):(cancel|submit|t:\d{1,2}|\d{1,2})$/.exec(data);
    if (question) {
      const result = await manager.answerQuestion(chatKey, question[1]!, question[2]!, ctx.callbackQuery!.id);
      await ack(result === "expired" ? ct(ctx, "questionExpired") : result === "invalid" ? ct(ctx, "questionInvalid") :
        result === "updated" ? ct(ctx, "selectionUpdated") : ct(ctx, "submitted")); return;
    }
    const permission = /^p:([a-f0-9]{8}):(s|\d{1,3})$/.exec(data);
    if (permission) {
      const ok = permission[2] === "s"
        ? await manager.approveSession(chatKey, permission[1]!)
        : await manager.approve(chatKey, permission[1]!, Number(permission[2]));
      await ack(ok ? ct(ctx, "approvalSubmitted") : ct(ctx, "approvalExpired")); return;
    }
    await flushInbound(chatKey);
    if (shutdownSignal.aborted) return;
    const epoch = getProviderEpoch(), messageId = ctx.callbackQuery!.message?.message_id, s = manager.snapshot(chatKey);
    if (/^r:\d+$/.test(data)) {
      const menu = sessionMenus.get(chatKey), session = menu?.sessions[Number(data.slice(2))];
      if (!menu || !session || menu.messageId !== messageId || menu.expires <= Date.now() || menu.version !== s.version) { await ack(ct(ctx, "sessionsExpired")); return; }
      if (s.turn) { await ack(ct(ctx, "cancelFirst")); return; }
      manager.userInput(chatKey);
      sessionMenus.delete(chatKey); await ack(ct(ctx, "resuming"));
      if (epoch !== getProviderEpoch()) { await reply(ctx, ct(ctx, "providerChanged")); return; }
      await manager.resumeSession(chatKey, session); await reply(ctx, ct(ctx, "resumed") + "\n" + summary(chatKey)); return;
    }
    const menu = menus.get(chatKey), choice = menu?.choices.get(data);
    if (!menu || !choice || menu.messageId !== messageId || menu.expires <= Date.now() || menu.version !== s.version || menu.sessionId !== s.state.activeSessionId) {
      await ack(ct(ctx, "menuExpired")); return;
    }
    manager.userInput(chatKey);
    menus.delete(chatKey); await ack(ct(ctx, "setting"));
    if (epoch !== getProviderEpoch()) { await reply(ctx, ct(ctx, "providerChanged")); return; }
    await manager.setConfig(chatKey, choice.id, choice.value);
    await reply(ctx, ct(ctx, "configSet", { id: choice.id, value: choice.value, next: manager.snapshot(chatKey).turn ? ct(ctx, "nextTurn") : "" }));
  }));
}
