// The Work tab: one overview, top to bottom. What needs the person; their projects as cards to swipe,
// each with its to-dos' progress and its bots; tasks under three chips (Active, Later, Done) with the
// first few shown; and the routines that run next. Each part has "See all": Projects (`/projects`),
// Tasks (`/work/tasks`, TasksPage.tsx) and Routines (`/work/routines`). Members can open tasks they
// have a role on, but don't get project or task creation, or the owner's task shortcuts.
import { type Href, router, useLocalSearchParams } from "expo-router";
import { MenuView } from "@react-native-menu/menu";
import { Activity as ActivityIcon, CircleDashed, FolderClosed, Plus, Trash2, Workflow as WorkflowIcon } from "lucide-react-native";
import { type ComponentRef, createContext, memo, useContext, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { Alert, ScrollView, StyleSheet, Switch, useWindowDimensions, View } from "react-native";
import { openChat } from "@/features/chat/navigate";
import { type AccessFor, type Waiting, waitingItems } from "@/features/home/briefActivity";
import { useWorkAccess } from "@/features/home/useWorkAccess";
import { projectColor } from "@/features/projects/colors";
import type { Bot, BotTask, ChatSchedule, ChatSummary, Panel, Project, Workflow, WorkflowRun } from "@/link/types";
import { type RoutineEntry, useBots, useCan, useChats, useMember, useOwnsRoutine, usePart, useRoutines, useWorkflowRuns, useWorkflows, useReady } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { type AutomationsView, setPrefs, usePrefs } from "@/state/prefs";
import { routeForPendingRequest } from "@/state/pushRouting";
import { showToast, useApp } from "@/state/store";
import { ago, clockTime, upcoming } from "@/state/time";
import { hostOfId } from "@/state/unified";
import { memberCanAccessTask } from "../../../link-host/task-roles.mjs";
import { BotAvatar, Button, Chip, Dot, EmptyState, Glass, Group, haptic, HoldMenu, IconButton, IconTile, Label, LiquidSegmented, Loading, Mascot, Page, radius, Row, Skeleton, space, switchColors, T, Tap, tint, useFrozenWhenHidden, useTabReady, useTheme } from "@/ui";
import type { PageProps } from "@/ui/Screen";
import { isFinished, routineName, routineSubtitle, SplitRow, taskSubtitle } from "./bits";
import { buildNotifyTargetView } from "./notifyTargets";
import { workflowGithubRevokedLabel } from "@/features/workflows/github";
import { cronLabel, scheduleLabel } from "./cron";
import { dayWord, projectProgress, taskCounts, tasksIn, type TaskView, upNext } from "./overview";
import { findPipeline, stageChip } from "./pipelines";

export const openTask = (id: string) => router.push({ pathname: "/task/[id]", params: { id } });
const openRoutine = (id: string) => router.push({ pathname: "/routine/[id]", params: { id } });
export const openProject = (id: string) => router.push({ pathname: "/projects/[id]", params: { id } });
const openWorkflow = (id: string) => router.push({ pathname: "/workflow/[id]", params: { id } });
const openRuns = (id: string, runId?: string) => router.push({ pathname: "/workflow/[id]", params: runId ? { id, runId } : { id, tab: "runs" } });

// Needs you

export type Need = { key: string; item: Waiting; bot?: Bot; chatId?: string; workflow?: boolean; title: string; caption: string; onPress: () => void };

export function NeedsYou({ needs }: { needs: Need[] }) {
  const { colors } = useTheme();
  if (needs.length === 0) return null;
  return (
    <View>
      <Label>{"Needs you · " + needs.length}</Label>
      <Group inset={space.lg + 40 + space.md}>
        {needs.map((need) => (
          <Row
            key={need.key}
            leading={need.bot ? <BotAvatar bot={need.bot} still size={40} /> : <IconTile icon={need.workflow ? WorkflowIcon : CircleDashed} color={colors.warning} size={40} />}
            title={need.title}
            titleLines={2}
            subtitle={need.caption}
            subtitleLines={2}
            trailing={<Dot tone="warning" />}
            chevron
            onPress={need.onPress}
          />
        ))}
      </Group>
    </View>
  );
}

// Routines

function RoutineRow({ routine }: { routine: RoutineEntry }) {
  const { colors } = useTheme();
  const meta = usePart("meta");
  const team = usePart("team");
  const phones = usePart("phones");
  const settings = usePart("settings");
  const owns = useOwnsRoutine(routine);
  const canUse = useCan("routines", "use") && owns;
  const canCreate = useCan("routines", "create") && owns;
  const canManage = useCan("routines", "manage") && owns;
  const canDelete = useCan("routines", "delete") && owns;
  const name = routineName(routine);
  const on = routine.entry.enabled !== false;
  const finished = isFinished(routine);
  const targetView = useMemo(
    () => (routine.entry.notifyTargets ? buildNotifyTargetView({ meta, team, phones, settings, botId: routine.chat.botId }) : null),
    [routine.entry.notifyTargets, meta, team, phones, settings, routine.chat.botId],
  );
  const remove = () =>
    Alert.alert("Delete " + name + "?", "Its chat and past runs are deleted too.", [
      { text: "Cancel", style: "cancel" },
      { text: "Delete", style: "destructive", onPress: () => void attempt(api.deleteRoutine(routine.id), "Routine deleted") },
    ]);
  return (
    <HoldMenu
      actions={[
        ...(canUse ? [{ id: "run", title: "Run now", image: "play" }] : []),
        { id: "chat", title: "Open chat", image: "bubble.left" },
        ...(canCreate ? [{ id: "duplicate", title: "Duplicate", image: "plus.square.on.square" }] : []),
        ...(canDelete ? [{ id: "delete", title: "Delete", image: "trash", attributes: { destructive: true } }] : []),
      ]}
      onPressAction={({ nativeEvent }) => {
        const action = nativeEvent.event;
        if (action === "run") void attempt(api.runRoutine(routine.id), "Running " + name);
        else if (action === "chat") openChat(routine.id);
        else if (action === "duplicate") void attempt(api.duplicateRoutine(routine.id, routine.chat.botId), "Routine duplicated");
        else if (action === "delete") remove();
      }}
    >
      <SplitRow
        leading={<BotAvatar bot={routine.bot ?? { id: routine.chat.botId }} size={44} />}
        title={name}
        subtitle={routineSubtitle(routine, targetView)}
        muted={!on || finished}
        hint="Long press for more"
        onPress={canManage ? () => openRoutine(routine.id) : () => openChat(routine.id)}
        accessory={
          canManage && !finished && (
            <Switch
              value={on}
              onValueChange={(next) => {
                haptic.select();
                void attempt(api.setRoutineEnabled(routine.id, next));
              }}
              {...switchColors(colors, on)}
              style={{ alignSelf: "center" }}
              accessibilityLabel={name + (on ? ", on" : ", paused")}
            />
          )
        }
      />
    </HoldMenu>
  );
}

function WorkflowRow({ workflow, latestRun }: { workflow: Workflow; latestRun?: WorkflowRun }) {
  const { colors } = useTheme();
  const canUse = useCan("workflows", "use");
  const canManage = useCan("workflows", "manage");
  const triggers = workflow.nodes.filter((n) => n.kind === "trigger").map((n) => n.triggerKind || "trigger");
  // GitHub ended the connection this workflow listens on: say so instead of looking healthy.
  const revokedLabel = workflowGithubRevokedLabel(workflow.githubRevoked);
  const sub = revokedLabel ? revokedLabel + " · install again in Settings › GitHub" : [
    workflow.enabled ? `${workflow.nodes.length} steps` : "Paused",
    triggers.length ? triggers.join(", ") : undefined,
    latestRun ? `Last run: ${latestRun.status.replace("_", " ")}` : undefined,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <HoldMenu
      actions={[
        ...(canUse ? [{ id: "run", title: "Run now", image: "play" }] : []),
        { id: "open", title: "View runs", image: "list.bullet" },
      ]}
      onPressAction={({ nativeEvent }) => {
        if (nativeEvent.event === "run") void attempt(api.workflowRun(workflow.id), "Running " + workflow.name);
        else if (nativeEvent.event === "open") openRuns(workflow.id);
      }}
    >
      <SplitRow
        leading={<IconTile icon={WorkflowIcon} color={workflow.enabled ? colors.accent : colors.muted} size={44} />}
        title={workflow.name}
        subtitle={sub}
        muted={!workflow.enabled}
        hint="Tap to open · long press for runs"
        onPress={() => openWorkflow(workflow.id)}
        accessory={
          canManage ? (
            <Switch
              value={workflow.enabled}
              onValueChange={(next) => {
                haptic.select();
                void attempt(next ? api.workflowResume(workflow.id) : api.workflowPause(workflow.id));
              }}
              {...switchColors(colors, workflow.enabled)}
              style={{ alignSelf: "center" }}
              accessibilityLabel={workflow.name + (workflow.enabled ? ", active" : ", paused")}
            />
          ) : undefined
        }
      />
    </HoldMenu>
  );
}

export function Routines({ routines, chats, bots }: { routines: RoutineEntry[]; chats: ChatSummary[]; bots: Map<string, Bot> }) {
  const panels = usePart("panels");
  const canCreate = useCan("routines", "create");
  const withRoutine = useMemo(() => (panels ?? []).filter((panel) => panel.routine), [panels]);
  // Schedules a bot made in a chat with /every or /after: every schedule that isn't a routine.
  const schedules = useMemo(() => chats.flatMap((chat) => (chat.schedules ?? []).filter((entry) => !entry.routine).map((entry) => ({ chat, entry }))), [chats]);
  return (
    <View style={{ gap: space.xl }}>
      {routines.length === 0 ? (
        <EmptyState art={<Mascot size={104} state="planning" />} title="No routines yet" action={canCreate ? "New routine" : undefined} onAction={canCreate ? () => openRoutine("new") : undefined} />
      ) : (
        <Group>{routines.map((routine) => <RoutineRow key={routine.id} routine={routine} />)}</Group>
      )}
      {withRoutine.length > 0 && (
        <View>
          <Label>{"Today panels · " + withRoutine.length}</Label>
          <Group>
            {withRoutine.map((panel) => (
              <PanelRoutineRow key={panel.id} panel={panel} bot={bots.get(panel.botId)} />
            ))}
          </Group>
          <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs, marginTop: space.sm }}>
            Change these from each panel on Today.
          </T>
        </View>
      )}
      {schedules.length > 0 && (
        <View>
          <Label>{"Chat schedules · " + schedules.length}</Label>
          <Group>
            {schedules.map(({ chat, entry }) => (
              <ScheduleRow key={chat.id + ":" + entry.id} chat={chat} entry={entry} bot={bots.get(chat.botId)} />
            ))}
          </Group>
          <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs, marginTop: space.sm }}>
            Prompts scheduled in a chat with /every or /after.
          </T>
        </View>
      )}
    </View>
  );
}

/** A Today panel that refreshes itself; it opens Today, where its menu changes it. */
function PanelRoutineRow({ panel, bot }: { panel: Panel; bot?: Bot }) {
  const routine = panel.routine!;
  const when = routine.enabled && routine.nextAt ? "Next " + upcoming(routine.nextAt) : "Paused";
  return (
    <Row
      leading={<BotAvatar bot={bot ?? { id: panel.botId }} size={44} />}
      title={panel.title}
      subtitle={[cronLabel(routine.cron), routine.timezone, bot?.name, when].filter(Boolean).join(" · ")}
      subtitleLines={2}
      chevron
      onPress={() => router.push("/today")}
    />
  );
}

/** A schedule a bot made in a chat: Pause or Resume, and Delete. */
function ScheduleRow({ chat, entry, bot }: { chat: ChatSummary; entry: ChatSchedule; bot?: Bot }) {
  const { colors } = useTheme();
  const paused = entry.enabled === false;
  const you = usePart("meta")?.you;
  const owns = you?.kind !== "member" || chat.createdBy === you.memberId;
  const canManage = useCan("routines", "manage") && owns;
  const canDelete = useCan("routines", "delete") && owns;
  const when = paused ? "Paused" : entry.nextAt != null ? "Next " + upcoming(entry.nextAt) : undefined;
  const change = (action: "pause" | "resume" | "delete", done?: string) => void attempt(api.changeSchedule(chat.id, entry.id, action), done);
  const remove = () =>
    Alert.alert("Delete this schedule?", entry.prompt, [
      { text: "Cancel", style: "cancel" },
      { text: "Delete", style: "destructive", onPress: () => change("delete", "Schedule deleted") },
    ]);
  return (
    <SplitRow
      leading={<BotAvatar bot={bot ?? { id: chat.botId }} size={44} />}
      title={entry.prompt}
      subtitle={[scheduleLabel(entry), chat.title, when].filter(Boolean).join(" · ")}
      muted={paused}
      onPress={() => openChat(chat.id)}
      accessory={
        (canManage || canDelete) ? <View style={{ flexDirection: "row", alignItems: "center" }}>
          {canManage && <Button title={paused ? "Resume" : "Pause"} variant="ghost" size="sm" onPress={() => change(paused ? "resume" : "pause")} accessibilityLabel={(paused ? "Resume " : "Pause ") + entry.prompt} />}
          {canDelete && <IconButton icon={Trash2} label={"Delete " + entry.prompt} size={44} color={colors.faint} onPress={remove} />}
        </View> : undefined
      }
    />
  );
}

// Tasks

// These pages use a ScrollView. Only working avatars need visibility checks.
const TaskViewport = createContext<Set<() => void> | null>(null);

export function TaskPage(props: PageProps) {
  const [checks] = useState(() => new Set<() => void>());
  const check = useCallback(() => checks.forEach((measure) => measure()), [checks]);
  return (
    <TaskViewport.Provider value={checks}>
      <Page {...props} onViewportChange={check} />
    </TaskViewport.Provider>
  );
}

export function WorkingFace({ bot }: { bot: Bot }) {
  const checks = useContext(TaskViewport);
  const ref = useRef<ComponentRef<typeof View>>(null);
  const { height } = useWindowDimensions();
  const [still, setStill] = useState(false);
  const measure = useCallback(() => {
    ref.current?.measureInWindow((_x, y, _width, h) => {
      if (h > 0) setStill(y + h <= 0 || y >= height);
    });
  }, [height]);
  useEffect(() => {
    checks?.add(measure);
    measure();
    return () => { checks?.delete(measure); };
  }, [checks, measure]);
  return (
    <View ref={ref} collapsable={false} onLayout={measure}>
      <BotAvatar bot={bot} size={40} state="working" still={still} />
    </View>
  );
}

export function TaskRow({
  task,
  bot,
  reviewer,
  projectName,
  epicTitle,
  orchestrator,
}: {
  task: BotTask;
  bot?: Bot;
  reviewer?: Bot;
  projectName?: string;
  epicTitle?: string;
  orchestrator?: Bot;
}) {
  const { colors } = useTheme();
  const workflows = useWorkflows();
  const editable = useApp((state) => {
    if (!state.synced || state.link !== "online") return false;
    if (!state.unified) return state.parts.meta?.you?.kind !== "member";
    const id = hostOfId(task.id, state.pairing?.serverId ?? null);
    const host = state.unifiedHosts.find((entry) => entry.id === id);
    return host?.state === "online" && !host.member && !host.memberId;
  });
  const chip = task.pipelineId ? stageChip(task, findPipeline(workflows, task.pipelineId)) : null;
  const subtitle = taskSubtitle(task, bot, reviewer, { projectName, epicTitle, orchestrator, ...(chip && { stage: chip.label }) });
  const action =
    !editable ? undefined : task.status === "review" && task.gate ? (
      // A pipeline gate: approving passes it ("task-pipelines-v1"); the detail page has send back.
      <Button title={task.gate.reason === "bring_in" ? "Bring in" : "Approve"} variant="ghost" size="sm" onPress={() => void attempt(api.taskStageGate(task.id, "approve"), "Approved")} accessibilityLabel={"Approve " + task.title} />
    ) : task.status === "review" ? (
      <Button title="Approve" variant="ghost" size="sm" onPress={() => void attempt(api.moveTask(task.id, "done"), "Approved")} accessibilityLabel={"Approve " + task.title} />
    ) : task.status === "done" ? (
      <Button title="Reopen" variant="ghost" size="sm" onPress={() => void attempt(api.moveTask(task.id, "ready"), "Reopened")} accessibilityLabel={"Reopen " + task.title} />
    ) : (task.status === "later" || task.status === "ready") && task.botId ? (
      <Button title="Start" variant="ghost" size="sm" onPress={() => void attempt(api.startTask(task.id), "Started")} accessibilityLabel={"Start " + task.title} />
    ) : (task.status === "later" || task.status === "ready") && !task.botId ? (
      <Button title="Pick a bot" variant="ghost" size="sm" onPress={() => openTask(task.id)} accessibilityLabel={"Pick a bot for " + task.title} />
    ) : undefined;
  return (
    <SplitRow
      leading={bot ? (task.status === "working" ? <WorkingFace bot={bot} /> : <BotAvatar bot={bot} size={40} />) : <IconTile icon={CircleDashed} color={colors.faint} size={40} />}
      title={task.title}
      subtitle={subtitle}
      muted={task.status === "done"}
      onPress={() => openTask(task.id)}
      label={task.title + ", " + subtitle}
      accessory={action}
    />
  );
}

/** A part's heading, with "See all" at its right when there is more to see. */
export function PartHead({ title, more, onMore }: { title: string; more?: string; onMore?: () => void }) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginBottom: space.xs }}>
      <Label style={{ marginBottom: 0 }}>{title}</Label>
      {!!more && !!onMore && (
        <Tap onPress={onMore} feel="select" accessibilityLabel={more} style={{ minHeight: 44, justifyContent: "center", paddingLeft: space.md }}>
          <T variant="subhead" weight="600" color="ink2">
            {more}
          </T>
        </Tap>
      )}
    </View>
  );
}

/** The chips over tasks: Active, Later and Done, each with its count. */
export function TaskChips({ view, onChange, counts }: { view: TaskView; onChange: (view: TaskView) => void; counts: Record<TaskView, number> }) {
  const options: { value: TaskView; label: string }[] = [
    { value: "active", label: "Active" },
    { value: "later", label: "Later" },
    { value: "done", label: "Done" },
  ];
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm, marginBottom: space.sm }}>
      {options.map((option) => (
        <Chip key={option.value} label={option.label + (counts[option.value] ? " · " + counts[option.value] : "")} selected={view === option.value} onPress={() => onChange(option.value)} />
      ))}
    </View>
  );
}

// Work opens on the chip last looked at, while the app runs.
let lastView: TaskView = "active";

/** A project as a card on the shelf: its color and name, its to-dos' progress, and the bots in its chats. */
function ProjectCard({ project, chats, bots }: { project: Project; chats: ChatSummary[]; bots: Map<string, Bot> }) {
  const theme = useTheme();
  const { colors, dark } = theme;
  const hasBackdrop = usePrefs((prefs) => prefs.backdrop !== "clean");
  const streams = useApp((state) => state.parts.live?.streams);
  const progress = projectProgress(project);
  const own = chats.filter((chat) => chat.projectId === project.id);
  const working = own.filter((chat) => !!streams && chat.id in streams).length;
  const faces = [...new Set(own.flatMap((chat) => chat.botIds ?? [chat.botId]))].map((id) => bots.get(id)).filter((bot): bot is Bot => !!bot).slice(0, 3);
  const foot = working ? working + (working === 1 ? " chat working" : " chats working") : "Used " + ago(project.lastUsed);
  const body = (
    <>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
        <IconTile icon={FolderClosed} color={projectColor(project.color, theme)} />
        <T variant="title3" numberOfLines={1} style={{ flex: 1 }}>
          {project.name}
        </T>
      </View>
      <T variant="footnote" color="muted" style={{ marginTop: space.md }}>
        {progress.line}
      </T>
      <View style={{ height: 6, borderRadius: 3, backgroundColor: colors.sunken, marginTop: 6, overflow: "hidden" }}>
        <View style={{ width: `${Math.round(progress.share * 100)}%`, height: 6, borderRadius: 3, backgroundColor: colors.accent }} />
      </View>
      <View style={{ flex: 1 }} />
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
        {faces.length > 0 && (
          <View style={{ flexDirection: "row" }}>
            {faces.map((bot, index) => (
              <View key={bot.id} style={{ marginLeft: index ? -6 : 0 }}>
                <BotAvatar bot={bot} size={26} badge={false} />
              </View>
            ))}
          </View>
        )}
        <T variant="footnote" weight={working ? "600" : "400"} color={working ? "ink2" : "muted"} numberOfLines={1} style={{ flex: 1 }}>
          {foot}
        </T>
      </View>
    </>
  );
  const frame = { width: 252, height: 152, borderRadius: radius.lg, padding: space.md + 2, overflow: "hidden" as const };
  return (
    <Tap onPress={() => openProject(project.id)} feel="select" sink={0.98} accessibilityLabel={project.name + ", " + progress.line + ", " + foot}>
      <View
        style={[
          frame,
          hasBackdrop
            ? {
                backgroundColor: tint(colors.surface, dark ? 0.62 : 0.84),
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: dark ? "rgba(255,255,255,0.16)" : "rgba(15,23,42,0.09)",
              }
            : { backgroundColor: colors.surface },
        ]}
      >
        {body}
      </View>
    </Tap>
  );
}

function ProjectShelf({ chats, bots }: { chats: ChatSummary[]; bots: Map<string, Bot> }) {
  const projects = usePart("projects");
  const sorted = useMemo(() => [...(projects ?? [])].sort((a, b) => b.lastUsed - a.lastUsed), [projects]);
  return (
    <View>
      <PartHead title="Projects" more={sorted.length ? "See all " + sorted.length : undefined} onMore={() => router.push("/projects")} />
      {sorted.length === 0 ? (
        <Group>
          <Row leading={<IconTile icon={FolderClosed} />} title="Start a project" subtitle="Its chats, to-dos and files in one place" chevron onPress={() => router.push({ pathname: "/projects", params: { new: "1" } } as unknown as Href)} />
        </Group>
      ) : (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginHorizontal: -space.xl }} contentContainerStyle={{ paddingHorizontal: space.xl, gap: space.md }}>
          {sorted.map((project) => (
            <ProjectCard key={project.id} project={project} chats={chats} bots={bots} />
          ))}
        </ScrollView>
      )}
    </View>
  );
}

/** Tasks on the overview: the chips, then the first three of the chosen one. */
const TaskPart = memo(function TaskPart({ tasks, bots }: { tasks: BotTask[]; bots: Map<string, Bot> }) {
  const member = useMember();
  const [view, pick] = useState<TaskView>(lastView);
  const deferredView = useDeferredValue(view);
  const setView = useCallback((next: TaskView) => {
    lastView = next;
    pick(next);
  }, []);
  const counts = useMemo(() => taskCounts(tasks), [tasks]);
  const shown = useMemo(() => tasksIn(tasks, deferredView).slice(0, 3), [tasks, deferredView]);
  const total = counts.active + counts.later + counts.done;
  const empty = deferredView === "active" ? "Nothing in progress" : deferredView === "later" ? "Nothing put off" : "Nothing done yet";
  const pending = deferredView !== view;
  if (member && !tasks.length) return null;
  return (
    <View>
      <PartHead title="Tasks" more={total ? "See all " + total : member ? "See all" : undefined} onMore={() => router.push("/work/tasks" as Href)} />
      {total === 0 && member ? (
        <Row title="Epics" chevron onPress={() => router.push("/work/tasks" as Href)} />
      ) : total === 0 ? (
        <Group>
          <Row leading={<IconTile icon={CircleDashed} />} title="New task" subtitle="Hand a bot something to do" chevron onPress={() => openTask("new")} />
        </Group>
      ) : (
        <>
          <TaskChips view={view} onChange={setView} counts={counts} />
          {pending ? (
            <Group inset={space.lg + 40 + space.md}>
              <Skeleton rows={Math.max(1, Math.min(3, counts[view]))} avatar={40} lines={2} rowHeight={64} inset={space.lg} label="Loading" />
            </Group>
          ) : (
            <Group inset={space.lg + 40 + space.md}>
              {shown.length ? (
                shown.map((task) => <TaskRow key={task.id} task={task} bot={task.botId ? bots.get(task.botId) : undefined} reviewer={task.reviewerBotId ? bots.get(task.reviewerBotId) : undefined} />)
              ) : (
                <Row title={empty} />
              )}
            </Group>
          )}
        </>
      )}
    </View>
  );
});

/** One routine in "Up next": when it runs, its name and bot, and its switch. */
function UpNextRow({ routine }: { routine: RoutineEntry }) {
  const { colors } = useTheme();
  const owns = useOwnsRoutine(routine);
  const canManage = useCan("routines", "manage") && owns;
  const name = routineName(routine);
  const on = routine.entry.enabled !== false;
  const at = routine.entry.nextAt ?? 0;
  return (
    <SplitRow
      leading={
        <View style={{ width: 72 }}>
          <T variant="headline" numberOfLines={1}>
            {clockTime(at)}
          </T>
          <T variant="caption" weight="400" color="muted" numberOfLines={1}>
            {dayWord(at)}
          </T>
        </View>
      }
      title={name}
      subtitle={routine.bot?.name}
      label={name + ", " + upcoming(at)}
      onPress={canManage ? () => openRoutine(routine.id) : () => openChat(routine.id)}
      accessory={
        canManage && (
          <Switch
            value={on}
            onValueChange={(next) => {
              haptic.select();
              void attempt(api.setRoutineEnabled(routine.id, next));
            }}
            {...switchColors(colors, on)}
            style={{ alignSelf: "center" }}
            accessibilityLabel={name + (on ? ", on" : ", paused")}
          />
        )
      }
    />
  );
}

function RoutinePart({ routines }: { routines: RoutineEntry[] }) {
  const canCreate = useCan("routines", "create");
  const next = useMemo(() => upNext(routines, 3), [routines]);
  return (
    <View>
      <PartHead title="Automations" more="See all" onMore={() => router.push("/work/routines" as Href)} />
      <Group inset={space.lg}>
        {next.length ? (
          next.map((routine) => <UpNextRow key={routine.id} routine={routine} />)
        ) : (
          <Row
            title={routines.length ? "Nothing scheduled" : "No routines yet"}
            chevron={!!routines.length || canCreate}
            onPress={routines.length ? () => router.push("/work/routines" as Href) : canCreate ? () => openRoutine("new") : undefined}
          />
        )}
      </Group>
    </View>
  );
}

/** Open a decision by request ID, not just chat ID. Node jobs retain their own approval flow. */
export function useNeeds(tasks: BotTask[] | undefined, bots: Map<string, Bot>, access: AccessFor): Need[] {
  const requests = useFrozenWhenHidden(useApp((state) => state.parts.live?.requests));
  const chats = useFrozenWhenHidden(useChats());
  const workflowRuns = useFrozenWhenHidden(useWorkflowRuns());
  return useMemo(() => {
    const items = waitingItems({ live: requests && { requests }, tasks, chats, workflowRuns }, access);
    return items.map((item): Need => {
      const { key } = item;
      if ("action" in item) {
        const { action, chat, summary } = item;
        return { key, item, chatId: chat.id, bot: bots.get(chat.botId), title: summary,
          caption: [chat.title, chat.hostName].filter(Boolean).join(" · "),
          onPress: () => openChat(chat.id, action.at === undefined ? undefined : { at: String(action.at) }) };
      }
      if ("request" in item) {
        const { request } = item;
        const bot = bots.get(request.botId);
        const target = routeForPendingRequest(request);
        const choices = request.kind === "question" ? request.choices ?? request.options?.map((option) => option.label) : undefined;
        const detail = request.kind === "permission" ? "Approval needed" : request.kind === "secure" ? "Secure input"
          : choices?.length === 2 ? choices.join(" or ") : "Waiting for your answer";
        const caption = [request.sourceBotName ?? bot?.name, request.sourceHostName ?? request.hostName, detail].filter(Boolean).join(" · ");
        return {
          key, item, chatId: request.chatId, bot, title: request.title, caption,
          onPress: () => {
            if (typeof target !== "object" || target.pathname !== "/chat/[id]") return router.push(target);
            router.push({ pathname: "/chat/request", params: { id: request.id, chatId: target.params.id } });
          },
        };
      }
      if ("run" in item) {
        const { run, label } = item;
        return { key, item, workflow: true, title: run.workflowName, caption: ["Approval needed", label, ago(run.startedAt)].filter(Boolean).join(" · "), onPress: () => openRuns(run.workflowId, run.id) };
      }
      const { task } = item;
      const bot = task.botId ? bots.get(task.botId) : undefined;
      const caption = [bot?.name, task.hostName, task.status === "blocked" ? "Blocked" : item.summary].filter(Boolean).join(" · ");
      return { key, item, bot, title: task.title, caption, onPress: () => task.sharedReview ? router.push({ pathname: "/work/tasks", params: { projectId: task.projectId, taskId: task.id } } as Href) : openTask(task.id) };
    });
  }, [requests, workflowRuns, tasks, chats, bots, access]);
}

/** The plus at the top: New project, New task, New routine, as the person may. */
function NewMenu({ member, canRoutine }: { member: boolean; canRoutine: boolean }) {
  const { colors } = useTheme();
  const actions = [
    ...(member ? [] : [{ id: "project", title: "New project", image: "folder.badge.plus" }, { id: "task", title: "New task", image: "checklist" }]),
    ...(canRoutine ? [{ id: "routine", title: "New routine", image: "clock.arrow.circlepath" }, { id: "workflow", title: "New workflow", image: "point.3.connected.trianglepath.dotted" }] : []),
  ];
  if (!actions.length) return null;
  const run = (id: string) => {
    if (id === "project") router.push({ pathname: "/projects", params: { new: "1" } } as unknown as Href);
    else if (id === "task") openTask("new");
    else if (id === "routine") openRoutine("new");
    else if (id === "workflow") openWorkflow("new");
  };
  return (
    <MenuView title="New" actions={actions} onPressAction={({ nativeEvent }) => run(nativeEvent.event)}>
      <View accessible accessibilityRole="button" accessibilityLabel={member ? "New routine or workflow" : "New project, task, routine or workflow"} style={{ width: 44, height: 44, borderRadius: 22, backgroundColor: colors.accent, alignItems: "center", justifyContent: "center" }}>
        <Plus size={22} color={colors.onAccent} strokeWidth={2.2} />
      </View>
    </MenuView>
  );
}

const WorkContent = memo(function WorkContent({
  synced,
  allBots,
  chats,
  routines,
  allTasks,
  canToday,
  member,
}: {
  synced: boolean;
  allBots: Bot[];
  chats: ChatSummary[];
  routines: RoutineEntry[];
  allTasks: BotTask[] | undefined;
  canToday: boolean;
  member: boolean;
}) {
  const access = useWorkAccess();
  const bots = useMemo(() => new Map(allBots.filter((bot) => access(bot.id)?.view).map((bot) => [bot.id, bot])), [allBots, access]);
  const tasks = useMemo(() => (allTasks ?? []).filter((task) => {
    const viewer = access(task.id);
    return task.status !== "archived" && viewer && (task.sharedReview !== undefined || memberCanAccessTask(task, viewer.personId));
  }), [allTasks, access]);
  const needs = useNeeds(allTasks, bots, access);
  const projects = useCan("projects", "view");
  const sharedTasks = useCan("tasks", "view");
  const workflows = useCan("workflows", "view");
  if (!synced) return <Loading />;
  return (
    <>
      <NeedsYou needs={needs} />
      {member && (projects || workflows) && <Group>
        {projects && <Row title="Projects" subtitle="Checklists, chats and attached files" chevron onPress={() => router.push("/projects")} />}
        {sharedTasks && <Row title="Tasks" subtitle={tasks.length + " shared tasks"} chevron onPress={() => router.push("/work/tasks" as Href)} />}
        {workflows && <Row title="Workflows" chevron onPress={() => router.push("/work/routines?view=workflows" as Href)} />}
      </Group>}
      {!member && <ProjectShelf chats={chats} bots={bots} />}
      <TaskPart tasks={tasks} bots={bots} />
      {canToday && <RoutinePart routines={routines} />}
    </>
  );
});

export default function Work() {
  const ready = useTabReady();
  const rawSynced = useReady();
  const rawBots = useBots();
  const rawChats = useChats();
  const rawRoutines = useRoutines();
  const rawTasks = usePart("tasks");
  const canToday = useCan("routines", "view");
  const canCreateToday = useCan("routines", "create");
  const canActivity = useCan("chats", "view");
  const member = !!useMember();
  // Hold the last visible snapshot while another tab is active so background chat/task updates
  // don't re-render the hidden Work tab.
  const frozen = useFrozenWhenHidden({
    synced: rawSynced,
    allBots: rawBots,
    chats: rawChats,
    routines: rawRoutines,
    allTasks: rawTasks,
  });
  return (
    <TaskPage
      tab
      title="Work"
      actions={
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          {canActivity && <IconButton icon={ActivityIcon} label="Activity" variant="soft" size={44} onPress={() => router.push("/work/activity")} />}
          <NewMenu member={member} canRoutine={canCreateToday} />
        </View>
      }
    >
      {!ready ? (
        <Loading />
      ) : (
        <WorkContent
          synced={frozen.synced}
          allBots={frozen.allBots}
          chats={frozen.chats}
          routines={frozen.routines}
          allTasks={frozen.allTasks}
          canToday={canToday}
          member={member}
        />
      )}
    </TaskPage>
  );
}

const AUTOMATION_VIEWS: readonly { value: AutomationsView; label: string }[] = [
  { value: "routines", label: "Routines" },
  { value: "workflows", label: "Workflows" },
];

/** Every routine, Today panels that refresh themselves, and schedules made in a chat (the route `/work/routines`). */
export function RoutinesPage() {
  const defaultView = usePrefs((prefs) => prefs.automationsDefault) ?? "routines";
  const { view } = useLocalSearchParams<{ view?: string }>();
  const initial = view === "workflows" ? "workflows" : defaultView;
  const [picked, setFocus] = useState<AutomationsView>(initial);
  const touched = useRef(false);
  useEffect(() => {
    if (!touched.current) setFocus(initial);
  }, [initial]);
  const workflows = useWorkflows();
  const runs = useWorkflowRuns();
  const { colors } = useTheme();
  const synced = useReady();
  const allBots = useBots();
  const chats = useChats();
  const routines = useRoutines();
  const routinesOn = useCan("routines", "view");
  const workflowsOn = useCan("workflows", "view");
  const focus = !routinesOn ? "workflows" : !workflowsOn ? "routines" : picked;
  const canCreate = useCan("workflows", "create");
  const canSchedule = useCan("routines", "create");
  const bots = useMemo(() => new Map(allBots.map((bot) => [bot.id, bot])), [allBots]);
  const switchFocus = (next: AutomationsView) => {
    touched.current = true;
    setFocus(next);
  };
  const pickDefault = (next: AutomationsView) => {
    touched.current = true;
    haptic.select();
    setPrefs({ automationsDefault: next });
    setFocus(next);
    showToast(next === "workflows" ? "Opens on Workflows by default" : "Opens on Routines by default");
  };
  return (
    <Page title={
      <HoldMenu
        title="Open by default"
        actions={[
          { id: "routines", title: "Routines", image: "clock.arrow.circlepath", state: defaultView === "routines" ? "on" : "off" },
          { id: "workflows", title: "Workflows", image: "point.3.connected.trianglepath.dotted", state: defaultView === "workflows" ? "on" : "off" },
        ]}
        onPressAction={({ nativeEvent }) => pickDefault(nativeEvent.event === "workflows" ? "workflows" : "routines")}
        style={{ alignSelf: "flex-start", maxWidth: "100%", marginBottom: 3 }}
      >
        <LiquidSegmented
          options={AUTOMATION_VIEWS.filter((v) => v.value === "routines" ? routinesOn : workflowsOn)}
          value={focus}
          onChange={switchFocus}
          size="lg"
          accessibilityLabel="Automations"
          accessibilityHint="Hold to choose which view opens by default"
        />
      </HoldMenu>
    } actions={
      <MenuView title="New automation" actions={[
        { id: "routine", title: "New routine", image: "clock.arrow.circlepath", attributes: { disabled: !canSchedule } },
        { id: "workflow", title: "New workflow", image: "point.3.connected.trianglepath.dotted", attributes: { disabled: !canCreate } },
      ]} onPressAction={({ nativeEvent }) => {
        if (canSchedule && nativeEvent.event === "routine") openRoutine("new");
        if (canCreate && nativeEvent.event === "workflow") openWorkflow("new");
      }}>
        <View accessible accessibilityRole="button" accessibilityLabel="New automation"><Glass style={{ width: 44, height: 44, borderRadius: 22, alignItems: "center", justifyContent: "center" }}><Plus size={22} color={colors.ink} /></Glass></View>
      </MenuView>
    }>
      {!synced ? <Loading /> : focus === "routines" ? <Routines routines={routines} chats={chats} bots={bots} /> : workflows.length ? (
        <Group>{workflows.map(workflow => <WorkflowRow key={workflow.id} workflow={workflow} latestRun={runs.find(run => run.workflowId === workflow.id)} />)}</Group>
      ) : <EmptyState art={<Mascot size={104} state="planning" />} title="No workflows yet" action={canCreate ? "New workflow" : undefined} onAction={canCreate ? () => openWorkflow("new") : undefined} />}
    </Page>
  );
}
