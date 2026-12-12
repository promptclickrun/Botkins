import { useEffect, useState } from "react";
import { inboxDay } from "../../../../desktop/src/shared/inboxUpdates";

export function useInboxDay(enabled = true) {
  const [day, setDay] = useState(() => inboxDay(Date.now()).start);
  useEffect(() => {
    if (!enabled) return;
    const today = inboxDay(Date.now());
    setDay(today.start);
    const timer = setTimeout(() => setDay(inboxDay(Date.now()).start), Math.max(1, today.end - Date.now()));
    return () => clearTimeout(timer);
  }, [day, enabled]);
  return day;
}
