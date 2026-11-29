import { createContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { messageTimestampFormatter } from "@/state/time";

export const MessageTimestamp = createContext((time: number) => messageTimestampFormatter(Date.now())(time));

export function MessageDates({ active, children }: { active: boolean; children: ReactNode }) {
  const [today, setToday] = useState(() => new Date().setHours(0, 0, 0, 0));
  const format = useMemo(() => messageTimestampFormatter(today), [today]);
  useEffect(() => {
    if (!active) return;
    let timer: ReturnType<typeof setTimeout>;
    function refresh() {
      const now = new Date();
      setToday(now.setHours(0, 0, 0, 0));
      timer = setTimeout(refresh, Math.max(1, now.setHours(24, 0, 0, 0) - Date.now()));
    }
    refresh();
    return () => clearTimeout(timer);
  }, [active]);
  return <MessageTimestamp.Provider value={format}>{children}</MessageTimestamp.Provider>;
}
