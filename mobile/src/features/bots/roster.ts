// What the Bots page lists, and where one step up or down lands. The order and the groups are
// Home's (homeBots) and the shared rules' (botSpace.ts); this only joins them to the phone's data.
import type { Bot, Section } from "@/link/types";
import type { AccessFor } from "@/features/home/briefActivity";
import { homeBots } from "@/features/home/homeBot";
import { type BotGroup, rosterGroups, searchBots, stepInGroup, wholeOrder } from "./botSpace";

export type RosterItem =
  | { key: string; kind: "head"; title: string; section?: Section }
  | { key: string; kind: "bot"; bot: Bot }
  | { key: "hidden"; kind: "hidden"; count: number };

/** Home's bots in Home's order, then any this person can see but not chat with. */
export function visibleRoster(bots: readonly Bot[], access: AccessFor): Bot[] {
  const home = homeBots(bots, access);
  const shown = new Set(home.map((bot) => bot.id));
  return [...home, ...bots.filter((bot) => !bot.hidden && !shown.has(bot.id))];
}

export function rosterItems({ visible, hidden, sections, query, showHidden }: { visible: readonly Bot[]; hidden: readonly Bot[]; sections?: Section[]; query: string; showHidden: boolean }): { items: RosterItem[]; groups: BotGroup<Bot>[]; named: boolean } {
  const groups = rosterGroups(visible, sections);
  const row = (bot: Bot): RosterItem => ({ key: bot.id, kind: "bot", bot });
  // A search looks through hidden bots too, and reads as one list.
  if (query.trim()) return { items: searchBots([...visible, ...hidden], query).map(row), groups, named: false };
  // The primary and the rest need no headings: the primary's row says so. With pins or sections, each group has its name.
  const named = groups.some((group) => group.id !== "primary" && group.id !== "rest");
  const items = groups.flatMap((group): RosterItem[] => [
    ...(named ? [{ key: "head:" + group.id, kind: "head" as const, title: group.title, section: sections?.find((one) => one.id === group.id) }] : []),
    ...group.bots.map(row),
  ]);
  if (hidden.length) items.push({ key: "hidden", kind: "hidden", count: hidden.length }, ...(showHidden ? hidden.map(row) : []));
  return { items, groups, named };
}

/**
 * One step up or down: the whole order to show, and the part to send. Each computer keeps its own
 * order and its own first bot, so in a view of several a bot only passes bots of its own computer.
 */
export function stepRoster(all: readonly Bot[], visible: readonly Bot[], groups: readonly BotGroup<Bot>[], bot: Bot, by: -1 | 1): { order: string[]; send: string[] } | null {
  const own = (one: Bot) => one.hostId === bot.hostId;
  const next = stepInGroup(visible.filter(own).map((one) => one.id), groups.map((group) => ({ ...group, bots: group.bots.filter(own) })), bot.id, by);
  if (!next) return null;
  const host = all.filter(own);
  const send = wholeOrder(host, next);
  if (send.every((id, index) => id === host[index]!.id)) return null;
  let at = 0;
  return { order: all.map((one) => (own(one) ? send[at++]! : one.id)), send };
}
