// The end of guided setup on the phone: the person's home under the new bot's first chat, once,
// or with Face, Home itself.
// Loaded only when a bot is made or imported from setup, so New bot carries none of this otherwise.
// If the chat can't open (the bot isn't visible yet, a lost connection), home stays and says so.
import { type Href, router } from "expo-router";
import { openBotChat } from "@/features/chat/open";
import { finishFirstRun } from "@/state/firstRun";
import { endSetupUnanswered } from "./LearningQuestion";
import { learningHost } from "@/features/bots/upkeep";
import { startPath, usePrefs } from "@/state/prefs";
import { showToast, useApp } from "@/state/store";

let opened = "";

export async function openFirstChat(botId: string) {
  if (opened === botId) return;
  opened = botId;
  // Setup ends with the bot: an unanswered learning question on that bot's computer is recorded as skipped.
  await endSetupUnanswered(learningHost({ id: botId }, useApp.getState().pairing?.serverId ?? null)).catch(() => {});
  // The bot exists, so setup counts as over at once; a failed save is offered again from Home.
  await finishFirstRun({ shown: true });
  const home = startPath(usePrefs.getState());
  router.replace(home as Href);
  // Face: setup ends by revealing Home, the new bot on the full stage; a tap opens its Main
  // (Face spec, Person → primary bot).
  if (home === "/face") return;
  try {
    await openBotChat(botId);
  } catch {
    showToast("Your bot is ready. Open it from Home.", "info");
  }
}
