// Inbox also opens as a page under PageRoot.
import { router, useIsFocused } from "expo-router";
import { MenuView } from "@react-native-menu/menu";
import { ChevronDown, ChevronUp, CircleDashed, MessageCircle, Plus, Search, Workflow } from "lucide-react-native";
import { memo, type ReactNode, useEffect, useMemo, useState } from "react";
import { useWindowDimensions, View } from "react-native";
import { openPlace } from "@/features/all/open";
import { openChat } from "@/features/chat/navigate";
import { RequestPanel } from "@/features/chat/RequestPanel";
import { runningChatIds } from "@/features/chat/sections";
import { StudioCover } from "@/features/projects/StudioCover";
import { openProject, openTask, useNeeds } from "@/features/work/Work";
import { useWaitingAvailability, useWorkAccess } from "@/features/home/useWorkAccess";
import type { AgentRequest, BoardItem, Bot, BotTask, ChatSummary, Project } from "@/link/types";
import { useBots, useChats, usePart, useReady } from "@/state/hooks";
import { isNodeJobRequest } from "@/state/pushRouting";
import { useApp } from "@/state/store";
import { ago } from "@/state/time";
import { useAppActive } from "@/state/useAppActive";
import { offlineComputersNote } from "@/state/unified";
import { BotAvatar, BreathDot, Button, Glass, Group, IconButton, IconTile, Loading, Page, radius, Row, space, T, Tap, useFrozenWhenHidden, useTheme } from "@/ui";
import { shownText } from "@/ui/shownText";
import { inboxDay } from "../../../../desktop/src/shared/inboxUpdates";
import { type AccessFor, briefThreads, chatBotId } from "./briefActivity";
import { type InboxUpdate, inboxChatChoices, inboxUpdates, progressText } from "./inbox";
import { InboxBots } from "./InboxBots";
import { InboxUpdates } from "./InboxUpdates";
import { openSearch } from "./Search";

export type BriefProps = {
  renderHeader?: (actions: ReactNode) => ReactNode;
  onViewportChange?: () => void;
  renderUpdateArt?: (row: InboxUpdate) => ReactNode;
  todos?: ReactNode;
  onNewTodo?: () => void;
};

function NewMenu({ bots, access, onNewTodo }: { bots: Bot[]; access: AccessFor; onNewTodo?: () => void }) {
  const { colors } = useTheme();
  const { one, group } = inboxChatChoices(bots, access);
  const actions = [
    ...(one.length ? [{ id: "one", title: "Chat", image: "bubble.left" }] : []),
    ...(group.length ? [{ id: "group", title: "Group chat", image: "person.2" }] : []),
    ...(onNewTodo ? [{ id: "todo", title: "To do", image: "checkmark.square" }] : []),
  ];
  if (!actions.length) return null;
  return (
    <MenuView title="New" actions={actions} onPressAction={({ nativeEvent: { event } }) => {
      if (!actions.some(action => action.id === event)) return;
      if (event === "todo") onNewTodo?.();
      else router.push({ pathname: "/chat/new", params: { inbox: event } });
    }}>
      <View accessible accessibilityRole="button" accessibilityLabel="New">
        <Glass interactive style={{ width: 44, height: 44, borderRadius: 22, alignItems: "center", justifyContent: "center" }}>
          <Plus size={22} color={colors.ink} />
        </Glass>
      </View>
    </MenuView>
  );
}

type Need = ReturnType<typeof useNeeds>[number];

function Decision({ need, request, first, expanded, toggle }: { need: Need; request?: AgentRequest; first: boolean; expanded: boolean; toggle: () => void }) {
  const { colors } = useTheme();
  const { height } = useWindowDimensions();
  const title = request?.kind === "permission" ? shownText(need.title) : need.title;
  const inline = request && !isNodeJobRequest(request) && request.kind !== "secure";
  const action = need.workflow ? "Review workflow" : request?.kind === "secure" ? "Open secure input" : need.chatId ? "Review request" : "Review task";
  const Arrow = expanded ? ChevronUp : ChevronDown;
  return (
    <View style={{ gap: space.sm, padding: space.md, borderRadius: radius.lg, backgroundColor: first || expanded ? colors.warningSoft : colors.surface }}>
      <Tap accessibilityLabel={title} accessibilityHint={need.caption} accessibilityState={{ expanded }}
        onPress={toggle} hitSlop={0} style={{ flexDirection: "row", alignItems: "center", gap: space.md, minHeight: 48 }}>
        {need.bot ? <BotAvatar bot={need.bot} still size={44} /> : <IconTile icon={need.workflow ? Workflow : CircleDashed} size={44} color={colors.warning} />}
        <View style={{ flex: 1, gap: space.xs }}>
          <T variant="headline" numberOfLines={expanded ? 0 : 2}>{title}</T>
          <T variant="footnote" color="ink2" numberOfLines={expanded ? 0 : 2}>{need.caption}</T>
        </View>
        <Arrow color={colors.ink2} size={18} />
      </Tap>
      {expanded && (inline ? (
        <RequestPanel key={request.id} request={request} bot={need.bot} maxHeight={Math.max(240, height * 0.6)} />
      ) : <Button title={action} onPress={need.onPress} />)}
    </View>
  );
}

function ProgressRow({ chatId, title, caption, bot, task, onPress }: {
  chatId?: string; title: string; caption: string; bot?: Bot; task: boolean; onPress: () => void;
}) {
  const { colors } = useTheme();
  const text = useApp(state => chatId ? progressText(state.running[chatId] ?? state.parts.runs?.find(run => run.chatId === chatId && run.status === "Working")) : undefined);
  return <Row leading={bot ? <BotAvatar bot={bot} still size={44} /> : <IconTile icon={task ? CircleDashed : MessageCircle} size={44} />}
    title={title} titleLines={2} subtitle={[caption, text].filter(Boolean).join(" · ")} subtitleLines={2}
    trailing={<BreathDot color={colors.success} />} onPress={onPress} />;
}

function Heading({ title, count, label, onPress }: { title: string; count?: number; label: string; onPress: () => void }) {
  const { colors } = useTheme();
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 44 }}>
      <View style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: space.sm }}>
        <T variant="title2" accessibilityRole="header" style={{ flexShrink: 1 }}>{title}</T>
        {count !== undefined && (
          <View style={{ borderRadius: radius.pill, backgroundColor: colors.warningSoft, minWidth: 23, paddingHorizontal: 6, paddingVertical: 2 }}>
            <T variant="footnote" weight="700" center color="warning">{count}</T>
          </View>
        )}
      </View>
      <Tap onPress={onPress} feel="select" accessibilityLabel={label} style={{ minHeight: 44, justifyContent: "center", paddingLeft: space.sm }}>
        <T variant="footnote" weight="500" color="ink2">See all</T>
      </Tap>
    </View>
  );
}

function RecentProject({ project, tasks }: { project: Project; tasks?: BotTask[] }) {
  const active = tasks?.filter((task) => task.projectId === project.id && task.kind !== "epic" && task.status !== "archived" && task.status !== "done").length ?? 0;
  const todos = project.todos.filter((todo) => !todo.done).length;
  const detail = [active ? `${active} open ${active === 1 ? "task" : "tasks"}` : null, todos ? `${todos} ${todos === 1 ? "to-do" : "to-dos"}` : null].filter(Boolean).join(" · ");
  return (
    <Group>
      <Row
        leading={<StudioCover project={project} thumbnail />}
        title={project.name}
        subtitle={project.description?.trim() || detail || ago(project.lastUsed)}
        chevron
        onPress={() => openProject(project.id)}
      />
    </Group>
  );
}

const BriefContent = memo(function BriefContent({ allBots, chats, tasks, projects, board, access, todos, renderUpdateArt }: {
  allBots: Bot[]; chats: ChatSummary[]; tasks?: BotTask[]; projects?: Project[]; board?: BoardItem[]; access: AccessFor;
} & Pick<BriefProps, "todos" | "renderUpdateArt">) {
  const primary = useApp(state => state.pairing?.serverId ?? state.parts.meta?.serverId ?? "");
  const active = useApp((state) => state.parts.live?.active);
  const streams = useApp((state) => state.parts.live?.streams);
  const speakers = useApp((state) => state.parts.live?.speakers);
  const requests = useApp((state) => state.parts.live?.requests);
  const live = useFrozenWhenHidden(useMemo(() => ({ active, streams, speakers, requests }), [active, streams, speakers, requests]));
  const shown = useMemo(() => allBots.filter((bot) => access(bot.id)?.view), [allBots, access]);
  const bots = useMemo(() => new Map(shown.map((bot) => [bot.id, bot])), [shown]);
  const needs = useNeeds(tasks, bots, access);
  const [selected, setSelected] = useState<string>();
  const visible = useAppActive(useIsFocused());
  const [day, setDay] = useState(() => inboxDay(Date.now()).start);
  useEffect(() => {
    if (!visible) return;
    const today = inboxDay(Date.now());
    setDay(today.start);
    const timer = setTimeout(() => setDay(inboxDay(Date.now()).start), Math.max(1, today.end - Date.now()));
    return () => clearTimeout(timer);
  }, [day, visible]);
  const updates = useMemo(() => inboxUpdates({ chats, tasks, board, live, day }, access, primary), [chats, tasks, board, live, day, access, primary]);
  const { progress, resume } = useMemo(() => {
    const running = runningChatIds(live);
    const threads = chats.filter(chat => access(chat.id)?.viewChats && (!chat.unread || running.has(chat.id)));
    return briefThreads({ chats: threads, tasks, live }, access);
  }, [chats, tasks, live, access]);
  const recent = useMemo(() => projects?.filter((project) => access(project.id)?.personId === "owner").sort((a, b) => b.lastUsed - a.lastUsed), [projects, access]);
  const resumeBot = resume && bots.get(chatBotId(resume));
  const inset = space.lg + 44 + space.md;
  return (
    <>
      {shown.length > 0 && (
        <InboxBots bots={shown} chats={chats} primary={primary} access={access} statusOf={(id) =>
          needs.some((item) => item.bot?.id === id) ? "Needs you" : progress.some((item) => item.botId === id) ? "Working" : undefined
        } />
      )}
      {needs.length > 0 && (
        <View style={{ gap: space.sm }}>
          <Heading title="Needs you" count={needs.length} label="See all decisions in Work" onPress={() => openPlace("work")} />
          {needs.map((need, index) => {
            const key = JSON.stringify([primary, need.key, need.chatId, access(need.chatId ?? need.bot?.id ?? "")?.personId]);
            return <Decision key={key} need={need} request={"request" in need.item ? need.item.request : undefined} first={index === 0}
              expanded={selected === key} toggle={() => setSelected(selected === key ? undefined : key)} />;
          })}
        </View>
      )}
      <InboxUpdates rows={updates} bots={bots} renderUpdateArt={renderUpdateArt} />
      {todos}
      {progress.length > 0 && (
        <View>
          <Heading title="In progress" label="See all activity" onPress={() => router.push("/work/activity")} />
          <Group flat inset={inset}>
            {progress.slice(0, 2).map((row) => {
              const bot = row.botId ? bots.get(row.botId) : undefined;
              const project = recent?.find((entry) => entry.id === row.projectId);
              const task = row.kind === "task";
              return (
                <ProgressRow
                  key={row.kind + row.id}
                  task={task} bot={bot} chatId={task ? tasks?.find(item => item.id === row.id)?.chatId : row.id}
                  title={row.title}
                  caption={[bot?.name, project?.name ?? (task ? "Task" : "Chat")].filter(Boolean).join(" · ")}
                  onPress={() => task ? openTask(row.id) : openChat(row.id, { sheet: "1" })}
                />
              );
            })}
          </Group>
        </View>
      )}
      {resume && (
        <View>
          <Heading title="Resume" label="See all chats" onPress={() => openPlace("chats")} />
          <Group flat>
            <Row leading={resumeBot ? <BotAvatar bot={resumeBot} still size={44} /> : <IconTile icon={MessageCircle} size={44} />}
              title={resume.title} subtitle={[resumeBot?.name, ago(resume.time)].filter(Boolean).join(" · ")} chevron onPress={() => openChat(resume.id, { sheet: "1" })} />
          </Group>
        </View>
      )}
      {!!recent?.length && (
        <View>
          <Heading title="Recent projects" label="See all projects" onPress={() => openPlace("projects")} />
          <RecentProject project={recent[0]} tasks={tasks} />
        </View>
      )}
    </>
  );
});

export default function Brief({ renderHeader, onViewportChange, todos, onNewTodo, renderUpdateArt }: BriefProps) {
  const ready = useReady();
  const availability = useWaitingAvailability();
  const access = useWorkAccess();
  const offline = useApp((state) => state.unified && state.link === "online"
    ? offlineComputersNote(state.unifiedHosts.filter((host) => host.included && host.state !== "online").length) : undefined);
  const allBots = useBots();
  const chats = useChats();
  const tasks = usePart("tasks");
  const projects = usePart("projects");
  const board = usePart("board");
  const data = useFrozenWhenHidden({ allBots, chats, tasks, projects, board, access });
  const actions = (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
      {data.allBots.some(bot => data.access(bot.id)?.view) && <IconButton icon={Search} label="Search" size={44} variant="glass" onPress={openSearch} />}
      <NewMenu bots={data.allBots} access={data.access} onNewTodo={onNewTodo} />
    </View>
  );
  return (
    <Page tab keyboard title={renderHeader ? undefined : "Inbox"} actions={renderHeader ? undefined : actions} onViewportChange={onViewportChange}>
      {renderHeader?.(actions)}
      {ready && availability !== "live" && <T variant="footnote" color="warning" accessibilityLiveRegion="polite">
        {offline || (availability === "offline" ? "Reconnect to check pending requests." : availability === "partial" ? "Some computers haven’t synced. More requests may be waiting." : "Checking for requests…")}
      </T>}
      {ready ? <BriefContent {...data} todos={todos} renderUpdateArt={renderUpdateArt} /> : <Loading />}
    </Page>
  );
}
