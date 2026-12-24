// A bot's own space (/bot/[id]): who it is, its chats, and what it has for the person, in the order
// and under the rules of desktop/src/shared/botSpace.ts. `view` opens one group in full, or Edit bot;
// `item` is the exact thing a link names in it.
import { MenuView } from "@react-native-menu/menu";
import { router, useLocalSearchParams } from "expo-router";
import { Archive, MessageCircle, Pencil, Plus, Settings2, SquarePen } from "lucide-react-native";
import { type ComponentRef, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { FlatList, StyleSheet, View } from "react-native";
import { colorOf, lookOf } from "@/data/botLook";
import { ArtifactRow } from "@/features/artifacts/ArtifactBits";
import { BotFiles } from "@/features/artifacts/ArtifactList";
import { useArtifactList } from "@/features/artifacts/data";
import { openChat } from "@/features/chat/navigate";
import { newBotChat, openBotChat } from "@/features/chat/open";
import { isUnreadChat } from "@/features/chat/unread";
import { FaceAttention, openAttention } from "@/features/face/FaceAttention";
import { useFaceType } from "@/features/face/tokens";
import { FacePage } from "@/features/face/FacePage";
import { useAttentionCount, useFaceAttention } from "@/features/face/useFaceAttention";
import { openPanel, openSpace, useBotSpaces } from "@/features/spaces/data";
import { spaceIcon } from "@/features/spaces/icons";
import { rowLine as spaceLine, spaceTitle } from "@/features/spaces/logic";
import { BotSpaces } from "@/features/spaces/Spaces";
import { openGoal } from "@/features/today/GoalWorkspace";
import { BotCards, makeSeenSignal } from "@/features/today/Today";
import { BotActivity } from "@/features/work/Activity";
import { TaskBoard } from "@/features/work/TasksPage";
import { TaskRow, useOwnTasks } from "@/features/work/Work";
import type { BoardItem, Bot, ChatSummary } from "@/link/types";
import { useBot, useBotActivity, useBots, useCan, useCapability, useChats, useMember, usePart, useReady, useRoutines } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { useApp } from "@/state/store";
import { ago } from "@/state/time";
import { AvatarMotion, BotAvatar, Button, Dot, EmptyState, Field, HoldMenu, IconButton, IconTile, LinkBanner, Loading, Row, space, T, Tap, useFaceMotion, useTheme } from "@/ui";
import { galleryApps } from "../../../../desktop/src/shared/spaceApps";
import { type FaceActivity, faceColors } from "../../../../desktop/src/shared/face";
import { isQuietRoutineChat } from "../../../link-host/routine-chat.mjs";
import { attentionStatus } from "../../../../desktop/src/shared/faceAttention";
import { BotActivityItem } from "./BotActivityItem";
import { BotEdit } from "./BotEdit";
import { botCards, botPageGroups, botTasks, botThreads, type BotView, isBotView, offlineNote, VIEW_TITLES } from "./botSpace";
import { buildBotActivity } from "./botSettingsGroups";
import { FaceScroll, FaceSection, useFaceInsets } from "./FaceScroll";
import { botHref } from "./links";

/** How many of a group's newest things the bot's page shows. */
const PEEK = 3;

export default function BotPage() {
  const { id, view, item } = useLocalSearchParams<{ id: string; view?: string; item?: string }>();
  const bot = useBot(id);
  const synced = useApp((state) => state.synced);
  if (!bot)
    return <FacePage title="Bot">{synced ? <EmptyState title="This bot isn’t here" text="It was deleted, or it isn’t shared with you." action="Open Bots" onAction={() => router.replace("/bots")} /> : <Loading />}</FacePage>;
  return isBotView(view) ? <Group key={JSON.stringify([bot.id, view, item])} bot={bot} view={view} item={item} /> : <Space key={bot.id} bot={bot} />;
}

const accentOf = (bot: Bot) => faceColors(lookOf(bot), colorOf(bot)).fill;

/** What this person's role and this computer let the page show. */
function useSees() {
  const member = useMember();
  const board = useCan("today", "view");
  const chats = useCan("chats", "view");
  const files = useCapability("artifacts-v1");
  // A member is sent tasks only when some are theirs or shared with their role.
  const tasks = usePart("tasks") !== undefined;
  return { board, threads: chats, work: !member || tasks, activity: chats, files: files && !member, spaces: board };
}

/* ------------------------------------------------------------------ the bot's space */

function Space({ bot }: { bot: Bot }) {
  const { fontFamily, fontWeight } = useFaceType().display;
  const canManage = useCan("agents", "manage");
  const canChat = useCan("agents", "chat");
  const mainChats = useCapability("main-chat-v1");
  const activity = useBotActivity(bot.id) as FaceActivity;
  const chats = useChats();
  const offline = useApp((state) => {
    const host = state.unified ? state.unifiedHosts.find((one) => one.id === bot.hostId) : undefined;
    return offlineNote(host?.name ?? state.pairing?.name, host?.state ?? state.link);
  });
  const last = chats.reduce((time, chat) => (chat.botId === bot.id && chat.time > time ? chat.time : time), 0) || undefined;
  // The words its band on Home uses.
  const { status } = attentionStatus(activity, useAttentionCount(bot.id), last, Date.now());
  return (
    <FacePage title={bot.name} fitTitle accent={accentOf(bot)} scroll={false}
      actions={<IconButton icon={canManage ? Pencil : Settings2} label={canManage ? "Edit bot" : "Bot settings"} variant="soft" size={48} onPress={() => router.push(botHref(bot.id, "edit"))} />}>
      <FaceScroll>
        <View style={{ alignItems: "center", gap: space.lg }}>
          <Portrait bot={bot} state={activity} />
          <View style={{ alignItems: "center", gap: space.xs }}>
            {!!bot.role && <T variant="title3" center style={{ fontFamily, fontWeight }}>{bot.role}</T>}
            {!!bot.summary && <T variant="callout" color="ink2" center>{bot.summary}</T>}
            <T variant="subhead" color={status.tone === "needs" ? "warning" : "muted"} center>{status.label}</T>
          </View>
          {canChat && (
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.md, alignSelf: "stretch" }}>
              <Button title={mainChats ? "Main chat" : "Chat"} icon={MessageCircle} onPress={() => void openBotChat(bot.id, mainChats ? "main" : undefined)} style={{ flexGrow: 1 }} accessibilityLabel={"Chat with " + bot.name} />
              <StartNew bot={bot} />
            </View>
          )}
          {!!offline && <T variant="footnote" color="muted" center>{offline}</T>}
        </View>
        <Groups bot={bot} />
      </FaceScroll>
    </FacePage>
  );
}

/** New chat, and the first task, goal or space of a group that isn't on the page while it is empty. */
function StartNew({ bot }: { bot: Bot }) {
  const sees = useSees();
  const member = useMember();
  const canCreate = useCan("today", "create");
  const goals = useCapability("goal-workspaces-v1");
  const spaces = useCapability("spaces-v1");
  const actions = [
    { id: "chat", title: "New chat", image: "square.and.pencil" },
    ...(sees.work && !member ? [{ id: "work", title: "New task", image: "checklist" }] : []),
    ...(sees.board && canCreate && goals ? [{ id: "goal", title: "New goal", image: "target" }] : []),
    ...(sees.spaces && canCreate && spaces ? [{ id: "spaces", title: "New space", image: "square.grid.2x2" }] : []),
  ];
  const run = (id: string) => {
    if (id === "chat") void newBotChat(bot.id);
    else if (id === "work") router.push({ pathname: "/task/[id]", params: { id: "new", kind: "task", botId: bot.id } });
    else router.push(botHref(bot.id, id as BotView));
  };
  if (actions.length === 1) return <Button title="New chat" icon={SquarePen} variant="secondary" onPress={() => run("chat")} style={{ flexGrow: 1 }} />;
  return (
    <MenuView title={"New with " + bot.name} actions={actions} onPressAction={({ nativeEvent }) => run(nativeEvent.event)} shouldOpenOnLongPress={false} style={{ flexGrow: 1 }}>
      <Button title="New" icon={Plus} variant="secondary" />
    </MenuView>
  );
}

/** The one face here that moves: the bot the person is with. It rests once it is scrolled away. */
function Portrait({ bot, state }: { bot: Bot; state: FaceActivity }) {
  const ref = useRef<ComponentRef<typeof View>>(null);
  const moves = useFaceMotion(ref);
  return <View ref={ref} collapsable={false}><AvatarMotion on={moves}><BotAvatar bot={bot} state={state} size={148} /></AvatarMotion></View>;
}

/** A number, or nothing when it isn't known, or when only finished or archived things are left to find. */
const count = (open: number, rest: boolean, known: boolean) => (!known || (!open && rest) ? undefined : open);

function Groups({ bot }: { bot: Bot }) {
  const { colors } = useTheme();
  const synced = useReady();
  const sees = useSees();
  const bots = useBots();
  const primary = bots[0]?.id === bot.id;
  const board = usePart("board");
  const chats = usePart("chats");
  const runs = usePart("runs");
  const live = usePart("live");
  const routines = useRoutines();
  const following = usePart("improvement");
  const attention = useFaceAttention();
  const waiting = attention.attentionFor(bot.id);
  const aside = attention.dismissedFor(bot.id).length > 0;
  const every = useOwnTasks();
  const files = useArtifactList({ botId: bot.id, enabled: sees.files });
  const spaces = useBotSpaces(bot.id);
  const panels = usePart("panels");
  const workspaces = useCapability("goal-workspaces-v1");

  const cards = (kind: BoardItem["kind"]) => botCards(board, bot.id, kind).filter((card) => !card.parentGoalId).sort((a, b) => Number(!!a.read) - Number(!!b.read) || b.updatedAt - a.updatedAt);
  const shown = { feed: cards("feed"), idea: cards("idea"), goal: cards("goal") };
  const finished = (kind: BoardItem["kind"]) => botCards(board, bot.id, kind, undefined, true).length > 0;
  const threads = botThreads(chats, bot.id, { isRoutine: isQuietRoutineChat });
  const tasks = botTasks(every, bot.id, bots);
  const open = tasks.filter((task) => task.status !== "done");
  const work = useMemo(() => buildBotActivity({ botId: bot.id, runs, live, chats, routines }), [bot.id, runs, live, chats, routines]);
  // A finished turn whose thread is already listed above is left out here. One that failed always shows.
  const above = new Set(sees.threads ? threads.slice(0, PEEK).map((chat) => chat.id) : []);
  const turns = work.recent.filter((row) => row.kind !== "chat");
  const fresh = [...work.active, ...turns.filter((row) => row.topic === "error" || !row.chatId || !above.has(row.chatId)), ...work.upcoming];
  const activity = fresh.length ? fresh : turns;

  const groups = botPageGroups({
    updates: count(waiting.length, aside, synced),
    aside,
    // The person's topics are on the primary's Feed, and the follow-ups of every bot on its Goals.
    feed: count(shown.feed.length, primary || finished("feed"), !!board),
    idea: count(shown.idea.length, finished("idea"), !!board),
    goal: count(shown.goal.length, finished("goal") || (primary && !!following), !!board),
    threads: count(threads.length, !!chats && botThreads(chats, bot.id, { archived: true, isRoutine: isQuietRoutineChat }).length > 0, !!chats),
    work: count(open.length, tasks.length > 0, !!every),
    // The computer sends only the latest runs, so how many there are isn't known.
    activity: activity.length || !runs ? undefined : 0,
    files: files.loaded && !files.error && files.end ? files.items.length : undefined,
    // An app that is hidden is only found again in the full list.
    spaces: count(spaces.count ?? 0, spaces.spaces.some((one) => !!one.apps?.length), spaces.count !== undefined),
  }, sees);

  const card = (kind: "feed" | "idea" | "goal") => shown[kind].slice(0, PEEK).map((one) => (
    <Row key={one.id} title={one.title} titleLines={2} subtitle={ago(one.createdAt)} trailing={one.read ? undefined : <Dot size={8} />} chevron
      onPress={() => (kind === "goal" && workspaces ? openGoal(one.id) : router.push(botHref(bot.id, kind, one.id)))} />
  ));
  const peek: Record<Exclude<BotView, "edit">, () => ReactNode> = {
    // It lays out its own rows, so the section's move out to the edge is taken back.
    updates: () => <View style={{ marginHorizontal: space.lg }}><FaceAttention bot={bot} /></View>,
    feed: () => card("feed"),
    idea: () => card("idea"),
    goal: () => card("goal"),
    threads: () => threads.slice(0, PEEK).map((chat) => <ThreadLine key={chat.id} chat={chat} />),
    work: () => open.slice(0, PEEK).map((task) => <TaskRow key={task.id} task={task} bot={bot} />),
    activity: () => activity.slice(0, PEEK).map((row) => <BotActivityItem key={row.id} item={row} />),
    files: () => files.items.slice(0, PEEK).map((file) => <ArtifactRow key={file.id} artifact={file} />),
    spaces: () => {
      if (!spaces.on) return panels?.filter((panel) => panel.botId === bot.id).slice(0, PEEK).map((panel) => <Row key={panel.id} title={panel.title} chevron onPress={() => router.push(botHref(bot.id, "spaces"))} />);
      const apps = galleryApps(spaces.spaces).filter(({ app }) => !app.hidden);
      return [
        ...apps.map(({ app, space: one }) => <Row key={app.id} title={app.title} trailing={app.changed ? <Dot size={8} /> : undefined} chevron onPress={() => openPanel(one.id, app.id)} />),
        ...spaces.spaces.filter((one) => !one.apps).map((one) => <Row key={one.id} leading={<IconTile icon={spaceIcon(one)} color={colors.ink} />} title={spaceTitle(one)} subtitle={spaceLine(one)} trailing={one.changed > 0 ? <Dot size={8} /> : undefined} chevron onPress={() => openSpace(one.id)} />),
      ].slice(0, PEEK);
    },
  };
  if (!synced && !board && !chats) return <Loading />;
  return groups.map((group) => (
    <FaceSection key={group.view} title={group.title} count={group.count} onOpen={() => router.push(botHref(bot.id, group.view))}>{peek[group.view]()}</FaceSection>
  ));
}

/* ------------------------------------------------------------------ one group in full */

function Group({ bot, view, item }: { bot: Bot; view: BotView; item?: string }) {
  const sees = useSees();
  const primary = useBots()[0]?.id === bot.id;
  const [seen] = useState(makeSeenSignal);
  const title = VIEW_TITLES[view];
  const accent = accentOf(bot);
  if (view === "edit") return <BotEdit bot={bot} accent={accent} />;
  if (view !== "updates" && !sees[view === "feed" || view === "idea" || view === "goal" ? "board" : view])
    return <FacePage title={title} accent={accent}><NotShared view={view} /></FacePage>;
  if (view === "files") return <BotFiles botId={bot.id} title={title} accent={accent} item={item} />;
  if (view === "work") return <TaskBoard title={title} accent={accent} botId={bot.id} item={item} />;
  if (view === "threads") return <Threads bot={bot} title={title} accent={accent} item={item} />;
  return (
    <FacePage title={title} accent={accent} scroll={false}>
      <FaceScroll onViewportChange={seen.scrolled}>
        <T variant="subhead" color="muted">{bot.name}</T>
        {view === "updates" ? <Updates bot={bot} item={item} />
          : view === "activity" ? <BotActivity bot={bot} item={item} />
          : view === "spaces" ? <BotSpaces bot={bot} />
          : <BotCards bot={bot} kind={view} item={item} primary={primary} seen={seen} />}
      </FaceScroll>
    </FacePage>
  );
}

/** A role is one reason, and an older computer is another. */
function NotShared({ view }: { view: BotView }) {
  const member = useMember();
  const synced = useReady();
  if (!synced) return <Loading />;
  return view === "files" && !member ? <EmptyState title="Update the app on your computer" /> : <EmptyState title="This isn’t shared with you" text="Your team role can’t view it." />;
}

function Updates({ bot, item }: { bot: Bot; item?: string }) {
  const synced = useReady();
  const { attentionFor, dismissedFor } = useFaceAttention();
  const waiting = attentionFor(bot.id);
  const aside = dismissedFor(bot.id);
  const named = item ? [...waiting, ...aside].find((one) => one.requestId === item || one.itemId === item) : undefined;
  const opened = useRef(false);
  useEffect(() => {
    if (!named || opened.current) return;
    opened.current = true;
    openAttention(named);
  }, [named]);
  if (!synced) return <Loading />;
  return (
    <>
      {!!item && !named && !opened.current && <T variant="callout" color="muted">This was already answered, or it isn’t here any more.</T>}
      {waiting.length || aside.length ? <FaceAttention bot={bot} /> : <EmptyState title={bot.name + " needs nothing from you"} />}
    </>
  );
}

function ThreadLine({ chat }: { chat: ChatSummary }) {
  return <Row title={chat.title} titleLines={2} subtitle={ago(chat.time)} trailing={isUnreadChat(chat) ? <Dot size={8} /> : undefined} chevron onPress={() => openChat(chat.id)} />;
}

function Threads({ bot, title, accent, item }: { bot: Bot; title: string; accent: string; item?: string }) {
  const { colors } = useTheme();
  const synced = useReady();
  const chats = usePart("chats");
  const canChat = useCan("agents", "chat");
  const [query, setQuery] = useState("");
  const [archived, setArchived] = useState(false);
  const insets = useFaceInsets();
  const list = useMemo(() => botThreads(chats, bot.id, { archived, query, isRoutine: isQuietRoutineChat }), [chats, bot.id, archived, query]);
  const named = item ? chats?.find((chat) => chat.id === item) : undefined;
  const opened = useRef(false);
  useEffect(() => {
    if (!named || opened.current) return;
    opened.current = true;
    openChat(named.id);
  }, [named]);
  return (
    <FacePage title={title} accent={accent} scroll={false} actions={canChat ? <IconButton icon={SquarePen} label="New chat" variant="soft" size={48} onPress={() => void newBotChat(bot.id)} /> : undefined}>
      <FlatList data={list} keyExtractor={(chat) => chat.id} style={{ flex: 1 }} keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag"
        contentInsetAdjustmentBehavior="never" automaticallyAdjustKeyboardInsets showsVerticalScrollIndicator={false} contentContainerStyle={{ ...insets, paddingTop: space.sm }}
        ItemSeparatorComponent={() => <View style={{ height: StyleSheet.hairlineWidth, backgroundColor: colors.line }} />}
        ListHeaderComponent={
          <View style={{ gap: space.md, paddingBottom: space.md }}>
            <LinkBanner />
            <T variant="subhead" color="muted">{bot.name}</T>
            {synced && !!item && !named && <T variant="callout" color="muted">This thread isn’t here any more. It was deleted, or it isn’t shared with you.</T>}
            <Field value={query} onChangeText={setQuery} placeholder="Search threads" accessibilityLabel="Search threads" autoCapitalize="none" autoCorrect={false} returnKeyType="search" clearButtonMode="while-editing" />
            <View style={{ marginHorizontal: -space.lg }}><Row leading={<Archive size={24} color={colors.ink} strokeWidth={1.9} />} title="Archived" toggled={archived} onToggle={setArchived} /></View>
          </View>
        }
        ListEmptyComponent={!chats || !synced ? <Loading /> : <EmptyState title={query.trim() ? "No thread matches" : archived ? "Nothing archived" : "No threads yet"} />}
        renderItem={({ item: chat }) => <ThreadItem chat={chat} canChat={canChat} />} />
    </FacePage>
  );
}

/** A tap opens the thread; a hold files it. */
function ThreadItem({ chat, canChat }: { chat: ChatSummary; canChat: boolean }) {
  const line = (
    <Tap onPress={() => openChat(chat.id)} feel="select" sink={1} hitSlop={0} accessibilityRole="button" accessibilityLabel={[chat.title, isUnreadChat(chat) && "unread", ago(chat.time)].filter(Boolean).join(", ")}
      style={{ minHeight: 64, justifyContent: "center", paddingVertical: space.sm }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
        <T variant="callout" weight="500" numberOfLines={2} style={{ flex: 1 }}>{chat.title}</T>
        {isUnreadChat(chat) && <Dot size={8} />}
      </View>
      <T variant="footnote" color="muted">{[chat.pinned && "Pinned", ago(chat.time)].filter(Boolean).join(" · ")}</T>
    </Tap>
  );
  if (!canChat) return line;
  const actions = chat.archived ? [{ id: "restore", title: "Restore", image: "tray.and.arrow.up" }] : [
    { id: "pin", title: chat.pinned ? "Unpin" : "Pin", image: chat.pinned ? "pin.slash" : "pin" },
    { id: "archive", title: "Archive", image: "archivebox" },
  ];
  return (
    <HoldMenu title={chat.title} actions={actions} onPressAction={({ nativeEvent: { event } }) => void attempt(api.setChatFlags(chat.id, event === "pin" ? { pinned: !chat.pinned } : { archived: event === "archive" }), event === "pin" ? undefined : event === "archive" ? "Archived" : "Restored")}>
      {line}
    </HoldMenu>
  );
}
