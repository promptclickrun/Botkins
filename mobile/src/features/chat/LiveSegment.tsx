// The turn under way, as the first segment of the rail over the message box (direction C of the
// work display, the owner's pick 2026-12-09): a small dot that breathes, what the bot is doing now
// ("Running tests", shimmering) and its clock ("0:42"). Anything that moves or floats is glass; the
// conversation shows only the bot's newest thought and its reply (LiveTurn.tsx). A tap opens the
// turn's activity. It replaced the status capsule over the message box. Its words are shared with
// the desktop app (`liveRailSegment` in desktop/src/shared/contextRail.ts). The clock ticks once a
// second only while the chat is on screen and the app is in front (useElapsedClock); with less
// motion nothing moves (BreathDot and Shimmer follow useMotion).
import { useMemo } from "react";
import { router } from "expo-router";
import { BreathDot, T, useTheme } from "@/ui";
import { Shimmer } from "@/ui/Shimmer";
import { useChatPrefs } from "@/state/chatPrefs";
import { useChat, useChatActivity } from "@/state/hooks";
import { activityLabel } from "@/state/sessionActivity";
import { useApp } from "@/state/store";
import { registerRailSegment, type RailSegment } from "./ContextRail";
import { islandSteps, liveDoing } from "./islandModel";
import { underWay } from "./turn";
import { useElapsedClock } from "./useElapsedClock";
import { liveRailSegment, type RailSegmentWords } from "../../../../desktop/src/shared/contextRail";

/**
 * The segment's inside: a dot that breathes, what the bot is doing (shimmering while it is on it)
 * and its clock in a quieter colour. With less motion it is still (BreathDot and Shimmer use useMotion).
 */
function LiveBody({ words }: { words: RailSegmentWords }) {
  const { colors } = useTheme();
  const waiting = words.tone === "attention";
  const said = (ink: boolean) => (
    <T variant="footnote" weight="600" color={waiting ? "warning" : ink ? "ink" : "ink2"} numberOfLines={1} ellipsizeMode="tail">
      {words.text}
    </T>
  );
  return (
    <>
      <BreathDot color={waiting ? colors.warning : colors.info} />
      <Shimmer on={!!words.busy} lit={said(true)} style={{ flexShrink: 1, maxWidth: 160 }}>
        {said(false)}
      </Shimmer>
      {!!words.clock && (
        <T variant="footnote" color="muted" numberOfLines={1} style={{ flexShrink: 0, fontVariant: ["tabular-nums"] }}>
          · {words.clock}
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
  const botId = useChat(chatId)?.botId;
  const who = useApp((state) => {
    const speaker = state.parts.live?.speakers[chatId] ?? botId;
    return state.parts.bots?.find((bot) => bot.id === speaker)?.name;
  });
  const live = !!run || streaming;
  // The spoken elapsed time changes every second. The step history does not.
  const steps = useMemo(() => run ? islandSteps(run).filter((step) => !step.agentId).length : 0, [run]);
  const doing = useMemo(() => liveDoing(run, activityLabel(state), thoughts), [run, state, thoughts]);
  const now = useElapsedClock(live);
  if (!live) return null;
  const waiting = state === "waiting" || state === "needs-input";
  const words = liveRailSegment(
    {
      since: run?.time ?? now,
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
    content: <LiveBody words={words} />,
    // A stream can arrive just before its run. The sheet binds to that turn when it lands.
    onPress: () => router.push({ pathname: "/chat/activity", params: run ? { chatId, runId: run.id } : { chatId } }),
  };
}

registerRailSegment("live", useLiveSegment);
