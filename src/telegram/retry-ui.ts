import { InlineKeyboard, type Context } from "grammy";
import { RETRY_TTL, type RetryOffer } from "../bridge/session/failed-inputs.js";
import { resolveLocale, t } from "../i18n.js";
import { CardActionStore, type BoundCardAction } from "./action-store.js";
import { parseChatKey } from "./topics.js";
import type { TelegramUiHost } from "./ui-host.js";

interface Card extends BoundCardAction {
  offer?: RetryOffer;
  revision?: number;
}
interface Action extends Card {
  kind: "resend" | "choose" | "model" | "cancel" | "api" | "gemini";
  model?: string;
}

export function createRetryUi(host: TelegramUiHost) {
  const { manager, tr, removeProviderButtons } = host;
  const actions = new CardActionStore<Action>(64 * 9, RETRY_TTL, 12);
  const live = (card: Omit<Card, "messageId">) => !host.shutdownSignal.aborted && !host.isTopicDeleted(card.chatKey) &&
    card.expires > Date.now() && (card.revision === undefined || manager.isRateLimitCurrent(card.chatKey, card.revision)) &&
    (!card.offer || manager.isRetryCurrent(card.chatKey, card.offer.failureId));
  const remove = (entries: Action[]) => {
    const seen = new Set<string>();
    for (const entry of entries) {
      const id = `${entry.chatKey}:${entry.messageId}`;
      if (seen.has(id)) continue;
      seen.add(id);
      void removeProviderButtons(entry.chatKey, entry.messageId);
    }
  };
  const clear = (chatKey?: string) => remove(actions.deleteMatching(a => chatKey === undefined || a.chatKey === chatKey));
  const prune = () => remove(actions.deleteMatching(a => !live(a)));
  const warning = (key: string, offer?: RetryOffer) => offer?.replayRisk ? "\n" + tr(key, "retryWarning") : "";
  const keyboard = (card: Card, phase: "first" | "models", api?: "switch" | "retry") => {
    const { chatKey, offer } = card, keys = new InlineKeyboard();
    const add = (name: string, kind: Action["kind"], model?: string) => {
      const token = actions.add({ ...card, kind, model }, { expiresAt: card.expires, evictMessage: true });
      keys.text(name, "fr:" + token).row();
    };
    if (phase === "models") {
      for (const item of offer?.modelOptions ?? []) add(item.name, "model", item.value);
      add(tr(chatKey, "retryCancel"), "cancel");
    } else {
      if (offer) add(tr(chatKey, offer.replayRisk ? "retryRiskSend" : "retrySend"), "resend");
      if (offer?.canSwitchModel) add(tr(chatKey, "retryModel"), "choose");
      if (api === "retry") add(tr(chatKey, "providerRetryButton"), "gemini");
      if (api) add(tr(chatKey, "providerApiButton"), "api");
    }
    return keys;
  };
  const attach = async (card: Card, phase: "first" | "models", api?: "switch" | "retry") => {
    const { chatKey, messageId } = card;
    if (!live(card)) return removeProviderButtons(chatKey, messageId);
    prune();
    const reply_markup = keyboard(card, phase, api);
    try {
      if (phase === "models") await host.editText(chatKey, messageId, tr(chatKey, "retryChoose") + warning(chatKey, card.offer), { reply_markup });
      else await host.bot.api.editMessageReplyMarkup(parseChatKey(chatKey).chatId, messageId, { reply_markup });
    } catch (error) {
      actions.deleteMessage(chatKey, messageId);
      await removeProviderButtons(chatKey, messageId); throw error;
    }
    if (!live(card)) { actions.deleteMessage(chatKey, messageId); await removeProviderButtons(chatKey, messageId); }
  };
  // Called inside ordered(), after the final output and optional quota probe have settled.
  const show = async (chatKey: string, offer?: RetryOffer, quota?: { text: string; revision: number; expiresAt: number; api?: "switch" | "retry" }) => {
    const expires = offer?.expiresAt ?? quota?.expiresAt;
    if (expires === undefined) return;
    const card = { chatKey, offer, revision: quota?.revision, expires };
    if (!live(card)) return;
    const body = [quota?.text, offer && tr(chatKey, "retryPrompt")].filter(Boolean).join("\n\n") + warning(chatKey, offer);
    const message = await host.send(chatKey, body);
    if (!live(card) || (!offer && !quota?.api)) return;
    await attach({ ...card, messageId: message.message_id }, "first", quota?.api);
  };
  const handleCallback = async (ctx: Context, data: string, ack: (text: string) => Promise<unknown>) => {
    const chatKey = host.key(ctx), messageId = ctx.callbackQuery?.message?.message_id;
    const token = /^fr:([a-f0-9]{24})$/.exec(data)?.[1];
    // No await, locale mutation, inbound flush or session acquisition before the whole message is claimed.
    const action = token && actions.consume(token, chatKey, messageId, { consumeMessage: true,
      // live() checks the absolute TTL. Don't let an invalid click silently prune unrelated keyboards.
      allowExpired: true, match: a => live(a) && !host.hasPendingInbound(chatKey) });
    if (!action) {
      await ack(t(resolveLocale(ctx.from?.language_code, host.config.locale), "menuExpired")); return;
    }
    const { kind, offer } = action;
    const answered = ack(tr(chatKey, kind === "cancel" ? "retryCancel" : "setting")).catch(host.deliveryError);
    if (kind === "choose") {
      await Promise.all([answered, attach(action, "models")]); return;
    }
    const removal = removeProviderButtons(chatKey, action.messageId);
    if (kind === "cancel") { manager.userInput(chatKey); await Promise.all([answered, removal]); return; }
    if (kind === "api" || kind === "gemini") {
      if (kind === "gemini") await manager.retryLastFailed(chatKey);
      else {
        await manager.switchProvider("gemini_api");
        await host.reply(ctx, tr(chatKey, "providerSwitched", { provider: tr(chatKey, "providerApi") }));
      }
    } else if (offer) {
      const result = await manager.retryFailed(chatKey, offer.failureId, { model: action.model });
      if (result !== "started" && !host.shutdownSignal.aborted && !host.isTopicDeleted(chatKey))
        await host.reply(ctx, tr(chatKey, result === "model_switched_only" ? "retrySwitchedOnly" : result === "busy" ? "taskRunning" : "menuExpired"));
    }
    await Promise.all([answered, removal]);
  };
  return { show, handleCallback, clear, prune };
}
