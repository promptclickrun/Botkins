// The first tab, where the app opens: the chat with the person's bot. It starts on the primary bot
// (the first in the computer's order), the last one used, or the chosen startup bot.
// The top of the tab is the row of bots: the one on show large in the middle with its name and
// what it is for under it, the others small beside it. A tap on another bot, or a swipe of the row,
// brings that bot to the middle and its chat below. The row's first button opens Home, the board of
// all bots; its last is the chat's own menu. The chat is the bot's Main chat where the computer
// keeps one for each bot and person, otherwise its latest chat. A computer with no bots yet, or a
// person who may not chat, gets Home here. A hold on a face opens that bot's page; a hold and then
// a slide carries the face to a new place in the row. The plain logic is homeBot.ts, strip.ts and
// rowDrag.ts.
import { router, useIsFocused } from "expo-router";
import { ChevronDown, Menu } from "lucide-react-native";
import { type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { View, Animated as RNAnimated, Easing, useAnimatedValue, useWindowDimensions } from "react-native";
import { GestureDetector, GestureStateManager, usePanGesture } from "react-native-gesture-handler";
import Animated, { scrollTo, type SharedValue, useAnimatedReaction, useAnimatedRef, useAnimatedScrollHandler, useAnimatedStyle, useDerivedValue, useFrameCallback, useSharedValue, withDelay, withTiming } from "react-native-reanimated";
import { scheduleOnRN, scheduleOnUI } from "react-native-worklets";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { ChatPane } from "@/features/chat/ChatScreen";
import { VoiceAvatarAnchor } from "@/features/voice/VoiceAvatarTransition";
import { openChat } from "@/features/chat/navigate";
import { unreadBotIds } from "@/features/chat/unread";
import type { Bot } from "@/link/types";
import { activityLabel, useBotActivity, useBots, useCan, useCanArrange, useCapability, useChats, useOnline, useReady } from "@/state/hooks";
import { api, attempt, startBotThread } from "@/state/link";
import { setPrefs, usePrefs } from "@/state/prefs";
import { browseHome, fixedStart, useHomeId } from "@/state/homeTarget";
import { useWorkAccess } from "./useWorkAccess";
import { useApp } from "@/state/store";
import { applyCanonicalCarouselOrder, canonicalBotRef, SYNC_SETTINGS_CAP } from "../../../link-host/settings-sync.mjs";
import { unscopeId } from "@/state/unified";
import { BackdropLayer, BotAvatar, Dot, EmptyState, Glass, haptic, IconButton, LinkBanner, Loading, radius, space, T, Tap, useEdgePaneRegistration, useShape, useTheme } from "@/ui";
import Home from "./Home";
import { openDrawer } from "./Drawer";
import { carouselOrder, movedOrder, rememberCarousel, homeBots, homeChat, pickHomeBot } from "./homeBot";
import { applyPlan, DRAG } from "./drag";
import { centreFor, driftSpeed, landingSlot, placeOf, ROW_DRAG, rowPlan, slotAfterMove } from "./rowDrag";
import { edgeRoom, faceScale, faceShown, indexAt, offsetOf, pillWords, rowFaceSize, rowLift, rowTop, STRIP, TUCK } from "./strip";
import { useHeldOrder } from "./useHeldOrder";
import { useHomeBotWait } from "@/state/useLaunchTiming";

const stay = () => {};
/** How long a tapped bot takes to reach the middle before its chat opens, if the row doesn't say it has stopped. */
const SETTLE_MS = 280;

/**
 * What the row's faces are placed from, all of it on the UI thread: each bot's slot, the row's
 * scroll, and a bot being carried. A face reads its place from these and from nothing a render
 * hands it, so a new order arrives in one step with the faces already where it puts them.
 */
type RowDrag = {
  /** Each bot's slot in the row, by id. */
  slots: SharedValue<Record<string, number>>;
  /** The row's middle, in slots (a fraction while it moves). */
  centre: SharedValue<number>;
  /** The row's scroll offset. */
  x: SharedValue<number>;
  /** The bot being carried ("" for none), the slot it came from and the slot it would land in. */
  carried: SharedValue<string>;
  from: SharedValue<number>;
  to: SharedValue<number>;
  /** Where the carried face is, as its own translation, and how far it is lifted (0 to 1). */
  dx: SharedValue<number>;
  lifted: SharedValue<number>;
  /** How far from the middle (slots) the carried face rests when it is not lifted: where it was picked up, then where it lands. */
  restAway: SharedValue<number>;
  begin: (id: string, fingerX: number) => void;
  move: (id: string, fingerX: number) => void;
  end: (id: string) => void;
};

/**
 * One bot in the row. Every face is drawn at the large size and scaled, and placed by how far its
 * slot is from the middle as the row scrolls: the one in the middle is large and whole, the ones
 * beside it stand aside, small and dimmed. Only the bot on show moves (it is the agent the person
 * is with); the others hold still, with a dot when they have something unread. A hold opens the
 * bot's page; a hold and then a slide carries the face along the row to a new place (rowDrag.ts).
 */
function RowBot({ bot, index, size, drag, edge, on, still, voiceSource, unread, movable, onPick, onPage, onStep }: { bot: Bot; index: number; size: number; drag: RowDrag; /** Where the first slot starts in the row's content. */ edge: number; on: boolean; still: boolean; voiceSource: boolean; unread: boolean; /** Whether this face can be carried to a new place. */ movable: boolean; onPick: () => void; /** A hold on the face: the bot's page. */ onPage: () => void; /** One place left or right (VoiceOver). */ onStep: (by: -1 | 1) => void }) {
  const state = useBotActivity(bot.id);
  const status = activityLabel(state);
  const id = bot.id;
  // The slot this face stands in: its own, or one over while another face is carried past it.
  const slot = useSharedValue(index);
  useAnimatedReaction(
    () => slotAfterMove(drag.slots.value[id] ?? index, drag.from.value, drag.to.value),
    (now, before) => {
      if (now === before) return;
      slot.value = before !== null && drag.from.value >= 0 ? withTiming(now, { duration: ROW_DRAG.SETTLE_MS }) : now;
    },
  );
  // Every face starts at the first slot and is moved to its place: where it stands is one number, not a place in a list.
  const place = useAnimatedStyle(() => {
    if (drag.carried.value === id) {
      const up = drag.lifted.value;
      return { zIndex: 2, opacity: faceShown(drag.restAway.value) * (1 - up) + up, transform: [{ translateX: drag.dx.value }] };
    }
    return { zIndex: 0, opacity: faceShown(slot.value - drag.centre.value), transform: [{ translateX: placeOf(slot.value, drag.centre.value) + drag.x.value }] };
  });
  const face = useAnimatedStyle(() => {
    if (drag.carried.value === id) {
      const up = drag.lifted.value;
      const rest = drag.restAway.value;
      const scale = faceScale(rest, size) * (1 - up) + (STRIP.small / size) * ROW_DRAG.LIFT * up;
      return { transform: [{ scale }] };
    }
    const away = slot.value - drag.centre.value;
    return { transform: [{ scale: faceScale(away, size) }] };
  });
  // The same hold-then-move as a bot on Home's board: a move at once is a swipe, and the row scrolls.
  const down = useSharedValue({ t: 0, x: 0, y: 0 });
  const pan = usePanGesture({
    manualActivation: true,
    onTouchesDown: (event) => {
      "worklet";
      const touch = event.allTouches[0];
      if (touch) down.value = { t: Date.now(), x: touch.absoluteX, y: touch.absoluteY };
    },
    onTouchesMove: (event) => {
      "worklet";
      const touch = event.allTouches[0];
      if (!touch || drag.carried.value === id) return;
      // Another face is already carried: this finger does nothing.
      if (drag.carried.value) return GestureStateManager.fail(event.handlerTag);
      const moved = Math.hypot(touch.absoluteX - down.value.x, touch.absoluteY - down.value.y);
      const rested = Date.now() - down.value.t >= DRAG.HOLD_MS;
      if (!rested && moved > DRAG.SWIPE_SLOP) GestureStateManager.fail(event.handlerTag);
      else if (rested && moved >= DRAG.START_PT) GestureStateManager.activate(event.handlerTag);
    },
    onActivate: (event) => {
      "worklet";
      drag.begin(id, event.absoluteX);
    },
    onUpdate: (event) => {
      "worklet";
      drag.move(id, event.absoluteX);
    },
    onFinalize: () => {
      "worklet";
      drag.end(id);
    },
  });
  const tap = (
    <Tap
      onPress={onPick}
      // A hold on any face opens that bot's page, as its name tag does: the tag can be switched off.
      onLongPress={onPage}
      feel="select"
      hitSlop={0}
      accessibilityLabel={bot.name + (status ? ", " + status : "") + (unread && !on ? ", unread" : "")}
      accessibilityHint={(on ? "Hold for this bot's page" : "Shows the chat with this bot. Hold for its page") + (movable ? ". Hold and slide to move it" : "")}
      accessibilityState={{ selected: on }}
      accessibilityActions={[{ name: "longpress", label: "Bot page" }, ...(movable ? [{ name: "left", label: "Move left" }, { name: "right", label: "Move right" }] : [])]}
      onAccessibilityAction={(event) => {
        const name = event.nativeEvent.actionName;
        if (name === "longpress") onPage();
        else if (name === "left" || name === "right") onStep(name === "left" ? -1 : 1);
      }}
      style={{ width: STRIP.slot, height: size, alignItems: "center", justifyContent: "center" }}
    >
      {/* The large face is wider than its slot: it is drawn over the space the others left for it. */}
      <Animated.View style={[{ width: size, height: size }, face]}>
        <VoiceAvatarAnchor place={voiceSource ? "home" : undefined} size={size}>
          <BotAvatar bot={bot} state={state} size={size} animated={on} still={still} />
        </VoiceAvatarAnchor>
      </Animated.View>
      {unread && !on && (
        <View pointerEvents="none" style={{ position: "absolute", top: (size - STRIP.small) / 2 - 3, right: (STRIP.slot - STRIP.small) / 2 - 3 }}>
          <Dot size={9} />
        </View>
      )}
    </Tap>
  );
  return (
    <Animated.View style={[{ position: "absolute", left: edge, top: 0, width: STRIP.slot, height: size }, place]}>
      {movable ? (
        <GestureDetector gesture={pan}>
          <View collapsable={false}>{tap}</View>
        </GestureDetector>
      ) : (
        tap
      )}
    </Animated.View>
  );
}

type BotRowProps = {
  bots: Bot[];
  chosen: string;
  unread: Set<string>;
  onPick: (id: string) => void;
  /** The row's own width, kept by the tab so the row is in place at once when a chat's bar is drawn again. */
  width: number;
  onWidth: (width: number) => void;
  /** The chat's menu, when there is a chat under the row: a round button with the chat's context ring as its edge. */
  menu?: ReactNode;
  hasGoal?: boolean;
  /** A bot was carried to place `to` in the row. True when that changes the order. Not given: the bots can't be moved (a role that may not, or no link). */
  onMove?: (id: string, to: number) => boolean;
  /** Every face can move, the first too (unified view: the row is the phone's own order). Otherwise the primary bot stays first. */
  free?: boolean;
  /** The row's first button: the list of bots, or back to it. */
  onList: () => void;
  /** The person is reading back up the chat: the row and its buttons are tucked away, and one small pill stays (TUCK in strip.ts). */
  tucked?: boolean;
  /** The small pill was tapped: bring the row back. */
  onOpen?: () => void;
};

/** The row of bots, the name of the one on show, and where it is among the others. */
function BotRow({ bots, chosen, unread, onPick, width, onWidth, menu, hasGoal, onMove, free = false, onList, tucked = false, onOpen }: BotRowProps) {
  const { colors } = useTheme();
  const { width: windowWidth, height: windowHeight } = useWindowDimensions();
  const faceSize = rowFaceSize(windowWidth, windowHeight);
  const sideWidth = hasGoal || (faceSize < STRIP.face && menu) ? STRIP.side + 44 : STRIP.side;
  const lift = rowLift(rowTop(useSafeAreaInsets().top));
  const index = Math.max(0, bots.findIndex((bot) => bot.id === chosen));
  // The bot in the middle. It runs ahead of `chosen` while a tapped bot slides in or the row is swiped.
  const [at, setAt] = useState(index);
  // The last centered slot during a swipe, including the glide after the finger lifts.
  const swipeSlot = useSharedValue<number | null>(null);
  const scroller = useAnimatedRef<Animated.ScrollView>();
  // Where the row is scrolled to. Every face is sized and placed from it, on the UI thread.
  const x = useSharedValue(offsetOf(index));
  const count = bots.length;
  // The first slot that can be given or taken: none is held back in unified view.
  const first = free ? 0 : 1;
  const settleTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(settleTimer.current), []);
  const shown = bots[at] ?? bots[index];

  // The bot in the middle becomes the one on show: its chat opens below.
  const commit = (to: number) => {
    clearTimeout(settleTimer.current);
    const id = bots[to]?.id;
    if (id && id !== chosen) onPick(id);
  };
  // The name tag. On (the usual), it stays. Off (Settings › Appearance), it shows while the person
  // changes bots, by a tap or a swipe, and fades a moment after a bot is on show. The row is drawn
  // again for each bot's chat, so a bot just landed on starts here: shown, then fading.
  const keepTag = usePrefs((prefs) => prefs.nameTag);
  const tag = useSharedValue(1);
  const rest = () => {
    tag.value = keepTag ? 1 : withDelay(STRIP.tagStaysMs, withTiming(0, { duration: STRIP.tagFadeMs }));
  };
  const wake = () => {
    tag.value = withTiming(1, { duration: 120 });
  };
  useEffect(rest, [keepTag, chosen]);
  const tagStyle = useAnimatedStyle(() => ({ opacity: tag.value }));
  const page = (id: string) => router.push({ pathname: "/bot/[id]", params: { id } });

  // Carrying a bot to a new place (rowDrag.ts). Everything a face is placed from is kept here, on the UI thread.
  const slots = useSharedValue<Record<string, number>>(Object.fromEntries(bots.map((bot, i) => [bot.id, i])));
  const carried = useSharedValue("");
  const from = useSharedValue(-1);
  const to = useSharedValue(-1);
  const dx = useSharedValue(0);
  const lifted = useSharedValue(0);
  const restAway = useSharedValue(0);
  const dropping = useSharedValue(false);
  const grab = useSharedValue({ dx: 0, finger: 0 });
  // The row's size, read where a gesture may still hold the worklets of an earlier render.
  const size = useSharedValue({ count, width, first });
  // The row drifting under a face held near its end, and the hold over a jump of the row's scroll, in points.
  const shift = useSharedValue(0);
  // The slot of the bot on show, and where it stands while another is carried past it.
  const mine = useSharedValue(index);
  // Each chat mounts its own row. iOS can clamp its initial contentOffset before the
  // content has a size, even though the faces are already drawn for the selected slot.
  const centerAfterLayout = () => {
    "worklet";
    if (swipeSlot.value === null && from.value < 0) scrollTo(scroller, offsetOf(mine.value), 0, false);
  };
  const stood = useSharedValue(index);
  useAnimatedReaction(
    () => (from.value === mine.value ? mine.value : slotAfterMove(mine.value, from.value, to.value)),
    (now, before) => {
      if (now === before) return;
      stood.value = before !== null && from.value >= 0 ? withTiming(now, { duration: ROW_DRAG.SETTLE_MS }) : now;
    },
  );
  const centre = useDerivedValue(() => (x.value + shift.value) / STRIP.slot + (stood.value - mine.value));
  const [dragging, setDragging] = useState(false);
  // A finger that carried a face must not also count as a tap or a hold on it.
  const moving = useRef(false);
  const unmoving = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(unmoving.current), []);

  // The order as the faces stand in it, and the bot on show's slot, handed over in one step. The
  // faces are already where a move left them, so nothing is seen to change; the row's own scroll
  // then goes to the bot on show, and `shift` holds the picture still until it has.
  const settle = (map: Record<string, number>, slotOfChosen: number) => {
    "worklet";
    swipeSlot.value = null;
    slots.value = map;
    carried.value = "";
    from.value = -1;
    to.value = -1;
    dropping.value = false;
    lifted.value = 0;
    mine.value = slotOfChosen;
    stood.value = slotOfChosen;
    const target = offsetOf(slotOfChosen);
    shift.value = target - x.value;
    if (shift.value !== 0) scrollTo(scroller, target, 0, false);
  };
  const order = bots.map((bot) => bot.id).join("\n");
  const slotsOf = (ids: string) => Object.fromEntries(ids.split("\n").map((id, i) => [id, i]));
  const drawn = useRef(order + "\n\n" + index);
  useLayoutEffect(() => {
    size.value = { count, width, first };
    const now = order + "\n\n" + index;
    if (drawn.current === now) return;
    drawn.current = now;
    setAt(index);
    scheduleOnUI(settle, slotsOf(order), index);
  }, [order, index, count, width, first]);
  // A gesture may keep the worklets of an earlier render; what a drop does reads the latest of these when it runs.
  const latest = useRef({ onMove, order, index });
  useLayoutEffect(() => {
    latest.current = { onMove, order, index };
  });

  /** Where the carried face would land. Runs on the UI thread. */
  const track = () => {
    "worklet";
    const next = landingSlot(dx.value - x.value, from.value, mine.value, (x.value + shift.value) / STRIP.slot, size.value.count, size.value.first);
    if (next === to.value) return;
    to.value = next;
    scheduleOnRN(haptic.select);
  };
  // Near either end the row moves under the carried face, faster nearer the end, so any place can be reached.
  const drift = useFrameCallback(() => {
    "worklet";
    if (from.value < 0 || dropping.value) return;
    const speed = driftSpeed(dx.value - x.value, size.value.width);
    if (speed === 0) return;
    shift.value = Math.max(-x.value, Math.min(offsetOf(size.value.count - 1) - x.value, shift.value + speed));
    track();
  }, false);
  useEffect(() => () => drift.setActive(false), [drift]);
  const started = () => {
    haptic.tap();
    moving.current = true;
    clearTimeout(unmoving.current);
    clearTimeout(settleTimer.current);
    setDragging(true);
    drift.setActive(true);
    wake();
  };
  const dropped = (id: string, place: number) => {
    drift.setActive(false);
    setDragging(false);
    unmoving.current = setTimeout(() => (moving.current = false), 120);
    haptic.select();
    // No change, or one the computer can't be asked for: the faces go back as they were.
    const now = latest.current;
    if (!now.onMove?.(id, place)) scheduleOnUI(settle, slotsOf(now.order), now.index);
    rest();
  };
  const begin = (id: string, fingerX: number) => {
    "worklet";
    const home = slots.value[id];
    // The first bot is the primary one: it stays first.
    if (home === undefined || home < size.value.first || carried.value || dropping.value) return;
    swipeSlot.value = null;
    grab.value = { dx: placeOf(home, centre.value) + x.value, finger: fingerX };
    dx.value = grab.value.dx;
    restAway.value = home - centre.value;
    from.value = home;
    to.value = home;
    carried.value = id;
    lifted.value = withTiming(1, { duration: ROW_DRAG.SETTLE_MS });
    scheduleOnRN(started);
  };
  const move = (id: string, fingerX: number) => {
    "worklet";
    if (carried.value !== id || dropping.value) return;
    dx.value = grab.value.dx + fingerX - grab.value.finger;
    track();
  };
  const end = (id: string) => {
    "worklet";
    if (carried.value !== id || dropping.value) return;
    dropping.value = true;
    const place = to.value;
    // The row comes to rest on the bot on show: where it was, or where that bot was dropped.
    const own = from.value === mine.value;
    const middle = own ? place : centreFor(x.value / STRIP.slot, mine.value, from.value, place);
    shift.value = withTiming(own ? offsetOf(place) - x.value : 0, { duration: ROW_DRAG.SETTLE_MS });
    restAway.value = place - middle;
    lifted.value = withTiming(0, { duration: ROW_DRAG.SETTLE_MS });
    dx.value = withTiming(placeOf(place, middle) + x.value, { duration: ROW_DRAG.SETTLE_MS }, () => {
      "worklet";
      scheduleOnRN(dropped, id, place);
    });
  };
  const drag: RowDrag = { slots, centre, x, carried, from, to, dx, lifted, restAway, begin, move, end };
  const movable = !!onMove && count > first + 1;

  const pick = (to: number) => {
    if (moving.current || (to === index && to === at)) return;
    swipeSlot.value = null;
    wake();
    setAt(to);
    scroller.current?.scrollTo({ x: offsetOf(to), animated: true });
    // The row says when it has stopped; this is for a row that never does.
    clearTimeout(settleTimer.current);
    settleTimer.current = setTimeout(() => commit(to), SETTLE_MS);
  };
  const landed = (to: number) => {
    setAt(to);
    // Back on the bot that was on show: the tag's wait starts over. Another bot: its chat's bar starts it.
    if (bots[to]?.id === chosen) rest();
    commit(to);
  };
  const beganSwiping = () => {
    clearTimeout(settleTimer.current);
    wake();
  };
  const tickAt = (slot: number) => {
    "worklet";
    if (swipeSlot.value === null || swipeSlot.value === slot) return;
    swipeSlot.value = slot;
    scheduleOnRN(haptic.select);
  };
  const finishScroll = (offset: number) => {
    "worklet";
    const slot = indexAt(offset, count);
    tickAt(slot);
    swipeSlot.value = null;
    scheduleOnRN(landed, slot);
  };
  const onScroll = useAnimatedScrollHandler({
    onBeginDrag: event => {
      // A drag can start reporting after the first crossing. Start at the face last shown.
      swipeSlot.value = indexAt(x.value, count);
      tickAt(indexAt(event.contentOffset.x, count));
      scheduleOnRN(beganSwiping);
    },
    onScroll: event => {
      const offset = event.contentOffset.x;
      const slot = indexAt(offset, count);
      tickAt(slot);
      if (slot !== indexAt(x.value, count)) scheduleOnRN(setAt, slot);
      x.value = offset;
      // Release the hold once the row's scroll has caught up with a new order.
      if (from.value < 0 && shift.value !== 0) shift.value = 0;
    },
    onEndDrag: event => {
      if (!event.velocity?.x) finishScroll(event.contentOffset.x);
    },
    onMomentumEnd: event => finishScroll(event.contentOffset.x),
  });
  const words = shown ? pillWords(shown) : undefined;

  // Tucked away and back: one short move on the native driver (Design rule 9). The row keeps its
  // place in the layout the whole time, so the chat under it does not shift when it goes.
  const [hidden, setHidden] = useState(tucked);
  const tuck = useAnimatedValue(tucked ? 1 : 0);
  useEffect(() => {
    const run = RNAnimated.timing(tuck, { toValue: tucked ? 1 : 0, duration: TUCK.ms, easing: Easing.out(Easing.cubic), useNativeDriver: true });
    if (!tucked) setHidden(false);
    let current = true;
    run.start(({ finished }) => {
      if (current && finished && tucked) setHidden(true);
    });
    return () => {
      current = false;
      run.stop();
    };
  }, [tucked, tuck]);
  const away = { opacity: tuck.interpolate({ inputRange: [0, 0.7, 1], outputRange: [1, 0, 0] }), transform: [{ translateY: tuck.interpolate({ inputRange: [0, 1], outputRange: [0, -TUCK.lift] }) }] };
  const small = { opacity: tuck.interpolate({ inputRange: [0, 0.4, 1], outputRange: [0, 0, 1] }), transform: [{ translateY: tuck.interpolate({ inputRange: [0, 1], outputRange: [TUCK.lift / 2, 0] }) }] };

  return (
    // Only the faces, the buttons and the pill take a touch. The rest is the chat's: it runs under the
    // row, and with the row tucked away the whole top of the screen must scroll and tap as chat.
    <View pointerEvents="box-none" style={{ marginTop: -lift }}>
      {/* The small pill that stays while the row is tucked away: the bot on show, and the way back to the row. */}
      <RNAnimated.View pointerEvents={tucked ? "box-none" : "none"} accessibilityElementsHidden={!tucked} importantForAccessibility={tucked ? "auto" : "no-hide-descendants"} style={[{ position: "absolute", top: lift, left: 0, right: 0, alignItems: "center", zIndex: 1 }, small]}>
        {shown && (
          <Tap onPress={() => onOpen?.()} feel="select" sink={0.96} accessibilityRole="button" accessibilityLabel={shown.name + ", show your bots"} hitSlop={10}>
            <Glass style={{ flexDirection: "row", alignItems: "center", gap: space.sm, height: TUCK.pill, paddingLeft: space.xs + 2, paddingRight: space.md, borderRadius: TUCK.pill / 2, overflow: "hidden" }}>
              <VoiceAvatarAnchor place={tucked && shown.id === chosen ? "home" : undefined} size={TUCK.pill - 10}>
                <BotAvatar bot={shown} size={TUCK.pill - 10} badge={false} />
              </VoiceAvatarAnchor>
              <T variant="subhead" weight="600" numberOfLines={1} style={{ maxWidth: 180 }}>
                {shown.name}
              </T>
              <ChevronDown size={14} color={colors.muted} strokeWidth={2.6} />
            </Glass>
          </Tap>
        )}
      </RNAnimated.View>
      <RNAnimated.View pointerEvents={tucked ? "none" : "box-none"} accessibilityElementsHidden={tucked} importantForAccessibility={tucked ? "no-hide-descendants" : "auto"} style={away}>
      <View style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: space.sm }}>
        <View style={{ width: sideWidth, alignItems: "flex-start" }}>
          {/* The drawer: Home (all bots), Needs you, threads, New, Search, Settings and the computer, one tap away (Drawer.tsx). */}
          <IconButton icon={Menu} label="Menu" variant="soft" size={STRIP.button} onPress={onList} />
        </View>
        <View onLayout={(event) => onWidth(Math.round(event.nativeEvent.layout.width))} style={{ flex: 1, height: faceSize }}>
          {width > 0 && (
            <Animated.ScrollView
              ref={scroller}
              horizontal
              showsHorizontalScrollIndicator={false}
              keyboardShouldPersistTaps="handled"
              // Slot by slot: the row always rests with one bot in the middle.
              snapToInterval={STRIP.slot}
              decelerationRate="fast"
              contentOffset={{ x: offsetOf(index), y: 0 }}
              onContentSizeChange={() => scheduleOnUI(centerAfterLayout)}
              // Wide enough for every bot to reach the middle. The faces are placed in it by the row's own numbers (RowBot).
              contentContainerStyle={{ width: 2 * edgeRoom(width) + count * STRIP.slot, height: faceSize }}
              // A face is being carried: the row keeps still under the finger.
              scrollEnabled={!dragging}
              scrollEventThrottle={16}
              onScroll={onScroll}
            >
              {bots.map((bot, i) => (
                <RowBot
                  key={bot.id}
                  bot={bot}
                  index={i}
                  size={faceSize}
                  drag={drag}
                  edge={edgeRoom(width)}
                  on={i === at}
                  still={(tucked && hidden) || (!dragging && !faceShown(i - at))}
                  voiceSource={!tucked && bot.id === chosen}
                  unread={unread.has(bot.id)}
                  // The primary bot stays first, except in unified view.
                  movable={movable && i >= first}
                  onPick={() => pick(i)}
                  onPage={() => {
                    if (moving.current) return;
                    haptic.select();
                    page(bot.id);
                  }}
                  onStep={(by) => void onMove?.(bot.id, i + by)}
                />
              ))}
            </Animated.ScrollView>
          )}
        </View>
        <View style={{ width: sideWidth, alignItems: "flex-end" }}>{menu}</View>
      </View>
      {/* The name of the bot on show, in the middle, tucked over the foot of its face. */}
      <Animated.View pointerEvents={keepTag ? "auto" : "none"} style={[{ minHeight: 32, marginTop: -STRIP.tuck, alignItems: "center", justifyContent: "center", paddingHorizontal: space.sm + STRIP.side }, tagStyle]}>
        {shown && words && (
          <Tap onPress={() => page(shown.id)} feel="select" sink={0.97} accessibilityLabel={words.name + (words.role ? ", " + words.role : "") + ", bot page"} style={{ maxWidth: "100%" }}>
            {/* Glass, like the app's other floating controls: the page shows through the bar, so the name stands on its own ground. */}
            <Glass style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.md, paddingVertical: 5, borderRadius: radius.pill, overflow: "hidden" }}>
              <T variant="headline" numberOfLines={1} style={{ flexShrink: 0, maxWidth: "100%" }}>
                {words.name}
              </T>
              {!!words.role && (
                <T variant="subhead" color="muted" numberOfLines={1} style={{ flexShrink: 1 }}>
                  {words.role}
                </T>
              )}
            </Glass>
          </Tap>
        )}
      </Animated.View>
      </RNAnimated.View>
    </View>
  );
}

/** The tab's frame while there is no chat to show yet: beside the side rail, under the status bar, with the row of bots on top. */
function Waiting({ strip, children }: { strip?: ReactNode; children: ReactNode }) {
  const { colors } = useTheme();
  const backdrop = usePrefs((prefs) => prefs.backdrop);
  const hasBackdrop = backdrop !== "clean";
  const insets = useSafeAreaInsets();
  const shape = useShape();
  return (
    <View style={{ flex: 1, backgroundColor: hasBackdrop ? "transparent" : colors.canvas, paddingLeft: shape.left, paddingRight: shape.right, paddingTop: rowTop(insets.top) }}>
      {hasBackdrop && <BackdropLayer backdrop={backdrop} />}
      {strip}
      <View style={{ paddingHorizontal: space.xl, paddingTop: space.sm }}>
        <LinkBanner />
      </View>
      <View style={{ flex: 1, justifyContent: "center", paddingBottom: shape.tabRoom }}>{children}</View>
    </View>
  );
}

export default function BotHome({ page }: { /** Opened as a page from the list of bots: the row's first button goes back to it. */ page?: boolean } = {}) {
  const { colors } = useTheme();
  const shape = useShape();
  const focused = useIsFocused();
  // On the root first tab (nothing to pop back to), a leading-edge swipe opens the Threads drawer.
  useEdgePaneRegistration({
    active: focused && !page,
    leading: { open: openDrawer, label: "Threads" },
  });
  const synced = useReady();
  const bots = useBots();
  const chats = useChats();
  const canCreate = useCan("chats", "create");
  const access = useWorkAccess();
  const online = useOnline();
  const main = useCapability("main-chat-v1");
  const person = useApp((state) => (state.parts.meta?.you?.kind === "member" ? state.parts.meta.you.memberId : "owner"));
  const fixed = usePrefs(fixedStart);
  const saved = useHomeId(fixed, usePrefs(prefs => prefs.homeBot));
  // A bot moved in the row shows in its new place at once, while the computer is asked for it.
  const host = useApp(state => state.pairing?.serverId);
  const unified = useApp(state => state.unified);
  const canSyncCarousel = useCapability(SYNC_SETTINGS_CAP);
  const hostCarouselOrder = useApp((state) => state.parts.settings?.carouselOrder);
  const scope = JSON.stringify([unified ? "unified" : host, person]);
  const savedOrder = usePrefs(prefs => prefs.carouselOrders?.[scope]);
  const effectiveOrder = hostCarouselOrder?.length ? hostCarouselOrder : savedOrder;
  const botRefs = (entry: Bot) => {
    const rawId = unscopeId(entry.id);
    const serverId = entry.hostId ?? host;
    const canonical = canonicalBotRef(serverId, rawId);
    return canonical && canonical !== rawId ? [canonical, rawId, entry.id] : [rawId, entry.id];
  };
  const canonicalOf = (entry: Bot) => botRefs(entry)[0] || entry.id;
  const ordered = useMemo(() => (effectiveOrder?.length ? applyCanonicalCarouselOrder(bots, effectiveOrder, botRefs, true) : carouselOrder(bots, savedOrder)), [bots, effectiveOrder, savedOrder, host]);
  const held = useHeldOrder(ordered);
  const canArrange = useCanArrange();
  // One computer: its primary, then its pinned bots, then the rest, as it keeps them. Unified view
  // sorts the whole row by synced/saved order, first place included: any bot of any computer can stand anywhere in it.
  const shown = useMemo(() => {
    if (!unified) return homeBots(held.shown);
    const eligible = homeBots(bots, access);
    return effectiveOrder?.length ? applyCanonicalCarouselOrder(eligible, effectiveOrder, botRefs, false) : carouselOrder(eligible, savedOrder, false);
  }, [unified, bots, access, effectiveOrder, savedOrder, held.shown, host]);
  const unread = useMemo(() => unreadBotIds(chats), [chats]);
  // Unified view: the saved bot's computer may sync after a faster one. Wait a moment for it rather
  // than open the first bot's chat and jump (waitingForHomeBot).
  const waitHome = useHomeBotWait(shown);
  const bot = waitHome ? undefined : pickHomeBot(shown, saved);
  const botId = bot?.id;
  const viewer = botId && unified ? access(botId) : undefined;
  const canChat = unified ? !!viewer : canCreate;
  const want = botId && canChat ? homeChat(chats, botId, viewer?.main ?? main, viewer?.personId ?? person) : undefined;
  const canMake = unified ? viewer?.live : online && canCreate;
  const chatId = want && "id" in want ? want.id : undefined;
  const make = want && "make" in want ? want.make : undefined;

  // A Main chat that isn't there yet is the computer's to make, once for each bot; it arrives by itself.
  const asked = useRef(new Set<string>());
  const [failed, setFailed] = useState<string | null>(null);
  // The row's width outlives the chat under it: a chat's bar is drawn again for each bot.
  const [rowWidth, setRowWidth] = useState(0);
  useEffect(() => {
    if (botId && chatId) {
      asked.current.delete(botId);
      setFailed((current) => (current === botId ? null : current));
    }
  }, [botId, chatId]);
  useEffect(() => {
    if (!botId || make !== "main" || !canMake || asked.current.has(botId)) return;
    asked.current.add(botId);
    api.mainChat(botId).catch(() => {
      asked.current.delete(botId);
      setFailed(botId);
    });
  }, [botId, make, canMake]);

  if (!synced || waitHome)
    return (
      <Waiting>
        <Loading />
      </Waiting>
    );
  // No bots yet, or a role that may not chat: Home has the first steps and the bots' pages.
  if (!bot || !canChat) return <Home />;

  const pushCarousel = (orderedBots: Bot[]) => {
    if (!canSyncCarousel || !online || !api.setPreferences) return;
    const refs = orderedBots.map(canonicalOf);
    const merged = rememberCarousel(hostCarouselOrder ?? [], refs);
    if (unified) {
      // Fan out to all online hosts in unified mode so whichever computer desktop connects to has the same carousel order.
      void api.setPreferences({ carouselOrder: merged }).catch(() => {});
      return;
    }
    void api.setPreferences({ carouselOrder: merged }).catch(() => {});
  };
  const move = (id: string, to: number) => {
    if (unified) {
      const ids = movedOrder(shown.map(entry => entry.id), id, to);
      if (!ids) return false;
      const byId = new Map(shown.map(entry => [entry.id, entry]));
      const nextBots = ids.map(entryId => byId.get(entryId)).filter((entry): entry is Bot => !!entry);
      const orders = usePrefs.getState().carouselOrders ?? {};
      setPrefs({ carouselOrders: { ...orders, [scope]: rememberCarousel(orders[scope] ?? [], ids) } });
      pushCarousel(nextBots);
      return true;
    }
    const plan = rowPlan(held.shown, id, to);
    if (plan) {
      const orders = usePrefs.getState().carouselOrders ?? {};
      const nextBots = applyPlan(held.shown, id, plan);
      const ids = nextBots.map(entry => entry.id);
      setPrefs({ carouselOrders: { ...orders, [scope]: rememberCarousel(orders[scope] ?? [], ids) } });
      pushCarousel(nextBots);
      held.carry(id, plan);
    }
    return !!plan;
  };
  const row = (parts?: { menu: ReactNode; hasGoal?: boolean; tucked?: boolean; onOpen?: () => void }) => (
    <BotRow
      bots={shown}
      chosen={bot.id}
      unread={unread}
      onPick={(id) => browseHome(id, fixed, setPrefs)}
      width={rowWidth}
      onWidth={setRowWidth}
      menu={parts?.menu}
      hasGoal={parts?.hasGoal}
      onMove={canArrange && online ? move : undefined}
      free={unified}
      // The drawer (Home, the list of bots, is its first row). Opened from that list as a page, the button goes back.
      onList={page ? () => router.back() : openDrawer}
      tucked={parts?.tucked}
      onOpen={parts?.onOpen}
    />
  );
  const strip = row();
  if (chatId)
    return (
      <View style={{ flex: 1, paddingLeft: shape.left, paddingRight: shape.right, backgroundColor: colors.canvas }}>
        <ChatPane id={chatId} onLeave={stay} bar={row} onOpen={openChat} />
      </View>
    );
  if (make === "ask")
    return (
      <Waiting strip={strip}>
        <EmptyState art={<BotAvatar bot={bot} size={96} />} title={bot.name} text="No chat yet." action="Start a chat" onAction={() => void attempt(startBotThread(bot.id))} />
      </Waiting>
    );
  if (failed === bot.id)
    return (
      <Waiting strip={strip}>
        <EmptyState
          art={<BotAvatar bot={bot} size={96} />}
          title={bot.name}
          text="Couldn't open this chat."
          action="Try again"
          onAction={() => {
            setFailed(null);
            asked.current.delete(bot.id);
            void attempt(api.mainChat(bot.id));
          }}
        />
      </Waiting>
    );
  return (
    <Waiting strip={strip}>
      <Loading />
    </Waiting>
  );
}
