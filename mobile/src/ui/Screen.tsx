// The frames screens are built in: a page (pushed, or the root of a tab) and a sheet.
import { router, Stack, useScrollToTop } from "expo-router";
import { HeaderHeightContext } from "expo-router/react-navigation";
import { CloudOff, RefreshCw, X } from "lucide-react-native";
import { type ComponentRef, type ReactNode, type RefObject, createContext, useContext, useLayoutEffect, useRef, useState } from "react";
import { ActivityIndicator, Platform, RefreshControl, ScrollView, type StyleProp, useWindowDimensions, View, type ViewStyle } from "react-native";
import { KeyboardAwareScrollView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { rowTop } from "@/features/home/strip";
import { useShape } from "./useShape";
import { usePageRoot } from "./pageRoot";
import { PhoneMenu } from "./PhoneMenu";
import { WrapRows } from "./List";
import { useRestarting } from "@/state/appUpdate";
import { wake } from "@/state/link";
import { usePrefs } from "@/state/prefs";
import { useApp } from "@/state/store";
import { LINK_BANNER_GRACE_MS, linkBanner } from "@/state/launch";
import { useConnectingFor } from "@/state/useLaunchTiming";
import { BackdropLayer } from "./Backdrop";
import { triggerAccessibilityEscape } from "./backHandler";
import { Glass } from "./Glass";
import { LoadingGrid } from "./LoadingGrid";
import { Tap } from "./Tap";
import { T } from "./Text";
import { radius, slopFor, space, useTheme } from "./theme";

/** Room the floating tab bar needs under the last row of a tab's screen. */
export { TAB_BAR_ROOM } from "./useShape";

/**
 * Says so when the computer can't be reached, with a way to try again. Nothing while in step, and
 * nothing for a connect on launch or a short reconnect: only one that lasts LINK_BANNER_GRACE_MS is
 * said, calmly (src/state/launch.ts). Amber is for a computer that can't be reached, red for a removed phone.
 */
export function LinkBanner({ animate = true }: { animate?: boolean } = {}) {
  const { colors } = useTheme();
  const link = useApp((state) => state.link);
  const synced = useApp((state) => state.synced);
  const name = useApp((state) => state.pairing?.name) ?? "your computer";
  // An update this phone started restarts the computer's Botkins: for its first minutes that is said
  // instead of a failure (src/state/appUpdate.ts), and a tap still tries again.
  const restarting = useRestarting();
  const connectingForMs = useConnectingFor(LINK_BANNER_GRACE_MS);
  const kind = linkBanner({ link, synced, restarting: restarting?.stage === "restarting", connectingForMs });
  if (kind === "none") return null;
  if (kind === "connecting")
    return (
      <Tap
        onPress={() => wake()}
        feel="select"
        sink={0.98}
        accessibilityLabel={"Connecting to " + name + ". Try again"}
        style={{ flexDirection: "row", alignItems: "center", gap: space.md, padding: space.md, paddingLeft: space.lg, borderRadius: radius.md, backgroundColor: colors.sunken }}
      >
        {animate && <ActivityIndicator color={colors.muted} />}
        <T variant="subhead" color="muted" style={{ flex: 1 }} numberOfLines={2}>
          {"Connecting to " + name + "…"}
        </T>
      </Tap>
    );
  if (kind === "restarting")
    return (
      <Tap
        onPress={() => wake()}
        feel="select"
        sink={0.98}
        accessibilityLabel={"Botkins on " + name + " is restarting to update. Try again"}
        style={{ flexDirection: "row", alignItems: "center", gap: space.md, padding: space.md, paddingLeft: space.lg, borderRadius: radius.md, backgroundColor: colors.infoSoft }}
      >
        {animate && <ActivityIndicator color={colors.info} />}
        <T variant="subhead" weight="600" color="info" style={{ flex: 1 }} numberOfLines={2}>
          {"Botkins on " + name + " is restarting to update"}
        </T>
      </Tap>
    );
  const revoked = kind === "revoked";
  return (
    <Tap
      onPress={() => (revoked ? router.push("/settings/desktop") : wake())}
      feel="select"
      sink={0.98}
      style={{ flexDirection: "row", alignItems: "center", gap: space.md, padding: space.md, paddingLeft: space.lg, borderRadius: radius.md, backgroundColor: revoked ? colors.dangerSoft : colors.warningSoft }}
    >
      <CloudOff size={18} color={revoked ? colors.danger : colors.warning} strokeWidth={2.2} />
      <T variant="subhead" weight="600" color={revoked ? "danger" : "warning"} style={{ flex: 1 }} numberOfLines={2}>
        {revoked ? "This phone was removed from " + name : "Can't reach " + name}
      </T>
      <T variant="subhead" weight="600" color={revoked ? "danger" : "warning"}>
        {revoked ? "Fix" : "Retry"}
      </T>
      {!revoked && <RefreshCw size={15} color={colors.warning} strokeWidth={2.4} />}
    </Tap>
  );
}

type CompactHeaderProps = {
  title: ReactNode;
  embedded?: boolean;
  back?: boolean;
  actions?: ReactNode;
  top: number;
  left: number;
  right: number;
};

export function CompactHeader({ title, actions, top, left, right, embedded, back }: CompactHeaderProps) {
  const pushed = usePageRoot();
  const goBack = back ?? pushed;
  // Match the chat's 8-point outer and 4-point inner margins. The title and its controls
  // can wrap as a group in a narrow pane without sacrificing any button's touch target.
  return (
    <View style={{ paddingTop: rowTop(top), paddingBottom: space.xs, paddingLeft: Math.max(0, left - space.sm), paddingRight: Math.max(0, right - space.sm) }}>
      <View style={{ minHeight: 50, flexDirection: "row", alignItems: "center", flexWrap: "wrap" }}>
        <View style={{ flexDirection: "row", alignItems: "center", flexGrow: 1, flexShrink: 1, flexBasis: goBack ? 172 : 128 }}>
          <PhoneMenu swipe={!embedded} back={goBack} />
          <View style={{ flex: 1, minWidth: 0, marginHorizontal: space.xs }}>
            {typeof title === "string" ? <T variant="title2" accessibilityRole="header">{title}</T> : title}
          </View>
        </View>
        {!!actions && <View style={{ flexDirection: "row", alignItems: "center", marginLeft: "auto", gap: space.xs }}>{actions}</View>}
      </View>
    </View>
  );
}

export type PageProps = {
  /** String titles use the native bar on pushed pages and the compact row on tabs. */
  title?: ReactNode;
  /** A line under the title. */
  caption?: string;
  /** Buttons at the right of the title. */
  actions?: ReactNode;
  /** A single navigation row below the native bar, outside the scroller. */
  pinned?: ReactNode;
  /** Start a newly selected list at the top without remounting its controls. */
  viewKey?: string;
  children: ReactNode;
  /** The root screen of a tab: it has no native header, and the tab bar floats over its end. */
  tab?: boolean;
  /** A standalone top-level destination uses the same single row as its tab, with Back. */
  destination?: boolean;
  scroll?: boolean;
  onRefresh?: () => void | Promise<void>;
  refreshing?: boolean;
  /** Text fields in the page stay above the keyboard. */
  keyboard?: boolean;
  contentStyle?: StyleProp<ViewStyle>;
  /** Hides the "can't reach your computer" banner (screens that work without the computer). */
  quietLink?: boolean;
  /** Pinned under the scrolling content. */
  footer?: ReactNode;
  /** Called while the page scrolls, a few times a second at most. */
  onScroll?: () => void;
  /** Recheck visible children after scrolling or a content size change, without a per-frame listener. */
  onViewportChange?: () => void;
  /** Optional ref to the underlying ScrollView for programmatic scrolling. */
  scrollRef?: RefObject<ComponentRef<typeof ScrollView> | null>;
};

export function Page({ title, caption, actions, pinned, viewKey, children, tab, destination, scroll = true, onRefresh, refreshing = false, keyboard, contentStyle, quietLink, footer, onScroll, onViewportChange, scrollRef: externalScrollRef }: PageProps) {
  const { colors } = useTheme();
  const backdrop = usePrefs((prefs) => prefs.backdrop);
  const hasBackdrop = backdrop !== "clean";
  const headerHeight = useContext(HeaderHeightContext) ?? 0;
  const scrollRef = useRef<ComponentRef<typeof ScrollView>>(null);
  useScrollToTop(scrollRef);
  const previousView = useRef(viewKey);
  useLayoutEffect(() => {
    if (previousView.current !== viewKey) scrollRef.current?.scrollTo({ y: 0, animated: false });
    previousView.current = viewKey;
  }, [viewKey]);
  // A tab's root lays itself out beside the side rail (a pushed page gets that room from its stack).
  const shape = useShape();
  const { insets } = shape.viewport;
  const wrap = useContext(WrapRows);
  const pushedTab = usePageRoot();
  const root = tab || destination;
  const compact = root && title && !caption;
  const nativeTitle = !compact && (!tab || pushedTab) && typeof title === "string" ? title : undefined;
  const inlineTitle = nativeTitle === undefined ? title : null;
  const head = !compact && !!(caption || actions || inlineTitle) && (
    <View style={{ flexDirection: "row", alignItems: "flex-end", gap: space.md }}>
      <View style={{ flex: 1, gap: 2 }}>
        {typeof inlineTitle === "string" ? (
          <T variant="display" accessibilityRole="header" numberOfLines={wrap ? 0 : 2}>
            {inlineTitle}
          </T>
        ) : inlineTitle}
        {!!caption && (
          <T variant="subhead" color="muted">
            {caption}
          </T>
        )}
      </View>
      {!!actions && <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingBottom: 3 }}>{actions}</View>}
    </View>
  );
  // A fixed row clears the transparent bar once, instead of insetting the list under it again.
  const top = root ? insets.top : hasBackdrop && Platform.OS === "ios" ? headerHeight : 0;
  const sides = {
    paddingLeft: space.xl + (root ? shape.left : 0),
    paddingRight: space.xl + (root ? shape.right : 0),
  };
  const fixed = compact || pinned ? (
    <>
      {!!compact && <CompactHeader title={title} back={pushedTab || (!!destination && !tab)} actions={actions} top={top} left={sides.paddingLeft} right={sides.paddingRight} />}
      {!!pinned && <View style={{ ...sides, paddingTop: compact ? 0 : top + space.xs, paddingBottom: space.sm }}>{pinned}</View>}
    </>
  ) : null;
  const padding = {
    ...sides,
    paddingTop: fixed ? 0 : (root || !scroll ? top : 0) + space.xs,
    paddingBottom: (tab ? shape.tabRoom : 0) + insets.bottom + space.xxl,
    gap: space.xl,
  };
  const body = (
    <>
      {!!nativeTitle && <Stack.Screen options={{ title: nativeTitle }} />}
      {head}
      {!quietLink && <LinkBanner />}
      {children}
    </>
  );
  const onEscape = () => {
    if (!triggerAccessibilityEscape() && (!tab || pushedTab)) router.replace("/");
    return true;
  };
  if (!scroll)
    return (
      <View onAccessibilityEscape={onEscape} style={{ flex: 1, ...(root ? shape.margins : {}), backgroundColor: hasBackdrop ? "transparent" : colors.canvas }}>
        {hasBackdrop && <BackdropLayer backdrop={backdrop} />}
        {fixed}
        <View style={[{ flex: 1 }, padding, contentStyle]}>{body}</View>
        {footer}
      </View>
    );
  const Scroller = keyboard ? KeyboardAwareScrollView : ScrollView;
  return (
    <View onAccessibilityEscape={onEscape} style={{ flex: 1, ...(root ? shape.margins : {}), backgroundColor: hasBackdrop ? "transparent" : colors.canvas }}>
      {hasBackdrop && <BackdropLayer backdrop={backdrop} />}
      {fixed}
      <Scroller
        ref={
          tab || externalScrollRef || viewKey !== undefined
            ? (view: ComponentRef<typeof ScrollView> | null) => {
                scrollRef.current = view;
                if (externalScrollRef) externalScrollRef.current = view;
              }
            : undefined
        }
        style={{ flex: 1, backgroundColor: "transparent" }}
        contentContainerStyle={[padding, contentStyle]}
        contentInsetAdjustmentBehavior={tab || fixed ? "never" : "automatic"}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="interactive"
        showsVerticalScrollIndicator={false}
        {...(onScroll && { onScroll, scrollEventThrottle: 200, onMomentumScrollEnd: onScroll })}
        {...(onViewportChange && {
          onScrollEndDrag: onViewportChange,
          onMomentumScrollEnd: () => { onScroll?.(); onViewportChange(); },
          onContentSizeChange: onViewportChange,
        })}
        {...(keyboard && { bottomOffset: 24 })}
        refreshControl={onRefresh ? <RefreshControl refreshing={refreshing} onRefresh={() => void onRefresh()} tintColor={colors.muted} /> : undefined}
      >
        {body}
      </Scroller>
      {footer}
    </View>
  );
}

export type SheetProps = {
  title: string;
  children: ReactNode;
  /** The action at the right of the header: "Save", "Create", "Done". */
  action?: string;
  onAction?: () => void;
  actionDisabled?: boolean;
  actionLoading?: boolean;
  /** Called instead of going back when the sheet is closed with the X. */
  onClose?: () => void;
  scroll?: boolean;
  contentStyle?: StyleProp<ViewStyle>;
  footer?: ReactNode;
};

/** In a Duo work page the same body closes its page, not the enclosing navigation stack. */
export const WorkPage = createContext<(() => void) | undefined>(undefined);

/** A screen shown as a sheet: a title, a way out, and one action. */
export function Sheet({ title, children, action, onAction, actionDisabled, actionLoading, onClose, scroll = true, contentStyle, footer }: SheetProps) {
  const { colors, control, type } = useTheme();
  const { fontScale, width: windowWidth } = useWindowDimensions();
  const page = useContext(WorkPage);
  const [measured, setMeasured] = useState(0);
  const width = measured || windowWidth;
  const stacked = !!action && width < type.headline.fontSize * fontScale * 18;
  const backdrop = usePrefs((prefs) => prefs.backdrop);
  const hasBackdrop = backdrop !== "clean";
  const button = control.sheetButton;
  const insets = useSafeAreaInsets();
  const close = onClose ?? page ?? (() => router.canGoBack() ? router.back() : router.replace("/"));
  // The native sheet lays out its direct children itself, so these views must not be flattened away.
  const closeIcon = <X size={18} color={colors.ink2} strokeWidth={2.4} />;
  const header = (
    <View collapsable={false} style={{ minHeight: 60, flexShrink: 0, flexDirection: "row", alignItems: "center", paddingHorizontal: space.lg, gap: space.sm }}>
      {hasBackdrop ? (
        <Tap onPress={close} accessibilityLabel="Close" sink={0.9} hitSlop={slopFor(button)}>
          <Glass interactive style={{ width: button, height: button, borderRadius: button / 2, alignItems: "center", justifyContent: "center", overflow: "hidden" }}>
            {closeIcon}
          </Glass>
        </Tap>
      ) : (
        <Tap onPress={close} accessibilityLabel="Close" sink={0.9} hitSlop={slopFor(button)} style={{ width: button, height: button, borderRadius: button / 2, backgroundColor: colors.sunken, alignItems: "center", justifyContent: "center" }}>
          {closeIcon}
        </Tap>
      )}
      {stacked ? <View style={{ flex: 1 }} /> : <T variant="headline" numberOfLines={2} center style={{ flex: 1, paddingVertical: space.sm }} accessibilityRole="header">
        {title}
      </T>}
      <View style={{ minWidth: button, flexShrink: 1, maxWidth: stacked ? "80%" : "45%", alignItems: "flex-end" }}>
        {!!action &&
          (actionLoading ? (
            <ActivityIndicator color={colors.accent} />
          ) : (
            <Tap onPress={onAction} disabled={actionDisabled} accessibilityLabel={action} hitSlop={slopFor(button)} style={{ minHeight: button, paddingHorizontal: 14, borderRadius: button / 2, backgroundColor: actionDisabled ? colors.sunken : colors.primary, alignItems: "center", justifyContent: "center" }}>
              <T variant="subhead" numberOfLines={1} weight="700" color={actionDisabled ? "muted" : "onPrimary"}>
                {action}
              </T>
            </Tap>
          ))}
      </View>
    </View>
  );
  const padding = { paddingHorizontal: space.xl, paddingTop: space.sm, paddingBottom: page ? space.md : insets.bottom + space.xxl, gap: space.xl };
  return (
    <View
      collapsable={false}
      onLayout={event => setMeasured(Math.round(event.nativeEvent.layout.width))}
      onAccessibilityEscape={() => {
        close();
        return true;
      }}
      style={{ flex: 1, backgroundColor: hasBackdrop ? "transparent" : colors.canvas }}
    >
      {hasBackdrop && <BackdropLayer backdrop={backdrop} />}
      {header}
      {stacked && !scroll && <T variant="headline" numberOfLines={1} style={{ paddingHorizontal: space.xl, paddingBottom: space.sm }} accessibilityRole="header">{title}</T>}
      {scroll ? (
        <KeyboardAwareScrollView style={{ flex: 1, minHeight: 0, backgroundColor: "transparent" }} contentContainerStyle={[padding, contentStyle]} keyboardShouldPersistTaps="handled" keyboardDismissMode="interactive" showsVerticalScrollIndicator={false} bottomOffset={24}>
          {stacked && <T variant="headline" accessibilityRole="header">{title}</T>}
          {children}
        </KeyboardAwareScrollView>
      ) : (
        <View style={[{ flex: 1 }, padding, contentStyle]}>{children}</View>
      )}
      {footer}
    </View>
  );
}

/** A centered LoadingGrid for a screen that is still loading its first data. */
export function Loading({ label, delay }: { label?: string; delay?: number }) {
  return (
    <View style={{ paddingVertical: 56, alignItems: "center", gap: space.md }}>
      <LoadingGrid size={144} label={label || "Loading"} delay={delay} />
      {!!label && (
        <T variant="footnote" color="muted">
          {label}
        </T>
      )}
    </View>
  );
}
