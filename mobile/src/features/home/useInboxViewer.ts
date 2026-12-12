import { useState } from "react";
import { useApp } from "@/state/store";
import { hostOfId } from "@/state/unified";
import { useWorkAccess } from "./useWorkAccess";

/** Unprefixed IDs belong to the current computer. Never retarget a mounted sheet when
 * that computer changes, or when another person connects to the same computer. */
export function useInboxViewer(id: string) {
  const host = useApp(state => hostOfId(id, state.pairing?.serverId ?? null));
  const access = useWorkAccess();
  const viewer = access(id);
  const [origin] = useState(() => ({ host, person: viewer?.personId }));
  return host && host === origin.host && viewer?.personId === origin.person ? viewer : undefined;
}
