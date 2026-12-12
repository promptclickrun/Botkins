import { useMemo } from "react";
import type { QuietLive } from "@/state/store";
import { useInboxDay } from "@/state/useInboxDay";
import { currentRequest } from "../../../../desktop/src/shared/inboxDecisions";
import { inboxDay } from "../../../../desktop/src/shared/inboxUpdates";

export function useProjectLive(live: QuietLive | undefined) {
  const day = useInboxDay(!!live?.requests.length);
  return useMemo(() => {
    if (!live?.requests.length) return live;
    const today = inboxDay(day);
    return { ...live, requests: live.requests.filter(request => currentRequest(request, today)) };
  }, [live, day]);
}
