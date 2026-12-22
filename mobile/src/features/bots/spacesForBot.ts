// The spaces one bot's page lists (botSpaces in botSpace.ts), each app gallery cut down to the bot's own.
import type { Bot, Panel, SpaceSummary } from "@/link/types";
import { botSpaces } from "./botSpace";

export function spacesForBot(spaces: readonly SpaceSummary[] | undefined, panels: readonly Panel[] | undefined, botId: string, bots: readonly Pick<Bot, "id">[]): { spaces: SpaceSummary[]; count: number } {
  const keeper = new Map((panels ?? []).map((panel) => [panel.id, panel.botId]));
  const known = new Set(bots.map((bot) => bot.id));
  let count = 0;
  const list = botSpaces(spaces, panels, botId, bots).map((space) => {
    if (!space.apps) {
      count++;
      return space;
    }
    // An app whose bot is gone is the primary's, as its space would be.
    const apps = space.apps.filter((app) => {
      const owner = keeper.get(app.id);
      return (owner && known.has(owner) ? owner : bots[0]?.id) === botId;
    });
    count += apps.filter((app) => !app.hidden).length;
    return { ...space, apps };
  });
  return { spaces: list, count };
}
