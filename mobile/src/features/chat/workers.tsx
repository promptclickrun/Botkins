// Subagents and teammate workers ("child-work-v1") on the phone: a worker's mark, its rows under
// the parent chat in Threads, and the top Workers ledger (Concept C) pinned below the chat header.
// Everything here holds still: no shimmer, no moving avatar. The plain logic is shared (childWork.ts).
import { router } from "expo-router";
import { ChevronDown, ChevronRight } from "lucide-react-native";
import { memo, useEffect, useState } from "react";
import { Platform, ScrollView, StyleSheet, useWindowDimensions, View } from "react-native";
import type { Bot } from "@/link/types";
import { useCapability, useChat, usePart } from "@/state/hooks";
import { Badge, BotAvatar, Dot, space, T, Tap, type Tone, useOnShow, useTheme } from "@/ui";
import {
  CHILD_WORK_CAP,
  chatWorkersLine,
  elapsedWords,
  isWorking,
  latestWords,
  workerSpecWords,
  workersLedgerStats,
  workersOf,
  type ChildWorkRow,
  type ChildWorkStatus,
} from "./childWork";
import { useElapsedClock } from "./useElapsedClock";

const MONO = Platform.select({ ios: "Menlo", default: "monospace" });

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

/** All workers for one chat (running, waiting, and recent finished), scoped to the active fork on Main chats. */
export function useChatWorkers(chatId: string): ChildWorkRow[] {
  const list = useChildWork();
  const chat = useChat(chatId);
  return workersOf(list, chatId, chat);
}

/**
 * Concept C: one pinned top "Workers" bar with tight 2-line ledger rows directly underneath.
 * Shows every worker for this chat with model + reasoning, latest step/status, step count,
 * and elapsed time. Collapses via Hide / Show (N). Tap any row to open its WorkerThread sheet.
 */
export const WorkerLedger = memo(function WorkerLedger({ chatId, bots, maxHeight }: { chatId: string; bots: readonly Bot[]; maxHeight?: number }) {
  const { colors } = useTheme();
  const { height: windowHeight } = useWindowDimensions();
  const rows = useChatWorkers(chatId);
  const chat = useChat(chatId);
  const [hidden, setHidden] = useState(false);
  useEffect(() => {
    setHidden(false);
  }, [chatId, chat?.activeFork]);
  const onShow = useOnShow();
  const hasLive = rows.some(isWorking);
  const now = useElapsedClock(hasLive && onShow);
  if (!rows.length) return null;
  const stats = workersLedgerStats(rows);
  // Keep the expanded ledger bounded relative to available chat height so landscape or
  // keyboard-open phones always keep readable chat space beneath the pinned ledger.
  const maxListHeight = maxHeight ?? Math.max(64, Math.min(224, Math.round(windowHeight * 0.28)));
  return (
    <View
      accessibilityLabel={"Workers for this chat, " + stats}
      style={{
        backgroundColor: colors.surface,
        borderBottomWidth: StyleSheet.hairlineWidth,
        borderBottomColor: colors.line,
      }}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: space.sm,
          paddingHorizontal: space.md,
          paddingVertical: space.xs + 2,
          borderBottomWidth: hidden ? 0 : StyleSheet.hairlineWidth,
          borderBottomColor: colors.line,
        }}
      >
        <T variant="footnote" weight="700" color="ink">
          Workers
        </T>
        <T variant="caption" color="muted" numberOfLines={1} style={{ flex: 1, fontVariant: ["tabular-nums"] }}>
          {stats}
        </T>
        <Tap
          onPress={() => setHidden((v) => !v)}
          accessibilityRole="button"
          accessibilityState={{ expanded: !hidden }}
          accessibilityLabel={hidden ? `Show ${rows.length} workers` : "Hide workers"}
          hitSlop={8}
          style={{ paddingHorizontal: space.xs + 2, paddingVertical: 2 }}
        >
          <T variant="caption" weight="600" color="muted">
            {hidden ? `Show (${rows.length})` : "Hide"}
          </T>
        </Tap>
      </View>
      {!hidden && (
        <ScrollView style={{ maxHeight: maxListHeight }} nestedScrollEnabled keyboardShouldPersistTaps="handled" bounces={false}>
          {rows.map((row, idx) => {
            const spec = workerSpecWords(row);
            const last = idx === rows.length - 1;
            return (
              <Tap
                key={row.id}
                onPress={() => openWorker(row)}
                feel="select"
                sink={1}
                accessibilityLabel={`${row.label}, ${spec}, ${latestWords(row)}`}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: space.sm,
                  paddingHorizontal: space.md,
                  paddingVertical: space.xs + 3,
                  borderBottomWidth: last ? 0 : StyleSheet.hairlineWidth,
                  borderBottomColor: colors.line,
                }}
              >
                <Dot tone={DOT[row.status]} size={7} />
                <WorkerMark row={row} bots={bots} size={20} />
                <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
                  <View style={{ flexDirection: "row", alignItems: "baseline", gap: space.xs + 2 }}>
                    <T variant="subhead" weight="600" color="ink" numberOfLines={1} style={{ flexShrink: 1 }}>
                      {row.label}
                    </T>
                    <T
                      variant="caption"
                      color="muted"
                      numberOfLines={1}
                      style={{ flex: 1, fontFamily: MONO, fontSize: 11 }}
                    >
                      {spec}
                    </T>
                  </View>
                  <T
                    variant="caption"
                    color={row.status === "failed" ? "danger" : "muted"}
                    numberOfLines={1}
                  >
                    {latestWords(row)}
                  </T>
                </View>
                <View style={{ alignItems: "flex-end", gap: 1 }}>
                  <T
                    variant="caption"
                    weight={row.status === "waiting" ? "600" : "500"}
                    color={row.status === "waiting" ? "warning" : "ink2"}
                    style={{ fontVariant: ["tabular-nums"] }}
                  >
                    {row.status === "waiting" ? "Needs you" : `${row.steps} ${row.steps === 1 ? "step" : "steps"}`}
                  </T>
                  <T variant="caption" color="muted" style={{ fontSize: 11, fontVariant: ["tabular-nums"] }}>
                    {elapsedWords(row, now)}
                  </T>
                </View>
                <ChevronRight size={14} color={colors.muted} strokeWidth={2.2} />
              </Tap>
            );
          })}
        </ScrollView>
      )}
    </View>
  );
});
