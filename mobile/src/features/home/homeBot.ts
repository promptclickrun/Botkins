// The first tab's bot: the one the person was last with there, or their primary bot (the first in
// the computer's order). No React Native imports, so tests/home-bot.test.ts runs it.
import type { Bot, ChatSummary } from "@/link/types";
import { chatForTap } from "@/features/chat/habits";

type Listed = Pick<Bot, "id" | "hidden" | "pinned">;

/**
 * The bots the first tab offers, in order: the primary bot, the pinned ones, then the rest as the
 * computer keeps them. Hidden bots are left out, so a hidden primary hands over to the next bot.
 */
export function homeBots<B extends Listed>(bots: readonly B[]): B[] {
  const [primary, ...others] = bots.filter((bot) => !bot.hidden);
  if (!primary) return [];
  return [primary, ...others.filter((bot) => bot.pinned), ...others.filter((bot) => !bot.pinned)];
}

/**
 * Reapply the phone's order to fresh bot objects. The computer still owns primary, pins and visibility.
 * `keepFirst` false (unified view) sorts the first bot too: there the whole row is the phone's own order.
 */
export function carouselOrder<B extends Listed>(bots: B[], saved?: readonly string[], keepFirst = true): B[] {
  if (!saved?.length || bots.length < 2) return bots;
  const rank = new Map(saved.map((id, index) => [id, index]));
  const byRank = (a: B, b: B) => (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity);
  if (!keepFirst) return [...bots].sort(byRank);
  const [primary, ...rest] = bots;
  return [primary, ...rest.sort(byRank)];
}

/** The ids with `id` moved to place `to`, anywhere in the row. Undefined when nothing changes. */
export function movedOrder(ids: readonly string[], id: string, to: number): string[] | undefined {
  const from = ids.indexOf(id);
  if (from < 0) return undefined;
  const place = Math.max(0, Math.min(ids.length - 1, Math.round(to)));
  if (place === from) return undefined;
  const next = ids.filter((entry) => entry !== id);
  next.splice(place, 0, id);
  return next;
}

/** Replace the slots currently on this phone, preserving unavailable computers' places. */
export function rememberCarousel(previous: readonly string[], visible: string[]): string[] {
  const known = new Set(visible);
  let index = 0;
  return [...previous.map(id => known.has(id) ? visible[index++] : id), ...visible.slice(index)];
}

/** The bot the tab shows: the saved one while it is still offered, otherwise the first. */
export function pickHomeBot<B extends Listed>(shown: readonly B[], saved: string | null | undefined): B | undefined {
  return shown.find((bot) => bot.id === saved) ?? shown[0];
}

/** How long the first tab waits for the saved bot's computer before it shows the first bot instead. */
export const HOME_BOT_WAIT_MS = 2500;

/**
 * Whether the first tab should wait for the saved bot instead of falling back to the first one. Only
 * in unified view, where a fast computer can sync before the one that holds the saved bot: without
 * the wait the tab opens the wrong bot's chat and then jumps. It waits while an included computer is
 * still connecting, for HOME_BOT_WAIT_MS at most.
 */
export function waitingForHomeBot({ saved, shown, unified, unifiedHosts, elapsedMs }: {
  saved: string | null | undefined;
  shown: readonly { id: string }[];
  unified: boolean;
  unifiedHosts: readonly { included: boolean; state: string }[];
  elapsedMs: number;
}): boolean {
  if (!saved || !unified || elapsedMs >= HOME_BOT_WAIT_MS) return false;
  if (shown.some((bot) => bot.id === saved)) return false;
  return unifiedHosts.some((host) => host.included && host.state === "connecting");
}

/**
 * The chat the tab shows for a bot: its Main chat where the computer has one for each bot and
 * person, otherwise its latest chat. `make` says what to do when there is none yet: a Main chat is
 * the computer's to make without a word from the person; an ordinary chat waits for a tap.
 */
export function homeChat(chats: ChatSummary[], botId: string, main: boolean, person = "owner"): { id: string } | { make: "main" | "ask" } {
  const held = chatForTap(chats, botId, main ? "main" : "latest", person);
  return held ? { id: held.id } : { make: main ? "main" : "ask" };
}
