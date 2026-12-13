import { showChat } from "@/features/open/opening";
import { chatForTap } from "@/features/chat/habits";
import { useApp } from "@/state/store";
import { shortcutTarget } from "./target";

export type ShortcutChatDestination = "latest" | "new";

/** Opens the selected Botkin's latest chat, or makes one new chat, after the selected host is ready. */
export async function startOpenShortcut(
  host: string | undefined,
  bot: string | undefined,
  destination: ShortcutChatDestination,
  signal: AbortSignal,
  botHost?: string,
) {
  const agent = await shortcutTarget(host, bot, signal, botHost);
  agent.check();
  const latest = destination === "latest" ? chatForTap(useApp.getState().parts.chats ?? [], agent.id, "latest") : undefined;
  const chat = latest?.id ?? await agent.create();
  if (!chat) throw new Error("The chat could not be opened.");
  agent.check();
  showChat(chat);
}
