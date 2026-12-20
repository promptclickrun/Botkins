import { createContext, useContext, useLayoutEffect, useRef } from "react";

// A second tap can arrive before the tab finishes mounting. Only the tab tree receives it.
export const ThreadsTabPress = createContext(0);

export function useThreadsReselect(reveal: () => void) {
  const press = useContext(ThreadsTabPress);
  const handled = useRef(0);
  useLayoutEffect(() => {
    if (!press || handled.current === press) return;
    handled.current = press;
    reveal();
  }, [press, reveal]);
}
