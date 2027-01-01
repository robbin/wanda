export const MAX_REACTION_EMOJI_LENGTH = 32;

const standardEmoji = /^\p{RGI_Emoji}$/v;

/** Accept a single RGI emoji, restoring omitted emoji presentation selectors only. */
export function normalizeStandardEmoji(raw: string): string | undefined {
  if (!raw || raw.length > MAX_REACTION_EMOJI_LENGTH || /[\s\p{Cc}\uFE0E]/u.test(raw) || raw.includes("\uFE0F\uFE0F")) return;
  if (standardEmoji.test(raw)) return raw;

  const candidates = [raw + "\uFE0F"];
  if (raw.includes("\u200D")) {
    const withZwj = raw.replace(/(?<!\uFE0F)\u200D/g, "\uFE0F\u200D");
    candidates.push(withZwj, withZwj + "\uFE0F");
  }
  return candidates.find(value => value.length <= MAX_REACTION_EMOJI_LENGTH && standardEmoji.test(value));
}

export function isStandardEmoji(raw: string): boolean {
  return normalizeStandardEmoji(raw) !== undefined;
}
