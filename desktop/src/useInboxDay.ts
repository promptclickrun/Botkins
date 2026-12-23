import { useEffect, useMemo, useState } from "react";
import { inboxDecisions } from "./inboxQueue";
import { inboxDay } from "./shared/inboxUpdates";
import type { State } from "./types";

export function useInboxDay() {
  const [day, setDay] = useState(() => inboxDay(Date.now()).start);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const update = () => {
      clearTimeout(timer);
      const now = Date.now();
      const today = inboxDay(now);
      setDay(today.start);
      // A timer can fire before midnight, in which case React won't rerender.
      timer = setTimeout(update, Math.max(1, today.end - now));
    };
    update();
    window.addEventListener("focus", update);
    return () => { clearTimeout(timer); window.removeEventListener("focus", update); };
  }, []);
  return day;
}

// A channel's page and its tasks show only the requests and tasks of what waits.
export function useWorkDecisions(state: State) {
  const day = useInboxDay();
  return useMemo(() => {
    const decisions = inboxDecisions({ ...state, chats: [], workflowRuns: [] }, day);
    return { decisions, requests: [...decisions.values()].flatMap(row => row.request ?? []) };
  }, [state.tasks, state.requests, state.team, state.remote, state.inboxMembers, day]);
}
