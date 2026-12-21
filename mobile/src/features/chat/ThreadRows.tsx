// Pinned, dated and archived threads share a title row. Avatars hold still. Only visible
// running threads join the list's native spinner. Gestures and the drag belong to ChatBoard.
import type { OnViewableItemsChangedInfo } from "@legendapp/list/react-native";
import type { MenuAction } from "@react-native-menu/menu";
import { router, type Href } from "expo-router";
import { Archive, ChevronDown, ChevronRight, ChevronUp, Mail, MailOpen, Pin, Plus, Search } from "lucide-react-native";
import { memo, use, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { Animated as NativeAnimated, Easing, Text, View, type ViewStyle } from "react-native";
import Animated from "react-native-reanimated";
import type { AvatarState } from "@/state/hooks";
import { activityLabel, useChatActivity } from "@/state/hooks";
import { BotAvatar, HoldMenu, radius, space, Tap, type Theme, tint, useMotion } from "@/ui";
import { clockTime } from "@/state/time";
import { completedOf } from "./threadsOrder";
import { trackResource } from "@/state/ledger";
import { ChannelIcon } from "./ChannelIcon";
import { isChannel } from "./channelRows";
import { useCanEditTopicChannel } from "./useTopicChannelAccess";
import { regenerateTitleAction } from "./titleActions";
import { SWIPE_READ } from "./readSwipe";
import { type RowNode, ThreadBoardContext, type ThreadLook, ThreadLookContext, useRowTouch } from "./threadBoard";
import type { ArchivedItem, ChannelsItem, ChatItem, EmptyItem, LabelItem, PinItem, ThreadItem, WorkersItem } from "./threadItems";
import { ThreadWorkers } from "./workers";

/** The row's sizes. `estimate` is what the list assumes of a row it has not measured yet. */
export const THREAD_ROW = { avatar: 44, gap: 12, padY: 9, estimate: 64 } as const;

/** The theme as the rows use it. Built once per list, whenever the theme or the page's margins change. */
export function makeThreadLook({ colors, type, control }: Pick<Theme, "colors" | "type" | "control">, sides: { left: number; right: number }, today: number): ThreadLook {
  const line = { flex: 1, minWidth: 0 } as const;
  return {
    colors,
    today,
    padLeft: sides.left,
    padRight: sides.right,
    rowMin: control.row,
    text: {
      title: { ...type.headline, ...line, color: colors.ink },
      titleUnread: { ...type.callout, ...line, fontWeight: "700", color: colors.ink },
      preview: { ...type.subhead, ...line, color: colors.muted },
      liveWaiting: { ...type.subhead, ...line, fontWeight: "600", color: colors.warning },
      host: { ...type.footnote, color: colors.muted },
      label: { ...type.subhead, flexShrink: 1, fontWeight: "600", color: colors.muted },
      pin: { ...type.callout, color: colors.ink },
      pinChat: { ...type.subhead, color: colors.muted },
      rowTitle: { ...type.callout, ...line, fontWeight: "600", color: colors.ink },
      count: { ...type.subhead, color: colors.faint },
      empty: { ...type.callout, color: colors.muted },
      reveal: { ...type.caption, color: colors.onAccent },
    },
  };
}

const NO_ACTIONS: MenuAction[] = [];
const UNPIN_MESSAGE: MenuAction[] = [{ id: "unpin", title: "Unpin message", image: "pin.slash" }];
const SCALE = 1.35;

const TEXTS: ViewStyle = { flex: 1, minWidth: 0, gap: 2 };
const HIDDEN: ViewStyle = { opacity: 0 };
// The same frame whether or not the row is the picked one, so picking it moves nothing.
const ROW: ViewStyle = { paddingVertical: THREAD_ROW.padY, paddingHorizontal: space.sm, marginHorizontal: -space.sm, borderRadius: radius.lg, flexDirection: "row", alignItems: "center", gap: THREAD_ROW.gap };
const ICON_BOX: ViewStyle = { width: THREAD_ROW.avatar, height: THREAD_ROW.avatar, alignItems: "center", justifyContent: "center" };

/** The list keeps cells mounted far outside its viewport. Subscribe only the running cells,
 * by item key, and drive all visible rings from one native value. */
export function createThreadSpinners() {
  let visible = new Set<string>();
  const listeners = new Set<() => void>();
  const turn = new NativeAnimated.Value(0, { useNativeDriver: true });
  const rotate = turn.interpolate({ inputRange: [0, 1], outputRange: ["0deg", "360deg"] });
  let users = 0;
  let stop: (() => void) | undefined;
  return {
    rotate,
    onViewableItemsChanged({ viewableItems }: OnViewableItemsChangedInfo<ThreadItem>) {
      visible = new Set(viewableItems.map(({ key }) => key));
      for (const listener of listeners) listener();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    visible: (key: string) => visible.has(key),
    join() {
      if (++users === 1) {
        const entry = trackResource("animation", "ThreadSpinner", "rotation");
        const loop = NativeAnimated.loop(NativeAnimated.timing(turn, {
          toValue: 1, duration: 950, easing: Easing.linear, useNativeDriver: true, isInteraction: false,
        }));
        loop.start();
        stop = () => {
          loop.stop();
          turn.setValue(0);
          entry.release();
        };
      }
      return () => {
        if (--users === 0) {
          stop?.();
          stop = undefined;
        }
      };
    },
  };
}

function ThreadSpinner({ rowKey, color }: { rowKey: string; color: string }) {
  const { shown, spinners } = use(ThreadBoardContext)!;
  const visible = useSyncExternalStore(spinners.subscribe, () => spinners.visible(rowKey));
  const moving = useMotion(shown && visible);
  useLayoutEffect(() => {
    if (moving) return spinners.join();
  }, [moving, spinners]);
  return (
    <NativeAnimated.View
      accessible={false}
      style={{
        width: 16, height: 16, borderRadius: 8, borderWidth: 2, borderColor: color,
        borderLeftColor: "transparent", borderTopColor: tint(color, 0.28), borderRightColor: tint(color, 0.65),
        transform: moving ? [{ rotate: spinners.rotate }] : undefined,
      }}
    />
  );
}

/** Stack all two to six group members, in answer order. Larger groups wrap to a second tier. */
function Participants({ item }: { item: ChatItem }) {
  const bots = item.participants;
  if (bots.length === 1) return <BotAvatar bot={bots[0]} size={THREAD_ROW.avatar} animated={false} still />;
  const columns = Math.ceil(bots.length / (bots.length > 3 ? 2 : 1));
  const size = bots.length === 2 ? 28 : 22;
  const step = (THREAD_ROW.avatar - size) / (columns - 1);
  return (
    <View style={{ width: THREAD_ROW.avatar, height: bots.length > 3 ? 38 : size }}>
      {bots.map((bot, index) => (
        <BotAvatar key={bot?.id ?? index} bot={bot} size={size} animated={false} still
          style={{ position: "absolute", start: (index % columns) * step, top: Math.floor(index / columns) * 16 }} />
      ))}
    </View>
  );
}

// Format dates only for mounted rows. The shared midnight clock also updates pinned and unread threads.
const monthDay = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
const ROW_LINE: ViewStyle = { flexDirection: "row", alignItems: "center", gap: space.sm };

function threadActivity(item: ChatItem, state: AvatarState) {
  return activityLabel(state) || (item.running ? "Working…" : "");
}

/** The floating copy and the hidden original of a lifted row never need a spinner. */
export function ChatRowBody({ item, state, look, inList = false }: { item: ChatItem; state: AvatarState; look: ThreadLook; inList?: boolean }) {
  const { text, colors } = look;
  const waiting = state === "waiting" || state === "needs-input";
  const live = threadActivity(item, state);
  const time = completedOf(item.chat);
  const channel = isChannel(item.chat);
  return (
    <>
      <View style={ICON_BOX}>
        {channel ? <ChannelIcon chat={item.chat} colors={colors} /> : <Participants item={item} />}
        {item.unread && <View style={{ position: "absolute", start: -4, top: 0, width: 8, height: 8, borderRadius: 4, backgroundColor: colors.accent }} />}
      </View>
      <View style={TEXTS}>
        <View style={ROW_LINE}>
          <Text maxFontSizeMultiplier={SCALE} numberOfLines={1} style={item.unread ? text.titleUnread : text.title}>
            {item.title}
          </Text>
          {inList && item.running && !waiting && <ThreadSpinner rowKey={item.key} color={colors.ink} />}
          {channel && item.chat.pinned && <Pin size={15} color={colors.muted} />}
          {!channel && !live && time > 0 && Number.isFinite(new Date(time).getTime()) && (
            <Text maxFontSizeMultiplier={SCALE} numberOfLines={1} style={[text.host, { maxWidth: "44%" }]}>
              {time >= look.today ? clockTime(time) : monthDay.format(time)}
            </Text>
          )}
        </View>
        <View style={ROW_LINE}>
          <Text maxFontSizeMultiplier={SCALE} numberOfLines={1} style={waiting ? text.liveWaiting : text.preview}>
            {live || item.preview}
          </Text>
          {!!item.hostName && (
            <Text maxFontSizeMultiplier={SCALE} numberOfLines={1} style={[text.host, { maxWidth: "38%" }]}>
              {item.hostName}
            </Text>
          )}
        </View>
      </View>
    </>
  );
}

/** The mark behind a row as it slides under a swipe: what letting go will do. Only the row under the finger has one. */
function SwipeMark({ unread }: { unread: boolean }) {
  const look = use(ThreadLookContext)!;
  const board = use(ThreadBoardContext)!;
  const Icon = unread ? Mail : MailOpen;
  return (
    <Animated.View
      pointerEvents="none"
      importantForAccessibility="no-hide-descendants"
      accessibilityElementsHidden
      style={[{ position: "absolute", left: look.padLeft - space.sm, top: space.xs, bottom: space.xs, borderRadius: radius.lg, backgroundColor: look.colors.accent, overflow: "hidden", alignItems: "center", justifyContent: "center" }, board.reveal]}
    >
      <Animated.View style={[{ width: SWIPE_READ.TRIGGER_X - SWIPE_READ.GAP, alignItems: "center", justifyContent: "center", gap: 3 }, board.revealIcon]}>
        <Icon size={18} color={look.colors.onAccent} strokeWidth={2.2} />
        <Text maxFontSizeMultiplier={SCALE} numberOfLines={1} style={look.text.reveal}>
          {unread ? "Unread" : "Read"}
        </Text>
      </Animated.View>
    </Animated.View>
  );
}

// Only a mounted topic row needs live access to its channel editor.
function TopicRow({ item }: { item: ChatItem }) {
  const canEdit = useCanEditTopicChannel(item.chat);
  return <ChatRow item={item} editChannel={canEdit} />;
}

const ChatRow = memo(function ChatRow({ item, editChannel }: { item: ChatItem; editChannel?: boolean }) {
  const look = use(ThreadLookContext)!;
  const board = use(ThreadBoardContext)!;
  const state = useChatActivity(item.chat.id);
  const touch = useRowTouch(board.touches, item.key);
  const node = useRef<RowNode>(null);
  const live = threadActivity(item, state);
  const label = [item.title, ...item.participants.map((bot) => bot?.name), item.hostName,
    live || item.preview, item.unread && "unread", item.chat.pinned && "pinned"].filter(Boolean).join(", ");
  const channel = isChannel(item.chat);
  const regularActions = board.a11yActionsOf(item);
  const regularMenu = touch ? board.menuOf(item) : NO_ACTIONS;
  // A project owns its name. A topic edits name, purpose and agents together.
  const actions = channel ? (regularActions ?? []).filter(a => a.name !== regenerateTitleAction.id) : regularActions;
  const menu = channel && touch ? regularMenu.filter(a => a.id !== "rename" && a.id !== regenerateTitleAction.id) : regularMenu;
  const edit = () => router.push({ pathname: "/topic-channel", params: { chatId: item.chat.id } } as Href);
  const pick = (id: string, accessible = false) => {
    if (editChannel && id === "edit-channel") return edit();
    if (accessible) board.onA11yAction(item, id);
    else board.onMenu(item, id);
  };
  return (
    <View
      ref={node}
      collapsable={false}
      // The first finger only: a second one must not move the sliding style to another row mid-swipe.
      onTouchStart={(event) => {
        if ((event.nativeEvent.touches?.length ?? 1) <= 1) board.onTouch(item, node.current);
      }}
      style={{ paddingLeft: look.padLeft, paddingRight: look.padRight }}
    >
      {touch === 1 && item.nextUnread !== null && <SwipeMark unread={item.nextUnread} />}
      <Animated.View style={touch === 1 ? board.slide : touch === 2 ? HIDDEN : undefined}>
        <HoldMenu actions={editChannel && touch ? [{ id: "edit-channel", title: "Edit channel", image: "pencil" }, ...menu] : menu}
          onPressAction={event => pick(event.nativeEvent.event)}>
          <Tap
            onPress={() => board.open(item.chat.id)}
            sink={1}
            feel="select"
            hitSlop={0}
            accessibilityLabel={label}
            accessibilityHint="Long press for more"
            accessibilityState={item.picked ? { selected: true } : undefined}
            accessibilityActions={editChannel ? [{ name: "edit-channel", label: "Edit channel" }, ...(actions ?? [])] : actions}
            onAccessibilityAction={actions || editChannel ? event => pick(event.nativeEvent.actionName, true) : undefined}
            style={[ROW, { minHeight: look.rowMin }, item.picked && { backgroundColor: look.colors.sunken }]}
          >
            <ChatRowBody item={item} state={state} look={look} inList={touch !== 2} />
          </Tap>
        </HoldMenu>
      </Animated.View>
    </View>
  );
});

function WorkersRow({ item }: { item: WorkersItem }) {
  const look = use(ThreadLookContext)!;
  const board = use(ThreadBoardContext)!;
  return (
    <View style={{ paddingLeft: look.padLeft, paddingRight: look.padRight }}>
      {/* A recycled row must not carry another chat's fold. */}
      <ThreadWorkers key={item.key} rows={item.rows} bots={board.botList} />
    </View>
  );
}

const newChannel = () => router.push({ pathname: "/topic-channel", params: { fromThreads: "1" } } as Href);

function LabelRow({ item }: { item: LabelItem | ChannelsItem }) {
  const look = use(ThreadLookContext)!;
  const board = use(ThreadBoardContext)!;
  const Chevron = item.open ? ChevronDown : ChevronRight;
  const channels = item.type === "channels";
  const title = channels ? "Channels" : item.title;
  const firstChannel = channels && item.count === 0;
  return (
    <View style={{ paddingLeft: look.padLeft, paddingRight: look.padRight, flexDirection: "row", alignItems: "center" }}>
      {!firstChannel && <Tap onPress={() => board.toggleGroup(item.key)} sink={1} feel="select" hitSlop={0}
        accessibilityLabel={title} accessibilityState={{ expanded: item.open }}
        style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: space.xs, minHeight: look.rowMin }}>
        <Text maxFontSizeMultiplier={SCALE} numberOfLines={1} accessibilityRole="header"
          style={channels || title === "Recent threads" ? [look.text.title, { flex: 0, flexShrink: 1 }] : look.text.label}>
          {title}
        </Text>
        <Chevron size={14} color={look.colors.faint} strokeWidth={2.2} />
      </Tap>}
      {channels && item.open && item.preview !== null && <Tap
        onPress={() => board.toggleGroup("channels:more")} hitSlop={0}
        accessibilityLabel={item.preview ? "See all " + item.count + " channels" : "Show fewer channels"}
        style={{ minHeight: 44, justifyContent: "center", paddingHorizontal: space.sm }}>
        <Text maxFontSizeMultiplier={SCALE} style={[look.text.label, { color: look.colors.accentText }]}>
          {item.preview ? "See all" : "Show less"}
        </Text>
      </Tap>}
      {channels && item.canCreate && <Tap onPress={newChannel} accessibilityLabel="New channel" hitSlop={0}
        style={[ROW_LINE, { minHeight: 44, minWidth: 44, justifyContent: "center" }]}>
        <Plus size={20} color={look.colors.accentText} />
        {firstChannel && <Text maxFontSizeMultiplier={SCALE} style={[look.text.label, { color: look.colors.accentText }]}>New channel</Text>}
      </Tap>}
    </View>
  );
}

/** A pinned message: its first lines, and the chat it is in. A tap opens the chat there; a hold unpins it. */
function PinRow({ item }: { item: PinItem }) {
  const look = use(ThreadLookContext)!;
  const board = use(ThreadBoardContext)!;
  return (
    <View style={{ paddingLeft: look.padLeft, paddingRight: look.padRight }}>
      <HoldMenu actions={UNPIN_MESSAGE} onPressAction={() => board.unpinMessage(item.chat, item.pin)}>
        <Tap onPress={() => board.openPin(item.chat, item.pin)} sink={1} feel="select" hitSlop={0} accessibilityLabel={item.pin.preview + ", " + item.title} accessibilityHint="Long press to unpin" style={[ROW, { minHeight: look.rowMin }]}>
          <View style={ICON_BOX}>
            <Pin size={18} color={look.colors.muted} strokeWidth={2.2} />
          </View>
          <View style={TEXTS}>
            <Text maxFontSizeMultiplier={SCALE} numberOfLines={2} style={look.text.pin}>
              {item.pin.preview}
            </Text>
            <Text maxFontSizeMultiplier={SCALE} numberOfLines={1} style={look.text.pinChat}>
              {item.title}
            </Text>
          </View>
        </Tap>
      </HoldMenu>
    </View>
  );
}

/** "Archived", with how many: a tap shows them under it, or puts them away. */
function ArchivedRow({ item }: { item: ArchivedItem }) {
  const look = use(ThreadLookContext)!;
  const board = use(ThreadBoardContext)!;
  const Fold = item.open ? ChevronUp : ChevronDown;
  return (
    <View style={{ paddingLeft: look.padLeft, paddingRight: look.padRight, paddingTop: space.md }}>
      <Tap onPress={board.toggleArchived} sink={1} feel="select" hitSlop={0} accessibilityLabel={"Archived, " + item.count} accessibilityState={{ expanded: item.open }} style={[ROW, { minHeight: look.rowMin }]}>
        <View style={ICON_BOX}>
          <Archive size={20} color={look.colors.muted} strokeWidth={2.2} />
        </View>
        <Text maxFontSizeMultiplier={SCALE} numberOfLines={1} style={look.text.rowTitle}>
          Archived
        </Text>
        <Text maxFontSizeMultiplier={SCALE} style={look.text.count}>
          {String(item.count)}
        </Text>
        <Fold size={18} color={look.colors.faint} strokeWidth={2.2} />
      </Tap>
    </View>
  );
}

function EmptyRow({ item }: { item: EmptyItem }) {
  const look = use(ThreadLookContext)!;
  return (
    <View style={{ alignItems: "center", paddingVertical: space.huge, gap: space.sm, paddingLeft: look.padLeft, paddingRight: look.padRight }}>
      <Search size={26} color={look.colors.faint} strokeWidth={2} />
      <Text maxFontSizeMultiplier={SCALE} style={look.text.empty}>
        {item.text}
      </Text>
    </View>
  );
}

/** One item of the list. The list recycles these: a row that scrolls away draws the next item of its kind. */
export const ThreadRow = memo(function ThreadRow({ item }: { item: ThreadItem }) {
  switch (item.type) {
    case "chat":
      return item.chat.topicChannel ? <TopicRow item={item} /> : <ChatRow item={item} />;
    case "workers":
      return <WorkersRow item={item} />;
    case "pin":
      return <PinRow item={item} />;
    case "channels":
    case "label":
      return <LabelRow item={item} />;
    case "archived":
      return <ArchivedRow item={item} />;
    case "empty":
      return <EmptyRow item={item} />;
  }
});

export const renderThreadRow = ({ item }: { item: ThreadItem }) => <ThreadRow item={item} />;
