// A list's scroll handlers for the scroll gate (src/state/scrollGate.ts): spread them on the list, and
// call `renew` from its onScroll. While any list scrolls, the chat cache and the boot cache don't write.
import { useEffect, useState } from "react";
import { scrollGateHandlers } from "@/state/scrollGate";

export function useScrollGate() {
  const [gate] = useState(() => scrollGateHandlers());
  useEffect(() => () => gate.stop(), [gate]);
  return gate;
}
