import { type Href, router } from "expo-router";
import type { BottomTabBarProps } from "expo-router/js-tabs";
import { SquarePen } from "lucide-react-native";
import { useLayoutEffect, useState } from "react";
import { StyleSheet, useWindowDimensions, View } from "react-native";
import { KeyboardController, KeyboardEvents } from "react-native-keyboard-controller";
import { useCanStartThread } from "@/features/home/useWorkAccess";
import { openPanel, useAppShortcuts } from "@/features/spaces/data";
import { isAppTab, visibleTabs } from "@/state/tabs";
import { coverIcon } from "@/features/spaces/icons";
import { useCan } from "@/state/hooks";
import { usePrefs } from "@/state/prefs";
import { badgeColors, Glass, space, T, Tap, tint, useShape, useTheme } from "@/ui";
import { phoneDockMetrics } from "@/ui/shape";
import { usePlaces } from "./usePlaces";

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

export function PhoneDock({ state, descriptors, emitter, navigateToTab, insets: tabInsets }: BottomTabBarProps) {
  const theme = useTheme();
  const { colors } = theme;
  const badge = badgeColors(theme);
  const window = useWindowDimensions();
  const shape = useShape();
  const { width, height } = shape.duo ? shape.viewport : window;
  const insets = shape.duo ? shape.viewport.insets : tabInsets;
  const right = insets.right + (shape.margins?.marginRight ?? 0);
  const canStart = useCanStartThread(useCan("chats", "create"));
  const keyboard = useDockCovered();
  const activeRoute = state.routes[state.index];
  const current = activeRoute?.key;
  const chatHome = usePrefs(p => p.mainChat === "carousel");
  // Main has its own pencil for starting directly with the agent on screen.
  const hasChatHeader = activeRoute?.name === "conversation" && chatHome;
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
  const { size, pad, bottom } = phoneDockMetrics(width, { ...insets, right });
  const maxHeight = height - insets.top - bottom - space.md;
  const select = (key: string) => {
    const event = emitter.emit({ type: "tabPress", target: key, canPreventDefault: true });
    if (key !== current && !event.defaultPrevented) navigateToTab(key);
  };
  // Move offscreen instead of detaching and rebuilding the native glass and tab controls.
  return <View pointerEvents={keyboard ? "none" : "box-none"} aria-hidden={keyboard}
    style={[StyleSheet.absoluteFill, keyboard && { transform: [{ translateY: height }] }]}>
    <View pointerEvents="box-none" style={{ position: "absolute", bottom, height: maxHeight, left: insets.left + pad, right: right + pad, flexDirection: "row", alignItems: "flex-end", gap: space.sm }}>
      <Glass style={{ flex: 1, borderRadius: 32, overflow: "hidden", maxHeight }}>
        <View role="tablist" style={{ flexDirection: "row", padding: 4, height: size }}>
          {dock.map(route => {
            if ("app" in route) {
              const { app, space: source } = route.app;
              const Icon = coverIcon(app);
              return <Tap key={app.id} hitSlop={0} feel="select" accessibilityRole="tab" accessibilityLabel={app.title} onPress={() => openPanel(source.id, app.id)} style={{ flex: 1, minWidth: 0, alignItems: "center", justifyContent: "center", gap: 2 }}>
                <Icon size={20} color={colors.ink} />
                <T variant="caption" numberOfLines={1} adjustsFontSizeToFit maxFontSizeMultiplier={1.1} style={{ fontSize: 11, lineHeight: 14 }}>{app.title}</T>
              </Tap>;
            }
            const { title, tabBarBadge: count, tabBarIcon } = descriptors[route.key]!.options;
            const selected = current === route.key;
            const color = selected ? colors.accentText : colors.ink;
            return <Tap key={route.key} sink={1} hitSlop={0} feel="select" accessibilityRole={route === more ? "button" : "tab"}
              accessibilityLabel={count ? `${title}, ${count}` : title} accessibilityState={{ selected }}
              onPress={() => route === more ? router.push("/drawer" as Href) : select(route.key)}
              style={{ flex: 1, borderRadius: size / 2, alignItems: "center", justifyContent: "center", gap: 2, backgroundColor: selected ? tint(colors.ink, 0.1) : undefined }}>
              {tabBarIcon?.({ focused: selected, color, size: 20 })}
              <T variant="caption" color={color} numberOfLines={1} adjustsFontSizeToFit maxFontSizeMultiplier={1.1} style={{ fontSize: 11, lineHeight: 14 }}>{title}</T>
              {!!count && <View style={{ position: "absolute", top: 0, right: 0, minWidth: 16, borderRadius: 9, paddingHorizontal: 3, backgroundColor: badge.background }}>
                <T center variant="caption" color={badge.text} maxFontSizeMultiplier={1} style={{ fontSize: 10, lineHeight: 16 }}>{Number(count) > 99 ? "99+" : count}</T>
              </View>}
            </Tap>;
          })}
        </View>
      </Glass>
      {canStart && !hasChatHeader && <Tap sink={1} hitSlop={0} accessibilityLabel="New thread" onPress={() => router.push("/chat/new")}>
        <Glass interactive style={{ width: size, height: size, borderRadius: size / 2, alignItems: "center", justifyContent: "center" }}>
          <SquarePen size={20} strokeWidth={1.8} color={colors.ink} />
        </Glass>
      </Tap>}
    </View>
  </View>;
}
