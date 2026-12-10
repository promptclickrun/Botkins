// The drawer from the first tab's top-left button (route /drawer, over the tab, see-through): Home,
// the bot on show and All; what waits on the person (Allow and Deny right there for an ordinary
// approval); pinned threads and the latest ones in one flat list; and at its foot New, Search,
// Settings and the computer in use (a tap opens it, a hold switches). Settings and the computer stay
// one tap away while the first tab shows its row of bots. The lists are drawerModel.ts and needsYou.ts.
import { type Href, router } from "expo-router";
import { House, LayoutGrid, Search as SearchIcon, Settings, SquarePen, X } from "lucide-react-native";
import { useCallback, useEffect, useMemo, useRef } from "react";
import { I18nManager, ScrollView, StyleSheet, useWindowDimensions, View } from "react-native";
import { GestureDetector, usePanGesture } from "react-native-gesture-handler";
import Animated, { Easing, useAnimatedStyle, useReducedMotion, useSharedValue, withSpring, withTiming } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { scheduleOnRN } from "react-native-worklets";
import { openOtherMain } from "@/features/all/open";
import { openChat } from "@/features/chat/navigate";
import { isUnreadChat } from "@/features/chat/unread";
import { computerActions } from "@/state/computers";
import { useBots, useCan, useChats } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { usePrefs } from "@/state/prefs";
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
import { NeedsYou } from "./Home";
import { homeBots, pickHomeBot } from "./homeBot";
import { needsYouList, needsYouTitle } from "./needsYou";

/** The drawer's width: most of a phone, never so wide the chat behind can't be tapped to close it. */
const drawerWidth = (width: number) => Math.min(360, Math.round(width * 0.86));
const OPEN_MS = 220;
const CLOSE_MS = 180;

export default function Drawer() {
  const { colors, dark } = useTheme();
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const reduceMotion = !!useReducedMotion();
  const rtl = I18nManager.isRTL;
  const panelWidth = drawerWidth(width);
  const bots = useBots();
  const chats = useChats();
  const canChat = useCan("agents", "chat");
  const saved = usePrefs((prefs) => prefs.homeBot);
  const bot = pickHomeBot(homeBots(bots), saved);
  const requests = useApp((state) => state.parts.live?.requests);
  const waiting = useMemo(() => needsYouList(requests, 3), [requests]);
  const threads = useMemo(() => drawerThreads(chats.map((chat) => ({ id: chat.id, title: chat.title, botId: chat.botId, time: chat.time, pinned: chat.pinned, archived: chat.archived, routine: isRoutineChat(chat) }))), [chats]);
  const unread = useMemo(() => new Set(chats.filter(isUnreadChat).map((chat) => chat.id)), [chats]);
  const unified = useApp((state) => state.unified);
  const hosts = useApp((state) => state.unifiedHosts);
  const name = useApp((state) => state.pairing?.name);
  const link = useApp((state) => state.link);
  const computers = useApp((state) => state.pairings);
  const inUse = useApp((state) => state.pairing?.serverId);
  const order = usePrefs((prefs) => prefs.computerOrder);
  const directory = useProfileHosts();
  const computer = computerLine({ unified, name, hosts: hosts.filter((h) => h.included).map((h) => ({ online: h.state === "online" })) });
  const online = unified ? computer.online : link === "online";

  const progress = useSharedValue(0);
  const dragOffset = useSharedValue(0);
  const closingRef = useRef(false);
  const leadDir = leadingDirection(rtl);
  const closeDir: 1 | -1 = leadDir > 0 ? -1 : 1;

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
      opacity: Math.min(1, progress.value * 4),
      transform: [{ translateX: baseSlide + dragSlide }],
    };
  }, [panelWidth, leadDir, closeDir, reduceMotion]);

  // Each choice closes the drawer first, then goes, so the next screen isn't drawn under it.
  const go = (then: () => void) => () => {
    finishClose();
    setTimeout(then, 0);
  };
  const botName = (id: string) => bots.find((b) => b.id === id);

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
      style={{ flex: 1, flexDirection: "row" }}
    >
      <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, { backgroundColor: "#000000" }, scrimStyle]} />
      <GestureDetector gesture={dismissPan}>
        <Animated.View style={[{ width: panelWidth }, drawerStyle]}>
          <Glass
            tintColor={tint(colors.canvas, dark ? 0.72 : 0.8)}
            style={{
              flex: 1,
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
          <IconButton icon={X} label="Close" variant="soft" size={36} onPress={close} />
        </View>
        <ScrollView contentContainerStyle={{ paddingHorizontal: space.md, paddingBottom: space.xl, gap: space.lg }} showsVerticalScrollIndicator={false}>
          <Group>
            <Row leading={<House size={20} color={colors.ink} />} title="Home" subtitle="All your bots" onPress={go(() => openOtherMain("carousel"))} />
            {bot && <Row leading={<BotAvatar bot={bot} size={28} badge={false} />} title={bot.name} subtitle="On show" onPress={close} />}
            <Row leading={<LayoutGrid size={20} color={colors.ink} />} title="More" subtitle="Spaces, projects, work and files" onPress={go(() => router.navigate("/all" as Href))} />
          </Group>

          {waiting.total > 0 && (
            <View>
              <Label>{needsYouTitle(waiting.total)}</Label>
              <Group inset={space.lg + 40 + space.md}>
                {waiting.rows.map(({ request }) => (
                  <NeedsYou key={request.id} request={request} bot={botName(request.botId)} />
                ))}
              </Group>
              {waiting.more > 0 && (
                <T variant="footnote" color="muted" style={{ marginTop: space.xs, marginLeft: space.lg }}>
                  {waiting.more + " more in Work"}
                </T>
              )}
            </View>
          )}

          {threads.pinned.length > 0 && (
            <View>
              <Label>Pinned</Label>
              <Group>{threads.pinned.map(thread)}</Group>
            </View>
          )}
          {threads.recent.length > 0 && (
            <View>
              <Label>Recent</Label>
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
                onPress={go(() => void attempt(api.createChat(bot.id)).then((id) => id && openChat(id)))}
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
          </Glass>
        </Animated.View>
      </GestureDetector>
      {/* The chat behind: a tap here closes the drawer. */}
      <Tap onPress={close} accessibilityLabel="Close drawer" style={{ flex: 1 }} feel="none">
        <View style={{ flex: 1 }} />
      </Tap>
    </View>
  );
}

/** Opens the drawer, from the first tab's top-left button. */
export const openDrawer = () => router.push("/drawer" as Href);

