// Mounted only while the chat header is revealing, showing or returning the bots.
import { router } from "expo-router";
import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import { View } from "react-native";
import { GestureDetector, GestureStateManager, usePanGesture } from "react-native-gesture-handler";
import Animated, { scrollTo, type SharedValue, useAnimatedReaction, useAnimatedRef, useAnimatedScrollHandler, useAnimatedStyle, useDerivedValue, useFrameCallback, useSharedValue, withTiming } from "react-native-reanimated";
import { scheduleOnRN, scheduleOnUI } from "react-native-worklets";
import type { Bot } from "@/link/types";
import { activityLabel, useBotActivity } from "@/state/hooks";
import { BotAvatar, Dot, haptic, Tap, useMotion } from "@/ui";
import { DRAG } from "./drag";
import { centreFor, driftSpeed, landingSlot, placeOf, ROW_DRAG, slotAfterMove } from "./rowDrag";
import { edgeRoom, faceScale, faceShown, indexAt, offsetOf, STRIP } from "./strip";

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
function RowBot({ bot, index, size, drag, edge, on, still, unread, movable, onPick, onPage, onStep }: { bot: Bot; index: number; size: number; drag: RowDrag; /** Where the first slot starts in the row's content. */ edge: number; on: boolean; still: boolean; unread: boolean; /** Whether this face can be carried to a new place. */ movable: boolean; onPick: () => void; /** A hold on the face: the bot's page. */ onPage: () => void; /** One place left or right (VoiceOver). */ onStep: (by: -1 | 1) => void }) {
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
      // A hold on any face opens that bot's page, as tapping its header does.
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
        <BotAvatar bot={bot} state={state} size={size} animated={on} still={still} />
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

export type BotRailProps = {
  bots: Bot[];
  chosen: string;
  unread: Set<string>;
  onPick: (id: string) => void;
  /** A bot was carried to place `to` in the row. True when that changes the order. Not given: the bots can't be moved (a role that may not, or no link). */
  onMove?: (id: string, to: number) => boolean;
  /** Every face can move, the first too (unified view: the row is the phone's own order). Otherwise the primary bot stays first. */
  free?: boolean;
  width: number;
  hiddenId?: string;
  onPreview: (bot: Bot) => void;
  onBusy: (busy: boolean) => void;
};

export const BotRail = memo(function BotRail({ bots, chosen, unread, onPick, width, onMove, free = false, hiddenId, onPreview, onBusy }: BotRailProps) {
  const motion = useMotion();
  const faceSize = STRIP.face;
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
  const alive = useRef(false);
  const swiping = useRef(false);
  useLayoutEffect(() => {
    alive.current = !hiddenId;
    return () => { alive.current = false; clearTimeout(settleTimer.current); };
  }, [hiddenId]);
  const preview = (slot: number) => {
    if (!alive.current || !bots[slot]) return;
    setAt(slot);
    onPreview(bots[slot]);
  };
  const commit = (to: number) => {
    if (!alive.current || !swiping.current) return;
    swiping.current = false;
    clearTimeout(settleTimer.current);
    onBusy(false);
    preview(to);
    const id = bots[to]?.id;
    if (id && id !== chosen) onPick(id);
  };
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
    clearTimeout(settleTimer.current);
    swiping.current = false;
    onBusy(false);
    preview(index);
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
  useEffect(() => () => drift.setActive(false), [drift, hiddenId]);
  const started = () => {
    if (!alive.current) return;
    swiping.current = false;
    haptic.tap();
    moving.current = true;
    clearTimeout(unmoving.current);
    clearTimeout(settleTimer.current);
    setDragging(true);
    drift.setActive(true);
    onBusy(true);
  };
  const dropped = (id: string, place: number) => {
    drift.setActive(false);
    if (!alive.current) return;
    setDragging(false);
    unmoving.current = setTimeout(() => (moving.current = false), 120);
    haptic.select();
    // No change, or one the computer can't be asked for: the faces go back as they were.
    const now = latest.current;
    if (!now.onMove?.(id, place)) scheduleOnUI(settle, slotsOf(now.order), now.index);
    onBusy(false);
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
    dx.value = withTiming(placeOf(place, middle) + x.value, { duration: ROW_DRAG.SETTLE_MS }, finished => {
      "worklet";
      if (finished) scheduleOnRN(dropped, id, place);
    });
  };
  const drag: RowDrag = { slots, centre, x, carried, from, to, dx, lifted, restAway, begin, move, end };
  const movable = !!onMove && count > first + 1;

  const pick = (to: number) => {
    if (moving.current || !alive.current) return;
    if (to === index && to === at) return onPick(chosen);
    swipeSlot.value = null;
    swiping.current = true;
    onBusy(true);
    preview(to);
    scroller.current?.scrollTo({ x: offsetOf(to), animated: motion });
    if (!motion) return commit(to);
    // The row says when it has stopped; this is for a row that never does.
    clearTimeout(settleTimer.current);
    settleTimer.current = setTimeout(() => commit(to), SETTLE_MS);
  };
  const beganSwiping = () => {
    if (!alive.current) return;
    clearTimeout(settleTimer.current);
    swiping.current = true;
    onBusy(true);
  };
  const release = () => {
    if (!alive.current || !swiping.current) return;
    // An interrupted native coast may never report momentum end. Let the idle deadline run.
    onBusy(false);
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
    scheduleOnRN(commit, slot);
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
      if (slot !== indexAt(x.value, count)) scheduleOnRN(preview, slot);
      x.value = offset;
      // Release the hold once the row's scroll has caught up with a new order.
      if (from.value < 0 && shift.value !== 0) shift.value = 0;
    },
    onEndDrag: event => {
      if (!event.velocity?.x) finishScroll(event.contentOffset.x);
      else scheduleOnRN(release);
    },
    onMomentumEnd: event => finishScroll(event.contentOffset.x),
  });
  return (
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
      {bots.map((bot, i) => bot.id === hiddenId || (!dragging && Math.abs(i - at) > STRIP.whole + 1) ? null : (
        <RowBot
          key={bot.id}
          bot={bot}
          index={i}
          size={faceSize}
          drag={drag}
          edge={edgeRoom(width)}
          on={i === at}
          still={!!hiddenId || !faceShown(i - at)}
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
  );
});
