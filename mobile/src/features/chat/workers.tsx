// Subagents and teammate workers ("child-work-v1") on the phone: a worker's mark, its rows under
// the parent chat in Threads, and the rail over the message box (where the Workers notch was) with
// its Agents sheet: the chat's workers as a tree, after T3 Code's agents sheet
// (apps/mobile/src/features/threads/ThreadAgentsSheet.tsx and SubagentRow.tsx, MIT; see
// THIRD-PARTY-NOTICES.txt). Rows hold still: no shimmer, no moving avatar. The plain logic is
// shared (childWork.ts, and contextRail.ts for the rail).
import { router } from "expo-router";
import { ChevronDown, ChevronRight, GitFork } from "lucide-react-native";
import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { Keyboard, Pressable, ScrollView, StyleSheet, useWindowDimensions, View } from "react-native";
import { GestureDetector, GestureHandlerRootView, usePanGesture } from "react-native-gesture-handler";
import Animated, { useAnimatedStyle, useReducedMotion, useSharedValue, withSpring, withTiming } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { scheduleOnRN } from "react-native-worklets";
import type { Bot } from "@/link/types";
import { useCapability, useChat, usePart } from "@/state/hooks";
import { Badge, BotAvatar, Dot, EDGE_SWIPE, lift, Glass, shouldDismissSheetDown, space, T, Tap, type Tone, useBackLayer, useOnShow, useTheme } from "@/ui";
import { Modal } from "@/ui/Modal";
import {
  CHILD_WORK_CAP,
  chatWorkersLine,
  elapsedWords,
  endedWords,
  foldsInThreads,
  workerTitle,
  isWorking,
  previewWords,
  stateOf,
  statusWords,
  waitingReasonWords,
  workerSpecWords,
  workerStatusWords,
  workerTree,
  workersLedgerStats,
  workersOf,
  workOf,
  type ChildWorkRow,
  type ChildWorkState,
  type WorkerTreeNode,
} from "./childWork";
import { RAIL, RailCapsule, type RailSegment, useRailSegments } from "./ContextRail";

const NO_SEGMENTS: readonly (RailSegment | null)[] = [];
import { agentsRailSegment, teammateThreads } from "../../../../desktop/src/shared/contextRail";
import { useElapsedClock } from "./useElapsedClock";

/**
 * Geometry for the rail over the message box, in real layout space directly above the composer
 * (never a negative `top`, so iOS `hitTest:withEvent:` and Android touch dispatch always reach it,
 * and nothing overlaps StatusCapsule, SuggestionList or approval cards above). The capsule is
 * centred in a band a little taller than it; its touch reaches 44pt above, never below, so a tap
 * never steals the Send button's.
 */
export const WORKER_DOCK_TRIGGER = { height: RAIL.height, slotHeight: RAIL.slotHeight, hitSlop: RAIL.hitSlop } as const;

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
export const DOT: Record<ChildWorkState, Tone> = { running: "info", waiting: "warning", review: "neutral", queued: "neutral", held: "neutral", done: "success", failed: "danger", stopped: "neutral" };

/** The worker page for a row. (Typed routes are made when Metro starts; this one is cast until then.) */
export const openWorker = (row: Pick<ChildWorkRow, "chatId" | "id" | "threadId" | "delegated">) => router.push({ pathname: "/chat/worker", params: { chatId: row.chatId, id: row.id, ...(row.delegated && row.threadId && { threadId: row.threadId }) } } as never);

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
        {row.kind === "command" ? ">" : row.kind === "mcp" ? "M" : row.kind === "teammate" ? "T" : "S"}
      </T>
    </View>
  );
}

/**
 * A chat's workers under its row in Threads: the working ones as rows, the finished ones folded
 * into one "N finished" line.
 */
export const ThreadWorkers = memo(function ThreadWorkers({ rows, bots }: { rows: readonly ChildWorkRow[]; bots: readonly Bot[] }) {
  const { colors } = useTheme();
  const [unfolded, setUnfolded] = useState(false);
  const finished = rows.filter(foldsInThreads);
  const shown = unfolded ? rows : rows.filter((row) => !foldsInThreads(row));
  return (
    <View accessibilityLabel={chatWorkersLine(rows)} style={{ paddingLeft: 44, paddingBottom: space.sm, gap: 2 }}>
      {shown.map((row) => {
        const reason = waitingReasonWords(row);
        return (
          <Tap
            key={row.id}
            onPress={() => openWorker(row)}
            feel="select"
            sink={1}
            accessibilityLabel={[workerTitle(row), statusWords[stateOf(row)], reason].filter(Boolean).join(", ")}
            style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 36 }}
          >
            <Dot tone={DOT[stateOf(row)]} size={7} />
            <WorkerMark row={row} bots={bots} size={18} />
            <View style={{ flex: 1, minWidth: 0 }}>
              <T variant="subhead" color="ink2" numberOfLines={1}>
                {workerTitle(row)}
              </T>
              {!!reason && (
                <T variant="caption" color="warning" numberOfLines={1}>
                  {reason}
                </T>
              )}
            </View>
            {row.status === "waiting" ? <Badge label={statusWords.waiting} tone="warning" /> : <T variant="footnote" color="faint">{elapsedWords(row)}</T>}
          </Tap>
        );
      })}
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
  return useMemo(() => workersOf(list, chatId, chat), [list, chatId, chat?.main, chat?.activeFork]);
}

/** Those, and the chat's background commands: what a turn's own work is counted from. */
export function useChatWork(chatId: string): ChildWorkRow[] {
  const list = useChildWork();
  const chat = useChat(chatId);
  return useMemo(() => workOf(list, chatId, chat), [list, chatId, chat?.main, chat?.activeFork]);
}

/** Active workers only (running or waiting on the person), for the in-chat composer dock. */
export function activeWorkersOf(rows: readonly ChildWorkRow[]): ChildWorkRow[] {
  return rows.filter(isWorking);
}

/** One row of the Agents sheet: a still 8pt dot, name, status, elapsed and a chevron; its model and effort; up to three lines of progress or result; a hairline rail for each level it is nested. */
const AgentSheetRow = memo(function AgentSheetRow({ node, first, now, onOpen }: { node: WorkerTreeNode; first: boolean; now: number; onOpen: (row: ChildWorkRow) => void }) {
  const { colors } = useTheme();
  const { row } = node;
  const words = workerStatusWords(row, now);
  const spec = workerSpecWords(row);
  const preview = previewWords(row);
  const ended = endedWords(row, now);
  const statusColor = words.tone === "attention" ? "warning" : words.tone === "danger" ? "danger" : words.tone === "active" ? "info" : "muted";
  const previewColor = row.status === "failed" ? "danger" : row.status === "waiting" ? "warning" : isWorking(row) ? "ink2" : "muted";
  return (
    <Tap
      testID={`worker-dock-row-${row.id}`}
      onPress={() => onOpen(row)}
      feel="select"
      sink={1}
      accessibilityRole="button"
      accessibilityLabel={[workerTitle(row), spec, words.status, words.elapsed, preview].filter(Boolean).join(", ")}
      accessibilityHint="Opens its history"
      style={{
        flexDirection: "row",
        alignItems: "stretch",
        minHeight: 44,
        paddingVertical: 14,
        paddingHorizontal: space.md,
        borderTopWidth: first ? 0 : StyleSheet.hairlineWidth,
        borderTopColor: colors.line,
      }}
    >
      {Array.from({ length: node.indent }, (_, level) => (
        <View key={level} testID="worker-dock-depth" style={{ width: StyleSheet.hairlineWidth, marginRight: space.md, backgroundColor: colors.line }} />
      ))}
      <View style={{ paddingTop: 6, marginRight: space.md }}>
        <Dot tone={DOT[stateOf(row)]} size={8} />
      </View>
      <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs + 2 }}>
          <T variant="subhead" weight="600" color="ink" numberOfLines={1} style={{ flexShrink: 1 }}>
            {workerTitle(row)}
          </T>
          {row.status === "waiting" ? (
            <Badge label="Needs you" tone="warning" />
          ) : (
            <T variant="caption" weight="500" color={statusColor} numberOfLines={1}>
              {words.status}
            </T>
          )}
          <View style={{ flex: 1 }} />
          <T variant="caption" color="muted" style={{ fontVariant: ["tabular-nums"] }}>
            {words.elapsed}
          </T>
          <ChevronRight size={14} color={colors.muted} strokeWidth={2.2} />
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs + 2 }}>
          <T variant="caption" color="muted" numberOfLines={1} style={{ flexShrink: 1 }}>
            {spec}
          </T>
          {node.children > 0 && (
            <View accessibilityLabel={node.children === 1 ? "started 1 helper" : `started ${node.children} helpers`} style={{ flexDirection: "row", alignItems: "center", gap: 2 }}>
              <GitFork size={11} color={colors.muted} strokeWidth={2.2} />
              <T variant="caption" color="muted" style={{ fontVariant: ["tabular-nums"] }}>
                {String(node.children)}
              </T>
            </View>
          )}
          {!!ended && (
            <T variant="caption" color="faint" numberOfLines={1} style={{ marginLeft: "auto" }}>
              {ended}
            </T>
          )}
        </View>
        <T variant="footnote" color={previewColor} numberOfLines={3}>
          {preview}
        </T>
      </View>
    </Tap>
  );
});

/**
 * The rail over the message box, where the Workers notch was (the same name and props, so the chat
 * mounts it as before), in a band of real layout space directly above the composer:
 * - One glass capsule (ContextRail.tsx) with the side pane's segment and any segment another
 *   feature registered. With none it takes no room at all. The turn's action and its agents are in
 *   the chat itself since the 1219 design: above Ripple, and as rows in the turn's work.
 * - The edge swipe (`openAgentsRef`) dismisses the keyboard and opens the Agents sheet over the
 *   composer (clamped clear of the keyboard and the top), with the chat's workers as a tree:
 *   running first, then newest, nested ones on a hairline rail. A row opens its history (`WorkerThread`).
 * - Elapsed time ticks only while the sheet is open, a worker runs and the chat is on screen.
 */
export function AgentPage({ chatId, close }: { chatId: string; close: () => void }) {
  const rows = useChatWorkers(chatId);
  const visible = useOnShow();
  const now = useElapsedClock(visible && rows.some(isWorking));
  const tree = useMemo(() => workerTree(rows), [rows]);
  return <>{tree.map((node, index) => (
    <AgentSheetRow key={node.row.id} node={node} first={index === 0} now={now} onOpen={row => { close(); openWorker(row); }} />
  ))}</>;
}

export const WorkerLedger = memo(function WorkerLedger({
  chatId,
  bots: _bots,
  activeRunId,
  maxHeight,
  bottomOffset = 0,
  keyboardHeight = 0,
  openAgentsRef,
  onHasAgentsChange,
}: {
  chatId: string;
  bots: readonly Bot[];
  activeRunId?: string;
  maxHeight?: number;
  /** Bottom clearance when the keyboard is down (e.g. composer + safe area dock). */
  bottomOffset?: number;
  /** Live software keyboard height (from react-native-keyboard-controller) so the modal stays clear of the keyboard while it dismisses, without double-counting the composer. */
  keyboardHeight?: number;
  /** Optional ref populated with an opener callback so trailing-edge swipe can open Agents. */
  openAgentsRef?: { current: (() => void) | null };
  /** Notifies parent when the Agents rail segment is available to open. */
  onHasAgentsChange?: (hasAgents: boolean) => void;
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
  const words = agentsRailSegment(rows, activeRunId);
  const teammate = teammateThreads(rows);
  const shownAgents = !!words || !!teammate;
  useEffect(() => {
    if (!shownAgents) setOpen(false);
    onHasAgentsChange?.(shownAgents);
    return () => onHasAgentsChange?.(false);
  }, [shownAgents, onHasAgentsChange]);
  const openSheet = useCallback(() => {
    if (!shownAgents) return;
    Keyboard.dismiss();
    setOpen(true);
  }, [shownAgents]);
  useEffect(() => {
    if (!openAgentsRef) return;
    openAgentsRef.current = shownAgents ? openSheet : null;
    return () => {
      openAgentsRef.current = null;
    };
  }, [openAgentsRef, shownAgents, openSheet]);
  const onShow = useOnShow();
  const reduceMotion = !!useReducedMotion();
  const now = useElapsedClock(open && working && onShow);
  const tree = useMemo(() => workerTree(rows), [rows]);
  const close = useCallback(() => setOpen(false), []);
  const dragY = useSharedValue(0);
  useEffect(() => {
    if (!open) dragY.value = 0;
  }, [open, dragY]);
  useBackLayer("sheet", close, open);
  const sheetDismissPan = usePanGesture({
    enabled: open,
    activeOffsetY: 14,
    failOffsetY: -10,
    failOffsetX: [-EDGE_SWIPE.FAIL_Y, EDGE_SWIPE.FAIL_Y],
    onUpdate: (event) => {
      "worklet";
      dragY.value = Math.max(0, event.translationY);
    },
    onDeactivate: (event) => {
      "worklet";
      if (!event.canceled && shouldDismissSheetDown(event.translationY, event.velocityY)) {
        scheduleOnRN(close);
      } else {
        dragY.value = reduceMotion
          ? withTiming(0, { duration: 120 })
          : withSpring(0, { damping: 24, stiffness: 320, mass: 0.7 });
      }
    },
    onFinalize: (event) => {
      "worklet";
      if (event.canceled) dragY.value = withTiming(0, { duration: 120 });
    },
  });
  const sheetDragStyle = useAnimatedStyle(() => {
    if (reduceMotion) {
      return {
        opacity: Math.max(0.25, 1 - dragY.value / 240),
        transform: [{ translateY: 0 }],
      };
    }
    return {
      opacity: 1,
      transform: [{ translateY: dragY.value }],
    };
  }, [reduceMotion]);
  // Ongoing threads stay one tap away. The edge swipe still opens the whole sheet.
  const thread = teammate?.id ? rows.find((row) => row.id === teammate.id) : undefined;
  const segments = useRailSegments(chatId, teammate
    ? [{ ...teammate.words, onPress: thread ? () => openWorker(thread) : openSheet }]
    : NO_SEGMENTS);
  const [railWidth, setRailWidth] = useState(0);
  if (!segments.length && !open) return null;
  const stats = workersLedgerStats(rows);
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

  return (
    <View
      testID="worker-dock-slot"
      onLayout={({ nativeEvent }) => setRailWidth(nativeEvent.layout.width)}
      pointerEvents="box-none"
      style={segments.length ? {
        minHeight: WORKER_DOCK_TRIGGER.slotHeight,
        paddingBottom: WORKER_DOCK_TRIGGER.slotHeight - WORKER_DOCK_TRIGGER.height,
        width: "100%",
        flexDirection: "row",
        justifyContent: "center",
        alignItems: "flex-start",
      } : undefined}
    >
      {segments.length > 0 && <RailCapsule segments={segments} width={railWidth} />}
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
          <GestureHandlerRootView style={{ flex: 1 }}>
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
              accessibilityLabel="Close agents"
              accessibilityRole="button"
              onPress={close}
              style={[StyleSheet.absoluteFill, { backgroundColor: colors.scrim }]}
            />
            <Animated.View
              testID="worker-dock-sheet"
              accessibilityViewIsModal
              accessibilityLabel={"Agents in this chat, " + stats}
              onAccessibilityEscape={() => {
                close();
                return true;
              }}
              style={[{ borderRadius: 16, overflow: "hidden", maxWidth: 468, width: "100%", alignSelf: "center" }, lift(theme, 2), sheetDragStyle]}
            >
              <View pointerEvents="none" style={StyleSheet.absoluteFill}>
                <Glass style={{ flex: 1, borderRadius: 16 }} />
              </View>
              <GestureDetector gesture={sheetDismissPan}>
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
                    Agents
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
                    accessibilityLabel="Close agents"
                    hitSlop={10}
                    style={{ minHeight: 32, minWidth: 44, alignItems: "flex-end", justifyContent: "center", paddingHorizontal: space.xs }}
                  >
                    <T variant="caption" weight="600" color="muted">
                      Done
                    </T>
                  </Tap>
                </View>
              </GestureDetector>
              <ScrollView style={{ maxHeight: modalLayout.maxListHeight }} nestedScrollEnabled keyboardShouldPersistTaps="handled" bounces={false}>
                {tree.length === 0 ? (
                  <View style={{ paddingVertical: space.xl, paddingHorizontal: space.md, alignItems: "center" }}>
                    <T variant="footnote" color="muted">No agents in this chat yet</T>
                  </View>
                ) : (
                  tree.map((node, index) => (
                    <AgentSheetRow
                      key={node.row.id}
                      node={node}
                      first={index === 0}
                      now={now}
                      onOpen={(row) => {
                        close();
                        openWorker(row);
                      }}
                    />
                  ))
                )}
              </ScrollView>
            </Animated.View>
          </View>
          </GestureHandlerRootView>
        </Modal>
      )}
    </View>
  );
});
