// The tasks of one bot (its page's Work) or of one channel (`/work/tasks?project=`): Board, List and Epics, and a channel's Inbox,
// unified project switcher + saved filters and swimlanes ("task-factory-v1"), Actor role badges (bots + people), reviewer actions, and Epic child tree.
import { router, useLocalSearchParams } from "expo-router";
import {
  AlertTriangle,
  Calendar,
  Check,
  ChevronDown,
  ChevronRight,
  CircleDashed,
  Layers,
  MessageCircle,
  Plus,
  SlidersHorizontal,
  User,
} from "lucide-react-native";
import { Fragment, type ReactNode, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { Alert, ScrollView, StyleSheet, View } from "react-native";
import { openChat } from "@/features/chat/navigate";
import { A2uiSurface } from "@/features/chat/A2uiSurface";
import { NeedsYou } from "@/features/home/NeedsYou";
import { panelText } from "../../../../desktop/src/shared/legacyCard";
import type { Bot, BotTask, Project, TaskActor } from "@/link/types";
import { useBots, useCan, useCapability, useMember, usePart, useReady, useWorkflows } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { useApp } from "@/state/store";
import { setPrefs, usePrefs } from "@/state/prefs";
import {
  Badge,
  BotAvatar,
  Button,
  Chip,
  EmptyState,
  Field,
  Glass,
  Group,
  IconButton,
  IconTile,
  Label,
  Loading,
  Mascot,
  radius,
  ReviewSheet,
  Row,
  Segmented,
  space,
  T,
  Tap,
  tint,
  useShape,
  useTextPrompt,
  useTheme,
} from "@/ui";
import { STAGE_TONE, STATUS_LABEL, STATUS_TONE } from "./bits";
import { boardPipelineId, canOfferEnableBypassAndRetry, findPipeline, gateActions, pipelineLanes, stageChip, type TaskPipeline } from "./pipelines";
import { firstStage, partitionEpics, pipeline, STAGES, type TaskStage } from "./overview";
import {
  actorDisplayName,
  buildEpicRollups,
  effectiveAssignee,
  effectiveOrchestrator,
  effectiveReviewers,
  reviewProgress,
  taskShortKey,
  type PersonOption,
  type TasksViewMode,
} from "./taskViews";
import { TaskList } from "./TaskList";
import { openAnyTask, openTask, TaskRow, TaskScroll, useOwnTasks, WorkingFace } from "./Work";
import { botTasks } from "@/features/bots/botSpace";
import { OldLink } from "@/features/bots/OldLink";
import { FacePage } from "@/features/face/FacePage";
import { currentTaskInbox, taskInboxRef } from "../../../../desktop/src/shared/inboxDecisions";
import { useDismissals } from "@/state/dismissals";
import { useInboxDay } from "@/state/useInboxDay";
import { Dismissed, DismissButton } from "@/features/face/Dismissed";
import { waitingItems } from "@/features/home/briefActivity";
import { useWorkAccess } from "@/features/home/useWorkAccess";
import { allFilters, isEmptyFilter, matchesTaskFilter, NO_LANE, presetActive, removeFilter, renameFilter, saveFilter, SWIMLANE_MODES, swimlanesOf, withPreset, type SavedTaskFilter, type SwimlaneMode, type TaskFilter } from "./factory";
import { filterPicker, GlassPicker, projectPicker, swimlanePicker, TaskPickerRows } from "./TaskPickers";

let lastStage: TaskStage | null = null;
let lastMode: TasksViewMode = "list";
const STAGE_PAGE_SIZE = 40;

const VIEW_MODES: readonly { value: TasksViewMode; label: string }[] = [
  { value: "list", label: "List" },
  { value: "board", label: "Board" },
  { value: "epics", label: "Epics" },
  { value: "inbox", label: "Inbox" },
];


const openNew = (params?: { kind?: "task" | "epic"; botId?: string; projectId?: string; parentId?: string }) =>
  router.push({ pathname: "/task/[id]", params: { id: "new", ...(params ?? {}) } });

function ActorLeading({ actor, bots, state }: { actor: TaskActor | null; bots: Map<string, Bot>; state?: "idle" | "working" | "waiting" }) {
  const { colors } = useTheme();
  if (actor?.kind === "bot") {
    const bot = bots.get(actor.id);
    if (bot) return state === "working" ? <WorkingFace bot={bot} /> : <BotAvatar bot={bot} size={40} state={state ?? "idle"} />;
  }
  if (actor?.kind === "person") {
    return <IconTile icon={User} color={colors.accent} size={40} />;
  }
  return <IconTile icon={CircleDashed} color={colors.faint} size={40} />;
}

/** A task waiting on the person (review, blocked, or human-assigned) with direct review/retry actions. */
function NeedCard({
  task,
  project,
  member,
  bots,
  people,
  canReviewApi,
  dismiss,
}: {
  task: BotTask;
  dismiss?: ReactNode;
  project?: Project;
  member: boolean;
  bots: Map<string, Bot>;
  people: readonly PersonOption[];
  canReviewApi: boolean;
}) {
  const { colors } = useTheme();
  const [busy, setBusy] = useState<string | null>(null);
  const assignee = effectiveAssignee(task);
  const review = task.status === "review";
  const rev = reviewProgress(task);
  const said = review ? task.result : task.problem;
  const offerBypass = !member && canOfferEnableBypassAndRetry(task, project);

  const gate = task.gate ? gateActions(task) : null;
  const reviewText = said || task.body;
  const result = reviewText && <A2uiSurface rich panel="markdown" chatId="" surface={panelText(reviewText, "body")} />;
  const [feedback, setFeedback] = useState<string>();
  const sendBack = async () => {
    const note = feedback?.trim();
    if (!note || busy) return;
    setBusy("send_back");
    const result = task.gate ? api.taskStageGate(task.id, "send_back", note)
      : canReviewApi ? api.reviewTask(task.id, "changes_requested", note) : api.moveTask(task.id, "ready", { note });
    if (await attempt(result.then(() => true), "Sent back")) setFeedback(undefined);
    setBusy(null);
  };
  const approve = async () => {
    if (busy) return;
    setBusy("approve");
    // A pipeline gate ("task-pipelines-v1") is passed with taskStageGate; a plain review as before.
    await attempt<unknown>(task.gate ? api.taskStageGate(task.id, "approve") : canReviewApi ? api.reviewTask(task.id, "approved") : api.moveTask(task.id, "done"), "Approved");
    setBusy(null);
  };
  const move = async (to: "done" | "ready", label: string) => {
    if (busy) return;
    setBusy(to);
    await attempt(api.moveTask(task.id, to), label);
    setBusy(null);
  };
  const enableBypassAndRetry = async () => {
    if (busy) return;
    setBusy("bypass");
    const saved = await attempt(
      api.saveTask({
        id: task.id,
        title: task.title,
        body: task.body ?? "",
        priority: task.priority,
        botId: task.botId,
        ...(task.assignee !== undefined && { assignee: task.assignee }),
        shipBypassRules: true,
      }),
    );
    if (saved) await attempt(api.moveTask(task.id, "ready"), "Bypass enabled & sent back");
    setBusy(null);
  };

  return (
    <View style={{ padding: space.lg, gap: space.md }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
        <Tap
          onPress={() => openTask(task.id)}
          feel="select"
          sink={0.99}
          hitSlop={0}
          accessibilityLabel={`${task.title}, ${STATUS_LABEL[task.status]}`}
          style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: space.md }}
        >
          <ActorLeading actor={assignee} bots={bots} state={review ? "waiting" : "idle"} />
          <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
            <T variant="callout" weight="600" numberOfLines={1}>
              {task.title}
            </T>
            <T variant="footnote" weight={review ? "400" : "600"} color={task.status === "blocked" ? "warning" : "muted"} numberOfLines={1}>
              {[
                taskShortKey(task),
                actorDisplayName(assignee, [...bots.values()], people),
                review && gate
                  ? gate.approve === "Approve" ? "Waiting at its gate" : gate.prompt.split(".")[0]
                  : review && rev.reviewers.length > 1
                  ? `Review ${rev.approved.length}/${rev.reviewers.length}`
                  : review
                    ? "Ready for review"
                    : task.status === "blocked"
                      ? "Blocked"
                      : "Assigned to you",
              ].join(" · ")}
            </T>
          </View>
        </Tap>
        {dismiss}
      </View>
      {!review && !!said && (
        <View style={{ borderRadius: radius.md, paddingHorizontal: space.md, paddingVertical: space.sm + 2, backgroundColor: review ? colors.sunken : colors.warningSoft }}>
          <T variant="subhead" color="ink2" numberOfLines={4}>
            {said}
          </T>
        </View>
      )}
      <View style={{ flexDirection: review ? "column" : "row", flexWrap: "wrap", justifyContent: "flex-end", gap: space.sm }}>
        {review ? (
          <ReviewSheet title={task.title} preview={result}
            choices={[gate?.approve ?? "Approve", ...(!gate || gate.sendBack ? [gate?.sendBack ?? "Request changes"] : [])]} actions={feedback !== undefined ? <>
            <Button title="Send back" disabled={!!busy || !feedback.trim()} onPress={() => void sendBack()} />
            <Button title="Cancel" variant="secondary" disabled={!!busy} onPress={() => setFeedback(undefined)} />
          </> : <>
            {(!gate || gate.sendBack) && <Button title={gate?.sendBack ?? "Request changes"} variant="secondary" disabled={!!busy} onPress={() => setFeedback("")} />}
            <Button title={gate?.approve ?? "Approve"} loading={busy === "approve"} disabled={!!busy} onPress={() => void approve()} />
          </>}>
            {!!gate && <A2uiSurface rich panel="markdown" chatId="" surface={panelText(gate.prompt, "body")} />}
            {result}
            {feedback !== undefined && <Field label="What needs to change?" value={feedback} onChangeText={setFeedback} area />}
          </ReviewSheet>
        ) : task.status === "blocked" ? (
          <>
            {!!task.chatId && <Button title="Open chat" variant="secondary" size="sm" disabled={!!busy} onPress={() => openChat(task.chatId!)} />}
            {offerBypass && (
              <Button title="Enable bypass & Retry" size="sm" loading={busy === "bypass"} disabled={!!busy} onPress={() => void enableBypassAndRetry()} />
            )}
            <Button title="Retry" variant={offerBypass ? "secondary" : "primary"} size="sm" loading={busy === "ready"} disabled={!!busy} onPress={() => void move("ready", "Sent back")} />
          </>
        ) : (
          <Button title="Mark done" size="sm" loading={busy === "done"} disabled={!!busy} onPress={() => void move("done", "Marked done")} />
        )}
      </View>
    </View>
  );
}

/** `/work/tasks`: a channel's tasks when it is named. The old list of every task went to the bots that own them. */
export default function TasksPage() {
  const route = useLocalSearchParams<{ project?: string; projectId?: string; taskId?: string; item?: string; stuck?: string; view?: string }>();
  const synced = useApp((state) => state.synced);
  const project = usePart("projects")?.find((one) => one.id === route.project);
  if (!route.project) return <OldLink title="Work" link={{ kind: "tasks", ...(route.taskId && { taskId: route.taskId }), ...(route.projectId && { projectId: route.projectId }) }} />;
  if (!project) return <FacePage title="Tasks">{synced ? <EmptyState title="This channel isn’t here" text="It was deleted, or it isn’t shared with you." action="Open Channels" onAction={() => router.replace("/projects")} /> : <Loading />}</FacePage>;
  return <TaskBoard key={project.id + (route.item ?? "")} title={project.name} projectId={project.id} item={route.item} stuck={route.stuck === "1"} view={route.view} />;
}

type BoardProps = {
  title: string;
  accent?: string;
  /** Whose tasks: one bot's, by the same rule as the count on its page, or one channel's. */
  botId?: string;
  projectId?: string;
  /** A task a link names: it opens over the list, once it is here. */
  item?: string;
  stuck?: boolean;
  view?: string;
};

export function TaskBoard({ title, accent, botId, projectId, item, stuck, view }: BoardProps) {
  const { colors, control } = useTheme();
  const shape = useShape();
  const ready = useReady();
  const synced = useApp(state => state.synced);
  const allBots = useBots();
  const allTasks = useOwnTasks();
  const allProjects = usePart("projects");
  const team = usePart("team");
  const live = usePart("live");
  const member = useMember();
  const canReviewApi = useCapability("task-roles-v1");
  const sharesTasks = useCan("tasks", "view");

  const currentPersonId = team && "me" in team ? team.me.memberId : "owner";
  const people = useMemo<PersonOption[]>(() => {
    const raw = team?.people;
    if (Array.isArray(raw) && raw.length > 0) return raw;
    return [{ id: "owner", name: "You" }];
  }, [team]);

  const bots = useMemo(() => new Map(allBots.map((bot) => [bot.id, bot])), [allBots]);
  const projects = useMemo(
    () => [...(allProjects ?? [])].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" })),
    [allProjects],
  );
  const projectMap = useMemo(() => new Map(projects.map((p) => [p.id, p])), [projects]);

  const everyTask = useMemo(() => (allTasks ?? []).filter((task) => task.status !== "archived"), [allTasks]);
  const activeAll = useMemo(() => (botId ? botTasks(everyTask, botId, allBots) : everyTask.filter((task) => task.projectId === projectId)), [everyTask, botId, projectId, allBots]);
  const epics = useMemo(() => activeAll.filter((task) => task.kind === "epic"), [activeAll]);
  // A bot's task can belong to another's epic, and an epic counts every task in it.
  const epicMap = useMemo(() => new Map(everyTask.filter((task) => task.kind === "epic").map((e) => [e.id, e])), [everyTask]);
  const taskMap = useMemo(() => new Map(everyTask.map((t) => [t.id, t])), [everyTask]);

  const [mode, setMode] = useState<TasksViewMode>(view === "board" || view === "list" ? view : botId && lastMode === "inbox" ? "list" : lastMode);
  const [projectFilter, setProjectFilter] = useState<string>(projectId ?? "");
  const [epicFilter, setEpicFilter] = useState<string>("");
  // The conditions in force beyond project and epic ("task-factory-v1"), and the saved filters (synced with the computer).
  const [conditions, setConditions] = useState<TaskFilter>(stuck ? { stuck: true } : {});
  const savedFilters = usePrefs((prefs) => prefs.taskFilters);
  const swimlanes = usePrefs((prefs) => prefs.taskSwimlanes);
  const canSaveFilters = useCapability("task-factory-v1");
  const prompt = useTextPrompt();
  const [showDoneEpics, setShowDoneEpics] = useState(false);
  const [epicsExpanded, setEpicsExpanded] = useState(true);
  const [expandedEpicIds, setExpandedEpicIds] = useState<Record<string, boolean>>({});

  const switchMode = (next: TasksViewMode) => {
    lastMode = next;
    setMode(next);
  };
  // Every task that is here opens, also one that has since moved to another bot.
  const named = item ? allTasks?.find((task) => task.id === item) : undefined;
  const opened = useRef(false);
  useEffect(() => {
    if (!named || opened.current) return;
    opened.current = true;
    openAnyTask(named);
  }, [named]);

  const matchesProject = (task: BotTask) => {
    if (!projectFilter) return true;
    if (projectFilter === "__none") return !task.projectId;
    return task.projectId === projectFilter;
  };

  const visibleEpics = useMemo(() => epics.filter(matchesProject), [epics, projectFilter]);
  const { open: openEpics, done: doneEpics, shown: shownEpics } = useMemo(
    () => partitionEpics(visibleEpics, showDoneEpics),
    [visibleEpics, showDoneEpics],
  );
  useEffect(() => {
    if (epicFilter && !shownEpics.some((e) => e.id === epicFilter)) setEpicFilter("");
  }, [epicFilter, shownEpics]);

  const filteredTasks = useMemo(
    () =>
      activeAll.filter(
        (task) =>
          task.kind !== "epic" &&
          matchesProject(task) &&
          (!epicFilter || task.parentId === epicFilter) &&
          matchesTaskFilter(task, conditions, { me: currentPersonId, reviewersOf: (t) => effectiveReviewers(t as BotTask, t.parentId ? epicMap.get(t.parentId) : undefined) }),
      ),
    [activeAll, projectFilter, epicFilter, conditions, currentPersonId, epicMap],
  );

  const day = useInboxDay();
  const access = useWorkAccess();
  const dismissals = useDismissals();
  const requests = live?.requests;
  const decisions = useMemo(() => waitingItems({ live: requests && { requests }, tasks: everyTask }, access, day), [requests, everyTask, access, day]);
  const allInbox = useMemo(
    () => currentTaskInbox(activeAll.filter((t) => t.kind !== "epic" && matchesProject(t)), currentPersonId, requests ?? [], epicMap, day)
      .map((item) => ({ ...item, ref: taskInboxRef(item, decisions) })),
    [activeAll, projectFilter, currentPersonId, requests, decisions, epicMap, day],
  );
  const aside = (item: { ref?: string }) => !!item.ref && dismissals.hides(item.ref);
  const inboxItems = allInbox.filter((item) => !aside(item));

  const epicRollups = useMemo(() => buildEpicRollups(everyTask, shownEpics), [everyTask, shownEpics]);

  const { needs: allNeeds, stages } = useMemo(() => {
    const { needs, stages } = pipeline(filteredTasks, currentPersonId);
    return { needs: needs.map((task) => ({ task, ref: taskInboxRef({ task }, decisions) })), stages };
  }, [filteredTasks, currentPersonId, decisions]);
  const needs = allNeeds.filter((item) => !aside(item));
  // The Board follows the picked Epic's or project's pipeline ("task-pipelines-v1"): its stages, in order, then Done.
  const workflows = useWorkflows();
  const boardPipeline = findPipeline(
    workflows,
    boardPipelineId({ epic: epicFilter ? epicMap.get(epicFilter) : null, project: projectFilter && projectFilter !== "__none" ? projectMap.get(projectFilter) : null }),
  );
  const lanes = useMemo(
    () => (boardPipeline ? pipelineLanes(boardPipeline, filteredTasks.filter((t) => t.pipelineId === boardPipeline.id)) ?? [] : []),
    [boardPipeline, filteredTasks],
  );
  const [laneChosen, chooseLane] = useState<string | null>(null);
  const lane = lanes.find((l) => l.id === laneChosen) ?? lanes.find((l) => l.tasks.length && l.id !== "done") ?? lanes[0];
  const [chosen, choose] = useState<TaskStage | null>(lastStage);
  const stage = chosen ?? firstStage(stages);
  const deferredStage = useDeferredValue(stage);
  const [stageLimit, setStageLimit] = useState(STAGE_PAGE_SIZE);
  const prevStage = useRef(deferredStage);
  if (prevStage.current !== deferredStage) {
    prevStage.current = deferredStage;
    if (stageLimit !== STAGE_PAGE_SIZE) setStageLimit(STAGE_PAGE_SIZE);
  }
  const pick = (next: TaskStage) => {
    lastStage = next;
    choose(next);
  };

  // The filter in force as one saved-filter value (project, epic and conditions), and the person's presets.
  const currentFilter: TaskFilter = {
    ...(projectFilter && { project: projectFilter === "__none" ? NO_LANE : projectFilter }),
    ...(epicFilter && { epic: epicFilter }),
    ...conditions,
  };
  const presets = allFilters(savedFilters);
  const activePreset = presets.find((f) => presetActive(currentFilter, f.filter));
  const applyPreset = (next: TaskFilter) => {
    const { project, epic, ...rest } = next;
    if (!projectId) setProjectFilter(project ? (project === NO_LANE ? "__none" : project) : "");
    setEpicFilter(epic && epic !== NO_LANE ? epic : "");
    setConditions(rest);
  };
  const ownFilters = presets.filter((f) => !f.builtin);
  const savePreset = () =>
    prompt.ask({ title: "Save filter", message: "Name this filter. It syncs to your computer and other phones.", confirm: "Save", max: 40, onSubmit: (name) => setPrefs({ taskFilters: saveFilter(ownFilters, name, currentFilter) }) });
  const renamePreset = (f: SavedTaskFilter) =>
    prompt.ask({ title: "Rename filter", value: f.name, confirm: "Rename", max: 40, onSubmit: (name) => setPrefs({ taskFilters: renameFilter(ownFilters, f.id, name) }) });
  const deletePreset = (f: SavedTaskFilter) =>
    Alert.alert("Delete " + f.name + "?", "The tasks stay. Only the saved filter goes, on every device.", [
      { text: "Cancel", style: "cancel" },
      { text: "Delete", style: "destructive", onPress: () => setPrefs({ taskFilters: removeFilter(ownFilters, f.id) }) },
    ]);
  const projectMenu = projectPicker(projects, projectFilter, activeAll.some((t) => !t.projectId));
  const filterMenu = filterPicker({ presets, active: activePreset, empty: isEmptyFilter(conditions), canSave: canSaveFilters });
  const laneMenu = swimlanePicker(SWIMLANE_MODES, swimlanes);
  const pickFilter = (id: string) => {
    if (id.startsWith("project:")) return setProjectFilter(id.slice("project:".length));
    if (id.startsWith("lanes:")) return setPrefs({ taskSwimlanes: id.slice("lanes:".length) as SwimlaneMode });
    if (id === "filter:all") return setConditions({});
    if (id === "filter-save") return savePreset();
    if (id === "filter-rename") return activePreset && renamePreset(activePreset);
    if (id === "filter-delete") return activePreset && deletePreset(activePreset);
    const preset = presets.find((f) => "filter:" + f.id === id);
    if (preset && activePreset?.id !== preset.id) applyPreset(withPreset(currentFilter, preset.filter));
  };
  // Swimlanes ("task-factory-v1"): the Board's list in rows by epic, assignee or priority.
  const swimRows = (list: BotTask[]) =>
    swimlanesOf(list, swimlanes, { epicTitle: (id) => epicMap.get(id)?.title, actorName: (a) => actorDisplayName(a, allBots, people) });
  const [foldedRows, setFoldedRows] = useState<Record<string, boolean>>({});
  const laneRows = (list: BotTask[], row: (task: BotTask) => ReactNode, inset: number) =>
    swimlanes === "none" ? (
      <Group inset={inset}>{list.map(row)}</Group>
    ) : (
      <View style={{ gap: space.md }}>
        {swimRows(list).map((r) => {
          const folded = !!foldedRows[swimlanes + ":" + r.key];
          return (
            <View key={r.key} style={{ gap: space.xs }}>
              <Tap
                onPress={() => setFoldedRows((prev) => ({ ...prev, [swimlanes + ":" + r.key]: !folded }))}
                feel="select"
                accessibilityRole="button"
                accessibilityState={{ expanded: !folded }}
                style={{ flexDirection: "row", alignItems: "center", gap: 6 }}
              >
                {folded ? <ChevronRight size={15} color={colors.muted} /> : <ChevronDown size={15} color={colors.muted} />}
                <Label style={{ marginBottom: 0 }}>{r.label + " · " + r.tasks.length}</Label>
              </Tap>
              {!folded && <Group inset={inset}>{(r.tasks as BotTask[]).map(row)}</Group>}
            </View>
          );
        })}
      </View>
    );

  const botOf = (task: BotTask) => {
    const assignee = effectiveAssignee(task);
    return assignee?.kind === "bot" ? bots.get(assignee.id) : undefined;
  };

  const newTask = () => openNew({
    kind: "task",
    ...(botId && { botId }),
    ...(projectFilter && projectFilter !== "__none" ? { projectId: projectFilter } : {}),
    ...(epicFilter ? { parentId: epicFilter } : {}),
  });
  const addBar = !member && ready && mode === "list" && activeAll.length > 0;
  const add = member ? undefined : (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
      <IconButton
        icon={Layers}
        label="New epic"
        variant="soft"
        size={44}
        onPress={() => openNew({ kind: "epic", ...(projectFilter && projectFilter !== "__none" ? { projectId: projectFilter } : {}) })}
      />
      {!addBar && <IconButton icon={Plus} label="New task" variant="accent" size={44} onPress={newTask} />}
    </View>
  );

  const projectPickerButton = !projectId && projects.length > 0 && (
    <GlassPicker testID="tasks-project" name="Project" value={projectMenu.label} actions={projectMenu.actions} onPick={pickFilter} />
  );
  const filterPickerButton = (
    <GlassPicker key="filter" testID="tasks-filter" name="Filter" value={filterMenu.label}
      label={filterMenu.label === "All" ? "Filter" : filterMenu.label} actions={filterMenu.actions} onPick={pickFilter} />
  );
  const bottom = shape.viewport.insets.bottom;
  const footer = addBar && (
    <Tap
      onPress={newTask}
      accessibilityLabel="Add a task"
      style={{ position: "absolute", left: shape.left + space.xl, right: shape.right + space.xl, bottom: bottom + space.sm }}
    >
      <Glass interactive style={{
        minHeight: control.button.lg, paddingHorizontal: space.lg, borderRadius: radius.pill,
        flexDirection: "row", gap: space.md, alignItems: "center",
      }}>
        <Plus size={20} color={colors.ink} strokeWidth={2.2} />
        <T variant="callout">Add a task</T>
      </Glass>
    </Tap>
  );

  const allShown = stages[deferredStage];
  const shown = allShown.length > stageLimit ? allShown.slice(0, stageLimit) : allShown;
  const remaining = allShown.length - shown.length;

  return (
    <FacePage title={title} accent={accent} actions={add} scroll={false}>
    <TaskScroll viewKey={mode} room={addBar ? control.button.lg : 0}
      pinned={ready && activeAll.length > 0 && (
        <Segmented
          options={VIEW_MODES.filter((m) => !botId || m.value !== "inbox").map((m) => ({
            value: m.value,
            label: m.value === "inbox" && inboxItems.length > 0 ? `${m.label} (${inboxItems.length})` : m.label,
          }))}
          value={mode}
          onChange={switchMode}
        />
      )}
    >
      {synced && !!item && !!allTasks && !named && <T variant="callout" color="muted">This isn’t here any more. It was deleted, or it isn’t shared with you.</T>}
      {member && sharesTasks && <Row title="Tasks shared with your role" subtitle="Propose and review them" chevron onPress={() => router.push("/work/tasks")} />}
      {!ready || (!synced && !activeAll.length) ? (
        <Loading />
      ) : activeAll.length === 0 ? (
        <EmptyState
          art={<Mascot size={104} state="working" />}
          title={member ? "No tasks assigned to you" : "No tasks yet"}
          action={member ? undefined : "New task"}
          onAction={member ? undefined : newTask}
        />
      ) : (
        <>
          {/* Project, Filter and Swimlanes pickers ("task-factory-v1"): glass pills that open a menu, never a sideways scroll */}
          {mode !== "list" && (
            <TaskPickerRows
              project={projectPickerButton}
              rest={[
                mode === "board" && filterPickerButton,
                mode === "board" && <GlassPicker key="lanes" testID="tasks-lanes" name="Swimlanes" value={laneMenu.value} label={laneMenu.label} actions={laneMenu.actions} onPick={pickFilter} />,
              ]}
            />
          )}
          {prompt.node}

          {/* BOARD VIEW */}
          {mode === "board" && (
            <>
              {visibleEpics.length > 0 && (
                <View style={{ gap: space.sm }}>
                  <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm, flexWrap: "wrap" }}>
                    <Tap onPress={() => setEpicsExpanded((v) => !v)} feel="select" style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                      {epicsExpanded ? <ChevronDown size={15} color={colors.muted} /> : <ChevronRight size={15} color={colors.muted} />}
                      <Label style={{ marginBottom: 0 }}>{"Epics · " + openEpics.length}</Label>
                    </Tap>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
                      {epicsExpanded && doneEpics.length > 0 && (
                        <Chip
                          label={showDoneEpics ? "Hide done" : `Done (${doneEpics.length})`}
                          icon={Check}
                          selected={showDoneEpics}
                          onPress={() => setShowDoneEpics((v) => !v)}
                        />
                      )}
                      {epicFilter && (
                        <Tap onPress={() => setEpicFilter("")} feel="select">
                          <T variant="footnote" weight="600" color="accentText">
                            Clear filter
                          </T>
                        </Tap>
                      )}
                    </View>
                  </View>
                  {epicsExpanded && shownEpics.length > 0 && (
                    <ScrollView
                      horizontal
                      showsHorizontalScrollIndicator={false}
                      style={{ marginHorizontal: -space.xl }}
                      contentContainerStyle={{ paddingHorizontal: space.xl, gap: space.sm }}
                    >
                      {epicRollups.map(({ epic, counts, percent }) => {
                        const orch = effectiveOrchestrator(epic);
                        const proj = epic.projectId ? projectMap.get(epic.projectId) : undefined;
                        const selected = epicFilter === epic.id;
                        const isDone = epic.status === "done";
                        const allKidsDone = counts.total > 0 && counts.done === counts.total;
                        return (
                          <View
                            key={epic.id}
                            style={{
                              width: 240,
                              padding: space.md,
                              gap: space.sm,
                              borderRadius: radius.lg,
                              backgroundColor: selected ? tint(colors.accent, 0.14) : isDone ? tint(colors.success, 0.06) : colors.surface,
                              borderWidth: selected ? 1.5 : StyleSheet.hairlineWidth,
                              borderColor: selected ? colors.accent : colors.line,
                            }}
                          >
                            <Tap
                              onPress={() => setEpicFilter((cur) => (cur === epic.id ? "" : epic.id))}
                              feel="select"
                              style={{ gap: 6 }}
                            >
                              <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                                {isDone ? (
                                  <Check size={13} color={colors.success} strokeWidth={2.4} />
                                ) : (
                                  <Layers size={13} color={colors.accentText} strokeWidth={2.2} />
                                )}
                                <T variant="caption" weight="600" color={isDone ? "success" : "accentText"} numberOfLines={1} style={{ flex: 1 }}>
                                  {proj ? proj.name : taskShortKey(epic)}
                                </T>
                              </View>
                              <T variant="callout" weight="600" color={isDone ? "ink2" : "ink"} numberOfLines={2}>
                                {epic.title}
                              </T>
                              <View style={{ height: 5, borderRadius: 999, backgroundColor: colors.sunken, overflow: "hidden" }}>
                                <View
                                  style={{
                                    width: `${percent}%`,
                                    height: 5,
                                    borderRadius: 999,
                                    backgroundColor: isDone || allKidsDone ? colors.success : colors.accent,
                                  }}
                                />
                              </View>
                              <T variant="caption" color="muted">
                                {counts.done}/{counts.total} done{orch ? " · Orch: " + actorDisplayName(orch, allBots, people) : ""}
                              </T>
                            </Tap>
                            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "flex-end", gap: space.xs }}>
                              {!!epic.orchestrationChatId && (
                                <IconButton icon={MessageCircle} label="Open orchestration chat" size={32} variant="soft" onPress={() => openChat(epic.orchestrationChatId!)} />
                              )}
                              <IconButton icon={SlidersHorizontal} label={"Edit " + epic.title} size={32} variant="soft" onPress={() => openTask(epic.id)} />
                            </View>
                          </View>
                        );
                      })}
                    </ScrollView>
                  )}
                </View>
              )}

              {allNeeds.length > 0 && (
                <View>
                  <Label>{"Needs you · " + needs.length}</Label>
                  {needs.length > 0 && <Group inset={0}>
                    {needs.map(({ task, ref }) => (
                      <NeedCard key={task.id} task={task} dismiss={<DismissButton item={{ ref }} title={task.title} />} project={task.projectId ? projectMap.get(task.projectId) : undefined} member={member} bots={bots} people={people} canReviewApi={canReviewApi} />
                    ))}
                  </Group>}
                  <Dismissed items={allNeeds.filter(aside)} />
                </View>
              )}

              {boardPipeline && lane ? (
                <>
                  <PipelineStrip pipeline={boardPipeline} lanes={lanes} lane={lane.id} onPick={chooseLane} />
                  {lane.tasks.length === 0 ? (
                    <T variant="callout" color="muted" center style={{ paddingVertical: space.xl }}>
                      {lane.id === "done" ? "Finished work lands here." : "Nothing at " + lane.name + ". Gate: " + lane.gateLabel + "."}
                    </T>
                  ) : (
                    laneRows(
                      lane.tasks,
                      (task) =>
                        task.gate ? (
                          <NeedCard key={task.id} task={task} project={task.projectId ? projectMap.get(task.projectId) : undefined} member={member} bots={bots} people={people} canReviewApi={canReviewApi} />
                        ) : (
                          <TaskRow
                            key={task.id}
                            task={task}
                            bot={botOf(task)}
                            projectName={task.projectId ? projectMap.get(task.projectId)?.name : undefined}
                            epicTitle={!epicFilter && task.parentId && swimlanes !== "epic" ? epicMap.get(task.parentId)?.title : undefined}
                          />
                        ),
                      space.lg + 40 + space.md,
                    )
                  )}
                </>
              ) : (
              <>
              <StageStrip stages={stages} stage={stage} onPick={pick} />
              {allShown.length === 0 ? (
                <T variant="callout" color="muted" center style={{ paddingVertical: space.xl }}>
                  {STAGES.find((item) => item.id === deferredStage)!.empty}
                </T>
              ) : deferredStage === "reviewing" ? (
                laneRows(shown, (task) => <NeedCard key={task.id} task={task} project={task.projectId ? projectMap.get(task.projectId) : undefined} member={member} bots={bots} people={people} canReviewApi={canReviewApi} />, 0)
              ) : (
                laneRows(
                  shown,
                  (task) => (
                    <TaskRow
                      key={task.id}
                      task={task}
                      bot={botOf(task)}
                      reviewer={task.reviewerBotId ? bots.get(task.reviewerBotId) : undefined}
                      orchestrator={task.orchestratorBotId ? bots.get(task.orchestratorBotId) : undefined}
                      projectName={task.projectId ? projectMap.get(task.projectId)?.name : undefined}
                      epicTitle={!epicFilter && task.parentId && swimlanes !== "epic" ? epicMap.get(task.parentId)?.title : undefined}
                    />
                  ),
                  space.lg + 40 + space.md,
                )
              )}
              {remaining > 0 && (
                <Button title={`Show more (${remaining} left)`} variant="secondary" onPress={() => setStageLimit((n) => n + STAGE_PAGE_SIZE)} />
              )}
              </>
              )}
            </>
          )}

          {/* LIST VIEW */}
          {mode === "list" && (
            <>
              {epicFilter && (
                <Button title={"Clear " + (epicMap.get(epicFilter)?.title ?? "epic") + " filter"}
                  variant="ghost" onPress={() => setEpicFilter("")} />
              )}
              <TaskList
                tasks={filteredTasks} bots={bots} people={people} projects={projectMap} epics={epicMap}
                pickers={<>{projectPickerButton}{filterPickerButton}</>}
                clearFilters={isEmptyFilter(currentFilter) ? undefined : () => applyPreset({})}
              />
            </>
          )}

          {/* EPICS VIEW */}
          {mode === "epics" && (
            <>
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
                <Label style={{ marginBottom: 0 }}>{`Epics · ${openEpics.length}`}</Label>
                {doneEpics.length > 0 && (
                  <Chip
                    label={showDoneEpics ? "Hide completed" : `Completed (${doneEpics.length})`}
                    icon={Check}
                    selected={showDoneEpics}
                    onPress={() => setShowDoneEpics((v) => !v)}
                  />
                )}
              </View>
              {epicRollups.length === 0 ? (
                <EmptyState
                  art={<Mascot size={96} state="planning" />}
                  title="No epics yet"
                  action={member ? undefined : "New epic"}
                  onAction={member ? undefined : () => openNew({ kind: "epic" })}
                />
              ) : (
                <View style={{ gap: space.md }}>
                  {epicRollups.map(({ epic, children, counts, percent, blockers }) => {
                    const expanded = !!expandedEpicIds[epic.id];
                    const orch = effectiveOrchestrator(epic);
                    const proj = epic.projectId ? projectMap.get(epic.projectId) : undefined;
                    return (
                      <View
                        key={epic.id}
                        style={{ borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.line }}
                      >
                        <View style={{ paddingVertical: space.lg, gap: space.sm }}>
                          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
                            <Tap
                              onPress={() => setExpandedEpicIds((prev) => ({ ...prev, [epic.id]: !prev[epic.id] }))}
                              feel="select"
                              style={{ padding: 2 }}
                              accessibilityLabel={(expanded ? "Collapse " : "Expand ") + epic.title}
                            >
                              {expanded ? <ChevronDown size={18} color={colors.muted} /> : <ChevronRight size={18} color={colors.muted} />}
                            </Tap>
                            <Tap onPress={() => openTask(epic.id)} feel="select" style={{ flex: 1, minWidth: 0 }}>
                              <T variant="callout" weight="600" numberOfLines={2}>
                                {epic.title}
                              </T>
                            </Tap>
                            <Badge label={`${percent}%`} tone={epic.status === "done" || percent === 100 ? "success" : "accent"} />
                          </View>

                          <View style={{ height: 6, borderRadius: 999, backgroundColor: colors.sunken, overflow: "hidden" }}>
                            <View
                              style={{
                                width: `${percent}%`,
                                height: 6,
                                borderRadius: 999,
                                backgroundColor: epic.status === "done" || percent === 100 ? colors.success : colors.accent,
                              }}
                            />
                          </View>

                          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: space.sm }}>
                            <T variant="caption" color="muted">
                              {[
                                `${counts.done}/${counts.total} done`,
                                counts.working ? `${counts.working} working` : null,
                                counts.review ? `${counts.review} review` : null,
                                counts.blocked ? `${counts.blocked} blocked` : null,
                                orch ? `Orch: ${actorDisplayName(orch, allBots, people)}` : null,
                                epic.pipelineId ? (findPipeline(workflows, epic.pipelineId)?.name ?? "Pipeline") + " pipeline" : null,
                                proj ? proj.name : null,
                              ]
                                .filter(Boolean)
                                .join(" · ")}
                            </T>
                            {!!epic.targetDate && (
                              <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                                <Calendar size={12} color={colors.muted} />
                                <T variant="caption" color="muted">
                                  {epic.targetDate}
                                </T>
                              </View>
                            )}
                          </View>
                        </View>

                        {expanded && (
                          <View style={{ borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.line, paddingLeft: space.md }}>
                            {blockers.length > 0 && (
                              <View style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: space.lg, paddingTop: space.md }}>
                                <AlertTriangle size={14} color={colors.danger} />
                                <T variant="footnote" weight="600" color="danger">
                                  {`${blockers.length} blocked task${blockers.length === 1 ? "" : "s"}`}
                                </T>
                              </View>
                            )}
                            {children.length === 0 ? (
                              <T variant="footnote" color="muted" style={{ padding: space.lg }}>
                                No child tasks yet.
                              </T>
                            ) : (
                              children.map((child) => {
                                const deps = (child.dependsOn ?? []).map((id) => taskMap.get(id)).filter(Boolean) as BotTask[];
                                const assignee = effectiveAssignee(child);
                                return (
                                  <Row
                                    key={child.id}
                                    leading={<ActorLeading actor={assignee} bots={bots} />}
                                    title={child.title}
                                    subtitle={[
                                      taskShortKey(child),
                                      actorDisplayName(assignee, allBots, people),
                                      deps.length ? `Waits on ${deps.map((d) => taskShortKey(d)).join(", ")}` : undefined,
                                    ]
                                      .filter(Boolean)
                                      .join(" · ")}
                                    trailing={<TaskBadge task={child} workflows={workflows} />}
                                    chevron
                                    onPress={() => openTask(child.id)}
                                  />
                                );
                              })
                            )}
                            {!member && (
                              <View style={{ padding: space.md, alignItems: "flex-end" }}>
                                <Button
                                  title="Add child task"
                                  icon={Plus}
                                  variant="secondary"
                                  size="sm"
                                  onPress={() =>
                                    openNew({ kind: "task", parentId: epic.id, ...(epic.projectId ? { projectId: epic.projectId } : {}) })
                                  }
                                />
                              </View>
                            )}
                          </View>
                        )}
                      </View>
                    );
                  })}
                </View>
              )}
            </>
          )}

          {/* INBOX VIEW */}
          {mode === "inbox" && (
            <>
              <Label>{`Needs you · ${inboxItems.length}`}</Label>
              {inboxItems.length === 0 ? (
                <EmptyState art={<Mascot size={96} state="happy" />} title="Inbox is clear" text="No reviews, blockers, or assignments waiting on you." />
              ) : (
                <Group inset={0}>
                  {inboxItems.map((item) => {
                    if (item.reason === "request") {
                      const request = live?.requests.find(req => req.id === item.requestId && req.chatId === item.requestChatId);
                      return request && <NeedsYou key={item.id} request={request} bot={bots.get(request.botId)} dismiss={<DismissButton item={item} title="this request" />} />;
                    }
                    return <NeedCard key={item.id} dismiss={<DismissButton item={item} title={item.task!.title} />} task={item.task!} project={item.task!.projectId ? projectMap.get(item.task!.projectId) : undefined} member={member} bots={bots} people={people} canReviewApi={canReviewApi} />;
                  })}
                </Group>
              )}
              <Dismissed items={allInbox.filter(aside)} />
            </>
          )}
        </>
      )}
    </TaskScroll>
    {footer}
    </FacePage>
  );
}

/** The pipeline as a row of stages, each its count over its name; the chosen one is filled. */
function StageStrip({ stages, stage, onPick }: { stages: Record<TaskStage, unknown[]>; stage: TaskStage; onPick: (stage: TaskStage) => void }) {
  const { colors, dark } = useTheme();
  const hasBackdrop = usePrefs((prefs) => prefs.backdrop !== "clean");
  const idleBg = hasBackdrop ? tint(colors.surface, dark ? 0.56 : 0.78) : colors.surface;
  const idleBorder = hasBackdrop ? tint(colors.line, 0.75) : colors.line;
  return (
    <View accessibilityRole="tablist" style={{ flexDirection: "row", alignItems: "center", gap: 2 }}>
      {STAGES.map((item, index) => {
        const on = item.id === stage;
        const count = stages[item.id].length;
        return (
          <Fragment key={item.id}>
            {index > 0 && <ChevronRight size={12} color={colors.faint} strokeWidth={2.4} />}
            <Tap
              onPress={() => onPick(item.id)}
              feel="select"
              sink={0.95}
              accessibilityRole="tab"
              accessibilityState={{ selected: on }}
              accessibilityLabel={item.label + ", " + count}
              style={{ flex: 1, minWidth: 0 }}
            >
              <View
                style={{
                  minHeight: 62,
                  paddingVertical: space.sm,
                  alignItems: "center",
                  justifyContent: "center",
                  gap: 1,
                  borderRadius: radius.lg,
                  backgroundColor: on ? colors.accent : idleBg,
                  borderWidth: on ? 0 : StyleSheet.hairlineWidth,
                  borderColor: on ? "transparent" : idleBorder,
                }}
              >
                <T variant="title3" weight="700" color={on ? "onAccent" : count ? "ink" : "faint"}>
                  {String(count)}
                </T>
                <T variant="caption" weight={on ? "700" : "600"} color={on ? "onAccent" : "muted"} numberOfLines={1}>
                  {item.label}
                </T>
              </View>
            </Tap>
          </Fragment>
        );
      })}
    </View>
  );
}

/** A task's status badge, or its pipeline stage chip when it is in one ("task-pipelines-v1"). */
function TaskBadge({ task, workflows }: { task: BotTask; workflows: readonly { id: string; name: string; mode?: string; stages?: TaskPipeline["stages"] }[] }) {
  const chip = task.pipelineId ? stageChip(task, findPipeline(workflows, task.pipelineId)) : null;
  if (chip) return <Badge label={chip.label} tone={STAGE_TONE[chip.tone]} />;
  return <Badge label={STATUS_LABEL[task.status]} tone={STATUS_TONE[task.status]} />;
}

/** A pipeline's stages as the Board's strip, each its count over its name; the chosen one is filled. */
function PipelineStrip({ pipeline, lanes, lane, onPick }: { pipeline: TaskPipeline; lanes: { id: string; name: string; gateLabel: string; tasks: unknown[] }[]; lane: string; onPick: (id: string) => void }) {
  const { colors, dark } = useTheme();
  const hasBackdrop = usePrefs((prefs) => prefs.backdrop !== "clean");
  const idleBg = hasBackdrop ? tint(colors.surface, dark ? 0.56 : 0.78) : colors.surface;
  const idleBorder = hasBackdrop ? tint(colors.line, 0.75) : colors.line;
  return (
    <View style={{ gap: space.xs }}>
      <T variant="caption" weight="600" color="muted">
        {pipeline.name + " pipeline"}
      </T>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginHorizontal: -space.xl }} contentContainerStyle={{ paddingHorizontal: space.xl, gap: space.xs }}>
        <View accessibilityRole="tablist" style={{ flexDirection: "row", gap: space.xs }}>
          {lanes.map((item) => {
            const on = item.id === lane;
            const count = item.tasks.length;
            return (
              <Tap
                key={item.id}
                onPress={() => onPick(item.id)}
                feel="select"
                sink={0.95}
                accessibilityRole="tab"
                accessibilityState={{ selected: on }}
                accessibilityLabel={item.name + ", " + count + (item.gateLabel ? ". Gate: " + item.gateLabel : "")}
              >
                <View
                  style={{
                    minWidth: 76,
                    minHeight: 62,
                    paddingVertical: space.sm,
                    paddingHorizontal: space.sm,
                    alignItems: "center",
                    justifyContent: "center",
                    gap: 1,
                    borderRadius: radius.lg,
                    backgroundColor: on ? colors.accent : idleBg,
                    borderWidth: on ? 0 : StyleSheet.hairlineWidth,
                    borderColor: on ? "transparent" : idleBorder,
                  }}
                >
                  <T variant="title3" weight="700" color={on ? "onAccent" : count ? "ink" : "faint"}>
                    {String(count)}
                  </T>
                  <T variant="caption" weight={on ? "700" : "600"} color={on ? "onAccent" : "muted"} numberOfLines={1}>
                    {item.name}
                  </T>
                </View>
              </Tap>
            );
          })}
        </View>
      </ScrollView>
    </View>
  );
}
