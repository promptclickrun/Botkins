import { createContext, useContext, useLayoutEffect, useRef } from "react";

// Counts presses on the Threads tab, from another tab or on it: each one shows the list, not the
// chat left open. A press can arrive before the tab finishes mounting. Only the tab tree receives it.
export const ThreadsTabPress = createContext(0);

export function useThreadsTabPress(reveal: () => void) {
  const press = useContext(ThreadsTabPress);
  const handled = useRef(0);
  useLayoutEffect(() => {
    if (!press || handled.current === press) return;
    handled.current = press;
    reveal();
  }, [press, reveal]);
}
