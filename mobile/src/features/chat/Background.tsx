// What runs in the background of a chat (backgroundOf in desktop/src/shared/childWork.ts): the glass
// pill beside the updates counts it for as long as it runs, also when the bot's reply is over, and a
// tap or a pull opens each command and subagent here, with what it does, how long, and Stop.
import { router } from "expo-router";
import { Bot, ChevronRight, SquareTerminal } from "lucide-react-native";
import { useEffect, useMemo } from "react";
import { View } from "react-native";
import { useChat } from "@/state/hooks";
import { useApp } from "@/state/store";
import { Button, IconTile, space, T, Tap, useTheme } from "@/ui";
import type { PullPanel } from "@/ui/PullPanel";
import { backgroundLabel, backgroundLine, backgroundOf, type ChildWorkRow, kindWords, stateLine, workerTitle } from "./childWork";
import { confirmStop } from "./CrewCard";
import { commandSheet } from "./HelperRail";
import { type Close, PillPanel, type UpdatesAnchor } from "./Updates";
import { useElapsedClock } from "./useElapsedClock";
import { openWorker, useChildWork } from "./workers";

export function useBackground(chatId: string): readonly ChildWorkRow[] {
  const list = useChildWork();
  const chat = useChat(chatId);
  return useMemo(() => backgroundOf(list, chatId, chat), [list, chatId, chat?.main, chat?.activeFork]);
}

/** The pill of a chat, or nothing when nothing runs. `canStop`: this person may stop what a chat does. */
export function backgroundPill(chatId: string, rows: readonly ChildWorkRow[], canStop: boolean) {
  const text = backgroundLabel(rows);
  return text ? { text, spoken: text, needsYou: false, runs: true, panel: (at: UpdatesAnchor) => backgroundPanel(at, chatId, canStop) } : undefined;
}

export const backgroundPanel = (at: UpdatesAnchor, chatId: string, canStop: boolean): PullPanel => ({
  dismiss: "Close background work",
  render: (close) => <Panel at={at} chatId={chatId} canStop={canStop} close={close} />,
});

/** Its page: a command's output while its turn is on this phone, else what the computer has of it. */
function openRow(row: ChildWorkRow) {
  const { running, chats } = useApp.getState();
  const here = running[row.chatId]?.id === row.runId || !!chats[row.chatId]?.runs[row.runId];
  if (row.kind === "command" && here) router.push(commandSheet(row.chatId, row.runId, row.id));
  else openWorker(row);
}

function Panel({ at, chatId, canStop, close }: { at: UpdatesAnchor; chatId: string; canStop: boolean; close: Close }) {
  const { colors } = useTheme();
  const rows = useBackground(chatId);
  const over = !rows.length;
  // The time counts only while somebody can see it.
  const now = useElapsedClock(!over);
  // The last one ended: its pill is gone, and so is this.
  useEffect(() => {
    if (over) close();
  }, [over]);
  return (
    <PillPanel title="In the background" at={at} close={close}>
      {rows.map((row) => {
        const waits = row.status === "waiting";
        const [state, line] = [stateLine(row, now), backgroundLine(row)];
        return (
          <View key={row.id} style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
            <Tap feel="select" sink={0.98} testID="background-row" onPress={() => close(() => openRow(row))} accessibilityRole="button"
              accessibilityLabel={[workerTitle(row), kindWords(row), state, line].join(", ")} accessibilityHint="Opens its details"
              style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: space.md, minHeight: 56, paddingVertical: space.sm }}>
              <IconTile icon={row.kind === "command" ? SquareTerminal : Bot} size={32} />
              <View style={{ flex: 1, minWidth: 0 }}>
                <T weight="600" numberOfLines={1}>{workerTitle(row)}</T>
                <T variant="footnote" color={waits ? "warning" : "muted"} numberOfLines={1} style={{ fontVariant: ["tabular-nums"] }}>{state}</T>
                <T variant={row.kind === "command" && !waits ? "mono" : "footnote"} color="ink2" numberOfLines={1}>{line}</T>
              </View>
              <ChevronRight size={18} color={colors.muted} />
            </Tap>
            {canStop && !!row.stoppable && (
              <Button title="Stop" size="sm" variant="danger" style={{ alignSelf: "center" }} accessibilityLabel={"Stop " + workerTitle(row)} onPress={() => confirmStop(row.chatId, row.id, row.label, row.kind === "command" ? "command" : "helper")} />
            )}
          </View>
        );
      })}
    </PillPanel>
  );
}
