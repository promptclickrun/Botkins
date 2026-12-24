// The person's primary bot, as this phone last knew it (`Prefs.primaries`), and whether it is still
// there. The rules are in desktop/src/shared/botSpace.ts: a bot that is gone is asked about, and an
// offline computer is not a missing bot.
import { useEffect, useMemo } from "react";
import type { Bot } from "@/link/types";
import { useBots } from "@/state/hooks";
import { setPrefs, usePrefs, usePrefsReady } from "@/state/prefs";
import { type AppState, useApp } from "@/state/store";
import { hostOfId } from "@/state/unified";
import { type KeptPrimary, keepPrimary, primaryStatus, type PrimaryStatus, replacements } from "./botSpace";

/** The computer (or the unified view that starts with it) and the person. Null until both are known. */
function scopeOf(state: AppState) {
  const host = state.pairing?.serverId;
  if (!host) return null;
  // In unified view the merged meta can belong to another computer.
  if (state.unified) return JSON.stringify(["unified", host, state.unifiedHosts.find((one) => one.id === host)?.memberId ?? "owner"]);
  const meta = state.parts.meta;
  if (!meta || meta.serverId !== host) return null;
  return JSON.stringify([host, meta.you?.kind === "member" ? meta.you.memberId : "owner"]);
}

const NONE: Record<string, KeptPrimary> = {};

export function savePrimary(bot: Pick<Bot, "id" | "name" | "hostId">) {
  const scope = scopeOf(useApp.getState());
  if (scope) setPrefs({ primaries: { ...usePrefs.getState().primaries, [scope]: { id: bot.id, name: bot.name, ...(bot.hostId && { hostId: bot.hostId }) } } });
}

/** The main bot this phone last knew, read once. CarPlay asks without a screen (features/car). */
export function keptPrimary(): KeptPrimary | undefined {
  const scope = scopeOf(useApp.getState());
  return scope ? usePrefs.getState().primaries?.[scope] : undefined;
}

/** Undefined until the computer has answered: what is only remembered can't say a bot is gone. */
export function usePrimary(): { status?: PrimaryStatus; kept?: KeptPrimary } {
  const ready = usePrefsReady();
  const synced = useApp((state) => state.synced);
  const scope = useApp(scopeOf);
  const bots = useBots();
  const kept = usePrefs((prefs) => (scope ? (prefs.primaries ?? NONE)[scope] : undefined));
  const link = useApp((state) => state.link);
  const name = useApp((state) => state.pairing?.name);
  const hosts = useApp((state) => (state.unified ? state.unifiedHosts : undefined));
  return useMemo(() => {
    if (!ready || !synced || !scope) return { kept };
    const offline = hosts ? hosts.filter((host) => host.state !== "online") : link === "online" ? [] : [{ id: kept?.hostId ?? "local", name }];
    return { kept, status: primaryStatus(kept, bots, offline) };
  }, [ready, synced, scope, kept, bots, link, name, hosts]);
}

/** Keeps the saved primary in step while it is there. Mounted once, by the root layout. */
export function useKeepPrimary() {
  const { status, kept } = usePrimary();
  const bots = useBots();
  useEffect(() => {
    if (!status) return;
    const next = keepPrimary(kept, bots, status);
    if (next && next !== kept) savePrimary(next);
  }, [status, kept, bots]);
}

/** Who can take over: shown first means first on the computer in use, so only its own bots. */
export function takeovers(bots: readonly Bot[], leaving: string, primaryHost: string | null) {
  return replacements(bots, leaving).filter((bot) => hostOfId(bot.id, primaryHost) === primaryHost);
}
