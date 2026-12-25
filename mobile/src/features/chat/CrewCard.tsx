// Helpers and background commands, shared by the sheets that show them (HelperActivity.tsx,
// CommandActivity.tsx, WorkerThread.tsx and Work's Activity): asking before Stop, the run a sheet is
// about and a member's running time. The crew card that once sat in the chat is gone (direction C of
// the work display, 2026-12-09): helpers are the rail's Agents segment and its sheet (workers.tsx).
import { Alert } from "react-native";
import type { Run } from "@/link/types";
import { api } from "@/state/link";
import { showToast, useApp } from "@/state/store";
import { T } from "@/ui";
import { clockOffset } from "./crew";
import { useElapsedClock } from "./useElapsedClock";

export const STOP_HELPER = "stop-helper-v1";
/** Asks first, then stops one helper or background command on the computer. */
export function confirmStop(chatId: string, id: string, name: string, kind: "helper" | "command" | "mcp", done?: () => void) {
  const message = kind === "mcp" ? "The server may finish before it receives your request. Check Activity for the outcome." :
    kind === "helper" ? "It stops where it is. The bot keeps going." : "The process on your computer ends.";
  // A command goes by what it does ("Start the dev server"), so its name is quoted.
  Alert.alert("Stop " + (kind === "command" ? "“" + name + "”" : name) + "?", message, [
    { text: "Cancel", style: "cancel" },
    {
      text: kind === "mcp" ? "Request stop" : kind === "helper" ? "Stop helper" : "Stop process",
      style: "destructive",
      onPress: () =>
        void api.stopHelper(chatId, id).then(
          () => done?.(),
          () => showToast("Couldn't stop it.", "error"),
        ),
    },
  ]);
}

/** The run a card or sheet is about: the turn under way, or a saved one. */
export const useRun = (chatId: string, runId: string): Run | undefined =>
  useApp((state) => (state.running[chatId]?.id === runId ? (state.running[chatId] ?? undefined) : state.chats[chatId]?.runs[runId]));

/** How long one has run: a running one's time ticks on the shared clock while `on`. */
export function Elapsed({ started, finished, on }: { started: number; finished?: number; on: boolean }) {
  const now = useElapsedClock(on && finished === undefined);
  return (
    <T variant="footnote" color="faint" numberOfLines={1} style={{ fontVariant: ["tabular-nums"] }}>
      {clockOffset((finished ?? now) - started)}
    </T>
  );
}
