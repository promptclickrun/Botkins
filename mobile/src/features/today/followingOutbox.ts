// The phone's Goals > Following up queue (desktop/src/shared/following.ts), kept in the keychain
// across restarts and flushed to its own computer once that computer is live and synced again,
// whether or not Goals is open.
import { useEffect } from "react";
import { answeredLabel, FollowingOutbox } from "../../../../desktop/src/shared/following";
import type { ImprovementCommand } from "../../../../desktop/src/shared/improvement";
import { usePart } from "@/state/hooks";
import { keep, readKept } from "@/state/keep";
import { api } from "@/state/link";
import { showToast, useApp } from "@/state/store";

const KEY = "botkins.following.outbox.v1";
export const outbox = new FollowingOutbox({ load: () => readKept(KEY), save: (text) => keep(KEY, text) });
export const call = (cmd: ImprovementCommand) => api.improvementMutate(cmd);

/** Mounted once at the root. The private part reaches only the owner's own synced computer. */
export function useFollowingSync() {
  const part = usePart("improvement");
  const synced = useApp((state) => state.synced);
  const hostId = part?.hostId;
  useEffect(() => {
    if (!synced || !hostId) return;
    let alive = true;
    void outbox.ready().then(async () => {
      if (!alive || !outbox.pending(hostId).length) return;
      const answered = await outbox.flush(hostId, call);
      const text = answeredLabel(answered);
      if (text) showToast(text, answered.every(({ result }) => result.status === "applied") ? "success" : "error");
    });
    return () => {
      alive = false;
    };
  }, [synced, hostId, part]);
}
