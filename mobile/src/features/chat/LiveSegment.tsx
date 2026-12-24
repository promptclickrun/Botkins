// The end of a turn under way: the typing bubble and, opened, the log above it. The dots stay mounted
// as the log opens and closes. The finished turn's line (FoldRow.tsx) has the same key, so a log
// opened by hand stays open when the turn ends.
import { openActivity } from "@/features/face/layout/beside";
import { type ReactNode, useMemo } from "react";
import { StyleSheet, View } from "react-native";
import { useChatPrefs } from "@/state/chatPrefs";
import { useBots } from "@/state/hooks";
import { useApp } from "@/state/store";
import { space, T, Tap, useTheme } from "@/ui";
import { FEED } from "./feedModel";
import { LiveBubble, liveTools, useComposioKits } from "./LiveBubble";
import { foldStory, WORK_LINE } from "./fold";
import { flipFold, TrailList, useFoldOpen } from "./FoldRow";
import { StepLine } from "./WorkRows";
import { type Item, resolveLiveBody, underWay } from "./turn";
import { useChatWorkers } from "./workers";
import { backgroundWords, liveCalls, liveEntries, needsYouWords, trailSteps, workCounts, workRows } from "./workTrail";

/** `ripple` is the dots, drawn by the list (ChatFeed.tsx). */
export function LiveWork({ chatId, ripple, status }: {
  chatId: string;
  ripple: ReactNode;
  status?: Extract<Item, { kind: "live" }>;
}) {
  const work = useChatPrefs((prefs) => prefs.work);
  const visible = work !== "off";
  const run = useApp((state) => visible ? underWay(state.running[chatId]) : undefined);
  const showThinking = useChatPrefs(prefs => prefs.showThinking);
  const body = useApp(state => visible && showThinking && status && !status.reasoningIds ? state.texts[chatId] : undefined);
  const thinking = visible && showThinking && status ? resolveLiveBody(status, body, run).thinking : "";
  const tools = useChatPrefs((prefs) => prefs.tools);
  const workers = useChatWorkers(chatId);
  const updates = useChatPrefs(prefs => prefs.updates);
  const intent = useApp(state => visible && updates ? state.parts.live?.intents?.[chatId] : undefined)?.replace(/\s+/g, " ").trim().replace(/(…|\.\.\.)$/, "");
  const reasoning = showThinking ? run?.reasoning : undefined;
  const expandable = !!run && ((tools && !!(run.steps?.length || run.agents?.length)) || !!thinking.trim() || !!reasoning?.some(thought => thought.text.trim()));
  const key = chatId + ":" + (run?.id ?? "live");
  const open = useFoldOpen(key, work === "full") && expandable;
  const rows = useMemo(() => visible && tools ? workRows(run, workers) : [], [run, workers, tools, visible]);
  const counts = workCounts(rows);
  const active = useMemo(() => tools ? liveCalls(run) : [], [run, tools]);
  const bots = useBots();
  const now = liveTools(active, run, bots, useComposioKits(active));
  // The calls are grouped only while the log is open.
  const trail = useMemo(() => {
    if (!open || !run) return null;
    const steps = tools ? trailSteps(run, true) : [];
    return {
      lines: foldStory(liveEntries(steps, reasoning, thinking)),
      steps: new Map(steps.map(step => [step.id, step])),
    };
  }, [open, run, tools, reasoning, thinking]);
  const words = [now.words || intent || "Working", active.length > 1 && active.length + " calls under way", backgroundWords(counts), needsYouWords(counts.waiting), counts.failed && counts.failed + " failed"].filter(Boolean).join(", ");
  return (
    <View testID="live-work">
      {trail && run && (
        <View style={{ marginBottom: space.sm }}>
          <TrailList live chatId={chatId} runId={run.id} lines={trail.lines} steps={trail.steps} rows={rows}>
            {active.map(step => <StepLine key={step.id} chatId={chatId} runId={run.id} step={step} height={WORK_LINE} />)}
            {!active.length && !!intent && <T variant="subhead" color="muted" style={{ fontSize: 14, lineHeight: 20, paddingVertical: 12 }}>{intent}</T>}
          </TrailList>
          <Tap
            onPress={() => openActivity(chatId, run.id)}
            feel="select"
            accessibilityRole="button"
            accessibilityLabel="Log"
            accessibilityHint="Opens every step in Activity"
            style={{ alignSelf: "flex-start", minWidth: WORK_LINE, minHeight: WORK_LINE, justifyContent: "center" }}
          >
            <T variant="footnote" color="muted" style={{ fontSize: 13 }}>Log ↗</T>
          </Tap>
        </View>
      )}
      <LiveBubble marks={now.marks} bots={bots} words={words} open={open} toggle={expandable ? () => flipFold(key, open) : undefined}>{ripple}</LiveBubble>
    </View>
  );
}

/** The bubble's place while the computer that runs the turn can't be reached. */
export function Reconnecting() {
  const { colors } = useTheme();
  return (
    <View accessible accessibilityLiveRegion="polite" accessibilityLabel="Reconnecting"
      style={{ alignSelf: "flex-start", minHeight: FEED.RIPPLE_HEIGHT, justifyContent: "center", paddingHorizontal: 16, borderRadius: 21, borderTopLeftRadius: 6,
        backgroundColor: colors.surface, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.line }}>
      <T variant="subhead" color="muted">Reconnecting…</T>
    </View>
  );
}
