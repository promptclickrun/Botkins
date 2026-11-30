// Pure carousel ordering helpers for BotRow.tsx (no React/CSS so Node tests can run them directly).
import { applyCanonicalCarouselOrder, canonicalBotRef } from "../desktop/link/settings-sync.mjs";
import type { Bot, State } from "./types";

const SCOPED_PREFIX = "rh~";

export function parseScopedBotId(id: string): { hostId: string; rawId: string } | null {
  if (!id.startsWith(SCOPED_PREFIX)) return null;
  const sep = id.indexOf("~", SCOPED_PREFIX.length);
  if (sep <= SCOPED_PREFIX.length || sep >= id.length - 1) return null;
  try {
    const hostId = decodeURIComponent(id.slice(SCOPED_PREFIX.length, sep));
    const rawId = id.slice(sep + 1);
    return hostId && rawId ? { hostId, rawId } : null;
  } catch {
    return null;
  }
}

/** Returns the canonical `<serverId>::<rawBotId>` ref (plus raw fallbacks) for a bot in desktop state. */
export function desktopBotRefs(bot: Pick<Bot, "id" | "hostId">, state: Pick<State, "remote">): string[] {
  const parsed = parseScopedBotId(bot.id);
  const rawId = parsed ? parsed.rawId : bot.id;
  const hostId = parsed ? parsed.hostId : bot.hostId && bot.hostId !== "local" ? bot.hostId : state.remote?.using?.id ?? state.remote?.localServerId;
  const canonical = canonicalBotRef(hostId, rawId);
  return canonical && canonical !== rawId ? [canonical, rawId, bot.id] : [rawId, bot.id];
}

/** The canonical ref to persist for a bot in `settings.carouselOrder`. */
export function desktopCarouselRef(bot: Pick<Bot, "id" | "hostId">, state: Pick<State, "remote">): string {
  return desktopBotRefs(bot, state)[0] || bot.id;
}

/** Applies synced `settings.carouselOrder` onto a base list of visible bots. */
export function orderedRowBots<B extends Pick<Bot, "id" | "hostId">>(
  base: B[],
  state: Partial<Pick<State, "settings" | "remote">>,
): B[] {
  const saved = state.settings?.carouselOrder;
  if (!saved?.length || base.length < 2) return base;
  return applyCanonicalCarouselOrder(base, saved, (b) => desktopBotRefs(b, state), !state.remote?.unified);
}
