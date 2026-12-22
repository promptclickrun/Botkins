import { memberTeam } from "./teamAccess.ts";
import type { State } from "./types";

/** Who is looking, and at which computer. A new selection invalidates pending opens and request drafts, but not saved preferences. */
export function inboxSession(state: State) {
  const { profile, remote } = state;
  const viewer = JSON.stringify([profile?.profile?.profileId, memberTeam(state)?.me.memberId ?? "owner"]);
  return JSON.stringify([viewer, remote?.localServerId, remote?.using?.id, remote?.unified, remote?.selection]);
}
