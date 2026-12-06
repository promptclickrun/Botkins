// Subagents and teammate workers ("child-work-v1") on the phone: a worker's mark, its rows under
// the parent chat in Threads, and the "Out working" strip above a chat's message box. Everything
// here holds still: no shimmer, no moving avatar. The plain logic is shared (childWork.ts).
import { router } from "expo-router";
import { ChevronDown, ChevronRight } from "lucide-react-native";
import { memo, useState } from "react";
import { ScrollView, View } from "react-native";
import type { Bot } from "@/link/types";
import { useCapability, usePart } from "@/state/hooks";
import { Badge, BotAvatar, Chip, Dot, space, T, Tap, type Tone, useOnShow, useTheme } from "@/ui";
import { CHILD_WORK_CAP, chatWorkersLine, elapsedWords, isWorking, workersOf, type ChildWorkRow, type ChildWorkStatus } from "./childWork";
import { useElapsedClock } from "./useElapsedClock";

/** A status's tone on the phone. Running reads in info blue, as its dot does: Ink's accent is grey. */
export const DOT: Record<ChildWorkStatus, Tone> = { running: "info", waiting: "warning", done: "success", failed: "danger", stopped: "neutral" };

/** The worker page for a row. (Typed routes are made when Metro starts; this one is cast until then.) */
export const openWorker = (row: Pick<ChildWorkRow, "chatId" | "id">) => router.push({ pathname: "/chat/worker", params: { chatId: row.chatId, id: row.id } } as never);

/** The computer's workers, when it has "child-work-v1"; undefined otherwise. */
export function useChildWork(): ChildWorkRow[] | undefined {
  const on = useCapability(CHILD_WORK_CAP);
  const list = usePart("childWork");
  return on ? list : undefined;
}

/** A worker's face: its own bot's Bloub for a teammate, a small "S" mark for a subagent. */
export function WorkerMark({ row, bots, size = 20 }: { row: ChildWorkRow; bots: readonly Bot[]; size?: number }) {
  const { colors } = useTheme();
  const bot = row.workerBotId ? bots.find((one) => one.id === row.workerBotId) : undefined;
  if (bot) return <BotAvatar bot={bot} size={size} animated={false} />;
  return (
    <View style={{ width: size, height: size, borderRadius: size * 0.3, borderWidth: 1.5, borderColor: colors.ink2, alignItems: "center", justifyContent: "center" }}>
      <T variant="caption" weight="700" color="ink2" style={{ fontSize: Math.max(9, size * 0.45), lineHeight: size * 0.6 }}>
        {row.kind === "teammate" ? "T" : "S"}
      </T>
    </View>
  );
}

/**
 * A chat's workers under its row in Threads: the working ones as rows, the finished ones folded
 * into one "N finished" line.
 */
export const ThreadWorkers = memo(function ThreadWorkers({ rows, bots }: { rows: ChildWorkRow[]; bots: readonly Bot[] }) {
  const { colors } = useTheme();
  const [unfolded, setUnfolded] = useState(false);
  const finished = rows.filter((row) => !isWorking(row));
  const shown = unfolded ? rows : rows.filter(isWorking);
  return (
    <View accessibilityLabel={chatWorkersLine(rows)} style={{ paddingLeft: 60, paddingBottom: space.sm, gap: 2 }}>
      {shown.map((row) => (
        <Tap key={row.id} onPress={() => openWorker(row)} feel="select" sink={1} accessibilityLabel={row.label + ", " + row.status} style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 36 }}>
          <Dot tone={DOT[row.status]} size={7} />
          <WorkerMark row={row} bots={bots} size={18} />
          <T variant="subhead" color="ink2" numberOfLines={1} style={{ flex: 1 }}>
            {row.label}
          </T>
          {row.status === "waiting" ? <Badge label="Needs you" tone="warning" /> : <T variant="footnote" color="faint">{elapsedWords(row)}</T>}
        </Tap>
      ))}
      {finished.length > 0 && (
        <Tap onPress={() => setUnfolded((on) => !on)} accessibilityRole="button" accessibilityState={{ expanded: unfolded }} style={{ flexDirection: "row", alignItems: "center", gap: 4, minHeight: 32 }}>
          {unfolded ? <ChevronDown size={14} color={colors.muted} strokeWidth={2.2} /> : <ChevronRight size={14} color={colors.muted} strokeWidth={2.2} />}
          <T variant="footnote" weight="600" color="muted">
            {unfolded ? "Hide finished" : finished.length + " finished"}
          </T>
        </Tap>
      )}
    </View>
  );
});

/** "Out working": the chat's workers that still work, above its message box. A tap opens one. */
/** How many helpers are still out working for a chat: the slot over the message box counts them (ComposerSlot). */
export function useWorkingCount(chatId: string): number {
  const list = useChildWork();
  return workersOf(list, chatId).filter(isWorking).length;
}

export function WorkerStrip({ chatId, bots }: { chatId: string; bots: readonly Bot[] }) {
  const list = useChildWork();
  const rows = workersOf(list, chatId);
  const working = rows.filter(isWorking);
  const onShow = useOnShow();
  useElapsedClock(working.length > 0 && onShow);
  if (!working.length) return null;
  const finished = rows.length - working.length;
  return (
    <ScrollView horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="handled" contentContainerStyle={{ gap: space.sm, alignItems: "center", paddingRight: space.lg }} accessibilityLabel="Out working for this chat">
      <T variant="caption" weight="700" color="muted" style={{ letterSpacing: 0.6 }}>
        OUT WORKING
      </T>
      {working.map((row) => (
        <Chip key={row.id} label={row.label + " · " + (row.status === "waiting" ? "needs you" : elapsedWords(row))} leading={<WorkerMark row={row} bots={bots} size={16} />} onPress={() => openWorker(row)} />
      ))}
      {finished > 0 && (
        <T variant="footnote" color="muted">
          {finished + " finished"}
        </T>
      )}
    </ScrollView>
  );
}
