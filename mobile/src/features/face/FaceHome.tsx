// Face Home on the phone, iPad and Android: a full-screen portrait of the person's team (Face spec
// pages 4, 18 to 23 and 26). Each bot is a band in its own color with its name, one short state and
// its face. Tapping a band opens that bot's Main chat; holding it opens the bot's profile, which a
// screen reader has as an action. The roster keeps the person's order and scrolls rather than squeezing
// a band under the minimum. Where each band goes in every window, folded or not, is layout/homePlan.ts.
//
// Faces in view blink and make one small movement for what their bot is doing (BandFace.tsx). Only the
// bands near the screen are mounted (RosterWindow.tsx). The band you pressed grows into its chat and
// its face goes to the header (FaceFlight.tsx), unless Animations is off or Reduce Motion is on.
import { useFonts } from "expo-font";
import { type Href, router, Stack, useFocusEffect } from "expo-router";
import { Menu } from "lucide-react-native";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AccessibilityInfo, I18nManager, View, type ViewInstance, useWindowDimensions } from "react-native";
import Animated, { Easing, FadeInDown, type SharedValue, useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";
import { homeBots } from "@/features/home/homeBot";
import { useWorkAccess } from "@/features/home/useWorkAccess";
import type { Bot } from "@/link/types";
import { useBotActivity, useBots, useChats } from "@/state/hooks";
import { setPrefs } from "@/state/prefs";
import { haptic, IconButton, T, Tap, useMotion, useTheme } from "@/ui";
import { colorOf, lookOf } from "@/data/botLook";
import { contrast, faceColors, FACE_MOTION, wordEms, type FaceActivity, type FaceColors } from "../../../../desktop/src/shared/face";
import { attentionStatus } from "../../../../desktop/src/shared/faceAttention";
import { bandInk, FACE_TYPE, faceTracking } from "../../../../desktop/src/shared/faceTokens";
import { BandFace } from "./BandFace";
import { flyToChat, openingChat, revealBand, takeLeft, useFlightBand } from "./FaceFlight";
import { FACE_FONT, FaceMenu } from "./FaceMenu";
import { carry, faceLayout, place } from "./layout/geometry";
import { cellArt, firstShown, type HomeArea, type HomeCell, homePlan, MENU, offsetOf, TYPE_MOST } from "./layout/homePlan";
import { useFaceWindow } from "./layout/useFaceWindow";
import { type RosterHandle, RosterWindow, useScreenReader } from "./RosterWindow";
import { useMoreContrast } from "./tokens";
import { useAttentionCount } from "./useFaceAttention";

/** How far a band is from its place while the screen folds, opens or turns. */
type Move = { x: number; y: number; fade: boolean };
const CURVE = Easing.bezier(...FACE_MOTION.bezier);

const BAND_FONT = { [FACE_FONT]: require("../../../assets/fonts/Gabarito-ExtraBold.ttf") };

/** Opens a bot's Main chat: it becomes the bot /main shows, then its chat. */
export function openFace(id: string) {
  setPrefs({ homeBot: id });
  router.push("/main" as Href);
}

/** The bot's profile, over Home or over its chat. */
export function openFaceProfile(id: string, from: "home" | "chat") {
  router.push({ pathname: "/face-profile", params: { bot: id, from } } as unknown as Href);
}

/** What a face says about its bot now: one short state, the pose it holds and its colors. */
export function useFaceState(bot: Bot) {
  const activity = useBotActivity(bot.id) as FaceActivity;
  const chats = useChats();
  // The same list Main and the profile show, so a band never says "Needs you" with nothing behind it.
  const count = useAttentionCount(bot.id);
  const last = useMemo(() => chats.reduce((t, c) => (c.botId === bot.id && c.time > t ? c.time : t), 0) || undefined, [chats, bot.id]);
  const { status, pose } = attentionStatus(activity, count, last, Date.now());
  const colors: FaceColors = useMemo(() => faceColors(lookOf(bot), colorOf(bot)), [bot]);
  return { status, pose, colors };
}

export default function FaceHome() {
  // The bands are memoized, so they hear when the font arrives through this (Android loads it after the first draw).
  const [fontReady] = useFonts(BAND_FONT);
  const all = useBots();
  const access = useWorkAccess();
  const bots = useMemo(() => homeBots(all, access), [all, access]);
  const { fontScale } = useWindowDimensions();
  const box = useFaceWindow();
  const { width, height } = box;
  const rtl = I18nManager.isRTL;
  const layout = useMemo(() => faceLayout(box, undefined, rtl), [box, rtl]);
  const { colors } = useTheme();
  const motion = useMotion();
  const more = useMoreContrast();
  const reader = useScreenReader();
  const [menu, setMenu] = useState(false);
  const plan = useMemo(() => homePlan(bots.map((b) => b.id), layout, { width, height }, fontScale, rtl), [bots, layout, width, height, fontScale, rtl]);
  const byId = useMemo(() => new Map(bots.map((bot, index) => [bot.id, { bot, index }])), [bots]);

  // The bands rise in once, when Home first has bots to show. One mounted after that is simply there.
  const [arrived, setArrived] = useState(false);
  const some = bots.length > 0;
  useEffect(() => { if (some) setArrived(true); }, [some]);

  // Back from a chat: its band is in view, and a screen reader is on it.
  const [reading, setReading] = useState<string>();
  useFocusEffect(useCallback(() => {
    const id = takeLeft();
    if (!id) return;
    revealBand(id);
    if (reader) setReading(id);
  }, [reader]));

  const open = useCallback((bot: Bot, state: FaceActivity, colors: FaceColors) => {
    void flyToChat({ bot, state, colors, go: () => openFace(bot.id) });
  }, []);

  // A new arrangement starts from where every band is on screen now, also halfway through the last one,
  // and the list stays at the bot that was first on screen.
  const lists = useRef<(RosterHandle | null)[]>([]);
  const [shown] = useState(() => ({ plan, offset: 0, anchor: undefined as string | undefined, settled: 0, moves: new Map<string, Move>() }));
  const [moves, setMoves] = useState(shown.moves);
  const fold = useSharedValue(0);
  useLayoutEffect(() => {
    if (shown.plan === plan) return;
    const before = shown.plan.areas.findIndex(scrolls), after = plan.areas.findIndex(scrolls);
    const offset = after < 0 ? 0 : offsetOf(plan.areas[after]!, shown.anchor);
    const spots = (at: typeof plan, list: number, y: number) => new Map(at.areas.flatMap((part, i) =>
      part.cells.map((cell) => [cell.id, { ...cell.paint, x: cell.paint.x + part.frame.x, y: cell.paint.y + part.frame.y - (i === list ? y : 0) }] as const)));
    const was = spots(shown.plan, before, shown.offset), now = spots(plan, after, offset);
    const left = fold.value;
    const next = new Map<string, Move>();
    if (motion) for (const [id, to] of now) {
      const from = was.get(id), on = shown.moves.get(id);
      if (!from) continue;
      const move = carry({ ...from, x: from.x + (on?.x ?? 0) * left, y: from.y + (on?.y ?? 0) * left }, to, layout.fold);
      if (move.x || move.y || move.fade) next.set(id, move);
    }
    Object.assign(shown, { plan, offset, moves: next, settled: Date.now() + FACE_MOTION.fold });
    if (before >= 0 && before !== after) lists.current[before]?.scrollTo(0);
    if (after >= 0) lists.current[after]?.scrollTo(offset);
    setMoves(next);
    fold.value = next.size ? 1 : 0;
    if (!next.size) return;
    fold.value = withTiming(0, { duration: FACE_MOTION.fold, easing: CURVE });
    // The bands were asked where they are while they were still moving.
    const landed = setTimeout(() => { for (const list of lists.current) list?.check(); }, FACE_MOTION.fold + 32);
    return () => clearTimeout(landed);
  }, [plan, layout, motion, shown, fold]);
  // The person's own place in the list: where they scrolled to, or the bot they came back to. A list a
  // fold has just shortened reports a position too, and that one is nobody's.
  const scrolled = (part: HomeArea, y: number) => {
    shown.offset = y;
    if (Date.now() >= shown.settled) shown.anchor = y > 0 ? firstShown(part, y) : undefined;
  };

  if (!bots.length) return null;
  const hero = faceColors(lookOf(bots[0]!), colorOf(bots[0]!));
  return (
    <>
    <StatusInk menu={menu} ink={hero.ink} />
    <View style={{ flex: 1, backgroundColor: colors.canvas }}>
      <View accessibilityRole="list" accessibilityLabel="Your bots" style={{ flex: 1 }}>
        {plan.areas.map((part, at) => (
          <RosterWindow key={at} ref={(list) => { lists.current[at] = list; }} frame={part.frame} height={part.height} cells={part.cells}
            style={place(part.frame, width, rtl)} onOffset={scrolls(part) ? (y) => scrolled(part, y) : undefined}
            render={(cell, near) => {
              const { bot, index } = byId.get(cell.id)!;
              return <FaceBand bot={bot} cell={cell} hero={index === 0} index={index} near={near} font={fontReady ? FACE_FONT : undefined} scale={fontScale} more={more}
                rises={motion && !arrived} fold={fold} move={moves.get(cell.id)} open={open} focus={reading === cell.id} focused={setReading} />;
            }} />
        ))}
      </View>
      <View style={place({ ...plan.menu, width: MENU, height: MENU }, width, rtl)}>
        <IconButton icon={Menu} size={MENU} label="Menu" color={bandInk(hero, more)} onPress={() => setMenu(true)} />
      </View>
      <FaceMenu visible={menu} close={() => setMenu(false)} />
    </View>
    </>
  );
}

/**
 * The bands keep their colors in dark mode, so the clock and battery take the first band's ink. It is
 * the screen's own option, which wins over the app's style on both platforms and ends with the screen.
 * Over the open menu the clock is not on a band and has the app's own style. In a rail the icons stay on
 * the bands, also beside the menu, and whichever band has scrolled there: every band color is light, so
 * dark icons read on all of them.
 */
function StatusInk({ ink, menu }: { ink: string; menu?: boolean }) {
  const { rail } = useFaceWindow().shape;
  const { dark } = useTheme();
  const plain = dark ? "light" : "dark";
  return <Stack.Screen options={{ statusBarStyle: rail ? "dark" : menu ? plain : contrast(ink, "#ffffff") > contrast(ink, "#000000") ? "dark" : "light" }} />;
}

/** The same ink for a sheet over Home, such as the half-height profile: the bands stay in view behind the clock. */
export function HomeInk() {
  const first = homeBots(useBots(), useWorkAccess())[0];
  return first ? <StatusInk ink={faceColors(lookOf(first), colorOf(first)).ink} /> : null;
}

const scrolls = (part: HomeArea) => part.height > part.frame.height + 1;

/** A space, or a character a line may break after, such as Chinese. */
const WRAPS = /[\s\u1100-\u11ff\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uff60]/;

/** The size a name is drawn at: the band's own, larger with the person's type, and never too wide for its longest word. */
export const fitName = (name: string, size: number, room: number, fontScale: number) =>
  Math.round(Math.max(18, Math.min(size * Math.min(TYPE_MOST, Math.max(0.85, fontScale)), room / wordEms(name))));

/** The largest name of one line that fits between the Menu button and a band's state, in `height` of it. */
export const nameUnder = (height: number, fontScale: number) => Math.max(18, Math.floor((height - 4 - MENU - 20 * Math.min(2, fontScale)) / 1.08));

/** The profile without a hold, in VoiceOver's and TalkBack's list of actions. */
const PROFILE_ACTION = [{ name: "profile", label: "Open profile" }];
/** A band already growing into its chat is past holding. */
const profile = (id: string) => {
  if (openingChat()) return;
  haptic.tap();
  openFaceProfile(id, "home");
};

/** One bot's band. Its activity hook keeps a working bot's state current without re-rendering the rest. */
const FaceBand = memo(function FaceBand({ bot, cell, hero, index, near, font, scale, more, rises, fold, move, open, focus, focused }: {
  bot: Bot;
  /** Its color and its safe part. RosterWindow has already put it in its place. */
  cell: HomeCell;
  hero: boolean;
  index: number;
  /** Close enough to the screen to hold a drawing. */
  near: boolean;
  /** Gabarito once it has loaded; the system's heavy weight until then. */
  font?: string;
  /** The phone's text size. */
  scale: number;
  /** The person asked for more contrast. */
  more: boolean;
  /** Home is arriving, so a band mounted now rises in. */
  rises: boolean;
  /** 1 at the start of a fold, 0 at rest, and how far `move` still is from this band's place. */
  fold: SharedValue<number>;
  move?: Move;
  open: (bot: Bot, state: FaceActivity, colors: FaceColors) => void;
  /** Put a screen reader on this band, and say when that is done. */
  focus: boolean;
  focused: (id?: string) => void;
}) {
  const { status, pose, colors } = useFaceState(bot);
  const band = useRef<ViewInstance>(null);
  const face = useRef<ViewInstance>(null);
  useFlightBand(bot.id, band, face);
  useEffect(() => {
    if (!focus || !band.current) return;
    AccessibilityInfo.sendAccessibilityEvent(band.current, "focus");
    focused(undefined);
  }, [focus, focused]);
  // Inside the band, styles mirror by themselves in right-to-left text. Only its safe part has to follow.
  const { paint } = cell;
  const safe = I18nManager.isRTL ? { ...cell.safe, x: 2 * paint.x + paint.width - cell.safe.x - cell.safe.width } : cell.safe;
  const art = cellArt({ paint, safe }, hero);
  const inset = Math.max(12, Math.min(24, safe.width * 0.06)), pad = Math.max(10, Math.min(24, safe.height * 0.08));
  const foot = paint.y + paint.height - safe.y - safe.height;
  const ink = bandInk(colors, more);
  // The words keep to their side of the face, or under it.
  const room = art.tile ? safe.width - inset * 2 : safe.width * 0.62 - inset;
  // The first bot's words stay below the Menu button.
  const under = hero && !art.tile ? nameUnder(safe.height - pad, scale) : Infinity;
  const size = Math.min(under, fitName(bot.name, art.name, room, scale));
  // Two lines only for a name that can wrap between words, each of which fits: the phone would break a word to fill them.
  const wraps = WRAPS.test(bot.name.trim()) && wordEms(bot.name) * 18 <= room;
  // Tight only where the type is large. A name its size can't hold is spaced for the smallest it shrinks to.
  const tracking = faceTracking(wordEms(bot.name) * (size - 0.5) <= room ? size : size * 0.6, FACE_TYPE.display.tracking);
  const lines = wraps && size * 2 <= under && (art.tile ? safe.height * 0.5 : safe.height - pad * 2) >= size * 2.16 + 20 * Math.min(TYPE_MOST, scale) ? 2 : 1;
  const moving = useAnimatedStyle(() => move ? {
    transform: [{ translateX: move.x * fold.value }, { translateY: move.y * fold.value }],
    opacity: move.fade ? 1 - fold.value : 1,
  } : { transform: [{ translateX: 0 }, { translateY: 0 }], opacity: 1 }, [move]);
  // Decided as it mounts, so the end of the arrival doesn't cut it short.
  const [entering] = useState(rises && index < 9);
  return (
    <Animated.View entering={entering ? FadeInDown.delay(index * 45).duration(FACE_MOTION.home).easing(CURVE) : undefined} style={{ flex: 1 }}>
      <Animated.View style={[{ flex: 1 }, moving]}>
      <Tap onPress={() => open(bot, pose, colors)} feel="select" sink={0.98}
        accessibilityRole="button" accessibilityLabel={[bot.name, bot.role, status.label].filter(Boolean).join(", ")} accessibilityHint="Opens Main chat. Hold for the bot profile."
        delayLongPress={FACE_MOTION.hold} onLongPress={() => profile(bot.id)}
        accessibilityActions={PROFILE_ACTION} onAccessibilityAction={(event) => { if (event.nativeEvent.actionName === "profile") profile(bot.id); }}
        style={{ height: "100%", backgroundColor: colors.fill, overflow: "hidden" }}>
        <View ref={band} collapsable={false} style={{ flex: 1 }}>
          <View pointerEvents="none" style={{ position: "absolute", left: art.left, top: art.top, width: art.size, height: art.size }}>
            {near && <BandFace bot={bot} state={pose} size={art.size} face={face} />}
          </View>
          <View pointerEvents="none" style={{ position: "absolute", left: safe.x - paint.x + inset, width: room, bottom: foot + pad }}>
            <T numberOfLines={lines} allowFontScaling={false} adjustsFontSizeToFit minimumFontScale={0.6}
              style={{ color: ink, fontFamily: font, fontWeight: font ? undefined : "800", fontSize: size, lineHeight: size * 1.08, letterSpacing: tracking }}>{bot.name}</T>
            {/* Full strength: a custom color's ink only just reaches 4.5:1. */}
            <T variant="footnote" weight="600" numberOfLines={1} maxFontSizeMultiplier={2} style={{ color: ink, marginTop: 2 }}>
              {status.tone === "needs" ? "● " : ""}{status.label}
            </T>
          </View>
        </View>
      </Tap>
      </Animated.View>
    </Animated.View>
  );
});
