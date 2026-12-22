// Phone shortcuts, the shared Inbox count, pinned and recent threads, and computer controls.
import { type Href, router, useLocalSearchParams, useRootNavigationState } from "expo-router";
import { ChevronDown, ChevronRight, ChevronUp, House, Inbox, MessageCircle, Monitor, Plus, Search as SearchIcon, Settings, X, type LucideIcon } from "lucide-react-native";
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
import { openNewPanel, useAppShortcuts, useSpaces } from "@/features/spaces/data";
import { spaceRoute } from "@/features/spaces/logic";
import { coverIcon, spaceIcon } from "@/features/spaces/icons";
import { isAppTab, visibleTabs } from "@/state/tabs";
import { openChat } from "@/features/chat/navigate";
import { ChannelIcon } from "@/features/chat/ChannelIcon";
import { CHANNEL_PREVIEW, channelInfo } from "@/features/chat/channelRows";
import { useCanCreateTopicChannel } from "@/features/chat/useTopicChannelAccess";
import { isChatsPageUnread } from "@/features/chat/unread";
import { computerActions } from "@/state/computers";
import { snapshotFromRootState } from "@/state/forwardHistoryLogic";
import { useBots, useCan, useChats, usePart } from "@/state/hooks";
import { ChannelKindTile, useIsChannelsOwner } from "@/features/settings/channels/ui";
import { CHANNEL_KIND_SPECS, channelStatusMeta } from "@/features/settings/channels/logic";
import { attempt, startBotThread } from "@/state/link";
import { usePrefs } from "@/state/prefs";
import { primaryMainChatId, startBotId } from "@/state/homeTarget";
import { useProfileHosts } from "@/state/profile";
import { useApp } from "@/state/store";
import {
  BotAvatar,
  Dot,
  EDGE_SWIPE,
  Glass,
  HoldMenu,
  IconButton,
  leadingDirection,
  radius,
  shouldCommitEdgeSwipe,
  space,
  T,
  Tap,
  tint,
  useBackLayer,
  useTheme,
} from "@/ui";
import { runComputerChoice } from "./computers";
import { computerLine, drawerSelection, drawerThreads } from "./drawerModel";
import { useWaitingCount, useWorkAccess } from "./useWorkAccess";
import { showsBotList } from "./homeBot";
import { useCarousel } from "./useCarousel";

/** The drawer's width: most of a phone, never so wide the chat behind can't be tapped to close it. */
const drawerWidth = (width: number) => Math.min(350, Math.round(width * (width >= 480 ? 0.62 : 0.84)));
const OPEN_MS = 220;
const CLOSE_MS = 180;

export default function Drawer() {
  const { colors, dark, control } = useTheme();
  const { app: current } = useLocalSearchParams<{ app?: string }>();
  const [editing, setEditing] = useState(false);
  const [showMore, setShowMore] = useState(true);
  const [allChannels, setAllChannels] = useState(false);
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
  const { viewport, marginBottom = 0 } = useContext(WindowRegion);
  const { width } = viewport ?? window;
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
  const active = drawerSelection(snapshotFromRootState(useRootNavigationState()), listHome);
  const canChat = unified ? bot && access(bot.id)?.live : canChatHere && canCreate;
  const waiting = useWaitingCount(usePrefs(state => state.inboxDismissed));
  const primaryMain = useApp(primaryMainChatId);
  const threads = useMemo(() => drawerThreads(chats, primaryMain), [chats, primaryMain]);
  const projects = usePart("projects");
  const canCreateChannel = useCanCreateTopicChannel();
  const unread = useMemo(() => new Set(chats.filter(isChatsPageUnread).map((chat) => chat.id)), [chats]);
  const hosts = useApp((state) => state.unifiedHosts);
  const name = useApp((state) => state.pairing?.name);
  const link = useApp((state) => state.link);
  const computers = useApp((state) => state.pairings);
  const inUse = useApp((state) => state.pairing?.serverId);
  const connections = usePart("channels");
  const owner = useIsChannelsOwner();
  const connectedApps = owner ? connections?.filter(c => !c.hostId || c.hostId === inUse) : undefined;
  const order = usePrefs((prefs) => prefs.computerOrder);
  const directory = useProfileHosts();
  const computer = computerLine({ unified, name, hosts, link });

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
  const rowStyle = {
    flexDirection: "row", alignItems: "center", gap: space.md, paddingHorizontal: space.md, paddingVertical: space.xs,
    minHeight: Math.max(44, control.button.md), borderRadius: radius.lg,
  } as const;
  const route = (key: string, title: string, Icon: LucideIcon, action: () => void, selected = active === key) => {
    const count = key === "chats" ? unread.size - Number(!!primaryMain && unread.has(primaryMain)) : key === "inbox" ? waiting : 0;
    const label = count ? `${title}, ${count} ${key === "chats" ? "unread" : "waiting"}` : title;
    return (
      <Tap key={key} accessibilityLabel={label} accessibilityState={{ selected }} onPress={go(action)}
        feel="select" sink={1} hitSlop={0} style={[rowStyle, selected && { backgroundColor: colors.accentSoft }]}>
        <Icon size={21} strokeWidth={1.9} color={selected ? colors.accentText : colors.ink2} />
        <T variant="callout" weight={selected ? "600" : "400"} style={{ flex: 1 }}>{title}</T>
        {count > 0 && <T variant="caption" color="onAccent" center style={{
          backgroundColor: colors.accent, borderRadius: radius.pill, minWidth: 24, paddingHorizontal: space.sm, paddingVertical: space.xs,
        }}>{count}</T>}
      </Tap>
    );
  };
  const shortcut = (id: `app:${string}`) => {
    const pin = pins.get(id);
    if (!pin) return null;
    const selected = current === pin.app.id;
    return route(id, pin.app.title, coverIcon(pin.app), () => {
      if (!selected) router.navigate(spaceRoute(pin.space.id, pin.app.id) as Href);
    }, selected);
  };

  const thread = (chat: (typeof threads.recent)[number]) => {
    const author = bots.find(b => b.id === chat.botId);
    const info = channelInfo(chat, chat.projectChat ? projects?.find(p => p.id === chat.projectId) : undefined);
    const title = info?.title ?? (chat.title || "New thread");
    const subtitle = info ? [unified && chat.hostName, info.purpose].filter(Boolean).join(" · ") : author?.name;
    const fresh = unread.has(chat.id);
    const selected = active === "thread:" + chat.id;
    return <Tap key={chat.id} accessibilityLabel={[title, subtitle, fresh && "Unread"].filter(Boolean).join(", ")}
      accessibilityState={{ selected }} onPress={go(() => openChat(chat.id))} feel="select" sink={1} hitSlop={0}
      style={[rowStyle, { minHeight: control.row }, selected && { backgroundColor: colors.accentSoft }]}>
      {info ? <ChannelIcon chat={chat} colors={colors} /> : author ? <BotAvatar bot={author} size={32} badge={false} still /> : <MessageCircle size={24} color={colors.muted} />}
      <View style={{ flex: 1 }}>
        <T variant="callout" weight={info || fresh || selected ? "600" : "400"} numberOfLines={1}>{title}</T>
        {!!subtitle && subtitle !== title && <T variant="footnote" color="muted" numberOfLines={1}>{subtitle}</T>}
      </View>
      {fresh && <Dot tone="accent" />}
    </Tap>;
  };
  const openMain = () => listHome ? openOtherMain("list") : router.navigate("/conversation" as Href);

  return (
    <View
      onAccessibilityEscape={() => {
        close();
        return true;
      }}
      style={{ flex: 1, flexDirection: "row", paddingLeft: insets.left, paddingRight: insets.right }}
    >
      <Tap onPress={close} accessibilityLabel="Close drawer" sink={1} feel="none" hitSlop={0} style={StyleSheet.absoluteFill}>
        <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, { backgroundColor: "#000000" }, scrimStyle]} />
      </Tap>
      <GestureDetector gesture={dismissPan}>
        <Animated.View style={[{ width: panelWidth, marginBottom }, drawerStyle]}>
          <Glass
            tintColor={tint(colors.canvas, dark ? 0.72 : 0.8)}
            style={{
              flex: 1,
              // The dock must stay covered even before the native glass effect is ready.
              backgroundColor: colors.canvas,
              paddingTop: insets.top + space.xs,
              paddingBottom: Math.max(0, insets.bottom - marginBottom),
              borderTopEndRadius: radius.xl,
              borderBottomEndRadius: radius.xl,
              overflow: "hidden",
            }}
          >
            {editing ? <>
              <View style={{ flexDirection: "row", alignItems: "center", gap: space.md, paddingHorizontal: space.lg, paddingBottom: space.sm }}>
                <T variant="title2" accessibilityRole="header" style={{ flex: 1 }}>Tabs</T>
                <Tap accessibilityLabel="Done" onPress={() => setEditing(false)} style={{ minHeight: 44, minWidth: 52, justifyContent: "center" }}>
                  <T variant="callout" weight="600" color="accentText">Done</T>
                </Tap>
                <IconButton icon={X} label="Close" variant="soft" size={44} onPress={close} />
              </View>
              <TabEditor inDrawer />
            </> : <>
              <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.md, paddingVertical: space.sm }}>
                <HoldMenu title="Computers" style={{ flex: 1 }} actions={computerActions(computers, inUse, directory, order, unified)}
                  onPressAction={({ nativeEvent }) => runComputerChoice(nativeEvent.event)}>
                  <Tap onPress={go(() => router.navigate(unified ? "/settings/computers" : "/settings/desktop"))}
                    feel="select" hitSlop={0} accessibilityLabel={[computer.label, computer.status].join(", ")}
                    accessibilityHint="Open computer settings. Hold to switch computers."
                    style={{ minHeight: control.row, flexDirection: "row", alignItems: "center", gap: space.sm, paddingStart: space.sm }}>
                    <View style={{ alignItems: "center", justifyContent: "center", width: 36, height: 36 }}>
                      <Monitor size={28} color={colors.ink} strokeWidth={1.9} />
                      <View style={{ position: "absolute", bottom: 0, end: 0, padding: 2, backgroundColor: colors.canvas, borderRadius: radius.pill }}>
                        <Dot tone={computer.online ? "success" : "warning"} size={10} />
                      </View>
                    </View>
                    <View style={{ flex: 1 }}>
                      <T variant="name" numberOfLines={1}>{computer.label}</T>
                      <T variant="footnote" color={computer.online ? "muted" : "warning"}>{computer.status}</T>
                    </View>
                  </Tap>
                </HoldMenu>
                <IconButton icon={Settings} label="Settings" variant="soft" size={44} onPress={go(() => router.navigate("/settings"))} />
                <IconButton icon={X} label="Close" size={44} onPress={close} />
              </View>

              <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingHorizontal: space.md, paddingBottom: space.xl, gap: space.md }}>
                <View>
                  {bot ? <Tap accessibilityLabel={bot.name + ", Main chat"} accessibilityState={{ selected: active === "index" }}
                    onPress={go(openMain)} feel="select" sink={1} hitSlop={0}
                    style={[rowStyle, { minHeight: control.row }, active === "index" && { backgroundColor: colors.sunken }]}>
                    <BotAvatar bot={bot} size={38} badge={false} still />
                    <View style={{ flex: 1 }}>
                      <T variant="headline" numberOfLines={1}>{bot.name}</T>
                      <T variant="footnote" color="muted">Main chat</T>
                    </View>
                    <ChevronRight size={16} color={colors.muted} style={{ transform: [{ scaleX: leadDir }] }} />
                  </Tap> : route("index", "Chat", MessageCircle, openMain)}
                  {tabs.map(id => {
                    if (isAppTab(id)) return shortcut(id);
                    if (id === "inbox") return [
                      route(id, "Inbox", Inbox, () => router.navigate("/brief")),
                      route("bots", "All bots", House, () => listHome ? router.navigate("/conversation" as Href) : openOtherMain("carousel")),
                    ];
                    if (id === "index" || id === "all") return null;
                    return route(id, placeTitle(id), PLACE_ICONS[id], () => openPlace(id));
                  })}
                </View>
                {(threads.channels.length > 0 || canCreateChannel) && <View>
                  <View style={{ flexDirection: "row", alignItems: "center" }}>
                    {threads.channels.length > 0 && <T variant="subhead" weight="600" color="muted" accessibilityRole="header"
                      style={{ flex: 1, marginStart: space.md }}>Channels</T>}
                    {threads.channels.length > CHANNEL_PREVIEW && <Tap
                      accessibilityLabel={allChannels ? "Show fewer channels" : "See all " + threads.channels.length + " channels"}
                      onPress={() => setAllChannels(!allChannels)} hitSlop={0}
                      style={{ minHeight: 44, justifyContent: "center", paddingHorizontal: space.sm }}>
                      <T variant="subhead" color="accentText" weight="600">{allChannels ? "Show less" : "See all"}</T>
                    </Tap>}
                    {canCreateChannel && <Tap onPress={go(() => router.push("/topic-channel" as Href))}
                      hitSlop={0} accessibilityLabel="New channel" style={[rowStyle, { minWidth: 44, justifyContent: "center" }]}>
                      <Plus size={20} color={colors.accentText} />
                      {threads.channels.length === 0 && <T variant="callout" color="accentText">New channel</T>}
                    </Tap>}
                  </View>
                  {(allChannels ? threads.channels : threads.channels.slice(0, CHANNEL_PREVIEW)).map(thread)}
                </View>}
                <View style={{ borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.line }}>
                  <View style={{ flexDirection: "row", alignItems: "center" }}>
                    <Tap accessibilityLabel="More destinations" accessibilityState={{ expanded: showMore }}
                      onPress={() => setShowMore(!showMore)} feel="select" hitSlop={0} sink={1}
                      style={[rowStyle, { flex: 1, gap: space.xs }]}>
                      <T variant="subhead" color="muted" weight="600">More</T>
                      {showMore ? <ChevronUp size={16} color={colors.muted} /> : <ChevronDown size={16} color={colors.muted} />}
                    </Tap>
                    <Tap accessibilityLabel="Edit menu and tabs" onPress={() => setEditing(true)}
                      style={{ minHeight: 44, justifyContent: "center", paddingHorizontal: space.md }}>
                      <T variant="subhead" weight="600" color="accentText">Edit tabs</T>
                    </Tap>
                  </View>
                  {showMore && <>
                    {places.includes("spaces") && [...pins.keys()].filter(id => !tabs.includes(id)).map(shortcut)}
                    {more.map(id => route(id, placeTitle(id), PLACE_ICONS[id], () => openPlace(id)))}
                    {today && canCreateSpace && canChatHere && route("new", "Create a space", Plus, () => openNewPanel(today.id, true))}
                    {places.includes("spaces") && spaces.filter(s => s.mine && s.builtin && s.builtin !== "today")
                      .map(s => route(s.id, s.name, spaceIcon(s), () => router.navigate(spaceRoute(s.id) as Href)))}
                  </>}
                </View>

                {!!connectedApps?.length && <View>
                  <DrawerLabel title="Connected apps" />
                  {connectedApps.map(channel => {
                    const status = channelStatusMeta(channel);
                    const kind = CHANNEL_KIND_SPECS[channel.kind]?.name;
                    const subtitle = [kind !== channel.label && kind, status.pillLabel].filter(Boolean).join(" · ");
                    return <Tap key={channel.id} feel="select" sink={1} hitSlop={0} accessibilityLabel={channel.label + ", " + subtitle}
                      onPress={go(() => router.navigate({ pathname: "/settings/channels/[id]", params: { id: channel.id } } as Href))}
                      style={[rowStyle, { minHeight: control.row }]}>
                      <ChannelKindTile kind={channel.kind} size={28} />
                      <View style={{ flex: 1 }}>
                        <T variant="callout" numberOfLines={1}>{channel.label}</T>
                        <T variant="footnote" color={status.broken ? "warning" : "muted"}>{subtitle}</T>
                      </View>
                    </Tap>;
                  })}
                </View>}
                {threads.pinned.length > 0 && <View>
                  <DrawerLabel title="Pinned threads" />
                  {threads.pinned.map(thread)}
                </View>}
                {threads.recent.length > 0 && <View>
                  <DrawerLabel title="Recent threads" />
                  {threads.recent.map(thread)}
                </View>}
              </ScrollView>

              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "flex-end", gap: space.md,
                paddingHorizontal: space.lg, paddingVertical: space.sm, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.line }}>
                {canChat && bot && (
                  <Tap onPress={go(() => void attempt(startBotThread(bot.id)).then(id => id && openChat(id)))}
                    feel="select" accessibilityLabel={"New thread with " + bot.name}
                    style={{ flex: 1, minHeight: control.row, paddingHorizontal: space.md, paddingVertical: space.xs, borderRadius: radius.xl,
                      flexDirection: "row", alignItems: "center", gap: space.sm, backgroundColor: colors.accent }}>
                    <BotAvatar bot={bot} size={32} badge={false} still />
                    <View style={{ flex: 1 }}>
                      <T variant="subhead" weight="600" color="onAccent">New thread</T>
                      <T variant="footnote" color="onAccent" numberOfLines={1}>{bot.name}</T>
                    </View>
                  </Tap>
                )}
                <IconButton icon={SearchIcon} label="Search" variant="soft" size={44} onPress={go(() => router.push("/search" as Href))} />
              </View>
            </>}
          </Glass>
        </Animated.View>
      </GestureDetector>
    </View>
  );
}

function DrawerLabel({ title }: { title: string }) {
  return <T variant="subhead" weight="600" color="muted" accessibilityRole="header"
    style={{ marginHorizontal: space.md, marginTop: space.sm, marginBottom: space.xs }}>{title}</T>;
}
