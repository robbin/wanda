export function validThreadId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function encodeChatKey(chatId: number | string, threadId?: number): string {
  return validThreadId(threadId) ? `${chatId}:${threadId}` : String(chatId);
}

export function parseChatKey(chatKey: string): { chatId: string; threadId?: number } {
  const match = /^(-?\d+):([1-9]\d*)$/.exec(chatKey);
  if (match && Number.isSafeInteger(Number(match[2]))) return { chatId: match[1]!, threadId: Number(match[2]) };
  return { chatId: chatKey };
}

export function parentChatKey(chatKey: string): string | undefined {
  const { chatId, threadId } = parseChatKey(chatKey);
  return threadId !== undefined ? chatId : undefined;
}
