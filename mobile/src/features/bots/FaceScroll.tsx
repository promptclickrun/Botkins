// What fills a Face page (features/face/FacePage.tsx): a scroller the page has a handle on,
// which draws every group in it as plain hairline rows (PlainRows), and a section under a heading.
import { ChevronRight } from "lucide-react-native";
import { Children, isValidElement, type ReactNode, type RefObject, useLayoutEffect, useRef } from "react";
import { RefreshControl, View, type ViewInstance } from "react-native";
import { KeyboardAwareScrollView, type KeyboardAwareScrollViewRef } from "react-native-keyboard-controller";
import { useFaceType } from "@/features/face/tokens";
import { FaceViewport, Group, LinkBanner, PlainRows, space, T, Tap, useShape, useTheme } from "@/ui";

/** Where a Face page's own content starts and ends, the same as `FacePage` gives its own scroller. */
export function useFaceInsets() {
  const shape = useShape();
  return { paddingLeft: space.xl + shape.left, paddingRight: space.xl + shape.right, paddingBottom: shape.viewport.insets.bottom + space.xxl };
}

type Props = {
  children: ReactNode;
  scrollRef?: RefObject<KeyboardAwareScrollViewRef | null>;
  /** A control that stays above the scrolling content. */
  pinned?: ReactNode;
  /** A newly chosen list starts at the top. */
  viewKey?: string;
  /** Extra room at the end, for a control that floats over it. */
  room?: number;
  refreshing?: boolean;
  onRefresh?: () => void;
  /** Called when scrolling settles or the content changes size, never once a frame. */
  onViewportChange?: () => void;
};

/** The scroller for a page opened with `FacePage scroll={false}`. */
export function FaceScroll({ children, scrollRef, pinned, viewKey, room = 0, refreshing = false, onRefresh, onViewportChange }: Props) {
  const { colors } = useTheme();
  const { paddingBottom, ...sides } = useFaceInsets();
  const own = useRef<KeyboardAwareScrollViewRef>(null);
  const shown = useRef(viewKey);
  useLayoutEffect(() => {
    if (shown.current !== viewKey) own.current?.scrollTo({ y: 0, animated: false });
    shown.current = viewKey;
  }, [viewKey]);
  return (
    <PlainRows.Provider value>
      {!!pinned && <View style={{ ...sides, paddingBottom: space.sm }}>{pinned}</View>}
      {/* What animates inside rests once it is scrolled away (faceMotion.tsx). */}
      <FaceViewport frame={(scrollRef ?? own) as unknown as RefObject<ViewInstance | null>}>{(seen) => {
        const moved = () => {
          onViewportChange?.();
          seen.onScroll();
        };
        return (
          <KeyboardAwareScrollView ref={scrollRef ?? own} style={{ flex: 1 }} bottomOffset={24} keyboardShouldPersistTaps="handled" keyboardDismissMode="interactive"
            contentInsetAdjustmentBehavior="never" showsVerticalScrollIndicator={false}
            contentContainerStyle={{ ...sides, paddingTop: space.sm, paddingBottom: paddingBottom + room, gap: space.xl }}
            onScrollEndDrag={moved} onMomentumScrollEnd={moved} onContentSizeChange={moved} onLayout={seen.onLayout}
            refreshControl={onRefresh ? <RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={colors.muted} /> : undefined}>
            <LinkBanner />
            {children}
          </KeyboardAwareScrollView>
        );
      }}</FaceViewport>
    </PlainRows.Provider>
  );
}

/** Rows with a hairline between them under a heading. A heading that opens the whole group has its count and a chevron. */
export function FaceSection({ title, count, onOpen, children }: { title?: string; count?: number; onOpen?: () => void; children?: ReactNode }) {
  const { colors } = useTheme();
  const { fontFamily, fontWeight } = useFaceType().display;
  const rows = Children.toArray(children).filter(isValidElement);
  // With no way to open it, a group without rows says nothing.
  if (!rows.length && !onOpen) return null;
  const heading = !!title && (
    <View style={{ minHeight: 48, flexDirection: "row", alignItems: "center", gap: space.sm }}>
      <T variant="title3" accessibilityRole={onOpen ? undefined : "header"} style={{ flexShrink: 1, fontFamily, fontWeight }}>{title}</T>
      {count !== undefined && <T variant="subhead" color="muted">{String(count)}</T>}
      <View style={{ flex: 1 }} />
      {!!onOpen && <ChevronRight size={20} color={colors.muted} strokeWidth={2.2} />}
    </View>
  );
  return (
    <View>
      {onOpen ? (
        <Tap onPress={onOpen} feel="select" sink={1} hitSlop={0} accessibilityRole="button" accessibilityLabel={title + (count === undefined ? "" : ", " + count)} accessibilityHint="Opens all of them">{heading}</Tap>
      ) : heading}
      {rows.length > 0 && <Group flat>{rows}</Group>}
    </View>
  );
}
