import { basename } from "node:path";
import { InlineKeyboard, type Context } from "grammy";
import { MAX_CWD_BOOKMARKS, type CwdBookmark } from "../config.js";
import { resolveLocale, t, type Locale } from "../i18n.js";
import { redact } from "../logger.js";
import { CardActionStore, clearCardButtons, type BoundCardAction } from "./action-store.js";
import { parseChatKey } from "./topics.js";
import { MENU_TTL, type TelegramUiHost } from "./ui-host.js";

interface CwdAction extends BoundCardAction { rawPath: string; path: string }
interface CwdCard { messageId?: number; expires: number }

function buttonLabels(bookmarks: CwdBookmark[], current: string, locale: Locale): string[] {
  const clean = (value: string) => [...redact(value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "").trim(), locale)].slice(0, 32).join("");
  const used = new Set<string>();
  return bookmarks.map(({ label, rawPath, path }) => {
    const base = clean(label) || clean(basename(rawPath)) || t(locale, "cwdDefault");
    let name = base;
    for (let i = 2; used.has(name); i++) {
      const suffix = ` (${i})`;
      name = [...base].slice(0, 32 - suffix.length).join("") + suffix;
    }
    used.add(name);
    return path === current ? "✓ " + name : name;
  });
}

export function createCwdUi(host: TelegramUiHost) {
  const { bot, config, manager, shutdownSignal, isTopicDeleted, ct, key, reply, deliveryError } = host;
  const actions = new CardActionStore<CwdAction>(256, MENU_TTL);
  // Identity survives token consumption, so superseding a card also cancels pending sends and queued clicks.
  const cards = new Map<string, CwdCard>();
  const live = (chatKey: string, card: CwdCard) => cards.get(chatKey) === card && card.expires > Date.now() &&
    !shutdownSignal.aborted && !isTopicDeleted(chatKey);

  function clearChat(chatKey: string, remove = true) {
    const card = cards.get(chatKey);
    cards.delete(chatKey);
    actions.deleteChat(chatKey);
    const id = card?.messageId;
    if (remove && id !== undefined && !shutdownSignal.aborted && !isTopicDeleted(chatKey))
      host.deliver(() => clearCardButtons(host, chatKey, id), "best-effort");
  }
  function clear() { for (const chatKey of cards.keys()) clearChat(chatKey); }
  function prune() {
    actions.prune();
    for (const [chatKey, card] of cards) if (card.expires <= Date.now()) clearChat(chatKey, false);
  }

  function renderCwdView(ctx: Context) {
    const state = manager.snapshot(key(ctx)).state;
    return ct(ctx, "cwdView", { cwd: state.activeSessionCwd ?? ct(ctx, "notCreated"), defaultCwd: state.defaultCwd }) +
      (config.knowledgeRoot ? "\n" + ct(ctx, "knowledgeRoot", { path: config.knowledgeRoot }) : "");
  }

  function bookmarksFor(ctx: Context) {
    // Config paths are already canonical. Never follow a changed link to silently update the expected target.
    const bookmarks = new Map<string, CwdBookmark>();
    const add = (path: string, label: string) => bookmarks.set(path, { label, path, rawPath: path });
    add(manager.memoryOptions().defaultCwd, ct(ctx, "cwdDefault"));
    if (config.knowledgeRoot) add(config.knowledgeRoot, ct(ctx, "cwdKnowledge"));
    for (const item of config.cwdBookmarks?.slice(0, MAX_CWD_BOOKMARKS) ?? []) bookmarks.set(item.path, item);
    return [...bookmarks.values()];
  }

  async function show(ctx: Context) {
    const chatKey = key(ctx);
    clearChat(chatKey);
    const card: CwdCard = { expires: Date.now() + MENU_TTL };
    cards.set(chatKey, card);
    try {
      await host.flushInbound(chatKey);
      if (!live(chatKey, card)) return;
      const current = manager.snapshot(chatKey).state.defaultCwd, bookmarks = bookmarksFor(ctx);
      const messageId = await reply(ctx, renderCwdView(ctx));
      if (!live(chatKey, card)) return;
      if (!bookmarks.some(b => b.path !== current)) { cards.delete(chatKey); return; }
      card.messageId = messageId;
      card.expires = Date.now() + MENU_TTL;
      const labels = buttonLabels(bookmarks, current, manager.locale(chatKey));
      const keyboard = new InlineKeyboard();
      bookmarks.forEach(({ rawPath, path }, i) => {
        const token = actions.add({ chatKey, messageId, rawPath, path }, { evictMessage: true, expiresAt: card.expires });
        if (i % 2 === 0 && i > 0) keyboard.row();
        keyboard.text(labels[i]!, "cwd:" + token);
      });
      await bot.api.editMessageReplyMarkup(parseChatKey(chatKey).chatId, messageId, { reply_markup: keyboard });
      if (!live(chatKey, card) && !shutdownSignal.aborted && !isTopicDeleted(chatKey)) await clearCardButtons(host, chatKey, messageId);
    } catch (error) {
      if (cards.get(chatKey) === card) clearChat(chatKey, false);
      throw error;
    }
  }

  async function handleCallback(ctx: Context, token: string, ack: (text: string) => Promise<unknown>) {
    const chatKey = key(ctx), messageId = ctx.callbackQuery?.message?.message_id;
    const action = ctx.from?.id === ctx.chat?.id
      ? actions.consume(token, chatKey, messageId, { consumeMessage: true }) : undefined;
    const card = cards.get(chatKey);
    if (!action || !card || card.messageId !== messageId || !live(chatKey, card) || !manager.canSetCwdBookmark(chatKey)) {
      // Even reading manager.locale() would allocate a runtime for a forged/deleted topic.
      await ack(t(resolveLocale(ctx.from?.language_code, config.locale), "menuExpired")).catch(deliveryError);
      return;
    }
    const valid = () => live(chatKey, card);
    let edited = false;
    try {
      const same = manager.snapshot(chatKey).state.defaultCwd === action.path;
      await ack(ct(ctx, same ? "cwdUnchanged" : "processing")).catch(deliveryError);
      if (same || !valid() || !manager.canSetCwdBookmark(chatKey)) return;
      await host.flushInbound(chatKey);
      if (!valid()) return;
      const result = await manager.setCwdBookmark(chatKey, action.rawPath, action.path, valid);
      if (!valid()) return;
      // Delivery is outside the state transaction: an edit failure must never report a failed switch.
      const status = result === "applied" ? "cwdUpdated" : result === "unchanged" ? "cwdUnchanged" : "operationExpired";
      try {
        await host.editText(chatKey, action.messageId, renderCwdView(ctx) + "\n" + ct(ctx, status), { reply_markup: { inline_keyboard: [] } });
        edited = true;
      } catch (error) { deliveryError(error); }
    } finally {
      if (cards.get(chatKey) === card) clearChat(chatKey, !edited);
    }
  }

  return { show, handleCallback, clearChat, clear, prune };
}
