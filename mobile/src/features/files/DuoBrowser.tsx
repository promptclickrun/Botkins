import { router, useIsFocused } from "expo-router";
import { ChevronLeft, ChevronRight } from "lucide-react-native";
import type { ReactNode } from "react";
import { I18nManager, useWindowDimensions, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useAppActive } from "@/state/useAppActive";
import { IconButton, space, T, useShape, useTheme } from "@/ui";
import { foldPages } from "@/ui/duoLayout";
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

/** The route supplies the whole window. Keep the detail in the same React slot even on the cover. */
export function DuoBrowser({ title, tab, actions, children, detail, close, file }: Props) {
  const shape = useShape();
  const { width, height } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const { colors } = useTheme();
  const focused = useIsFocused();
  const active = useAppActive(!!file);
  const rtl = I18nManager.isRTL;
  const pages = foldPages({ width, height, insets, shape });
  const safe = { x: insets.left, y: insets.top, width: width - insets.left - insets.right, height: height - insets.top - insets.bottom };
  const split = !!pages || shape.wide;
  let list = safe, body = safe;
  if (pages) {
    const last = pages.axis === "column" || rtl;
    list = last ? pages.second : pages.first;
    body = last ? pages.first : pages.second;
  } else if (split) {
    const column = Math.min(360, Math.round(safe.width * 0.44));
    list = { ...safe, x: rtl ? safe.x + safe.width - column : safe.x, width: column };
    body = { ...safe, x: rtl ? safe.x : safe.x + column, width: safe.width - column };
  }
  // Fold rectangles are physical. Logical start avoids RN's automatic left/right swapping.
  const frame = (r: Rect) => ({ position: "absolute" as const, overflow: "hidden" as const,
    start: rtl ? width - r.x - r.width : r.x, top: r.y, width: r.width,
    height: Math.max(0, Math.min(r.height, height - insets.bottom - (tab ? shape.tabRoom : 0) - r.y)) });
  const back = (label: string, onPress: () => void) => <IconButton label={label} icon={rtl ? ChevronRight : ChevronLeft} size={44} onPress={onPress} />;
  return (
    <View style={{ flex: 1, backgroundColor: colors.canvas }}>
      <View testID="browser-list" style={{ ...frame(list), display: split || !detail ? "flex" : "none" }}>
        <View style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: space.sm, minHeight: 44 }}>
          {!tab && back("Back", () => router.back())}
          <T variant="title2" accessibilityRole="header" numberOfLines={1} style={{ flex: 1, marginHorizontal: space.sm }}>{title}</T>
          {actions}
        </View>
        {children}
      </View>
      {(split || !!detail) && <View testID="browser-detail" style={{ ...frame(body), borderStartWidth: split && !pages ? 1 : 0, borderColor: colors.line }}>
        {!split && back("Back to " + title, close)}
        {detail ? (!file || (focused && active)) && detail : (
          <View style={{ flex: 1, justifyContent: "center" }}><T variant="callout" color="muted" center>{file ? "Select a file" : "Select a project"}</T></View>
        )}
      </View>}
    </View>
  );
}
