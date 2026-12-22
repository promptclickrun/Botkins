import { useWaitingCount } from "@/features/home/useWorkAccess";
import { ThreadsTabPress } from "@/features/chat/threadsTab";
import { InboxTabPress } from "@/features/home/inboxTab";
import { type Href, Tabs, router, useSegments } from "expo-router";
import { NativeTabs } from "expo-router/native-tabs";
import { SymbolView } from "expo-symbols";
import { useEffect, useMemo, useState } from "react";
import { Platform, StyleSheet, useWindowDimensions } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { isChatsPageUnread } from "@/features/chat/unread";
import { usePlaces } from "@/features/all/usePlaces";
import { PhoneDock } from "@/features/all/PhoneDock";
import { homeSelection, primaryMainChatId } from "@/state/homeTarget";
import { startPath, usePrefs } from "@/state/prefs";
import { useApp } from "@/state/store";
import { isAppTab, isPin, isRouteTab, PINNABLE, type TabId, visibleTabs } from "@/state/tabs";
import { useAppShortcuts } from "@/features/spaces/data";
import { badgeColors, Glass, tint, useBackLayer, useShape, useTheme } from "@/ui";
import { CustomDock, NativeTabCount } from "@/ui/windowRegion";
import { IPAD_TAB_HEIGHT, iPadTabBottom, isTablet } from "@/ui/shape";

const icons = {
  index: { sf: { default: "bubble.left", selected: "bubble.left.fill" }, md: "chat" },
  inbox: { sf: { default: "tray", selected: "tray.fill" }, md: "inbox" },
  projects: { sf: { default: "folder", selected: "folder.fill" }, md: "folder" },
  chats: { sf: { default: "bubble.left.and.bubble.right", selected: "bubble.left.and.bubble.right.fill" }, md: "forum" },
  spaces: { sf: { default: "square.stack.3d.up", selected: "square.stack.3d.up.fill" }, md: "layers" },
  work: { sf: { default: "bolt", selected: "bolt.fill" }, md: "bolt" },
  market: { sf: { default: "bag", selected: "bag.fill" }, md: "storefront" },
  all: { sf: { default: "ellipsis", selected: "ellipsis" }, md: "more_horiz" },
} as const;

type BarTab = { id: TabId; title: string; hidden: boolean; count: number; icon: (typeof icons)[keyof typeof icons]; listeners?: { tabPress: (event?: { type: string; preventDefault?: () => void }) => void } };
const routeName = (id: TabId) => id === "projects" ? "studio" : id === "index" ? "conversation" : id === "inbox" ? "brief" : id;

/** The phone dock and the floating tablet bar share the same tab actions. */
function BottomTabs({ tabs, tablet }: { tabs: BarTab[]; tablet: boolean }) {
  const theme = useTheme();
  const { colors } = theme;
  const badge = badgeColors(theme);
  const { width } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const available = width - 2 * Math.max(insets.left, insets.right);
  const barWidth = Math.min(available - 16, tabs.filter(tab => !tab.hidden).length * 82);
  return (
    <Tabs backBehavior="none" tabBar={tablet ? undefined : props => <PhoneDock {...props} />} screenOptions={{
      headerShown: false,
      tabBarPosition: "bottom",
      tabBarLabelPosition: "below-icon",
      tabBarHideOnKeyboard: true,
      tabBarActiveTintColor: colors.accent,
      tabBarInactiveTintColor: colors.ink,
      tabBarActiveBackgroundColor: tint(colors.ink, 0.09),
      tabBarBadgeStyle: { backgroundColor: badge.background, color: badge.text },
      tabBarItemStyle: { borderRadius: IPAD_TAB_HEIGHT / 2, overflow: "hidden" },
      tabBarBackground: () => <Glass style={[StyleSheet.absoluteFill, { borderRadius: IPAD_TAB_HEIGHT / 2 }]} />,
      tabBarStyle: {
        position: "absolute", marginHorizontal: (width - barWidth) / 2, bottom: iPadTabBottom(insets.bottom),
        height: IPAD_TAB_HEIGHT, paddingTop: 3, paddingBottom: 3, paddingHorizontal: 3,
        borderTopWidth: 0, backgroundColor: "transparent",
      },
    }}>
      {tabs.map(({ id, title, hidden, count, icon, listeners }) => (
        <Tabs.Screen key={id} name={routeName(id)} listeners={listeners} options={{
          title, hidden, tabBarBadge: count || undefined,
          tabBarIcon: ({ focused, color }) => (
            <SymbolView name={{ ios: icon.sf[focused ? "selected" : "default"], android: icon.md }} size={20} tintColor={color} />
          ),
        }} />
      ))}
    </Tabs>
  );
}

export default function TabsLayout() {
  const theme = useTheme();
  // The floating bottom bar for every tablet-sized window: iPad, Android tablets and opened foldables.
  const { width, height } = useWindowDimensions();
  const tablet = isTablet({ width, height, ios: Platform.OS === "ios", pad: Platform.OS === "ios" && Platform.isPad });
  const { phoneDock: phone } = useShape();
  const { colors } = theme;
  const badge = badgeColors(theme);
  // Compute badge counts via memoized Zustand selectors (cached by reference) so unrelated store
  // updates like streaming texts never rescan chats/tasks, and TabsLayout only re-renders when a
  // badge count actually changes.
  // The primary bot's Main chat counts on Chat; every other unread chat counts on Threads.
  const selectUnread = useMemo(() => {
    let lastChats: ReturnType<typeof useApp.getState>["parts"]["chats"];
    let lastMain: string | undefined;
    let last = { chat: 0, threads: 0 };
    return (state: ReturnType<typeof useApp.getState>) => {
      const list = state.parts.chats;
      const main = primaryMainChatId(state);
      if (list !== lastChats || main !== lastMain) {
        lastChats = list;
        lastMain = main;
        let chat = 0, threads = 0;
        if (list) for (let i = 0; i < list.length; i++) if (isChatsPageUnread(list[i]!)) list[i]!.id === main ? chat++ : threads++;
        if (chat !== last.chat || threads !== last.threads) last = { chat, threads };
      }
      return last;
    };
  }, []);
  const unread = useApp(selectUnread);
  const waiting = useWaitingCount(usePrefs(state => state.inboxDismissed));
  const available = usePlaces();
  const savedBar = usePrefs((prefs) => prefs.bar);
  const bar = savedBar.filter((id) => !isAppTab(id) && available.includes(id));
  const pins = useAppShortcuts();
  const layout = usePrefs((prefs) => prefs.barLayout);
  const [inboxPress, pressInbox] = useState(0);
  const hasBackdrop = usePrefs((prefs) => prefs.backdrop !== "clean");
  const fixed = usePrefs(homeSelection);
  const on = (id: TabId) => !isPin(id) || bar.includes(id);
  // A tab taken off the bar while it was the one on show (in Settings › Tabs, over it) can't stay
  // the tab on show: the bar no longer has it. The person lands on their bot.
  const segments: string[] = useSegments();
  const shown = segments[0] === "(tabs)" ? segments[1] : undefined;
  // A reordered bar can start with More. Back at a tab root goes directly to
  // the person's chosen start screen after any overlays and page guards.
  const home = usePrefs(startPath);
  useBackLayer("tab", () => router.navigate(home), !!shown && shown !== home.slice(1));
  const [threadPress, revealThreads] = useState(0);
  const activePin = PINNABLE.find((id) => routeName(id) === shown);
  const gone = !!activePin && !on(activePin);
  useEffect(() => {
    if (gone) router.navigate("/conversation" as Href);
  }, [gone]);
  // Unpinned Threads still contributes its unread count to More.
  const elsewhere = on("chats") ? 0 : unread.threads;
  const titles: Record<TabId, string> = { index: "Chat", inbox: "Inbox", chats: "Threads", projects: "Channels", spaces: "Spaces", work: "Work", market: "Market", all: "More" };
  const counts: Partial<Record<TabId, number>> = { index: unread.chat, chats: unread.threads, inbox: waiting, all: elsewhere };
  const visible = visibleTabs(savedBar, layout, available, [...pins.keys()]);
  const arranged = visible.filter(isRouteTab);
  const hasApps = visible.some(isAppTab);
  const order: TabId[] = [...arranged, ...PINNABLE.filter((id) => !bar.includes(id))];
  const tabs: BarTab[] = order.map(id => ({
    id, title: titles[id], count: counts[id] ?? 0,
    icon: icons[id],
    listeners: { tabPress(event) {
      // Native tabs report a disabled trigger without selecting it. JS tabs can prevent navigation.
      if (id === "all") {
        event?.preventDefault?.();
        router.push("/drawer" as Href);
        return;
      }
      // The Threads tab always shows the list, from another tab too. A chat opened by a link or a row still shows itself.
      if (id === "chats") revealThreads(n => n + 1);
      if (id === "inbox") pressInbox(n => n + 1);
      if (id === "index" && fixed) useApp.setState({ browsingHome: undefined });
    } },
    hidden: !on(id),
  }));
  const bottomTabs = tablet || phone || hasApps;
  const barView = bottomTabs ? <BottomTabs tabs={tabs} tablet={tablet && !hasApps} /> : (
    <NativeTabs backBehavior="none" key={order.join()} tintColor={colors.accent} backgroundColor={hasBackdrop ? undefined : colors.canvas} badgeBackgroundColor={badge.background} badgeTextColor={badge.text}>
      {tabs.map(({ id, title, hidden, count, icon, listeners }) => (
        <NativeTabs.Trigger key={id} name={routeName(id)} hidden={hidden} listeners={listeners} disabled={id === "all"} disableAutomaticContentInsets={id === "index" || id === "chats"} disableScrollToTop>
          <NativeTabs.Trigger.Label>{title}</NativeTabs.Trigger.Label>
          <NativeTabs.Trigger.Icon {...icon} />
          {count > 0 && <NativeTabs.Trigger.Badge>{String(count)}</NativeTabs.Trigger.Badge>}
        </NativeTabs.Trigger>
      ))}
    </NativeTabs>
  );
  return (
    <CustomDock value={hasApps}>
      <NativeTabCount value={bottomTabs ? 0 : arranged.length}>
        <InboxTabPress value={inboxPress}><ThreadsTabPress value={threadPress}>{barView}</ThreadsTabPress></InboxTabPress>
      </NativeTabCount>
    </CustomDock>
  );
}
