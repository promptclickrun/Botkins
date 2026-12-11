// The rows of the Threads list, one component per kind of item (threadItems.ts). A row is plain
// views and text: the theme comes from the list's context (no `useTheme()` in a leaf), its avatar
// holds still, and it has no gesture, shared value or animated style of its own. The list tells it
// when it is the row under the finger (`useRowTouch`), and only then does it wear the list's sliding
// style, its swipe mark and its hold menu's choices. What a chat is doing reaches its row through
// `useChatActivity`, a selector that answers one word, so one chat's change redraws one row.
// The proportions (two lines beside a still face, a quiet time, a 56-point floor) follow T3 Code's
// thread row (apps/mobile/src/features/threads/thread-list-v2-items.tsx and components/ui/ListRow.tsx,
// MIT; see THIRD-PARTY-NOTICES.txt). The colors, type, icons and faces are Botkins' own.
import type { MenuAction } from "@react-native-menu/menu";
import { Archive, ChevronDown, ChevronUp, Mail, MailOpen, Pin, Search } from "lucide-react-native";
import { memo, use, useRef } from "react";
import { Text, View, type ViewStyle } from "react-native";
import Animated from "react-native-reanimated";
import type { AvatarState } from "@/state/hooks";
import { activityLabel, useChatActivity } from "@/state/hooks";
import { BotAvatar, HoldMenu, radius, space, Tap, type Theme } from "@/ui";
import { GroupFace } from "./bits";
import type { ChildWorkRow } from "./childWork";
import { SWIPE_READ } from "./readSwipe";
import { type RowNode, ThreadBoardContext, type ThreadLook, ThreadLookContext, useRowTouch } from "./threadBoard";
import type { ArchivedItem, ChatItem, EmptyItem, FaceEntry, FacesItem, LabelItem, PinItem, ThreadItem } from "./threadItems";
import { ThreadWorkers } from "./workers";

/** The row's sizes. `estimate` is what the list assumes of a row it has not measured yet. */
export const THREAD_ROW = { avatar: 44, gap: 16, padY: 8, face: 56, estimate: 64 } as const;

/** The theme as the rows use it. Built once per list, whenever the theme or the page's margins change. */
export function makeThreadLook({ colors, type, control }: Pick<Theme, "colors" | "type" | "control">, sides: { left: number; right: number }): ThreadLook {
  const line = { flex: 1, minWidth: 0 } as const;
  return {
    colors,
    padLeft: sides.left,
    padRight: sides.right,
    rowMin: Math.max(56, control.row),
    text: {
      title: { ...type.callout, ...line, fontWeight: "600", color: colors.ink },
      titleUnread: { ...type.callout, ...line, fontWeight: "700", color: colors.ink },
      time: { ...type.footnote, color: colors.muted },
      timeUnread: { ...type.footnote, fontWeight: "600", color: colors.accentText },
      preview: { ...type.subhead, ...line, color: colors.muted },
      previewUnread: { ...type.subhead, ...line, color: colors.ink2 },
      live: { ...type.subhead, ...line, fontWeight: "600", color: colors.accentText },
      liveWaiting: { ...type.subhead, ...line, fontWeight: "600", color: colors.warning },
      host: { ...type.footnote, color: colors.muted },
      label: { ...type.label, color: colors.muted, textTransform: "uppercase" },
      face: { ...type.footnote, fontWeight: "600", color: colors.ink2, textAlign: "center" },
      faceUnread: { ...type.footnote, fontWeight: "700", color: colors.ink2, textAlign: "center" },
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
const UNPIN: MenuAction[] = [{ id: "unpin", title: "Unpin", image: "pin.slash" }];
const UNPIN_MESSAGE: MenuAction[] = [{ id: "unpin", title: "Unpin message", image: "pin.slash" }];
const SCALE = 1.35;

const TEXTS: ViewStyle = { flex: 1, minWidth: 0, gap: 2 };
const LINE: ViewStyle = { flexDirection: "row", alignItems: "center", gap: space.sm };
const HIDDEN: ViewStyle = { opacity: 0 };
// The same frame whether or not the row is the picked one, so picking it moves nothing.
const ROW: ViewStyle = { paddingVertical: THREAD_ROW.padY, paddingHorizontal: space.sm, marginHorizontal: -space.sm, borderRadius: radius.lg, flexDirection: "row", alignItems: "center", gap: THREAD_ROW.gap };
const ICON_BOX: ViewStyle = { width: THREAD_ROW.avatar, height: THREAD_ROW.avatar, alignItems: "center", justifyContent: "center" };

/** A chat's face, still: its bot in the state's pose, or a group's first two. */
function Face({ item, size, state }: { item: Pick<FaceEntry, "bot" | "first" | "second" | "group">; size: number; state: AvatarState }) {
  if (item.group) return <GroupFace bots={[item.first, item.second]} size={size} state={state} still />;
  return <BotAvatar bot={item.bot} size={size} state={state} animated={false} still />;
}

/** What a chat's row shows: its face, its title and when, its last line or what it is doing. The floating copy of a dragged row is this too. */
export function ChatRowBody({ item, state, look }: { item: ChatItem; state: AvatarState; look: ThreadLook }) {
  const live = activityLabel(state);
  const { text, colors } = look;
  const waiting = state === "waiting" || state === "needs-input";
  return (
    <>
      <Face item={item} size={THREAD_ROW.avatar} state={state} />
      <View style={TEXTS}>
        <View style={LINE}>
          <Text maxFontSizeMultiplier={SCALE} numberOfLines={1} style={item.unread ? text.titleUnread : text.title}>
            {item.title}
          </Text>
          <Text maxFontSizeMultiplier={SCALE} style={item.unread ? text.timeUnread : text.time}>
            {item.time}
          </Text>
        </View>
        <View style={LINE}>
          <Text maxFontSizeMultiplier={SCALE} numberOfLines={1} style={live ? (waiting ? text.liveWaiting : text.live) : item.unread ? text.previewUnread : text.preview}>
            {live || item.preview}
          </Text>
          {item.unread && <View style={{ width: 9, height: 9, borderRadius: 4.5, backgroundColor: colors.accent }} />}
        </View>
        {!!item.hostName && (
          <Text maxFontSizeMultiplier={SCALE} numberOfLines={1} style={text.host}>
            {item.hostName}
          </Text>
        )}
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

const ChatRow = memo(function ChatRow({ item }: { item: ChatItem }) {
  const look = use(ThreadLookContext)!;
  const board = use(ThreadBoardContext)!;
  const state = useChatActivity(item.chat.id);
  const touch = useRowTouch(board.touches, item.key);
  const node = useRef<RowNode>(null);
  const live = activityLabel(state);
  const actions = board.a11yActionsOf(item);
  return (
    <>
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
          <HoldMenu actions={touch ? board.menuOf(item) : NO_ACTIONS} onPressAction={(event) => board.onMenu(item, event.nativeEvent.event)}>
            <Tap
              onPress={() => board.open(item.chat.id)}
              sink={1}
              feel="select"
              hitSlop={0}
              accessibilityLabel={item.title + ", " + (live || item.preview) + (item.chat.unread ? ", unread" : "")}
              accessibilityHint="Long press for more"
              accessibilityState={item.picked ? { selected: true } : undefined}
              accessibilityActions={actions}
              onAccessibilityAction={actions ? (event) => board.onA11yAction(item, event.nativeEvent.actionName) : undefined}
              style={[ROW, { minHeight: look.rowMin }, item.picked && { backgroundColor: look.colors.sunken }]}
            >
              <ChatRowBody item={item} state={state} look={look} />
            </Tap>
          </HoldMenu>
        </Animated.View>
      </View>
      {!!item.workers && (
        <View style={{ paddingLeft: look.padLeft, paddingRight: look.padRight }}>
          {/* Its fold is its own: a recycled row must not carry another chat's. */}
          <ThreadWorkers key={item.key} rows={item.workers as ChildWorkRow[]} bots={board.botList} />
        </View>
      )}
    </>
  );
});

/** A pinned chat as a face and its name. A hold unpins it. */
const PinnedFace = memo(function PinnedFace({ face }: { face: FaceEntry }) {
  const look = use(ThreadLookContext)!;
  const board = use(ThreadBoardContext)!;
  const state = useChatActivity(face.chat.id);
  const live = activityLabel(state);
  return (
    <View style={{ width: "33.33%", alignItems: "center" }}>
      <HoldMenu
        actions={board.canUnpin ? UNPIN : NO_ACTIONS}
        onPressAction={({ nativeEvent }) => {
          if (nativeEvent.event === "unpin") board.unpin(face.chat);
        }}
      >
        <Tap
          onPress={() => board.open(face.chat.id)}
          sink={1}
          feel="select"
          accessibilityLabel={face.title + (live ? ", " + live : "") + (face.unread ? ", unread" : "") + ", pinned"}
          accessibilityHint={board.canUnpin ? "Long press to unpin" : undefined}
          style={{ alignItems: "center", gap: 6, paddingHorizontal: space.xs, maxWidth: "100%" }}
        >
          <Face item={face} size={THREAD_ROW.face} state={state} />
          <Text maxFontSizeMultiplier={SCALE} numberOfLines={1} style={face.unread ? look.text.faceUnread : look.text.face}>
            {face.title}
          </Text>
        </Tap>
      </HoldMenu>
    </View>
  );
});

function FacesRow({ item }: { item: FacesItem }) {
  const look = use(ThreadLookContext)!;
  return (
    <View style={{ flexDirection: "row", paddingLeft: look.padLeft - space.xs, paddingRight: look.padRight - space.xs, paddingTop: space.xs, paddingBottom: space.lg }}>
      {item.faces.map((face) => (
        <PinnedFace key={face.chat.id} face={face} />
      ))}
    </View>
  );
}

function LabelRow({ item }: { item: LabelItem }) {
  const look = use(ThreadLookContext)!;
  return (
    <View style={{ minHeight: 36, justifyContent: "flex-end", paddingTop: space.md, paddingBottom: space.xs, paddingLeft: look.padLeft, paddingRight: look.padRight }}>
      <Text maxFontSizeMultiplier={SCALE} numberOfLines={1} accessibilityRole="header" style={look.text.label}>
        {item.title}
      </Text>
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
      return <ChatRow item={item} />;
    case "faces":
      return <FacesRow item={item} />;
    case "pin":
      return <PinRow item={item} />;
    case "label":
      return <LabelRow item={item} />;
    case "archived":
      return <ArchivedRow item={item} />;
    case "empty":
      return <EmptyRow item={item} />;
  }
});

export const renderThreadRow = ({ item }: { item: ThreadItem }) => <ThreadRow item={item} />;
