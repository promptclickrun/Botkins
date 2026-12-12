// The start screen and All stay on the bar. Every tab can move.

/** Projects uses the studio route so /projects still opens the standalone list. */
export const TABS = [
  { id: "index", label: "Bot" },
  { id: "chats", label: "Threads" },
  { id: "projects", label: "Projects" },
  { id: "spaces", label: "Spaces" },
  { id: "work", label: "Work" },
  { id: "market", label: "Market" },
  { id: "all", label: "All" },
] as const;
export type TabId = (typeof TABS)[number]["id"];
/** A tab a person can put on the bar or take off it. The start screen and All always stay. */
export type PinId = Exclude<TabId, "index" | "all">;

export const PINNABLE: PinId[] = ["chats", "projects", "spaces", "work", "market"];
/** iPhone shows five tabs: the bot, All, and three of the person's own. */
export const BAR_MAX = 3;
export const USUAL_BAR: PinId[] = ["chats", "projects"];

// Projects is a phone-only pin. Desktop sync must neither erase it nor replace the new default.
export function barFromSidebar(saved: readonly PinId[], incoming: readonly PinId[]): PinId[] {
  const index = saved.indexOf("projects");
  if (index < 0) return barOf(incoming);
  if (saved.join() === USUAL_BAR.join() && incoming.join() === "chats,work") return USUAL_BAR;
  const next = barOf(incoming).filter((id) => id !== "projects").slice(0, BAR_MAX - 1);
  return [...next.slice(0, index), "projects", ...next.slice(index)];
}
/**
 * The bar phones started with while Home was a tab of its own. Home is the first tab's other look
 * now (`prefs.mainChat`), so it is no longer a tab to pin: a phone still on this bar gets the usual one.
 */
const HOME_USUAL = ["home", "work"];

export const isPin = (id: unknown): id is PinId => PINNABLE.includes(id as PinId);

/** A saved bar made whole: names it doesn't know dropped, each tab once, three at most. */
export function barOf(saved: unknown): PinId[] {
  if (!Array.isArray(saved) || saved.join() === HOME_USUAL.join()) return USUAL_BAR;
  return saved.filter(isPin).filter((id, at, all) => all.indexOf(id) === at).slice(0, BAR_MAX);
}

/** The five tabs before the bar could be changed, in their usual order ("index" was Home). */
const OLD_USUAL = ["index", "chats", "spaces", "work", "market"];

/**
 * The bar for a phone that saved the old order of five tabs. A person who had put them in their own
 * order keeps the first three of it; one who never did gets the usual bar.
 */
export function barFromOrder(saved: unknown): PinId[] {
  if (!Array.isArray(saved)) return USUAL_BAR;
  const kept = saved.filter((id): id is string => typeof id === "string" && OLD_USUAL.includes(id)).filter((id, at, all) => all.indexOf(id) === at);
  const order = [...kept, ...OLD_USUAL.filter((id) => !kept.includes(id))];
  if (order.join() === OLD_USUAL.join()) return USUAL_BAR;
  // "index" was Home then, and Home is no tab to pin: the rest keep their order.
  return barOf(order.filter((id) => id !== "index"));
}

/** Keep the positions of the two permanent tabs local. All and the desktop sidebar can
 * still change which pins fill the other slots, and in which order. */
export function barLayoutOf(saved: unknown): TabId[] {
  if (!Array.isArray(saved)) return [];
  const layout = saved.filter((id): id is TabId => id === "index" || id === "all" || isPin(id));
  return layout.includes("index") && layout.includes("all") ? [...new Set(layout)] : [];
}

export function barTabs(bar: readonly PinId[], brief = false, layout?: readonly TabId[]): TabId[] {
  if (!layout?.length) {
    if (brief && bar[0] === "chats") return ["chats", "index", ...bar.slice(1), "all"];
    return ["index", ...bar, "all"];
  }
  let next = 0;
  const tabs = layout.filter(id => !isPin(id) || bar.includes(id)).map(id => isPin(id) ? bar[next++] : id);
  // Extra pins go after the last pin, or before a trailing All on a two-tab bar.
  const last = tabs.findLastIndex(isPin);
  tabs.splice(last >= 0 ? last + 1 : tabs.at(-1) === "all" ? tabs.length - 1 : tabs.length, 0, ...bar.slice(next));
  return tabs;
}

/** A drag or accessibility move in Settings. Only optional tabs can leave the bar. */
export function moveTab(tabs: readonly TabId[], id: TabId, to: number | null): TabId[] {
  if (to === null && !isPin(id)) return [...tabs];
  const next = tabs.filter(tab => tab !== id);
  if (to === null) return next;
  next.splice(Math.max(0, to), 0, id);
  if (next.length > BAR_MAX + 2) {
    const bumped = next.findLastIndex(tab => tab !== id && isPin(tab));
    next.splice(bumped, 1);
  }
  return next;
}

/**
 * The bar with `id` at place `index`. A full bar makes room: its last tab (never `id`) comes off,
 * and `bumped` names it.
 */
export function withPin(bar: readonly PinId[], id: PinId, index: number): { bar: PinId[]; bumped: PinId | null } {
  const rest = bar.filter((one) => one !== id);
  rest.splice(Math.max(0, Math.min(index, rest.length)), 0, id);
  if (rest.length <= BAR_MAX) return { bar: rest, bumped: null };
  const last = rest[rest.length - 1] === id ? rest.length - 2 : rest.length - 1;
  const [bumped] = rest.splice(last, 1);
  return { bar: rest, bumped };
}

export const withoutPin = (bar: readonly PinId[], id: PinId): PinId[] => bar.filter((one) => one !== id);

/** The bar with `id` one place earlier (-1) or later (1), or null when it is not on it or already at that end. */
export function withPinMoved(bar: readonly PinId[], id: PinId, by: -1 | 1): PinId[] | null {
  const to = bar.indexOf(id) + by;
  return bar.includes(id) && to >= 0 && to < bar.length ? withPin(bar, id, to).bar : null;
}

/**
 * The word under the first tab: the bot's name when it is one short word, as the other labels are
 * (a long label widens its tab into the next one), otherwise its first word, otherwise "Bot".
 */
export function botTabLabel(name: string | undefined): string {
  const first = (name ?? "").trim().split(/\s+/)[0] ?? "";
  return first.length > 0 && first.length <= 8 ? first : "Bot";
}
