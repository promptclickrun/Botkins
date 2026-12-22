// The one frame of a Face page: a round Back or Menu over the page, the title in Face's type, and a
// slight wash of the page's color behind them. No bar and no tabs. Its route draws no native header
// (`headerShown: false` in src/app/_layout.tsx, as `destination` there does).
import { LinearGradient } from "expo-linear-gradient";
import { router } from "expo-router";
import { ChevronLeft, Menu } from "lucide-react-native";
import { type ReactNode, useState } from "react";
import { I18nManager, View } from "react-native";
import { KeyboardAwareScrollView } from "react-native-keyboard-controller";
import { usePrefs } from "@/state/prefs";
import { BackdropLayer, IconButton, LinkBanner, space, T, tint, triggerAccessibilityEscape, useShape, useTheme } from "@/ui";
import { FaceMenu, useFaceFont } from "./FaceMenu";
import { goFaceHome } from "./navigation";

export type FacePageProps = {
  title: string;
  /**
   * What the leading button does. Back by default: to the page before, or to Home when a link opened
   * the app here. A function replaces that (to leave a draft, say). `false` shows the menu instead.
   */
  back?: boolean | (() => void);
  /** The page's own color as #rrggbb, such as a bot's or a channel Lead's. The theme's accent without one. */
  accent?: string;
  /** Buttons at the end of the title row, 44 points or more each. */
  actions?: ReactNode;
  /** `false` for a page with a list of its own: `children` then fill the room under the title. */
  scroll?: boolean;
  children: ReactNode;
};

/** To the page before, or to Home when this is the first page of the path. */
export function leaveFacePage() {
  if (router.canGoBack()) router.back();
  else goFaceHome();
}

export function FacePage({ title, back = true, accent, actions, scroll = true, children }: FacePageProps) {
  const { colors, dark } = useTheme();
  const backdrop = usePrefs((prefs) => prefs.backdrop);
  const hasBackdrop = backdrop !== "clean";
  const shape = useShape();
  const { insets } = shape.viewport;
  const font = useFaceFont();
  const [menu, setMenu] = useState(false);
  const leave = typeof back === "function" ? back : leaveFacePage;
  const escape = () => {
    if (!triggerAccessibilityEscape()) goFaceHome();
    return true;
  };
  const left = space.xl + shape.left;
  const right = space.xl + shape.right;
  return (
    <View onAccessibilityEscape={escape} style={{ flex: 1, ...shape.margins, backgroundColor: hasBackdrop ? "transparent" : colors.canvas }}>
      {hasBackdrop && <BackdropLayer backdrop={backdrop} />}
      <LinearGradient pointerEvents="none" colors={[tint(accent ?? colors.accent, dark ? 0.22 : 0.16), tint(accent ?? colors.accent, 0)]}
        style={{ position: "absolute", top: 0, left: 0, right: 0, height: insets.top + 140 }} />
      {/* The title wraps, and the buttons drop under it when large type leaves no room beside it. */}
      <View style={{ paddingTop: insets.top + space.xs, paddingBottom: space.sm, paddingLeft: left - space.sm, paddingRight: right - space.sm, flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flexGrow: 1, flexShrink: 1, flexBasis: 200 }}>
          {back === false
            ? <IconButton icon={Menu} label="Menu" variant="soft" size={48} onPress={() => setMenu(true)} />
            : <IconButton icon={ChevronLeft} label="Back" variant="soft" size={48} onPress={leave} style={I18nManager.isRTL && { transform: [{ scaleX: -1 }] }} />}
          <T variant="title1" accessibilityRole="header" style={{ flex: 1, fontFamily: font, fontWeight: font ? undefined : "800" }}>{title}</T>
        </View>
        {!!actions && <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, marginLeft: "auto" }}>{actions}</View>}
      </View>
      {scroll ? (
        <KeyboardAwareScrollView style={{ flex: 1 }} keyboardShouldPersistTaps="handled" keyboardDismissMode="interactive" contentInsetAdjustmentBehavior="never"
          contentContainerStyle={{ paddingTop: space.sm, paddingBottom: insets.bottom + space.xxl, paddingLeft: left, paddingRight: right, gap: space.xl }}>
          <LinkBanner />
          {children}
        </KeyboardAwareScrollView>
      ) : <View style={{ flex: 1 }}>{children}</View>}
      {back === false && <FaceMenu visible={menu} close={() => setMenu(false)} />}
    </View>
  );
}
