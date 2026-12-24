import { useMemo } from "react";
import type { Parts } from "@/link/types";
import { pooledEntries } from "@/state/link";
import { type AppState, useApp } from "@/state/store";
import { can } from "@/state/team";
import { hostOfId } from "@/state/unified";
import { availability } from "../../../../desktop/src/shared/inboxDecisions";
import { type AccessFor, workAccess } from "./briefActivity";
import { canUseChat } from "./homeBot";

/** Creation is a computer permission, even when that computer has no bots yet. */
function botTarget(id: string, name: string, viewer: ReturnType<typeof workAccess>, parts: Partial<Pick<Parts, "meta" | "team">>) {
  if (!id || parts.meta?.serverId !== id || !viewer.live || !can(parts, "agents", "create")) return [];
  return [{ id, name, personId: viewer.personId, manage: can(parts, "agents", "manage"), capabilities: parts.meta?.capabilities }];
}

type ViewerState = Pick<AppState, "pairing" | "synced" | "link" | "unified" | "unifiedHosts"> & { parts: Partial<Pick<Parts, "meta" | "team">> };
/** In unified view each computer has its own role, independent of the one used by Settings. */
export function workViewers({ pairing, synced, link, unified, unifiedHosts, parts: { meta, team } }: ViewerState) {
  const hosts = unified ? unifiedHosts : undefined;
  if (!hosts) {
    const viewer = workAccess({ meta, team }, synced && link === "online");
    const known = meta?.serverId && (!pairing || pairing.serverId === meta.serverId) && !(pairing?.member && viewer.personId === "owner");
    const botHosts = known ? botTarget(meta.serverId, meta.name, viewer, { meta, team }) : [];
    return { access: () => viewer, status: availability([link === "online" && (!known || !viewer.live) ? undefined : link]), botHosts };
  }
  const primary = hosts.find((host) => host.primary)?.id ?? null;
  const pool = new Map(pooledEntries().map(entry => [entry.pairing.serverId, entry]));
  const viewers = new Map<string, ReturnType<typeof workAccess>>();
  const botHosts: ReturnType<typeof botTarget> = [];
  const states = hosts.filter(host => host.included !== false).map(host => {
    const entry = pool.get(host.id);
    const state = host.state ?? entry?.link;
    if (!entry?.parts.meta) return state === "online" ? undefined : state;
    const viewer = workAccess(entry.parts, entry.synced && entry.link === "online" && state === "online");
    // A member connection can sync before its identity arrives. Never borrow owner rights
    // or report an all-clear for a computer whose queue we cannot yet read.
    if ((host.member || entry.pairing.member) && viewer.personId === "owner") return state === "online" ? undefined : state;
    viewer.hostId = host.id;
    viewers.set(host.id, viewer);
    botHosts.push(...botTarget(host.id, host.name, viewer, entry.parts));
    return state === "online" && (!viewer.live || entry.parts.meta.serverId !== host.id) ? undefined : state;
  });
  return { access: (id: string) => viewers.get(hostOfId(id, primary) ?? ""), status: availability(states), botHosts };
}

export function useWorkViewers() {
  const pairing = useApp(state => state.pairing);
  const meta = useApp((state) => state.parts.meta);
  const team = useApp((state) => state.parts.team);
  const synced = useApp((state) => state.synced);
  const link = useApp((state) => state.link);
  const unified = useApp((state) => state.unified);
  const unifiedHosts = useApp((state) => state.unifiedHosts);
  return useMemo(() => workViewers({ pairing, synced, link, unified, unifiedHosts, parts: { meta, team } }), [meta, team, synced, link, unified, unifiedHosts, pairing]);
}

export function useWorkAccess(): AccessFor {
  return useWorkViewers().access;
}

export function useCanStartThread(localCreate: boolean) {
  const unified = useApp(state => state.unified);
  const access = useWorkAccess();
  const bots = useApp(state => state.unified ? state.parts.bots : undefined);
  return unified ? !!bots?.some(bot => {
    const viewer = access(bot.id);
    return !bot.hidden && viewer?.live && canUseChat(viewer);
  }) : localCreate;
}

