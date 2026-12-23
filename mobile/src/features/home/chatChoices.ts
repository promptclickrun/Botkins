import type { Bot } from "@/link/types";
import type { AccessFor } from "./briefActivity";
import { canUseChat } from "./homeBot";

/** The bots a new thread, or a new group on one computer, can start with. */
export function chatChoices(bots: Bot[], access: AccessFor) {
  const counts = new Map<string | undefined, number>();
  const one = bots.filter(bot => {
    const viewer = access(bot.id);
    if (bot.hidden || !viewer?.live || !canUseChat(viewer)) return false;
    counts.set(bot.hostId, (counts.get(bot.hostId) ?? 0) + 1);
    return true;
  });
  return { one, group: one.filter(bot => (counts.get(bot.hostId) ?? 0) > 1) };
}
