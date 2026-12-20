// Studio opens on the project's plan. The full lists and editors remain pushed pages.
import { MenuView } from "@react-native-menu/menu";
import { router, Stack, useIsFocused, useLocalSearchParams } from "expo-router";
import {
  Check,
  CheckSquare,
  Ellipsis,
  FileText,
  FolderOpen,
  GitCompareArrows,
  Layers,
  LayoutGrid,
  MessagesSquare,
  Paperclip,
  Plus,
  Sparkles,
  SquarePen,
  Users,
  Zap,
} from "lucide-react-native";
import { Fragment, useEffect, useMemo, useState } from "react";
import { Alert, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { ArtifactRow } from "@/features/artifacts/ArtifactBits";
import { openChat } from "@/features/chat/navigate";
import { useSpaces, useSpacesOn } from "@/features/spaces/data";
import { STATUS_LABEL } from "@/features/work/bits";
import { actorDisplayName, buildEpicRollups, effectiveAssignee, effectiveOrchestrator } from "@/features/work/taskViews";
import type { Artifact, Bot, BotTask, ChatSummary, Project, ProjectColor } from "@/link/types";
import { useBots, useCan, useCapability, useChats, useHostCapability, useHostMember, useMember, useOnline, usePart } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { usePrefs } from "@/state/prefs";
import { useApp } from "@/state/store";
import { ago } from "@/state/time";
import { parseScopedId } from "@/state/unified";
import {
  Badge,
  BotAvatar,
  Button,
  EmptyState,
  Field,
  Group,
  IconButton,
  IconTile,
  Label,
  Loading,
  Page,
  Row,
  space,
  T,
  Tap,
  TwoUp,
  useShape,
  useTheme,
} from "@/ui";
import { PROJECT_COLORS, projectColor } from "./colors";
import { buildProjectIndex, chatActiveStatus, type ProjectIndexKey, type ProjectIndexRow } from "./logic";
import { NOTEBOOK_CAPABILITY } from "../../../../desktop/src/shared/projectNotebook";
import { ProjectNotebook } from "./ProjectNotebook";
import { PROJECT_CHAT } from "./projectChat";
import { ProjectFactory } from "./ProjectFactory";
import { studioCrew, studioWork } from "./studio";
import { useProjectLive } from "./useProjectLive";
import { StudioChat, StudioHeader, StudioTabs, type StudioView } from "./StudioHeader";
import { StudioPages } from "./StudioPages";
import { StudioPlan } from "./StudioPlan";

export default function ProjectPage() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const project = useApp((state) => state.parts.projects?.find((item) => item.id === id));
  const synced = useApp((state) => state.synced);
  const member = useMember();
  if (!project || member) {
    return (
      <Page>
        {synced ? <EmptyState title={member ? "Only the owner can manage projects" : "This project is gone"} action="Go back" onAction={() => router.back()} /> : <Loading />}
      </Page>
    );
  }
  return <ProjectIndex key={project.id} project={project} />;
}

export function BarButton({ title, onPress }: { title: string; onPress: () => void }) {
  return (
    <Tap
      onPress={onPress}
      feel="select"
      accessibilityLabel={title}
      style={{ minWidth: 44, height: 44, paddingHorizontal: 6, alignItems: "center", justifyContent: "center" }}
    >
      <T variant="headline" color="accentText">
        {title}
      </T>
    </Tap>
  );
}

function removeProject(project: Project, close = () => router.back()) {
  Alert.alert("Delete " + project.name + "?", "Its chats are kept.", [
    { text: "Cancel", style: "cancel" },
    {
      text: "Delete",
      style: "destructive",
      onPress: () => {
        close();
        void attempt(api.removeProject(project.id), "Project deleted");
      },
    },
  ]);
}

function EditProject({ project, onDone }: { project: Project; onDone: () => void }) {
  const theme = useTheme();
  const { colors } = theme;
  const [name, setName] = useState(project.name);
  const [description, setDescription] = useState(project.description ?? "");
  const [color, setColor] = useState<ProjectColor>(project.color ?? "gray");
  const [busy, setBusy] = useState(false);
  const save = async () => {
    if (!name.trim()) return;
    setBusy(true);
    const ok = await attempt(
      api.updateProject(project.id, { name: name.trim(), description: description.trim(), color }).then(() => true),
      "Saved",
    );
    setBusy(false);
    if (ok) onDone();
  };
  return (
    <View style={{ gap: space.lg }}>
      <Field label="Name" value={name} onChangeText={setName} maxLength={80} autoFocus returnKeyType="next" />
      <Field label="Description" placeholder="What it's about" value={description} onChangeText={setDescription} maxLength={200} />
      <View>
        <Label>Color</Label>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }} accessibilityRole="radiogroup">
          {PROJECT_COLORS.map((option) => {
            const on = option.value === color;
            const fill = projectColor(option.value, theme);
            return (
              <Tap
                key={option.value}
                onPress={() => setColor(option.value)}
                feel="select"
                sink={0.9}
                accessibilityRole="radio"
                accessibilityLabel={option.label}
                accessibilityState={{ selected: on }}
                style={{
                  width: 44,
                  height: 44,
                  borderRadius: 22,
                  alignItems: "center",
                  justifyContent: "center",
                  borderWidth: 2,
                  borderColor: on ? colors.ink : "transparent",
                }}
              >
                <View style={{ width: 32, height: 32, borderRadius: 16, backgroundColor: fill, alignItems: "center", justifyContent: "center" }}>
                  {on && <Check size={16} color={colors.onPrimary} strokeWidth={3} />}
                </View>
              </Tap>
            );
          })}
        </View>
      </View>
      <Button title="Save" wide onPress={() => void save()} loading={busy} disabled={!name.trim()} />
    </View>
  );
}

function IndexRow({
  row,
  onPress,
}: {
  row: ProjectIndexRow;
  onPress: () => void;
}) {
  const { colors } = useTheme();
  const tileSpec: Record<ProjectIndexKey, { icon: typeof Zap; color: string }> = {
    jobs: { icon: Zap, color: colors.warning },
    todos: { icon: CheckSquare, color: colors.success },
    chats: { icon: MessagesSquare, color: colors.accent },
    artifacts: { icon: Paperclip, color: colors.warning },
    spaces: { icon: LayoutGrid, color: colors.info },
    changes: { icon: GitCompareArrows, color: colors.ink2 },
    access: { icon: Users, color: colors.muted },
    folders: { icon: FolderOpen, color: colors.muted },
    coordinator: { icon: Sparkles, color: colors.accent },
    brief: { icon: FileText, color: colors.info },
  };
  const spec = tileSpec[row.key];
  return (
    <Row
      leading={<IconTile icon={spec.icon} color={spec.color} size={36} />}
      title={row.title}
      subtitle={row.subtitle}
      value={row.badge ? undefined : row.count !== undefined ? String(row.count) : undefined}
      trailing={row.badge ? <Badge label={row.badge.label} tone={row.badge.tone} /> : undefined}
      chevron
      onPress={onPress}
    />
  );
}

export function ProjectIndex({ project, onClose }: { project: Project; onClose?: () => void }) {
  const shape = useShape();
  const wide = !onClose && shape.wide && !shape.margins?.marginRight;
  const Columns = onClose ? Fragment : TwoUp;
  const hasBackdrop = usePrefs((prefs) => prefs.backdrop !== "clean");
  const [editing, setEditing] = useState(false);
  const [chosen, setView] = useState<StudioView>("Plan");
  const [dockHeight, setDockHeight] = useState(54);
  const insets = useSafeAreaInsets();
  const bottom = onClose ? space.md : Math.max(space.md, insets.bottom);
  const synced = useApp((state) => state.synced);
  const focused = useIsFocused();

  const online = useOnline();
  const member = useMember();
  const canChat = useCan("agents", "chat");
  const jobsOn = useCapability("project-jobs-v1") && !member;
  const artifactsOn = useCapability("project-artifacts-v1") && !member;
  const cloneOn = useCapability("project-clone-v1");
  // A project's own chat ("project-chat-v1"): the owner's, as on the computer.
  const chatOn = useCapability(PROJECT_CHAT) && !member && canChat;
  // A project's Coordinator ("project-coordinator-v1"): its Brief and setting, and work starts from the project chat.
  const coordinatorOn = useCapability("project-coordinator-v1") && !member && chatOn;
  const spacesOn = useSpacesOn();
  // The Notebook ("project-notebook-v1") is the owner's, on the computer that keeps the project.
  const primaryHost = useApp((state) => state.pairing?.serverId ?? null);
  const projectHost = parseScopedId(project.id)?.hostId ?? primaryHost;
  const notebookHost = useHostCapability(NOTEBOOK_CAPABILITY, projectHost);
  const notebookMember = useHostMember(projectHost);
  const notebookOn = notebookHost && !notebookMember && !member;
  const view: StudioView = chosen === "Notebook" && !notebookOn ? "Plan" : chosen;

  const chats = useChats();
  const live = useProjectLive(usePart("live"));
  const bots = useBots();
  const allTasks = usePart("tasks");
  const settings = usePart("settings");
  const todays = usePart("panels");
  const everywhere = usePart("projectPanels");
  const spaces = useSpaces();
  const work = useMemo(
    () => studioWork(project, chats, allTasks ?? [], canChat ? live?.requests ?? [] : [], chatOn),
    [project, chats, allTasks, canChat, live?.requests, chatOn],
  );
  const crew = useMemo(() => studioCrew(project, bots, settings, work), [project, bots, settings, work]);

  const readFiles = focused && online && synced && !member && !editing && view === "Files";
  const [artifacts, setArtifacts] = useState<Artifact[]>();
  const artifactIds = (project.artifacts ?? []).join(" ");
  const artifactRevision = useApp((state) => readFiles ? state.parts.revs?.artifacts : undefined);
  useEffect(() => {
    setArtifacts(undefined);
    if (!artifactsOn || !readFiles || !artifactIds) return;
    let active = true;
    void attempt(api.projectArtifacts(project.id)).then((answer) => {
      if (active && answer) setArtifacts(answer.items);
    });
    return () => {
      active = false;
    };
  }, [artifactsOn, readFiles, project.id, artifactIds, artifactRevision]);

  const [gitState, setGitState] = useState<{ repo: boolean; changed: number }>();
  useEffect(() => {
    setGitState(undefined);
    if (!project.folder || !readFiles) return;
    let active = true;
    void attempt(api.projectChanges(project.id)).then((res) => {
      if (active && res) setGitState({ repo: res.repo, changed: res.files.length });
    });
    return () => {
      active = false;
    };
  }, [readFiles, project.id, project.folder]);

  const panels = useMemo(
    () => (spacesOn && everywhere ? everywhere : todays) ?? [],
    [spacesOn, everywhere, todays],
  );

  const index = useMemo(
    () =>
      buildProjectIndex({
        project,
        chats: work.threads,
        live,
        bots,
        settings,
        artifacts,
        spaces,
        panels,
        changedFiles: gitState?.changed,
        features: {
          jobs: jobsOn,
          projectChat: chatOn,
          coordinator: coordinatorOn,
          artifacts: artifactsOn,
          spaces: spacesOn,
          changes: gitState?.repo ?? !!project.folder,
        },
      }),
    [project, work.threads, live, bots, settings, artifacts, spaces, panels, gitState, jobsOn, chatOn, coordinatorOn, artifactsOn, spacesOn],
  );

  const openSubpage = (key: ProjectIndexKey) => {
    const routeByKey = {
      changes: "/chat/changes",
      jobs: "/projects/[id]/jobs",
      todos: "/projects/[id]/todos",
      chats: "/projects/[id]/chats",
      artifacts: "/projects/[id]/artifacts",
      spaces: "/projects/[id]/spaces",
      access: "/projects/[id]/access",
      folders: "/projects/[id]/folders",
      coordinator: "/projects/[id]/coordinator",
      brief: "/projects/[id]/brief",
    } as const satisfies Record<ProjectIndexKey, string>;
    router.push({ pathname: routeByKey[key], params: { id: project.id } });
  };

  const menuActions = [
    { id: "edit", title: "Edit project", image: "pencil" },
    ...index.settings.map((row) => ({ id: row.key, title: row.title, subtitle: row.subtitle })),
    ...(cloneOn ? [{ id: "clone", title: "Clone repository", image: "arrow.down.circle" }] : []),
    { id: "delete", title: "Delete project", image: "trash", attributes: { destructive: true } },
  ];

  const indexRow = (row: ProjectIndexRow) => <IndexRow key={row.key} row={row} onPress={() => openSubpage(row.key)} />;
  const recent = view === "Threads" ? work.threads.slice(0, 4) : work.threads.slice(0, 1);
  const dock = !editing && canChat && !member;

  const tabs = <StudioTabs view={view} select={setView} notebook={notebookOn} />;
  const actions = editing ? (
    <BarButton title="Cancel" onPress={() => setEditing(false)} />
  ) : !synced || member ? null : (
    <MenuView
      title={project.name}
      actions={menuActions}
      onPressAction={({ nativeEvent }) => {
        const action = nativeEvent.event;
        const setting = index.settings.find((row) => row.key === action);
        if (setting) openSubpage(setting.key);
        else if (action === "edit") setEditing(true);
        else if (action === "clone") {
          router.push({ pathname: "/projects/[id]/folders", params: { id: project.id, clone: "1" } });
        } else if (action === "delete") removeProject(project, onClose);
      }}
    >
      <IconButton icon={Ellipsis} label="Project actions" size={44} variant={hasBackdrop ? "glass" : "soft"} />
    </MenuView>
  );
  const pinned = onClose ? (
    <View style={{ flexDirection: "row", alignItems: "center" }}>
      <View style={{ flex: 1, minWidth: 0 }}>{!editing && tabs}</View>
      {actions}
    </View>
  ) : !editing && !wide && tabs;
  return (
    <Page
      pinned={pinned}
      quietLink={!!onClose}
      viewKey={editing ? "edit" : view}
      keyboard={editing || view === "Notebook"}
      contentStyle={!editing && { gap: space.sm, paddingBottom: bottom + space.xl + (dock ? dockHeight : 0) }}
      footer={dock && <StudioChat embedded={!!onClose} project={project} crew={crew} chatOn={chatOn} bottom={bottom} synced={synced} onHeight={setDockHeight} />}
    >
      {!onClose && <Stack.Screen options={{ headerTitle: editing ? "Edit project" : "Project", headerRight: () => actions }} />}

      {editing ? (
        <EditProject project={project} onDone={() => setEditing(false)} />
      ) : (
        <Columns>
          <StudioHeader project={project} crew={crew} onCrew={() => openSubpage("access")} onFolders={() => openSubpage("folders")} />
          <View style={{ gap: space.md }}>
            {wide && tabs}
            {view === "Plan" && (
              <>
                <StudioPlan project={project} bots={bots} waiting={work.waiting} tasks={work.tasks} synced={synced} onTodos={() => openSubpage("todos")} />
                {coordinatorOn && <Group flat>{index.work.filter((row) => row.key === "brief").map(indexRow)}</Group>}
              </>
            )}
            {view === "Threads" && (
              <>
                {chatOn && <Button title="New thread" icon={SquarePen} variant="secondary" onPress={() => router.push({ pathname: "/chat/new", params: { project: project.id } })} />}
                {!chatOn && jobsOn && <Button title="Start job" icon={Zap} variant="secondary" onPress={() => openSubpage("jobs")} />}
                <Group inset={64}>{index.work.filter((row) => row.key === "chats" || row.key === "jobs").map(indexRow)}</Group>
              </>
            )}
            {(view === "Plan" || view === "Threads") && recent.length > 0 && (
              <View>
                <Label>{view === "Plan" ? "Pick up where you left off" : "Recent threads"}</Label>
                <Group flat inset={64}>
                  {recent.map((chat) => {
                    const bot = bots.find((b) => b.id === chat.botId);
                    const status = chatActiveStatus(live, chat.id);
                    return (
                      <Row
                        key={chat.id}
                        leading={<BotAvatar bot={bot ?? { id: chat.botId }} size={36} still />}
                        title={chat.title || bot?.name || "Chat"}
                        subtitle={[status === "needs-you" ? "Needs you" : status ? "Working" : undefined, bot?.name, ago(chat.time)].filter(Boolean).join(" · ")}
                        chevron onPress={() => openChat(chat.id)}
                      />
                    );
                  })}
                </Group>
              </View>
            )}
            {view === "Tasks" && !member && <StudioTasks project={project} tasks={work.tasks} bots={bots} allTasks={allTasks ?? []} />}
            {view === "Notebook" && <ProjectNotebook key={JSON.stringify([projectHost, project.id])} project={project} bots={bots} active={focused && online && synced} />}
            {view === "Files" && (
              <>
                <Group inset={64}>
                  {index.files.map(indexRow)}
                  {index.settings.filter((row) => row.key === "folders").map(indexRow)}
                </Group>
                {!!artifacts?.length && (
                  <View>
                    <Label>Recent artifacts</Label>
                    <Group flat inset={68}>{artifacts.slice(0, 4).map((artifact) => <ArtifactRow key={artifact.id} artifact={artifact} />)}</Group>
                  </View>
                )}
              </>
            )}
            {view === "Activity" && <StudioActivity visible={work.visible} bots={bots} />}
          </View>
        </Columns>
      )}
    </Page>
  );
}

function StudioTasks({ project, tasks, bots, allTasks }: { project: Project; tasks: BotTask[]; bots: Bot[]; allTasks: BotTask[] }) {
  const { colors } = useTheme();
  const factoryOn = useCapability("task-factory-v1");
  const people = usePart("team")?.people ?? [];
  const workers = tasks.filter((task) => task.kind !== "epic");
  const epics = buildEpicRollups(allTasks, tasks.filter((task) => task.kind === "epic"));
  const counts = new Map(epics.map((row) => [row.epic.id, row.counts]));
  return (
    <View style={{ gap: space.md }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
        <Button title="Task" accessibilityLabel="New task" icon={Plus} variant="secondary" size="sm" onPress={() => router.push({ pathname: "/task/[id]", params: { id: "new", kind: "task", projectId: project.id } })} />
        <Button title="Epic" accessibilityLabel="New epic" icon={Plus} variant="secondary" size="sm" onPress={() => router.push({ pathname: "/task/[id]", params: { id: "new", kind: "epic", projectId: project.id } })} />
        <Button title="Board" variant="ghost" size="sm" onPress={() => router.push({ pathname: "/work/tasks", params: { project: project.id, view: "board" } })} />
      </View>
      {!tasks.length && <T variant="subhead" color="muted">No tasks or epics in this project yet.</T>}
      <StudioPages items={tasks} size={6}>
        {(page) => (
          <Group flat inset={64}>
            {page.map((task) => {
              const count = counts.get(task.id);
              const actor = count ? effectiveOrchestrator(task) : effectiveAssignee(task);
              const who = actorDisplayName(actor, bots, people);
              const progress = count ? `Epic · ${count.done}/${count.total} done` : undefined;
              return (
                <Row
                  key={task.id} title={task.title} titleLines={2}
                  leading={<IconTile icon={count ? Layers : CheckSquare} size={36} color={task.status === "done" ? colors.success : colors.accent} />}
                  subtitle={[progress, STATUS_LABEL[task.status], who].filter(Boolean).join(" · ")} subtitleLines={2}
                  chevron onPress={() => router.push({ pathname: "/task/[id]", params: { id: task.id } })}
                />
              );
            })}
          </Group>
        )}
      </StudioPages>
      {factoryOn && workers.length > 0 && <ProjectFactory project={project} tasks={workers} />}
    </View>
  );
}

function StudioActivity({ visible, bots }: { visible: Map<string, ChatSummary>; bots: Bot[] }) {
  const runs = usePart("runs")?.filter((run) => visible.has(run.chatId)) ?? [];
  if (!runs.length) return <T variant="subhead" color="muted">No recent runs in this project.</T>;
  return (
    <View>
      <Label>Recent activity</Label>
      <StudioPages items={runs} size={8}>
        {(page) => (
          <Group flat inset={64}>
            {page.map((run) => {
              const chat = visible.get(run.chatId);
              const bot = bots.find((item) => item.id === chat?.botId);
              return (
                <Row
                  key={run.id} title={run.title || chat?.title || "Run"}
                  leading={<BotAvatar bot={bot ?? { id: chat?.botId }} size={36} still />}
                  subtitle={[run.status === "Needs you" ? "Failed" : run.status, bot?.name, ago(run.time)].filter(Boolean).join(" · ")}
                  chevron onPress={() => openChat(run.chatId)}
                />
              );
            })}
          </Group>
        )}
      </StudioPages>
    </View>
  );
}
