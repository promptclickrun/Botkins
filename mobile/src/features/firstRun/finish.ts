// The end of guided setup on the phone: Home, with the new bot on it, once.
// Loaded only when a bot is made or imported from setup, so New bot carries none of this otherwise.
import { finishFirstRun } from "@/state/firstRun";
import { endSetupUnanswered } from "./LearningQuestion";
import { learningHost } from "@/features/bots/upkeep";
import { goFaceHome } from "@/features/face/navigation";
import { useApp } from "@/state/store";

let opened = "";

export async function openFirstChat(botId: string) {
  if (opened === botId) return;
  opened = botId;
  // Setup ends with the bot: an unanswered learning question on that bot's computer is recorded as skipped.
  await endSetupUnanswered(learningHost({ id: botId }, useApp.getState().pairing?.serverId ?? null)).catch(() => {});
  // The bot exists, so setup counts as over at once; a failed save is offered again from Home.
  await finishFirstRun({ shown: true });
  // Setup ends by revealing Home, the new bot on the full stage; a tap opens its Main chat
  // (Face spec, Person → primary bot).
  goFaceHome();
}
