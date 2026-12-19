import { router, useIsFocused } from "expo-router";
import { ChevronLeft, ChevronRight } from "lucide-react-native";
import type { ReactNode } from "react";
import { I18nManager, useWindowDimensions, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useAppActive } from "@/state/useAppActive";
import { IconButton, space, T, useShape, useTheme } from "@/ui";
import { arrangePanes } from "@/ui/duoLayout";
import type { Rect } from "@/ui/shape";

type Props = {
  title: string;
  tab?: boolean;
  actions?: ReactNode;
  children: ReactNode;
  detail: ReactNode;
  close: () => void;
  file?: boolean;
};

// Physical windows may be asymmetric. Do not let RN swap an already physical x coordinate.
function frame(r: Rect, width: number, rtl: boolean) {
  return { position: "absolute" as const, overflow: "hidden" as const,
    start: rtl ? width - r.x - r.width : r.x, top: r.y, width: r.width, height: r.height };
}

/** The route supplies the whole window. Keep the detail in the same React slot even on the cover. */
export function DuoBrowser({ title, tab, actions, children, detail, close, file }: Props) {
  const shape = useShape();
  const { width, height } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const { colors } = useTheme();
  const focused = useIsFocused();
  const active = useAppActive(!!file);
  const rtl = I18nManager.isRTL;
  const { first, second, axis } = arrangePanes({ width, height, insets, shape }, "detail");
  const split = !!second;
  const last = axis === "column" || rtl;
  const list = last && second ? second : first;
  const body = !last && second ? second : first;
  const back = (label: string, onPress: () => void) => <IconButton label={label} icon={rtl ? ChevronRight : ChevronLeft} size={44} onPress={onPress} />;
  return (
    <View style={{ flex: 1, backgroundColor: colors.canvas }}>
      <View testID="browser-list" style={{ ...frame(list, width, rtl), display: split || !detail ? "flex" : "none" }}>
        <View style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: space.sm, minHeight: 44 }}>
          {!tab && back("Back", () => router.canGoBack() ? router.back() : router.replace("/"))}
          <T variant="title2" accessibilityRole="header" numberOfLines={1} style={{ flex: 1, marginHorizontal: space.sm }}>{title}</T>
          {actions}
        </View>
        {children}
      </View>
      {(split || !!detail) && <View testID="browser-detail" style={{ ...frame(body, width, rtl), borderStartWidth: split && !shape.fold ? 1 : 0, borderColor: colors.line }}>
        {!split && back("Back to " + title, close)}
        {detail ? (!file || (focused && active)) && detail : (
          <View style={{ flex: 1, justifyContent: "center" }}><T variant="callout" color="muted" center>{file ? "Select a file" : "Select a project"}</T></View>
        )}
      </View>}
    </View>
  );
}
