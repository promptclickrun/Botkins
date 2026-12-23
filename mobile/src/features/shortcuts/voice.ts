import { requireAI } from "@/state/aiPermit";
import { showChat } from "@/features/open/opening";
import { startChatVoice } from "@/features/voice/api";
import { liveProviderFor } from "@/features/voice/state";
import { canTalk } from "@/features/voice/talk";
import { shortcutTarget } from "./target";

/** Called from an authenticated foreground intent after the root navigator has mounted. */
export async function startVoiceShortcut(host: string | undefined, bot: string | undefined, signal: AbortSignal, pending: () => Promise<boolean>) {
  const agent = await shortcutTarget(host, bot, signal);
  agent.check();
  if (!liveProviderFor(agent.id) && !canTalk(agent.id)) throw new Error("Choose a live voice or turn on dictation in Botkins first.");
  await requireAI();
  const chat = await agent.create();
  if (!chat || !(await pending())) return;
  agent.check();
  showChat(chat);
  startChatVoice(chat, agent.id);
}
