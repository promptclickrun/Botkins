// What a channel's project holds, a tab at a time, for its owner. Full lists and editors are pages of their own
// (src/app/projects/[id]); here is what is recent and the way to the rest.
import { router } from "expo-router";
import {
  BookOpen, Check, CheckSquare, ChevronDown, ChevronUp, FileText, FolderOpen, GitBranchPlus, GitCompareArrows, Layers, LayoutGrid,
  MessagesSquare, Paperclip, Plus, Sparkles, SquarePen, Trash2, Users, Zap,
} from "lucide-react-native";
import { useEffect, useMemo, useState } from "react";
import { Alert, View } from "react-native";
import { ArtifactRow } from "@/features/artifacts/ArtifactBits";
import { openChat } from "@/features/chat/navigate";
import { useFaceAttention } from "@/features/face/useFaceAttention";
import { leaveFacePage } from "@/features/face/FacePage";
import { PROJECT_COLORS, projectColor } from "@/features/projects/colors";
import { buildProjectIndex, chatActiveStatus, type ProjectIndexKey, type ProjectIndexRow } from "@/features/projects/logic";
import { ProjectFactory } from "@/features/projects/ProjectFactory";
import { ProjectNotebook } from "@/features/projects/ProjectNotebook";
import { useProjectLive } from "@/features/projects/useProjectLive";
import { useSpaces, useSpacesOn } from "@/features/spaces/data";
import { STATUS_LABEL } from "@/features/work/bits";
import { actorDisplayName, buildEpicRollups, effectiveAssignee, effectiveOrchestrator } from "@/features/work/taskViews";
import type { Artifact, Bot, BotTask, ChatSummary, Project } from "@/link/types";
import { useBots, useCan, useCapability, useChats, useHostCapability, usePart } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { useApp } from "@/state/store";
import { ago } from "@/state/time";
import { Badge, BotAvatar, Button, Group, IconTile, Row, space, Tap, TwoUp, useTheme } from "@/ui";
import type { ChannelView } from "../../../../desktop/src/shared/channel";
import { NOTEBOOK_CAPABILITY } from "../../../../desktop/src/shared/projectNotebook";
import { Quiet, Section } from "./bits";
import { ChannelHistory } from "./ChannelGoals";
import type { ChannelTab } from "./ChannelPage";
import { ChannelRepo } from "./ChannelRepo";
import { Pages } from "./Pages";
import { UpNext } from "./UpNext";
import { channelDecisions, channelWork } from "./work";

type SharedProps = {
  channel: ChannelView; project: Project; tab: Exclude<ChannelTab, "about">; host: string | null;
  /** The computer keeps shared work in channels ("channel-work-v1"). */
  shared: boolean;
  chatOn: boolean;
  /** On screen, online and synced: reads wait for it. */
  live: boolean;
  lead?: string;
  /** The channel's conversation is a topic channel, which outlives its shared work. */
  keepsChat: boolean;
};

const ICONS: Record<ProjectIndexKey, typeof Zap> = {
  jobs: Zap, todos: CheckSquare, chats: MessagesSquare, artifacts: Paperclip, spaces: LayoutGrid, changes: GitCompareArrows,
  access: Users, folders: FolderOpen, coordinator: Sparkles, brief: FileText,
};
const ROUTES = {
  changes: "/chat/changes", jobs: "/projects/[id]/jobs", todos: "/projects/[id]/todos", chats: "/projects/[id]/chats", artifacts: "/projects/[id]/artifacts",
  spaces: "/projects/[id]/spaces", access: "/projects/[id]/access", folders: "/projects/[id]/folders", coordinator: "/projects/[id]/coordinator", brief: "/projects/[id]/brief",
} as const satisfies Record<ProjectIndexKey, string>;

export function ChannelShared({ channel, project, tab, host, shared, chatOn, live: active, lead, keepsChat }: SharedProps) {
  const { colors } = useTheme();
  const synced = useApp((state) => state.synced);
  const canChat = useCan("agents", "chat");
  const canWiki = useCan("wiki", "view");
  const jobsOn = useCapability("project-jobs-v1");
  const artifactsOn = useCapability("project-artifacts-v1");
  const cloneOn = useCapability("project-clone-v1");
  // The Lead's Brief and settings ("project-coordinator-v1"); work then starts from the channel's chat.
  const coordinatorOn = useCapability("project-coordinator-v1") && chatOn;
  const notebookOn = useHostCapability(NOTEBOOK_CAPABILITY, host);
  const spacesOn = useSpacesOn();
  const chats = useChats();
  const live = useProjectLive(usePart("live"));
  const bots = useBots();
  const allTasks = usePart("tasks");
  const settings = usePart("settings");
  const todays = usePart("panels");
  const everywhere = usePart("projectPanels");
  const spaces = useSpaces();
  const work = useMemo(
    () => channelWork(project, chats, allTasks ?? [], canChat ? live?.requests ?? [] : [], chatOn),
    [project, chats, allTasks, canChat, live?.requests, chatOn],
  );
  const attention = useFaceAttention();
  const { waiting, dismissed } = useMemo(() => channelDecisions(work.waiting, attention), [work.waiting, attention]);

  const readFiles = active && tab === "files";
  const [artifacts, setArtifacts] = useState<Artifact[]>();
  const artifactIds = (project.artifacts ?? []).join(" ");
  const artifactRevision = useApp((state) => readFiles ? state.parts.revs?.artifacts : undefined);
  useEffect(() => {
    setArtifacts(undefined);
    if (!artifactsOn || !readFiles || !artifactIds) return;
    let on = true;
    void attempt(api.projectArtifacts(project.id)).then((answer) => {
      if (on && answer) setArtifacts(answer.items);
    });
    return () => { on = false; };
  }, [artifactsOn, readFiles, project.id, artifactIds, artifactRevision]);
  const [git, setGit] = useState<{ repo: boolean; changed: number }>();
  useEffect(() => {
    setGit(undefined);
    if (!project.folder || !readFiles) return;
    let on = true;
    void attempt(api.projectChanges(project.id)).then((answer) => {
      if (on && answer) setGit({ repo: answer.repo, changed: answer.files.length });
    });
    return () => { on = false; };
  }, [readFiles, project.id, project.folder]);

  const panels = (spacesOn && everywhere ? everywhere : todays) ?? NO_PANELS;
  const index = useMemo(
    () => buildProjectIndex({
      project, chats: work.threads, live, bots, settings, artifacts, spaces, panels, changedFiles: git?.changed,
      features: { jobs: jobsOn, projectChat: chatOn, coordinator: coordinatorOn, artifacts: artifactsOn, spaces: spacesOn, changes: git?.repo ?? !!project.folder },
    }),
    [project, work.threads, live, bots, settings, artifacts, spaces, panels, git, jobsOn, chatOn, coordinatorOn, artifactsOn, spacesOn],
  );
  const open = (key: ProjectIndexKey) => router.push({ pathname: ROUTES[key], params: { id: project.id } });
  const row = (item: ProjectIndexRow) => (
    <Row key={item.key} title={item.title} subtitle={item.subtitle} leading={<IconTile icon={ICONS[item.key]} color={colors.ink2} size={36} />}
      value={item.badge ? undefined : item.count !== undefined ? String(item.count) : undefined}
      trailing={item.badge ? <Badge label={item.badge.label} tone={item.badge.tone} /> : undefined} chevron onPress={() => open(item.key)} />
  );
  const only = (rows: ProjectIndexRow[], ...keys: ProjectIndexKey[]) => rows.filter((item) => keys.includes(item.key)).map(row);

  if (tab === "chats") return (
    <TwoUp>
      <Section title="Chats" action={canChat && <Button title="New chat" icon={SquarePen} variant="secondary" disabled={!synced} onPress={() => router.push({ pathname: "/chat/new", params: { project: project.id } })} />}>
        <Group inset={64}>
          {work.threads.slice(0, 6).map((chat) => {
            const bot = bots.find((one) => one.id === chat.botId);
            const status = chatActiveStatus(live, chat.id);
            return <Row key={chat.id} title={chat.title || bot?.name || "Chat"} leading={<BotAvatar bot={bot ?? { id: chat.botId }} size={36} still />} chevron onPress={() => openChat(chat.id)}
              subtitle={[status === "needs-you" ? "Needs you" : status ? "Working" : undefined, bot?.name, ago(chat.time)].filter(Boolean).join(" · ")} />;
          })}
          {only(index.work, "chats", "jobs")}
        </Group>
      </Section>
      <Activity visible={work.visible} bots={bots} />
    </TwoUp>
  );
  if (tab === "work") return (
    <TwoUp>
      <UpNext project={project} bots={bots} waiting={waiting} dismissed={dismissed} tasks={work.tasks} synced={synced} onTodos={() => open("todos")} />
      <Tasks project={project} tasks={work.tasks} bots={bots} allTasks={allTasks ?? []} />
    </TwoUp>
  );
  if (tab === "notes") return (
    <>
      <Section title="Notes and decisions">
        {notebookOn ? <ProjectNotebook key={project.id} project={project} bots={bots} active={active} /> : <Quiet>Update Botkins on this channel’s computer to keep notes here.</Quiet>}
      </Section>
      <Section title="Wiki">
        <Group>
          {coordinatorOn && !shared && only(index.work, "brief")}
          {canWiki && <Row title="Open the wiki" subtitle="Every page your bots keep" leading={<IconTile icon={BookOpen} color={colors.ink2} size={36} />} chevron onPress={() => router.push("/wiki")} />}
        </Group>
      </Section>
    </>
  );
  if (tab === "files") return (
    <TwoUp>
      <Section title="Files">
        <Group inset={64}>
          {index.files.map(row)}
          {only(index.settings, "folders")}
        </Group>
      </Section>
      {!!artifacts?.length && (
        <Section title="Recent">
          <Group inset={68}>{artifacts.slice(0, 4).map((artifact) => <ArtifactRow key={artifact.id} artifact={artifact} />)}</Group>
        </Section>
      )}
    </TwoUp>
  );
  const nameOf = (id: string) => bots.find((bot) => bot.id === id)?.name ?? "A bot";
  return (
    <>
      <Section title="Settings">
        <Group inset={64}>
          {index.settings.map(row)}
          {cloneOn && <Row title="Clone a repository" subtitle="Into a new folder of this channel" leading={<IconTile icon={GitBranchPlus} color={colors.ink2} size={36} />} chevron
            onPress={() => router.push({ pathname: "/projects/[id]/folders", params: { id: project.id, clone: "1" } })} />}
        </Group>
      </Section>
      <ListColor project={project} />
      {shared && <Advanced project={project} channelId={channel.id} lead={lead} />}
      {shared && <ChannelHistory channelId={channel.id} nameOf={nameOf} stamp={JSON.stringify([project.name, project.description, project.brief?.updatedAt, project.goals?.map((goal) => goal.updatedAt), channel.botIds, channel.leadId])} />}
      <Remove project={project} chats={chats} keepsChat={keepsChat} chatId={channel.chatId} />
    </>
  );
}

const NO_PANELS: [] = [];

/** The repository is optional, so it is folded away until there is one. */
function Advanced({ project, channelId, lead }: { project: Project; channelId: string; lead?: string }) {
  const { colors } = useTheme();
  const [open, setOpen] = useState(!!project.repo);
  const Icon = open ? ChevronUp : ChevronDown;
  return (
    <View style={{ gap: space.md }}>
      <Tap onPress={() => setOpen(!open)} feel="select" sink={1} hitSlop={0} accessibilityLabel="Advanced" accessibilityState={{ expanded: open }}>
        <Group><Row title="Advanced" subtitle={project.repo?.repository ?? "GitHub repository"} trailing={<Icon size={20} color={colors.muted} />} /></Group>
      </Tap>
      {open && <ChannelRepo channelId={channelId} repo={project.repo} lead={lead} />}
    </View>
  );
}

/** Its color where channels are listed beside other things, such as Work. The page itself wears the Lead's. */
function ListColor({ project }: { project: Project }) {
  const theme = useTheme();
  const { colors } = theme;
  const synced = useApp((state) => state.synced);
  const now = project.color ?? "gray";
  return (
    <Section title="Color in lists">
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }} accessibilityRole="radiogroup">
        {PROJECT_COLORS.map((option) => {
          const on = option.value === now;
          return (
            <Tap key={option.value} feel="select" sink={0.9} hitSlop={0} disabled={!synced} accessibilityRole="radio" accessibilityLabel={option.label} accessibilityState={{ selected: on, checked: on }}
              onPress={() => void attempt(api.updateProject(project.id, { color: option.value }))}
              style={{ width: 48, height: 48, borderRadius: 24, alignItems: "center", justifyContent: "center", borderWidth: 2, borderColor: on ? colors.ink : "transparent" }}>
              <View style={{ width: 34, height: 34, borderRadius: 17, backgroundColor: projectColor(option.value, theme), alignItems: "center", justifyContent: "center" }}>
                {on && <Check size={16} color={colors.onPrimary} strokeWidth={3} />}
              </View>
            </Tap>
          );
        })}
      </View>
    </Section>
  );
}

function Remove({ project, chats, keepsChat, chatId }: { project: Project; chats: ChatSummary[]; keepsChat: boolean; chatId?: string }) {
  const count = chats.filter((chat) => chat.projectId === project.id && !chat.projectChat && !chat.topicChannel).length;
  const what = keepsChat ? "Remove shared work" : "Delete channel";
  const body = (count ? "Its " + (count === 1 ? "chat stays with its bot. " : count + " chats stay with their bots. ") : "") +
    "Its goals, brief, notes and to-dos are deleted. Nothing in its folders is touched." + (keepsChat ? " The conversation stays a channel." : "");
  const remove = async () => {
    // A deleted channel's page has nothing left to show, so it closes first.
    if (!keepsChat) leaveFacePage();
    const done = await attempt(api.removeProject(project.id).then(() => true), keepsChat ? "Shared work removed" : "Channel deleted");
    if (done && keepsChat && chatId) router.replace({ pathname: "/projects/[id]", params: { id: chatId } });
  };
  return (
    <Section title={what}>
      <Quiet>{body}</Quiet>
      <Button title={what} icon={Trash2} variant="danger" style={{ alignSelf: "flex-start" }}
        onPress={() => Alert.alert((keepsChat ? "Remove shared work from " : "Delete ") + project.name + "?", body, [
          { text: "Cancel", style: "cancel" },
          { text: what, style: "destructive", onPress: () => void remove() },
        ])} />
    </Section>
  );
}

function Tasks({ project, tasks, bots, allTasks }: { project: Project; tasks: BotTask[]; bots: Bot[]; allTasks: BotTask[] }) {
  const { colors } = useTheme();
  const factoryOn = useCapability("task-factory-v1");
  const people = usePart("team")?.people ?? [];
  const workers = tasks.filter((task) => task.kind !== "epic");
  const epics = buildEpicRollups(allTasks, tasks.filter((task) => task.kind === "epic"));
  const counts = new Map(epics.map((epic) => [epic.epic.id, epic.counts]));
  const add = (kind: "task" | "epic") => router.push({ pathname: "/task/[id]", params: { id: "new", kind, projectId: project.id } });
  return (
    <Section title="Tasks">
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
        <Button title="Task" accessibilityLabel="New task" icon={Plus} variant="secondary" onPress={() => add("task")} />
        <Button title="Epic" accessibilityLabel="New epic" icon={Plus} variant="secondary" onPress={() => add("epic")} />
        <Button title="Board" variant="ghost" onPress={() => router.push({ pathname: "/work/tasks", params: { project: project.id, view: "board" } })} />
      </View>
      {!tasks.length && <Quiet>No tasks or epics in this channel yet.</Quiet>}
      <Pages items={tasks} size={6}>
        {(page) => (
          <Group inset={64}>
            {page.map((task) => {
              const count = counts.get(task.id);
              const who = actorDisplayName(count ? effectiveOrchestrator(task) : effectiveAssignee(task), bots, people);
              return <Row key={task.id} title={task.title} titleLines={2} subtitleLines={2} leading={<IconTile icon={count ? Layers : CheckSquare} size={36} color={task.status === "done" ? colors.success : colors.accent} />}
                subtitle={[count ? `Epic · ${count.done}/${count.total} done` : undefined, STATUS_LABEL[task.status], who].filter(Boolean).join(" · ")}
                chevron onPress={() => router.push({ pathname: "/task/[id]", params: { id: task.id } })} />;
            })}
          </Group>
        )}
      </Pages>
      {factoryOn && workers.length > 0 && <ProjectFactory project={project} tasks={workers} />}
    </Section>
  );
}

function Activity({ visible, bots }: { visible: Map<string, ChatSummary>; bots: Bot[] }) {
  const runs = usePart("runs")?.filter((run) => visible.has(run.chatId)) ?? [];
  return (
    <Section title="Recent activity">
      {!runs.length && <Quiet>No recent runs in this channel.</Quiet>}
      <Pages items={runs} size={8}>
        {(page) => (
          <Group inset={64}>
            {page.map((run) => {
              const chat = visible.get(run.chatId);
              const bot = bots.find((one) => one.id === chat?.botId);
              return <Row key={run.id} title={run.title || chat?.title || "Run"} leading={<BotAvatar bot={bot ?? { id: chat?.botId }} size={36} still />} chevron onPress={() => openChat(run.chatId)}
                subtitle={[run.status === "Needs you" ? "Failed" : run.status, bot?.name, ago(run.time)].filter(Boolean).join(" · ")} />;
            })}
          </Group>
        )}
      </Pages>
    </Section>
  );
}
