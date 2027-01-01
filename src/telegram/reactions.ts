import type { ReactionTypeEmoji } from "grammy/types";
import { normalizeStandardEmoji } from "../core/emoji.js";

// Telegram uses selector-free spellings. Keep hostile or mocking gestures out of native replies.
export const TELEGRAM_REACTION_EMOJIS = [
  "👍", "👎", "❤", "🔥", "🥰", "👏", "😁", "🤔", "🤯", "😱", "😢", "🎉", "🤩", "🙏", "👌", "🕊", "🥱",
  "🥴", "😍", "🐳", "❤‍🔥", "🌚", "🌭", "💯", "🤣", "⚡", "🍌", "🏆", "💔", "🤨", "😐", "🍓", "🍾", "💋",
  "😈", "😴", "😭", "🤓", "👻", "👨‍💻", "👀", "🎃", "🙈", "😇", "😨", "🤝", "✍", "🤗", "🫡", "🎅", "🎄",
  "☃", "💅", "🤪", "🗿", "🆒", "💘", "🙉", "🦄", "😘", "💊", "🙊", "😎", "👾", "🤷‍♂", "🤷", "🤷‍♀", "😡",
] as const satisfies readonly ReactionTypeEmoji["emoji"][];
export type TelegramReactionEmoji = typeof TELEGRAM_REACTION_EMOJIS[number];

const native = new Map<string, TelegramReactionEmoji>(TELEGRAM_REACTION_EMOJIS.map(emoji => [emoji, emoji]));
const semantic = new Map<string, TelegramReactionEmoji>();
function fallback(target: TelegramReactionEmoji, sources: string) {
  for (const source of sources.split(" ")) semantic.set(source, target);
}

fallback("🎉", "🧧 🎆 🎇 🎊 🎂 🍰 🥳 🎈 🎁 🏮 🧨");
fallback("🍾", "🥂 🍻");
fallback("❤", "🫶 💕 💖 💗 💓 💞 💝 ♥ 🤍 🧡 💛 💚 💙 💜");
fallback("🥰", "🌸 🌺 🌷 🌹 🌻 💐 🌼");
fallback("🤗", "☕ 🍵 🫖 🧋 🫂 🥹 ☺ 😊 😌 🌙 ☀ 🌈 🍀 🌱");
fallback("🤩", "✨ 🌟 ⭐");
fallback("🤣", "😂 😄 😃 😀 😆");
fallback("😁", "😅 😉 😜 😋");
fallback("🙈", "🤭 🫣");
fallback("🔥", "💪 🚀 🎯");
fallback("👏", "🙌 ✅");
fallback("🏆", "🥇 🏅 👑");
fallback("🤔", "🧐 💡 📌");
fallback("✍", "📝 📚");
fallback("👨‍💻", "💻 👩‍💻");
fallback("😢", "😔 😞 😟 😮‍💨 🌧");
fallback("😴", "😪");

export function resolveTelegramReaction(emoji: string): TelegramReactionEmoji | undefined {
  const canonical = normalizeStandardEmoji(emoji);
  if (!canonical) return;
  const key = canonical.replaceAll("\uFE0F", "");
  const exact = native.get(key);
  if (exact) return exact;
  const base = key.replace(/\p{Emoji_Modifier}/gu, "");
  return native.get(base) ?? semantic.get(base);
}
