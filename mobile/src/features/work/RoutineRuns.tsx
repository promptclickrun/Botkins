// A flow's runs on the phone ("routine-runs-v1"): every run, newest first, with a filter. A run
// opens on its own page (/routine/run, RoutineRunPage) with its length, model, tokens, where its result
// went, the script's output and the reply. The desktop app shows the same in a list and a side panel
// (desktop/src/RoutineRuns.tsx). The rows come from the computer and are read again when a run changes.
import { router, useLocalSearchParams } from "expo-router";
import { ChevronRight, CircleDashed, MessageCircle, Play } from "lucide-react-native";
import { useEffect, useMemo, useState } from "react";
import { View } from "react-native";
import { openChat } from "@/features/chat/navigate";
import { useElapsedClock } from "@/features/chat/useElapsedClock";
import { FacePage } from "@/features/face/FacePage";
import { Heading } from "@/features/workflows/flowKit";
import { useCan, usePart } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { Button, Chip, Dot, EmptyState, Group, Loading, radius, space, T, Tap, type Tone, useTheme } from "@/ui";
import { past as whenWords } from "@/state/time";
import {
  filterCounts,
  matchesFilter,
  OUTCOMES,
  RUN_FILTERS,
  runDeliveryLabel,
  runLength,
  runLengthWords,
  runModelLabel,
  runSummary,
  tokensShort,
  type RoutineRunDetail,
  type RoutineRunList,
  type RoutineRunRow,
  type RunFilter,
  type RunTone,
} from "./runsModel";

const DOT_TONE: Record<RunTone, Tone> = { working: "info", ok: "success", quiet: "neutral", warning: "warning", failed: "danger" };

/** A key that changes whenever one of the routine's runs starts, changes status or ends, from the runs the phone follows. */
function useRunsKey(chatId: string) {
  const runs = usePart("runs");
  return useMemo(
    () =>
      (runs ?? [])
        .filter((r) => r.chatId === chatId)
        .map((r) => r.id + r.status + (r.finished ?? ""))
        .join(),
    [runs, chatId],
  );
}

/** The routine's run list, read from the computer and again whenever a run changes. */
function useRoutineRuns(chatId: string) {
  const key = useRunsKey(chatId);
  const [list, setList] = useState<RoutineRunList | null>();
  useEffect(() => {
    let live = true;
    api.routineRuns(chatId).then(
      (next) => live && setList(next),
      () => live && setList(null),
    );
    return () => {
      live = false;
    };
  }, [chatId, key]);
  return list;
}

export function RoutineRunsTab({ chatId }: { chatId: string }) {
  const list = useRoutineRuns(chatId);
  const [filter, setFilter] = useState<RunFilter>("all");
  const runs = list?.runs ?? [];
  const counts = useMemo(() => filterCounts(runs), [runs]);
  const now = useElapsedClock(runs.some((r) => r.outcome === "running"));
  const canUse = useCan("routines", "use");
  if (list === undefined) return <Loading />;
  if (list === null) return <EmptyState icon={CircleDashed} title="The runs couldn't be read" />;
  if (!runs.length)
    return <EmptyState icon={CircleDashed} title="No runs yet" action={canUse ? "Run now" : undefined} onAction={canUse ? () => void attempt(api.runRoutine(chatId), "Running now") : undefined} />;
  const shown = runs.filter((r) => matchesFilter(r, filter));
  return (
    <View style={{ gap: space.md }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
        {RUN_FILTERS.filter(({ id }) => id === "all" || counts[id] > 0).map(({ id, label }) => (
          <Chip key={id} label={id === "all" ? label : label + " · " + counts[id]} selected={filter === id} onPress={() => setFilter(id)} />
        ))}
      </View>
      <Group flat>
        {shown.map((run) => (
          <RunRow key={run.id} run={run} now={now} onPress={() => router.push({ pathname: "/routine/run", params: { chatId, runId: run.id } })} />
        ))}
      </Group>
      {list.total > runs.length && (
        <T variant="footnote" color="muted" center>
          {"Latest " + runs.length + " of " + list.total}
        </T>
      )}
    </View>
  );
}

function RunRow({ run, now, onPress }: { run: RoutineRunRow; now: number; onPress: () => void }) {
  const { colors } = useTheme();
  const { label, tone } = OUTCOMES[run.outcome];
  return (
    <Tap onPress={onPress} accessibilityRole="button" accessibilityLabel={label + ", " + whenWords(run.started) + ", " + runLengthWords(run, now)} style={{ flexDirection: "row", alignItems: "center", gap: space.md, padding: space.md }}>
      <Dot tone={DOT_TONE[tone]} size={9} />
      <View style={{ flex: 1, minWidth: 0 }}>
        <T variant="callout" weight="700">
          {label}
        </T>
        <T variant="footnote" color="muted" numberOfLines={1}>
          {whenWords(run.started) + " · " + runSummary(run)}
        </T>
      </View>
      <T variant="mono" color="muted">
        {runLength(run, now)}
      </T>
      <ChevronRight size={16} color={colors.faint} />
    </Tap>
  );
}

/** One run in full (route /routine/run). */
export default function RoutineRunPage() {
  const { colors } = useTheme();
  const { chatId, runId } = useLocalSearchParams<{ chatId: string; runId: string }>();
  const key = useRunsKey(chatId);
  const canUse = useCan("routines", "use");
  const [run, setRun] = useState<RoutineRunDetail | null>();
  useEffect(() => {
    let live = true;
    api.routineRunDetail(chatId, runId).then(
      (next) => live && setRun(next),
      () => live && setRun(null),
    );
    return () => {
      live = false;
    };
  }, [chatId, runId, key]);
  const now = useElapsedClock(run?.outcome === "running");
  if (run === undefined)
    return (
      <FacePage title="Run">
        <Loading />
      </FacePage>
    );
  if (!run)
    return (
      <FacePage title="Run">
        <EmptyState icon={CircleDashed} title="This run is gone" action="Open chat" onAction={() => openChat(chatId)} />
      </FacePage>
    );
  const { label } = OUTCOMES[run.outcome];
  const model = runModelLabel(run);
  const tiles = [
    { label: "Length", value: runLengthWords(run, now) },
    { label: model.note, value: model.value },
    { label: "Tokens", value: run.tokens ? tokensShort(run.tokens) : "0" },
    { label: "Result went to", value: runDeliveryLabel(run) },
  ];
  const box = { backgroundColor: colors.surface, borderRadius: radius.sm, padding: space.md } as const;
  return (
    <FacePage title={label}>
      <T color="muted">{whenWords(run.started) + " · " + (run.trigger === "manual" ? "Run now" : "Scheduled")}</T>
      {run.detail && run.outcome !== "completed" && (
        <T variant="subhead" color={run.outcome === "failed" ? "danger" : "muted"}>
          {run.detail}
        </T>
      )}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
        {tiles.map((tile) => (
          <View key={tile.label} style={[box, { flexBasis: "47%", flexGrow: 1 }]}>
            <T variant="headline" numberOfLines={1}>
              {tile.value}
            </T>
            <T variant="footnote" color="muted">
              {tile.label}
            </T>
          </View>
        ))}
      </View>
      {run.scriptOutput !== undefined && (
        <View>
          <Heading>{"Script output" + (run.script ? " · exit " + (run.script.exitCode ?? "none") : "")}</Heading>
          <View style={box}>
            <T variant="mono" selectable>
              {run.scriptOutput}
            </T>
          </View>
        </View>
      )}
      {!!run.reply && (
        <View>
          <Heading>Result</Heading>
          <View style={box}>
            <T variant="body" selectable>
              {run.reply}
            </T>
          </View>
        </View>
      )}
      <View style={{ flexDirection: "row", gap: space.sm }}>
        <Button title="Open chat" icon={MessageCircle} variant="secondary" onPress={() => openChat(chatId)} />
        {canUse && <Button title="Run again" icon={Play} variant="secondary" disabled={run.outcome === "running"} onPress={() => void attempt(api.runRoutine(chatId), "Running now")} />}
      </View>
    </FacePage>
  );
}
