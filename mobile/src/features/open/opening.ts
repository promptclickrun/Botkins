// The links widgets, Live Activities and notifications open (botkins://open/…). Each names the
// computer it is about (`host`) when the phone is paired with several: the phone uses that computer
// first, as a tap on its notification does.
import { openChat } from "@/features/chat/navigate";
import { type Href, router } from "expo-router";
import { FACE_HOME } from "@/features/face/navigation";
import { chatForTap } from "@/features/chat/habits";
import { attempt, startBotThread, switchComputer } from "@/state/link";
import { useApp } from "@/state/store";

/** Uses computer `host` when it is paired and not the one in use. */
export async function switchToHost(host: string | undefined) {
  const { pairing, pairings } = useApp.getState();
  if (host && host !== pairing?.serverId && pairings.some((item) => item.serverId === host)) await switchComputer(host);
}

/** Resolves once the computer in use has said what it has (chats, bots), or after `ms`. */
export function whenSynced(ms = 8000): Promise<boolean> {
  return new Promise((resolve) => {
    if (useApp.getState().synced) return resolve(true);
    const timer = setTimeout(() => {
      stop();
      resolve(false);
    }, ms);
    const stop = useApp.subscribe((state) => {
      if (!state.synced) return;
      clearTimeout(timer);
      stop();
      resolve(true);
    });
  });
}

/** What a widget's tap opens for a Botkin (its Edit Widget choice). */
export type BotOpens = "last" | "new" | "talk";

/** The Botkin's newest one-to-one chat, or a new one. Undefined when a new one couldn't be made. */
export async function lastOrNewChat(botId: string): Promise<string | undefined> {
  const held = chatForTap(useApp.getState().parts.chats ?? [], botId, "latest");
  return held?.id ?? (await attempt(startBotThread(botId)));
}

/**
 * Clears the transient `/open/*` screen, back to Home. Not through the bare root: a page opened over
 * that would swipe back to its blank redirect first. At once, not with goFaceHome's flight: most callers
 * open a page right after, and a late trip Home would close it.
 */
export const showStart = () => router.dismissTo(FACE_HOME as Href);

/** Clear the transient `/open/*` screen before showing Main or the selected thread. */
export function showChat(id: string, main = false) {
  openChat(id, undefined, { resetToHome: true, main });
}

export function showRequest(chatId: string, id: string) {
  router.push({ pathname: "/chat/request", params: { chatId, id } });
}
