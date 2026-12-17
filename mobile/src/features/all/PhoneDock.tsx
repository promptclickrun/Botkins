import { router, useIsFocused } from "expo-router";
import type { BottomTabBarProps } from "expo-router/js-tabs";
import { ArrowUpDown, ChevronLeft, ChevronRight, Inbox, LayoutGrid, type LucideIcon, Search, Settings, SlidersHorizontal, SquarePen } from "lucide-react-native";
import { useEffect, useState } from "react";
import { BackHandler, Pressable, ScrollView, StyleSheet, useWindowDimensions, View } from "react-native";
import { useKeyboardState } from "react-native-keyboard-controller";
import Animated, { LinearTransition } from "react-native-reanimated";
import { useCanStartThread } from "@/features/home/useWorkAccess";
import { useCan } from "@/state/hooks";
import { usePrefs } from "@/state/prefs";
import { useApp } from "@/state/store";
import { badgeColors, Glass, space, T, Tap, tint, useMotion, useTheme } from "@/ui";
import { phoneDockMetrics } from "@/ui/shape";
import { openPlace } from "./open";
import { PLACE_ICONS } from "./placeIcons";
import { placeGroups, placeTitle } from "./places";
import { usePlaces } from "./usePlaces";

type Page = "tabs" | "more" | "destinations";

function Destinations({ page, setPage, edit }: { page: Page; setPage: (page: Page) => void; edit: () => void }) {
  const available = usePlaces();
  const order = usePrefs(p => p.allOrder);
  const hidden = usePrefs(p => p.allHidden);
  const bar = usePrefs(p => p.bar);
  const inbox = usePrefs(p => p.mainChat === "brief");
  const requests = useApp(state => {
    const team = state.parts.team;
    return state.parts.meta?.you?.kind !== "member" && team && "requests" in team ? team.requests.length : 0;
  });
  const { colors } = useTheme();
  const full = page === "destinations";
  // Respect a saved order. On a new phone, put Files within reach alongside Work and Spaces.
  const groups = placeGroups({ bar, hidden, order: full || order.length ? order : ["work", "spaces", "files"] }, available);
  const places = full ? [...groups.bar, ...groups.more] : groups.more.slice(0, inbox ? 4 : 3);
  const row = (title: string, Icon: LucideIcon, action: (() => void) | Page) => (
    <Tap key={title} sink={1} feel="select" hitSlop={0} accessibilityLabel={title} onPress={() => {
      if (typeof action === "string") return setPage(action);
      setPage("tabs");
      action();
    }} style={{ flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 14, paddingVertical: space.sm, minHeight: 48 }}>
      <Icon size={22} strokeWidth={1.8} color={colors.ink} />
      <T style={{ flex: 1 }}>{title}</T>
      {action === "destinations" && <ChevronRight size={17} color={colors.muted} />}
    </Tap>
  );
  return <ScrollView key={page} bounces={false} contentContainerStyle={{ padding: space.sm }}>
    {full && row("Back", ChevronLeft, "more")}
    {row("Search", Search, () => router.push("/search"))}
    {!inbox && row("Inbox", Inbox, () => router.push("/brief"))}
    {places.map(id => row(placeTitle(id), PLACE_ICONS[id], () => openPlace(id)))}
    {full ? <>
      {row(requests ? `Settings (${requests})` : "Settings", Settings, () => router.push("/settings"))}
      {row("Arrange tabs", ArrowUpDown, () => router.push("/settings/tabs"))}
      {row("Edit destinations", SlidersHorizontal, edit)}
    </> : row("All destinations", LayoutGrid, "destinations")}
  </ScrollView>;
}

export function PhoneDock({ state, descriptors, emitter, navigateToTab, insets }: BottomTabBarProps) {
  const theme = useTheme();
  const { colors } = theme;
  const badge = badgeColors(theme);
  const { width, height } = useWindowDimensions();
  const canStart = useCanStartThread(useCan("chats", "create"));
  const keyboard = useKeyboardState(value => value.isVisible);
  const focused = useIsFocused();
  const motion = useMotion();
  const [page, setPage] = useState<Page>("tabs");
  const open = page !== "tabs";
  const current = state.routes[state.index]?.key;
  useEffect(() => { setPage("tabs"); }, [current, focused, keyboard]);
  const back = () => setPage(page === "destinations" ? "more" : "tabs");
  useEffect(() => {
    if (page === "tabs" || !focused) return;
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      setPage(page === "destinations" ? "more" : "tabs");
      return true;
    });
    return () => subscription.remove();
  }, [page, focused]);
  if (keyboard) return null;
  const { routes } = state;
  const more = routes.find(route => route.name === "all");
  const { size, pad, bottom } = phoneDockMetrics(width, insets);
  const maxHeight = height - insets.top - bottom - space.md;
  const select = (key: string) => {
    const event = emitter.emit({ type: "tabPress", target: key, canPreventDefault: true });
    if (key !== current && !event.defaultPrevented) navigateToTab(key);
  };
  return <View pointerEvents="box-none" accessibilityViewIsModal={open} onAccessibilityEscape={open ? back : undefined} style={StyleSheet.absoluteFill}>
    {open && <Pressable accessibilityLabel="Close menu" accessibilityRole="button" style={StyleSheet.absoluteFill} onPress={() => setPage("tabs")} />}
    <View pointerEvents="box-none" style={{ position: "absolute", bottom, height: maxHeight, left: insets.left + pad, right: insets.right + pad, flexDirection: "row", alignItems: "flex-end", gap: space.sm }}>
      <Animated.View layout={motion ? LinearTransition.duration(200) : undefined} style={{ flex: 1, maxHeight, borderRadius: 32, overflow: "hidden" }}>
        <Glass style={{ borderRadius: 32, overflow: "hidden", maxHeight }}>
          {open && more ? <Destinations page={page} setPage={setPage} edit={() => select(more.key)} /> : (
            <View role="tablist" style={{ flexDirection: "row", padding: 4, height: size }}>
              {routes.map(route => {
                const { title, tabBarBadge: count, tabBarIcon } = descriptors[route.key]!.options;
                const selected = current === route.key;
                const color = selected ? colors.accentText : colors.ink;
                return <Tap key={route.key} sink={1} hitSlop={0} feel="select" accessibilityRole={route === more ? "button" : "tab"}
                  accessibilityLabel={count ? `${title}, ${count}` : title} accessibilityState={{ selected }}
                  onPress={() => route === more ? setPage("more") : select(route.key)}
                  style={{ flex: 1, borderRadius: size / 2, alignItems: "center", justifyContent: "center", gap: 2, backgroundColor: selected ? tint(colors.ink, 0.1) : undefined }}>
                  {tabBarIcon?.({ focused: selected, color, size: 22 })}
                  <T variant="caption" color={color} numberOfLines={1} adjustsFontSizeToFit maxFontSizeMultiplier={1.1} style={{ fontSize: 11, lineHeight: 14 }}>{title}</T>
                  {!!count && <View style={{ position: "absolute", top: 0, right: 0, minWidth: 16, borderRadius: 9, paddingHorizontal: 3, backgroundColor: badge.background }}>
                    <T center variant="caption" color={badge.text} maxFontSizeMultiplier={1} style={{ fontSize: 10, lineHeight: 16 }}>{Number(count) > 99 ? "99+" : count}</T>
                  </View>}
                </Tap>;
              })}
            </View>
          )}
        </Glass>
      </Animated.View>
      {canStart && <Tap sink={1} hitSlop={0} accessibilityLabel="New thread" onPress={() => { setPage("tabs"); router.push("/chat/new"); }}>
        <Glass interactive style={{ width: size, height: size, borderRadius: size / 2, alignItems: "center", justifyContent: "center" }}>
          <SquarePen size={22} strokeWidth={1.8} color={colors.ink} />
        </Glass>
      </Tap>}
    </View>
  </View>;
}
