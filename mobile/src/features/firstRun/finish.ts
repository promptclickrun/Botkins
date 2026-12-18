// The end of guided setup on the phone: the person's home under the new bot's first chat.
// Loaded only when a bot is created from setup, so New bot carries none of this otherwise.
import { type Href, router } from "expo-router";
import { openBotChat } from "@/features/chat/open";
import { finishFirstRun } from "@/state/firstRun";
import { startPath, usePrefs } from "@/state/prefs";

export async function openFirstChat(botId: string) {
  await finishFirstRun();
  router.replace(startPath(usePrefs.getState()) as Href);
  await openBotChat(botId);
}
