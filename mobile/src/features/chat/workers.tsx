// Subagents and teammate workers ("child-work-v1") on the phone: a worker's mark, its rows under
// the parent chat in Threads, and the quiet Workers dock anchored at the top-right edge of the
// chat composer. Everything here holds still: no shimmer, no moving avatar. The plain logic is
// shared (childWork.ts).
import { router } from "expo-router";
import { ChevronDown, ChevronRight, Orbit } from "lucide-react-native";
import { memo, useEffect, useState } from "react";
import { Keyboard, Modal, Platform, Pressable, ScrollView, StyleSheet, useWindowDimensions, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { Bot } from "@/link/types";
import { useCapability, useChat, usePart } from "@/state/hooks";
import { Badge, BotAvatar, Dot, Glass, lift, space, T, Tap, type Tone, useOnShow, useTheme } from "@/ui";
import {
  CHILD_WORK_CAP,
  chatWorkersLine,
  elapsedWords,
  isWorking,
  latestWords,
  statusWords,
  workerSpecWords,
  workersLedgerStats,
  workersOf,
  type ChildWorkRow,
  type ChildWorkStatus,
} from "./childWork";
import { useElapsedClock } from "./useElapsedClock";

const MONO = Platform.select({ ios: "Menlo", default: "monospace" });

/**
 * Geometry for the quiet Workers trigger docked in real layout space directly above the composer's
 * top-right edge. Keeping the trigger inside its ancestor bounds (never negative `top`) ensures
 * iOS `hitTest:withEvent:` and Android touch dispatch always reach it and prevents overlap with
 * StatusCapsule, SuggestionList, or approval cards above. Bottom `hitSlop` stays at 0 so taps
 * never steal touches from the Send button immediately below.
 */
export const WORKER_DOCK_TRIGGER = {
  width: 44,
  height: 36,
  slotHeight: 36,
  right: 22,
  hitSlop: { top: 8, right: 6, bottom: 0, left: 6 },
} as const;

const WORKER_MODAL_ORIENTATIONS = ["portrait", "landscape", "landscape-left", "landscape-right"] as const;
/** Minimum vertical room reserved for the modal header + at least two readable worker rows. */
const WORKER_MODAL_MIN_SHEET_HEIGHT = 176;
/** Estimated fixed chrome height inside the workers modal sheet (header + border). */
const WORKER_MODAL_HEADER_HEIGHT = 48;

/**
 * Computes bounded bottom inset and list maxHeight for the workers modal so it sits cleanly above
 * the composer (or software keyboard if still dismissing), never double-counts composer offsets,
 * and never clips rows off the top of small or landscape viewports.
 */
export function workerDockModalLayout(input: {
  windowHeight: number;
  safeTop: number;
  safeBottom: number;
  bottomOffset: number;
  keyboardHeight: number;
  pad: number;
  topPad: number;
  maxHeight?: number;
}): { paddingTop: number; paddingBottom: number; maxListHeight: number } {
  const paddingTop = Math.max(0, input.safeTop + input.topPad);
  const minBottom = Math.max(0, input.safeBottom + input.pad);
  const desiredBottom = input.keyboardHeight > 0
    ? Math.max(minBottom, input.keyboardHeight + input.pad)
    : Math.max(minBottom, input.bottomOffset);
  const maxBottom = Math.max(minBottom, input.windowHeight - paddingTop - WORKER_MODAL_MIN_SHEET_HEIGHT);
  const paddingBottom = Math.min(desiredBottom, maxBottom);
  const availableSheetHeight = Math.max(120, input.windowHeight - paddingTop - paddingBottom);
  const availableListHeight = Math.max(72, availableSheetHeight - WORKER_MODAL_HEADER_HEIGHT);
  const preferredListHeight = input.maxHeight ?? Math.max(88, Math.min(280, Math.round(input.windowHeight * 0.36)));
  const maxListHeight = Math.min(preferredListHeight, availableListHeight);
  return { paddingTop, paddingBottom, maxListHeight };
}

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

/** Active workers only (running or waiting on the person), for the in-chat composer dock. */
export function activeWorkersOf(rows: readonly ChildWorkRow[]): ChildWorkRow[] {
  return rows.filter(isWorking);
}

/**
 * Quiet Workers dock anchored in real layout space directly above the top-right edge of the chat
 * composer:
 * - Renders only while the chat has at least one active worker (running or waiting). Completed
 *   workers stay in the opened modal while any worker is active (and remain accessible from
 *   Threads via `ThreadWorkers`, which also serves as the fallback when the composer is hidden).
 * - Reserves real in-bounds layout height (`WORKER_DOCK_TRIGGER.slotHeight`) above the composer
 *   pill so iOS/Android hit-testing reaches every tap and nothing overlaps StatusCapsule,
 *   SuggestionList, or approval cards above.
 * - Conditionally mounts a translucent modal list anchored over the composer, dismissing the
 *   software keyboard on open and clamping insets/list height so rows are never obscured or clipped.
 * - Tap any row to open its read-only `WorkerThread` sheet.
 */
export const WorkerLedger = memo(function WorkerLedger({
  chatId,
  bots,
  maxHeight,
  bottomOffset = 0,
  keyboardHeight = 0,
}: {
  chatId: string;
  bots: readonly Bot[];
  maxHeight?: number;
  /** Bottom clearance when the keyboard is down (e.g. composer + safe area dock). */
  bottomOffset?: number;
  /** Live software keyboard height (from react-native-keyboard-controller) so the modal stays clear of the keyboard while it dismisses, without double-counting the composer. */
  keyboardHeight?: number;
}) {
  const theme = useTheme();
  const { colors } = theme;
  const insets = useSafeAreaInsets();
  const { height: windowHeight } = useWindowDimensions();
  const rows = useChatWorkers(chatId);
  const working = rows.some(isWorking);
  const chat = useChat(chatId);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    setOpen(false);
  }, [chatId, chat?.activeFork]);
  useEffect(() => {
    if (!working) setOpen(false);
  }, [working]);
  const onShow = useOnShow();
  const now = useElapsedClock(open && working && onShow);
  if (!working) return null;
  const stats = workersLedgerStats(rows);
  const attention = rows.some((row) => row.status === "waiting");
  const modalLayout = workerDockModalLayout({
    windowHeight,
    safeTop: insets.top,
    safeBottom: insets.bottom,
    bottomOffset,
    keyboardHeight,
    pad: space.sm,
    topPad: space.xl,
    maxHeight,
  });
  const close = () => setOpen(false);
  const toggle = () => {
    setOpen((was) => {
      const next = !was;
      if (next) Keyboard.dismiss();
      return next;
    });
  };

  return (
    <View
      testID="worker-dock-slot"
      pointerEvents="box-none"
      style={{
        height: WORKER_DOCK_TRIGGER.slotHeight,
        width: "100%",
        flexDirection: "row",
        justifyContent: "flex-end",
        alignItems: "flex-end",
        paddingRight: WORKER_DOCK_TRIGGER.right,
      }}
    >
      <Tap
        testID="worker-dock-trigger"
        onPress={toggle}
        feel="select"
        sink={0.95}
        hitSlop={WORKER_DOCK_TRIGGER.hitSlop}
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        accessibilityLabel={`Workers, ${stats}${attention ? ", needs your attention" : ""}`}
        accessibilityHint={open ? "Closes workers" : "Shows workers for this chat"}
        style={{
          width: WORKER_DOCK_TRIGGER.width,
          height: WORKER_DOCK_TRIGGER.height,
          borderTopLeftRadius: 22,
          borderTopRightRadius: 22,
          borderBottomLeftRadius: 6,
          borderBottomRightRadius: 6,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <View pointerEvents="none" style={StyleSheet.absoluteFill}>
          <Glass
            interactive
            style={{
              flex: 1,
              borderTopLeftRadius: 22,
              borderTopRightRadius: 22,
              borderBottomLeftRadius: 6,
              borderBottomRightRadius: 6,
              borderBottomWidth: 0,
            }}
          />
        </View>
        <Orbit size={18} color={open ? colors.ink : colors.ink2} strokeWidth={1.9} />
        {attention && (
          <View
            testID="worker-dock-attention"
            pointerEvents="none"
            style={{
              position: "absolute",
              right: 8,
              top: 5,
              width: 7,
              height: 7,
              borderRadius: 4,
              backgroundColor: colors.warning,
              borderWidth: 1.5,
              borderColor: colors.surface,
            }}
          />
        )}
      </Tap>
      {open && (
        <Modal
          visible
          transparent
          animationType="fade"
          statusBarTranslucent
          navigationBarTranslucent
          supportedOrientations={[...WORKER_MODAL_ORIENTATIONS]}
          onRequestClose={close}
        >
          <View
            testID="worker-dock-modal-frame"
            style={{
              flex: 1,
              justifyContent: "flex-end",
              paddingHorizontal: space.md,
              paddingBottom: modalLayout.paddingBottom,
              paddingTop: modalLayout.paddingTop,
            }}
          >
            <Pressable
              testID="worker-dock-backdrop"
              accessibilityLabel="Close workers"
              accessibilityRole="button"
              onPress={close}
              style={[StyleSheet.absoluteFill, { backgroundColor: colors.scrim }]}
            />
            <View
              testID="worker-dock-sheet"
              accessibilityViewIsModal
              accessibilityLabel={"Workers for this chat, " + stats}
              style={[
                {
                  borderRadius: 16,
                  overflow: "hidden",
                  maxWidth: 468,
                  width: "100%",
                  alignSelf: "flex-end",
                },
                lift(theme, 2),
              ]}
            >
              <View pointerEvents="none" style={StyleSheet.absoluteFill}>
                <Glass style={{ flex: 1, borderRadius: 16 }} />
              </View>
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: space.sm,
                  paddingHorizontal: space.md,
                  paddingVertical: space.sm,
                  borderBottomWidth: StyleSheet.hairlineWidth,
                  borderBottomColor: colors.line,
                }}
              >
                <T variant="footnote" weight="700" color="ink" accessibilityRole="header">
                  Workers
                </T>
                <T variant="caption" color="muted" numberOfLines={1} style={{ flex: 1, fontVariant: ["tabular-nums"] }}>
                  {stats}
                </T>
                <Tap
                  testID="worker-dock-close"
                  onPress={close}
                  feel="select"
                  sink={1}
                  accessibilityRole="button"
                  accessibilityLabel="Close workers"
                  hitSlop={10}
                  style={{ minHeight: 32, minWidth: 44, alignItems: "flex-end", justifyContent: "center", paddingHorizontal: space.xs }}
                >
                  <T variant="caption" weight="600" color="muted">
                    Done
                  </T>
                </Tap>
              </View>
              <ScrollView style={{ maxHeight: modalLayout.maxListHeight }} nestedScrollEnabled keyboardShouldPersistTaps="handled" bounces={false}>
                {rows.map((row, idx) => {
                  const spec = workerSpecWords(row);
                  const last = idx === rows.length - 1;
                  const statusText = row.status === "waiting"
                    ? "Needs you"
                    : isWorking(row)
                      ? `${row.steps} ${row.steps === 1 ? "step" : "steps"}`
                      : statusWords[row.status];
                  const detailColor = row.status === "waiting" ? "warning" : row.status === "failed" ? "danger" : "muted";
                  const statusColor = row.status === "waiting" ? "warning" : row.status === "failed" ? "danger" : isWorking(row) ? "ink2" : "muted";
                  return (
                    <Tap
                      key={row.id}
                      testID={`worker-dock-row-${row.id}`}
                      onPress={() => {
                        close();
                        openWorker(row);
                      }}
                      feel="select"
                      sink={1}
                      accessibilityRole="button"
                      accessibilityLabel={`${row.label}, ${spec}, ${statusText}, ${latestWords(row)}`}
                      accessibilityHint="Opens worker details"
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        gap: space.sm,
                        minHeight: 52,
                        paddingHorizontal: space.md,
                        paddingVertical: space.sm,
                        borderBottomWidth: last ? 0 : StyleSheet.hairlineWidth,
                        borderBottomColor: colors.line,
                      }}
                    >
                      <Dot tone={DOT[row.status]} size={7} />
                      <WorkerMark row={row} bots={bots} size={20} />
                      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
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
                          color={detailColor}
                          numberOfLines={1}
                        >
                          {latestWords(row)}
                        </T>
                      </View>
                      <View style={{ alignItems: "flex-end", gap: 1 }}>
                        <T
                          variant="caption"
                          weight={row.status === "waiting" ? "600" : "500"}
                          color={statusColor}
                          style={{ fontVariant: ["tabular-nums"] }}
                        >
                          {statusText}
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
            </View>
          </View>
        </Modal>
      )}
    </View>
  );
});
