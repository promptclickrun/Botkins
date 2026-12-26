// Pure edge-swipe geometry, decision rules, and per-route native stack gesture policy.
// No React Native imports so Node tests run every rule directly, and worklet helpers run on the UI thread.
// There a default parameter can't read a constant of this file (it is evaluated before the worklet has it,
// and the app crashes), so a worklet fills it in inside its body. tests/worklet-defaults.test.ts checks it.

/** Width in points of the leading and trailing screen-edge navigation zones. */
export const EDGE_SWIPE_ZONE = 20;

export const EDGE_SWIPE = {
  /** Screen-edge zone width reserved for navigation gestures. */
  ZONE: EDGE_SWIPE_ZONE,
  /** Leading strip reserved at touch-down for iOS chat navigation, and for the menu of a main screen. */
  CHAT_ZONE: 44,
  /** react-native-screens checks the current x at recognition. Allow the initial travel on pushed chats only. */
  CHAT_NATIVE_TRAVEL: 24,
  /** Start tracking a chat drag sooner without lowering the distance to commit it. */
  CHAT_ACTIVATE_X: 8,
  /** Inward horizontal travel before a custom edge gesture activates. */
  ACTIVATE_X: 12,
  /** Opposite horizontal travel that immediately fails a directional edge swipe. */
  FAIL_OPPOSITE_X: 10,
  /** Vertical travel that immediately fails horizontal edge gestures so vertical scrolling wins. */
  FAIL_Y: 14,
  /** Minimum inward drag distance to commit an edge navigation or drawer toggle. */
  COMMIT_DISTANCE: 64,
  /** Fraction of screen/panel width that commits a drag on narrow screens. */
  COMMIT_FRACTION: 0.28,
  /** Inward horizontal velocity (pt/s) that commits a flick even below COMMIT_DISTANCE. */
  COMMIT_VELOCITY: 500,
  /** Minimum drag travel required before velocity alone can commit a flick. */
  FLICK_MIN_DISTANCE: 16,
  /** Velocity (pt/s) back the other way at which a drawer that follows the finger returns, however far it came. */
  DRAWER_RETURN_VELOCITY: 300,
  /** Downward drag distance to dismiss a full-screen modal or custom sheet. */
  SHEET_DISMISS_DISTANCE: 84,
  /** Downward velocity (pt/s) that commits a sheet dismiss flick. */
  SHEET_DISMISS_VELOCITY: 600,
  /** Height of the strip at the top of a custom sheet (its header) that drags it down. */
  SHEET_GRAB_HEIGHT: 60,
  /** Margin inside left/right screen edges on Android where the OS owns system back gestures. */
  ANDROID_SYSTEM_EDGE: 24,
  /** Width of Android's inner-edge pane swipe band sitting just inside ANDROID_SYSTEM_EDGE. */
  ANDROID_INTERIOR_BAND_WIDTH: 40,
  /** Horizontal travel before an Android interior pane swipe activates. */
  ANDROID_INTERIOR_ACTIVATE_X: 24,
} as const;

export type EdgeSide = "leading" | "trailing";

export type EdgeSwipeAction =
  | "back"
  | "close-leading-panel"
  | "close-trailing-pane"
  | "open-leading-panel"
  | "open-trailing-pane"
  | "forward"
  | "none";

export type EdgeSwipeContext = {
  platform: "ios" | "android" | "web";
  /** Whether the stack has a previous screen to pop back to. */
  canGoBack: boolean;
  /** Whether the active route is a sheet or modal (dismisses downward, not sideways). */
  isModalOrSheet: boolean;
  /** Whether a leading drawer/panel (such as the Threads drawer) is open on top. */
  leadingPanelOpen: boolean;
  /** Whether the current screen has a leading panel to open when at root or split. */
  hasLeadingPanel: boolean;
  /** Whether a trailing side pane or rail overlay is open. */
  trailingPaneOpen: boolean;
  /** Whether the current screen has a trailing side pane (side pane tabs or agents rail). */
  hasTrailingPane: boolean;
  /** Whether a valid, non-deleted forward history entry exists. */
  canGoForward: boolean;
  /** True when the touch started inside EDGE_SWIPE_ZONE; false for interior swipes. */
  fromEdge: boolean;
};

/**
 * Signed horizontal travel direction (+1 rightward, -1 leftward) for a swipe starting at the
 * leading edge and moving into the screen. Mirrors automatically for RTL.
 */
export function leadingDirection(rtl: boolean): 1 | -1 {
  "worklet";
  return rtl ? -1 : 1;
}

/**
 * Signed horizontal travel direction (-1 leftward, +1 rightward) for a swipe starting at the
 * trailing edge and moving into the screen. Mirrors automatically for RTL.
 */
export function trailingDirection(rtl: boolean): 1 | -1 {
  "worklet";
  return rtl ? 1 : -1;
}

/** Whether screen-space x falls within the leading edge zone (left in LTR, right in RTL). */
export function isInLeadingEdge(x: number, width: number, rtl: boolean, zone?: number): boolean {
  "worklet";
  if (width <= 0) return false;
  const edge = zone ?? EDGE_SWIPE_ZONE;
  return rtl ? x >= width - edge && x <= width : x >= 0 && x <= edge;
}

/** Whether screen-space x falls within the trailing edge zone (right in LTR, left in RTL). */
export function isInTrailingEdge(x: number, width: number, rtl: boolean, zone?: number): boolean {
  "worklet";
  if (width <= 0) return false;
  const edge = zone ?? EDGE_SWIPE_ZONE;
  return rtl ? x >= 0 && x <= edge : x >= width - edge && x <= width;
}

/** Whether screen-space x falls within either the leading or trailing navigation edge zone. */
export function isInEdgeZone(x: number, width: number, zone?: number): boolean {
  "worklet";
  if (width <= 0) return false;
  const edge = zone ?? EDGE_SWIPE_ZONE;
  return x <= edge || x >= width - edge;
}

/**
 * Negative horizontal hitSlop for full-width custom pan views so RNGH natively rejects
 * touches inside the leading and trailing navigation edge zones before activation.
 */
export function edgeSafeHitSlop(zone: number = EDGE_SWIPE_ZONE): { left: number; right: number } {
  return { left: -zone, right: -zone };
}

/**
 * The side rail's width on each logical side (iPhone Duo puts the system bars in a vertical bar on
 * one edge). The window's first points on that side are the rail's, so a full-window edge zone
 * must reach past it to the content's own edge. Zero where there is no rail: a notch's inset on
 * both sides in landscape is not one, and the zone stays at the window's edge.
 */
export function railEdges(
  shape: { rail: "left" | "right" | null; left: number; right: number },
  rtl: boolean,
): { leading: number; trailing: number } {
  const left = shape.rail === "left" ? Math.max(0, shape.left) : 0;
  const right = shape.rail === "right" ? Math.max(0, shape.right) : 0;
  return rtl ? { leading: right, trailing: left } : { leading: left, trailing: right };
}

/**
 * RNGH hitSlop restricting a parent pan detector strictly to the leading or trailing edge zone.
 * Keeps interior touches and button taps completely unaffected. `rail` (railEdges) widens the zone
 * of a full-window detector so it reaches past the side rail on that side.
 */
export function edgeStripHitSlop(
  side: EdgeSide,
  rtl: boolean,
  zone: number = EDGE_SWIPE_ZONE,
  rail: number = 0,
): { left?: number; right?: number; width: number } {
  const onLeft = (side === "leading" && !rtl) || (side === "trailing" && rtl);
  return onLeft ? { left: 0, width: zone + rail } : { right: 0, width: zone + rail };
}

/** Whether an interior swipe starting at screen-space x is clear of both navigation edge zones. */
export function edgeSafeStartsAt(
  x: number,
  width: number,
  rtl: boolean = false,
  leadingZone?: number,
  trailingZone?: number,
): boolean {
  "worklet";
  if (width <= 0) return false;
  const leading = leadingZone ?? EDGE_SWIPE_ZONE;
  const trailing = trailingZone ?? EDGE_SWIPE_ZONE;
  const leftGuard = rtl ? trailing : leading;
  const rightGuard = rtl ? leading : trailing;
  return x >= leftGuard && x <= width - rightGuard;
}

/**
 * RNGH hitSlop for an Android inner-edge pane band sitting just inside Android's system back edge
 * (e.g. [24, 64] on the leading side or [width - 64, width - 24] on the trailing side, mirrored in RTL).
 * Leaves both Android OS back edges AND middle scrollable content completely untouched.
 */
export function androidInnerBandHitSlop(
  side: EdgeSide,
  rtl: boolean,
  edgeInset: number = EDGE_SWIPE.ANDROID_SYSTEM_EDGE,
  bandWidth: number = EDGE_SWIPE.ANDROID_INTERIOR_BAND_WIDTH,
): { left?: number; right?: number; width: number } {
  const onLeft = (side === "leading" && !rtl) || (side === "trailing" && rtl);
  return onLeft ? { left: -edgeInset, width: bandWidth } : { right: -edgeInset, width: bandWidth };
}

/**
 * Whether screen-space x falls inside the Android inner-edge band for the requested logical side,
 * leaving Android's left/right system edges AND the screen's middle content free.
 */
export function isInAndroidInnerBand(
  x: number,
  width: number,
  side: EdgeSide,
  rtl: boolean,
  edgeInset?: number,
  bandWidth?: number,
): boolean {
  "worklet";
  const inset = edgeInset ?? EDGE_SWIPE.ANDROID_SYSTEM_EDGE;
  const band = bandWidth ?? EDGE_SWIPE.ANDROID_INTERIOR_BAND_WIDTH;
  if (width <= (inset + band) * 2) return false;
  const onLeft = (side === "leading" && !rtl) || (side === "trailing" && rtl);
  return onLeft
    ? x >= inset && x <= inset + band
    : x >= width - inset - band && x <= width - inset;
}

/**
 * Whether an Android interior-pane swipe starting at screen-space x is safely inside the screen,
 * leaving both left and right Android system back edges completely untouched.
 */
export function androidInteriorEdgeStart(
  x: number,
  width: number,
  zone?: number,
): boolean {
  "worklet";
  const edge = zone ?? EDGE_SWIPE.ANDROID_SYSTEM_EDGE;
  if (width <= edge * 2) return false;
  return x > edge && x < width - edge;
}

/** Whether releasing a directional edge/drawer drag commits the transition or cancels back. */
export function shouldCommitEdgeSwipe(
  translationX: number,
  velocityX: number,
  direction: 1 | -1,
  spanWidth?: number,
): boolean {
  "worklet";
  const signedDx = translationX * direction;
  const signedVx = velocityX * direction;
  const threshold =
    spanWidth && spanWidth > 0
      ? Math.min(EDGE_SWIPE.COMMIT_DISTANCE, Math.max(40, spanWidth * EDGE_SWIPE.COMMIT_FRACTION))
      : EDGE_SWIPE.COMMIT_DISTANCE;
  return signedDx >= threshold || (signedDx >= EDGE_SWIPE.FLICK_MIN_DISTANCE && signedVx >= EDGE_SWIPE.COMMIT_VELOCITY);
}

/** Whether letting go of a drawer that follows the finger opens it (toward the screen) or shuts it: a push back the other way takes it back. */
export function commitsDrawer(translationX: number, velocityX: number, direction: 1 | -1, spanWidth?: number): boolean {
  "worklet";
  return velocityX * direction > -EDGE_SWIPE.DRAWER_RETURN_VELOCITY && shouldCommitEdgeSwipe(translationX, velocityX, direction, spanWidth);
}

/** Whether releasing a downward drag on a full-screen modal or custom sheet commits dismissal. */
export function shouldDismissSheetDown(translationY: number, velocityY: number): boolean {
  "worklet";
  return (
    translationY >= EDGE_SWIPE.SHEET_DISMISS_DISTANCE ||
    (translationY >= 20 && velocityY >= EDGE_SWIPE.SHEET_DISMISS_VELOCITY)
  );
}

/**
 * Decides which navigation action a leading or trailing swipe triggers for a given screen state.
 * Works in logical leading/trailing coordinates so LTR and RTL share one rule set.
 */
export function decideEdgeSwipe(side: EdgeSide, ctx: EdgeSwipeContext): EdgeSwipeAction {
  if (ctx.platform === "android") {
    // Both left and right edges belong to Android system back. Never compete there.
    if (ctx.fromEdge) return "none";
    if (ctx.isModalOrSheet) return "none";
    if (side === "leading") {
      if (ctx.leadingPanelOpen) return "none";
      if (ctx.trailingPaneOpen) return "close-trailing-pane";
      if (!ctx.canGoBack && ctx.hasLeadingPanel) return "open-leading-panel";
      return "none";
    }
    if (ctx.trailingPaneOpen) return "none";
    if (ctx.leadingPanelOpen) return "close-leading-panel";
    if (ctx.hasTrailingPane) return "open-trailing-pane";
    return "none";
  }

  if (ctx.platform !== "ios") return "none";

  // Open drawers and panes always dismiss before navigating away from the screen.
  if (ctx.leadingPanelOpen) {
    return side === "leading" ? "close-leading-panel" : "none";
  }
  if (ctx.trailingPaneOpen) {
    return "close-trailing-pane";
  }

  // The root host leaves sheets alone. The Inbox chat handles its own leading-edge dismissal.
  if (ctx.isModalOrSheet) return "none";

  if (side === "leading") {
    if (ctx.canGoBack) return "back";
    if (ctx.hasLeadingPanel) return "open-leading-panel";
    return "none";
  }

  // Trailing edge: side pane takes precedence; otherwise return forward if history exists.
  if (ctx.hasTrailingPane) return "open-trailing-pane";
  if (ctx.canGoForward) return "forward";
  return "none";
}

/**
 * Pushed routes that have horizontal gestures, sliders, canvases, carousels, swipe rows, or
 * horizontal scrollable content of their own. Only the edge may trigger interactive back here,
 * even on screens that need the native content recognizer to handle that strip.
 */
export const FULL_SCREEN_SWIPE_EXCLUDED: ReadonlySet<string> = new Set([
  "welcome",
  "chat/[id]",
  "face",
  "main",
  "chats",
  "channels",
  "bots",
  "spaces",
  "market/index",
  "brief",
  "space/panel",
  "space/[id]",
  "frame",
  "workflow/[id]",
  "workflow/edit",
  "routine/edit",
  "projects/[id]/chats",
  "settings/channels/who",
  "profile/computers",
  "profile/devices",
  "settings/appearance",
  "settings/thinking-style",
  "settings/general",
  "settings/voice/reading",
  "settings/voice/dictation",
  "settings/voice/live",
  "settings/usage",
  "settings/desktop",
  "settings/host/[id]",
  "settings/gadget/[id]",
  "bot/[id]/index",
  "work/tasks",
  "work/activity",
  "market/apps",
  "market/agents",
  "market/plugins",
  "market/category/[id]",
  "artifacts/index",
  "artifacts/view",
  "artifacts/gallery",
  "chat/files",
  "chat/worker",
  "wiki/page",
  "models/[id]",
  "models/index",
  "remote",
  "pair/scan",
  "open/bot/[id]",
  "open/chat/[id]",
  "open/answer",
  "open/usage",
  "open/mission",
  "open/panel",
]);

/** Routes that disable stack back gestures entirely (root entry or transient redirects). */
export const GESTURE_DISABLED_ROUTES: ReadonlySet<string> = new Set([
  "face",
  "welcome",
  "remote",
  "open/bot/[id]",
  "open/chat/[id]",
  "open/answer",
  "open/usage",
  "open/mission",
  "open/panel",
  // Bot Studio keeps an unsaved look: only its own buttons and Android's Back leave it.
  "bot/[id]/look",
]);

/**
 * Whether a pushed screen has no horizontal content of its own and can enable
 * react-native-screens full-screen interactive pop gesture.
 */
export function allowsFullScreenSwipe(routeName: string, isSheetOrModal: boolean = false): boolean {
  if (isSheetOrModal) return false;
  if (GESTURE_DISABLED_ROUTES.has(routeName)) return false;
  return !FULL_SCREEN_SWIPE_EXCLUDED.has(routeName);
}

export type StackSwipeOptions = {
  gestureEnabled: boolean;
  fullScreenGestureEnabled: boolean;
  gestureResponseDistance?: { end: number };
  keyboardHandlingEnabled: boolean;
  animation: "default" | "fade";
  /** Required by react-native-screens with animation: "fade" so iOS interactive edge swipe stays finger-following. */
  animationMatchesGesture?: boolean;
};

/**
 * Computes native-stack gesture and motion options for a pushed route. `leadingRail` (railEdges)
 * is the side rail's width on the leading side: the stack measures its strip from the window's
 * edge, so the strip reaches past the rail to the page's own edge.
 */
export function screenSwipeOptions(
  routeName: string,
  opts: { reduceMotion: boolean; isSheetOrModal?: boolean; isIOS?: boolean; leadingRail?: number } = { reduceMotion: false },
): StackSwipeOptions {
  const isSheetOrModal = opts.isSheetOrModal ?? false;
  const isIOS = opts.isIOS ?? true;
  const gestureEnabled = !GESTURE_DISABLED_ROUTES.has(routeName);
  // On iOS 26+ a transcript can win over the old edge recognizer. Restrict the native
  // content pop to the leading strip so message swipes, bot rows and sliders still work.
  const chat = routeName === "chat/[id]" || routeName === "main" || routeName === "chat/worker";
  const edgeOnly = isIOS && !isSheetOrModal && (chat ||
    (routeName.startsWith("settings/") && FULL_SCREEN_SWIPE_EXCLUDED.has(routeName)));
  const end = (opts.leadingRail ?? 0) + (chat ? EDGE_SWIPE.CHAT_ZONE + EDGE_SWIPE.CHAT_NATIVE_TRAVEL : EDGE_SWIPE_ZONE);
  return {
    gestureEnabled,
    fullScreenGestureEnabled: edgeOnly || (isIOS && allowsFullScreenSwipe(routeName, isSheetOrModal)),
    ...(edgeOnly && { gestureResponseDistance: { end } }),
    keyboardHandlingEnabled: true,
    animation: opts.reduceMotion ? "fade" : "default",
    ...(opts.reduceMotion ? { animationMatchesGesture: true } : {}),
  };
}
