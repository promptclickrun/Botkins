import { needsYou } from "@/state/sessionActivity";
import { type Href, Tabs, router, useSegments } from "expo-router";
import { NativeTabs } from "expo-router/native-tabs";
import { SymbolView } from "expo-symbols";
import { useEffect, useMemo } from "react";
import { Platform, StyleSheet, useWindowDimensions } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { isChatsPageUnread } from "@/features/chat/unread";
import { homeBots, pickHomeBot } from "@/features/home/homeBot";
import { useSpacesOn } from "@/features/spaces/data";
import { useCan, usePart } from "@/state/hooks";
import { usePrefs } from "@/state/prefs";
import { useApp } from "@/state/store";
import { botTabLabel, PINNABLE, type TabId } from "@/state/tabs";
import { badgeColors, Glass, tint, useTheme } from "@/ui";
import { IPAD_TAB_HEIGHT, iPadTabBottom, isTablet } from "@/ui/shape";

const icons = {
  index: { sf: { default: "face.smiling", selected: "face.smiling.inverse" }, md: "mood" },
  chats: { sf: { default: "bubble.left.and.bubble.right", selected: "bubble.left.and.bubble.right.fill" }, md: "forum" },
  spaces: { sf: { default: "square.stack.3d.up", selected: "square.stack.3d.up.fill" }, md: "layers" },
  work: { sf: { default: "bolt", selected: "bolt.fill" }, md: "bolt" },
  market: { sf: { default: "bag", selected: "bag.fill" }, md: "storefront" },
  all: { sf: { default: "square.grid.2x2", selected: "square.grid.2x2.fill" }, md: "apps" },
} as const;

type BarTab = { id: TabId; title: string; hidden: boolean; count: number };

/** A floating bottom bar on tablets: on iPad UIKit would place native regular-width tabs at the top, and Android tablets and foldables get the same bar. */
function IPadTabs({ tabs }: { tabs: BarTab[] }) {
  const theme = useTheme();
  const { colors } = theme;
  const badge = badgeColors(theme);
  const { width } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const available = width - 2 * Math.max(insets.left, insets.right);
  const barWidth = Math.min(available - 16, tabs.filter(tab => !tab.hidden).length * 82);
  return (
    <Tabs screenOptions={{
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
      {tabs.map(({ id, title, hidden, count }) => (
        <Tabs.Screen key={id} name={id} options={{
          title, hidden, tabBarBadge: count || undefined,
          tabBarIcon: ({ focused, color }) => (
            <SymbolView name={{ ios: icons[id].sf[focused ? "selected" : "default"], android: icons[id].md }} size={22} tintColor={color} />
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
  const selectWaiting = useMemo(() => {
    let lastTasks: ReturnType<typeof useApp.getState>["parts"]["tasks"];
    let lastTaskCount = 0;
    return (state: ReturnType<typeof useApp.getState>) => {
      const tasks = state.parts.tasks;
      if (tasks !== lastTasks) {
        lastTasks = tasks;
        lastTaskCount = needsYou({ tasks });
      }
      return (state.parts.live?.requests.length ?? 0) + lastTaskCount;
    };
  }, []);
  const unread = useApp(selectUnread);
  const waiting = useApp(selectWaiting);
  // A computer without spaces, or a member who may not see them, has no Spaces tab.
  const spacesOn = useSpacesOn();
  const spaces = useCan("today", "view") && spacesOn;
  // The tabs the person keeps between their bot and All (All, or Settings › Tabs).
  const bar = usePrefs((prefs) => prefs.bar);
  const hasBackdrop = usePrefs((prefs) => prefs.backdrop !== "clean");
  // The first tab is named for the bot it shows, when that is one short word (botTabLabel).
  const homeBot = usePrefs((prefs) => prefs.homeBot);
  const bots = usePart("bots");
  const label = useMemo(() => botTabLabel(pickHomeBot(homeBots(bots ?? []), homeBot)?.name), [bots, homeBot]);
  const on = (id: TabId) => bar.includes(id as (typeof PINNABLE)[number]);
  // A tab taken off the bar while it was the one on show (in Settings › Tabs, over it) can't stay
  // the tab on show: the bar no longer has it. The person lands on their bot.
  const segments: string[] = useSegments();
  const shown = segments[0] === "(tabs)" ? segments[1] : undefined;
  const gone = !!shown && PINNABLE.includes(shown as (typeof PINNABLE)[number]) && !on(shown as TabId);
  useEffect(() => {
    if (gone) router.navigate("/" as Href);
  }, [gone]);
  // What waits in a tab that is not on the bar is counted on All, where that tab is a tile.
  const elsewhere = (on("chats") ? 0 : unread) + (on("work") ? 0 : waiting);
  // Each tab scrolls its own vertical view when reselected. Settings is a button on Home and on All, not a tab.
  // A tab that is not on the bar is hidden: it can't be shown as a tab then, and opens as a page from All.
  const titles: Record<TabId, string> = { index: label, chats: "Threads", spaces: "Spaces", work: "Work", market: "Market", all: "All" };
  const counts: Partial<Record<TabId, number>> = { chats: unread, work: waiting, all: elsewhere };
  const order: TabId[] = ["index", ...bar, "all", ...PINNABLE.filter((id) => !bar.includes(id))];
  const tabs = order.map(id => ({
    id, title: titles[id], count: counts[id] ?? 0,
    hidden: id !== "index" && id !== "all" && (!on(id) || (id === "spaces" && !spaces)),
  }));
  if (tablet) return <IPadTabs tabs={tabs} />;
  return (
    <NativeTabs key={bar.join()} tintColor={colors.accent} backgroundColor={hasBackdrop ? undefined : colors.canvas} badgeBackgroundColor={badge.background} badgeTextColor={badge.text}>
      {tabs.map(({ id, title, hidden, count }) => (
        <NativeTabs.Trigger key={id} name={id} hidden={hidden} disableScrollToTop>
          <NativeTabs.Trigger.Label>{title}</NativeTabs.Trigger.Label>
          <NativeTabs.Trigger.Icon {...icons[id]} />
          {count > 0 && <NativeTabs.Trigger.Badge>{String(count)}</NativeTabs.Trigger.Badge>}
        </NativeTabs.Trigger>
      ))}
    </NativeTabs>
  );
}
