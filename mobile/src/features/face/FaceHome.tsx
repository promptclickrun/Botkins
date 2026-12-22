// Face Home on the phone, iPad and Android: a full-screen portrait of the person's team (Face spec
// pages 4, 18 to 23 and 26). Each bot is a band in its own color with its name, one short state and
// its face. Tapping a band opens that bot's Main chat; holding it opens the bot's profile
// (FaceProfile.tsx), which a screen reader reaches as an action of the band. The roster keeps the
// person's order (desktop/src/shared/face.ts rosterPlan) and scrolls rather than squeezing a band
// under the minimum.
//
// Faces hold their still pose, as lists do everywhere (DEVELOPMENT.md design rule 10). The band you
// pressed grows to fill the screen while its chat opens, unless Reduce Motion or Animations is off.
import { useFonts } from "expo-font";
import { type Href, router, useFocusEffect } from "expo-router";
import { setStatusBarStyle } from "expo-status-bar";
import { Menu } from "lucide-react-native";
import { memo, useCallback, useMemo, useRef, useState } from "react";
import { ScrollView, View, type ViewInstance, useWindowDimensions } from "react-native";
import Animated, { FadeInDown, runOnJS, useAnimatedStyle, useSharedValue, withTiming, Easing } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { homeBots } from "@/features/home/homeBot";
import { useWorkAccess } from "@/features/home/useWorkAccess";
import type { Bot } from "@/link/types";
import { useBotActivity, useBots, useChats } from "@/state/hooks";
import { browseHome, homeSelection } from "@/state/homeTarget";
import { setPrefs, usePrefs } from "@/state/prefs";
import { BotAvatar, haptic, IconButton, T, Tap, useMotion } from "@/ui";
import { colorOf, lookOf } from "@/data/botLook";
import { contrast, faceColors, FACE_MOTION, nameSize, rosterPlan, type FaceActivity, type FaceColors } from "../../../../desktop/src/shared/face";
import { attentionStatus } from "../../../../desktop/src/shared/faceAttention";
import { FACE_FONT, FaceMenu } from "./FaceMenu";
import { useAttentionCount } from "./useFaceAttention";

const BAND_FONT = { [FACE_FONT]: require("../../../assets/fonts/Gabarito-ExtraBold.ttf") };

/** Where a pressed band was, for the band that grows into the chat. */
type Grow = { x: number; y: number; w: number; h: number; fill: string };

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
  const { width, height } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const motion = useMotion();
  const [menu, setMenu] = useState(false);
  const plan = useMemo(() => rosterPlan(bots.map((b) => b.id), width, height), [bots, width, height]);
  const byId = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);

  // The pressed band grows to the screen, then the chat opens over it.
  const [grow, setGrow] = useState<Grow | null>(null);
  const progress = useSharedValue(0);
  const opening = useRef(false);
  const open = (bot: Bot, from: Grow | null) => {
    if (opening.current) return;
    if (!motion || !from) return openFace(bot.id);
    opening.current = true;
    setGrow(from);
    progress.value = 0;
    const done = () => {
      openFace(bot.id);
      // The chat is on top now; the grown band goes once the push has covered it.
      setTimeout(() => {
        setGrow(null);
        opening.current = false;
      }, FACE_MOTION.home);
    };
    progress.value = withTiming(1, { duration: FACE_MOTION.panel, easing: Easing.bezier(0.2, 0.8, 0.22, 1) }, (finished) => {
      if (finished) runOnJS(done)();
    });
  };
  // A band already growing into its chat is past holding.
  const profile = (bot: Bot) => {
    if (!opening.current) openFaceProfile(bot.id, "home");
  };
  const grown = useAnimatedStyle(() => {
    if (!grow) return { opacity: 0 };
    const p = progress.value;
    return {
      position: "absolute",
      left: grow.x * (1 - p),
      top: grow.y * (1 - p),
      width: grow.w + (width - grow.w) * p,
      height: grow.h + (height - grow.h) * p,
      backgroundColor: grow.fill,
    };
  }, [grow, width, height]);

  if (!bots.length) return null;
  const total = plan.groups.reduce((sum, g) => sum + g.grow, 0) || 1;
  const along = plan.axis === "rows" ? height : width;
  const across = plan.axis === "rows" ? width : height;
  const roster = plan.groups.map((group, gi) => {
    const size = plan.scrolls ? Math.max(along / Math.max(1, plan.groups.length), gi === 0 ? 300 : 160) : (along * group.grow) / total;
    const short = Math.min(size, across / group.ids.length);
    return (
      <View key={group.ids.join("|")} style={{ flexDirection: plan.axis === "rows" ? "row" : "column",
        ...(plan.scrolls ? { [plan.axis === "rows" ? "height" : "width"]: plan.kind === "stack" ? Math.max(80, size) : size } : { flexGrow: group.grow, flexBasis: 0 }) }}>
        {group.ids.map((id) => {
          const bot = byId.get(id)!;
          const hero = id === bots[0]!.id;
          return <FaceBand key={id} bot={bot} hero={hero} index={bots.indexOf(bot)} name={nameSize(short, hero)} short={short} font={fontReady ? FACE_FONT : undefined}
            top={gi === 0 ? insets.top : 0} motion={motion} open={open} profile={profile} />;
        })}
      </View>
    );
  });
  const hero = faceColors(lookOf(bots[0]!), colorOf(bots[0]!));
  return (
    <>
    <StatusInk ink={hero.ink} />
    <View style={{ flex: 1, backgroundColor: hero.fill }}>
      {plan.scrolls ? (
        <ScrollView horizontal={plan.axis === "columns"} contentContainerStyle={{ flexDirection: plan.axis === "rows" ? "column" : "row" }}
          accessibilityRole="list" accessibilityLabel="Your bots">{roster}</ScrollView>
      ) : (
        <View accessibilityRole="list" accessibilityLabel="Your bots" style={{ flex: 1, flexDirection: plan.axis === "rows" ? "column" : "row" }}>{roster}</View>
      )}
      <View style={{ position: "absolute", top: insets.top + 4, left: insets.left + 6 }}>
        <IconButton icon={Menu} size={48} label="Menu" color={hero.ink} onPress={() => setMenu(true)} />
      </View>
      {grow && <Animated.View pointerEvents="none" style={grown} />}
      <FaceMenu visible={menu} close={() => setMenu(false)} />
    </View>
    </>
  );
}

/**
 * The bands keep their colors in dark mode, so the clock and battery take the first band's ink
 * while Home is in front, and the app's own style again when a chat or place covers it.
 */
function StatusInk({ ink }: { ink: string }) {
  const style = contrast(ink, "#ffffff") > contrast(ink, "#000000") ? "dark" : "light";
  useFocusEffect(useCallback(() => {
    setStatusBarStyle(style, true);
    return () => setStatusBarStyle("auto", true);
  }, [style]));
  return null;
}

/** The profile without a hold, in VoiceOver's and TalkBack's list of actions. */
const PROFILE_ACTION = [{ name: "profile", label: "Open profile" }];

/** One bot's band. Its activity hook keeps a working bot's state current without re-rendering the rest. */
const FaceBand = memo(function FaceBand({ bot, hero, index, name, short, font, top, motion, open, profile }: {
  bot: Bot;
  hero: boolean;
  index: number;
  name: number;
  short: number;
  /** Gabarito once it has loaded; the system's heavy weight until then. */
  font?: string;
  /** Room for the status bar on the first row. */
  top: number;
  motion: boolean;
  open: (bot: Bot, from: Grow | null) => void;
  profile: (bot: Bot) => void;
}) {
  const { status, pose, colors } = useFaceState(bot);
  const band = useRef<ViewInstance>(null);
  const art = Math.min(short * (hero ? 0.95 : 0.86), hero ? 360 : 220);
  const press = () => {
    const node = band.current;
    if (!node) return open(bot, null);
    node.measureInWindow((x, y, w, h) => open(bot, w > 0 ? { x, y, w, h, fill: colors.fill } : null));
  };
  return (
    <Animated.View entering={motion ? FadeInDown.delay(index * 45).duration(FACE_MOTION.home).easing(Easing.bezier(0.2, 0.8, 0.22, 1)) : undefined}
      style={{ flex: 1, minHeight: 80, minWidth: 0 }}>
      <Tap onPress={press} feel="select" sink={0.98}
        accessibilityRole="button" accessibilityLabel={bot.name + ", " + status.label} accessibilityHint="Opens Main chat. Hold for the bot profile."
        delayLongPress={FACE_MOTION.hold} onLongPress={() => { haptic.tap(); profile(bot); }}
        accessibilityActions={PROFILE_ACTION} onAccessibilityAction={(event) => { if (event.nativeEvent.actionName === "profile") profile(bot); }}
        style={{ flex: 1, backgroundColor: colors.fill, overflow: "hidden" }}>
        <View ref={band} collapsable={false} style={{ flex: 1, paddingTop: top }}>
          <View pointerEvents="none" style={{ position: "absolute", right: -art * 0.08, top: top + Math.max(0, (short - top - art) / 2), width: art, height: art }}>
            <BotAvatar bot={bot} size={art} state={pose} still />
          </View>
          <View pointerEvents="none" style={{ position: "absolute", left: 20, right: art * 0.55, bottom: Math.max(12, short * 0.08) }}>
            <T numberOfLines={2} maxFontSizeMultiplier={1.4}
              style={{ color: colors.ink, fontFamily: font, fontWeight: font ? undefined : "800", fontSize: name, lineHeight: name * 1.02, letterSpacing: -name * 0.045 }}>{bot.name}</T>
            <T variant="footnote" numberOfLines={1} style={{ color: colors.ink, opacity: 0.86, marginTop: 2 }}>
              {status.tone === "needs" ? "● " : ""}{status.label}
            </T>
          </View>
        </View>
      </Tap>
    </Animated.View>
  );
});
