import type { Bot, ChatSummary, MessagePin } from "@/link/types";

/** Position in this chat. A Main chat can have several forks with the same message index. */
export const messagePinKey = (pin: Pick<MessagePin, "index" | "fork">) => JSON.stringify([pin.fork ?? null, pin.index]);

export function pinnedMessageRows(chats: ChatSummary[], bots: Map<string, Bot>, needle: string, pinsFor = (chat: ChatSummary) => chat.messagePins) {
  return chats.flatMap(chat => {
    const title = chat.title || bots.get(chat.botId)?.name || "Chat";
    return (pinsFor(chat) ?? [])
      .filter(pin => !needle || (title + " " + pin.preview).toLowerCase().includes(needle))
      .map(pin => ({ chat, title, pin }));
  }).sort((a, b) => b.pin.pinnedAt - a.pin.pinnedAt);
}
