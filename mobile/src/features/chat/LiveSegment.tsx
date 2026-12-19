// The turn's current step and progress share one target. A tap opens Activity.
import { useMemo, useState } from "react";
import { View } from "react-native";
import { router } from "expo-router";
import { T, useTheme } from "@/ui";
import { useChatPrefs } from "@/state/chatPrefs";
import { useChat, useChatActivity } from "@/state/hooks";
import { activityLabel } from "@/state/sessionActivity";
import { useApp } from "@/state/store";
import { RAIL, RailCapsule, registerRailSegment, type RailSegment } from "./ContextRail";
import { islandSteps, liveDoing } from "./islandModel";
import { underWay } from "./turn";
import { useElapsedClock } from "./useElapsedClock";
import { foregroundStep, liveRailSegment, railProgress, RAIL_ORDER, type RailSegmentWords } from "../../../../desktop/src/shared/contextRail";
import { stepHeadline } from "./activityModel";

function LiveBody({ words, showClock }: { words: RailSegmentWords; showClock: boolean }) {
  const { colors, type } = useTheme();
  const waiting = words.tone === "attention";
  const size = Math.min(type.footnote.fontSize, 17);
  const lineHeight = Math.ceil(size * 1.25);
  const scale = words.detail ? Math.min(1.35, 22 / lineHeight) : 1.35;
  const line = { fontSize: size, lineHeight, includeFontPadding: false };
  return (
    <>
      <View style={{ width: 7, height: 7, borderRadius: 4, ...(words.tone === "muted" ? { borderWidth: 1.5, borderColor: colors.muted } : { backgroundColor: waiting ? colors.warning : colors.info }) }} />
      <View style={{ minWidth: 0, flexShrink: 1, maxWidth: 240, overflow: "hidden" }}>
        <T variant="footnote" weight="600" color={waiting ? "warning" : "ink2"} numberOfLines={1} ellipsizeMode="tail" maxFontSizeMultiplier={scale} style={line}>{words.text}</T>
        {!!words.detail && <T variant="footnote" color="muted" numberOfLines={1} ellipsizeMode="tail" maxFontSizeMultiplier={scale} style={line}>{words.detail}</T>}
      </View>
      {showClock && (
        <T variant="footnote" color="muted" numberOfLines={1} style={{ flexShrink: 0, fontVariant: ["tabular-nums"] }}>
          {words.clock}
        </T>
      )}
    </>
  );
}


/** The live segment's hook: called by the rail on every render, in the same order (ContextRail.tsx). */
export function useLiveSegment(chatId: string): RailSegment | null {
  const run = useApp((state) => underWay(state.running[chatId]));
  const streaming = useApp((state) => Object.hasOwn(state.parts.live?.streams ?? {}, chatId));
  const state = useChatActivity(chatId);
  const thoughts = useChatPrefs((prefs) => prefs.showThinking);
  const chat = useChat(chatId);
  const botId = chat?.botId;
  const connection = useApp(s => s.unified ? s.unifiedHosts.find(h => h.id === chat?.hostId)?.state : s.link);
  const intent = useApp(s => s.parts.live?.intents?.[chatId]);
  const who = useApp((state) => {
    const speaker = state.parts.live?.speakers[chatId] ?? botId;
    return state.parts.bots?.find((bot) => bot.id === speaker)?.name;
  });
  const live = !!run || streaming;
  // The spoken elapsed time changes every second. The step history does not.
  const steps = useMemo(() => run ? islandSteps(run).filter((step) => !step.agentId).length : 0, [run]);
  const progress = useMemo(() => railProgress(run), [run]);
  const doing = useMemo(() => liveDoing(run, intent?.trim() || activityLabel(state), thoughts), [run, state, thoughts, intent]);
  const now = useElapsedClock(live);
  if (!live) return null;
  const waiting = state === "waiting" || state === "needs-input";
  const words = liveRailSegment(
    {
      since: run?.time ?? now,
      progress,
      disconnected: connection === "offline" || connection === "connecting",
      steps,
      doing,
      waiting,
      who,
    },
    now,
  );
  if (!words) return null;
  return {
    ...words,
    testID: "rail-live",
    content: showClock => <LiveBody words={words} showClock={showClock} />,
    // A stream can arrive just before its run. The sheet binds to that turn when it lands.
    onPress: () => router.push({ pathname: "/chat/activity", params: run ? { chatId, runId: run.id } : { chatId } }),
  };
}

registerRailSegment("live", useLiveSegment);

/** The Duo canvas gets the current tool only. LiveTurn owns thinking; UIKit owns the timer. */
export function DuoLiveDock({ chatId, onPress }: { chatId: string; onPress: () => void }) {
  const showTools = useChatPrefs(prefs => prefs.tools);
  const step = useApp(state => showTools ? foregroundStep(underWay(state.running[chatId])?.steps) : undefined);
  const [width, setWidth] = useState(0);
  if (!step) return null;
  const title = stepHeadline(step);
  const words: RailSegmentWords = {
    key: "live", order: RAIL_ORDER.live, icon: "live", tone: "active",
    text: title, spoken: title, hint: "Opens this turn's activity",
  };
  const tool: RailSegment = {
    ...words, testID: "rail-live", onPress,
    content: () => <LiveBody words={words} showClock={false} />,
  };
  return (
    <View pointerEvents="box-none" onLayout={e => setWidth(e.nativeEvent.layout.width)}
      style={{ width: "100%", minHeight: RAIL.slotHeight, paddingBottom: RAIL.slotHeight - RAIL.height, alignItems: "center" }}>
      <RailCapsule segments={[tool]} width={width} />
    </View>
  );
}
