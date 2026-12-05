// The order of the Threads list and of the chips over it, on the desktop app and the phone. Pure
// logic only: both apps import it (the phone through a re-export), so it has no React, DOM or
// native imports.
//
// The list: chats with a turn under way come first, the newest made first, so a chat stays where
// it is while it works. Every other chat follows by when its last turn ended, the latest first, so
// a chat moves once, when it finishes. A computer from before `createdAt` and `completedAt` sends
// neither, and `time` stands in for both.
//
// The chips: the person's own order (`settings.chatChipOrder`, synced through the computer) names
// chips by value ("all", "unread", "running", "archived", "section:<id>"). The leftmost chip is the
// view Threads opens on.

/** What ordering a chat needs. `time` is the chat's last change, which every computer sends. */
export type ThreadTimes = { id: string; time: number; createdAt?: number; completedAt?: number };

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/** When the chat was made, or its last change on a computer that doesn't say. */
export const createdOf = (chat: ThreadTimes): number => (finite(chat.createdAt) ? chat.createdAt : chat.time);
/** When the chat's last turn ended, or its last change on a computer that doesn't say. */
export const completedOf = (chat: ThreadTimes): number => (finite(chat.completedAt) ? chat.completedAt : chat.time);

const NONE: ReadonlySet<string> = new Set();

/** Compares two chats for the list: active first (newest made first), then the rest by latest completion. Ties keep the id order, so the list never flickers. */
export function threadComparator(active: ReadonlySet<string> = NONE): (a: ThreadTimes, b: ThreadTimes) => number {
  return (a, b) => {
    const aActive = active.has(a.id);
    const bActive = active.has(b.id);
    if (aActive !== bActive) return aActive ? -1 : 1;
    const by = aActive ? createdOf(b) - createdOf(a) : completedOf(b) - completedOf(a);
    if (by) return by;
    const then = aActive ? completedOf(b) - completedOf(a) : createdOf(b) - createdOf(a);
    return then || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  };
}

/** A new list in Threads order. The input is not changed. */
export function orderThreads<T extends ThreadTimes>(chats: readonly T[], active: ReadonlySet<string> = NONE): T[] {
  return [...chats].sort(threadComparator(active));
}

// ── Chips ────────────────────────────────────────────────────────────────────────────────────────

/** A chip's value: a fixed view, or one of the person's sections. */
export type ThreadChipValue = "all" | "unread" | "running" | "archived" | `section:${string}`;

/** `chips` (in their usual order) in the person's `order`: the ones it names first, in its order, then the rest in the usual order. */
export function inChipOrder<C extends { value: string }>(chips: readonly C[], order: readonly string[] = []): C[] {
  const rank = new Map(order.map((value, at) => [value, at]));
  return chips
    .map((chip, at) => ({ chip, at }))
    .sort((a, b) => (rank.get(a.chip.value) ?? order.length + a.at) - (rank.get(b.chip.value) ?? order.length + b.at))
    .map(({ chip }) => chip);
}

/**
 * The order to save: `shown`, then what `saved` names that this device doesn't show (a chip only
 * the other app has, a section on a computer not in view), in their saved order. So the phone and
 * the desktop app can share one order without dropping each other's chips.
 */
export function mergedChipOrder(shown: readonly string[], saved: readonly string[] = []): string[] {
  const here = new Set(shown);
  return [...shown, ...saved.filter((value, at) => !here.has(value) && saved.indexOf(value) === at)];
}

/** The chip order after `value` is dropped at `index` among the others. */
export function chipAt<V extends string>(chips: readonly { value: V }[], value: V, index: number): V[] {
  const rest = chips.map((chip) => chip.value).filter((one) => one !== value);
  rest.splice(Math.max(0, Math.min(index, rest.length)), 0, value);
  return rest;
}

/** The chip order with `value` one place left (-1) or right (1), or null when it is already at that end. */
export function chipMoved<V extends string>(chips: readonly { value: V }[], value: V, by: -1 | 1): V[] | null {
  const at = chips.findIndex((chip) => chip.value === value);
  const to = at + by;
  return at >= 0 && to >= 0 && to < chips.length ? chipAt(chips, value, to) : null;
}

/** The chip a list opens on: the one picked, while it still exists, else the leftmost. */
export function pickedChip<V extends string>(chips: readonly { value: V }[], picked: V | null | undefined, fallback: V): V {
  return picked && chips.some((chip) => chip.value === picked) ? picked : (chips[0]?.value ?? fallback);
}
