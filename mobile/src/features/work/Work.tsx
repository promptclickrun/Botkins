// The Work tab: decisions and updates, tasks under three chips (Active, Later, Done),
// scheduled routines and project cards. Each part has "See all": Projects (`/projects`),
// Tasks (`/work/tasks`, TasksPage.tsx) and Flows (`/work/routines`). Members can open tasks they
// have a role on, but don't get project or task creation, or the owner's task shortcuts.
import { type Href, router } from "expo-router";
import { MenuView } from "@react-native-menu/menu";
import { Activity as ActivityIcon, CircleDashed, FolderClosed, Plus } from "lucide-react-native";
import { type ComponentProps, type ComponentRef, createContext, memo, useContext, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { ScrollView, StyleSheet, Switch, useWindowDimensions, View } from "react-native";
import { openChat } from "@/features/chat/navigate";
import { type AccessFor, type Waiting, decisionFingerprint, waitingItems } from "@/features/home/briefActivity";
import { InboxUpdates, NeedsYou } from "@/features/home/InboxUpdates";
import { useInboxDay } from "@/state/useInboxDay";
import { useWorkAccess } from "@/features/home/useWorkAccess";
import { FaceScroll } from "@/features/bots/FaceScroll";
import { projectColor } from "@/features/projects/colors";
import type { Bot, BotTask, ChatSummary, Project } from "@/link/types";
import { type RoutineEntry, useBots, useCan, useChats, useMember, useOwnsRoutine, usePart, useRoutines, useWorkflowRuns, useWorkflows, useReady } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { usePrefs } from "@/state/prefs";
import { routeForPendingRequest } from "@/state/pushRouting";
import { useApp } from "@/state/store";
import { ago, clockTime, upcoming } from "@/state/time";
import { hostOfId } from "@/state/unified";
import { memberCanAccessTask } from "../../../link-host/task-roles.mjs";
import { BotAvatar, Button, Chip, Group, haptic, IconButton, IconTile, Label, Loading, Page, radius, Row, Skeleton, space, switchColors, T, Tap, tint, useFrozenWhenHidden, useTabReady, useTheme } from "@/ui";
import type { PageProps } from "@/ui/Screen";
import { routineName, SplitRow, taskSubtitle } from "./bits";
import { dayWord, projectProgress, taskCounts, tasksIn, type TaskView, upNext } from "./overview";
import { findPipeline, stageChip } from "./pipelines";
import { effectiveAssignee } from "./taskViews";

export const openTask = (id: string) => router.push({ pathname: "/task/[id]", params: { id } });
/** A task shared with a member for review opens where its review is (TeamWork.tsx). */
export const openAnyTask = (task: Pick<BotTask, "id" | "projectId" | "sharedReview">) =>
  task.sharedReview ? router.push({ pathname: "/work/tasks", params: { projectId: task.projectId, taskId: task.id } } as Href) : openTask(task.id);
const openRoutine = (id: string) => router.push({ pathname: "/routine/[id]", params: { id } });
const openWorkflow = (id: string, runId?: string) => router.push({ pathname: "/workflow/[id]", params: { id, ...(runId && { runId }) } });
export const openProject = (id: string) => router.push({ pathname: "/projects/[id]", params: { id } });

// Needs you

export type Need = { key: string; item: Waiting; dismissed: boolean; bot?: Bot; chatId?: string; workflow?: boolean; title: string; caption: string; onPress: () => void };

// Tasks

// These pages use a ScrollView. Only working avatars need visibility checks.
const TaskViewport = createContext<Set<() => void> | null>(null);

function TaskPage(props: PageProps) {
  const [checks] = useState(() => new Set<() => void>());
  const check = useCallback(() => checks.forEach((measure) => measure()), [checks]);
  return (
    <TaskViewport.Provider value={checks}>
      <Page {...props} onViewportChange={check} />
    </TaskViewport.Provider>
  );
}

/** The same for a Face page's scroller. */
export function TaskScroll(props: Omit<ComponentProps<typeof FaceScroll>, "onViewportChange">) {
  const [checks] = useState(() => new Set<() => void>());
  const check = useCallback(() => checks.forEach((measure) => measure()), [checks]);
  return <TaskViewport.Provider value={checks}><FaceScroll {...props} onViewportChange={check} /></TaskViewport.Provider>;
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
  detail,
}: {
  task: BotTask;
  bot?: Bot;
  reviewer?: Bot;
  projectName?: string;
  epicTitle?: string;
  orchestrator?: Bot;
  detail?: string;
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
  const subtitle = detail
    ? [chip?.label, detail].filter(Boolean).join(" · ")
    : taskSubtitle(task, bot, reviewer, { projectName, epicTitle, orchestrator, ...(chip && { stage: chip.label }) });

  const [busy, setBusy] = useState(false);
  const assignee = effectiveAssignee(task);
  const waiting = task.status === "later" || task.status === "ready";
  const label = task.status === "review" ? "Review"
    : task.status === "done" ? "Reopen"
    : waiting && assignee?.kind === "bot" ? "Start"
    : waiting && !assignee ? "Assign"
    : task.status === "blocked" ? "Open"
    : undefined;
  const act = async () => {
    if (busy || !editable) return;
    if (label !== "Start" && label !== "Reopen") return openTask(task.id);
    setBusy(true);
    try {
      if (label === "Start") await attempt(api.startTask(task.id), "Started");
      else await attempt(api.moveTask(task.id, "ready"), "Reopened");
    } finally {
      setBusy(false);
    }
  };
  const action = editable && label ? (
    <Button
      title={label} variant="ghost" size="sm" loading={busy}
      style={{ borderColor: colors.lineStrong, borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.pill }}
      onPress={() => void act()} accessibilityLabel={label + " " + task.title}
    />
  ) : undefined;
  return (
    <SplitRow
      leading={bot ? (
        task.status === "working" && !detail
          ? <WorkingFace bot={bot} />
          : <BotAvatar bot={bot} size={40} state={task.status === "working" ? "working" : "idle"} still />
      ) : <IconTile icon={CircleDashed} color={colors.faint} size={40} />}
      title={task.title}
      titleLines={2}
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
            <Group flat flush>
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
      <PartHead title="Flows" more="See all" onMore={() => router.push("/work/routines" as Href)} />
      <Group inset={space.lg}>
        {next.length ? (
          next.map((routine) => <UpNextRow key={routine.id} routine={routine} />)
        ) : (
          <Row
            title={routines.length ? "Nothing scheduled" : "No flows yet"}
            chevron={!!routines.length || canCreate}
            onPress={routines.length ? () => router.push("/work/routines" as Href) : canCreate ? () => openRoutine("new") : undefined}
          />
        )}
      </Group>
    </View>
  );
}

/** The tasks this person may open. Undefined until the computer has sent them. */
const ownTasks = (tasks: BotTask[] | undefined, access: AccessFor) => tasks?.filter((task) => {
  const viewer = access(task.id);
  return task.status !== "archived" && viewer && (task.sharedReview !== undefined || memberCanAccessTask(task, viewer.personId));
});
export function useOwnTasks() {
  const tasks = usePart("tasks");
  const access = useWorkAccess();
  return useMemo(() => ownTasks(tasks, access), [tasks, access]);
}

/** Open a decision by request ID, not just chat ID. Node jobs retain their own approval flow. */
export function useNeeds(tasks: BotTask[] | undefined, bots: Map<string, Bot>, access: AccessFor, openThread = openChat): Need[] {
  const day = useInboxDay();
  const dismissed = usePrefs(state => state.inboxDismissed);
  const requests = useFrozenWhenHidden(useApp((state) => state.parts.live?.requests));
  const chats = useFrozenWhenHidden(useChats());
  const workflowRuns = useFrozenWhenHidden(useWorkflowRuns());
  return useMemo(() => {
    const items = waitingItems({ live: requests && { requests }, tasks, chats, workflowRuns }, access, day);
    const hidden = new Set(dismissed?.day === day ? dismissed.refs : []);
    return items.map((item): Need => {
      const key = decisionFingerprint(item);
      const row = { key, item, dismissed: hidden.has(key) };
      if ("action" in item) {
        const { action, chat, summary } = item;
        return { ...row, chatId: chat.id, bot: bots.get(chat.botId), title: summary,
          caption: [chat.title, chat.hostName].filter(Boolean).join(" · "),
          onPress: () => openThread(chat.id, action.at === undefined ? undefined : { at: String(action.at) }) };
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
          ...row, chatId: request.chatId, bot, title: request.title, caption,
          onPress: () => router.push(target),
        };
      }
      if ("run" in item) {
        const { run, label } = item;
        return { ...row, workflow: true, title: run.workflowName, caption: [run.hostName, "Approval needed", label, ago(run.startedAt)].filter(Boolean).join(" · "), onPress: () => openWorkflow(run.workflowId, run.id) };
      }
      const { task } = item;
      const bot = task.botId ? bots.get(task.botId) : undefined;
      const caption = [bot?.name, task.hostName, task.status === "blocked" ? "Blocked" : item.summary].filter(Boolean).join(" · ");
      return { ...row, bot, title: task.title, caption, onPress: () => openAnyTask(task) };
    });
  }, [requests, workflowRuns, tasks, chats, bots, access, day, openThread, dismissed]);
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
  const tasks = useMemo(() => ownTasks(allTasks, access) ?? [], [allTasks, access]);
  const needs = useNeeds(allTasks, bots, access);
  const primary = useApp(state => state.pairing?.serverId ?? state.parts.meta?.serverId ?? "");
  const projects = useCan("projects", "view");
  const sharedTasks = useCan("tasks", "view");
  const workflows = useCan("workflows", "view");
  if (!synced) return <Loading />;
  return (
    <>
      <NeedsYou key={primary} needs={needs} />
      <InboxUpdates chats={chats} tasks={allTasks} access={access} bots={bots} />
      {member && (projects || workflows) && <Group>
        {projects && <Row title="Projects" subtitle="Checklists, chats and attached files" chevron onPress={() => router.push("/projects")} />}
        {sharedTasks && <Row title="Tasks" subtitle={tasks.length + " shared tasks"} chevron onPress={() => router.push("/work/tasks" as Href)} />}
        {workflows && <Row title="Flows" chevron onPress={() => router.push("/work/routines" as Href)} />}
      </Group>}
      <TaskPart tasks={tasks} bots={bots} />
      {canToday && <RoutinePart routines={routines} />}
      {!member && <ProjectShelf chats={chats} bots={bots} />}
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
      destination
      keyboard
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
