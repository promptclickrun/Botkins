import { useEffect, useState } from "react";
import { inboxDay } from "./shared/inboxUpdates";

export function useInboxDay() {
  const [day, setDay] = useState(() => inboxDay(Date.now()).start);
  useEffect(() => {
    const update = () => setDay(inboxDay(Date.now()).start);
    const timer = setTimeout(update, Math.max(1, inboxDay(day).end - Date.now()));
    window.addEventListener("focus", update);
    return () => { clearTimeout(timer); window.removeEventListener("focus", update); };
  }, [day]);
  return day;
}
