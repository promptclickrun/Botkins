// The Threads tab: the title and its actions stay at the top; under them one list that scrolls as a
// whole. Its header is the link banner, search, and chips for every chat, the unread ones, the running
// ones or one of the person's sections; then the pinned chats as rows of faces, pinned messages, the rest newest first
// under "Recent", and the archived ones under a row at the end. This file is the screen: what it
// asks the store for, the work over the whole chat array (which runs only when its inputs change),
// and the two panes. The list, its gestures and the drag are ChatBoard.tsx; the items are
// threadItems.ts; the rows are ThreadRows.tsx.
// The search field's pill follows T3 Code's (apps/mobile/src/components/ui/SearchField.tsx, MIT; see
// THIRD-PARTY-NOTICES.txt).
import { MenuView } from "@react-native-menu/menu";
import { router, useIsFocused } from "expo-router";
import { Ellipsis, FolderPlus, PanelLeftClose, Search, SquarePen, X } from "lucide-react-native";
import { memo, type ReactNode, startTransition, useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Platform, StyleSheet, TextInput, useWindowDimensions, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { ChatSummary, MessagePin, Section } from "@/link/types";
import { useBots, useCan, useCapability, useChats, useOnline, usePart, useSettings, useReady } from "@/state/hooks";
import { isRoutineChat } from "../../../link-host/routine-chat.mjs";
import { api, attempt } from "@/state/link";
import { usePrefs } from "@/state/prefs";
import { useCanStartThread } from "@/features/home/useWorkAccess";
import { type AppState, useApp } from "@/state/store";
import { isTablet } from "@/ui/shape";
import { BackdropLayer, Chip, CompactHeader, EmptyState, foldGap, Glass, IconButton, LinkBanner, listWidth, Loading, Mascot, radius, space, Tap, tint, useBackLayer, useEdgePaneRegistration, useFrozenWhenHidden, useOnShow, useShape, useTabReady, useTheme } from "@/ui";
import { ChatBoard, type ChatBoardFrame, useDropHold } from "./ChatBoard";
import { ChatPane } from "./ChatScreen";
import { workersByChat } from "./childWork";
import { IPadThreadsSplit } from "./IPadThreadsDrawer";
import { openChat } from "./navigate";
import { markChatsPageRead } from "./open";
import { openFromList, setChatListShown, toggleChatListShown, useChatSplit } from "./split";
import { newSection, runSectionAction, sectionActions } from "./sectionMenus";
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

/** A pill: the magnifier, the words, and a clear button once there are some. */
function SearchField({ value, onChange }: { value: string; onChange: (text: string) => void }) {
  const { colors, dark, type, control } = useTheme();
  const hasBackdrop = usePrefs((prefs) => prefs.backdrop !== "clean");
  return (
    <View
      style={[
        { height: control.field, flexDirection: "row", alignItems: "center", gap: space.sm, paddingLeft: space.lg, borderRadius: radius.pill },
        hasBackdrop ? { backgroundColor: tint(colors.surface, dark ? 0.58 : 0.78), borderWidth: StyleSheet.hairlineWidth, borderColor: tint(colors.line, 0.75) } : { backgroundColor: colors.sunken },
      ]}
    >
      <Search size={17} color={colors.muted} strokeWidth={2.3} />
      <TextInput
        value={value}
        onChangeText={onChange}
        placeholder="Search"
        placeholderTextColor={colors.faint}
        keyboardAppearance={dark ? "dark" : "light"}
        selectionColor={colors.accent}
        autoCorrect={false}
        returnKeyType="search"
        clearButtonMode="never"
        maxFontSizeMultiplier={1.3}
        accessibilityLabel="Search chats"
        style={[type.callout, { flex: 1, color: colors.ink, paddingVertical: 0, height: control.field }]}
      />
      {!!value && (
        <Tap onPress={() => onChange("")} accessibilityLabel="Clear search" feel="select" sink={0.9} style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}>
          <View style={{ width: 18, height: 18, borderRadius: 9, backgroundColor: colors.faint, alignItems: "center", justifyContent: "center" }}>
            <X size={12} color={colors.sunken} strokeWidth={3} />
          </View>
        </Tap>
      )}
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

/** Thread list actions, plus management for the selected custom section. */
function MoreMenu({ unread, filing, section, showRoutines, onToggleRoutines }: { unread: boolean; filing: boolean; section?: Section; showRoutines?: boolean; onToggleRoutines?: () => void }) {
  const { colors, dark } = useTheme();
  const actions = [
    ...(unread ? [{ id: "read", title: "Mark all as read", image: "envelope.open" }] : []),
    ...(onToggleRoutines ? [{ id: "routines", title: "Show routine chats", image: "repeat", state: showRoutines ? ("on" as const) : ("off" as const) }] : []),
    ...(filing ? [{ id: "section", title: "New section…", image: "folder.badge.plus" }] : []),
    ...(section ? sectionActions(section) : []),
  ];
  if (!actions.length) return null;
  return (
    <MenuView
      title={section?.name ?? "Threads"}
      actions={actions}
      onPressAction={({ nativeEvent }) => {
        if (nativeEvent.event === "read") void markChatsPageRead();
        else if (nativeEvent.event === "routines") onToggleRoutines?.();
        else if (nativeEvent.event === "section") newSection();
        else if (section) runSectionAction(section, nativeEvent.event);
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

/** The list's header, which scrolls with the rows: the link banner, then search and the chips (or what stands in for the list while there is none). */
function ThreadsHeader({ frame, children }: { frame: ChatBoardFrame; children: ReactNode }) {
  return (
    <View style={{ paddingLeft: frame.left, paddingRight: frame.right, paddingBottom: space.sm, gap: space.xl }}>
      <LinkBanner />
      {children}
    </View>
  );
}

const leaveSplitPane = () => useChatSplit.setState({ id: null, pin: undefined });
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

/** The time, kept to the half minute while the list is on show: a row's "5m" is redrawn when it becomes "6m". */
function useNow(active: boolean): number {
  const shown = useOnShow() && active;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!shown) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [shown]);
  return now;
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
  const rawChats = useChats();
  const rawBots = useBots();
  const rawSynced = useReady();
  const rawRunning = useApp(selectRunning);
  const rawSettings = useSettings();
  const rawHeld = usePart("chatSections");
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
      childWork: rawChildWork,
    },
    active,
  );
  const { chats: storeChats, allBots, synced, running, settings, held, childWork } = frozen;

  const { colors } = useTheme();
  const backdrop = usePrefs((prefs) => prefs.backdrop);
  const hasBackdrop = backdrop !== "clean";
  const insets = useSafeAreaInsets();
  // Beside the side rail on iPhone Duo, and with no room for a tab bar that is in the rail.
  const shape = useShape();
  const { height } = useWindowDimensions();
  const frame = useMemo<ChatBoardFrame>(
    () => ({
      // The title bar above the list takes the status bar's room.
      top: space.xs,
      bottom: shape.tabRoom + insets.bottom + space.xxl,
      left: space.xl + shape.left,
      right: inner ? space.lg : space.xl + shape.right,
      edgeTop: insets.top,
      edgeBottom: height - shape.tabRoom - insets.bottom,
    }),
    [insets.top, insets.bottom, shape.tabRoom, shape.left, shape.right, inner, height],
  );

  const [query, setQuery] = useState("");
  const [showArchived, setShowArchived] = useState(false);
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
  const toggleRoutineChats = useCallback(() => void attempt(api.setPreferences({ showRoutineChats: !showRoutineChats })), [showRoutineChats]);

  const bots = useMemo(() => new Map(allBots.map((bot) => [bot.id, bot])), [allBots]);
  const needle = query.trim().toLowerCase();
  const deferredNeedle = useDeferredValue(needle);
  const listOptions = useMemo(() => ({ showRoutineChats, selectedChatId: pickedId, query: deferredNeedle }), [showRoutineChats, pickedId, deferredNeedle]);
  const conversations = useMemo(() => chats.filter((chat) => isChatsPageChat(chat, listOptions)), [chats, listOptions]);
  const archived = useMemo(() => chats.filter((chat) => isChatsPageArchived(chat, listOptions)), [chats, listOptions]);
  const unreadIds = useMemo(() => new Set(chatsPageUnreadChats(chats).map((chat) => chat.id)), [chats]);
  const unreadCount = unreadIds.size;
  const runningIds = useMemo(() => runningFromKey(running), [running]);
  const runningCount = useMemo(() => conversations.filter((chat) => runningIds.has(chat.id)).length, [conversations, runningIds]);
  const chips = useMemo(() => chatChips(sections, unreadCount, canView, runningCount, chipOrder), [sections, unreadCount, canView, runningCount, chipOrder]);
  // A chip that is gone (a deleted section, or Unread for someone who can't read) goes back to the first one.
  const picked: ChatFilter = filter && chips.some((chip) => chip.value === filter) ? filter : (chips[0]?.value ?? "all");
  // The chip shows as chosen on the press frame; the list follows in the next commit. A windowed
  // list draws a screenful either way, so nothing stands in for it meanwhile.
  const deferredPicked = useDeferredValue(picked);
  const deferredShowArchived = useDeferredValue(showArchived);
  const onPickFilter = useCallback((next: ChatFilter) => {
    setFilter(next);
  }, []);
  const onToggleArchived = useCallback(() => {
    startTransition(() => setShowArchived((shown) => !shown));
  }, []);

  // What the chips and the search leave, in order. All of it is over the whole chat array, so it
  // runs only when a chat, the chip, the search or the running set changes: never for a redraw.
  const listed = useMemo(() => {
    const matches = (chat: ChatSummary) => !deferredNeedle || chatHaystack(chat, bots).includes(deferredNeedle);
    const shown = chatsForFilter(conversations, deferredPicked, sections, unreadIds, runningIds).filter(matches);
    const archivedHere = (deferredPicked.startsWith("section:") ? chatsForFilter(archived, deferredPicked, sections, unreadIds, runningIds) : archived).filter(matches);
    return {
      pinned: orderThreads(shown.filter((chat) => chat.pinned), runningIds),
      recent: arrangeChatsFlat(shown, sections, { active: runningIds }).find((group) => group.key === "recent")?.chats ?? NO_CHATS,
      archivedCount: archivedHere.length,
      // Archived chats go by when they last finished, never first for working: they are put away.
      archived: deferredShowArchived ? orderThreads(archivedHere) : NO_CHATS,
    };
  }, [conversations, archived, bots, deferredNeedle, deferredPicked, sections, unreadIds, runningIds, deferredShowArchived]);
  const { forChat, setPin } = useMessagePins();
  const pins = useMemo(() => pinnedMessageRows(chatsForFilter(chats, deferredPicked, sections, unreadIds, runningIds), bots, deferredNeedle, forChat),
    [chats, deferredPicked, sections, unreadIds, runningIds, bots, deferredNeedle, forChat]);
  const onUnpinMessage = useCallback((chat: ChatSummary, pin: MessagePin) => void attempt(setPin(chat, pin, false), "Message unpinned"), [setPin]);
  // Subagents and teammates under their chat ("child-work-v1"), looked up once for the list.
  const workers = useMemo(() => (childWork ? workersByChat(childWork, chats) : undefined), [childWork, chats]);

  const now = useNow(active);
  const env = useMemo<ThreadEnv>(
    () => ({ bots, unified, canView, canChat, movable: canChat && !!sections, markedId, workers, now }),
    [bots, unified, canView, canChat, sections, markedId, workers, now],
  );
  const emptyText = deferredNeedle
    ? "No matches"
    : deferredPicked === "unread"
      ? "No unread chats"
      : deferredPicked === "running"
        ? "No chats running right now"
        : deferredPicked === "all" && !showRoutineChats && hasRoutineChats
          ? "Routine chats are hidden"
          : deferredPicked === "all"
            ? "No chats"
            : "No chats here yet";
  // The items keep their objects while their rows are the same (threadItems.ts).
  const [build] = useState(createThreadItems);
  const built = useMemo(() => build({ ...listed, pins, emptyText, archivedOpen: deferredShowArchived, env }), [build, listed, pins, emptyText, deferredShowArchived, env]);

  const empty = synced && chats.length === 0;
  const waiting = !ready || !synced;
  const nothing = empty && !sections?.length;
  const items = waiting || nothing ? NO_ITEMS : built;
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
            section={canView ? sections?.find((section) => picked === "section:" + section.id) : undefined}
          />
          {canStart && <IconButton icon={SquarePen} label="New chat" variant="accent" size={44} onPress={() => router.push("/chat/new")} />}
          {onCollapse && <IconButton icon={PanelLeftClose} label="Collapse threads menu" size={44} onPress={onCollapse} />}
        </>
      }
    />
  );
  const header = (
    <ThreadsHeader frame={frame}>
      {waiting ? (
        <Loading />
      ) : nothing ? (
        <EmptyState art={<Mascot size={104} />} title="No chats yet" action={canStart ? "New chat" : undefined} onAction={canStart ? () => router.push("/chat/new") : undefined} />
      ) : (
        <View style={{ gap: space.md }}>
          <SearchField value={query} onChange={setQuery} />
          {(chips.length > 1 || (sections && canView) || routineChip) && (
            <ChatChips
              chips={chips}
              picked={picked}
              saved={chipOrder}
              onPick={onPickFilter}
              trailing={
                <View style={{ flexDirection: "row", gap: space.sm, paddingRight: space.sm }}>
                  {routineChip && <Chip label="Show routine chats" selected={showRoutineChats} onPress={toggleRoutineChats} />}
                  {sections && canView && <Chip label="New section" icon={FolderPlus} onPress={() => newSection()} />}
                </View>
              }
            />
          )}
        </View>
      )}
    </ThreadsHeader>
  );

  return (
    <View style={{ flex: 1, backgroundColor: hasBackdrop ? "transparent" : colors.canvas }}>
      {hasBackdrop && <BackdropLayer backdrop={backdrop} />}
      <ChatBoard items={items} bar={bar} header={header} sections={sections} bots={allBots} frame={frame} onDrop={onDrop} onToggleArchived={onToggleArchived} onOpenPin={openPin} onUnpinMessage={onUnpinMessage} />
    </View>
  );
});

function ChatListScreen({ ready }: { ready: boolean }) {
  const { colors } = useTheme();
  const chats = useChats();
  const settings = useSettings();
  const shape = useShape();
  const { width, height } = useWindowDimensions();
  // Room for the list beside a chat.
  const room = shape.wide && shape.pose !== "laptop" && !(shape.duo && height >= width && shape.pose !== "book");
  const tablet = isTablet({ width, height, ios: Platform.OS === "ios", pad: Platform.OS === "ios" && Platform.isPad });
  // iPhone Duo keeps the chosen chat in this tab in every pose: folding or opening the phone, or
  // showing Threads, only moves the list around it. The chat is never made again (duo-chat-continuity).
  const duo = !!shape.duo && !tablet;
  const split = room || duo;
  const pickedId = useChatSplit((state) => state.id);
  const panePin = useChatSplit((state) => state.pin);
  const taps = useChatSplit((state) => state.taps);
  // The Threads list shown over or beside the Duo chat closes on chat selection or a pose change.
  const listShown = useChatSplit((state) => (tablet ? false : state.listShown));
  useEffect(() => {
    if (!tablet) setChatListShown(false);
  }, [tablet, pickedId, taps, shape.pose, shape.wide]);

  const showRoutineChats = !!settings?.showRoutineChats;
  const firstShownId = useMemo(() => {
    if (!room || pickedId) return null;
    const first = chats.find((chat) => isChatsPageChat(chat, { showRoutineChats, selectedChatId: null, query: "" }));
    return first?.id ?? null;
  }, [room, pickedId, chats, showRoutineChats]);
  const paneId = pickedId ?? firstShownId;
  const focused = useIsFocused();
  const paneChat = paneId ? chats.find((chat) => chat.id === paneId) : undefined;
  // Give the second slot to work instead of squeezing three columns into the inner display.
  const [workFor, setWorkFor] = useState<string | null>(null);
  const flat = room && shape.pose === "flat";
  const canSwap = duo && flat && width - shape.left - shape.right >= 720;
  const fixedList = flat && !(canSwap && workFor && workFor === paneId);
  const toggled = !tablet && !!paneChat && (duo ? !flat : room && shape.pose === "book");
  useEdgePaneRegistration({
    active: focused && toggled && !listShown,
    leading: { open: openBookList, label: "Threads" },
  });
  useBackLayer("pane", closeList, focused && toggled && listShown);
  useLayoutEffect(() => {
    useChatSplit.setState({ active: split });
  }, [split]);
  // The newest chat is open beside the list until the person picks another (its row is marked).
  useEffect(() => {
    if (split && paneId && !pickedId) useChatSplit.setState({ id: paneId });
  }, [split, paneId, pickedId]);
  // A picked chat that the list had and lost (deleted elsewhere) is let go.
  const had = useRef<string | null>(null);
  useEffect(() => {
    if (!pickedId) return;
    if (chats.some((chat) => chat.id === pickedId)) had.current = pickedId;
    else if (had.current === pickedId) useChatSplit.setState({ id: null, pin: undefined });
  }, [chats, pickedId]);
  // Folding with a chat open beside the list: it goes on its own page, so the person stays in it.
  // Only while the list is the screen in front; under another tab or page nothing moves.
  const before = useRef(split);
  useEffect(() => {
    const was = before.current;
    before.current = split;
    if (was && !split && pickedId && focused) {
      useChatSplit.setState({ id: null, pin: undefined, pushed: pickedId });
      openChat(pickedId, panePin ? { pin: panePin } : undefined);
    }
  }, [split, pickedId, panePin, focused]);

  if (!split) return <View style={{ flex: 1, ...shape.margins }}><ChatListSidebar ready={ready} active inner={false} pickedId={pickedId} /></View>;

  // Tablets (iPad, Android tablets, opened foldables): flush edge-attached sidebar with Auto-close (zero-reflow slide) or Sticky (docked) mode
  // plus edge drag-to-resize. ChatPane stays memoized and insulated from menu toggle state.
  if (tablet) {
    if (!paneId) return <ChatListSidebar ready={ready} active inner={false} pickedId={pickedId} />;
    return (
      <IPadThreadsSplit
        shape={shape}
        chatPane={<ChatPane id={paneId} panePin={panePin} onLeave={leaveSplitPane} onList={toggleChatListShown} />}
        renderSidebar={({ active, onCollapse }) => (
          <ChatListSidebar ready={ready} active={active} inner pickedId={pickedId} onCollapse={onCollapse} />
        )}
      />
    );
  }

  // Non-tablet wide (iPhone Duo / foldables): one tree in every pose, so the chat keeps its place in
  // it and is never made again. Only the list's slot changes: beside the chat (flat, the first page
  // in book pose), over it (the cover or tabletop's top page) or gone.
  const list = !paneId ? (room ? "beside" : "full") : fixedList || (toggled && listShown && room) ? "beside" : toggled && listShown ? "over" : "hidden";
  const over = list === "over";
  const gap = foldGap(shape);
  return (
    <View style={{ flex: 1, flexDirection: "row", backgroundColor: colors.canvas }}>
      {list !== "hidden" && (
        <View style={list === "beside" ? { width: shape.left + listWidth(shape, width) } : over ? [StyleSheet.absoluteFill, { zIndex: 1, backgroundColor: colors.canvas }, shape.margins] : { flex: 1, ...shape.margins }}>
          <ChatListSidebar ready={ready} active inner={list === "beside"} pickedId={pickedId} onCollapse={over ? closeList : undefined} />
        </View>
      )}
      {/* In book pose the fold is the gap between the pages; flat, a hairline. */}
      {list === "beside" && <View style={{ width: gap || StyleSheet.hairlineWidth, backgroundColor: gap ? colors.canvas : colors.line }} />}
      {paneId ? (
        <View style={{ flex: 1, paddingLeft: list === "beside" ? 0 : shape.left, paddingRight: shape.right }}
          pointerEvents={over ? "none" : "auto"} accessibilityElementsHidden={over} importantForAccessibility={over ? "no-hide-descendants" : "auto"}>
          <ChatPane id={paneId} panePin={panePin} onLeave={leaveSplitPane}
            onList={toggled ? toggleChatListShown : undefined} listShown={toggled ? listShown : undefined}
            beside={list === "beside"} covered={over} compact={duo && !room} onWork={canSwap ? setWorkFor : undefined} />
        </View>
      ) : room ? (
        <View style={{ flex: 1, paddingRight: shape.right }}>
          <EmptyState art={<Mascot size={88} />} title="No chat open" />
        </View>
      ) : null}
    </View>
  );
}

/** The Chats list holds its avatars still, in their state's pose (see `AvatarMotion`). */
export default function ChatList() {
  const ready = useTabReady();
  return <ChatListScreen ready={ready} />;
}
