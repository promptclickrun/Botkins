import { useMemo } from "react";
import type { Bot } from "@/link/types";
import { usePrefs } from "@/state/prefs";
import { useApp } from "@/state/store";
import { unscopeId } from "@/state/unified";
import { useHomeBotWait } from "@/state/useLaunchTiming";
import { applyCanonicalCarouselOrder, canonicalBotRef } from "../../../link-host/settings-sync.mjs";
import type { AccessFor } from "./briefActivity";
import { homeBots, pickHomeBot } from "./homeBot";

/** The bot /main shows, and the bots a sideways swipe there goes through. */
export function useCarousel(bots: Bot[], access: AccessFor) {
  const person = useApp(state => state.parts.meta?.you?.kind === "member" ? state.parts.meta.you.memberId : "owner");
  const saved = usePrefs(prefs => prefs.homeBot);
  const host = useApp(state => state.pairing?.serverId);
  const unified = useApp(state => state.unified);
  const hostCarouselOrder = useApp(state => state.parts.settings?.carouselOrder);
  const scope = JSON.stringify([unified ? "unified" : host, person]);
  const local = usePrefs(prefs => prefs.carouselOrders?.[scope]);
  const order = hostCarouselOrder?.length ? hostCarouselOrder : local;
  const refs = useMemo(() => (entry: Bot) => {
    const raw = unscopeId(entry.id);
    return [canonicalBotRef(entry.hostId ?? host, raw), raw, entry.id];
  }, [host]);
  // One computer keeps its primary first. Across computers, order only the accessible bots.
  const available = useMemo(() => unified ? homeBots(bots, access) : bots, [unified, bots, access]);
  const ordered = useMemo(() => order?.length
    ? applyCanonicalCarouselOrder(available, order, refs, !unified)
    : available, [unified, available, order, refs]);
  const shown = useMemo(() => unified ? ordered : homeBots(ordered), [unified, ordered]);
  const waitHome = useHomeBotWait(shown);
  const bot = waitHome ? undefined : pickHomeBot(shown, saved);
  return { bot, person, shown, unified, waitHome } as const;
}
