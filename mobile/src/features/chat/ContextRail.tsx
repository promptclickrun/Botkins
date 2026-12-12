// The rail over the message box: one glass capsule with a segment for each thing attached to the
// chat now (its side pane, its agents; more as features register them), a hairline between
// segments, and nothing at all when there is none. Adapted from T3 Code's floating working control
// (apps/mobile/src/features/threads/floating-working-control.tsx, MIT; see THIRD-PARTY-NOTICES.txt).
// Which segments show and their words are plain logic shared with the desktop app
// (../../../../desktop/src/shared/contextRail.ts). `WorkerLedger` (workers.tsx) draws the rail where
// the Workers notch was.
//
// Adding a segment from another file, without editing the rail:
//
//   registerRailSegment("pulls", (chatId) => {
//     const count = usePulls(chatId).length;
//     return count ? { key: "pulls", order: 30, icon: "pulls", Icon: GitPullRequest, text: String(count), spoken: "Pull requests, " + count, hint: "Opens the chat's pull requests", onPress: () => openPulls(chatId) } : null;
//   });
//
// Register at module load (an import with side effects): a rail reads the list once when it
// mounts, so its hooks run in the same order on every render.
import { type Href, router } from "expo-router";
import { AppWindow, Brain, type LucideIcon, Monitor, Users } from "lucide-react-native";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Animated as NativeAnimated, StyleSheet, useWindowDimensions, View } from "react-native";
import Animated, { FadeIn, FadeOut, LinearTransition, ReduceMotion, useReducedMotion } from "react-native-reanimated";
import { usePart } from "@/state/hooks";
import { api } from "@/state/link";
import { useApp } from "@/state/store";
import { Glass, T, Tap, useMotion, useTheme } from "@/ui";
import { paneFront } from "../pane/pane";
import { paneRailSegment, railFit, railSegments, type RailSegmentWords } from "../../../../desktop/src/shared/contextRail";

export { RAIL_ORDER, type RailSegmentWords } from "../../../../desktop/src/shared/contextRail";

/** A segment as the rail draws it: its words, its icon, and what a tap does. */
export type RailSegment = RailSegmentWords & {
  onPress: () => void;
  Icon?: LucideIcon;
  testID?: string;
  /** For a segment that opens something in place (the Agents sheet): whether it is open. */
  expanded?: boolean;
  /** A segment that draws its own inside (the turn under way, LiveSegment.tsx): it takes the place of the icon and words. */
  content?: ReactNode;
};

/** A segment's hook: called on every render of the rail, in the same order. */
export type RailSegmentHook = (chatId: string) => RailSegment | null;

const registry: { key: string; use: RailSegmentHook }[] = [];

/** Adds a segment to every rail mounted from now on. A key registers once. */
export function registerRailSegment(key: string, use: RailSegmentHook) {
  if (!registry.some((entry) => entry.key === key)) registry.push({ key, use });
}

/**
 * Use a real 44pt target: hit slop outside the clipping capsule can't receive taps.
 */
export const RAIL = { height: 44, slotHeight: 48, hitSlop: { top: 0, right: 0, bottom: 0, left: 0 }, iconSize: 15 } as const;

/** The pane's sheet (usePane.ts). Typed routes are made when Metro starts; this one is cast until then. */
const paneSheet = (chatId: string, panel: string) => ({ pathname: "/chat/pane", params: { chatId, panel } }) as unknown as Href;

const PANE_ICONS: Record<string, LucideIcon> = { screen: Monitor, panel: AppWindow };

/** The side pane's segment: what the pane holds now; a tap opens its sheet on the tab in front. */
function usePaneSegment(chatId: string): RailSegment | null {
  const supported = usePart("meta")?.capabilities.includes("side-pane-v1");
  const pane = useApp((state) => state.chats[chatId]?.pane);
  const words = supported ? paneRailSegment(pane?.panels, false) : null;
  if (!words) return null;
  return {
    ...words,
    testID: "rail-pane",
    Icon: PANE_ICONS[words.icon] ?? AppWindow,
    onPress: () => {
      const front = paneFront(pane);
      if (!front) return;
      void api.sidePane(chatId, "opened").catch(() => {});
      router.push(paneSheet(chatId, front.id));
    },
  };
}

/** The segments a chat's rail shows: the side pane's, the rail owner's own (`own`), and every registered one, in order. */
export function useRailSegments(chatId: string, own: readonly (RailSegment | null)[]): RailSegment[] {
  // The React Compiler must leave this function as it is written. Each registered segment is a
  // hook, called here in a loop over a list that never changes for this rail. Compiled, the loop
  // is taken for a pure calculation and skipped when its inputs are the same, so the hooks inside
  // stop being called and React stops the screen with "Rendered fewer hooks than expected".
  "use no memo";
  const [entries] = useState(() => [...registry]);
  const pane = usePaneSegment(chatId);
  const extra: (RailSegment | null)[] = [];
  for (const entry of entries) extra.push(entry.use(chatId));
  return railSegments([pane, ...own, ...extra]);
}

const ENTERING = FadeIn.duration(180).reduceMotion(ReduceMotion.System);
const EXITING = FadeOut.duration(120).reduceMotion(ReduceMotion.System);
const LAYOUT = LinearTransition.duration(240).reduceMotion(ReduceMotion.System);
const ICONS: Record<string, LucideIcon> = { agents: Users, ...PANE_ICONS };

/** The people icon breathes while work runs, only while the chat is on screen and motion is welcome. Native driver: nothing crosses the bridge. */
function Breathing({ on, children }: { on: boolean; children: React.ReactNode }) {
  // The app's own rule for a loop (useMotion): the Animations switch, Reduce Motion, the screen showing and the app in front.
  const run = useMotion(on);
  const opacity = useRef(new NativeAnimated.Value(1)).current;
  useEffect(() => {
    if (!run) {
      opacity.setValue(1);
      return;
    }
    const loop = NativeAnimated.loop(
      NativeAnimated.sequence([
        NativeAnimated.timing(opacity, { toValue: 0.45, duration: 800, useNativeDriver: true }),
        NativeAnimated.timing(opacity, { toValue: 1, duration: 800, useNativeDriver: true }),
      ]),
    );
    loop.start();
    return () => loop.stop();
  }, [run, opacity]);
  return <NativeAnimated.View style={{ opacity }}>{children}</NativeAnimated.View>;
}

function Segment({ segment, first, brain, measure }: { segment: RailSegment; first: boolean; brain: boolean; measure: (key: string, width: number) => void }) {
  const { colors } = useTheme();
  const reduced = useReducedMotion();
  const Icon = segment.Icon ?? ICONS[segment.icon] ?? AppWindow;
  const tone = segment.tone ?? "muted";
  const own = !!segment.content;
  const fg = tone === "attention" ? colors.warning : tone === "active" ? colors.info : segment.selected ? colors.ink : colors.ink2;
  return (
    <Animated.View entering={reduced ? undefined : ENTERING} exiting={reduced ? undefined : EXITING}
      onLayout={segment.icon === "live" ? undefined : ({ nativeEvent }) => measure(segment.key, nativeEvent.layout.width)}
      style={{ height: RAIL.height, minWidth: 44, flexShrink: segment.icon === "live" ? 1 : 0 }}>
      <Tap
        testID={segment.testID ?? "rail-" + segment.key}
        onPress={segment.onPress}
        feel="select"
        sink={0.95}
        hitSlop={RAIL.hitSlop}
        accessibilityRole="button"
        accessibilityLabel={segment.spoken}
        accessibilityHint={segment.hint}
        accessibilityState={segment.expanded !== undefined ? { expanded: segment.expanded } : segment.selected ? { selected: true } : undefined}
        style={{
          height: "100%",
          minWidth: 44,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "center",
          gap: 5,
          paddingHorizontal: own ? 10 : 8,
          backgroundColor: tone === "attention" && !own ? colors.warningSoft : segment.selected || segment.expanded ? colors.accentSoft : "transparent",
        }}
      >
        {!first && <View testID="rail-hairline" pointerEvents="none" style={{ position: "absolute", left: 0, top: (RAIL.height - 16) / 2, height: 16, width: StyleSheet.hairlineWidth, backgroundColor: colors.line }} />}
        {brain ? (
          <Brain size={19} color={fg} strokeWidth={2} />
        ) : own ? (
          segment.content
        ) : (
          <>
            <Breathing on={!!segment.busy}>
              <Icon size={RAIL.iconSize} color={fg} strokeWidth={2.1} />
            </Breathing>
            {!!segment.text && (
              <T variant="footnote" weight="600" color={fg} numberOfLines={1} style={{ fontVariant: ["tabular-nums"] }}>
                {segment.text}
              </T>
            )}
          </>
        )}
      </Tap>
    </Animated.View>
  );
}

/**
 * The capsule: Botkins' glass (Apple's Liquid Glass where the phone has it, a matching blur where
 * it doesn't), its segments with a hairline between them, and its width following a segment in or
 * out. With reduced motion nothing animates.
 */
export function RailCapsule({ segments, width }: { segments: readonly RailSegment[]; width: number }) {
  const reduced = useReducedMotion();
  const [widths, setWidths] = useState<Record<string, number>>({});
  const { fontScale } = useWindowDimensions();
  const { type } = useTheme();
  const measure = (key: string, w: number) => setWidths(old => old[key] === w ? old : { ...old, [key]: w });
  const live = segments.find(s => s.icon === "live");
  const controls = segments.reduce((sum, s) => s === live ? sum : sum + (widths[s.key] ?? 44), 0);
  const em = type.footnote.fontSize * Math.min(fontScale, 1.35);
  // Tabular clock digits, including the longer hour form. A tick never changes the budget.
  const fit = railFit(width, controls, (live?.clock?.length ?? 0) * em * 0.65, em);
  const wrap = width > 0 && (live ? fit.wrap : controls > width);
  if (!segments.length) return null;
  return (
    <Animated.View
      testID="rail-capsule"
      accessibilityRole="toolbar"
      accessibilityLabel="Attached to this chat"
      layout={reduced ? undefined : LAYOUT}
      style={{ maxWidth: "100%", height: wrap ? undefined : RAIL.height, flexWrap: wrap ? "wrap" : "nowrap", justifyContent: "center", borderRadius: RAIL.height / 2, flexDirection: "row", alignItems: "center", overflow: "hidden" }}
    >
      <View pointerEvents="none" style={StyleSheet.absoluteFill}>
        <Glass interactive style={{ flex: 1, borderRadius: RAIL.height / 2 }} />
      </View>
      {segments.map((segment, index) => (
        <Segment key={segment.key} segment={segment} first={index === 0} brain={segment === live && fit.brain} measure={measure} />
      ))}
    </Animated.View>
  );
}
