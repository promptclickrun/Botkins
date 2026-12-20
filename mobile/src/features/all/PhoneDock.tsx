import { router, useIsFocused } from "expo-router";
import type { BottomTabBarProps } from "expo-router/js-tabs";
import { ArrowUpDown, ChevronLeft, ChevronRight, LayoutGrid, type LucideIcon, Search, Settings, SlidersHorizontal, SquarePen } from "lucide-react-native";
import { useEffect, useLayoutEffect, useState } from "react";
import { Pressable, ScrollView, StyleSheet, useWindowDimensions, View } from "react-native";
import { KeyboardController, KeyboardEvents } from "react-native-keyboard-controller";
import Animated, { LinearTransition } from "react-native-reanimated";
import { useCanStartThread } from "@/features/home/useWorkAccess";
import { openPanel, useAppShortcuts } from "@/features/spaces/data";
import { isAppTab, visibleTabs } from "@/state/tabs";
import { coverIcon } from "@/features/spaces/icons";
import { useCan } from "@/state/hooks";
import { usePrefs } from "@/state/prefs";
import { useApp } from "@/state/store";
import { badgeColors, Glass, space, T, Tap, tint, useBackLayer, useMotion, useTheme } from "@/ui";
import { phoneDockMetrics } from "@/ui/shape";
import { openPlace } from "./open";
import { PLACE_ICONS } from "./placeIcons";
import { placeGroups, placeTitle } from "./places";
import { usePlaces } from "./usePlaces";

type Page = "tabs" | "more" | "destinations";

// Restore the dock behind the departing keyboard. Android can send only the final event.
function useDockCovered() {
  const [covered, setCovered] = useState(() => KeyboardController.isVisible());
  useLayoutEffect(() => {
    const show = () => setCovered(true);
    const hide = () => setCovered(false);
    const subscriptions = [
      KeyboardEvents.addListener("keyboardWillShow", show),
      KeyboardEvents.addListener("keyboardWillHide", hide),
      KeyboardEvents.addListener("keyboardDidShow", show),
      KeyboardEvents.addListener("keyboardDidHide", hide),
    ];
    setCovered(KeyboardController.isVisible());
    return () => subscriptions.forEach(subscription => subscription.remove());
  }, []);
  return covered;
}

function Destinations({ page, setPage }: { page: Page; setPage: (page: Page) => void }) {
  const available = usePlaces();
  const order = usePrefs(p => p.allOrder);
  const hidden = usePrefs(p => p.allHidden);
  const bar = usePrefs(p => p.bar);
  const requests = useApp(state => {
    const team = state.parts.team;
    return state.parts.meta?.you?.kind !== "member" && team && "requests" in team ? team.requests.length : 0;
  });
  const { colors } = useTheme();
  const full = page === "destinations";
  // Respect a saved order. On a new phone, put Files within reach alongside Work and Spaces.
  const groups = placeGroups({ bar, hidden, order: full || order.length ? order : ["projects", "work", "spaces", "files"] }, available);
  const places = full ? [...groups.bar, ...groups.more] : groups.more.slice(0, 4);
  const pins = useAppShortcuts();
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
    {available.includes("spaces") && [...pins].map(([id, { app, space }]) => !bar.includes(id) && <View key={id}>{row(app.title, coverIcon(app), () => openPanel(space.id, app.id))}</View>)}
    {places.map(id => row(placeTitle(id), PLACE_ICONS[id], () => openPlace(id, "dock")))}
    {row(requests ? `Settings (${requests})` : "Settings", Settings, () => router.push("/settings"))}
    {full ? <>
      {row("Arrange tabs", ArrowUpDown, () => router.push("/settings/tabs"))}
      {row("Edit destinations", SlidersHorizontal, () => router.navigate("/all"))}
    </> : row("All destinations", LayoutGrid, "destinations")}
  </ScrollView>;
}

export function PhoneDock({ state, descriptors, emitter, navigateToTab, insets }: BottomTabBarProps) {
  const theme = useTheme();
  const { colors } = theme;
  const badge = badgeColors(theme);
  const { width, height } = useWindowDimensions();
  const canStart = useCanStartThread(useCan("chats", "create"));
  const keyboard = useDockCovered();
  const focused = useIsFocused();
  const motion = useMotion();
  const [page, setPage] = useState<Page>("tabs");
  const open = !keyboard && page !== "tabs";
  const current = state.routes[state.index]?.key;
  useEffect(() => { setPage("tabs"); }, [current, focused, keyboard]);
  const back = () => setPage(page === "destinations" ? "more" : "tabs");
  useBackLayer("pane", back, open && focused);
  const { routes } = state;
  const pins = useAppShortcuts();
  const saved = usePrefs(p => p.bar);
  const layout = usePrefs(p => p.barLayout);
  const available = usePlaces();
  const dock: (typeof routes[number] | { app: NonNullable<ReturnType<typeof pins.get>> })[] = [...routes];
  visibleTabs(saved, layout, available, [...pins.keys()]).forEach((id, index) => {
    const pin = isAppTab(id) && pins.get(id);
    if (pin) dock.splice(index, 0, { app: pin });
  });
  const more = routes.find(route => route.name === "all");
  const { size, pad, bottom } = phoneDockMetrics(width, insets);
  const maxHeight = height - insets.top - bottom - space.md;
  const select = (key: string) => {
    const event = emitter.emit({ type: "tabPress", target: key, canPreventDefault: true });
    if (key !== current && !event.defaultPrevented) navigateToTab(key);
  };
  // Move offscreen instead of detaching and rebuilding the native glass and tab controls.
  return <View pointerEvents={keyboard ? "none" : "box-none"} aria-hidden={keyboard}
    accessibilityViewIsModal={open} onAccessibilityEscape={open ? back : undefined}
    style={[StyleSheet.absoluteFill, keyboard && { transform: [{ translateY: height }] }]}>
    {open && <Pressable accessibilityLabel="Close menu" accessibilityRole="button" style={StyleSheet.absoluteFill} onPress={() => setPage("tabs")} />}
    <View pointerEvents="box-none" style={{ position: "absolute", bottom, height: maxHeight, left: insets.left + pad, right: insets.right + pad, flexDirection: "row", alignItems: "flex-end", gap: space.sm }}>
      <Animated.View layout={motion && !keyboard ? LinearTransition.duration(200) : undefined} style={{ flex: 1, maxHeight, borderRadius: 32, overflow: "hidden" }}>
        <Glass style={{ borderRadius: 32, overflow: "hidden", maxHeight }}>
          {open && more ? <Destinations page={page} setPage={setPage} /> : (
            <View role="tablist" style={{ flexDirection: "row", padding: 4, height: size }}>
              {dock.map(route => {
                if ("app" in route) {
                  const { app, space: source } = route.app;
                  const Icon = coverIcon(app);
                  return <Tap key={app.id} hitSlop={0} feel="select" accessibilityRole="tab" accessibilityLabel={app.title} onPress={() => openPanel(source.id, app.id)} style={{ flex: 1, minWidth: 0, alignItems: "center", justifyContent: "center", gap: 2 }}>
                    <Icon size={22} color={colors.ink} />
                    <T variant="caption" numberOfLines={1} adjustsFontSizeToFit maxFontSizeMultiplier={1.1} style={{ fontSize: 11, lineHeight: 14 }}>{app.title}</T>
                  </Tap>;
                }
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
