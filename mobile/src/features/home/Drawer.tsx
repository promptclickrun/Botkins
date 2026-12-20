// Phone shortcuts, the shared Inbox count, pinned and recent threads, and computer controls.
import { type Href, router, useLocalSearchParams } from "expo-router";
import { Ellipsis, House, Inbox, MessageCircle, Plus, Search as SearchIcon, Settings, SquarePen, X, type LucideIcon } from "lucide-react-native";
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { I18nManager, ScrollView, StyleSheet, useWindowDimensions, View } from "react-native";
import { GestureDetector, usePanGesture } from "react-native-gesture-handler";
import Animated, { Easing, useAnimatedReaction, useAnimatedStyle, useReducedMotion, useSharedValue, withSpring, withTiming } from "react-native-reanimated";
import { useDrawerOffset } from "@/ui/drawerOffset";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { usePageInsets, WindowRegion } from "@/ui/windowRegion";
import { scheduleOnRN } from "react-native-worklets";
import { openOtherMain, openPlace } from "@/features/all/open";
import { PLACE_ICONS } from "@/features/all/placeIcons";
import { placeGroups, placeTitle } from "@/features/all/places";
import { usePlaces } from "@/features/all/usePlaces";
import { TabEditor } from "@/features/settings/Tabs";
import { openNewPanel, openPanel, openSpace, useAppShortcuts, useSpaces } from "@/features/spaces/data";
import { coverIcon, spaceIcon } from "@/features/spaces/icons";
import { isAppTab, visibleTabs } from "@/state/tabs";
import { openChat } from "@/features/chat/navigate";
import { isUnreadChat } from "@/features/chat/unread";
import { computerActions } from "@/state/computers";
import { useBots, useCan, useChats, usePart } from "@/state/hooks";
import { ChannelKindTile, useIsChannelsOwner } from "@/features/settings/channels/ui";
import { attempt, startBotThread } from "@/state/link";
import { usePrefs } from "@/state/prefs";
import { startBotId } from "@/state/homeTarget";
import { useProfileHosts } from "@/state/profile";
import { useApp } from "@/state/store";
import {
  BotAvatar,
  Dot,
  EDGE_SWIPE,
  Glass,
  Group,
  HoldMenu,
  IconButton,
  Label,
  leadingDirection,
  radius,
  Row,
  shouldCommitEdgeSwipe,
  space,
  T,
  Tap,
  tint,
  useBackLayer,
  useTheme,
} from "@/ui";
import { isRoutineChat } from "../../../link-host/routine-chat.mjs";
import { runComputerChoice } from "./computers";
import { computerLine, drawerThreads } from "./drawerModel";
import { useWaitingCount, useWorkAccess } from "./useWorkAccess";
import { showsBotList } from "./homeBot";
import { useCarousel } from "./useCarousel";

/** The drawer's width: most of a phone, never so wide the chat behind can't be tapped to close it. */
const drawerWidth = (width: number) => Math.min(350, Math.round(width * (width >= 480 ? 0.62 : 0.84)));
const OPEN_MS = 220;
const CLOSE_MS = 180;

export default function Drawer() {
  const { colors, dark } = useTheme();
  const { app: current } = useLocalSearchParams<{ app?: string }>();
  const [editing, setEditing] = useState(false);
  const places = usePlaces();
  const spaces = useSpaces();
  const canCreateSpace = useCan("today", "create");
  const pins = useAppShortcuts();
  const bar = usePrefs(p => p.bar);
  const layout = usePrefs(p => p.barLayout);
  const moreOrder = usePrefs(p => p.allOrder);
  const hidden = usePrefs(p => p.allHidden);
  const tabs = visibleTabs(bar, layout, places, [...pins.keys()]);
  const more = placeGroups({ bar, order: moreOrder, hidden }, places).more;
  const today = spaces.find(s => s.builtin === "today" && s.mine && s.apps);
  const insets = usePageInsets(useSafeAreaInsets());
  const window = useWindowDimensions();
  const { width } = useContext(WindowRegion).viewport ?? window;
  const reduceMotion = !!useReducedMotion();
  const rtl = I18nManager.isRTL;
  const panelWidth = drawerWidth(Math.max(0, width - (insets.left || 0) - insets.right));
  const bots = useBots();
  const chats = useChats();
  const canChatHere = useCan("agents", "chat");
  const canCreate = useCan("chats", "create");
  const access = useWorkAccess();
  const { bot, fixed, unified } = useCarousel(bots, access);
  const targetId = useApp(state => startBotId(state, fixed));
  const listHome = showsBotList(usePrefs(prefs => prefs.mainChat), !!fixed, targetId, bots, access);
  const canChat = unified ? bot && access(bot.id)?.live : canChatHere && canCreate;
  const waiting = useWaitingCount(usePrefs(state => state.inboxDismissed));
  const threads = useMemo(() => drawerThreads(chats.map((chat) => ({ id: chat.id, title: chat.title, botId: chat.botId, time: chat.time, pinned: chat.pinned, archived: chat.archived, routine: isRoutineChat(chat) }))), [chats]);
  const unread = useMemo(() => new Set(chats.filter(isUnreadChat).map((chat) => chat.id)), [chats]);
  const hosts = useApp((state) => state.unifiedHosts);
  const name = useApp((state) => state.pairing?.name);
  const link = useApp((state) => state.link);
  const computers = useApp((state) => state.pairings);
  const inUse = useApp((state) => state.pairing?.serverId);
  const connections = usePart("channels");
  const owner = useIsChannelsOwner();
  const channels = owner ? connections?.filter(c => !c.hostId || c.hostId === inUse) : undefined;
  const order = usePrefs((prefs) => prefs.computerOrder);
  const directory = useProfileHosts();
  const computer = computerLine({ unified, name, hosts: hosts.filter((h) => h.included).map((h) => ({ online: h.state === "online" })) });
  const online = unified ? computer.online : link === "online";

  const progress = useSharedValue(0);
  const dragOffset = useSharedValue(0);
  const closingRef = useRef(false);
  const leadDir = leadingDirection(rtl);
  const closeDir: 1 | -1 = leadDir > 0 ? -1 : 1;
  const offset = useDrawerOffset();
  useAnimatedReaction(
    () => reduceMotion ? 0 : -closeDir * progress.value * Math.max(0, panelWidth - dragOffset.value),
    x => { if (offset) offset.value = x; },
  );
  useEffect(() => () => { if (offset) offset.value = 0; }, [offset]);

  useEffect(() => {
    progress.value = withTiming(1, { duration: reduceMotion ? 140 : OPEN_MS, easing: Easing.out(Easing.cubic) });
  }, [progress, reduceMotion]);

  const finishClose = useCallback(() => {
    if (closingRef.current) return;
    closingRef.current = true;
    if (router.canGoBack()) router.back();
  }, []);

  const close = useCallback(() => {
    if (closingRef.current) return;
    progress.value = withTiming(0, { duration: reduceMotion ? 110 : CLOSE_MS, easing: Easing.out(Easing.cubic) }, (finished) => {
      if (finished) scheduleOnRN(finishClose);
    });
  }, [progress, reduceMotion, finishClose]);

  useBackLayer("pane", close, true);

  const dismissPan = usePanGesture({
    enabled: !editing,
    activeOffsetX: closeDir > 0 ? 14 : -14,
    failOffsetX: closeDir > 0 ? -EDGE_SWIPE.FAIL_OPPOSITE_X : EDGE_SWIPE.FAIL_OPPOSITE_X,
    failOffsetY: [-EDGE_SWIPE.FAIL_Y, EDGE_SWIPE.FAIL_Y],
    onUpdate: (event) => {
      "worklet";
      const towardClose = Math.max(0, event.translationX * closeDir);
      dragOffset.value = Math.min(panelWidth, towardClose);
    },
    onDeactivate: (event) => {
      "worklet";
      if (!event.canceled && shouldCommitEdgeSwipe(event.translationX, event.velocityX, closeDir, panelWidth)) {
        progress.value = withTiming(0, { duration: reduceMotion ? 100 : 150, easing: Easing.out(Easing.cubic) }, (done) => {
          if (done) scheduleOnRN(finishClose);
        });
      } else {
        dragOffset.value = reduceMotion
          ? withTiming(0, { duration: 120 })
          : withSpring(0, { damping: 24, stiffness: 320, mass: 0.7 });
      }
    },
    onFinalize: (event) => {
      "worklet";
      if (event.canceled) {
        dragOffset.value = withTiming(0, { duration: 120 });
      }
    },
  });

  const scrimStyle = useAnimatedStyle(() => {
    const dragFraction = panelWidth > 0 ? Math.max(0, 1 - dragOffset.value / panelWidth) : 1;
    return {
      opacity: progress.value * dragFraction * (dark ? 0.36 : 0.2),
    };
  }, [dark, panelWidth]);

  const drawerStyle = useAnimatedStyle(() => {
    const dragFraction = panelWidth > 0 ? Math.max(0, 1 - dragOffset.value / panelWidth) : 1;
    if (reduceMotion) {
      return {
        opacity: progress.value * dragFraction,
        transform: [{ translateX: 0 }],
      };
    }
    const baseSlide = (1 - progress.value) * -(panelWidth + 16) * leadDir;
    const dragSlide = dragOffset.value * closeDir;
    return {
      opacity: 1,
      transform: [{ translateX: baseSlide + dragSlide }],
    };
  }, [panelWidth, leadDir, closeDir, reduceMotion]);

  // Each choice closes the drawer first, then goes, so the next screen isn't drawn under it.
  const go = (then: () => void) => () => {
    if (closingRef.current) return;
    finishClose();
    setTimeout(then, 0);
  };
  const botName = (id: string) => bots.find((b) => b.id === id);
  const route = (key: string, title: string, Icon: LucideIcon, action: () => void, selected = false) => (
    <Tap key={key} accessibilityLabel={title} accessibilityRole="button" accessibilityState={{ selected }} onPress={go(action)} feel="select" hitSlop={0} style={{ flexDirection: "row", gap: space.md, alignItems: "center", minHeight: 44, paddingHorizontal: space.md, borderRadius: 22, backgroundColor: selected ? tint(colors.ink, 0.12) : undefined }}>
      <Icon size={21} strokeWidth={1.8} color={colors.ink} /><T variant="callout" style={{ flex: 1 }}>{title}</T>
    </Tap>
  );
  const shortcut = (id: `app:${string}`) => {
    const pin = pins.get(id);
    if (!pin) return null;
    const selected = current === pin.app.id;
    return route(id, pin.app.title, coverIcon(pin.app), () => {
      if (selected) return;
      if (current) router.replace({ pathname: "/space/panel", params: { id: pin.app.id, spaceId: pin.space.id } } as Href);
      else openPanel(pin.space.id, pin.app.id);
    }, selected);
  };

  const thread = (chat: (typeof threads.recent)[number]) => {
    const owner = botName(chat.botId);
    return (
      <Row
        key={chat.id}
        leading={owner ? <BotAvatar bot={owner} size={28} badge={false} /> : undefined}
        title={chat.title || "New chat"}
        trailing={unread.has(chat.id) ? <Dot tone="accent" size={8} /> : undefined}
        onPress={go(() => openChat(chat.id))}
      />
    );
  };

  return (
    <View
      onAccessibilityEscape={() => {
        close();
        return true;
      }}
      style={{ flex: 1, flexDirection: "row", paddingLeft: insets.left, paddingRight: insets.right }}
    >
      <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, { backgroundColor: "#000000" }, scrimStyle]} />
      <GestureDetector gesture={dismissPan}>
        <Animated.View style={[{ width: panelWidth }, drawerStyle]}>
          <Glass
            tintColor={tint(colors.canvas, dark ? 0.72 : 0.8)}
            style={{
              flex: 1,
              // The dock must stay covered even before the native glass effect is ready.
              backgroundColor: colors.canvas,
              paddingTop: insets.top + space.xs,
              paddingBottom: insets.bottom,
              borderTopEndRadius: radius.xl,
              borderBottomEndRadius: radius.xl,
              overflow: "hidden",
            }}
          >
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: space.lg, paddingBottom: space.sm }}>
          <T variant="title2" accessibilityRole="header">
            Botkins
          </T>
          <Tap accessibilityLabel={editing ? "Done" : "Edit menu and tabs"} onPress={() => setEditing(!editing)} style={{ minHeight: 44, minWidth: 52, justifyContent: "center" }}><T variant="callout" weight="600">{editing ? "Done" : "Edit"}</T></Tap>
          <IconButton icon={X} label="Close" variant="soft" size={44} onPress={close} />
        </View>
        {editing ? <TabEditor inDrawer /> : <>
        <ScrollView contentContainerStyle={{ paddingHorizontal: space.md, paddingBottom: space.xl, gap: space.lg }} showsVerticalScrollIndicator={false}>
          <View><Label>Tabs</Label>
            {tabs.map(id => {
              if (isAppTab(id)) return shortcut(id);
              if (id === "index") return route(id, "Chat", MessageCircle, () => listHome ? openOtherMain("list") : router.navigate("/conversation" as Href));
              if (id === "inbox") return route(id, waiting ? `Inbox · ${waiting}` : "Inbox", Inbox, () => router.navigate("/brief"));
              if (id === "all") return route(id, "More", Ellipsis, () => router.navigate("/all" as Href));
              return route(id, placeTitle(id), PLACE_ICONS[id], () => openPlace(id));
            })}
          </View>
          <View style={{ borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.line, paddingTop: space.md }}>
            <Label>More</Label>
            {places.includes("spaces") && [...pins.keys()].filter(id => !tabs.includes(id)).map(shortcut)}
            {/* The drawer is a stack route. Open the selected page directly after dismissing it. */}
            {more.map(id => route(id, placeTitle(id), PLACE_ICONS[id], () => openPlace(id)))}
            {today && canCreateSpace && canChatHere && route("new", "Create a space", Plus, () => openNewPanel(today.id, true))}
            {route("bots", "All bots", House, () => listHome ? router.navigate("/conversation" as Href) : openOtherMain("carousel"))}
            {places.includes("spaces") && spaces.filter(s => s.mine && s.builtin && s.builtin !== "today").map(s => route(s.id, s.name, spaceIcon(s), () => openSpace(s.id)))}
          </View>

          {channels && channels.length > 0 && <View style={{ borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.line, paddingTop: space.md }}>
            <Label>Channels</Label>
            {channels.map(c => <Tap key={c.id} onPress={go(() => router.push({ pathname: "/settings/channels/[id]", params: { id: c.id } } as Href))} accessibilityLabel={c.label} style={{ minHeight: 44, flexDirection: "row", gap: space.md, alignItems: "center", paddingHorizontal: space.md }}>
              <ChannelKindTile kind={c.kind} size={21} /><T variant="callout" style={{ flex: 1 }}>{c.label}</T>
            </Tap>)}
          </View>}
          {threads.pinned.length > 0 && (
            <View>
              <Label>Pinned</Label>
              <Group>{threads.pinned.map(thread)}</Group>
            </View>
          )}
          {threads.recent.length > 0 && (
            <View>
              <Label>Recent threads</Label>
              <Group>{threads.recent.map(thread)}</Group>
            </View>
          )}
        </ScrollView>

        {/* The foot: the computer in use, then New, Search and Settings, all one tap away. */}
        <View style={{ paddingHorizontal: space.md, paddingTop: space.sm, gap: space.sm, borderTopWidth: 0.5, borderTopColor: colors.line }}>
          <HoldMenu title="Computers" actions={computerActions(computers, inUse, directory, order, unified)} onPressAction={({ nativeEvent }) => runComputerChoice(nativeEvent.event)}>
            <Tap
              onPress={go(() => router.push((unified ? "/settings/computers" : "/settings/desktop") as Href))}
              feel="select"
              accessibilityLabel={computer.label + (online ? ", connected" : ", not connected")}
              accessibilityHint="Hold to switch computers"
              style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 44, paddingHorizontal: space.sm }}
            >
              <Dot tone={online ? "success" : "warning"} size={8} />
              <T variant="subhead" weight="600" numberOfLines={1} style={{ flex: 1 }}>
                {computer.label}
              </T>
              <T variant="footnote" color="muted">
                Switch
              </T>
            </Tap>
          </HoldMenu>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingBottom: space.sm }}>
            {canChat && bot && (
              <Tap
                onPress={go(() => void attempt(startBotThread(bot.id)).then((id) => id && openChat(id)))}
                feel="select"
                accessibilityRole="button"
                accessibilityLabel={"New thread with " + bot.name}
                style={{ flexDirection: "row", alignItems: "center", gap: space.xs, height: 44, paddingHorizontal: space.lg, borderRadius: 22, backgroundColor: colors.accent }}
              >
                <SquarePen size={16} color={colors.onAccent} strokeWidth={2.4} />
                <T variant="subhead" weight="600" color={colors.onAccent}>
                  New
                </T>
              </Tap>
            )}
            <View style={{ flex: 1 }} />
            <IconButton icon={SearchIcon} label="Search" variant="soft" size={44} onPress={go(() => router.push("/search" as Href))} />
            <IconButton icon={Settings} label="Settings" variant="soft" size={44} onPress={go(() => router.push("/settings" as Href))} />
          </View>
        </View>
        </>}
           </Glass>
        </Animated.View>
      </GestureDetector>
      {/* Tapping the screen behind the drawer leaves that screen in place. */}
      <Tap onPress={close} accessibilityLabel="Close drawer" style={{ flex: 1 }} feel="none">
        <View style={{ flex: 1 }} />
      </Tap>
    </View>
  );
}
