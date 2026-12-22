// The Threads list: one recycling list (`@legendapp/list`) of typed items (threadItems.ts), under a
// title bar that stays put. Everything between the bar and the rows is the list's header, so it all
// scrolls as one list and only the rows near the screen are mounted.
//
// The gestures belong to the list, not to a row. One pair of pans wraps it: a quick swipe right marks
// a chat read or unread (readSwipe.ts), and hold-then-move lifts a chat (Home's rule and numbers,
// DRAG in src/features/home/drag.ts). A row only says which chat a finger came down on (`onTouch`);
// that row alone then wears the list's sliding style. Hold still and the chat's menu opens, as before.
//
// A lifted chat is a copy of its row in a layer over the list, following the finger. Pinned and each
// section show in a tray at the top of the screen, and only their frames are tested against the
// finger (`targetAt`): no row is measured, and none needs to be mounted. Near the tray or the bottom
// edge the page still scrolls under the chat. Letting go on a place pins or files the chat
// (`chatDropPlan`); anywhere else puts it back.
//
// The list's props (a flat typed array with stable keys, recycled rows, `itemsAreEqual`, a draw
// distance of 1000 and nothing volatile in `extraData`) follow T3 Code's thread list
// (apps/mobile/src/features/home/HomeScreen.tsx, MIT; see THIRD-PARTY-NOTICES.txt).
import type { LegendListRef } from "@legendapp/list/react-native";
import { AnimatedLegendList } from "@legendapp/list/reanimated";
import { useScrollGate } from "@/ui/useScrollGate";
import type { MenuAction } from "@react-native-menu/menu";
import { useScrollToTop } from "expo-router";
import { Folder, type LucideIcon, Pin } from "lucide-react-native";
import { memo, type ReactElement, type ReactNode, type RefObject, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Alert, I18nManager, StyleSheet, Text, useWindowDimensions, View } from "react-native";
import { GestureDetector, GestureStateManager, useCompetingGestures, usePanGesture } from "react-native-gesture-handler";
import Animated, { type FrameCallback, scrollTo, type SharedValue, useAnimatedRef, useAnimatedStyle, useFrameCallback, useSharedValue, withSpring, withTiming } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { DRAG } from "@/features/home/drag";
import type { Bot, ChatSummary, MessagePin, Section } from "@/link/types";
import { useCan, useCapability, useChatActivity, usePart } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { useApp } from "@/state/store";
import { parseScopedId } from "@/state/unified";
import { Glass, haptic, radius, space, type TextPromptOptions, useTextPrompt, useTheme } from "@/ui";
import { EDGE_SWIPE_ZONE, edgeSafeHitSlop, isInEdgeZone, leadingDirection } from "@/ui/edgeSwipe";
import { canExport, exportA11yActions, exportChat, exportFormatOf, exportMenuAction } from "./exportActions";
import { myPlace, myself } from "./people";
import { readSwipeStartsAt, readToggleForChat, shouldTriggerSwipe, SWIPE_READ, swipeOffset } from "./readSwipe";
import { moveToSection, runSectionChoice } from "./sectionMenus";
import { chatDropPlan, type DropTarget, dropTargets, sectionOfChat, targetAt, type TargetRect } from "./sections";
import { openFromList } from "./split";
import { createRowTouches, type RowA11yAction, type RowNode, type ThreadBoard, ThreadBoardContext, type ThreadLook, ThreadLookContext } from "./threadBoard";
import { type ChatItem, type ThreadItem, threadItemKey, threadItemsEqual, threadItemType } from "./threadItems";
import { ChatRowBody, createThreadSpinners, makeThreadLook, renderThreadRow, THREAD_ROW } from "./ThreadRows";
import { regenerateTitle, regenerateTitleAction } from "./titleActions";

/** How far past the screen the list keeps rows mounted. */
const DRAW_DISTANCE = 1000;
const VIEWABILITY = { itemVisiblePercentThreshold: 50 };
/** The corners of a grouped surface: the tray of places, and a lifted row. */
const GROUP_RADIUS = 24;
const SWIPE_SPRING = { damping: 24, stiffness: 340 };

function remove(chat: ChatSummary) {
  Alert.alert("Delete this chat?", chat.title, [
    { text: "Cancel", style: "cancel" },
    { text: "Delete", style: "destructive", onPress: () => void attempt(api.deleteChat(chat.id)) },
  ]);
}

function rename(chat: ChatSummary, ask: (options: TextPromptOptions) => void) {
  ask({
    title: "Rename chat",
    value: chat.title,
    confirm: "Rename",
    onSubmit: (value) => {
      const title = value.slice(0, 120);
      if (title !== chat.title) void attempt(api.renameChat(chat.id, title));
    },
  });
}

/** What a chat's menu and its VoiceOver actions are worked out from, besides the chat. */
type Rules = {
  sections: Section[] | undefined;
  canView: boolean;
  canChat: boolean;
  canRegenerateTitle: boolean;
  /** The computer lays transcripts out ("chat-export-v1"). */
  canExportChats: boolean;
  me: string;
  manage: boolean;
  canDelete: boolean;
};

// Renaming and deleting a chat are its starter's (and the owner's); someone invited to it has their own marks only.
const isMine = (chat: ChatSummary, rules: Rules) => myPlace(chat, rules.me) === "manages";
const canRegenerate = (chat: ChatSummary, rules: Rules) =>
  rules.manage && rules.canRegenerateTitle && rules.canChat && isMine(chat, rules) && chat.count > 0 && !chat.panelId && !chat.schedules?.some((entry) => entry.routine);

/** The menu a held chat opens. Built when a finger comes down on the row, not for every row drawn. */
function chatMenu({ chat }: ChatItem, rules: Rules): MenuAction[] {
  const readToggle = readToggleForChat(chat, rules);
  const reading = readToggle ? [{ id: "unread", title: readToggle.actionLabel, image: readToggle.menuImage }] : [];
  // Anyone who sees a chat may export it; the computer checks it again ("chat-export-v1").
  const exporting = canExport(chat, rules.canExportChats, rules.canView) ? [exportMenuAction()] : [];
  if (!rules.canChat) return [...reading, ...exporting];
  const mine = isMine(chat, rules);
  const starters = rules.manage && mine && !chat.main ? [{ id: "rename", title: "Rename…", image: "pencil" }, ...(canRegenerate(chat, rules) ? [regenerateTitleAction] : [])] : [];
  const ends = rules.canDelete && mine ? [{ id: "delete", title: "Delete", image: "trash", attributes: { destructive: true } }] : [];
  const filing = rules.sections ? [moveToSection(chat, rules.sections)] : [];
  if (chat.archived) return [{ id: "restore", title: "Restore", image: "tray.and.arrow.up" }, ...starters, ...exporting, ...ends];
  return [
    { id: "pin", title: chat.pinned ? "Unpin" : "Pin", image: chat.pinned ? "pin.slash" : "pin" },
    ...filing,
    ...reading,
    ...starters,
    ...exporting,
    ...(chat.main && !mine ? [] : [{ id: "archive", title: "Archive", image: "archivebox" }]),
    ...ends,
  ];
}

/** What VoiceOver offers on a chat: read or unread, each section to move it to, a new title, and export. */
function chatA11yActions(item: ChatItem, rules: Rules): RowA11yAction[] | undefined {
  const { chat } = item;
  const list: RowA11yAction[] = [];
  if (item.nextUnread !== null) list.push({ name: "unread", label: item.nextUnread ? "Mark as unread" : "Mark as read" });
  if (item.movable) {
    const own = sectionOfChat(chat, rules.sections)?.id;
    for (const section of rules.sections ?? []) {
      if (section.id !== own) list.push({ name: "section:" + section.id, label: "Move to " + section.name });
    }
    if (own) list.push({ name: "none", label: "Move out of its section" });
  }
  if (canRegenerate(chat, rules)) list.push({ name: regenerateTitleAction.id, label: regenerateTitleAction.title });
  if (canExport(chat, rules.canExportChats, rules.canView)) list.push(...exportA11yActions());
  return list.length ? list : undefined;
}

function toggleRead(chat: ChatSummary, rules: Rules) {
  if (!readToggleForChat(chat, rules)) return;
  void attempt(api.setChatFlags(chat.id, { unread: rules.canChat ? !chat.unread : false }));
}

type Plan = NonNullable<ReturnType<typeof chatDropPlan>>;

/**
 * A drop's change, shown at once until the computer's own state arrives: while its calls are out,
 * then until the chats change once more after they finish (or DRAG.HOLD_ORDER_MS). A failed call
 * shows its toast and the computer's state comes back. (Home holds a dropped bot's order the same way.)
 */
export function useDropHold(chats: ChatSummary[], sections: Section[] | undefined) {
  const [pending, setPending] = useState<{ id: string; plan: Plan; done?: ChatSummary[] } | null>(null);
  const live = useApp((state) => state.parts.chats);
  const stale = !!pending?.done && pending.done !== live;
  useEffect(() => {
    if (stale) setPending(null);
  }, [stale]);
  useEffect(() => {
    if (!pending?.done) return;
    const timer = setTimeout(() => setPending(null), DRAG.HOLD_ORDER_MS);
    return () => clearTimeout(timer);
  }, [pending]);
  const drop = (id: string, group: string) => {
    const chat = chats.find((one) => one.id === id);
    const plan = chat && chatDropPlan(chat, sections, group);
    if (!plan) return;
    const mine = { id, plan };
    setPending(mine);
    void (async () => {
      let ok = true;
      if (plan.pinned !== undefined) ok = !!(await attempt(api.setChatFlags(id, { pinned: plan.pinned }).then(() => true)));
      if (ok && plan.sectionId !== undefined) ok = !!(await attempt(api["link.chats.setSection"](id, plan.sectionId).then(() => true)));
      // Kept until the chats change after this, so the list doesn't flick back first.
      setPending((now) => (now === mine ? (ok ? { ...mine, done: useApp.getState().parts.chats ?? [] } : null) : now));
    })();
  };
  const shown = useMemo(() => {
    if (!pending || stale) return chats;
    return chats.map((chat) => {
      if (chat.id !== pending.id) return chat;
      const { sectionId: _section, ...rest } = chat;
      const sectionId = pending.plan.sectionId === undefined ? chat.sectionId : (pending.plan.sectionId ?? undefined);
      return { ...rest, ...(sectionId ? { sectionId } : {}), pinned: pending.plan.pinned ?? chat.pinned };
    });
  }, [chats, pending, stale]);
  return { shown, drop };
}

/** The chat being dragged: its item, where its row was in the layer over the list, and the places it can go. */
type Drag = { item: ChatItem; frame: { x: number; y: number; w: number; h: number }; targets: DropTarget[] };

function createDragStore() {
  let drag: Drag | null = null;
  const listeners = new Set<() => void>();
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    get: () => drag,
    set(next: Drag | null) {
      if (drag === next) return;
      drag = next;
      for (const listener of listeners) listener();
    },
  };
}
type DragStore = ReturnType<typeof createDragStore>;
const noDrag = () => null;

/** One place in the tray. It fills with the action color while the chat is over it. */
function Place({ target, index, zone, look, hold }: { target: DropTarget; index: number; zone: SharedValue<number>; look: ThreadLook; hold: (index: number, node: RowNode | null) => void }) {
  const over = useAnimatedStyle(() => ({ opacity: zone.value === index ? 1 : 0 }));
  const Icon: LucideIcon = target.key === "pinned" ? Pin : Folder;
  const { colors } = look;
  const content = (color: string) => (
    <>
      <Icon size={16} color={color} strokeWidth={2.2} />
      <Text maxFontSizeMultiplier={1.35} numberOfLines={1} style={[look.text.rowTitle, { flex: 0, flexShrink: 1, color }]}>
        {target.title}
      </Text>
    </>
  );
  const pill = { minHeight: 44, maxWidth: "100%", paddingHorizontal: 14, borderRadius: radius.pill, flexDirection: "row", alignItems: "center", gap: 6 } as const;
  return (
    <View ref={(node) => hold(index, node)} collapsable={false} style={[pill, { backgroundColor: colors.surface, overflow: "hidden" }]}>
      {content(colors.ink)}
      {/* The same words again in the color that reads on the action color: Ink's action color is the ink itself. */}
      <Animated.View style={[StyleSheet.absoluteFill, pill, { minHeight: undefined, backgroundColor: colors.accent }, over]}>{content(colors.onAccent)}</Animated.View>
    </View>
  );
}

/** The dragged chat's row, drawn again over the list. It knows what its chat is doing, as the row does. */
function FloatingRow({ item, look }: { item: ChatItem; look: ThreadLook }) {
  const state = useChatActivity(item.chat.id);
  return (
    <View style={{ paddingLeft: look.padLeft, paddingRight: look.padRight }}>
      <View style={{ minHeight: look.rowMin, paddingVertical: THREAD_ROW.padY, flexDirection: "row", alignItems: "center", gap: THREAD_ROW.gap }}>
        <ChatRowBody item={item} state={state} look={look} />
      </View>
    </View>
  );
}

/**
 * The layer over the list while a chat is dragged: the tray of places, and the chat's row following
 * the finger. Mounted only for the drag; nothing in it takes a touch.
 */
const DragLayer = memo(function DragLayer({
  store,
  look,
  top,
  dark,
  zone,
  tray,
  float,
  onRects,
}: {
  store: DragStore;
  look: ThreadLook;
  /** Room for the status bar above the tray. */
  top: number;
  dark: boolean;
  zone: SharedValue<number>;
  tray: ReturnType<typeof useAnimatedStyle>;
  float: ReturnType<typeof useAnimatedStyle>;
  /** The places' frames on the screen, once they are laid out. */
  onRects: (rects: TargetRect[]) => void;
}) {
  const drag = useSyncExternalStore(store.subscribe, store.get, noDrag);
  const nodes = useRef<(RowNode | null)[]>([]);
  if (!drag) return null;
  const { colors } = look;
  const count = drag.targets.length;
  const measure = () => {
    const rects: TargetRect[] = [];
    let left = count;
    for (let index = 0; index < count; index++) {
      const node = nodes.current[index];
      if (!node) return;
      node.measureInWindow((x, y, w, h) => {
        rects[index] = { x, y, w, h };
        if (--left === 0) onRects(rects);
      });
    }
  };
  return (
    <>
      <Animated.View onLayout={measure} style={[{ position: "absolute", top: top + space.sm, left: look.padLeft - space.sm, right: look.padRight - space.sm }, tray]}>
        <Glass tintColor={colors.raised} style={{ borderRadius: GROUP_RADIUS, padding: space.sm, flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
          {drag.targets.map((target, index) => (
            <Place key={target.key} target={target} index={index} zone={zone} look={look} hold={(at, node) => (nodes.current[at] = node)} />
          ))}
        </Glass>
      </Animated.View>
      <Animated.View
        style={[
          { position: "absolute", left: drag.frame.x, top: drag.frame.y, width: drag.frame.w, borderRadius: GROUP_RADIUS, backgroundColor: colors.raised, shadowColor: colors.shadow, shadowRadius: 18, shadowOffset: { width: 0, height: 8 }, elevation: dark ? 2 : 8 },
          float,
        ]}
      >
        <FloatingRow item={drag.item} look={look} />
      </Animated.View>
    </>
  );
});

/** The page's margins and the room its bars take, from the screen's frame (ChatList.tsx). */
export type ChatBoardFrame = {
  /** Padding above the header and below the last row. */
  top: number;
  bottom: number;
  /** The rows' own margins: the page's, plus the side rail's. */
  left: number;
  right: number;
  /** The top of the drag tray, below the status bar. */
  edgeTop: number;
};

export type ChatBoardProps = {
  /** The list, top to bottom (threadItems.ts). */
  items: ThreadItem[];
  today: number;
  search: string;
  shown: boolean;
  /** Opens a tapped chat. Threads selects it in its own list; a list without a pane opens it as a page. */
  onOpen?: (chatId: string) => void;
  onToggleGroup: (key: string) => void;
  /** The title and its actions, over the list: it stays put while the list scrolls. */
  bar?: ReactNode;
  /** Everything above the rows: the link banner and filters. It scrolls with them. */
  header: ReactElement;
  /** The person's sections; undefined on a computer without them (a chat then has nowhere to be dragged). */
  sections: Section[] | undefined;
  bots: readonly Bot[];
  frame: ChatBoardFrame;
  /** A chat was dropped on a place, or VoiceOver moved it: `group` is "pinned", "section:<id>" or "none". */
  onDrop: (chatId: string, group: string) => void;
  onToggleArchived: () => void;
  onOpenPin: (chat: ChatSummary, pin: MessagePin) => void;
  onUnpinMessage: (chat: ChatSummary, pin: MessagePin) => void;
};

export const ChatBoard = memo(function ChatBoard({ items, today, search, shown, onOpen = openFromList, onToggleGroup, bar, header, sections, bots, frame, onDrop, onToggleArchived, onOpenPin, onUnpinMessage }: ChatBoardProps) {
  const theme = useTheme();
  const { width: windowWidth } = useWindowDimensions();
  const rtl = Boolean(I18nManager?.isRTL);
  const swipeDir = leadingDirection(rtl);
  const canView = useCan("agents", "view");
  const canChat = useCan("agents", "chat");
  const canRegenerateTitle = useCapability("chat-title-regeneration-v1");
  const exportsOn = useCapability("chat-export-v1");
  const canExportChats = useCan("chats", "export") && exportsOn;
  const manage = useCan("chats", "manage");
  const canDelete = useCan("chats", "delete");
  const me = myself(usePart("meta"));
  const prompt = useTextPrompt();
  const [dragging, setDragging] = useState(false);
  const [spinners] = useState(createThreadSpinners);
  const [touches] = useState(createRowTouches);
  const [drags] = useState(createDragStore);

  const listRef = useRef<LegendListRef>(null);
  useScrollToTop(listRef as RefObject<{ scrollToOffset(options: { offset: number; animated?: boolean }): void } | null>);
  // When search is always within reach, the first match can be above the visible window.
  const previousSearch = useRef(search);
  useLayoutEffect(() => {
    if (previousSearch.current !== search) void listRef.current?.scrollToOffset({ offset: 0, animated: false });
    previousSearch.current = search;
  }, [search]);
  const scrollRef = useAnimatedRef<Animated.ScrollView>();
  const scrollGate = useScrollGate();
  const layer = useRef<RowNode>(null);
  /** The row a finger last came down on. The gestures run on the UI thread and ask here which chat they move. */
  const touched = useRef<{ item: ChatItem; node: RowNode | null } | null>(null);
  /** Goes up with every drag, so a late measurement of an earlier one is dropped. */
  const dragRun = useRef(0);

  // What the finger may do with the row it is on (1: drag it, 2: swipe it). A row says so as the
  // finger lands; a finger coming down clears it first, so a touch that is not on a chat does nothing.
  const allowed = useSharedValue(0);
  const down = useSharedValue({ t: 0, x: 0, y: 0 });
  const swipeDown = useSharedValue({ t: 0, x: 0, y: 0 });
  const swiping = useSharedValue(false);
  const swipeX = useSharedValue(0);
  const armed = useSharedValue(false);
  const pop = useSharedValue(1);

  const dragOn = useSharedValue(false);
  const dropping = useSharedValue(false);
  const startX = useSharedValue(0);
  const startY = useSharedValue(0);
  const fingerY = useSharedValue(0);
  const moveX = useSharedValue(0);
  const moveY = useSharedValue(0);
  const lifted = useSharedValue(0);
  /** The place the chat is over, as its number in the tray, or -1. */
  const zone = useSharedValue(-1);
  const targets = useSharedValue<TargetRect[]>([]);
  const trayBottom = useSharedValue(0);
  /** The page scrolled under the lifted chat, so its row is no longer where the copy came from. */
  const drifted = useSharedValue(false);

  const scrollY = useSharedValue(0);
  const scrollMax = useSharedValue(0);
  const edges = useSharedValue({ top: 0, bottom: 0 });
  const viewHeight = useRef(0);
  const contentHeight = useRef(0);
  const sharedValues = useMemo(() => ({ scrollOffset: scrollY }), [scrollY]);
  // The gestures keep the worklets of an earlier render; these read the latest props when they run.
  const latest = useRef({ onDrop, sections, ask: prompt.ask, shown });
  useLayoutEffect(() => {
    latest.current = { onDrop, sections, ask: prompt.ask, shown };
  });

  const fireToggle = () => {
    const item = touched.current?.item;
    if (!item || item.nextUnread === null) return;
    // The chat as it is now, not as it was when the finger landed: its mark may have changed since.
    const chat = useApp.getState().parts.chats?.find((one) => one.id === item.chat.id) ?? item.chat;
    void attempt(api.setChatFlags(chat.id, { unread: canChat ? !chat.unread : false }));
  };

  const started = () => {
    const now = touched.current;
    const run = ++dragRun.current;
    if (!latest.current.shown || !now || !layer.current || !now.node) return;
    haptic.tap();
    setDragging(true);
    autoScroll.setActive(true);
    const { item, node } = now;
    const host = parseScopedId(item.chat.id)?.hostId;
    // A chat is filed in its own computer's sections (the menu's "Move to section" lists the same ones).
    const places = dropTargets(latest.current.sections?.filter((section) => parseScopedId(section.id)?.hostId === host));
    layer.current.measureInWindow((layerX, layerY) => {
      node.measureInWindow((x, y, w, h) => {
        if (run !== dragRun.current) return;
        drags.set({ item, frame: { x: x - layerX, y: y - layerY, w, h }, targets: places });
        touches.lift(item.key);
      });
    });
  };
  const dropped = (at: number) => {
    dragRun.current++;
    autoScroll.setActive(false);
    const drag = drags.get();
    const place = drag?.targets[at];
    if (drag && place) {
      haptic.select();
      latest.current.onDrop(drag.item.chat.id, place.key);
    }
    drags.set(null);
    touches.lift("");
    setDragging(false);
    targets.value = [];
    trayBottom.value = 0;
    zone.value = -1;
    moveX.value = 0;
    moveY.value = 0;
    lifted.value = 0;
    dropping.value = false;
    dragOn.value = false;
  };
  const onRects = (rects: TargetRect[]) => {
    targets.value = rects;
    trayBottom.value = rects.reduce((low, rect) => Math.max(low, rect.y + rect.h), 0) + space.sm;
  };

  const dragPan = usePanGesture({
    enabled: shown,
    manualActivation: true,
    hitSlop: edgeSafeHitSlop(),
    onTouchesDown: (event) => {
      "worklet";
      const touch = event.allTouches[0];
      // A second finger changes nothing about what the first one is doing.
      if (!touch || event.allTouches.length > 1 || dragOn.value) return;
      if (isInEdgeZone(touch.absoluteX, windowWidth, EDGE_SWIPE_ZONE)) {
        GestureStateManager.fail(event.handlerTag);
        return;
      }
      allowed.value = 0;
      down.value = { t: Date.now(), x: touch.absoluteX, y: touch.absoluteY };
    },
    onTouchesMove: (event) => {
      "worklet";
      const touch = event.allTouches[0];
      if (!touch || dragOn.value) return;
      const moved = Math.hypot(touch.absoluteX - down.value.x, touch.absoluteY - down.value.y);
      const rested = Date.now() - down.value.t >= DRAG.HOLD_MS;
      if (!rested && moved > DRAG.SWIPE_SLOP) GestureStateManager.fail(event.handlerTag);
      else if (rested && moved >= DRAG.START_PT) {
        // Only a chat that can be filed lifts; anything else (the header, an archived chat) scrolls the page.
        // What is under the finger is said from JS a moment after the touch begins (`onTouch` below):
        // until it is, nothing is decided, so a busy JS thread makes the lift a little late, never lost.
        if (allowed.value & 1) GestureStateManager.activate(event.handlerTag);
      }
    },
    onActivate: (event) => {
      "worklet";
      if (dragOn.value) return;
      dragOn.value = true;
      dropping.value = false;
      startX.value = event.absoluteX;
      startY.value = event.absoluteY;
      fingerY.value = event.absoluteY;
      moveX.value = 0;
      moveY.value = 0;
      zone.value = -1;
      drifted.value = false;
      lifted.value = withTiming(1, { duration: DRAG.SETTLE_MS });
      scheduleOnRN(started);
    },
    onUpdate: (event) => {
      "worklet";
      if (!dragOn.value || dropping.value) return;
      fingerY.value = event.absoluteY;
      moveX.value = event.absoluteX - startX.value;
      moveY.value = event.absoluteY - startY.value;
      const over = targetAt(targets.value, event.absoluteX, event.absoluteY);
      if (over !== zone.value) {
        if (over >= 0) scheduleOnRN(haptic.select);
        zone.value = over;
      }
    },
    onFinalize: () => {
      "worklet";
      if (!dragOn.value || dropping.value) return;
      dropping.value = true;
      const at = zone.value;
      // Over a place the chat goes there, so its copy fades where it is; anywhere else it settles back
      // in its row (or fades, when the page has scrolled and its row is elsewhere).
      if (at < 0 && !drifted.value) {
        moveX.value = withTiming(0, { duration: DRAG.SETTLE_MS });
        moveY.value = withTiming(0, { duration: DRAG.SETTLE_MS });
      }
      lifted.value = withTiming(0, { duration: DRAG.SETTLE_MS }, (finished) => {
        "worklet";
        if (finished) scheduleOnRN(dropped, at);
      });
    },
  });

  // It takes the touch itself, and only once JS has said the finger is on a chat that can be marked.
  // (Were it to start by distance alone, a quick flick on the chips above the list could start it
  // before it was told to give up there, and the chips would not scroll.)
  const swipePan = usePanGesture({
    enabled: shown,
    manualActivation: true,
    hitSlop: edgeSafeHitSlop(),
    onTouchesDown: (event) => {
      "worklet";
      const touch = event.allTouches[0];
      if (!touch || event.allTouches.length > 1) return;
      swiping.value = false;
      swipeDown.value = { t: Date.now(), x: touch.absoluteX, y: touch.absoluteY };
      // An earlier row still springing back is put back at once: the sliding style is about to move to this row.
      if (swipeX.value !== 0) swipeX.value = 0;
      // Yield to any active drag and leave both navigation edge zones free.
      if (dragOn.value || !readSwipeStartsAt(touch.absoluteX, windowWidth, rtl)) {
        GestureStateManager.fail(event.handlerTag);
      }
    },
    onTouchesMove: (event) => {
      "worklet";
      if (swiping.value) return;
      if (dragOn.value) {
        GestureStateManager.fail(event.handlerTag);
        return;
      }
      // Once the finger has held for DRAG.HOLD_MS, hold-then-move drag owns any movement.
      if (allowed.value & 1 && Date.now() - swipeDown.value.t >= DRAG.HOLD_MS) {
        GestureStateManager.fail(event.handlerTag);
        return;
      }
      const touch = event.allTouches[0];
      if (!touch) return;
      const dx = (touch.absoluteX - swipeDown.value.x) * swipeDir;
      const dy = touch.absoluteY - swipeDown.value.y;
      // The page scrolls, or the finger moves opposite the read-swipe direction.
      if (Math.abs(dy) > SWIPE_READ.FAIL_Y || dx < SWIPE_READ.FAIL_LEFT_X) {
        GestureStateManager.fail(event.handlerTag);
        return;
      }
      // A finger that is not on a chat it can mark (the header, a chip, an archived chat)
      // swipes nothing: the gesture is never started there, and whatever is under it scrolls.
      if (dx >= SWIPE_READ.ACTIVATE_X && allowed.value & 2) GestureStateManager.activate(event.handlerTag);
    },
    onActivate: () => {
      "worklet";
      swiping.value = (allowed.value & 2) !== 0;
    },
    onUpdate: (event) => {
      "worklet";
      if (!swiping.value) return;
      const logicalDx = event.translationX * swipeDir;
      swipeX.value = swipeOffset(logicalDx) * swipeDir;
      const nowArmed = shouldTriggerSwipe(logicalDx);
      if (nowArmed !== armed.value) {
        armed.value = nowArmed;
        pop.value = withSpring(nowArmed ? 1.08 : 1, { damping: 16, stiffness: 320 });
        if (nowArmed) scheduleOnRN(haptic.select);
      }
    },
    onDeactivate: (event) => {
      "worklet";
      if (!swiping.value) return;
      const logicalDx = event.translationX * swipeDir;
      const trigger = !event.canceled && shouldTriggerSwipe(logicalDx);
      if (trigger) {
        if (!armed.value) scheduleOnRN(haptic.select);
        scheduleOnRN(fireToggle);
      }
      if (armed.value) {
        armed.value = false;
        pop.value = withSpring(1, { damping: 18, stiffness: 300 });
      }
      swipeX.value = withSpring(0, SWIPE_SPRING);
    },
    onFinalize: () => {
      "worklet";
      swiping.value = false;
      if (armed.value) {
        armed.value = false;
        pop.value = withSpring(1, { damping: 18, stiffness: 300 });
      }
      if (swipeX.value > 0) swipeX.value = withSpring(0, SWIPE_SPRING);
    },
  });

  const gesture = useCompetingGestures(dragPan, swipePan);

  // Near the tray or the bottom edge the page scrolls under the dragged chat, faster nearer the edge.
  const autoScroll: FrameCallback = useFrameCallback(() => {
    "worklet";
    if (!dragOn.value || dropping.value) return;
    const y = fingerY.value;
    // Over the tray the person is choosing a place, not asking for more of the list.
    if (y < trayBottom.value) return;
    const high = Math.max(edges.value.top, trayBottom.value);
    const low = edges.value.bottom;
    let speed = 0;
    if (y < high + DRAG.EDGE) speed = -DRAG.SCROLL_MAX * Math.min(1, (high + DRAG.EDGE - y) / DRAG.EDGE);
    else if (y > low - DRAG.EDGE) speed = DRAG.SCROLL_MAX * Math.min(1, (y - (low - DRAG.EDGE)) / DRAG.EDGE);
    if (!speed) return;
    const next = Math.max(0, Math.min(scrollMax.value, scrollY.value + speed));
    if (next === scrollY.value) return;
    scrollY.value = next;
    drifted.value = true;
    scrollTo(scrollRef, 0, next, false);
  }, false);
  useEffect(() => () => autoScroll.setActive(false), [autoScroll]);

  // A sheet or app switch may interrupt a gesture before the native finalizer runs.
  // Resetting the shared values also cancels any outstanding springs and drop animation.
  useLayoutEffect(() => {
    if (shown) return;
    dropped(-1);
    touched.current = null;
    touches.touch("");
    allowed.value = 0;
    swiping.value = false;
    armed.value = false;
    swipeX.value = 0;
    pop.value = 1;
  }, [shown]);

  // The list's own animated styles: three for the row under the finger, two for the drag's layer.
  const slide = useAnimatedStyle(() => ({ transform: [{ translateX: swipeX.value }] }));
  const reveal = useAnimatedStyle(() => {
    const tx = swipeX.value;
    if (tx <= 1) return { width: 0, opacity: 0 };
    return { width: Math.max(0, tx - SWIPE_READ.GAP), opacity: armed.value ? 1 : Math.min(0.85, (Math.min(1, tx / SWIPE_READ.TRIGGER_X)) * 0.95) };
  });
  const revealIcon = useAnimatedStyle(() => ({ transform: [{ scale: pop.value }] }));
  const { dark } = theme;
  const float = useAnimatedStyle(() => ({
    transform: [{ translateX: moveX.value }, { translateY: moveY.value }, { scale: 1 + (DRAG.LIFT_SCALE - 1) * lifted.value }],
    shadowOpacity: lifted.value * (dark ? 0.3 : 0.14),
    // Dropped on a place, it fades there; put back, it stays whole until its row shows again.
    opacity: dropping.value && (zone.value >= 0 || drifted.value) ? lifted.value : 1,
  }));
  const tray = useAnimatedStyle(() => ({ opacity: lifted.value }));

  const look = useMemo(() => makeThreadLook(theme, { left: frame.left, right: frame.right }, today), [theme, frame.left, frame.right, today]);

  const board = useMemo<ThreadBoard>(() => {
    const rules: Rules = { sections, canView, canChat, canRegenerateTitle, canExportChats, manage, canDelete, me };
    return {
      touches,
      onTouch: (item, node) => {
        touched.current = { item, node };
        touches.touch(item.key);
        allowed.value = (item.movable ? 1 : 0) | (item.nextUnread !== null ? 2 : 0);
      },
      open: onOpen,
      menuOf: (item) => chatMenu(item, rules),
      onMenu: ({ chat }, action) => {
        const format = exportFormatOf(action);
        if (format) return void exportChat(chat.id, format);
        if (runSectionChoice(chat, action)) return;
        if (action === "pin") void attempt(api.setChatFlags(chat.id, { pinned: !chat.pinned }));
        else if (action === "unread") toggleRead(chat, rules);
        else if (action === "archive") void attempt(api.setChatFlags(chat.id, { archived: true }), "Archived");
        else if (action === "restore") void attempt(api.setChatFlags(chat.id, { archived: false }), "Restored");
        else if (action === "rename") rename(chat, (options) => latest.current.ask(options));
        else if (action === regenerateTitleAction.id) regenerateTitle(chat.id);
        else if (action === "delete") remove(chat);
      },
      a11yActionsOf: (item) => chatA11yActions(item, rules),
      onA11yAction: ({ chat }, action) => {
        const format = canExport(chat, canExportChats, canView) ? exportFormatOf(action) : null;
        if (format) void exportChat(chat.id, format);
        else if (action === "unread") toggleRead(chat, rules);
        else if (action === regenerateTitleAction.id && canRegenerate(chat, rules)) regenerateTitle(chat.id);
        else latest.current.onDrop(chat.id, action);
      },
      shown,
      spinners,
      toggleGroup: onToggleGroup,
      openPin: onOpenPin,
      unpinMessage: onUnpinMessage,
      toggleArchived: onToggleArchived,
      botList: bots,
      slide,
      reveal,
      revealIcon,
    };
  }, [shown, spinners, onOpen, onToggleGroup, sections, canView, canChat, canRegenerateTitle, canExportChats, manage, canDelete, me, touches, allowed, bots, onOpenPin, onUnpinMessage, onToggleArchived, slide, reveal, revealIcon]);

  const measureScroll = () => {
    scrollMax.value = Math.max(0, contentHeight.current - viewHeight.current);
  };

  return (
    <ThreadLookContext value={look}>
      <ThreadBoardContext value={board}>
        <View style={{ flex: 1 }}>
          {bar}
          <GestureDetector gesture={gesture}>
            <View collapsable={false} style={{ flex: 1 }} onLayout={({ nativeEvent: { layout } }) => {
              // A docked search field or keyboard changes the bottom edge of the list.
              edges.value = { top: Math.max(frame.edgeTop, layout.y), bottom: layout.y + layout.height };
            }}>
              <AnimatedLegendList<ThreadItem>
                ref={listRef}
                refScrollView={scrollRef}
                sharedValues={sharedValues}
                data={items}
                renderItem={renderThreadRow}
                keyExtractor={threadItemKey}
                getItemType={threadItemType}
                itemsAreEqual={threadItemsEqual}
                estimatedItemSize={THREAD_ROW.estimate}
                drawDistance={DRAW_DISTANCE}
                viewabilityConfig={VIEWABILITY}
                onViewableItemsChanged={spinners.onViewableItemsChanged}
                recycleItems
                ListHeaderComponent={header}
                style={{ flex: 1, backgroundColor: "transparent" }}
                contentContainerStyle={{ paddingTop: frame.top, paddingBottom: frame.bottom }}
                contentInsetAdjustmentBehavior="never"
                keyboardShouldPersistTaps="handled"
                keyboardDismissMode="interactive"
                showsVerticalScrollIndicator={false}
                scrollEnabled={!dragging}
                scrollEventThrottle={16}
                // The chat cache and the boot cache don't write while this list scrolls (scrollGate.ts).
                // Four plain events a scroll; nothing here listens to the scroll itself.
                onScrollBeginDrag={scrollGate.onScrollBeginDrag}
                onScrollEndDrag={scrollGate.onScrollEndDrag}
                onMomentumScrollBegin={scrollGate.onMomentumScrollBegin}
                onMomentumScrollEnd={scrollGate.onMomentumScrollEnd}
                onLayout={(event) => {
                  viewHeight.current = event.nativeEvent.layout.height;
                  measureScroll();
                }}
                onContentSizeChange={(_, height) => {
                  contentHeight.current = height;
                  measureScroll();
                }}
              />
            </View>
          </GestureDetector>
          <View ref={layer} collapsable={false} pointerEvents="none" style={StyleSheet.absoluteFill}>
            <DragLayer store={drags} look={look} top={frame.edgeTop} dark={dark} zone={zone} tray={tray} float={float} onRects={onRects} />
          </View>
          {prompt.node}
        </View>
      </ThreadBoardContext>
    </ThreadLookContext>
  );
});
