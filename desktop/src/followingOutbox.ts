// The window's Goals > Following up queue (desktop/src/shared/following.ts), kept in this
// window's storage across restarts, and flushed whenever its host's private part arrives,
// whether or not Goals is open.
import { useEffect } from "react";
import { answeredLabel, FollowingOutbox } from "./shared/following";
import type { ImprovementCommand } from "./shared/improvement";
import type { State } from "./types";

const KEY = "botkins.following.outbox.v1";
export const outbox = new FollowingOutbox({
  load: () => (typeof localStorage === "undefined" ? null : localStorage.getItem(KEY)),
  save: (text) => {
    if (typeof localStorage !== "undefined") localStorage.setItem(KEY, text);
  },
});
export const call = (cmd: ImprovementCommand) => window.botkins.improvementMutate(cmd);
/** The last word about queued changes, for the Following up header. */
export const queueNotice = { text: "" };

export function useFollowingSync(state: State | null | undefined | false | "") {
  const part = state ? state.improvement : undefined;
  const hostId = part?.hostId;
  useEffect(() => {
    // The part comes only from the owner's own synced host, so its presence is the check.
    if (!hostId || typeof window.botkins?.improvementMutate !== "function") return;
    let alive = true;
    void outbox.ready().then(async () => {
      if (!alive || !outbox.pending(hostId).length) return;
      const answered = await outbox.flush(hostId, call);
      const text = answeredLabel(answered);
      if (text) queueNotice.text = text;
    });
    return () => {
      alive = false;
    };
  }, [hostId, part]);
}
