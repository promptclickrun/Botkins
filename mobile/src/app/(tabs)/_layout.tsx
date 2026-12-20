import { useWaitingCount } from "@/features/home/useWorkAccess";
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
import { fixedStart } from "@/state/homeTarget";
import { usePrefs } from "@/state/prefs";
import { useApp } from "@/state/store";
import { isAppTab, isPin, isRouteTab, PINNABLE, type TabId, visibleTabs } from "@/state/tabs";
import { useAppShortcuts } from "@/features/spaces/data";
import { badgeColors, Glass, tint, useShape, useTheme } from "@/ui";
import { IPAD_TAB_HEIGHT, iPadTabBottom, isTablet } from "@/ui/shape";

const icons = {
  index: { sf: { default: "bubble.left", selected: "bubble.left.fill" }, md: "chat" },
  inbox: { sf: { default: "tray", selected: "tray.fill" }, md: "inbox" },
  projects: { sf: { default: "folder", selected: "folder.fill" }, md: "folder" },
  chats: { sf: { default: "bubble.left.and.bubble.right", selected: "bubble.left.and.bubble.right.fill" }, md: "forum" },
  spaces: { sf: { default: "square.stack.3d.up", selected: "square.stack.3d.up.fill" }, md: "layers" },
  work: { sf: { default: "bolt", selected: "bolt.fill" }, md: "bolt" },
  market: { sf: { default: "bag", selected: "bag.fill" }, md: "storefront" },
  all: { sf: { default: "square.grid.2x2", selected: "square.grid.2x2.fill" }, md: "apps" },
  more: { sf: { default: "chevron.up.chevron.down", selected: "chevron.up.chevron.down" }, md: "unfold_more" },
} as const;

type BarTab = { id: TabId; title: string; hidden: boolean; count: number; icon: (typeof icons)[keyof typeof icons]; listeners?: { tabPress: () => void } };
const routeName = (id: TabId) => id === "projects" ? "studio" : id === "index" ? "conversation" : id === "inbox" ? "brief" : id;

/** Phones expand the dock in place. Tablets keep their floating bar and the Duo keeps its native rail. */
function BottomTabs({ tabs, tablet }: { tabs: BarTab[]; tablet: boolean }) {
  const theme = useTheme();
  const { colors } = theme;
  const badge = badgeColors(theme);
  const { width } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const available = width - 2 * Math.max(insets.left, insets.right);
  const barWidth = Math.min(available - 16, tabs.filter(tab => !tab.hidden).length * 82);
  return (
    <Tabs backBehavior="history" tabBar={tablet ? undefined : props => <PhoneDock {...props} />} screenOptions={{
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
            <SymbolView name={{ ios: icon.sf[focused ? "selected" : "default"], android: icon.md }} size={22} tintColor={color} />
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
  const selectUnread = useMemo(() => {
    let lastChats: ReturnType<typeof useApp.getState>["parts"]["chats"];
    let lastCount = 0;
    return (state: ReturnType<typeof useApp.getState>) => {
      const list = state.parts.chats;
      if (list !== lastChats) {
        lastChats = list;
        let count = 0;
        if (list) for (let i = 0; i < list.length; i++) if (isChatsPageUnread(list[i]!)) count++;
        lastCount = count;
      }
      return lastCount;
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
  const fixed = usePrefs(fixedStart);
  const on = (id: TabId) => !isPin(id) || bar.includes(id);
  // A tab taken off the bar while it was the one on show (in Settings › Tabs, over it) can't stay
  // the tab on show: the bar no longer has it. The person lands on their bot.
  const segments: string[] = useSegments();
  const shown = segments[0] === "(tabs)" ? segments[1] : undefined;
  const activePin = PINNABLE.find((id) => routeName(id) === shown);
  const gone = !!activePin && !on(activePin);
  useEffect(() => {
    if (gone) router.navigate("/conversation" as Href);
  }, [gone]);
  // What waits in a tab that is not on the bar is counted on All, where that tab is a tile.
  const elsewhere = on("chats") ? 0 : unread;
  // Each tab scrolls its own vertical view when reselected. Settings is a button on Home and on All, not a tab.
  // A tab that is not on the bar is hidden: it can't be shown as a tab then, and opens as a page from All.
  const titles: Record<TabId, string> = { index: "Chat", inbox: "Inbox", chats: "Threads", projects: "Projects", spaces: "Spaces", work: "Work", market: "Market", all: phone ? "More" : "All" };
  const counts: Partial<Record<TabId, number>> = { chats: unread, inbox: waiting, all: elsewhere };
  const visible = visibleTabs(savedBar, layout, available, [...pins.keys()]);
  const arranged = visible.filter(isRouteTab);
  const hasApps = visible.some(isAppTab);
  const order: TabId[] = [...arranged, ...PINNABLE.filter((id) => !bar.includes(id))];
  const homePress = fixed ? () => useApp.setState({ browsingHome: undefined }) : undefined;
  const tabs = order.map(id => ({
    id, title: titles[id], count: counts[id] ?? 0,
    icon: icons[id === "all" && phone ? "more" : id],
    listeners: id === "inbox" ? { tabPress: () => pressInbox(n => n + 1) } : id === "index" && homePress ? { tabPress: homePress } : undefined,
    hidden: !on(id),
  }));
  const barView = tablet || phone || hasApps ? <BottomTabs tabs={tabs} tablet={tablet && !hasApps} /> : (
    <NativeTabs backBehavior="history" key={order.join()} tintColor={colors.accent} backgroundColor={hasBackdrop ? undefined : colors.canvas} badgeBackgroundColor={badge.background} badgeTextColor={badge.text}>
      {tabs.map(({ id, title, hidden, count, icon, listeners }) => (
        <NativeTabs.Trigger key={id} name={routeName(id)} hidden={hidden} listeners={listeners} disableScrollToTop>
          <NativeTabs.Trigger.Label>{title}</NativeTabs.Trigger.Label>
          <NativeTabs.Trigger.Icon {...icon} />
          {count > 0 && <NativeTabs.Trigger.Badge>{String(count)}</NativeTabs.Trigger.Badge>}
        </NativeTabs.Trigger>
      ))}
    </NativeTabs>
  );
  return <InboxTabPress value={inboxPress}>{barView}</InboxTabPress>;
}
