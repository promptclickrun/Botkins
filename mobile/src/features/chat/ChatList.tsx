// The Threads tab: the title and its actions stay at the top; under them one list that scrolls as a
// whole. Search stays above the keyboard. The list filters to all chats, unread chats, the running
// ones or one of the person's sections; then channels, pinned chats, pinned messages, unread chats and chats by day,
// with archived chats under a row at the end. This file is the screen: what it
// asks the store for, the work over the whole chat array (which runs only when its inputs change),
// and the two panes. The list, its gestures and the drag are ChatBoard.tsx; the items are
// threadItems.ts; the rows are ThreadRows.tsx.
// The search field's pill follows T3 Code's (apps/mobile/src/components/ui/SearchField.tsx, MIT; see
// THIRD-PARTY-NOTICES.txt).
import { MenuView } from "@react-native-menu/menu";
import { router, useIsFocused } from "expo-router";
import { Ellipsis, PanelLeftClose, SquarePen } from "lucide-react-native";
import { memo, type ReactNode, startTransition, useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Keyboard, Platform, StyleSheet, View } from "react-native";
import type { Bot, ChatSummary, MessagePin, Section } from "@/link/types";
import { useBots, useCan, useCapability, useChats, useOnline, usePart, useSettings, useReady } from "@/state/hooks";
import { isRoutineChat } from "../../../link-host/routine-chat.mjs";
import { api, attempt, boundApi, startBotThread } from "@/state/link";
import { usePrefs } from "@/state/prefs";
import { canUseChat } from "@/features/home/homeBot";
import { paletteResults } from "@/features/home/searchModel";
import { useCanStartThread, useWorkAccess } from "@/features/home/useWorkAccess";
import { primaryMainChatId } from "@/state/homeTarget";
import { type AppState, useApp } from "@/state/store";
import { useInboxDay } from "@/state/useInboxDay";
import { useAppActive } from "@/state/useAppActive";
import { isTablet } from "@/ui/shape";
import { SearchDock } from "@/ui/SearchDock";
import { BackdropLayer, BotAvatar, CompactHeader, EmptyState, foldGap, Glass, IconButton, LinkBanner, listWidth, Loading, Mascot, radius, space, T, Tap, tint, useBackLayer, useEdgePaneRegistration, useFrozenWhenHidden, useOnShow, useShape, useTabReady, useTheme } from "@/ui";
import { ChatBoard, type ChatBoardFrame, useDropHold } from "./ChatBoard";
import { conversationGroups, isChannel } from "./channelRows";
import { useCanCreateTopicChannel } from "./useTopicChannelAccess";
import { useThreadsTabPress } from "./threadsTab";
import { ChatPane } from "./ChatScreen";
import { workersByChat } from "./childWork";
import { IPadThreadsSplit } from "./IPadThreadsDrawer";
import { openThreadPage } from "./navigate";
import { markChatsPageRead } from "./open";
import { openFromList, setChatListShown, toggleChatListShown, useChatSplit } from "./split";
import { messagePinKey, pinnedMessageRows } from "./messagePins";
import { useMessagePins } from "./useMessagePins";
import { ChatChips } from "./ChatChips";
import { arrangeChatsFlat, chatChips, type ChatFilter, chatsForFilter, runningFromKey, runningKey } from "./sections";
import { chatHaystack, createThreadItems, type ThreadEnv, type ThreadItem } from "./threadItems";
import { orderThreads } from "./threadsOrder";
import { chatsPageUnreadChats, isChatsPageArchived, isChatsPageChat } from "./unread";
import { useChildWork } from "./workers";

const NO_ITEMS: ThreadItem[] = [];
const NO_CHATS: ChatSummary[] = [];
// One array for "no sections yet", so the list is not told its sections changed on every redraw.
const NO_SECTIONS: Section[] = [];

/** An ordinary name search offers the same shortcut as @name. Only a tap creates a
 * thread. A late result must not replace a different search or a newly opened chat. */
function NewThreadMatches({ bots, query, clear }: { bots: Bot[]; query: string; clear: () => void }) {
  const access = useWorkAccess();
  const { colors, control } = useTheme();
  const [busy, setBusy] = useState<string | null>(null);
  const pending = useRef<string | null>(null);
  const choices = useMemo(() => {
    const available = bots.filter(bot => {
      const viewer = access(bot.id);
      return !bot.hidden && viewer?.live && canUseChat(viewer);
    });
    const term = query.startsWith("@") ? query.replace(/\s/g, "") : query;
    const results = paletteResults(term, { bots: available, chats: [], places: [], settings: [] });
    return results.slice(0, 3).map(result => available.find(bot => bot.id === result.target)!);
  }, [access, bots, query]);

  useLayoutEffect(() => () => { pending.current = null; }, []);
  const start = async (bot: Bot) => {
    if (pending.current) return;
    const { isCurrent } = boundApi();
    const taps = useChatSplit.getState().taps;
    pending.current = bot.id;
    setBusy(bot.id);
    const id = await attempt(startBotThread(bot.id));
    if (!pending.current) return;
    pending.current = null;
    setBusy(null);
    if (!id || !isCurrent() || taps !== useChatSplit.getState().taps) return;
    Keyboard.dismiss();
    clear();
    openFromList(id);
  };

  if (!choices.length) return null;
  return (
    <View>
      <T variant="subhead" weight="600" color="muted" accessibilityRole="header">New thread with</T>
      {choices.map(bot => (
        <Tap key={bot.id} sink={1} hitSlop={0} disabled={!!busy} onPress={() => void start(bot)}
          accessibilityLabel={["New thread with " + bot.name, bot.hostName].filter(Boolean).join(", ")}
          style={{ minHeight: control.row, flexDirection: "row", alignItems: "center", gap: space.md }}>
          <BotAvatar bot={bot} size={44} still />
          <View style={{ flex: 1, minWidth: 0 }}>
            <T variant="headline" numberOfLines={1}>{bot.name}</T>
            {!!(bot.hostName || bot.role) && <T variant="footnote" numberOfLines={1} color="muted">{bot.hostName || bot.role}</T>}
          </View>
          {busy === bot.id ? <T variant="footnote" color="muted">Opening…</T> : <SquarePen size={18} color={colors.muted} strokeWidth={2.2} />}
        </Tap>
      ))}
    </View>
  );
}

async function openPinnedMessage(chat: ChatSummary, pin: MessagePin) {
  if (pin.fork && pin.fork !== chat.activeFork) {
    const switched = await attempt(api.changeMainFork(chat.id, "switch", pin.fork, chat.activeFork));
    if (!switched) return;
  }
  openFromList(chat.id, messagePinKey(pin));
}
const openPin = (chat: ChatSummary, pin: MessagePin) => void openPinnedMessage(chat, pin);

/** The list's actions, the same in every view. Sections opens the one place that manages them all. */
function MoreMenu({ unread, filing, showRoutines, onToggleRoutines }: { unread: boolean; filing: boolean; showRoutines?: boolean; onToggleRoutines?: () => void }) {
  const { colors, dark } = useTheme();
  const actions = [
    ...(unread ? [{ id: "read", title: "Mark all as read", image: "envelope.open" }] : []),
    ...(onToggleRoutines ? [{ id: "routines", title: "Show routine chats", image: "repeat", state: showRoutines ? ("on" as const) : ("off" as const) }] : []),
    ...(filing ? [{ id: "sections", title: "Sections", image: "folder" }] : []),
  ];
  if (!actions.length) return null;
  return (
    <MenuView
      title="Threads"
      actions={actions}
      onPressAction={({ nativeEvent }) => {
        if (nativeEvent.event === "read") void markChatsPageRead();
        else if (nativeEvent.event === "routines") onToggleRoutines?.();
        else if (nativeEvent.event === "sections") openSections();
      }}
    >
      <View accessible accessibilityRole="button" accessibilityLabel="More" style={{ width: 44, height: 44 }}>
        <Glass interactive tintColor={tint(colors.surface, dark ? 0.28 : 0.42)} style={{ width: 44, height: 44, borderRadius: 22, alignItems: "center", justifyContent: "center" }}>
          <Ellipsis size={20} color={colors.ink} strokeWidth={2.2} />
        </Glass>
      </View>
    </MenuView>
  );
}

/** The list's header, which scrolls with the rows: the link banner, then the filters (or what stands in for the list while there is none). */
function ThreadsHeader({ frame, children }: { frame: ChatBoardFrame; children: ReactNode }) {
  return (
    <View style={{ paddingLeft: frame.left, paddingRight: frame.right, paddingBottom: space.sm, gap: space.xl }}>
      <LinkBanner animate={false} />
      {children}
    </View>
  );
}

const leaveSplitPane = () => useChatSplit.setState({ id: null, pin: undefined, target: undefined });
const newThread = () => router.push({ pathname: "/chat/new", params: { fromThreads: "1" } });
const openSections = () => router.push("/chat/sections");
const openBookList = () => setChatListShown(true);
const closeList = () => setChatListShown(false);

// The chats with a turn under way, as one string: the screen hears of a turn starting or ending, and
// of nothing else `live` carries. Worked out once per `live`, whoever asks.
let keyedLive: AppState["parts"]["live"];
let keyOfLive = "";
function selectRunning(state: AppState): string {
  const live = state.parts.live;
  if (live !== keyedLive) {
    keyedLive = live;
    keyOfLive = runningKey(live);
  }
  return keyOfLive;
}

const ChatListSidebar = memo(function ChatListSidebar({
  ready,
  active,
  inner,
  pickedId,
  onCollapse,
}: {
  ready: boolean;
  active: boolean;
  /** The list is the first of two panes, so its right side meets the chat, not the rail. */
  inner: boolean;
  pickedId: string | null;
  onCollapse?: () => void;
}) {
  const focused = useIsFocused();
  const shown = useAppActive(useOnShow(active && focused));
  const rawChats = useChats();
  const rawBots = useBots();
  const rawSynced = useReady();
  const rawRunning = useApp(selectRunning);
  const rawSettings = useSettings();
  const rawHeld = usePart("chatSections");
  const rawProjects = usePart("projects");
  const rawCanCreateChannel = useCanCreateTopicChannel();
  const rawChildWork = useChildWork();
  // Freeze store snapshots while another tab is in front OR while the iPad side menu is collapsed
  // so background chat/live updates don't re-render the hidden sidebar.
  const frozen = useFrozenWhenHidden(
    {
      chats: rawChats,
      allBots: rawBots,
      synced: rawSynced,
      running: rawRunning,
      settings: rawSettings,
      held: rawHeld,
      projects: rawProjects,
      canCreateChannel: rawCanCreateChannel,
      childWork: rawChildWork,
    },
    shown,
  );
  const { chats: storeChats, allBots, synced, running, settings, held, childWork, canCreateChannel } = frozen;

  const { colors } = useTheme();
  const backdrop = usePrefs((prefs) => prefs.backdrop);
  const hasBackdrop = backdrop !== "clean";
  // Beside the side rail on iPhone Duo, and with no room for a tab bar that is in the rail.
  const shape = useShape();
  const { insets } = shape.viewport;
  const frame = useMemo<ChatBoardFrame>(
    () => ({
      // The title bar above the list takes the status bar's room.
      top: space.xs,
      bottom: space.sm,
      left: space.xl + shape.left,
      right: inner ? space.lg : space.xl + shape.right,
      edgeTop: insets.top,
    }),
    [insets.top, shape.left, shape.right, inner],
  );

  const [query, setQuery] = useState("");
  // Null until the person taps a chip: the screen opens on the leftmost one.
  const [filter, setFilter] = useState<ChatFilter | null>(null);
  const chipOrder = usePrefs((prefs) => prefs.chatChipOrder);
  const canChat = useCan("agents", "chat");
  const canStart = useCanStartThread(useCan("chats", "create"));
  const canView = useCan("agents", "view");
  const online = useOnline();
  const unified = useApp((state) => state.unified);
  // With the chat open beside the list (two panes), its row is marked.
  const paneActive = useChatSplit((split) => split.active);
  const markedId = paneActive ? pickedId : null;
  const showRoutineChats = !!settings?.showRoutineChats;
  // The person's own sections ("chat-sections-v1"). Without them the list is as it always was.
  const filing = useCapability("chat-sections-v1");
  const sections = filing ? (held ?? NO_SECTIONS) : undefined;
  // A dropped chat shows where it was put at once, until the computer's own state arrives.
  const hold = useDropHold(storeChats, sections);
  const chats = hold.shown;
  const dropNow = useRef(hold.drop);
  useLayoutEffect(() => {
    dropNow.current = hold.drop;
  });
  const onDrop = useCallback((chatId: string, group: string) => dropNow.current(chatId, group), []);

  const hasRoutineChats = useMemo(() => chats.some((chat) => isRoutineChat(chat)), [chats]);
  const hasChannels = useMemo(() => chats.some(isChannel), [chats]);
  const toggleRoutineChats = useCallback(() => void attempt(api.setPreferences({ showRoutineChats: !showRoutineChats })), [showRoutineChats]);

  const bots = useMemo(() => new Map(allBots.map((bot) => [bot.id, bot])), [allBots]);
  const projects = useMemo(() => new Map(frozen.projects?.map(project => [project.id, project])), [frozen.projects]);
  const needle = query.trim().toLowerCase();
  const deferredNeedle = useDeferredValue(needle);
  const listOptions = useMemo(() => ({ showRoutineChats, selectedChatId: pickedId, query: deferredNeedle }), [showRoutineChats, pickedId, deferredNeedle]);
  const conversations = useMemo(() => chats.filter((chat) => isChatsPageChat(chat, listOptions)), [chats, listOptions]);
  const archived = useMemo(() => chats.filter((chat) => isChatsPageArchived(chat, listOptions)), [chats, listOptions]);
  const primaryMain = useApp(primaryMainChatId);
  const unreadIds = useMemo(() => new Set(chatsPageUnreadChats(chats, primaryMain).map((chat) => chat.id)), [chats, primaryMain]);
  const unreadCount = unreadIds.size;
  const runningIds = useMemo(() => runningFromKey(running), [running]);
  const runningCount = useMemo(() => conversations.filter((chat) => runningIds.has(chat.id) && (chat.id !== primaryMain || chat.pinned)).length, [conversations, runningIds, primaryMain]);
  const chips = useMemo(() => chatChips(sections, unreadCount, canView, runningCount, chipOrder), [sections, unreadCount, canView, runningCount, chipOrder]);
  // A chip that is gone (a deleted section, or Unread for someone who can't read) goes back to the first one.
  const picked: ChatFilter = filter && chips.some((chip) => chip.value === filter) ? filter : (chips[0]?.value ?? "all");
  // The chip shows as chosen on the press frame; the list follows in the next commit. A windowed
  // list draws a screenful either way, so nothing stands in for it meanwhile.
  const deferredPicked = useDeferredValue(picked);
  // Searching reveals matches in closed groups and the archive. Clearing restores the list.
  const [browseFolds, setBrowseFolds] = useState(() => new Set(["archived", "channels:more"]));
  const [searchFolds, setSearchFolds] = useState(() => new Set<string>());
  const changeQuery = useCallback((text: string) => {
    setQuery(text);
    if (!text.trim()) setSearchFolds(current => current.size ? new Set<string>() : current);
  }, []);
  const folded = deferredNeedle ? searchFolds : browseFolds;
  // Keep the board's callbacks stable when entering or leaving search. Changing its
  // context would redraw every row, including the matches that stayed in place.
  const foldTarget = useRef(setBrowseFolds);
  useLayoutEffect(() => {
    foldTarget.current = deferredNeedle ? setSearchFolds : setBrowseFolds;
  }, [deferredNeedle]);
  const archiveOpen = !folded.has("archived");
  const onPickFilter = useCallback((next: ChatFilter) => {
    setFilter(next);
  }, []);
  const onToggleGroup = useCallback((key: string) => {
    foldTarget.current((current) => {
      const next = new Set(current);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  }, []);
  const onToggleArchived = useCallback(() => {
    startTransition(() => onToggleGroup("archived"));
  }, [onToggleGroup]);
  const today = useInboxDay(shown && ready && synced && (conversations.length > 0 || (archiveOpen && archived.length > 0)));

  // What the chips and the search leave, in order. All of it is over the whole chat array, so it
  // runs only when a chat, the chip, the search or the running set changes: never for a redraw.
  const listed = useMemo(() => {
    const matches = (chat: ChatSummary) => !deferredNeedle || chatHaystack(chat, bots, projects).includes(deferredNeedle);
    const shown = chatsForFilter(conversations, deferredPicked, sections, unreadIds, runningIds).filter(matches);
    const browsing = deferredPicked === "all" && !deferredNeedle;
    // Search and sections still find the primary bot's Main chat; the other views leave it to Chat.
    const onChatTab = deferredNeedle || deferredPicked.startsWith("section:") ? undefined : primaryMain;
    const { channels, threads } = conversationGroups(shown, browsing, runningIds, onChatTab);
    const archivedHere = (deferredNeedle || deferredPicked.startsWith("section:") ? chatsForFilter(archived, deferredPicked, sections, unreadIds, runningIds) : archived).filter(matches);
    return {
      channels,
      browsing,
      canCreateChannel: browsing && canCreateChannel,
      pinned: orderThreads(threads.filter((chat) => chat.pinned), runningIds),
      groups: arrangeChatsFlat(threads, sections, { active: runningIds, today }),
      archivedCount: archivedHere.length,
      // Archived chats go by when they last finished, never first for working: they are put away.
      archived: archiveOpen ? orderThreads(archivedHere) : NO_CHATS,
    };
  }, [conversations, archived, bots, projects, canCreateChannel, deferredNeedle, deferredPicked, sections, unreadIds, runningIds, archiveOpen, today, primaryMain]);
  const { forChat, setPin } = useMessagePins();
  const pins = useMemo(() => pinnedMessageRows(chatsForFilter(chats, deferredPicked, sections, unreadIds, runningIds), bots, deferredNeedle, forChat),
    [chats, deferredPicked, sections, unreadIds, runningIds, bots, deferredNeedle, forChat]);
  const onUnpinMessage = useCallback((chat: ChatSummary, pin: MessagePin) => void attempt(setPin(chat, pin, false), "Message unpinned"), [setPin]);
  // Subagents and teammates under their chat ("child-work-v1"), looked up once for the list.
  const workers = useMemo(() => (childWork ? workersByChat(childWork, chats) : undefined), [childWork, chats]);

  const env = useMemo<ThreadEnv>(
    () => ({ bots, projects, unified, canView, canChat, movable: canChat && !!sections, markedId, workers, running: runningIds }),
    [bots, projects, unified, canView, canChat, sections, markedId, workers, runningIds],
  );
  const emptyText = deferredNeedle
    ? hasChannels ? "No matches" : "No matching threads"
    : deferredPicked === "unread"
      ? "No unread threads"
      : deferredPicked === "running"
        ? "No threads running right now"
        : deferredPicked === "all" && !showRoutineChats && hasRoutineChats
          ? "Routine chats are hidden"
          : deferredPicked === "all"
            ? "No threads"
            : "No threads here yet";
  // The items keep their objects while their rows are the same (threadItems.ts).
  const [build] = useState(createThreadItems);
  const built = useMemo(() => build({ ...listed, folded, pins, emptyText, archivedOpen: archiveOpen, env }), [build, listed, folded, pins, emptyText, archiveOpen, env]);

  const empty = synced && chats.length === 0;
  const waiting = !ready || !synced;
  const nothing = empty && !canCreateChannel && !sections?.length && !deferredNeedle;
  const items = waiting || nothing ? NO_ITEMS : built;
  const showSearch = !waiting && (chats.length > 0 || (canStart && allBots.length > 0));
  const searchLabel = hasChannels ? "Search channels and threads" : "Search threads";
  const routineChip = online && canView && (hasRoutineChats || showRoutineChats);

  const bar = (
    <CompactHeader
      title="Threads"
      embedded={inner}
      top={insets.top}
      left={frame.left}
      right={frame.right}
      actions={
        <>
          <MoreMenu
            unread={unreadCount > 0 && canView}
            filing={!!sections && canView}
            showRoutines={showRoutineChats}
            onToggleRoutines={routineChip ? toggleRoutineChats : undefined}
          />
          {canStart && <IconButton icon={SquarePen} label="New thread" variant="accent" size={44} onPress={newThread} />}
          {onCollapse && <IconButton icon={PanelLeftClose} label="Collapse threads menu" size={44} onPress={onCollapse} />}
        </>
      }
    />
  );
  const header = (
    <ThreadsHeader frame={frame}>
      {waiting ? (
        shown ? <Loading /> : null
      ) : nothing ? (
        <EmptyState art={<Mascot size={104} />} title="No threads yet" action={canStart ? "New thread" : undefined} onAction={canStart ? newThread : undefined} />
      ) : (
        <View style={{ gap: space.md }}>
          {shown && canStart && !!deferredNeedle && (
            <NewThreadMatches key={deferredNeedle} bots={allBots} query={deferredNeedle} clear={() => changeQuery("")} />
          )}
          {(chips.length > 1 || (sections && canView) || routineChip) && (
            <ChatChips
              chips={chips}
              picked={picked}
              saved={chipOrder}
              onPick={onPickFilter}
              showRoutines={showRoutineChats}
              onToggleRoutines={routineChip ? toggleRoutineChats : undefined}
            />
          )}
        </View>
      )}
    </ThreadsHeader>
  );

  return (
    <View style={{ flex: 1, backgroundColor: hasBackdrop ? "transparent" : colors.canvas }}>
      {hasBackdrop && <BackdropLayer backdrop={backdrop} />}
      <ChatBoard shown={shown} today={today} search={deferredNeedle} onToggleGroup={onToggleGroup}
        items={items} bar={bar} header={header} sections={sections} bots={allBots} frame={frame}
        onDrop={onDrop} onToggleArchived={onToggleArchived} onOpenPin={openPin} onUnpinMessage={onUnpinMessage} />
      {showSearch ? (
        <SearchDock value={query} onChangeText={changeQuery} left={frame.left} right={frame.right} enabled={shown}
          placeholder={canStart && !inner && !hasChannels ? "Search threads or bots" : searchLabel}
          accessibilityLabel={canStart ? searchLabel + " or type a bot name to start a new thread" : searchLabel} />
      ) : <View style={{ height: shape.tabRoom + insets.bottom }} />}
    </View>
  );
});

function ChatListScreen({ ready }: { ready: boolean }) {
  const { colors } = useTheme();
  const chats = useChats();
  const settings = useSettings();
  const shape = useShape();
  const { width, height } = shape.viewport;
  // Room for the list beside a chat.
  const room = shape.wide && shape.pose !== "laptop" && !(shape.duo && height >= width && shape.pose !== "book");
  const tablet = isTablet({ width, height, ios: Platform.OS === "ios", pad: Platform.OS === "ios" && Platform.isPad });
  // iPhone Duo keeps the chosen chat in this tab in every pose: folding or opening the phone, or
  // showing Threads, only moves the list around it. The chat is never made again (duo-chat-continuity).
  const duo = !!shape.duo && !tablet;
  const split = room || duo;
  const pickedId = useChatSplit((state) => state.id);
  const panePin = useChatSplit((state) => state.pin);
  const target = useChatSplit((state) => state.target);
  const taps = useChatSplit((state) => state.taps);
  // A temporary sidebar closes on a pose change. Back to the full list is a
  // navigation choice and survives rotation and folding until the next pick.
  const listShown = useChatSplit((state) => (tablet ? false : state.listShown));
  const [mainList, setMainList] = useState(false);
  useLayoutEffect(() => {
    setMainList(false);
  }, [tablet, pickedId, taps]);
  useLayoutEffect(() => {
    if (!tablet) closeList();
  }, [tablet, pickedId, taps, shape.pose, shape.wide]);

  const showRoutineChats = !!settings?.showRoutineChats;
  const firstShownId = useMemo(() => {
    if (!room || pickedId) return null;
    const first = chats.find((chat) => (!chat.main || chat.pinned) && isChatsPageChat(chat, { showRoutineChats, selectedChatId: null, query: "" }));
    return first?.id ?? null;
  }, [room, pickedId, chats, showRoutineChats]);
  const paneId = pickedId ?? firstShownId;
  const focused = useIsFocused();
  // Give the second slot to work instead of squeezing three columns into the inner display.
  const [workFor, setWorkFor] = useState<string | null>(null);
  const flat = room && shape.pose === "flat";
  const canSwap = duo && flat && width - shape.left - shape.right >= 720;
  // A choice to focus on the chat survives temporary work, rotations and cover visits.
  // The overlaid list still closes on selection and never changes the docked preference.
  const [collapsed, setCollapsed] = useState(false);
  const workBeside = canSwap && !!workFor && workFor === paneId;
  const toggled = !tablet && !!paneId && split;
  const visible = flat ? (mainList || !collapsed) && !workBeside : mainList || listShown;
  const collapse = useCallback(() => {
    setMainList(false);
    if (flat) setCollapsed(true);
    else closeList();
  }, [flat]);
  const showDock = useCallback(() => setCollapsed(false), []);
  const backToThreads = useCallback(() => setMainList(true), []);
  const reveal = flat ? showDock : room ? openBookList : backToThreads;
  useThreadsTabPress(() => {
    if (!split || !paneId) return;
    if (tablet) setChatListShown(true);
    else reveal();
  });
  useEdgePaneRegistration({
    active: focused && toggled && !visible && !workBeside,
    leading: { open: reveal, label: "Threads", chat: true },
  });
  useBackLayer("route", backToThreads, focused && toggled && !room && !visible);
  useBackLayer("pane", collapse, focused && toggled && !flat && visible && (room || !mainList));
  useLayoutEffect(() => {
    useChatSplit.setState({ active: split });
  }, [split]);
  // The newest chat is open beside the list until the person picks another (its row is marked).
  useEffect(() => {
    if (split && paneId && !pickedId && !useChatSplit.getState().id) useChatSplit.setState({ id: paneId });
  }, [split, paneId, pickedId]);
  // A picked chat that the list had and lost (deleted elsewhere) is let go.
  const had = useRef<string | null>(null);
  useEffect(() => {
    if (!pickedId) return;
    if (chats.some((chat) => chat.id === pickedId)) had.current = pickedId;
    else if (had.current === pickedId) leaveSplitPane();
  }, [chats, pickedId]);
  // The list must be under the compact page, not a picker or the tab that started the chat.
  useLayoutEffect(() => {
    if (split || !focused || !pickedId || useChatSplit.getState().id !== pickedId) return;
    useChatSplit.setState({ id: null, pin: undefined, target: undefined, pushed: pickedId });
    openThreadPage({ id: pickedId, ...(target?.id === pickedId && target), ...(panePin && { pin: panePin }) });
  }, [split, pickedId, panePin, target, focused]);

  if (!split) return <View style={{ flex: 1, ...shape.margins }}><ChatListSidebar ready={ready} active inner={false} pickedId={pickedId} /></View>;

  // Tablets (iPad, Android tablets, opened foldables): flush edge-attached sidebar with Auto-close (zero-reflow slide) or Sticky (docked) mode
  // plus edge drag-to-resize. ChatPane stays memoized and insulated from menu toggle state.
  if (tablet) {
    if (!paneId) return <ChatListSidebar ready={ready} active inner={false} pickedId={pickedId} />;
    return (
      <IPadThreadsSplit
        shape={shape}
        chatPane={<ChatPane id={paneId} panePin={panePin} onLeave={leaveSplitPane} onOpen={openFromList} onList={toggleChatListShown} />}
        renderSidebar={({ active, onCollapse }) => (
          <ChatListSidebar ready={ready} active={active} inner pickedId={pickedId} onCollapse={onCollapse} />
        )}
      />
    );
  }

  // Non-tablet wide (iPhone Duo / foldables): one tree in every pose, so the chat keeps its place in
  // it and is never made again. Only the list's slot changes: beside the chat (flat, the first page
  // in book pose), over it (the cover or tabletop's top page) or gone.
  const list = !paneId ? (room ? "beside" : "full") : !visible ? "hidden" : room ? "beside" : "over";
  const over = list === "over";
  const gap = foldGap(shape);
  const beside = list === "beside";
  const available = width - shape.left - shape.right - (shape.margins.marginRight ?? 0);
  const overlayWidth = mainList ? available : Math.min(380, Math.max(0, available - 44));
  return (
    <View style={{ flex: 1, flexDirection: "row", backgroundColor: colors.canvas }}>
      {list !== "hidden" && (
        <View style={beside ? { width: shape.left + listWidth(shape, width) } : over ? [StyleSheet.absoluteFill, { zIndex: 1 }] : { flex: 1, ...shape.margins }}
          accessibilityViewIsModal={over} onAccessibilityEscape={over && !mainList ? collapse : undefined}>
          {over && !mainList && <Tap accessibilityLabel="Close threads menu" onPress={collapse} sink={1} feel="none" hitSlop={0}
            style={[StyleSheet.absoluteFill, { backgroundColor: colors.scrim }]} />}
          <View style={over ? { flex: 1, width: shape.left + overlayWidth + (mainList ? shape.right : 0), marginBottom: shape.margins.marginBottom, backgroundColor: colors.canvas } : { flex: 1 }}>
            <ChatListSidebar ready={ready} active inner={beside || (over && !mainList)} pickedId={pickedId} onCollapse={toggled ? collapse : undefined} />
          </View>
        </View>
      )}
      {/* In book pose the fold is the gap between the pages; flat, a hairline. */}
      {list === "beside" && <View style={{ width: gap || StyleSheet.hairlineWidth, backgroundColor: gap ? colors.canvas : colors.line }} />}
      {paneId ? (
        <View style={{ flex: 1, paddingLeft: list === "beside" ? 0 : shape.left, paddingRight: shape.right }}
          pointerEvents={over ? "none" : "auto"} accessibilityElementsHidden={over} importantForAccessibility={over ? "no-hide-descendants" : "auto"}>
          <ChatPane id={paneId} panePin={panePin} onLeave={leaveSplitPane} onOpen={openFromList}
            onList={toggled ? visible ? collapse : reveal : undefined} listShown={visible}
            beside={beside} covered={over} compact={duo && !room} onWork={canSwap ? setWorkFor : undefined} />
          {beside && !flat && <Tap accessibilityLabel="Close threads menu" onPress={collapse} sink={1} feel="none" hitSlop={0} style={StyleSheet.absoluteFill} />}
        </View>
      ) : room ? (
        <View style={{ flex: 1, paddingRight: shape.right }}>
          <EmptyState art={<Mascot size={88} />} title="No chat open" />
        </View>
      ) : null}
    </View>
  );
}

export default function ChatList() {
  const ready = useTabReady();
  return <ChatListScreen ready={ready} />;
}
