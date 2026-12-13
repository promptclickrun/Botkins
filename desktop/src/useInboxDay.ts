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

// Project and routine summaries show only the request and task portions of Inbox.
export function useWorkDecisions(state: State) {
  const day = useInboxDay();
  return useMemo(() => {
    const decisions = inboxDecisions({ ...state, chats: [], workflowRuns: [] }, day);
    const rows = [...decisions.values()];
    return { decisions, requests: rows.flatMap(row => row.request ?? []), tasks: rows.flatMap(row => row.task ?? []) };
  }, [state.tasks, state.requests, state.team, state.remote, state.inboxMembers, day]);
}
