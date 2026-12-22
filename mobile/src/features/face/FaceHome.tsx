// Face Home on the phone, iPad and Android: a full-screen portrait of the person's team (Face spec
// pages 4, 18 to 23 and 26). Each bot is a band in its own color with its name, one short state and
// its face. Tapping a band opens that bot's Main chat; holding it opens the bot's profile, which a
// screen reader has as an action. The roster keeps the person's order (desktop/src/shared/face.ts rosterPlan) and
// scrolls rather than squeezing a band under the minimum.
//
// Faces in view blink and make one small movement for what their bot is doing (BandFace.tsx). Only the
// bands near the screen are mounted (RosterWindow.tsx). The band you pressed grows into its chat and
// its face goes to the header (FaceFlight.tsx), unless Animations is off or Reduce Motion is on.
import { useFonts } from "expo-font";
import { type Href, router, Stack, useFocusEffect } from "expo-router";
import { Menu } from "lucide-react-native";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AccessibilityInfo, I18nManager, View, type ViewInstance, useWindowDimensions } from "react-native";
import Animated, { Easing, FadeInDown } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { homeBots } from "@/features/home/homeBot";
import { useWorkAccess } from "@/features/home/useWorkAccess";
import type { Bot } from "@/link/types";
import { useBotActivity, useBots, useChats } from "@/state/hooks";
import { browseHome, homeSelection } from "@/state/homeTarget";
import { setPrefs, usePrefs } from "@/state/prefs";
import { haptic, IconButton, T, Tap, useMotion } from "@/ui";
import { colorOf, lookOf } from "@/data/botLook";
import { BAND_MIN, contrast, faceColors, FACE_MOTION, nameSize, rosterPlan, wordEms, type FaceActivity, type FaceColors } from "../../../../desktop/src/shared/face";
import { attentionStatus } from "../../../../desktop/src/shared/faceAttention";
import { bandInk } from "../../../../desktop/src/shared/faceTokens";
import { BandFace } from "./BandFace";
import { flyToChat, openingChat, revealBand, takeLeft, useFlightBand } from "./FaceFlight";
import { FACE_FONT, FaceMenu } from "./FaceMenu";
import { type RosterCell, RosterWindow, useScreenReader } from "./RosterWindow";
import { useMoreContrast } from "./tokens";
import { useAttentionCount } from "./useFaceAttention";

const BAND_FONT = { [FACE_FONT]: require("../../../assets/fonts/Gabarito-ExtraBold.ttf") };

/** Opens a bot's Main chat the way the first tab does: it becomes the bot on show, then its chat. */
export function openFace(id: string) {
  browseHome(id, homeSelection(usePrefs.getState()), setPrefs);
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
  const { width, height, fontScale } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const motion = useMotion();
  const more = useMoreContrast();
  const reader = useScreenReader();
  const [menu, setMenu] = useState(false);
  const roster = useMemo(() => rosterCells(bots.map((b) => b.id), width, height, fontScale), [bots, width, height, fontScale]);
  const byId = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);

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

  if (!bots.length) return null;
  const hero = faceColors(lookOf(bots[0]!), colorOf(bots[0]!));
  return (
    <>
    <StatusInk ink={hero.ink} />
    <View style={{ flex: 1, backgroundColor: hero.fill }}>
      <View accessibilityRole="list" accessibilityLabel="Your bots" style={{ flex: 1 }}>
        <RosterWindow frame={{ x: 0, y: 0, width, height }} height={roster.height} cells={roster.cells} style={{ flex: 1 }}
          render={(cell, near) => <FaceBand bot={byId.get(cell.id)!} hero={cell.hero} index={cell.index} width={cell.paint.width} height={cell.paint.height} near={near}
            font={fontReady ? FACE_FONT : undefined} scale={fontScale} more={more} top={cell.first ? insets.top : 0} rises={motion && !arrived} open={open}
            focus={reading === cell.id} focused={setReading} />} />
      </View>
      <View style={{ position: "absolute", top: insets.top + 4, start: insets.left + 6 }}>
        <IconButton icon={Menu} size={48} label="Menu" color={bandInk(hero, more)} onPress={() => setMenu(true)} />
      </View>
      <FaceMenu visible={menu} close={() => setMenu(false)} />
    </View>
    </>
  );
}

/**
 * The bands keep their colors in dark mode, so the clock and battery take the first band's ink. It is
 * the screen's own option, which wins over the app's style on both platforms and ends with the screen.
 */
function StatusInk({ ink }: { ink: string }) {
  return <Stack.Screen options={{ statusBarStyle: contrast(ink, "#ffffff") > contrast(ink, "#000000") ? "dark" : "light" }} />;
}

/** The same ink for a sheet over Home, such as the half-height profile: the bands stay in view behind the clock. */
export function HomeInk() {
  const first = homeBots(useBots(), useWorkAccess())[0];
  return first ? <StatusInk ink={faceColors(lookOf(first), colorOf(first)).ink} /> : null;
}

type Cell = RosterCell & { index: number; hero: boolean; /** On the top edge, under the clock. */ first: boolean };

/** The roster's bands as rectangles. None is shorter than larger type needs: then the roster scrolls. */
export function rosterCells(ids: string[], width: number, height: number, fontScale: number, rtl = I18nManager.isRTL): { height: number; cells: Cell[] } {
  const plan = rosterPlan(ids, width, height);
  const rows = plan.axis === "rows";
  const total = plan.groups.reduce((sum, g) => sum + g.grow, 0) || 1;
  const least = BAND_MIN * Math.min(2, Math.max(1, fontScale));
  const cells: Cell[] = [];
  let at = 0, tallest = height;
  plan.groups.forEach((group, gi) => {
    const share = plan.scrolls && plan.kind !== "stack" ? (gi === 0 ? 300 : 180) : 0;
    const size = rows ? Math.max(least, share, plan.scrolls && plan.kind === "stack" ? height / 7 : 0, plan.scrolls ? 0 : (height * group.grow) / total) : (width * group.grow) / total;
    const each = rows ? width / group.ids.length : Math.max(least, height / group.ids.length);
    group.ids.forEach((id, i) => {
      const paint = rows ? { x: i * each, y: at, width: each, height: size } : { x: at, y: i * each, width: size, height: each };
      cells.push({ id, index: ids.indexOf(id), hero: id === ids[0], first: paint.y === 0, paint: rtl ? { ...paint, x: width - paint.x - paint.width } : paint });
    });
    if (!rows) tallest = Math.max(tallest, each * group.ids.length);
    at += size;
  });
  return { height: rows ? Math.max(height, at) : tallest, cells };
}

/** The size a name is drawn at: the band's own, larger with the person's type, and never too wide for its longest word. */
export const fitName = (name: string, size: number, room: number, fontScale: number) =>
  Math.round(Math.max(18, Math.min(size * Math.min(2, Math.max(0.85, fontScale)), room / wordEms(name))));

/** The profile without a hold, in VoiceOver's and TalkBack's list of actions. */
const PROFILE_ACTION = [{ name: "profile", label: "Open profile" }];
/** A band already growing into its chat is past holding. */
const profile = (id: string) => {
  if (openingChat()) return;
  haptic.tap();
  openFaceProfile(id, "home");
};

/** One bot's band. Its activity hook keeps a working bot's state current without re-rendering the rest. */
const FaceBand = memo(function FaceBand({ bot, hero, index, width, height, near, font, scale, more, top, rises, open, focus, focused }: {
  bot: Bot;
  hero: boolean;
  index: number;
  width: number;
  height: number;
  /** Close enough to the screen to hold a drawing. */
  near: boolean;
  /** Gabarito once it has loaded; the system's heavy weight until then. */
  font?: string;
  /** The phone's text size. */
  scale: number;
  /** The person asked for more contrast. */
  more: boolean;
  /** Room above the first band's content for the clock and the menu button. */
  top: number;
  /** Home is arriving, so a band mounted now rises in. */
  rises: boolean;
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
  const short = Math.min(width, height);
  const art = Math.min(short * (hero ? 0.95 : 0.86), hero ? 360 : 220);
  const ink = bandInk(colors, more);
  // The words keep to their side of the face.
  const room = Math.max(96, width - 20 - art * 0.92);
  const size = fitName(bot.name, nameSize(short, hero), room, scale);
  // Decided as it mounts, so the end of the arrival doesn't cut it short.
  const [entering] = useState(rises && index < 9);
  return (
    <Animated.View entering={entering ? FadeInDown.delay(index * 45).duration(FACE_MOTION.home).easing(Easing.bezier(...FACE_MOTION.bezier)) : undefined} style={{ flex: 1 }}>
      <Tap onPress={() => open(bot, pose, colors)} feel="select" sink={0.98}
        accessibilityRole="button" accessibilityLabel={[bot.name, bot.role, status.label].filter(Boolean).join(", ")} accessibilityHint="Opens Main chat. Hold for the bot profile."
        delayLongPress={FACE_MOTION.hold} onLongPress={() => profile(bot.id)}
        accessibilityActions={PROFILE_ACTION} onAccessibilityAction={(event) => { if (event.nativeEvent.actionName === "profile") profile(bot.id); }}
        style={{ height: "100%", backgroundColor: colors.fill, overflow: "hidden" }}>
        <View ref={band} collapsable={false} style={{ flex: 1, paddingTop: top }}>
          <View pointerEvents="none" style={{ position: "absolute", end: -art * 0.08, top: top + Math.max(0, (height - top - art) / 2), width: art, height: art }}>
            {near && <BandFace bot={bot} state={pose} size={art} face={face} />}
          </View>
          <View pointerEvents="none" style={{ position: "absolute", start: 20, width: room, bottom: Math.max(12, short * 0.08) }}>
            <T numberOfLines={height < size * 3.2 ? 1 : 2} allowFontScaling={false}
              style={{ color: ink, fontFamily: font, fontWeight: font ? undefined : "800", fontSize: size, lineHeight: size * 1.08, letterSpacing: -size * 0.045 }}>{bot.name}</T>
            {/* Full strength: a custom color's ink only just reaches 4.5:1. */}
            <T variant="footnote" weight="600" numberOfLines={1} maxFontSizeMultiplier={2} style={{ color: ink, marginTop: 2 }}>
              {status.tone === "needs" ? "● " : ""}{status.label}
            </T>
          </View>
        </View>
      </Tap>
    </Animated.View>
  );
});
