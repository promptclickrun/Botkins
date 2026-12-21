import { useMemo } from "react";
import type { Bot } from "@/link/types";
import { fixedStart, homeSelection, useHomeId } from "@/state/homeTarget";
import { usePrefs } from "@/state/prefs";
import { useApp } from "@/state/store";
import { unscopeId } from "@/state/unified";
import { useHomeBotWait } from "@/state/useLaunchTiming";
import { applyCanonicalCarouselOrder, canonicalBotRef } from "../../../link-host/settings-sync.mjs";
import type { AccessFor } from "./briefActivity";
import { homeBots, pickHomeBot } from "./homeBot";
import { useHeldOrder } from "./useHeldOrder";

/** The drawer's shortcut and the carousel must agree when there is no saved, accessible bot. */
export function useCarousel(bots: Bot[], access: AccessFor) {
  const person = useApp(state => state.parts.meta?.you?.kind === "member" ? state.parts.meta.you.memberId : "owner");
  const fixed = usePrefs(fixedStart);
  const selection = usePrefs(homeSelection);
  const saved = useHomeId(selection, usePrefs(prefs => prefs.homeBot));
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
  const held = useHeldOrder(ordered);
  const shown = useMemo(() => unified ? ordered : homeBots(held.shown), [unified, ordered, held.shown]);
  const waitHome = useHomeBotWait(shown);
  // A person's carousel order can move the primary agent in Unified without
  // making another agent the landing chat.
  const target = saved ?? (selection === "primary" && unified ? available[0]?.id : null);
  const bot = waitHome ? undefined : pickHomeBot(shown, target);
  return { bot, fixed, selection, held, hostCarouselOrder, person, refs, scope, shown, unified, waitHome } as const;
}
