import { useMemo } from "react";
import { pooledEntries } from "@/state/link";
import { needsYou } from "@/state/sessionActivity";
import { useApp } from "@/state/store";
import { hostOfId } from "@/state/unified";
import { availability } from "../../../../desktop/src/shared/inboxDecisions";
import { type AccessFor, workAccess } from "./briefActivity";
import { useInboxDay } from "@/state/useInboxDay";

/** In unified view a decision belongs to its own computer, not necessarily the one used by Settings. */
function useWorkViewers() {
  const meta = useApp((state) => state.parts.meta);
  const team = useApp((state) => state.parts.team);
  const synced = useApp((state) => state.synced);
  const link = useApp((state) => state.link);
  const hosts = useApp((state) => state.unified ? state.unifiedHosts : undefined);
  return useMemo(() => {
    if (!hosts) {
      const viewer = workAccess({ meta, team }, synced && link === "online");
      return { access: () => viewer, status: availability([link === "online" && !viewer.live ? undefined : link]) };
    }
    const primary = hosts.find((host) => host.primary)?.id ?? null;
    const pool = new Map(pooledEntries().map(entry => [entry.pairing.serverId, entry]));
    const viewers = new Map<string, ReturnType<typeof workAccess>>();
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
      return state === "online" && !viewer.live ? undefined : state;
    });
    return { access: (id: string) => viewers.get(hostOfId(id, primary) ?? ""), status: availability(states) };
  }, [meta, team, synced, link, hosts]);
}

export function useWorkAccess(): AccessFor {
  return useWorkViewers().access;
}

/** A zero badge isn't an all-clear while one of the included computers is missing. */
export function useWaitingAvailability() {
  return useWorkViewers().status;
}

export function useWaitingCount() {
  const day = useInboxDay();
  const access = useWorkAccess();
  const requests = useApp((state) => state.parts.live?.requests);
  const tasks = useApp((state) => state.parts.tasks);
  const chats = useApp((state) => state.parts.chats);
  const workflowRuns = useApp((state) => state.parts.workflowRuns);
  return useMemo(() => needsYou({ live: requests && { requests }, tasks, chats, workflowRuns }, access, day), [requests, tasks, chats, workflowRuns, access, day]);
}
