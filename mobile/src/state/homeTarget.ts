import type { Prefs, StartBot } from "./prefs";
import { type AppState, useApp } from "./store";
import { idForHost } from "./unified";

/** The primary computer uses bare IDs. Rebuild the route instead of keeping yesterday's primary. */
export function startBotId(state: AppState, target: StartBot | null) {
  if (!target) return null;
  const primary = state.pairing?.serverId;
  if (!primary) return null;
  if (state.unified) {
    const host = state.unifiedHosts.find(h => h.id === target.host && h.included);
    if (!host || (host.memberId ?? (host.member ? null : "owner")) !== target.person) return null;
  } else {
    const you = state.parts.meta?.you;
    const member = state.pairing?.member || (state.parts.team && "me" in state.parts.team);
    const person = you?.kind === "member" ? you.memberId : member ? null : "owner";
    if (primary !== target.host || person !== target.person) return null;
  }
  return idForHost(target.host, target.bot, primary);
}

export function fixedStart(prefs: Pick<Prefs, "mainChat" | "startBot">) {
  return prefs.mainChat === "list" ? null : prefs.startBot;
}

/** Swiping changes the visible bot without changing where Chat opens next time. */
export function homeSelection(prefs: Pick<Prefs, "mainChat" | "startBot" | "startPrimary">) {
  return fixedStart(prefs) ?? (prefs.mainChat === "carousel" && prefs.startPrimary ? "primary" : null);
}

type Selection = ReturnType<typeof homeSelection>;

export function useHomeId(selection: Selection, last: string | null) {
  return useApp(state => selection ? state.browsingHome ?? (selection === "primary" ? null : startBotId(state, selection)) : last);
}

export function browseHome(id: string, fixed: Selection, save: (patch: Partial<Prefs>) => void) {
  if (fixed) useApp.setState({ browsingHome: id });
  else save({ homeBot: id });
}
