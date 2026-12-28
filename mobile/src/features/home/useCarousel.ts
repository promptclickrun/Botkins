import { useMemo } from "react";
import type { Bot } from "@/link/types";
import { usePrefs } from "@/state/prefs";
import { useApp } from "@/state/store";
import { parseScopedId, unscopeId } from "@/state/unified";
import { useHomeBotWait } from "@/state/useLaunchTiming";
import { applyCanonicalCarouselOrder, canonicalBotRef } from "../../../link-host/settings-sync.mjs";
import type { AccessFor } from "./briefActivity";
import { canUseChat, homeBots, pickHomeBot } from "./homeBot";

/** The bots Home offers, in the person's own order. CarPlay shows the same ones (features/car). */
export function carouselBots({ bots, access, order, unified, host }: { bots: Bot[]; access: AccessFor; order?: string[]; unified: boolean; host?: string }): Bot[] {
  const refs = (entry: Bot) => {
    const raw = unscopeId(entry.id);
    return [canonicalBotRef(entry.hostId ?? host, raw), raw, entry.id];
  };
  // One computer keeps its primary first. Across computers, order only the accessible bots.
  const available = unified ? homeBots(bots, access) : bots;
  const ordered = order?.length ? applyCanonicalCarouselOrder(available, order, refs, !unified) : available;
  return unified ? ordered : homeBots(ordered, access);
}

/** The key the phone keeps its own order under: the computer (or all of them) and the person. */
export const carouselScope = (unified: boolean, host: string | undefined, person: string) => JSON.stringify([unified ? "unified" : host, person]);

/** The bot /main shows, and the bots a sideways swipe there goes through. */
export function useCarousel(bots: Bot[], access: AccessFor, landing = false) {
  const person = useApp(state => state.parts.meta?.you?.kind === "member" ? state.parts.meta.you.memberId : "owner");
  const saved = usePrefs(prefs => prefs.homeBot);
  const host = useApp(state => state.pairing?.serverId);
  const unified = useApp(state => state.unified);
  const hostCarouselOrder = useApp(state => state.parts.settings?.carouselOrder);
  const scope = carouselScope(unified, host, person);
  const local = usePrefs(prefs => prefs.carouselOrders?.[scope]);
  const order = hostCarouselOrder?.length ? hostCarouselOrder : local;
  const shown = useMemo(() => carouselBots({ bots, access, order, unified, host }), [bots, access, order, unified, host]);
  // The pool and a personal carousel can both start with a secondary computer. As in
  // state/homeTarget, only the primary computer's ids are unscoped. Don't create a chat on
  // a faster secondary while the primary syncs. Read raw order before homeBots promotes pins.
  const primary = useMemo(() => bots.find(item =>
    !item.hidden && (!unified || !parseScopedId(item.id)) && canUseChat(access(item.id))
  ), [bots, access, unified]);
  const waitHome = useHomeBotWait(shown, !landing);
  const bot = landing ? primary : waitHome ? undefined : pickHomeBot(shown, saved);
  return { bot, primary, person, shown, unified, waitHome } as const;
}
