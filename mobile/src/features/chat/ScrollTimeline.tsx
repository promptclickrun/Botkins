// Right-edge scroll timeline for chats: fine horizontal tick marks that track the visible turn,
// fan out in a Gaussian fisheye wave under the finger, show a floating preview tooltip, and jump
// straight to the chosen turn with haptic feedback.
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { type AccessibilityActionEvent, I18nManager, type LayoutChangeEvent, StyleSheet, View } from "react-native";
import { GestureDetector, useCompetingGestures, usePanGesture, useTapGesture } from "react-native-gesture-handler";
import Animated, {
  type SharedValue,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { useStore } from "zustand";
import { haptic, radius, T, useTheme } from "@/ui";
import { MessageTimestamp } from "./MessageDates";
import type { createChatViewport } from "./scroll";
import {
  anchorIndexToTickIndex,
  computeRailLayout,
  extractTimelineAnchors,
  MOBILE_WAVE_CONFIG,
  resolveActiveAnchorIndex,
  sampleTimelineTicks,
  type MobileTimelineAnchor,
  TIMELINE_STRIP_REACH,
  type TimelineStrip,
} from "./scrollTimelineModel";
import type { Item } from "./turn";

const HIT_WIDTH = 34;
const RAIL_PAD_Y = 12;
const POPOVER_EDGE_PAD = 28;
const POPOVER_OFFSET_X = 36;

type TimelineTickRowProps = {
  /** The style's side the bar grows from (the system swaps it in right-to-left text). */
  edge: "left" | "right";
  index: number;
  top: number;
  active: boolean;
  focusPos: SharedValue<number>;
  mutedColor: string;
  inkColor: string;
  still: boolean;
};

function TimelineTickRow({ index, top, active, focusPos, mutedColor, inkColor, still, edge }: TimelineTickRowProps) {
  const animStyle = useAnimatedStyle(() => {
    const f = focusPos.value;
    const baseW = MOBILE_WAVE_CONFIG.baseWidth;
    const activeW = MOBILE_WAVE_CONFIG.activeWidth;
    const peakW = MOBILE_WAVE_CONFIG.peakWidth;
    const baseOp = MOBILE_WAVE_CONFIG.baseOpacity;

    if (f < -0.5) {
      const targetW = active ? activeW : baseW;
      const targetOp = active ? 1 : baseOp;
      return {
        width: still ? targetW : withTiming(targetW, { duration: 110 }),
        height: active ? 2 : 1.5,
        opacity: still ? targetOp : withTiming(targetOp, { duration: 110 }),
        backgroundColor: active ? inkColor : mutedColor,
      };
    }

    const dist = Math.abs(index - f);
    const focused = Math.round(f) === index;
    if (still) {
      const w = focused ? peakW * 0.8 : active ? activeW : baseW;
      return {
        width: w,
        height: focused || active ? 2 : 1.5,
        opacity: focused ? 1 : active ? 0.85 : baseOp,
        backgroundColor: focused || active ? inkColor : mutedColor,
      };
    }

    const sigma = MOBILE_WAVE_CONFIG.sigma;
    const wave = Math.exp(-(dist * dist) / (2 * sigma * sigma));
    const waveW = baseW + (peakW - baseW) * wave;
    const w = active ? Math.max(activeW, waveW) : waveW;
    const op = focused ? 1 : active ? Math.max(0.85, baseOp + (1 - baseOp) * wave) : baseOp + (1 - baseOp) * wave;

    return {
      width: w,
      height: focused || active ? 2 : 1.5,
      opacity: op,
      backgroundColor: focused || active ? inkColor : mutedColor,
    };
  }, [index, active, mutedColor, inkColor, still]);

  return (
    <Animated.View
      pointerEvents="none"
      style={[
        {
          position: "absolute",
          [edge]: 4,
          top: top - 1,
          borderRadius: 999,
        },
        animStyle,
      ]}
    />
  );
}

const NO_SPAN = { first: -1, last: -1 };
const NO_ROWS: readonly Item[] = [];

export type ScrollTimelineProps = {
  chatId: string;
  /** The chat's rows, oldest first (ChatFeed.tsx). */
  data: readonly Item[];
  viewport: ReturnType<typeof createChatViewport>;
  top: number;
  bottom: number;
  /** In the Duo's Touch Bar strip instead of over the transcript's edge (useTimelineStrip.ts). */
  strip?: TimelineStrip | null;
  atLatest: boolean;
  onJump: (anchor: MobileTimelineAnchor) => void;
};

export function ScrollTimeline({ chatId, data, viewport, top, bottom, strip, atLatest, onJump }: ScrollTimelineProps) {
  const { colors } = useTheme();
  const still = !!useReducedMotion();
  const formatTime = useContext(MessageTimestamp);
  const visible = useStore(viewport.timeline.visible);
  // The rail shows only while the reader scrolls. While it is away it follows nothing: not the rows
  // on screen, and not the chat's rows, which change with every step of a turn.
  const span = useStore(viewport.span, (now) => (visible ? now : NO_SPAN));
  const [rows, setRows] = useState<readonly Item[]>(NO_ROWS);
  useEffect(() => {
    if (visible) setRows(data);
  }, [visible, data]);

  const [containerHeight, setContainerHeight] = useState(380);
  const [scrubIndex, setScrubIndex] = useState<number | null>(null);

  const anchors = useMemo(() => extractTimelineAnchors(rows), [rows]);
  const layout = useMemo(
    () => computeRailLayout(anchors.length, Math.min(containerHeight - 2 * RAIL_PAD_Y, Math.max(80, Math.round(containerHeight * 0.68)))),
    [anchors.length, containerHeight],
  );
  const ticks = useMemo(() => sampleTimelineTicks(anchors, layout.maxTicks), [anchors, layout.maxTicks]);

  const activeAnchorIndex = useMemo(
    () => resolveActiveAnchorIndex(anchors, span, atLatest),
    [anchors, span, atLatest],
  );
  const activeTickIndex = useMemo(
    () => anchorIndexToTickIndex(activeAnchorIndex, ticks),
    [activeAnchorIndex, ticks],
  );

  // Shared values keep 120fps wave tracking on the UI thread with JS notifications only on tick change.
  const focusPos = useSharedValue(-1);
  const lastIndexSV = useSharedValue(-1);
  const didScrubSV = useSharedValue(0);
  const pitchSV = useSharedValue(layout.pitch);
  const countSV = useSharedValue(ticks.length);
  const railOpacity = useSharedValue(visible ? 1 : 0);

  const ticksRef = useRef(ticks);
  ticksRef.current = ticks;
  const onJumpRef = useRef(onJump);
  onJumpRef.current = onJump;
  const tappedTickRef = useRef<number | null>(null);

  useEffect(() => {
    pitchSV.value = layout.pitch;
    countSV.value = ticks.length;
  }, [layout.pitch, ticks.length, pitchSV, countSV]);

  useEffect(() => {
    const target = visible ? 1 : 0;
    railOpacity.value = still ? target : withTiming(target, { duration: visible ? 140 : 260 });
    if (!visible) {
      focusPos.value = -1;
      lastIndexSV.value = -1;
      didScrubSV.value = 0;
      tappedTickRef.current = null;
      setScrubIndex(null);
    }
  }, [visible, still, railOpacity, focusPos, lastIndexSV, didScrubSV]);

  useEffect(() => {
    viewport.timeline.hide();
    railOpacity.value = 0;
    focusPos.value = -1;
    lastIndexSV.value = -1;
    didScrubSV.value = 0;
    tappedTickRef.current = null;
    setScrubIndex(null);
  }, [chatId, viewport, railOpacity, focusPos, lastIndexSV, didScrubSV]);

  const railAnimatedStyle = useAnimatedStyle(() => ({
    opacity: railOpacity.value,
  }));

  const handleScrubStart = useCallback((idx: number) => {
    viewport.timeline.hold("scrub");
    tappedTickRef.current = idx;
    haptic.select();
    setScrubIndex(idx);
  }, [viewport]);

  const handleScrubTick = useCallback((idx: number) => {
    tappedTickRef.current = idx;
    haptic.select();
    setScrubIndex(idx);
  }, []);

  const handleCommitTick = useCallback((idx: number) => {
    tappedTickRef.current = null;
    setScrubIndex(null);
    viewport.timeline.release("scrub");
    const tick = ticksRef.current[idx];
    if (tick) onJumpRef.current(tick.anchor);
  }, [viewport]);

  const handleTapTick = useCallback((idx: number) => {
    const alreadyTicked = tappedTickRef.current === idx;
    tappedTickRef.current = null;
    setScrubIndex(null);
    viewport.timeline.release("scrub");
    viewport.timeline.poke();
    if (!alreadyTicked) haptic.select();
    const tick = ticksRef.current[idx];
    if (tick) onJumpRef.current(tick.anchor);
  }, [viewport]);

  const handleClearScrub = useCallback(() => {
    tappedTickRef.current = null;
    setScrubIndex(null);
    viewport.timeline.release("scrub");
  }, [viewport]);

  // The timeline's physical side. In right-to-left text the system swaps `left` and `right` in styles.
  const rtl = I18nManager.isRTL;
  const side = strip?.side ?? "right";
  const edge = (side === "right") === rtl ? "left" : "right";
  const align = (side === "right") === rtl ? "flex-start" : "flex-end";
  const pan = usePanGesture({
    enabled: visible,
    activeOffsetY: [-4, 4],
    // Tight horizontal fail threshold so a trailing-edge horizontal swipe wins immediately.
    failOffsetX: [-10, 10],
    onBegin: (event) => {
      "worklet";
      const count = countSV.value;
      const pitch = pitchSV.value;
      if (count <= 1 || pitch <= 0) return;
      didScrubSV.value = 0;
      const raw = (event.y - RAIL_PAD_Y) / pitch;
      const pos = Math.max(0, Math.min(count - 1, raw));
      const idx = Math.round(pos);
      lastIndexSV.value = idx;
    },
    onActivate: (event) => {
      "worklet";
      const count = countSV.value;
      const pitch = pitchSV.value;
      if (count <= 1 || pitch <= 0) return;
      didScrubSV.value = 1;
      const raw = (event.y - RAIL_PAD_Y) / pitch;
      const pos = Math.max(0, Math.min(count - 1, raw));
      focusPos.value = pos;
      const idx = Math.round(pos);
      lastIndexSV.value = idx;
      scheduleOnRN(handleScrubStart, idx);
    },
    onUpdate: (event) => {
      "worklet";
      const count = countSV.value;
      const pitch = pitchSV.value;
      if (count <= 1 || pitch <= 0) return;
      didScrubSV.value = 1;
      const raw = (event.y - RAIL_PAD_Y) / pitch;
      const pos = Math.max(0, Math.min(count - 1, raw));
      focusPos.value = pos;
      const idx = Math.round(pos);
      if (idx !== lastIndexSV.value) {
        lastIndexSV.value = idx;
        scheduleOnRN(handleScrubTick, idx);
      }
    },
    onFinalize: () => {
      "worklet";
      const idx = lastIndexSV.value;
      const scrubbed = didScrubSV.value === 1;
      focusPos.value = -1;
      lastIndexSV.value = -1;
      didScrubSV.value = 0;
      if (scrubbed && idx >= 0) {
        scheduleOnRN(handleCommitTick, idx);
      } else {
        scheduleOnRN(handleClearScrub);
      }
    },
  });

  const tap = useTapGesture({
    enabled: visible,
    onActivate: (event) => {
      "worklet";
      const count = countSV.value;
      const pitch = pitchSV.value;
      if (count <= 1 || pitch <= 0) return;
      const raw = (event.y - RAIL_PAD_Y) / pitch;
      const pos = Math.max(0, Math.min(count - 1, raw));
      const idx = Math.round(pos);
      focusPos.value = -1;
      lastIndexSV.value = -1;
      scheduleOnRN(handleTapTick, idx);
    },
  });

  const gesture = useCompetingGestures(pan, tap);

  const onLayout = (event: LayoutChangeEvent) => {
    const h = Math.round(event.nativeEvent.layout.height);
    if (h !== containerHeight) setContainerHeight(h);
  };

  const handleAccessibilityAction = (event: AccessibilityActionEvent) => {
    const action = event.nativeEvent.actionName;
    const delta = action === "increment" ? 1 : action === "decrement" ? -1 : 0;
    if (!delta) return;
    const nextIdx = Math.max(0, Math.min(ticks.length - 1, activeTickIndex + delta));
    const tick = ticks[nextIdx];
    if (tick && nextIdx !== activeTickIndex) {
      viewport.timeline.poke();
      haptic.select();
      onJump(tick.anchor);
    }
  };

  if (anchors.length < 2 || ticks.length < 2) return null;

  const scrubbedTick = visible && scrubIndex !== null ? ticks[Math.max(0, Math.min(ticks.length - 1, scrubIndex))] : null;
  const scrubbedTime = scrubbedTick?.anchor.time ? formatTime(scrubbedTick.anchor.time) : "";
  const rawTooltipY = (scrubIndex ?? 0) * layout.pitch;
  const clampedTooltipY =
    layout.railHeight > POPOVER_EDGE_PAD * 2
      ? Math.max(POPOVER_EDGE_PAD, Math.min(layout.railHeight - POPOVER_EDGE_PAD, rawTooltipY))
      : rawTooltipY;

  const activeTick = ticks[activeTickIndex] ?? ticks[0];
  const valueText = activeTick
    ? `${activeTick.anchor.label}${activeTick.anchor.time ? `, ${formatTime(activeTick.anchor.time)}` : ""}`
    : undefined;

  return (
    <Animated.View
      pointerEvents={visible ? "box-none" : "none"}
      accessibilityElementsHidden={!visible}
      importantForAccessibility={visible ? "auto" : "no-hide-descendants"}
      onLayout={onLayout}
      style={[
        {
          position: "absolute",
          left: 0,
          right: 0,
          // In the Touch Bar strip it reaches past the chat's edge, so a drag can start on either side of it.
          ...(strip && { [edge]: -TIMELINE_STRIP_REACH }),
          alignItems: align,
          overflow: "hidden",
          top: strip ? strip.top : top + 10,
          bottom: strip ? strip.bottom : bottom + 14,
          justifyContent: "center",
          zIndex: 8,
        },
        railAnimatedStyle,
      ]}
    >
      <View style={{ position: "relative", alignItems: align }} pointerEvents={visible ? "box-none" : "none"}>
        {scrubbedTick && (
          <View
            pointerEvents="none"
            style={{
              position: "absolute",
              [edge]: POPOVER_OFFSET_X,
              top: RAIL_PAD_Y + clampedTooltipY - 26,
              maxWidth: 236,
              minWidth: 124,
              paddingHorizontal: 13,
              paddingVertical: 9,
              borderRadius: radius.md,
              backgroundColor: colors.raised,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: colors.line,
              shadowColor: colors.shadow,
              shadowOpacity: 0.16,
              shadowRadius: 12,
              shadowOffset: { width: 0, height: 4 },
              elevation: 6,
            }}
          >
            <T variant="subhead" weight="500" numberOfLines={1}>
              {scrubbedTick.anchor.label}
            </T>
            {!!scrubbedTime && (
              <T variant="footnote" color="muted" numberOfLines={1} style={{ marginTop: 1, fontVariant: ["tabular-nums"] }}>
                {scrubbedTime}
              </T>
            )}
          </View>
        )}

        <GestureDetector gesture={gesture}>
          <View
            accessible={visible}
            accessibilityRole="adjustable"
            accessibilityLabel="Chat scroll timeline"
            accessibilityValue={{
              min: 1,
              max: ticks.length,
              now: activeTickIndex + 1,
              text: valueText,
            }}
            accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
            onAccessibilityAction={handleAccessibilityAction}
            style={{
              width: HIT_WIDTH,
              height: Math.max(layout.railHeight, 12) + RAIL_PAD_Y * 2,
              justifyContent: "flex-start",
              alignItems: align,
            }}
          >
            <View
              pointerEvents="none"
              style={{
                position: "relative",
                width: HIT_WIDTH,
                height: Math.max(layout.railHeight, 12),
                marginTop: RAIL_PAD_Y,
              }}
            >
              {ticks.map((tick, idx) => (
                <TimelineTickRow
                  key={tick.anchor.itemKey}
                  index={idx}
                  top={idx * layout.pitch}
                  active={idx === activeTickIndex}
                  focusPos={focusPos}
                  mutedColor={colors.muted}
                  inkColor={colors.ink}
                  still={still}
                  edge={edge}
                />
              ))}
            </View>
          </View>
        </GestureDetector>
      </View>
    </Animated.View>
  );
}
