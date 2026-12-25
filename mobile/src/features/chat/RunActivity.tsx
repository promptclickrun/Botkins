// A turn's activity (route /chat/activity). Current work stays above the independently scrolling
// history. Chapters and their steps read newest first, including work still in progress.
import { router, useLocalSearchParams } from "expo-router";
import { ChevronDown, ChevronRight, CircleDashed } from "lucide-react-native";
import { memo, type ReactNode, useCallback, useEffect, useMemo, useState } from "react";
import { ActivityIndicator, ScrollView, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { Step, StepDetail, TeamAsk } from "@/link/types";
import { useChatPrefs } from "@/state/chatPrefs";
import { useBots, useChat, useChatActivity, useModels, useWatchedChat } from "@/state/hooks";
import { api } from "@/state/link";
import { activityLabel } from "@/state/sessionActivity";
import { ActivityUpdates } from "./ActivityUpdates";
import { useElapsedClock } from "./useElapsedClock";
import { useWatchedReasoning } from "./useWatchedReasoning";
import { modelName } from "@/state/models";
import { useApp } from "@/state/store";
import { compactNumber, duration } from "@/state/time";
import { AgentMessageRail } from "./AgentMessageRail";
import { hasDispatches } from "./agentRailModel";
import { UpdateBody } from "./Aside";
import { Badge, EmptyState, Group, Label, Markdown, Row, Sheet, space, T, Tap, type Tone, useTheme } from "@/ui";
import { CommandCard, DiffCard, KindIcon, StepDetailView, ThinkingBlock } from "./ActivityWidgets";
import { formatLookupLine, formatWorkingDuration, isCodingKind, isLookupStep, lookupSteps, parseStepInput, stepHeadline, summarizeSteps, visibleSteps } from "./activityModel";
import { activityView, type Chapter, type CrewMember, crewOf, isLive, storyChapters, type StoryUpdate, thoughtBody, thoughtHeading } from "./activityStory";
import { clockOffset, countWords, failedTail, openChapters } from "./crew";
import { TodoList, TodoSummaryLine } from "./TodoList";
import { StepMark } from "./bits";
import { commandSheet, helperSheet } from "./HelperRail";
import { activeWorkersOf, openWorker, useChatWork, useChatWorkers } from "./workers";
import { latestWords, withCommands } from "./childWork";
import { isVoiceTranscriptInterim } from "./turn";

const STATUS_TONE: Record<string, Tone> = { Working: "accent", Completed: "success", "Needs you": "danger", Stopped: "neutral", Interrupted: "warning" };

/**
 * A step's input and output, read from the computer when it came without them (`more`,
 * "step-details-v1") and `fetches` is true, and again when it finishes.
 */
function useStepDetail(step: Step, chatId: string | undefined, runId: string | undefined, fetches: boolean) {
  const [detail, setDetail] = useState<StepDetail | "failed">();
  const stepId = step.id;
  const finished = step.finished;
  useEffect(() => {
    if (!fetches || !chatId || !runId) return;
    let live = true;
    api["link.step"](chatId, runId, stepId).then(
      (value) => live && setDetail(value ?? {}),
      () => live && setDetail((held) => held ?? "failed"),
    );
    return () => {
      live = false;
    };
  }, [fetches, chatId, runId, stepId, finished]);
  const read = typeof detail === "object" ? detail : undefined;
  const effectiveStep: Step = read ? { ...step, input: read.input ?? step.input, output: read.output ?? step.output } : step;
  return { detail, effectiveStep };
}

/** One step's detail as read: a spinner while it is read, its command, its diff, or its input and output. */
function StepDetailContent({ step, effectiveStep, detail, fetches, follow }: { step: Step; effectiveStep: Step; detail: StepDetail | "failed" | undefined; fetches: boolean; follow: boolean }) {
  const { colors } = useTheme();
  const parsed = parseStepInput(effectiveStep);
  const coding = isCodingKind(parsed.kind);
  return (
    <>
      {fetches && !detail ? (
        <ActivityIndicator color={colors.muted} style={{ alignSelf: "flex-start" }} />
      ) : fetches && detail === "failed" ? (
        <T variant="footnote" color="muted">
          Couldn't read this step from your computer.
        </T>
      ) : follow && !effectiveStep.input && !effectiveStep.progress && !effectiveStep.output && !parsed.command && !parsed.filePath ? (
        <T variant="footnote" color="muted">{step.status === "Running" ? "Waiting for progress…" : "No additional details."}</T>
      ) : coding ? (
        parsed.kind === "command" ? (
          <CommandCard step={effectiveStep} parsed={parsed} live={step.status === "Running"} />
        ) : (
          <DiffCard step={effectiveStep} parsed={parsed} live={step.status === "Running"} />
        )
      ) : (
        <StepDetailView step={effectiveStep} />
      )}
      {!!effectiveStep.via && (
        <T variant="footnote" color="faint">
          via {effectiveStep.via}
        </T>
      )}
    </>
  );
}

/** A pinned step reads its detail from the computer only when opened. */
export function StepDetailBody({ step, chatId, runId }: { step: Step; chatId?: string; runId?: string }) {
  const fetches = !!step.more && !!chatId && !!runId;
  const { detail, effectiveStep } = useStepDetail(step, chatId, runId, fetches);
  return <StepDetailContent step={step} effectiveStep={effectiveStep} detail={detail} fetches={fetches} follow={step.status === "Running"} />;
}

/** Only the visible clocks tick, not the history or the expanded details. */
function LiveTime({ started }: { started: number }) {
  const now = useElapsedClock(true);
  return <T variant="footnote" color="success" style={{ fontVariant: ["tabular-nums"] }}>{formatWorkingDuration(now - started)}</T>;
}

function WorkingRow({ title, name, started, onPress, children }: { title: string; name: string; started: number; onPress?: () => void; children?: ReactNode }) {
  const { colors } = useTheme();
  const [open, setOpen] = useState(false);
  const head = (
    <View style={{ flexDirection: "row", alignItems: "center", minHeight: 52, gap: space.md, paddingVertical: space.sm, paddingHorizontal: space.xs }}>
      <View style={{ width: 9, height: 9, borderRadius: 5, backgroundColor: colors.success }} />
      <View style={{ flex: 1, minWidth: 0 }}>
        <T variant="callout" weight="500" numberOfLines={open ? undefined : 2}>{title}</T>
        <T variant="footnote" color="muted" numberOfLines={1}>{name}</T>
      </View>
      <LiveTime started={started} />
      {(onPress || children) && (open ? <ChevronDown size={16} color={colors.muted} /> : <ChevronRight size={16} color={colors.muted} />)}
    </View>
  );
  if (!children && !onPress) return head;
  return (
    <View>
      <Tap onPress={onPress ?? (() => setOpen(!open))} sink={1} feel="select" hitSlop={0} accessibilityState={children ? { expanded: open } : undefined}>
        {head}
      </Tap>
      {open && <View style={{ paddingBottom: space.md, gap: space.sm }}>{children}</View>}
    </View>
  );
}

/**
 * One step: its state, its label and how long it took. A tap shows its input and output. A step
 * that came without them (`more`, "step-details-v1") reads them from the computer when it opens,
 * and again when it finishes; `chatId` and `runId` say which step that is.
 */
export function StepRow({ step, chatId, runId, startOpen = false, helperName, follow = false }: { step: Step; chatId?: string; runId?: string; /** The step a person tapped in a chat's fold. */ startOpen?: boolean; helperName?: string; follow?: boolean }) {
  const { colors } = useTheme();
  const [open, setOpen] = useState(startOpen);
  const fetches = open && !!step.more && !!chatId && !!runId;
  const { detail, effectiveStep } = useStepDetail(step, chatId, runId, fetches);
  const parsed = parseStepInput(effectiveStep);
  const headline = (helperName ? helperName + ": " : "") + stepHeadline(effectiveStep, parsed);
  const more = follow || !!effectiveStep.input || !!effectiveStep.output || !!step.more || !!parsed.command || !!parsed.filePath;
  const took = step.finished ? duration(step.finished - step.started) : undefined;
  const head = (
    <View style={{ minHeight: 52, paddingHorizontal: space.lg, paddingVertical: 10, flexDirection: "row", alignItems: "center", gap: space.md }}>
      {step.status === "Running" || step.status === "Failed" ? (
        <StepMark status={step.status} />
      ) : (
        <View style={{ width: 24, height: 24, alignItems: "center", justifyContent: "center" }}>
          <KindIcon kind={isLookupStep(effectiveStep) ? "search-files" : parsed.kind} size={17} color={colors.muted} />
        </View>
      )}
      <View style={{ flex: 1, minWidth: 0 }}>
        <T variant="callout" weight="500" color={step.status === "Failed" ? "danger" : "ink"} numberOfLines={open ? undefined : 2}>
          {headline}
        </T>
        {!open && !!step.progress && step.status === "Running" && (
          <T variant="footnote" color="muted" numberOfLines={1}>
            {step.progress}
          </T>
        )}
      </View>
      {!!took && (
        <T variant="footnote" color="faint">
          {took}
        </T>
      )}
      {more && (open ? <ChevronDown size={16} color={colors.faint} strokeWidth={2.4} /> : <ChevronRight size={16} color={colors.faint} strokeWidth={2.4} />)}
    </View>
  );
  if (!more) return head;
  return (
    <View>
      <Tap onPress={() => setOpen(!open)} sink={1} feel="select" hitSlop={0} accessibilityLabel={headline + ", " + step.status} accessibilityState={{ expanded: open }}>
        {head}
      </Tap>
      {open && (
        <View style={{ paddingHorizontal: space.lg, paddingBottom: space.lg, gap: space.md }}>
          <StepDetailContent step={step} effectiveStep={effectiveStep} detail={detail} fetches={fetches} follow={follow} />
        </View>
      )}
    </View>
  );
}


/** What the bot wrote before it moved on, where it came: quiet text in a thin frame. */
function UpdateText({ chatId, text }: { chatId: string; text: string }) {
  const { colors } = useTheme();
  return (
    <View style={{ borderWidth: StyleSheet.hairlineWidth * 2, borderColor: colors.line, borderRadius: 12, paddingHorizontal: space.md, paddingVertical: space.sm }}>
      <UpdateBody chatId={chatId} text={text} size="small" />
    </View>
  );
}

/** A chapter's work in one line: an icon and a count for each kind ("3 files · 2 searches · 1 web"). */
function CountLine({ chapter }: { chapter: Chapter<Step> }) {
  const { colors } = useTheme();
  const lookups = lookupSteps(chapter.steps);
  return (
    <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", flexWrap: "wrap", columnGap: space.md, rowGap: 2 }}>
      {chapter.counts.map((count) => (
        <View key={count.kind} style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
          <KindIcon kind={count.kind} size={14} color={colors.muted} />
          <T variant="footnote" color="muted">
            {countWords(count)}
          </T>
        </View>
      ))}
      {chapter.counts.length === 0 && lookups.length > 0 && (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
          <KindIcon kind="search-files" size={14} color={colors.muted} />
          <T variant="footnote" color="muted">
            {formatLookupLine(lookups.length, { running: chapter.running })}
          </T>
        </View>
      )}
      {chapter.failed > 0 && (
        <T variant="footnote" weight="600" color="danger">
          {chapter.failed + " failed"}
        </T>
      )}
    </View>
  );
}

/**
 * One chapter on the rail: its heading and when it began, the thought's first words (a tap shows
 * the whole thought), and its work as one line that opens to its steps. Updates show either way.
 */
const ChapterView = memo(function ChapterView({ chapter, start, startOpen, stepId, chatId, runId, thinking, markdown, last }: {
  chapter: Chapter<Step>;
  start: number;
  startOpen: boolean;
  stepId?: string;
  chatId: string;
  runId: string;
  /** Settings › Chat › Thinking isn't Hide. */
  thinking: boolean;
  markdown: boolean;
  last: boolean;
}) {
  const { colors } = useTheme();
  const [open, setOpen] = useState(startOpen);
  const [whole, setWhole] = useState(false);
  // With thinking hidden, a chapter a thought opened is named by its steps instead.
  const heading = chapter.thought && !thinking ? summarizeSteps(chapter.steps, { running: chapter.running }) || "Working" : chapter.heading;
  const thought = thinking ? chapter.thought : undefined;
  const updates = chapter.items.flatMap((item) => (item.kind === "update" ? [item.update] : []));
  const dot = chapter.failed ? colors.danger : chapter.running ? colors.accent : colors.lineStrong;
  return (
    <View style={{ flexDirection: "row", gap: space.md }}>
      <View style={{ width: 12, alignItems: "center" }}>
        <View style={{ width: 9, height: 9, borderRadius: 5, marginTop: 7, backgroundColor: dot }} />
        {!last && <View style={{ flex: 1, width: 2, marginTop: 4, borderRadius: 1, backgroundColor: colors.line }} />}
      </View>
      <View style={{ flex: 1, minWidth: 0, paddingBottom: last ? 0 : space.lg, gap: space.xs }}>
        <View style={{ flexDirection: "row", alignItems: "flex-start", gap: space.sm }}>
          <T variant="callout" weight="600" numberOfLines={2} style={{ flex: 1 }}>
            {heading}
          </T>
          <T variant="footnote" color="faint" style={{ fontVariant: ["tabular-nums"], paddingTop: 2 }}>
            {clockOffset(chapter.at - start)}
          </T>
        </View>
        {!!thought?.snippet &&
          (whole ? (
            <Tap onPress={() => setWhole(false)} feel="select" hitSlop={0} accessibilityLabel="Show less of this thought" accessibilityState={{ expanded: true }}>
              {/* The heading above already says a thought's title: the whole thought starts after it. */}
              <Markdown text={thought.body} size="small" plain={!markdown} color={colors.ink2} />
            </Tap>
          ) : (
            <Tap onPress={() => setWhole(true)} feel="select" hitSlop={0} accessibilityLabel={"Thought: " + thought.snippet + ". Show the whole thought"} accessibilityState={{ expanded: false }}>
              <T variant="footnote" color="muted" numberOfLines={2}>
                {thought.snippet}
              </T>
            </Tap>
          ))}
        {chapter.steps.length > 0 && (
          <Tap onPress={() => setOpen(!open)} feel="select" hitSlop={0} accessibilityLabel={chapter.counts.map(countWords).join(", ") + (chapter.failed ? ", " + chapter.failed + " failed" : "") + (open ? ", hide steps" : ", show steps")} accessibilityState={{ expanded: open }}>
            <View style={{ minHeight: 44, flexDirection: "row", alignItems: "center", gap: space.sm }}>
              {chapter.running && <StepMark status="Running" size={14} />}
              <CountLine chapter={chapter} />
              {open ? <ChevronDown size={16} color={colors.faint} strokeWidth={2.4} /> : <ChevronRight size={16} color={colors.faint} strokeWidth={2.4} />}
            </View>
          </Tap>
        )}
        {open ? (
          <ChapterItems chapter={chapter} stepId={stepId} chatId={chatId} runId={runId} />
        ) : (
          updates.map((update) => <UpdateText key={update.key} chatId={chatId} text={update.text} />)
        )}
      </View>
    </View>
  );
});

/** An open chapter: its steps in groups, and its updates between them where they came. */
function ChapterItems({ chapter, stepId, chatId, runId }: { chapter: Chapter<Step>; stepId?: string; chatId: string; runId: string }) {
  // Steps in a row share one group; an update between them splits it.
  const runs: ({ kind: "steps"; key: string; steps: Step[] } | { kind: "update"; key: string; text: string })[] = [];
  for (const item of chapter.items) {
    if (item.kind === "update") runs.push({ kind: "update", key: item.key, text: item.update.text });
    else {
      const held = runs.at(-1);
      if (held?.kind === "steps") {
        // Keep the group's key on its oldest step so prepending work doesn't close open details.
        held.key = item.key;
        held.steps.push(item.step);
      } else runs.push({ kind: "steps", key: item.key, steps: [item.step] });
    }
  }
  return (
    <View style={{ gap: space.sm }}>
      {runs.map((part) =>
        part.kind === "update" ? (
          <UpdateText key={part.key} chatId={chatId} text={part.text} />
        ) : (
          <Group key={part.key}>
            {part.steps.map((step) => (
              <View key={step.id}>
                <StepRow step={step} chatId={chatId} runId={runId} startOpen={step.id === stepId} />
                {step.status === "Failed" && <FailedTail step={step} />}
              </View>
            ))}
          </Group>
        ),
      )}
    </View>
  );
}

/** A failed step's last useful lines of output, under its row. */
function FailedTail({ step }: { step: Step }) {
  const tail = failedTail(step.output);
  if (!tail) return null;
  return (
    <View style={{ paddingHorizontal: space.lg, paddingBottom: space.md, marginTop: -4 }}>
      <T variant="mono" color="danger" numberOfLines={3} selectable>
        {tail}
      </T>
    </View>
  );
}

type ActivityTarget = { chatId: string; runId?: string; stepId?: string };
export default function RunActivity({ target }: { target?: ActivityTarget } = {}) {
  const route = useLocalSearchParams<ActivityTarget>();
  const { chatId, runId: requested, stepId } = target ?? route;
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const chat = useWatchedChat(chatId);
  const chatBot = useChat(chatId)?.botId;
  const speaker = useApp((state) => state.parts.live?.speakers?.[chatId]);
  const work = useChatWork(chatId);
  const workers = useChatWorkers(chatId);
  const status = useChatActivity(chatId);
  const running = useApp((state) => state.running[chatId]);
  // The rail can open before the first run snapshot. Pin the first working turn, never the last finished one.
  const awaiting = useApp((state) => !requested && Object.hasOwn(state.parts.live?.streams ?? {}, chatId));
  const [bound, setBound] = useState<string>();
  const runId = requested ?? bound ?? (running?.status === "Working" ? running.id : "");
  useEffect(() => {
    if (!requested && !bound && runId) setBound(runId);
  }, [requested, bound, runId]);
  const saved = useApp((state) => state.chats[chatId]?.runs[runId]);
  const held = running?.id === runId ? running : saved;
  const run = useMemo(() => held && withCommands(held, work), [held, work]);
  const markdown = useChatPrefs((prefs) => prefs.markdown);
  const live = running?.id === runId && running.status === "Working" && running.finished === undefined;
  // The activity is the whole log: thoughts, tool calls, and updates always show regardless of chat switches.
  const thinking = true;
  // A turn under way sends its thoughts' text only to a screen that watches them.
  useWatchedReasoning(chatId, live && thinking);
  const allBots = useBots();
  const models = useModels();
  const messages = chat?.messages;
  // What the bot wrote before it moved on (interim messages, "turn-timeline-v1").
  const updates = useMemo(
    (): StoryUpdate[] =>
      !run
        ? []
        : (messages ?? []).flatMap((message, i) => (message.interim && !isVoiceTranscriptInterim(message) && message.runId === runId && message.text.trim() ? [{ key: (message.time ?? 0) + ":" + i, at: message.time ?? run.time, text: message.text.trim() }] : [])),
    [messages, runId, run],
  );
  const chapters = useMemo(() => (run ? storyChapters(run, updates) : []), [run, updates]);
  const crew = useMemo(() => (run ? crewOf(run) : null), [run]);
  const view = useMemo(() => run && activityView(run, chapters, crew), [run, chapters, crew]);
  const botMap = useMemo(() => new Map(allBots.map((bot) => [bot.id, bot])), [allBots]);
  const askActivity = useCallback((ask: TeamAsk) => (
    <>
      {!!ask.intent && <T variant="footnote" color="muted">{ask.intent}</T>}
      {ask.reasoning?.map(thought => (
        <ThinkingBlock key={thought.id} title="Thinking" text={thought.text} running={ask.status === "working" && !thought.finished} fold={false} />
      ))}
      {ask.steps?.map(step => <StepRow key={step.id} step={step} chatId={chatId} runId={runId} />)}
    </>
  ), [chatId, runId]);

  if (!run || !view)
    return (
      <Sheet title="Activity">
        {awaiting && !runId ? <ActivityIndicator accessibilityLabel="Loading activity" /> : <EmptyState icon={CircleDashed} title="Nothing to show" />}
        <ActivityUpdates chatId={chatId} />
      </Sheet>
    );

  const { recent, active, members, thought } = view;
  const currentWorkers = activeWorkersOf(workers).filter((worker) => worker.runId === runId);
  const workerIds = new Set(currentWorkers.map((worker) => worker.id));
  const botName = (id?: string) => botMap.get(id ?? speaker ?? run.speakers?.at(-1) ?? chatBot ?? "")?.name ?? "The bot";
  const openMember = (member: CrewMember<Step>) => {
    if (member.kind === "command") return router.push(commandSheet(chatId, runId, member.id));
    const worker = workers.find(row => row.runId === runId && row.id === member.id);
    if (worker) return openWorker(worker);
    router.push(helperSheet(chatId, runId, member.id));
  };
  const took = run.finished ? duration(run.finished - run.time) : run.usage?.durationMs ? duration(run.usage.durationMs) : undefined;
  const model = run.usage?.model ? modelName({ model: run.usage.model, provider: run.model?.provider }, models) : run.model ? modelName(run.model, models) : undefined;
  const counted = visibleSteps(run.steps);
  const failed = counted.filter((step) => step.status === "Failed").length;
  const stepCount = counted.length ? (counted.length === 1 ? "1 step" : counted.length + " steps") : undefined;
  const facts = [took, !live && stepCount, model, run.usage ? compactNumber(run.usage.input) + " in · " + compactNumber(run.usage.output) + " out" : undefined].filter(Boolean).join(" · ");
  // Which chapters start open: each reads it once, when it first shows.
  const opened = openChapters(chapters, stepId);
  // A step tapped elsewhere that belongs to a helper or the background: it opens at the top of Agents.
  const outside = stepId && !chapters.some((chapter) => chapter.steps.some((step) => step.id === stepId)) ? run.steps?.find((step) => step.id === stepId) : undefined;

  const summary = (
    <View style={{ gap: space.sm }}>
      <T variant="title3" numberOfLines={3}>{run.title}</T>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flexWrap: "wrap" }}>
        <Badge label={run.status} tone={STATUS_TONE[run.status] ?? "neutral"} />
        {failed > 0 && <Badge label={failed + " failed"} tone="danger" />}
        {!!facts && <T variant="footnote" color="muted" numberOfLines={2} style={{ flexShrink: 1 }}>{facts}</T>}
      </View>
      {run.status === "Needs you" && !!run.detail && <T variant="footnote" color="danger">{run.detail}</T>}
    </View>
  );

  return (
    <Sheet title="Activity" scroll={false} contentStyle={{ paddingHorizontal: 0, paddingTop: 0, paddingBottom: 0, gap: 0 }}>
      {live && (
        <ScrollView
          style={{ flexGrow: 0, flexShrink: 0, maxHeight: "61%", borderBottomWidth: StyleSheet.hairlineWidth, borderColor: colors.line }}
          contentContainerStyle={{ paddingHorizontal: space.xl, paddingTop: space.sm }}
          alwaysBounceVertical={false}
          scrollsToTop={false}
        >
          <View style={{ flexDirection: "row", alignItems: "baseline", flexWrap: "wrap", gap: space.sm }}>
            <Label style={{ marginRight: "auto", marginBottom: 0 }}>Working now</Label>
            <LiveTime started={run.time} />
            {!!stepCount && <T variant="footnote" color="muted">{stepCount}</T>}
          </View>
          <Group flat style={{ marginHorizontal: 0 }} inset={space.xxl}>
            {active.filter((step) => !workerIds.has(step.id)).map((step) => (
              <WorkingRow key={step.id} title={stepHeadline(step)} name={botName(step.botId)} started={step.started}>
                <StepDetailBody step={step} chatId={chatId} runId={runId} />
              </WorkingRow>
            ))}
            {thought && (
              <WorkingRow key={thought.id} title={thoughtHeading(thought.text).heading} name={botName(run.reasoning?.find((item) => item.id === thought.id)?.botId)} started={thought.started}>
                {!!thoughtBody(thought.text) && <Markdown text={thoughtBody(thought.text)} size="small" plain={!markdown} color={colors.ink2} />}
              </WorkingRow>
            )}
            {!active.length && !thought && <WorkingRow title={activityLabel(status) || run.status} name={botName()} started={run.time} />}
            {currentWorkers.map((worker) => (
              <WorkingRow key={"worker-" + worker.id} title={latestWords(worker)} name={worker.label} started={worker.started} onPress={() => openWorker(worker)} />
            ))}
            {members.filter((member) => !workerIds.has(member.id)).map((member) => (
              <WorkingRow
                key={member.kind + member.id}
                title={member.kind === "helper" ? member.doing || member.helper.description || "Working" : stepHeadline(member.step)}
                name={member.kind === "helper" ? member.name : run.agents?.find((agent) => agent.id === member.step.agentId)?.name ?? botName(member.step.botId)}
                started={member.started}
                onPress={() => openMember(member)}
              />
            ))}
          </Group>
        </ScrollView>
      )}

      <ScrollView
        style={{ flex: 1 }}
        contentContainerStyle={{ paddingHorizontal: space.xl, paddingTop: live ? space.md : space.sm, paddingBottom: insets.bottom + space.xxl, gap: space.xl }}
        scrollIndicatorInsets={{ bottom: insets.bottom }}
      >
        {!live && summary}
        <ActivityUpdates chatId={chatId} />
        {recent.length > 0 && (
          <View>
            {/* While the turn runs this parts it from Working now. A finished one has only this list. */}
            {live && <Label>Recent activity</Label>}
            <View style={live && { paddingTop: space.xs }}>
              {recent.map((chapter, i) => (
                <ChapterView key={chapter.key} chapter={chapter} start={run.time} startOpen={opened.has(chapter.key)} stepId={stepId} chatId={chatId} runId={runId} thinking={thinking} markdown={markdown} last={i === recent.length - 1} />
              ))}
            </View>
          </View>
        )}

        {(!!crew || !!outside) && (
          <View>
            <Label>Agents</Label>
            <Group>
              {outside && <StepRow step={outside} chatId={chatId} runId={runId} startOpen helperName={run.agents?.find((agent) => agent.id === outside.agentId)?.name} />}
              {crew?.members.map((member) => {
                const line = isLive(member.status) ? member.doing : member.kind === "helper" ? member.done : member.doing;
                return (
                  <Row
                    key={member.id}
                    leading={<StepMark status={member.status} />}
                    title={member.name}
                    subtitle={[line, member.kind === "helper" && member.steps ? (member.steps === 1 ? "1 step" : member.steps + " steps") : ""].filter(Boolean).join(" · ") || member.status}
                    chevron
                    onPress={() => openMember(member)}
                  />
                );
              })}
            </Group>
          </View>
        )}

        {hasDispatches(run) && (
          <View>
            <Label>Dispatches</Label>
            <AgentMessageRail run={run} bots={botMap} activity={askActivity} embedded defaultOpen={!chapters.length} />
          </View>
        )}

        {!!run.todos?.length && (
          <View>
            <View style={{ flexDirection: "row", alignItems: "baseline", gap: space.sm, flexWrap: "wrap", marginBottom: space.sm }}>
              <Label style={{ marginBottom: 0 }}>Tasks</Label>
              <TodoSummaryLine todos={run.todos} />
            </View>
            <TodoList todos={run.todos} />
          </View>
        )}
        {live && summary}
      </ScrollView>
    </Sheet>
  );
}
