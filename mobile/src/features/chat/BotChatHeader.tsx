import { router, useIsFocused } from "expo-router";
import { ChevronDown, ChevronLeft, ListChecks, Menu, Users } from "lucide-react-native";
import { memo, type ReactNode, type RefObject, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Pressable, View } from "react-native";
import { GestureDetector, useCompetingGestures, usePanGesture, useTapGesture } from "react-native-gesture-handler";
import Animated, { cancelAnimation, type SharedValue, useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import type { StoreApi } from "zustand";
import { BotRail, type BotRailProps } from "@/features/home/BotRail";
import { canUseChat } from "@/features/home/homeBot";
import { finishPull, headerMinimum, headerSlots, STRIP } from "@/features/home/strip";
import { useCarousel } from "@/features/home/useCarousel";
import { useWorkAccess } from "@/features/home/useWorkAccess";
import { VoiceAvatarAnchor } from "@/features/voice/VoiceAvatarTransition";
import type { Bot } from "@/link/types";
import { type AvatarState, useBots, useChats } from "@/state/hooks";
import { usePrefs } from "@/state/prefs";
import { useAppActive } from "@/state/useAppActive";
import { showToast, useApp } from "@/state/store";
import { hostOfId } from "@/state/unified";
import { BotAvatar, Glass, haptic, IconButton, openDrawer, radius, space, T, useMotion, useOnShow, useTheme } from "@/ui";
import type { todoProgress } from "../../../link-host/session-todos";
import { fitHeaderWork, todoWidth, type TodoSize, type WorkOverflow } from "./duoActions";
import { chatForTap } from "./habits";
import { openInboxMain } from "./open";
import { unreadBotIds } from "./unread";

export type HomeBar = Pick<BotRailProps, "bots" | "chosen" | "onPick" | "onMove" | "free"> & { back?: boolean };
type Todos = { progress: ReturnType<typeof todoProgress>; onPress: () => void; expanded?: boolean };

type Agents = { onPress: () => void; expanded?: boolean; spoken?: string; waiting?: boolean };

/** In a group or project, measure between the actual navigation and sheet controls.
 * The row flexes independently of its contents so changing buttons cannot resize it. */
export function ChatTitleRow({ title, children, gap = 0, onWidth }: {
  title: ReactNode; children: ReactNode; gap?: number; onWidth: (width: number) => void;
}) {
  return <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap }}
    onLayout={event => onWidth(Math.max(0, Math.floor(event.nativeEvent.layout.width - gap)))}>
    <View style={{ flex: 1, minWidth: 0, alignItems: "flex-start" }}>{title}</View>
    {children}
  </View>;
}

export function AgentsButton({ onPress, expanded, spoken, waiting }: Agents) {
  const { colors } = useTheme();
  return <Pressable accessibilityRole="button" accessibilityLabel="Agents" accessibilityState={{ expanded }}
    accessibilityValue={spoken ? { text: spoken } : undefined} onPress={onPress}
    style={{ width: 44, minHeight: 44, alignItems: "center", justifyContent: "center" }}>
    <Users size={20} color={waiting ? colors.warning : expanded ? colors.accent : colors.ink} strokeWidth={2.1} />
  </Pressable>;
}

export function TodoButton({ progress, onPress, expanded, size }: Todos & { size: TodoSize }) {
  const { colors } = useTheme();
  const color = progress.failed ? colors.danger : progress.blocked ? colors.warning : colors.ink;
  return <Pressable accessibilityRole="button" accessibilityLabel={progress.spoken} accessibilityState={{ expanded }} onPress={onPress}
    style={{ width: todoWidth(size, progress.fraction), minHeight: 44, alignItems: "center", justifyContent: "center", flexDirection: "row", gap: space.xs }}>
    <ListChecks size={19} color={color} strokeWidth={2.2} />
    {size !== "icon" && <T variant="footnote" weight="600" color={color} numberOfLines={1} adjustsFontSizeToFit
      style={{ flexShrink: 1, fontVariant: ["tabular-nums"], writingDirection: "ltr" }}>{size === "full" ? `Todos ${progress.fraction}` : progress.fraction}</T>}
  </Pressable>;
}

type Chrome = {
  todos?: Todos;
  agents?: Agents;
  status?: string;
  state?: AvatarState;
  active?: boolean;
  docked?: boolean;
  leading?: ReactNode;
  extraLeading?: boolean;
  expand?: ReactNode;
  goal?: ReactNode;
  meter?: ReactNode;
  views?: ReactNode;
  menu?: (ring: boolean, includeViews: boolean, overflow: WorkOverflow) => ReactNode;
  onHeight?: (height: number) => void;
  dismiss?: RefObject<(() => void) | null>;
  draft?: StoreApi<string>;
  bannerOffset?: SharedValue<number>;
  /** Glass around the buttons only, as on the landing chat. Every chat on iPhone Duo uses it. */
  floating?: boolean;
};

/** Pages, Inbox and split Threads keep their own navigation and never change the startup bot. */
export function ThreadBotHeader({ bot, open, ...chrome }: Chrome & { bot: Bot; open: (id: string) => void }) {
  const access = useWorkAccess();
  const { shown } = useCarousel(useBots(), access);
  const bots = useMemo(() => {
    const allowed = shown.filter(item => canUseChat(access(item.id)));
    return allowed.some(item => item.id === bot.id) ? allowed : [bot];
  }, [shown, access, bot]);
  const request = useRef(0);
  const active = useAppActive(chrome.active);
  useLayoutEffect(() => () => { request.current++; }, [bot.id, active]);
  const pick = (id: string) => {
    const viewer = access(id);
    if (!viewer || !canUseChat(viewer)) return;
    const token = ++request.current;
    const { pairing, parts } = useApp.getState();
    const host = hostOfId(id, pairing?.serverId ?? null);
    if (host && viewer.main) return void openInboxMain(id, viewer, host, () => token === request.current, open);
    const held = chatForTap(parts.chats?.filter(chat => !chat.archived) ?? [], id, "latest", viewer.personId);
    if (held) open(held.id);
    else showToast("No chat yet. Start one from the bot’s page.");
  };
  return <BotChatHeader {...chrome} bots={bots} chosen={bot.id} onPick={pick} />;
}

// Only an open switcher needs the other chats' unread state.
const VisibleRail = memo(function VisibleRail(props: Omit<BotRailProps, "unread">) {
  const chats = useChats();
  const unread = useMemo(() => unreadBotIds(chats), [chats]);
  return <BotRail {...props} unread={unread} />;
});

type Phase = "closed" | "opening" | "open" | "closing";
type Props = Chrome & HomeBar & { home?: boolean };
const face = 34;

export const BotChatHeader = memo(function BotChatHeader({ bots, chosen, onPick, home, floating = home, onMove, free, back, status, state, docked, active = true, leading, extraLeading, expand, meter, goal, views, menu, onHeight, dismiss, draft, bannerOffset, todos, agents }: Props) {
  const focused = useIsFocused();
  const shown = useOnShow(focused && active);
  const visible = useAppActive(shown && focused && active);
  const motion = useMotion(visible);
  const keepName = usePrefs(p => p.nameTag);
  const [width, setWidth] = useState(0);
  const [height, setHeight] = useState(50);
  const [phase, setPhase] = useState<Phase>("closed");
  const [preview, setPreview] = useState<Bot>();
  const [busy, setBusy] = useState(false);
  const [touching, setTouching] = useState(false);
  const localProgress = useSharedValue(0);
  const progress = bannerOffset ?? localProgress;
  const start = useSharedValue(0);
  const current = useMemo(() => bots.find(b => b.id === chosen), [bots, chosen]);
  const canSwitch = !!current && bots.length > 1 && !docked;
  const showFace = !docked || home;
  const enabled = visible && canSwitch;
  const mounted = enabled && phase !== "closed" && width > 0;
  const open = mounted && phase === "open";
  const bot = mounted && preview ? preview : current;
  const left = leading === undefined ? <IconButton icon={back ? ChevronLeft : Menu} size={44} label={back ? "Back" : "Menu"} onPress={back ? () => router.back() : openDrawer} /> : leading;
  const controlsWidth = width - (extraLeading ? 44 : 0);
  const work = fitHeaderWork(controlsWidth, headerMinimum(!!left, !!expand, canSwitch, true), todos?.progress.fraction, !!agents);
  const slots = headerSlots(controlsWidth - work.used, !!left, !!expand, canSwitch, !!goal, !!meter);
  const latest = useRef({ enabled, onPick, bots });
  useLayoutEffect(() => { latest.current = { enabled, onPick, bots }; });
  const epoch = useRef(0);
  const reset = useCallback(() => {
    epoch.current++;
    cancelAnimation(progress);
    progress.value = 0;
    setPreview(undefined);
    setPhase("closed");
    setBusy(false);
    setTouching(false);
  }, [progress]);
  useLayoutEffect(() => {
    reset();
    return () => { epoch.current++; latest.current.enabled = false; cancelAnimation(progress); progress.value = 0; };
  }, [chosen, enabled, motion, progress, reset]);
  const finish = useCallback((token: number, expand: boolean, id?: string) => {
    if (epoch.current !== token || !latest.current.enabled) return;
    if (expand) setPhase("open");
    else {
      reset();
      if (id && id !== chosen && latest.current.bots.some(item => item.id === id)) latest.current.onPick(id);
    }
  }, [chosen, reset]);
  const settle = useCallback((expand: boolean, id?: string) => {
    if (!latest.current.enabled) return;
    const token = ++epoch.current;
    const target = expand ? 1 : 0;
    if (id) setPreview(latest.current.bots.find(item => item.id === id));
    if (!motion) {
      progress.value = target;
      finish(token, expand, id);
      return;
    }
    setPhase(expand ? "opening" : "closing");
    progress.value = withTiming(target, { duration: STRIP.travelMs }, done => {
      if (done) scheduleOnRN(finish, token, expand, id);
    });
  }, [finish, motion, progress]);
  const close = useCallback(() => settle(false), [settle]);
  useEffect(() => {
    if (!open || busy || touching || !enabled) return;
    const timer = setTimeout(close, STRIP.idleMs);
    return () => clearTimeout(timer);
  }, [open, busy, touching, enabled, close]);
  useLayoutEffect(() => {
    if (!mounted || phase === "closing") return;
    if (dismiss) dismiss.current = close;
    const stop = draft?.subscribe(close);
    return () => { if (dismiss) dismiss.current = null; stop?.(); };
  }, [mounted, phase, dismiss, draft, close]);

  const profile = () => {
    if (!current || !visible || busy || phase === "closing") return;
    reset();
    haptic.select();
    router.push({ pathname: "/bot/[id]", params: { id: current.id } });
  };
  const begin = () => {
    if (!latest.current.enabled) return;
    epoch.current++;
    setPhase("opening");
  };
  const pan = usePanGesture({
    enabled: enabled && !busy && phase !== "closing", maxPointers: 1,
    activeOffsetY: [-STRIP.slop, STRIP.slop], failOffsetX: [-STRIP.slop, STRIP.slop],
    onActivate: () => {
      "worklet";
      cancelAnimation(progress);
      start.value = progress.value;
      scheduleOnRN(begin);
    },
    onUpdate: e => {
      "worklet";
      if (motion) progress.value = Math.max(0, Math.min(1, start.value + e.translationY / STRIP.face));
    },
    onDeactivate: e => {
      "worklet";
      scheduleOnRN(settle, finishPull(start.value >= 0.5, e.translationY, e.canceled));
    },
  });
  const tap = useTapGesture({ enabled: visible, maxDistance: STRIP.slop, onActivate: () => { "worklet"; scheduleOnRN(profile); } });
  const gesture = useCompetingGestures(pan, tap);
  const moveBar = useAnimatedStyle(() => ({ transform: [{ translateY: progress.value * STRIP.face }] }));
  const reveal = useAnimatedStyle(() => ({ opacity: Math.max(0, (progress.value - 0.8) / 0.2) }));
  const rotate = useAnimatedStyle(() => ({ transform: [{ rotate: `${progress.value * 180}deg` }] }));
  const origin = space.xs + (left ? 44 : 0) + (extraLeading ? 44 : 0) + 21;
  const flight = useAnimatedStyle(() => {
    const p = progress.value;
    return { transform: [
      { translateX: (width / 2 - origin) * p * p * (3 - 2 * p) },
      { translateY: (STRIP.face - height) * p / 2 - 5 * Math.sin(Math.PI * p) },
      { scale: 1 + (STRIP.face / face - 1) * p },
    ] };
  });
  const pick = useCallback((id: string) => settle(false, id), [settle]);
  const rail = { bots, chosen, width, onMove, free, onPreview: setPreview, onBusy: setBusy, onPick: pick, hiddenId: open ? undefined : bot?.id };
  const subtitle = bot?.id === chosen ? status ?? "Main chat" : bot?.role;
  // A floating header leaves the portrait and name on the canvas. Only the
  // controls get glass. Keep the exact same gesture surface and flight origin.
  const Header = floating ? View : Glass;
  const Controls = floating ? Glass : View;
  return (
    <View pointerEvents="box-none" style={{ marginHorizontal: space.sm, height: height + (mounted ? STRIP.face : 0), zIndex: 2 }}
      onLayout={e => setWidth(Math.floor(e.nativeEvent.layout.width))}>
      {mounted && <Animated.View pointerEvents={open ? "auto" : "none"} accessibilityElementsHidden={!open} importantForAccessibility={open ? "auto" : "no-hide-descendants"}
        onTouchStart={() => setTouching(true)} onTouchCancel={() => setTouching(false)} onTouchEnd={() => setTouching(false)}
        style={[{ position: "absolute", left: 0, right: 0, top: 0, height: STRIP.face }, reveal]}>
        <VisibleRail {...rail} />
      </Animated.View>}
      <Animated.View style={moveBar} onLayout={event => {
        const next = Math.ceil(event.nativeEvent.layout.height);
        setHeight(next);
        onHeight?.(next);
      }}>
        <Header style={{ flexDirection: "row", alignItems: "center", minHeight: 50, borderRadius: radius.pill, paddingHorizontal: space.xs }}>
          {floating && left ? <Glass style={{ flexDirection: "row", borderRadius: radius.pill }}>{left}</Glass> : left}
          <GestureDetector gesture={gesture}>
            <View collapsable={false} accessible accessibilityRole="button" accessibilityLabel={`${bot?.name}, ${subtitle ?? ""}, bot page`}
              accessibilityActions={[{ name: "activate" }]} onAccessibilityAction={profile}
              style={{ flex: 1, minWidth: 0, minHeight: 44, justifyContent: "center", paddingLeft: open || !showFace ? 0 : 42, overflow: "hidden" }}>
              {(keepName || mounted || !home || !canSwitch) && <T variant="name" numberOfLines={1} center={open}>{bot?.name}</T>}
              {!!subtitle && <T variant="caption" color="muted" numberOfLines={1} center={open}>{subtitle}</T>}
            </View>
          </GestureDetector>
          {canSwitch && <Animated.View style={rotate}><IconButton icon={ChevronDown} size={44} label={open ? "Hide bots" : "Show bots"}
            accessibilityState={{ expanded: open }} onPress={() => settle(!open && phase !== "opening")} /></Animated.View>}
          <Controls style={{ flexDirection: "row", alignItems: "center", borderRadius: radius.pill }}>
            {slots.meter && meter}
            {slots.target && goal}
            {todos && work.todo && <TodoButton {...todos} size={work.todo} />}
            {agents && work.agents && <AgentsButton {...agents} />}
            {slots.views && views}
            {menu?.(!!meter && !slots.meter, !slots.views, work.overflow)}
            {expand}
          </Controls>
        </Header>
      </Animated.View>
      {!!bot && !open && showFace && <Animated.View pointerEvents="none" accessible={false} accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
        style={[{ position: "absolute", left: origin - face / 2, top: (height - face) / 2 }, flight]}>
        <VoiceAvatarAnchor place={home ? "home" : undefined} size={face}>
          <BotAvatar bot={bot} state={bot.id === chosen ? state : undefined} size={face} animated={visible && !mounted && !docked} still={!visible || mounted || docked} />
        </VoiceAvatarAnchor>
      </Animated.View>}
    </View>
  );
});
