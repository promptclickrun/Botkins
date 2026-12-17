// Inbox also opens as a page under PageRoot.
import { router } from "expo-router";
import { MenuView } from "@react-native-menu/menu";
import { CircleDashed, MessageCircle, Plus, Search } from "lucide-react-native";
import { memo, type ReactNode, useContext, useLayoutEffect, useMemo } from "react";
import { View } from "react-native";
import { openPlace } from "@/features/all/open";
import { openInboxChat } from "@/features/chat/open";
import { runningChatIds } from "@/features/chat/sections";
import { StudioCover } from "@/features/projects/StudioCover";
import { openProject, openTask, useNeeds } from "@/features/work/Work";
import { useWorkViewers } from "@/features/home/useWorkAccess";
import type { Bot, BotTask, ChatSummary, Project } from "@/link/types";
import { useBots, useChats, usePart, useReady } from "@/state/hooks";
import { useApp } from "@/state/store";
import { useInboxDay } from "@/state/useInboxDay";
import { ago } from "@/state/time";
import { offlineComputersNote } from "@/state/unified";
import { BotAvatar, BreathDot, Glass, Group, IconButton, IconTile, Loading, Page, Row, space, T, Tap, useFrozenWhenHidden, useTheme } from "@/ui";
import { type AccessFor, briefThreads, chatBotId } from "./briefActivity";
import { type InboxUpdate, inboxChatChoices, progressText } from "./inbox";
import { InboxBots } from "./InboxBots";
import { InboxTabPress } from "./inboxTab";
import { InboxAlarms } from "./InboxAlarms";
import { InboxUpdates, NeedsYou } from "./InboxUpdates";
import { openInboxSearch } from "./Search";

export type BriefProps = {
  renderHeader?: (actions: ReactNode) => ReactNode;
  onViewportChange?: () => void;
  renderUpdateArt?: (row: InboxUpdate) => ReactNode;
  todos?: ReactNode;
  onNewTodo?: () => void;
};

function NewMenu({ bots, access, canCreateBot, onNewTodo }: { bots: Bot[]; access: AccessFor; canCreateBot: boolean; onNewTodo?: () => void }) {
  const { colors } = useTheme();
  const { one, group } = inboxChatChoices(bots, access);
  const actions = [
    ...(one.length ? [{ id: "one", title: "Chat", image: "bubble.left" }] : []),
    ...(group.length ? [{ id: "group", title: "Group chat", image: "person.2" }] : []),
    ...(canCreateBot ? [{ id: "bot", title: "New bot", image: "person.badge.plus" }] : []),
    ...(onNewTodo ? [{ id: "todo", title: "To do", image: "checkmark.square" }] : []),
  ];
  if (!actions.length) return null;
  return (
    <MenuView title="New" actions={actions} onPressAction={({ nativeEvent: { event } }) => {
      if (!actions.some(action => action.id === event)) return;
      if (event === "todo") onNewTodo?.();
      else if (event === "bot") router.push("/bot/new");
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

function ProgressRow({ chatId, title, caption, bot, task, onPress }: {
  chatId?: string; title: string; caption: string; bot?: Bot; task: boolean; onPress: () => void;
}) {
  const { colors } = useTheme();
  const text = useApp(state => chatId ? progressText(state.running[chatId] ?? state.parts.runs?.find(run => run.chatId === chatId && run.status === "Working")) : undefined);
  return <Row leading={bot ? <BotAvatar bot={bot} still size={44} /> : <IconTile icon={task ? CircleDashed : MessageCircle} size={44} />}
    title={title} titleLines={2} subtitle={[caption, text].filter(Boolean).join(" · ")} subtitleLines={2}
    trailing={<BreathDot color={colors.success} />} onPress={onPress} />;
}

function Heading({ title, label, onPress }: { title: string; label: string; onPress: () => void }) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 44 }}>
      <T variant="title2" accessibilityRole="header" style={{ flex: 1 }}>{title}</T>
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

const BriefContent = memo(function BriefContent({ allBots, chats, tasks, projects, access, todos, renderUpdateArt }: {
  allBots: Bot[]; chats: ChatSummary[]; tasks?: BotTask[]; projects?: Project[]; access: AccessFor;
} & Pick<BriefProps, "todos" | "renderUpdateArt">) {
  const primary = useApp(state => state.pairing?.serverId ?? state.parts.meta?.serverId ?? "");
  const active = useApp((state) => state.parts.live?.active);
  const streams = useApp((state) => state.parts.live?.streams);
  const speakers = useApp((state) => state.parts.live?.speakers);
  const requests = useApp((state) => state.parts.live?.requests);
  const live = useFrozenWhenHidden(useMemo(() => ({ active, streams, speakers, requests }), [active, streams, speakers, requests]));
  const shown = useMemo(() => allBots.filter((bot) => access(bot.id)?.view), [allBots, access]);
  const bots = useMemo(() => new Map(shown.map((bot) => [bot.id, bot])), [shown]);
  const needs = useNeeds(tasks, bots, access, openInboxChat);
  const day = useInboxDay(!!live.requests?.length);
  const { progress, resume } = useMemo(() => {
    const running = runningChatIds(live);
    const threads = chats.filter(chat => access(chat.id)?.viewChats && (!chat.unread || running.has(chat.id)));
    return briefThreads({ chats: threads, tasks, live }, access, day);
  }, [chats, tasks, live, access, day]);
  const recent = useMemo(() => projects?.filter((project) => access(project.id)?.personId === "owner").sort((a, b) => b.lastUsed - a.lastUsed), [projects, access]);
  const resumeBot = resume && bots.get(chatBotId(resume));
  const inset = space.lg + 44 + space.md;
  return (
    <>
      {shown.length > 0 && (
        <InboxBots bots={shown} chats={chats} primary={primary} access={access} statusOf={(id) =>
          needs.some((item) => !item.dismissed && item.bot?.id === id) ? "Needs you" : progress.some((item) => item.botId === id) ? "Working" : undefined
        } />
      )}
      <NeedsYou key={primary} needs={needs} />
      <InboxUpdates chats={chats} tasks={tasks} access={access} bots={bots} renderUpdateArt={renderUpdateArt} openThread={openInboxChat} />
      <InboxAlarms />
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
                  onPress={() => task ? openTask(row.id) : openInboxChat(row.id)}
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
              title={resume.title} subtitle={[resumeBot?.name, ago(resume.time)].filter(Boolean).join(" · ")} chevron onPress={() => openInboxChat(resume.id)} />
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
  const tabPress = useContext(InboxTabPress);
  useLayoutEffect(() => {
    if (!tabPress || !onViewportChange) return;
    // An instant scroll doesn't emit momentum-end. Recheck the weather header after layout.
    const frame = requestAnimationFrame(onViewportChange);
    return () => cancelAnimationFrame(frame);
  }, [tabPress, onViewportChange]);
  const ready = useReady();
  const { access, status: availability, botHosts } = useWorkViewers();
  const offline = useApp((state) => state.unified && state.link === "online"
    ? offlineComputersNote(state.unifiedHosts.filter((host) => host.included && host.state !== "online").length) : undefined);
  const allBots = useBots();
  const chats = useChats();
  const tasks = usePart("tasks");
  const projects = usePart("projects");
  const data = useFrozenWhenHidden({ allBots, chats, tasks, projects, access });
  const actions = (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
      {data.allBots.some(bot => data.access(bot.id)?.view) && <IconButton icon={Search} label="Search" size={44} variant="glass" onPress={openInboxSearch} />}
      <NewMenu bots={data.allBots} access={data.access} canCreateBot={botHosts.length > 0} onNewTodo={onNewTodo} />
    </View>
  );
  return (
    <Page tab keyboard viewKey={String(tabPress)} title={renderHeader ? undefined : "Inbox"} actions={renderHeader ? undefined : actions} onViewportChange={onViewportChange}>
      {renderHeader?.(actions)}
      {ready && availability !== "live" && <T variant="footnote" color="warning" accessibilityLiveRegion="polite">
        {offline || (availability === "offline" ? "Reconnect to check pending requests." : availability === "partial" ? "Some computers haven’t synced. More requests may be waiting." : "Checking for requests…")}
      </T>}
      {ready ? <BriefContent {...data} todos={todos} renderUpdateArt={renderUpdateArt} /> : <><InboxAlarms /><Loading /></>}
    </Page>
  );
}
