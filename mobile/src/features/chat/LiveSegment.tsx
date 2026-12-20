// The turn under way, at the end of the chat beside Ripple (the approved 1219 design, 2026-12-19;
// it replaced the rail's live segment and the Duo tool pill over the message box). One plain action
// and no clock: the bot's own call under way, else what it says it is doing (workTrail.ts), with a
// quiet "2 in background" and "1 needs you" in the warning colour under it. A tap opens the trail
// above the dots: the bot's calls so far in groups, a row for each helper, worker and background
// command the turn started, and last the current action, which folds it again. Ripple stays where it
// is, so the action is never said twice. The trail is the same component as a finished turn's
// (FoldRow.tsx). Work in chat sets the initial state of the live and reply disclosures separately.
import { router } from "expo-router";
import { foregroundStep } from "../../../../desktop/src/shared/contextRail";
import { BrandIcon } from "@/features/market/art";
import { brandId, toolLine } from "./chatActivity";
import { ChevronRight, ChevronUp, Globe, Images, MapPin, TriangleAlert } from "lucide-react-native";
import { type ReactNode, useMemo } from "react";
import { View } from "react-native";
import { useChatPrefs } from "@/state/chatPrefs";
import { useApp } from "@/state/store";
import { space, T, Tap, useTheme } from "@/ui";
import { Shimmer } from "@/ui/Shimmer";
import { foldStory, WORK_LINE } from "./fold";
import { flipFold, TrailList, useFoldOpen } from "./FoldRow";
import { underWay } from "./turn";
import { useChatWorkers } from "./workers";
import { backgroundWords, liveAction, needsYouWords, trailSteps, workCounts, workRows } from "./workTrail";

function LiveLabel({ action, expanded = false }: { action: string; expanded?: boolean }) {
  const line = (color: "ink" | "ink2") => (
    <T variant="subhead" weight={expanded ? "600" : undefined} color={color} numberOfLines={1} style={{ fontSize: 14, lineHeight: 19 }}>{action}</T>
  );
  return <Shimmer on style={{ flexShrink: 1 }} lit={line("ink")}>{line("ink2")}</Shimmer>;
}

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
export function LiveWork({ chatId, ripple, background = true, writing = false }: { chatId: string; ripple: ReactNode; background?: boolean; writing?: boolean }) {
  const { colors } = useTheme();
  const work = useChatPrefs((prefs) => prefs.work);
  const visible = !writing && work !== "off";
  const run = useApp((state) => visible ? underWay(state.running[chatId]) : undefined);
  const intent = useApp((state) => visible ? state.parts.live?.intents?.[chatId] : undefined);
  const tools = useChatPrefs((prefs) => prefs.tools);
  const workers = useChatWorkers(chatId);
  const updates = useChatPrefs(prefs => prefs.updates);
  // A choice for a running turn in Lines must not override Full, or vice versa.
  const key = (work === "full" ? "live-full:" : "live:") + chatId + ":" + (run?.id ?? "live");
  const open = useFoldOpen(key, work === "full") && visible && tools;
  const rows = useMemo(() => visible && tools ? workRows(run, workers) : [], [run, workers, tools, visible]);
  const counts = workCounts(rows);
  const fallback = liveAction(run, { intent: updates ? intent : undefined, tools });
  const active = tools ? foregroundStep(run?.steps) : undefined;
  const summary = active && toolLine(active, fallback);
  const action = summary?.label || fallback;
  const Icon = summary?.icon === "images" ? Images : summary?.icon === "places" ? MapPin : summary?.icon === "web" ? Globe : undefined;
  const marks = summary?.marks.length ? (
    <View style={{ flexDirection: "row" }}>
      {summary.marks.map((mark, i) => <View key={mark} style={{ marginLeft: i ? -4 : 0 }}><BrandIcon name={mark} id={brandId(mark)} size={17} /></View>)}
    </View>
  ) : Icon ? <Icon size={15} color={colors.muted} /> : null;
  // The calls are grouped only while the trail is open.
  const trail = useMemo(() => {
    if (!open || !run) return null;
    const steps = tools ? trailSteps(run, true) : [];
    return { lines: foldStory(steps.map((step) => ({ kind: "step" as const, key: "s" + step.id, step }))), steps: new Map(steps.map((step) => [step.id, step])) };
  }, [open, run, tools]);
  const toggle = () => flipFold(key, open);
  const hint = background ? backgroundWords(counts) : "";
  const waiting = needsYouWords(counts.waiting);
  return (
    <View testID="live-work">
      {trail && run && (
        <View style={{ marginBottom: space.sm }}>
          <TrailList chatId={chatId} runId={run.id} lines={trail.lines} steps={trail.steps} rows={rows}>
            <View style={{ flexDirection: "row", alignItems: "center" }}>
              <Tap
                testID="live-action"
                onPress={toggle}
                feel="select"
                sink={0.99}
                accessibilityRole="button"
                accessibilityLabel={action}
                accessibilityHint="Hides the work"
                accessibilityState={{ expanded: true }}
                style={{ flexShrink: 1, minHeight: WORK_LINE, flexDirection: "row", alignItems: "center", gap: 6 }}
              >
                {marks}
                <LiveLabel action={action} expanded />
                <ChevronUp size={14} color={colors.ink2} strokeWidth={2.4} />
              </Tap>
              <Tap
                onPress={() => router.push({ pathname: "/chat/activity", params: { chatId, runId: run.id } })}
                feel="select"
                accessibilityRole="button"
                accessibilityLabel="Log"
                accessibilityHint="Opens every step in Activity"
                style={{ marginLeft: "auto", minWidth: WORK_LINE, minHeight: WORK_LINE, alignItems: "flex-end", justifyContent: "center", paddingLeft: space.md }}
              >
                <T variant="footnote" color="muted" style={{ fontSize: 13 }}>
                  Log ↗
                </T>
              </Tap>
            </View>
          </TrailList>
        </View>
      )}
      <View style={{ flexDirection: "row", alignItems: "center", gap: 11 }}>
        {ripple}
        {visible && !tools && updates && !!intent && (
          <LiveLabel action={action} />
        )}
        {visible && !trail && tools && !!run && (
          <Tap
            testID="live-action"
            onPress={toggle}
            feel="select"
            sink={0.99}
            accessibilityRole="button"
            accessibilityLabel={[action, hint, waiting, counts.failed && `${counts.failed} failed`].filter(Boolean).join(", ")}
            accessibilityHint="Shows the work"
            accessibilityState={{ expanded: false }}
            style={{ flexShrink: 1, minHeight: WORK_LINE, flexDirection: "row", alignItems: "center", gap: 6 }}
          >
            {marks}
            <View style={{ flexShrink: 1, minWidth: 0 }}>
              <LiveLabel action={action} />
              {counts.failed > 0 && <T variant="footnote" color="danger">{counts.failed} failed</T>}
              {!!(hint || waiting) && (
                <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                  {!!hint && (
                    <T variant="footnote" color="muted" numberOfLines={1} style={{ flexShrink: 1, fontSize: 13, lineHeight: 17 }}>
                      {hint + (waiting ? " ·" : "")}
                    </T>
                  )}
                  {!!waiting && <NeedsYou words={waiting} />}
                </View>
              )}
            </View>
            <ChevronRight size={14} color={colors.muted} strokeWidth={2.4} />
          </Tap>
        )}
      </View>
    </View>
  );
}
