// The top of every page but Home and a chat: a round Back (or what a page puts there), the title in
// Face's type, the page's buttons, and a slight wash of its color that fades out before the content.
// `Page`, `FacePage` and the pages with a list of their own draw it themselves; every other stack
// page gets it from the root navigator (FaceStackHeader in src/app/_layout.tsx).
import { LinearGradient } from "expo-linear-gradient";
import { ChevronLeft } from "lucide-react-native";
import type { ReactNode } from "react";
import { I18nManager, Platform, StyleSheet, View } from "react-native";
import { leaveFacePage } from "@/features/face/navigation";
import { useFaceType } from "@/features/face/tokens";
import { IconButton } from "./Button";
import { inSheet } from "./onShow";
import { T } from "./Text";
import { space, tint, useTheme } from "./theme";
import { useShape } from "./useShape";

export type FaceHeaderProps = {
  title?: ReactNode;
  /** The title is a name: it stays on one line and shrinks, where other titles wrap. */
  fitTitle?: boolean;
  /** `false` leaves the button out. A function replaces going back. */
  back?: boolean | (() => void);
  /** In place of Back: the menu, or an editor's Cancel. */
  leading?: ReactNode;
  actions?: ReactNode;
  /** The page's own color as #rrggbb. The theme's accent without one. */
  accent?: string;
  /** The safe area's top, and where the page's text starts and ends. */
  top: number;
  left: number;
  right: number;
  /** The safe sides its holder keeps clear, which the color still fills. */
  bleed?: { left: number; right: number };
};

export function FaceHeader({ title, fitTitle, back = true, leading, actions, accent, top, left, right, bleed }: FaceHeaderProps) {
  const { colors, dark } = useTheme();
  const type = useFaceType();
  const wash = accent ?? colors.accent;
  // The buttons' round edges, not their icons, line up with the text under them.
  return (
    <View style={{ paddingTop: top + space.xs, paddingBottom: space.sm, paddingLeft: Math.max(0, left - space.sm), paddingRight: Math.max(0, right - space.sm) }}>
      <LinearGradient pointerEvents="none" colors={[tint(wash, dark ? 0.22 : 0.16), tint(wash, 0)]}
        style={[StyleSheet.absoluteFill, { left: -(bleed?.left ?? 0), right: -(bleed?.right ?? 0) }]} />
      {/* The title wraps, and the buttons drop under it when large type leaves no room beside it. */}
      <View style={{ minHeight: 48, flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flexGrow: 1, flexShrink: 1, flexBasis: 176 }}>
          {leading ?? (back !== false && (
            <IconButton icon={ChevronLeft} label="Back" variant="soft" size={48} onPress={typeof back === "function" ? back : leaveFacePage}
              style={I18nManager.isRTL && { transform: [{ scaleX: -1 }] }} />
          ))}
          <View style={{ flex: 1, minWidth: 0 }}>
            {typeof title === "string" ? <T variant="title1" accessibilityRole="header" fit={fitTitle} style={type.title}>{title}</T> : title}
          </View>
        </View>
        {!!actions && <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, marginLeft: "auto" }}>{actions}</View>}
      </View>
    </View>
  );
}

type Slot = (props: { tintColor?: string; canGoBack?: boolean }) => ReactNode;
type StackHeaderProps = {
  options: { title?: string; headerTitle?: string | ((props: { children: string; tintColor?: string }) => ReactNode); headerLeft?: unknown; headerRight?: unknown; headerTransparent?: unknown };
  route?: { key: string };
  navigation?: { getState: () => { routes: readonly { key: string; name: string }[] } };
};

/** The root stack's header, from the options a screen sets (title, headerTitle, headerLeft, headerRight). */
export function FaceStackHeader({ options, route, navigation }: StackHeaderProps) {
  const shape = useShape();
  const { title = "", headerTitle, headerLeft, headerRight, headerTransparent } = options;
  const shown = typeof headerTitle === "function" ? headerTitle({ children: title }) : headerTitle ?? title;
  // In line with the page, the screen's own padding keeps it out of the side rail. Over it, that is the header's to do.
  const rail = headerTransparent ? shape : { left: 0, right: 0 };
  // The navigator draws this outside the page, so it asks for itself whether a sheet holds them both.
  const held = Platform.OS === "ios" && !shape.duo && !!route && !!navigation && inSheet(navigation.getState().routes, route.key);
  return <FaceHeader title={shown} bleed={headerTransparent ? undefined : shape} top={held ? 0 : shape.viewport.insets.top} left={space.xl + rail.left} right={space.xl + rail.right}
    leading={(headerLeft as Slot | undefined)?.({ canGoBack: true }) ?? undefined} actions={(headerRight as Slot | undefined)?.({})} />;
}
