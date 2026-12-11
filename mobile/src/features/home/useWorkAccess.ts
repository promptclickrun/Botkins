import { useMemo } from "react";
import { pooledEntries } from "@/state/link";
import { needsYou } from "@/state/sessionActivity";
import { useApp } from "@/state/store";
import { hostOfId } from "@/state/unified";
import { type AccessFor, workAccess } from "./briefActivity";

/** In unified view a decision belongs to its own computer, not necessarily the one used by Settings. */
export function useWorkAccess(): AccessFor {
  const meta = useApp((state) => state.parts.meta);
  const team = useApp((state) => state.parts.team);
  const live = useApp((state) => state.synced && state.link === "online");
  const hosts = useApp((state) => state.unified ? state.unifiedHosts : undefined);
  return useMemo(() => {
    if (!hosts) {
      const viewer = workAccess({ meta, team }, live);
      return () => viewer;
    }
    const primary = hosts.find((host) => host.primary)?.id ?? null;
    const access = new Map(pooledEntries().map(({ pairing, parts, synced, link }) =>
      [pairing.serverId, parts.meta && workAccess(parts, synced && link === "online")],
    ));
    return (id: string) => access.get(hostOfId(id, primary) ?? "");
  }, [meta, team, live, hosts]);
}

export function useWaitingCount() {
  const access = useWorkAccess();
  const requests = useApp((state) => state.parts.live?.requests);
  const tasks = useApp((state) => state.parts.tasks);
  const workflowRuns = useApp((state) => state.parts.workflowRuns);
  return useMemo(() => needsYou({ live: requests && { requests }, tasks, workflowRuns }, access), [requests, tasks, workflowRuns, access]);
}
