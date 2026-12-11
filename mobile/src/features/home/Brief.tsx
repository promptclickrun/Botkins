// The first tab's Brief also opens as a page under PageRoot.
import { router } from "expo-router";
import { Activity, CircleDashed, LayoutGrid, MessageCircle, Search, SquarePen, Workflow } from "lucide-react-native";
import { memo, useMemo } from "react";
import { View } from "react-native";
import { openPlace } from "@/features/all/open";
import { openChat } from "@/features/chat/navigate";
import { openBotChat } from "@/features/chat/open";
import { StudioCover } from "@/features/projects/StudioCover";
import { openProject, openTask, useNeeds } from "@/features/work/Work";
import { useWorkAccess } from "@/features/home/useWorkAccess";
import type { Bot, BotTask, ChatSummary, Project } from "@/link/types";
import { useBots, useCan, useChats, useMember, usePart, useReady } from "@/state/hooks";
import { useApp } from "@/state/store";
import { ago } from "@/state/time";
import { offlineComputersNote } from "@/state/unified";
import { BotAvatar, Dot, Group, IconButton, IconTile, Loading, Page, radius, Row, space, T, Tap, useFrozenWhenHidden, useTheme } from "@/ui";
import { briefThreads, chatBotId } from "./briefActivity";
import { homeBots } from "./homeBot";
import { openSearch } from "./Search";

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

const BriefContent = memo(function BriefContent({ allBots, chats, tasks, projects }: {
  allBots: Bot[]; chats: ChatSummary[]; tasks?: BotTask[]; projects?: Project[];
}) {
  const { colors } = useTheme();
  const access = useWorkAccess();
  const active = useApp((state) => state.parts.live?.active);
  const streams = useApp((state) => state.parts.live?.streams);
  const speakers = useApp((state) => state.parts.live?.speakers);
  const requests = useApp((state) => state.parts.live?.requests);
  const live = useFrozenWhenHidden(useMemo(() => ({ active, streams, speakers, requests }), [active, streams, speakers, requests]));
  const shown = useMemo(() => allBots.filter((bot) => access(bot.id)?.view), [allBots, access]);
  const bots = useMemo(() => new Map(shown.map((bot) => [bot.id, bot])), [shown]);
  const roster = useMemo(() => homeBots(shown).slice(0, 4), [shown]);
  const needs = useNeeds(tasks, bots, access);
  const preview = needs.slice(0, 2);
  const { progress, resume } = useMemo(() => briefThreads({ chats, tasks, live }, access), [chats, tasks, live, access]);
  const recent = useMemo(() => projects?.filter((project) => access(project.id)?.personId === "owner").sort((a, b) => b.lastUsed - a.lastUsed), [projects, access]);
  const resumeBot = resume && bots.get(chatBotId(resume));
  const inset = space.lg + 48 + space.md;
  return (
    <>
      {shown.length > 0 && (
        <View style={{ flexDirection: "row", marginHorizontal: -space.xs, paddingVertical: space.sm }}>
          {roster.map((bot) => {
            const viewer = access(bot.id);
            const waiting = needs.some((item) => item.bot?.id === bot.id);
            const working = progress.some((item) => item.botId === bot.id);
            const status = waiting ? "Needs you" : working ? "Working" : undefined;
            return (
              <Tap
                key={bot.id}
                onPress={() => viewer?.chat ? void openBotChat(bot.id) : router.push({ pathname: "/bot/[id]", params: { id: bot.id } })}
                disabled={viewer?.chat && !viewer.live}
                accessibilityLabel={[bot.name, bot.hostName, status].filter(Boolean).join(", ")}
                hitSlop={0}
                style={{ flex: 1, maxWidth: 96, alignItems: "center", gap: space.xs }}
              >
                <View>
                  <BotAvatar bot={bot} size={56} still badge={false} />
                  {!!status && (
                    <View style={{ position: "absolute", bottom: 1, right: 0, padding: 2, borderRadius: radius.pill, backgroundColor: colors.canvas }}>
                      <Dot tone={waiting ? "warning" : "success"} size={11} />
                    </View>
                  )}
                </View>
                <T variant="footnote" weight="600" numberOfLines={1} style={{ maxWidth: "96%" }}>{bot.name}</T>
              </Tap>
            );
          })}
          <Tap accessibilityLabel="All bots" onPress={() => router.push({ pathname: "/place/[id]", params: { id: "home" } })} hitSlop={0} style={{ flex: 1, maxWidth: 96, alignItems: "center", gap: space.xs }}>
            <View style={{ width: 56, height: 56, alignItems: "center", justifyContent: "center", borderRadius: radius.pill, backgroundColor: colors.sunken }}>
              <LayoutGrid size={22} color={colors.ink2} />
            </View>
            <T variant="footnote" color="ink2" weight="600" center>All bots</T>
          </Tap>
        </View>
      )}
      {needs.length ? (
        <View>
          <Heading title="Needs you" count={needs.length} label="See all requests" onPress={() => openPlace("work")} />
          <Group flat inset={inset}>
            {preview.map((need) => (
              <Row
                key={need.key}
                leading={need.bot ? <BotAvatar bot={need.bot} still size={48} /> : <IconTile icon={need.workflow ? Workflow : CircleDashed} size={48} color={colors.warning} />}
                title={need.title}
                titleLines={2}
                subtitle={need.caption}
                subtitleLines={2}
                chevron
                onPress={need.onPress}
              />
            ))}
          </Group>
        </View>
      ) : resume ? (
        <View>
          <Heading title="Continue" label="See all chats" onPress={() => openPlace("chats")} />
          <Group flat>
            <Row leading={resumeBot ? <BotAvatar bot={resumeBot} still size={48} /> : <IconTile icon={MessageCircle} size={48} />}
              title={resume.title} subtitle={[resumeBot?.name, ago(resume.time)].filter(Boolean).join(" · ")} chevron onPress={() => openChat(resume.id)} />
          </Group>
        </View>
      ) : null}
      {progress.length > 0 && (
        <View>
          <Heading title="In progress" label="See all activity" onPress={() => router.push("/work/activity")} />
          <Group flat inset={inset}>
            {progress.slice(0, 2).map((row) => {
              const bot = row.botId ? bots.get(row.botId) : undefined;
              const project = recent?.find((entry) => entry.id === row.projectId);
              const task = row.kind === "task";
              return (
                <Row
                  key={row.kind + row.id}
                  leading={bot ? <BotAvatar bot={bot} still size={48} /> : <IconTile icon={task ? CircleDashed : MessageCircle} size={48} />}
                  title={row.title}
                  subtitle={[bot?.name, project?.name ?? (task ? "Task" : "Chat")].filter(Boolean).join(" · ")}
                  trailing={<Activity size={20} color={colors.success} />}
                  onPress={() => task ? openTask(row.id) : openChat(row.id)}
                />
              );
            })}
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

export default function Brief() {
  const ready = useReady();
  const member = useMember();
  const canView = useCan("agents", "view");
  const canChat = useCan("agents", "chat");
  const online = useApp((state) => state.synced && state.link === "online");
  const offline = useApp((state) => state.unified && state.link === "online"
    ? offlineComputersNote(state.unifiedHosts.filter((host) => host.included && host.state !== "online").length) : undefined);
  const allBots = useBots();
  const chats = useChats();
  const tasks = usePart("tasks");
  const projects = usePart("projects");
  const data = useFrozenWhenHidden({ allBots, chats, tasks, projects: member ? undefined : projects });
  return (
    <Page tab title="Your team" contentStyle={{ gap: space.sm }} actions={
      <>
        {canView && <IconButton icon={Search} label="Search" variant="glass" onPress={openSearch} />}
        {canChat && <IconButton icon={SquarePen} label="New chat" variant="glass" disabled={!online} onPress={() => router.push("/chat/new")} />}
      </>
    }>
      {offline && <T variant="footnote" color="warning" accessibilityLiveRegion="polite">{offline}</T>}
      {ready ? <BriefContent {...data} /> : <Loading />}
    </Page>
  );
}
