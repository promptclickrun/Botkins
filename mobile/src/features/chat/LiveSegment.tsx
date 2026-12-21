// The streaming headline above Ripple also toggles the work. The dots and the label
// stay mounted while details open above them. The reply fold has its own open state.
import { router } from "expo-router";
import { foregroundStep } from "../../../../desktop/src/shared/contextRail";
import { TriangleAlert } from "lucide-react-native";
import { type ReactNode, useMemo } from "react";
import { View } from "react-native";
import { useChatPrefs } from "@/state/chatPrefs";
import { useApp } from "@/state/store";
import { T, Tap, useTheme } from "@/ui";
import { LiveStatus } from "./LiveStatus";
import { foldStory, WORK_LINE } from "./fold";
import { flipFold, TrailList, useFoldOpen } from "./FoldRow";
import { thoughtHeadline } from "./activityStory";
import { StepLine } from "./WorkRows";
import { type Item, resolveLiveBody, underWay } from "./turn";
import { useChatWorkers } from "./workers";
import { backgroundWords, liveAction, liveEntries, needsYouWords, trailSteps, workCounts, workRows } from "./workTrail";

/** The warning colour's mark and words for work that waits on the person. */
function NeedsYou({ words }: { words: string }) {
  const { colors } = useTheme();
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 3, flexShrink: 0 }}>
      <TriangleAlert size={12} color={colors.warning} strokeWidth={2.4} />
      <T variant="footnote" weight="600" color="warning" numberOfLines={1} style={{ fontSize: 13, lineHeight: 17 }}>
        {words}
      </T>
    </View>
  );
}

/**
 * Ripple's row and, opened, the trail above it. `ripple` is the dots, drawn by the list (ChatFeed.tsx).
 * `background`: say how much runs in the background (off on Duo, whose Touch Bar counts the agents).
 */
export function LiveWork({ chatId, ripple, status, background = true, writing = false }: {
  chatId: string;
  ripple: ReactNode;
  status?: Extract<Item, { kind: "live" }>;
  background?: boolean;
  writing?: boolean;
}) {
  const work = useChatPrefs((prefs) => prefs.work);
  const visible = !writing && work !== "off";
  const run = useApp((state) => visible ? underWay(state.running[chatId]) : undefined);
  const showThinking = useChatPrefs(prefs => prefs.showThinking);
  const body = useApp(state => visible && showThinking && status && !status.reasoningIds ? state.texts[chatId] : undefined);
  const thinking = visible && showThinking && status ? resolveLiveBody(status, body, run).thinking : "";
  const tools = useChatPrefs((prefs) => prefs.tools);
  const workers = useChatWorkers(chatId);
  const updates = useChatPrefs(prefs => prefs.updates);
  const intent = useApp(state => visible && updates ? state.parts.live?.intents?.[chatId] : undefined);
  const reasoning = showThinking ? run?.reasoning : undefined;
  const older = status?.updates;
  const expandable = !!run && (tools || !!thinking || !!reasoning?.length || !!older?.length);
  // A choice for a running turn in Lines must not override Full, or vice versa.
  const key = (work === "full" ? "live-full:" : "live:") + chatId + ":" + (run?.id ?? "live");
  const open = useFoldOpen(key, work === "full") && expandable;
  const rows = useMemo(() => visible && tools ? workRows(run, workers) : [], [run, workers, tools, visible]);
  const counts = workCounts(rows);
  const fallback = liveAction(run, { intent, tools });
  const active = tools ? foregroundStep(run?.steps) : undefined;
  const thoughtId = status?.reasoningIds?.at(-1);
  const started = active && thoughtId ? reasoning?.findLast(item => item.id === thoughtId)?.started : undefined;
  const headline = active && (started ?? 0) <= active.started ? "" : thoughtHeadline(thinking);
  // The calls are grouped only while the trail is open.
  const trail = useMemo(() => {
    if (!open || !run) return null;
    const steps = tools ? trailSteps(run, true) : [];
    return {
      lines: foldStory(liveEntries(steps, reasoning, thinking, older)),
      steps: new Map(steps.map(step => [step.id, step])),
    };
  }, [open, run, tools, reasoning, thinking, older]);
  const hint = background ? backgroundWords(counts) : "";
  const waiting = needsYouWords(counts.waiting);
  const detail = [hint, waiting, counts.failed && `${counts.failed} failed`].filter(Boolean).join(", ");
  return (
    <View testID="live-work">
      {trail && run && (
        <TrailList live chatId={chatId} runId={run.id} lines={trail.lines} steps={trail.steps} rows={rows}>
          {active && <StepLine key={active.id} chatId={chatId} runId={run.id} step={active} height={WORK_LINE} />}
        </TrailList>
      )}
      {(expandable || (visible && !!(headline || intent))) && (
        <View style={{ flexDirection: "row", alignItems: "center" }}>
          <View style={{ flex: 1 }}>
            <LiveStatus
              headline={headline}
              fallback={fallback}
              step={active}
              open={open}
              toggle={expandable ? () => flipFold(key, open) : undefined}
              detail={detail}
            >
              {!open && counts.failed > 0 && <T variant="footnote" color="danger">{counts.failed} failed</T>}
              {!open && !!(hint || waiting) && (
                <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                  {!!hint && (
                    <T variant="footnote" color="muted" numberOfLines={1} style={{ flexShrink: 1, fontSize: 13, lineHeight: 17 }}>
                      {hint + (waiting ? " ·" : "")}
                    </T>
                  )}
                  {!!waiting && <NeedsYou words={waiting} />}
                </View>
              )}
            </LiveStatus>
          </View>
          {open && run && (
            <Tap
              onPress={() => router.push({ pathname: "/chat/activity", params: { chatId, runId: run.id } })}
              feel="select"
              accessibilityRole="button"
              accessibilityLabel="Log"
              accessibilityHint="Opens every step in Activity"
              style={{ minWidth: WORK_LINE, minHeight: WORK_LINE, alignItems: "flex-end", justifyContent: "center" }}
            >
              <T variant="footnote" color="muted" style={{ fontSize: 13 }}>Log</T>
            </Tap>
          )}
        </View>
      )}
      {ripple}
    </View>
  );
}
