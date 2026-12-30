// A Face page: the header (FaceHeader in @/ui) with Back or the Face menu, and the content under it.
// Its route draws no header of its own (`headerShown: false` in src/app/_layout.tsx, as
// `destination` there does).
import { type ReactNode, type RefObject, useRef } from "react";
import { View, type ViewInstance } from "react-native";
import { KeyboardAwareScrollView } from "react-native-keyboard-controller";
import { usePrefs } from "@/state/prefs";
import { BackdropLayer, FaceHeader, FaceViewport, LinkBanner, space, triggerAccessibilityEscape, useShape, useTheme } from "@/ui";
import type { FaceAction } from "./faceBar";
import { FaceMenuButton } from "./FaceMenuButton";
import { goFaceHome } from "./navigation";

export { leaveFacePage } from "./navigation";

export type FacePageProps = {
  title: string;
  /** The title is a name: it stays on one line and shrinks, where other titles wrap. */
  fitTitle?: boolean;
  glassMenu?: boolean;
  /**
   * What the leading button does. Back by default: to the page before, or to Home when a link opened
   * the app here. A function replaces that (to leave a draft, say). `false` shows the menu instead,
   * as every main screen does.
   */
  back?: boolean | (() => void);
  /** The page's own color as #rrggbb, such as a bot's or a channel Lead's. The theme's accent without one. */
  accent?: string;
  /** Buttons at the end of the title row, 44 points or more each. */
  actions?: ReactNode;
  /** The same actions, supplied together to the focused screen's single native control bar. */
  toolbar?: readonly FaceAction[];
  /** `false` for a page with a list of its own: `children` then fill the room under the title. */
  scroll?: boolean;
  children: ReactNode;
};

export function FacePage({ title, fitTitle, glassMenu, back = true, accent, actions, toolbar, scroll = true, children }: FacePageProps) {
  const { colors } = useTheme();
  const backdrop = usePrefs((prefs) => prefs.backdrop);
  const hasBackdrop = backdrop !== "clean";
  const shape = useShape();
  const { insets } = shape.viewport;
  const scroller = useRef<ViewInstance>(null);
  const escape = () => {
    if (!triggerAccessibilityEscape()) goFaceHome();
    return true;
  };
  const left = space.xl + shape.left;
  const right = space.xl + shape.right;
  const header = (leading?: ReactNode, moved = false) => moved && !title
    ? <View style={{ height: insets.top }} />
    : <FaceHeader title={title || undefined} fitTitle={fitTitle} accent={accent} actions={moved ? undefined : actions}
        top={insets.top} left={left} right={right} back={back} leading={leading} />;
  return (
    <View onAccessibilityEscape={escape} style={{ flex: 1, ...shape.margins, backgroundColor: hasBackdrop ? "transparent" : colors.canvas }}>
      {hasBackdrop && <BackdropLayer backdrop={backdrop} />}
      {back === false
        ? <FaceMenuButton variant={glassMenu ? "glass" : "soft"} toolbar={toolbar} preferRail={!title} header={header} />
        : header()}
      {scroll ? (
        // What animates inside rests once it is scrolled away (faceMotion.tsx).
        <FaceViewport frame={scroller}>{(seen) => (
          <KeyboardAwareScrollView ref={scroller as unknown as RefObject<never>} style={{ flex: 1 }} keyboardShouldPersistTaps="handled" keyboardDismissMode="interactive" contentInsetAdjustmentBehavior="never"
            onScrollEndDrag={seen.onScroll} onMomentumScrollEnd={seen.onScroll} onContentSizeChange={seen.onContentSizeChange} onLayout={seen.onLayout}
            contentContainerStyle={{ paddingTop: space.sm, paddingBottom: insets.bottom + space.xxl, paddingLeft: left, paddingRight: right, gap: space.xl }}>
            <LinkBanner />
            {children}
          </KeyboardAwareScrollView>
        )}</FaceViewport>
      ) : <View style={{ flex: 1 }}>{children}</View>}
    </View>
  );
}
