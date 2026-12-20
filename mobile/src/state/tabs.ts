// Chat, Inbox and More always stay on the bar. Every tab can move.

/** Projects uses the studio route so /projects still opens the standalone list. */
export const TABS = [
  { id: "index", label: "Chat" },
  { id: "inbox", label: "Inbox" },
  { id: "chats", label: "Threads" },
  { id: "projects", label: "Projects" },
  { id: "spaces", label: "Spaces" },
  { id: "work", label: "Work" },
  { id: "market", label: "Market" },
  { id: "all", label: "All" },
] as const;
export type TabId = (typeof TABS)[number]["id"];
export type AppTab = `app:${string}`;
export type SavedTab = TabId | AppTab;
export type SavedPin = PinId | AppTab;
export const appTab = (id: string): AppTab => `app:${id}`;
export const isAppTab = (id: unknown): id is AppTab => typeof id === "string" && /^app:[^\r\n\0]{1,400}$/.test(id);
export const isRouteTab = (id: SavedTab): id is TabId => !isAppTab(id);
/** The tabs that never leave the bar: Chat, Inbox and More (All). */
export const PERMANENT: readonly TabId[] = ["index", "inbox", "all"];
/** A tab a person can put on the bar or take off it. */
export type PinId = Exclude<TabId, "index" | "inbox" | "all">;

export const PINNABLE: PinId[] = ["chats", "projects", "spaces", "work", "market"];
/** iPhone shows five tabs: Chat, Inbox, More and two of the person's own. */
export const BAR_MAX = 2;
export const USUAL_BAR: PinId[] = ["chats"];
/** Saved bars before this version had the start screen as their only first tab. */
export const BAR_VERSION = 2;

export const isPin = (id: unknown): id is SavedPin => isAppTab(id) || PINNABLE.includes(id as PinId);
const isPermanent = (id: unknown): id is TabId => PERMANENT.includes(id as TabId);

/** A saved bar made whole: names it doesn't know dropped, each tab once, two at most. */
export function barOf(saved: unknown): SavedPin[] {
  if (!Array.isArray(saved)) return [...USUAL_BAR];
  return saved.filter(isPin).filter((id, at, all) => all.indexOf(id) === at).slice(0, BAR_MAX);
}

/** A saved layout made whole. It keeps the place of each permanent tab and each pin. */
export function barLayoutOf(saved: unknown): SavedTab[] {
  if (!Array.isArray(saved)) return [];
  const layout = [...new Set(saved.filter((id): id is SavedTab => isPermanent(id) || isPin(id)))];
  return PERMANENT.every(id => layout.includes(id)) ? layout : [];
}

// ---- Bars saved before Chat and Inbox were separate tabs (no `barVersion`).

const OLD_DEFAULTS = ["chats,projects", "chats,work", "home,work"];
/** The five tabs before the bar could be changed, in their usual order ("index" was Home). */
const OLD_USUAL = ["index", "chats", "spaces", "work", "market"];

/**
 * The bar for a phone that saved the old order of five tabs. A person who had put them in their own
 * order keeps the first pins of it; one who never did gets the usual bar.
 */
export function barFromOrder(saved: unknown): SavedPin[] {
  if (!Array.isArray(saved)) return [...USUAL_BAR];
  const kept = saved.filter((id): id is string => typeof id === "string" && OLD_USUAL.includes(id)).filter((id, at, all) => all.indexOf(id) === at);
  const order = [...kept, ...OLD_USUAL.filter((id) => !kept.includes(id))];
  if (order.join() === OLD_USUAL.join()) return [...USUAL_BAR];
  // "index" was Home then, and Home is no tab to pin: the rest keep their order.
  return barOf(order);
}

/**
 * The saved bar and layout, upgraded once. An untouched old default becomes Chat, Threads, Inbox,
 * More. Keep a chosen order and put Inbox beside Chat in the old start screen's slot.
 */
export function readBar(saved: { bar?: unknown; barLayout?: unknown; tabOrder?: unknown; barVersion?: unknown }): { bar: SavedPin[]; barLayout: SavedTab[] } {
  if (saved.barVersion === BAR_VERSION) return { bar: barOf(saved.bar), barLayout: barLayoutOf(saved.barLayout) };
  const layout = Array.isArray(saved.barLayout) ? saved.barLayout.filter((id): id is TabId => id === "index" || id === "all" || isPin(id)) : [];
  const oldLayout = layout.includes("index") && layout.includes("all") ? [...new Set(layout)] : [];
  if (!Array.isArray(saved.bar)) return { bar: barFromOrder(saved.tabOrder), barLayout: [] };
  const untouched = OLD_DEFAULTS.includes(saved.bar.join()) && !oldLayout.length;
  if (untouched) return { bar: [...USUAL_BAR], barLayout: [] };
  // A third pin added to the old default takes priority over the inherited Projects pin.
  const pins = [...new Set(saved.bar.filter(isPin))];
  const bar = pins.length > BAR_MAX && pins[0] === "chats" && pins[1] === "projects" && !oldLayout.length
    ? barOf(pins.filter(id => id !== "projects")) : barOf(pins);
  if (!oldLayout.length) return { bar, barLayout: [] };
  const barLayout = oldLayout.filter(id => !isPin(id) || bar.includes(id));
  barLayout.splice(barLayout.indexOf("index") + 1, 0, "inbox");
  return { bar, barLayout };
}

/** The tabs on the bar, in order. Pins fill the pin places of a saved layout. */
export function barTabs(bar: readonly SavedPin[], layout?: readonly SavedTab[]): SavedTab[] {
  if (!layout?.length) {
    // Only the usual bar changes. Older custom pin sets may have no explicit layout.
    if (bar.length === 1 && bar[0] === "chats") return ["index", "chats", "inbox", "all"];
    return ["index", "inbox", ...bar, "all"];
  }
  let next = 0;
  const tabs = layout.filter(id => !isPin(id) || bar.includes(id)).map(id => isPin(id) ? bar[next++] : id);
  // Extra pins go after the last pin, or before a trailing All when the bar has no pin yet.
  const last = tabs.findLastIndex(isPin);
  tabs.splice(last >= 0 ? last + 1 : tabs.at(-1) === "all" ? tabs.length - 1 : tabs.length, 0, ...bar.slice(next));
  return tabs;
}

/** A drag or accessibility move in Settings. Only optional tabs can leave the bar. */
export function moveTab(tabs: readonly SavedTab[], id: SavedTab, to: number | null): SavedTab[] {
  if (to === null && !isPin(id)) return [...tabs];
  const next = tabs.filter(tab => tab !== id);
  if (to === null) return next;
  next.splice(Math.max(0, to), 0, id);
  if (next.length > BAR_MAX + PERMANENT.length) {
    const bumped = next.findLastIndex(tab => tab !== id && isPin(tab));
    next.splice(bumped, 1);
  }
  return next;
}

/** Apply availability after restoring the order. A missing host must never shift a different app into its slot. */
export function visibleTabs(bar: readonly SavedPin[], layout: readonly SavedTab[], places: readonly string[], apps: readonly AppTab[]) {
  return barTabs(bar, layout).filter(id => isAppTab(id) ? places.includes("spaces") && apps.includes(id) : !isPin(id) || places.includes(id));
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
