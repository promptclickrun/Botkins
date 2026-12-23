// One movement between Face Home and a bot's Main chat (Face spec page 37). The pressed band grows
// into the page and becomes the chat's wash, the other bands are pushed out by it, and the face
// travels on a curve to the chat's header. Going Home plays it back to the same band.
//
// `FaceFlightLayer` draws it over the navigator, so the route underneath changes with no animation of
// its own. A new flight starts from whatever is on screen, so Home pressed halfway turns it round.
// With Animations off or Reduce Motion on there is no flight, and the page changes as it always does.
// Leaving the app ends it at once: coming back shows where it was going.
//
// The color fills what the chat's own color does. Nothing is drawn across a fold: a band on the other
// side of one stays where it is, and the color and the face fade in on the chat's page.
//
// - A band on Home registers with `useFlightBand(id, band, face)`.
// - The chat's header wraps its face in `<FlightTarget bot={id}>`.
// - `flyToChat` and `flyHome` start one. Both always run `go`, with or without a flight.
import { type ReactNode, type RefObject, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { StyleSheet, useWindowDimensions, View, type ViewInstance } from "react-native";
import Animated, { cancelAnimation, Easing, interpolateColor, makeMutable, type SharedValue, useAnimatedStyle, withDelay, withTiming } from "react-native-reanimated";
import type { Bot } from "@/link/types";
import type { AvatarState } from "@/state/hooks";
import { BotAvatar, FaceCover, useMotion, useOnShow, useTheme } from "@/ui";
import type { Rect } from "@/ui/shape";
import { FACE_MOTION, type FaceColors } from "../../../../desktop/src/shared/face";
import { FLIGHT, type FlightPose, headerGuess } from "./flightPath";
import { carry } from "./layout/geometry";

type Place = "home" | "chat";
type Refs = { band?: RefObject<ViewInstance | null>; face: RefObject<ViewInstance | null> };
/** `state` is the pose the face had when it left, which it keeps on the way. */
type Looks = { bot: Bot; state?: AvatarState; colors: Pick<FaceColors, "fill" | "wash" | "washDark"> };
type Flight = Looks & { to: Place; band: Rect; page: Rect; size: number };
export type ChatFlight = Looks & { go: () => void };

const CURVE = Easing.bezier(...FACE_MOTION.bezier);
/** Up and down move on a slower start than sideways, which bends the path. */
const BEND = Easing.bezier(0.45, 0.05, 0.25, 1);

const pose = {
  x: makeMutable(0), y: makeMutable(0), w: makeMutable(0), h: makeMutable(0),
  faceX: makeMutable(0), faceY: makeMutable(0), size: makeMutable<number>(FLIGHT.size),
  wash: makeMutable(0), opacity: makeMutable(0),
};
/** How far the other bands are out of the page: 0 in place, 1 gone (RosterWindow.tsx). */
export const away = makeMutable(0);

let flight: Flight | null = null;
/** Where the person asked to go, from the tap until it lands: `flight` starts only once the ends are measured. */
let heading: Place | null = null;
/** Whether a band is already on its way into its chat, so holding one no longer opens a profile. */
export const openingChat = () => heading === "chat";
/** Counts flights. A step of an older one does nothing. */
let generation = 0;
/** The page change that was asked for and hasn't happened. However a flight ends, it does. */
let owed: (() => void) | null = null;
let timers: ReturnType<typeof setTimeout>[] = [];
let stage: { /** What a chat's color fills. */ page: Rect; /** Its part clear of a rail and cutouts, for the header. */ safe: Rect; fold: Rect | null; top: number; moves: boolean } | null = null;
const listeners = new Set<() => void>();
const anchors = new Map<string, Refs>();
const reveals = new Set<(id: string) => boolean>();
const key = (id: string, place: Place) => place + ":" + id;

function setFlight(next: Flight | null) {
  flight = next;
  for (const listener of [...listeners]) listener();
}
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
export const useFlight = () => useSyncExternalStore(subscribe, () => flight, () => null);
/** Whether the page under a flight should change with no animation of its own. */
export const useFlying = () => useSyncExternalStore(subscribe, () => flight !== null, () => false);

/** Where a view is, or null when it isn't on screen or the phone doesn't say in time: a tap never waits on a picture. */
const measure = (ref: RefObject<ViewInstance | null> | undefined): Promise<Rect | null> => new Promise((done) => {
  const node = ref?.current;
  if (!node) return done(null);
  const late = setTimeout(done, FLIGHT.answer, null);
  node.measureInWindow((x, y, width, height) => {
    clearTimeout(late);
    done(width > 0 && height > 0 ? { x, y, width, height } : null);
  });
});
const after = (ms: number, run: () => void) => {
  const mine = generation;
  timers.push(setTimeout(() => { if (mine === generation) run(); }, ms));
};

/** Changes the page `ms` from now, or at once if the flight ends before that. */
function change(ms: number, go: () => void) {
  owed = go;
  after(ms, () => {
    owed = null;
    go();
  });
}

/** Puts the overlay at a pose with no animation. */
function place({ sheet, face, wash }: FlightPose) {
  const at: [SharedValue<number>, number][] = [[pose.x, sheet.x], [pose.y, sheet.y], [pose.w, sheet.width], [pose.h, sheet.height],
    [pose.faceX, face.x], [pose.faceY, face.y], [pose.size, face.size], [pose.wash, wash]];
  for (const [value, to] of at) {
    cancelAnimation(value);
    value.value = to;
  }
}
/** Moves the overlay on from where it is now. */
function travel({ sheet, face, wash }: Partial<FlightPose>, ms: number, delay = 0) {
  const go = (value: SharedValue<number>, to: number, easing = CURVE, wait = delay) => {
    value.value = withDelay(wait, withTiming(to, { duration: ms, easing }));
  };
  if (sheet) for (const [value, to] of [[pose.x, sheet.x], [pose.y, sheet.y], [pose.w, sheet.width], [pose.h, sheet.height]] as const) go(value, to);
  if (face) {
    go(pose.faceX, face.x);
    go(pose.faceY, face.y, BEND);
    go(pose.size, face.size);
  }
  if (wash !== undefined) go(pose.wash, wash);
}
const squared = ({ x, y, width }: Rect) => ({ x, y, size: width });

/** Whether a band has the fold between it and the chat's page. A point of slack, for a phone that rounds. */
const apartFrom = (band: Rect, page: Rect, fold: Rect | null) =>
  carry({ x: band.x + 1, y: band.y + 1, width: band.width - 2, height: band.height - 2 }, page, fold).fade;

/** Drops the steps still to come, so what is on screen stays until something moves it. */
function hold() {
  for (const timer of timers) clearTimeout(timer);
  timers = [];
  return ++generation;
}
/** Fades the overlay out over what it was covering for. */
function handOver() {
  pose.opacity.value = withTiming(0, { duration: FLIGHT.handover });
  after(FLIGHT.handover, settle);
}
/** Ends any flight at its true state. */
export function settle() {
  hold();
  heading = null;
  const go = owed;
  owed = null;
  cancelAnimation(pose.opacity);
  cancelAnimation(away);
  pose.opacity.value = 0;
  away.value = 0;
  if (flight) setFlight(null);
  go?.();
}

/** Opens a bot's chat out of its band. `go` changes the page. */
export async function flyToChat({ bot, state, colors, go }: ChatFlight): Promise<void> {
  // Already on the way into a chat: a second tap changes nothing.
  if (heading === "chat") return;
  // On the way back from another bot's: that one lands now.
  if (flight && flight.bot.id !== bot.id) settle();
  heading = "chat";
  const from = anchors.get(key(bot.id, "home"));
  const at = stage;
  const mine = hold();
  owed = go;
  const [band, face] = at?.moves ? await Promise.all([measure(from?.band), measure(from?.face)]) : [null, null];
  if (mine !== generation) return;
  if (!at || !band || !face) return settle();
  const { page } = at;
  const apart = apartFrom(band, page, at.fold);
  const guess = headerGuess(at.safe, at.top);
  const fresh = !flight;
  setFlight({ bot, state, colors, to: "chat", band, page, size: Math.max(face.width, FLIGHT.size) });
  if (fresh) {
    place(apart ? { sheet: page, face: guess, wash: 0 } : { sheet: band, face: squared(face), wash: 0 });
    pose.opacity.value = 0;
  }
  // The band's own name fades with the press; its face and color are the same under the overlay.
  pose.opacity.value = withTiming(1, { duration: apart ? FLIGHT.covered : FLIGHT.lift });
  if (!apart) {
    away.value = withDelay(FLIGHT.lift - 20, withTiming(1, { duration: FLIGHT.covered - FLIGHT.lift + 20, easing: CURVE }));
    travel({ sheet: page }, FLIGHT.covered - FLIGHT.lift + 20, FLIGHT.lift - 20);
    travel({ face: guess }, FLIGHT.enter - FLIGHT.lift, FLIGHT.lift);
  }
  travel({ wash: 1 }, 250, 190);
  change(FLIGHT.covered, go);

  // Once the chat's header is there, land on its face wherever that is.
  const started = Date.now();
  const land = async () => {
    const own = generation;
    const target = await measure(anchors.get(key(bot.id, "chat"))?.face);
    if (own !== generation) return;
    const left = Math.max(0, FLIGHT.enter - (Date.now() - started));
    if (target) {
      const moved = Math.abs(target.x - guess.x) + Math.abs(target.y - guess.y) + Math.abs(target.width - guess.size) > 2;
      const rest = moved ? Math.max(120, left) : left;
      if (moved) travel({ face: squared(target) }, rest);
      after(rest, handOver);
    } else if (Date.now() - started < FLIGHT.patience) after(48, land);
    else after(left, handOver);
  };
  after(FLIGHT.covered + 32, land);
}

/** Goes back to Home, onto the band of the bot whose chat is on show. `go` changes the page. */
export async function flyHome(go: () => void): Promise<void> {
  // Already on the way: a second press changes nothing.
  if (heading === "home") return;
  const at = stage;
  // Halfway into a chat, turn round. Otherwise start from the face in the header.
  const going = flight?.to === "chat" ? flight : null;
  const chat = going ? null : [...anchors].find(([name, refs]) => name.startsWith("chat:") && refs.face.current);
  const id = going?.bot.id ?? chat?.[0].slice(5);
  const looks = going ?? (id ? headers.get(id) : undefined);
  if (!at?.moves || !id || !looks) {
    owed = go;
    return settle();
  }
  const mine = hold();
  heading = "home";
  // It takes the place of a chat that had yet to open.
  owed = go;
  // A roster that had to scroll needs a moment to draw the band.
  if (revealBand(id)) await new Promise((done) => setTimeout(done, 64));
  const home = anchors.get(key(id, "home"));
  const [from, band, face] = await Promise.all([measure(chat?.[1].face), measure(home?.band), measure(home?.face)]);
  if (mine !== generation) return;
  const page = going?.page ?? at.page;
  // The band has gone, or never was: nothing to go back to.
  if (!band || !face || (!going && !from)) return settle();
  setFlight({ ...looks, to: "home", band, page, size: Math.max(face.width, FLIGHT.size) });
  const lift = going ? 0 : FLIGHT.lift - 20;
  const apart = apartFrom(band, page, at.fold);
  if (!going) {
    place({ sheet: page, face: squared(from!), wash: 1 });
    pose.opacity.value = 0;
    away.value = apart ? 0 : 1;
  }
  pose.opacity.value = withTiming(1, { duration: lift });
  // The wash covers the chat, then Home is under it.
  if (lift) change(lift, go);
  else {
    owed = null;
    go();
  }
  // Across a fold the color goes where it is, once Home is under it.
  if (apart) return after(lift + 32, handOver);
  travel({ sheet: band, face: squared(face), wash: 0 }, FLIGHT.home - lift, lift);
  away.value = withDelay(lift, withTiming(0, { duration: FLIGHT.home - lift, easing: CURVE }));
  after(FLIGHT.home + 16, handOver);
}

/** What the chat on show looks like, for the way back. */
const headers = new Map<string, Looks>();
let left: string | undefined;
/** The bot whose chat was on show last, once: Home puts a screen reader back on its band. */
export function takeLeft(): string | undefined {
  const id = left;
  left = undefined;
  return id;
}

function useAnchor(id: string | undefined, place: Place, refs: Refs) {
  const { band, face } = refs;
  useLayoutEffect(() => {
    if (!id) return;
    const mine = { band, face };
    anchors.set(key(id, place), mine);
    return () => {
      if (anchors.get(key(id, place)) === mine) anchors.delete(key(id, place));
    };
  }, [id, place, band, face]);
}

/** A band on Home: its whole surface, and the square its face is drawn in. */
export const useFlightBand = (id: string, band: RefObject<ViewInstance | null>, face: RefObject<ViewInstance | null>) => useAnchor(id, "home", { band, face });

/** Brings a bot's band into view. True when the roster had to scroll. */
export const revealBand = (id: string) => [...reveals].map((reveal) => reveal(id)).some(Boolean);

/** Hears which bot is about to need its band. Answer true after scrolling to it. */
export function useFlightReveal(reveal: (id: string) => boolean) {
  useLayoutEffect(() => {
    reveals.add(reveal);
    return () => void reveals.delete(reveal);
  }, [reveal]);
}

/** Around the face in a chat's header. It says where a flight lands and where the way back starts. */
export function FlightTarget({ bot, state, colors, children }: { bot?: Bot; state?: AvatarState; colors?: Looks["colors"]; children: ReactNode }) {
  const face = useRef<ViewInstance>(null);
  // A chat kept ready behind another page is not the one being left.
  const shown = useOnShow();
  const id = shown ? bot?.id : undefined;
  useAnchor(id, "chat", { face });
  useLayoutEffect(() => {
    if (!id || !bot || !colors) return;
    const mine = { bot, state, colors };
    headers.set(id, mine);
    left = id;
    return () => {
      if (headers.get(id) === mine) headers.delete(id);
    };
  }, [id, bot, state, colors]);
  return <View ref={face} collapsable={false}>{children}</View>;
}

/** Drawn once, over the navigator (src/app/_layout.tsx). It is only a picture: nothing on it can be pressed or read out. */
export function FaceFlightLayer({ top, page: given, safe, fold = null }: {
  /** The safe area over the page. */
  top: number;
  /** What a chat's color fills, when that is not the whole window, and the fold beside it. */
  page?: Rect;
  /** That page without a rail and cutouts: its header is in the middle of this. */
  safe?: Rect;
  fold?: Rect | null;
}) {
  const { width, height } = useWindowDimensions();
  // Leaving the app, Reduce Motion or Animations off ends a flight where it was going. Its own cover must not.
  const moves = useMotion(true, { movesWhenCovered: "the flight covers the page itself" });
  const now = useFlight();
  const page = given ?? { x: 0, y: 0, width, height };
  useLayoutEffect(() => {
    stage = { page, safe: safe ?? page, fold, top, moves };
    return () => { stage = null; };
  });
  // A fold or a turn moves both ends of the path: the page is already right underneath. A fold can keep the window's size.
  const where = [width, height, page.x, page.y, page.width, page.height, fold?.x, fold?.y].join();
  useEffect(() => settle, [where, moves]);
  return now && <Picture flight={now} />;
}

function Picture({ flight: { bot, state, colors, size } }: { flight: Flight }) {
  const { dark } = useTheme();
  const wash = dark ? colors.washDark : colors.wash;
  // The largest the face gets on this trip, so it is never a small drawing scaled up.
  const [drawn, setDrawn] = useState(size);
  if (size > drawn) setDrawn(size);
  const sheet = useAnimatedStyle(() => ({
    left: 0, top: 0, width: pose.w.value, height: pose.h.value, opacity: pose.opacity.value,
    transform: [{ translateX: pose.x.value }, { translateY: pose.y.value }],
    backgroundColor: interpolateColor(pose.wash.value, [0, 1], [colors.fill, wash]),
  }), [colors.fill, wash]);
  const face = useAnimatedStyle(() => ({
    transform: [
      { translateX: pose.faceX.value - pose.x.value }, { translateY: pose.faceY.value - pose.y.value },
      { scale: pose.size.value / drawn },
    ],
  }), [drawn]);
  return (
    // Faces under a flight rest until it lands.
    <FaceCover>
      <View pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={[StyleSheet.absoluteFill, { direction: "ltr" }]}>
        <Animated.View style={[{ position: "absolute", overflow: "hidden" }, sheet]}>
          <Animated.View style={[{ position: "absolute", left: 0, top: 0, width: drawn, height: drawn, transformOrigin: "0% 0%" }, face]}>
            <BotAvatar bot={bot} state={state} size={drawn} calm={false} />
          </Animated.View>
        </Animated.View>
      </View>
    </FaceCover>
  );
}
