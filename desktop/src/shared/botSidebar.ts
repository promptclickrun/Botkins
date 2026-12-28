// Both sidebars use visible roster order, primary first. A bot appears only once.
export type BotFilter = "All bots" | "Pinned" | "Needs you";
export function sidebarGroups<T extends { id: string; pinned?: boolean }>(roster: readonly T[], filter: BotFilter, waiting: (id: string) => number, primary: string | null = roster[0]?.id ?? null) {
  if (filter === "Needs you") return [{ name: filter, bots: roster.filter(bot => waiting(bot.id) > 0) }];
  const pinned = roster.filter(bot => bot.id === primary || bot.pinned);
  const groups = [{ name: "Pinned", bots: pinned }];
  if (filter === "Pinned") return groups;
  groups.push({ name: "Other bots", bots: roster.filter(bot => bot.id !== primary && !bot.pinned) });
  return groups.filter(group => group.bots.length);
}
