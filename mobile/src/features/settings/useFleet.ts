// The fleet as screens read it: the computers (fleet.ts) and each one's update, read over its own
// link while a screen that shows them is in view.
import { useEffect } from "react";
import type { Meta } from "@/link/types";
import { useBots, usePart } from "@/state/hooks";
import { readHostUpdate, useFleet } from "@/state/fleet";
import { hostView, pooledEntries } from "@/state/link";
import { usePrefs } from "@/state/prefs";
import { useApp } from "@/state/store";
import { useAppActive } from "@/state/useAppActive";
import { useOnShow } from "@/ui";
import { type FleetHost, fleetHosts } from "./fleet";

export function useFleetHosts(): FleetHost[] {
  const unified = useApp((state) => state.unified);
  const unifiedHosts = useApp((state) => state.unifiedHosts);
  const pairings = useApp((state) => state.pairings);
  const current = useApp((state) => state.pairing?.serverId);
  const link = useApp((state) => state.link);
  const meta = usePart("meta");
  const bots = useBots().length;
  const order = usePrefs((prefs) => prefs.computerOrder);
  // The pool is not a store; `unifiedHosts` changes with it, so this is read again then.
  const metas = unified ? Object.fromEntries(pooledEntries().map((entry) => [entry.pairing.serverId, entry.parts.meta])) : undefined;
  return fleetHosts({ unified, unifiedHosts, pairings, current, link, meta, metas, bots, order });
}

/** A computer's own `meta`: from its link in unified view, else the one the phone holds when it is that computer. */
export function useHostMeta(id: string | undefined): Meta | undefined {
  const meta = usePart("meta");
  const current = useApp((state) => state.pairing?.serverId);
  useApp((state) => state.unifiedHosts);
  if (!id) return undefined;
  const pooled = pooledEntries().find((entry) => entry.pairing.serverId === id)?.parts.meta;
  if (pooled) return pooled;
  return meta?.serverId === id || (!meta?.serverId && id === current) ? meta : undefined;
}

/**
 * One computer as its own link sees it (`hostView`), redrawn when its parts or link change: what
 * the computer's page reads so it shows and changes that computer, never the one Settings is for.
 */
export function useHostView(id: string) {
  useApp((state) => state.parts);
  useApp((state) => state.link);
  useApp((state) => state.route);
  useApp((state) => state.unifiedHosts);
  useApp((state) => state.pairings);
  return hostView(id);
}

/** `meta` for every known computer, keyed by serverId. */
export function useHostMetas(): Record<string, Meta | undefined> {
  const meta = usePart("meta");
  const current = useApp((state) => state.pairing?.serverId);
  useApp((state) => state.unifiedHosts);
  const out: Record<string, Meta | undefined> = {};
  for (const entry of pooledEntries()) out[entry.pairing.serverId] = entry.parts.meta;
  const activeId = meta?.serverId ?? current;
  if (activeId && !out[activeId]) out[activeId] = meta;
  return out;
}

/**
 * Reads the update of each computer that is reached and the owner's: now, then every half minute,
 * and every few seconds while an install this phone started is under way (those are read also while
 * their computer is away, so a restart that never comes back is given up on).
 */
export function useFleetUpdates(hosts: readonly FleetHost[]) {
  const visible = useAppActive(useOnShow());
  const results = useFleet((state) => state.results);
  const busy = hosts.filter((host) => {
    const kind = results[host.id]?.kind;
    return kind === "installing" || kind === "restarting";
  });
  const ids = [...new Set([...hosts.filter((host) => host.state === "online" && !host.member).map((host) => host.id), ...busy.map((host) => host.id)])].join("\n");
  const fast = busy.length > 0;
  useEffect(() => {
    if (!visible || !ids) return;
    const list = ids.split("\n");
    const read = () => {
      for (const id of list) void readHostUpdate(id);
    };
    read();
    const timer = setInterval(read, fast ? 3000 : 30_000);
    return () => clearInterval(timer);
  }, [visible, ids, fast]);
  return { updates: useFleet((state) => state.updates), results };
}
