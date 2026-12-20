// Unit tests for edge-swipe navigation decisions, RTL mirroring, full-screen swipe policy,
// Safari-style forward history (clearing + deleted-item protection), Android unified back priority,
// and static configuration invariants (predictive back, Reduce Motion, accessibilityEscape).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  initialForwardHistoryState,
  isNonForwardableRoute,
  type NavStackSnapshot,
  reduceForwardHistory,
  resolveValidForward,
  routeToForwardEntry,
  snapshotFromRootState,
} from "../src/state/forwardHistoryLogic";
import { createBackRegistry } from "../src/ui/backPriority";
import {
  allowsFullScreenSwipe,
  androidInnerBandHitSlop,
  androidInteriorEdgeStart,
  decideEdgeSwipe,
  EDGE_SWIPE,
  EDGE_SWIPE_ZONE,
  type EdgeSwipeContext,
  edgeSafeHitSlop,
  edgeSafeStartsAt,
  edgeStripHitSlop,
  isInAndroidInnerBand,
  isInEdgeZone,
  isInLeadingEdge,
  isInTrailingEdge,
  leadingDirection,
  railEdges,
  screenSwipeOptions,
  shouldCommitEdgeSwipe,
  shouldDismissSheetDown,
  trailingDirection,
} from "../src/ui/edgeSwipe";

const BASE_IOS: EdgeSwipeContext = {
  platform: "ios",
  canGoBack: false,
  isModalOrSheet: false,
  leadingPanelOpen: false,
  hasLeadingPanel: false,
  trailingPaneOpen: false,
  hasTrailingPane: false,
  canGoForward: false,
  fromEdge: true,
};

test("decideEdgeSwipe: iOS leading edge pops pushed screens or opens root leading drawer", () => {
  // Pushed screen -> native back pop.
  assert.equal(decideEdgeSwipe("leading", { ...BASE_IOS, canGoBack: true }), "back");
  // Pushed screen even if root had a leading panel -> still pops back first.
  assert.equal(decideEdgeSwipe("leading", { ...BASE_IOS, canGoBack: true, hasLeadingPanel: true }), "back");
  // Root screen with Threads drawer -> opens leading panel.
  assert.equal(decideEdgeSwipe("leading", { ...BASE_IOS, canGoBack: false, hasLeadingPanel: true }), "open-leading-panel");
  // Root screen without leading panel (Spaces, Work, Market, All) -> nothing.
  assert.equal(decideEdgeSwipe("leading", { ...BASE_IOS, canGoBack: false, hasLeadingPanel: false }), "none");
  // Modal or sheet -> horizontal edge swipe does nothing (dismisses downward).
  assert.equal(decideEdgeSwipe("leading", { ...BASE_IOS, canGoBack: true, isModalOrSheet: true }), "none");
});

test("decideEdgeSwipe: iOS trailing edge opens trailing side pane first, else Safari-style forward", () => {
  // Chat with side pane -> opens trailing pane even when forward history also exists.
  assert.equal(
    decideEdgeSwipe("trailing", { ...BASE_IOS, hasTrailingPane: true, canGoForward: true }),
    "open-trailing-pane",
  );
  // Screen without side pane and valid forward history -> goes forward.
  assert.equal(
    decideEdgeSwipe("trailing", { ...BASE_IOS, hasTrailingPane: false, canGoForward: true }),
    "forward",
  );
  // Screen without side pane and no forward history -> nothing.
  assert.equal(decideEdgeSwipe("trailing", BASE_IOS), "none");
  // Modal or sheet -> trailing edge does nothing.
  assert.equal(
    decideEdgeSwipe("trailing", { ...BASE_IOS, hasTrailingPane: true, canGoForward: true, isModalOrSheet: true }),
    "none",
  );
});

test("decideEdgeSwipe: open drawer or pane closes before leaving screen", () => {
  // Open leading drawer: back/leading swipe closes it instead of popping; trailing is suppressed.
  assert.equal(
    decideEdgeSwipe("leading", { ...BASE_IOS, canGoBack: true, leadingPanelOpen: true }),
    "close-leading-panel",
  );
  assert.equal(
    decideEdgeSwipe("trailing", { ...BASE_IOS, leadingPanelOpen: true, canGoForward: true }),
    "none",
  );
  // Open trailing pane: both back gesture (leading) and swipe toward its own edge (trailing) close it first.
  assert.equal(
    decideEdgeSwipe("leading", { ...BASE_IOS, canGoBack: true, trailingPaneOpen: true }),
    "close-trailing-pane",
  );
  assert.equal(
    decideEdgeSwipe("trailing", { ...BASE_IOS, trailingPaneOpen: true }),
    "close-trailing-pane",
  );
});

test("decideEdgeSwipe: Android never fights system edges and uses interior swipes for panes", () => {
  const androidEdge: EdgeSwipeContext = {
    ...BASE_IOS,
    platform: "android",
    canGoBack: true,
    hasLeadingPanel: true,
    hasTrailingPane: true,
    canGoForward: true,
    fromEdge: true,
  };
  assert.equal(decideEdgeSwipe("leading", androidEdge), "none");
  assert.equal(decideEdgeSwipe("trailing", androidEdge), "none");

  // Interior swipes (outside system edges) open root leading panel or trailing pane.
  assert.equal(
    decideEdgeSwipe("leading", { ...androidEdge, canGoBack: false, fromEdge: false }),
    "open-leading-panel",
  );
  assert.equal(
    decideEdgeSwipe("trailing", { ...androidEdge, fromEdge: false }),
    "open-trailing-pane",
  );
  // Interior swipes on pushed screen do not open root drawer, and do not trigger iOS forward swipe.
  assert.equal(
    decideEdgeSwipe("leading", { ...androidEdge, canGoBack: true, fromEdge: false }),
    "none",
  );
  assert.equal(
    decideEdgeSwipe("trailing", { ...androidEdge, hasTrailingPane: false, canGoForward: true, fromEdge: false }),
    "none",
  );
});

test("edge geometry, hitSlop, commit math, and Android interior band mirror cleanly for RTL", () => {
  const w = 390;
  assert.equal(EDGE_SWIPE_ZONE, 20);
  assert.deepEqual(edgeSafeHitSlop(), { left: -20, right: -20 });

  // LTR edges and strip hitSlop.
  assert.equal(isInLeadingEdge(0, w, false), true);
  assert.equal(isInLeadingEdge(20, w, false), true);
  assert.equal(isInLeadingEdge(21, w, false), false);
  assert.equal(isInTrailingEdge(370, w, false), true);
  assert.equal(isInTrailingEdge(369, w, false), false);
  assert.deepEqual(edgeStripHitSlop("leading", false), { left: 0, width: 20 });
  assert.deepEqual(edgeStripHitSlop("trailing", false), { right: 0, width: 20 });

  // RTL mirrors leading <-> trailing edges and directions.
  assert.equal(isInLeadingEdge(380, w, true), true);
  assert.equal(isInLeadingEdge(10, w, true), false);
  assert.equal(isInTrailingEdge(10, w, true), true);
  assert.equal(isInTrailingEdge(380, w, true), false);
  assert.deepEqual(edgeStripHitSlop("leading", true), { right: 0, width: 20 });
  assert.deepEqual(edgeStripHitSlop("trailing", true), { left: 0, width: 20 });

  assert.equal(leadingDirection(false), 1);
  assert.equal(leadingDirection(true), -1);
  assert.equal(trailingDirection(false), -1);
  assert.equal(trailingDirection(true), 1);

  assert.equal(isInEdgeZone(19, w), true);
  assert.equal(isInEdgeZone(371, w), true);
  assert.equal(isInEdgeZone(120, w), false);
  assert.equal(edgeSafeStartsAt(20, w, false), true);
  assert.equal(edgeSafeStartsAt(19, w, false), false);
  assert.equal(edgeSafeStartsAt(371, w, false), false);

  // Android interior start excludes both 24pt system back edges; inner bands sit at [24, 64] / [w-64, w-24].
  assert.equal(androidInteriorEdgeStart(12, w), false);
  assert.equal(androidInteriorEdgeStart(378, w), false);
  assert.equal(androidInteriorEdgeStart(60, w), true);

  assert.deepEqual(androidInnerBandHitSlop("leading", false), { left: -24, width: 40 });
  assert.deepEqual(androidInnerBandHitSlop("trailing", false), { right: -24, width: 40 });
  assert.deepEqual(androidInnerBandHitSlop("leading", true), { right: -24, width: 40 });
  assert.deepEqual(androidInnerBandHitSlop("trailing", true), { left: -24, width: 40 });
  assert.equal(isInAndroidInnerBand(12, w, "leading", false), false, "OS left back edge stays free");
  assert.equal(isInAndroidInnerBand(40, w, "leading", false), true, "inside leading inner band");
  assert.equal(isInAndroidInnerBand(180, w, "leading", false), false, "middle content stays free");
  assert.equal(isInAndroidInnerBand(340, w, "trailing", false), true, "inside trailing inner band");
  assert.equal(isInAndroidInnerBand(378, w, "trailing", false), false, "OS right back edge stays free");
  assert.equal(isInAndroidInnerBand(340, w, "leading", true), true, "RTL leading band mirrors to right");
  assert.equal(isInAndroidInnerBand(40, w, "trailing", true), true, "RTL trailing band mirrors to left");

  // Commit on distance OR speed (and cancel midway on short slow drag or opposite direction).
  assert.equal(shouldCommitEdgeSwipe(70, 0, 1, w), true);
  assert.equal(shouldCommitEdgeSwipe(24, 600, 1, w), true);
  assert.equal(shouldCommitEdgeSwipe(30, 120, 1, w), false);
  assert.equal(shouldCommitEdgeSwipe(-80, -800, 1, w), false);
  // RTL leading swipe moves leftward (negative dx / vx with direction -1).
  assert.equal(shouldCommitEdgeSwipe(-70, 0, -1, w), true);
  assert.equal(shouldCommitEdgeSwipe(-24, -600, -1, w), true);
  assert.equal(shouldCommitEdgeSwipe(70, 800, -1, w), false);

  // Sheet downward dismissal commits on distance or downward flick.
  assert.equal(shouldDismissSheetDown(EDGE_SWIPE.SHEET_DISMISS_DISTANCE, 0), true);
  assert.equal(shouldDismissSheetDown(28, EDGE_SWIPE.SHEET_DISMISS_VELOCITY), true);
  assert.equal(shouldDismissSheetDown(40, 100), false);
  assert.equal(shouldDismissSheetDown(-100, -900), false);
});

test("native back stays edge-only around horizontal content and honors Reduce Motion", () => {
  // Screens WITH horizontal gestures/scrollers/sliders must stay edge-only.
  for (const horizontalRoute of [
    "chat/[id]",
    "main",
    "place/[id]",
    "workflow/[id]",
    "projects/[id]/chats",
    "settings/channels/who",
    "profile/computers",
    "profile/devices",
    "settings/appearance",
    "settings/thinking-style",
    "settings/general",
    "settings/voice/reading",
    "settings/gadget/[id]",
    "artifacts/gallery",
    "space/panel",
    "remote",
  ]) {
    assert.equal(allowsFullScreenSwipe(horizontalRoute), false, `${horizontalRoute} should not use full-screen swipe`);
  }

  // Pure vertical screens can use full-screen swipe on iOS.
  for (const verticalRoute of [
    "settings/index",
    "settings/notifications",
    "settings/about",
    "projects/index",
    "projects/[id]/index",
    "bot/[id]/proactive",
    "wiki/index",
  ]) {
    assert.equal(allowsFullScreenSwipe(verticalRoute), true, `${verticalRoute} should allow full-screen swipe`);
    assert.equal(allowsFullScreenSwipe(verticalRoute, true), false, "sheets never use horizontal full-screen swipe");
  }

  const normal = screenSwipeOptions("settings/index", { reduceMotion: false, isIOS: true });
  assert.deepEqual(normal, {
    gestureEnabled: true,
    fullScreenGestureEnabled: true,
    keyboardHandlingEnabled: true,
    animation: "default",
  });

  for (const route of ["chat/[id]", "main", "chat/worker"]) {
    const pushed = screenSwipeOptions(route, { reduceMotion: false, isIOS: true });
    assert.equal(pushed.gestureEnabled, true);
    assert.equal(pushed.fullScreenGestureEnabled, true, "enable the native content pop recognizer");
    assert.deepEqual(pushed.gestureResponseDistance, { end: 44 + 24 }, "UIKit measures after the drag begins, not at touch-down");
    assert.equal(screenSwipeOptions(route, { reduceMotion: false, isIOS: false }).fullScreenGestureEnabled, false);
    assert.equal(screenSwipeOptions(route, { reduceMotion: false, isSheetOrModal: true }).fullScreenGestureEnabled, false);
  }
  const reduced = screenSwipeOptions("chat/[id]", { reduceMotion: true, isIOS: true });
  assert.deepEqual(reduced, {
    gestureEnabled: true,
    fullScreenGestureEnabled: true,
    gestureResponseDistance: { end: 68 },
    keyboardHandlingEnabled: true,
    animation: "fade",
    animationMatchesGesture: true,
  });

  const android = screenSwipeOptions("settings/index", { reduceMotion: false, isIOS: false });
  assert.equal(android.fullScreenGestureEnabled, false);
  for (const name of ["settings/appearance", "settings/thinking-style", "settings/general"]) {
    const sliderPage = screenSwipeOptions(name, { reduceMotion: false, isIOS: true });
    assert.equal(sliderPage.fullScreenGestureEnabled, true);
    assert.equal(sliderPage.gestureResponseDistance?.end, EDGE_SWIPE_ZONE);
  }
});

test("iPhone Duo: the edge zones reach past the side rail, on its side only", () => {
  // The opened Duo's rail takes the window's first 84 points; a notch in landscape is on both sides and is no rail.
  const duo = { rail: "left" as const, left: 84, right: 0 };
  assert.deepEqual(railEdges(duo, false), { leading: 84, trailing: 0 });
  assert.deepEqual(railEdges({ rail: "right", left: 0, right: 84 }, false), { leading: 0, trailing: 84 });
  assert.deepEqual(railEdges(duo, true), { leading: 0, trailing: 84 }, "RTL: a left rail is on the trailing side");
  assert.deepEqual(railEdges({ rail: null, left: 59, right: 59 }, false), { leading: 0, trailing: 0 });

  assert.deepEqual(edgeStripHitSlop("leading", false, EDGE_SWIPE_ZONE, 84), { left: 0, width: 104 });
  assert.deepEqual(edgeStripHitSlop("trailing", true, EDGE_SWIPE_ZONE, 84), { left: 0, width: 104 });
  assert.deepEqual(edgeStripHitSlop("trailing", false, EDGE_SWIPE_ZONE, 0), { right: 0, width: 20 });

  // Back in a pushed chat starts on the page's own edge, not under the rail.
  const chat = screenSwipeOptions("chat/[id]", { reduceMotion: false, isIOS: true, leadingRail: 84 });
  assert.deepEqual(chat.gestureResponseDistance, { end: 84 + 68 });
  assert.equal(screenSwipeOptions("settings/index", { reduceMotion: false, isIOS: true, leadingRail: 84 }).gestureResponseDistance, undefined, "a full-screen swipe needs no strip");
});

test("forward history records pops, navigates forward, clears on new navigation or tab switch, and never revives deleted items", () => {
  const tabs = (activeTab = "index"): NavStackSnapshot => ({
    routes: [{ key: "tabs-1", name: "(tabs)" }],
    activeTab,
  });
  const push = (
    base: NavStackSnapshot,
    route: { key: string; name: string; params?: Record<string, unknown> },
  ): NavStackSnapshot => ({
    routes: [...base.routes, route],
    activeTab: base.activeTab,
  });

  let state = initialForwardHistoryState();
  const s0 = tabs("chats");
  const s1 = push(s0, { key: "chat-a", name: "chat/[id]", params: { id: "c1" } });
  const s2 = push(s1, { key: "bot-a", name: "bot/[id]/index", params: { id: "b1" } });

  state = reduceForwardHistory(state, s0);
  state = reduceForwardHistory(state, s1);
  state = reduceForwardHistory(state, s2);
  assert.equal(state.stack.length, 0);

  // Back from bot -> chat pushes bot onto forward stack.
  state = reduceForwardHistory(state, s1);
  assert.equal(state.stack.length, 1);
  assert.equal(state.stack[0]?.href, "/bot/b1");
  assert.deepEqual(state.stack[0]?.entity, { kind: "bot", id: "b1" });

  // Back from chat -> tabs pushes chat on top of forward stack.
  state = reduceForwardHistory(state, s0);
  assert.equal(state.stack.length, 2);
  assert.equal(state.stack[1]?.href, "/chat/c1");
  assert.deepEqual(state.stack[1]?.entity, { kind: "chat", id: "c1" });

  // Opening and closing a drawer or sheet does NOT clear or pollute forward history.
  const sDrawer = push(s0, { key: "drawer-1", name: "drawer" });
  state = reduceForwardHistory(state, sDrawer);
  assert.equal(state.stack.length, 2);
  state = reduceForwardHistory(state, s0);
  assert.equal(state.stack.length, 2);

  // Going forward to /chat/c1 consumes /chat/c1 and preserves /bot/b1 beneath it.
  state = { ...state, pendingHref: "/chat/c1" };
  state = reduceForwardHistory(state, push(s0, { key: "chat-a-2", name: "chat/[id]", params: { id: "c1" } }));
  assert.equal(state.stack.length, 1);
  assert.equal(state.stack[0]?.href, "/bot/b1");
  assert.equal(state.pendingHref, null);

  // Any new navigation clears forward history.
  state = reduceForwardHistory(
    state,
    push(state.lastNav!, { key: "settings-1", name: "settings/index" }),
  );
  assert.equal(state.stack.length, 0);

  // Tab switch clears forward history.
  state = reduceForwardHistory(state, s0);
  assert.equal(state.stack.length, 2);
  state = reduceForwardHistory(state, tabs("work"));
  assert.equal(state.stack.length, 0);

  // Deleted items are skipped and never revived.
  const entries = [
    routeToForwardEntry({ name: "bot/[id]/index", params: { id: "b-alive" } })!,
    routeToForwardEntry({ name: "chat/[id]", params: { id: "c-deleted" } })!,
  ];
  const resolved = resolveValidForward(entries, (entity) => entity.id !== "c-deleted");
  assert.equal(resolved.entry?.href, "/bot/b-alive");
  assert.equal(resolved.remaining.length, 1);

  const allDeleted = resolveValidForward(entries, () => false);
  assert.equal(allDeleted.entry, null);
  assert.equal(allDeleted.remaining.length, 0);

  // Sheets, modals, drawer, and open/* redirects never enter forward history.
  for (const excluded of ["drawer", "chat/pane", "chat/message", "search", "pair/scan", "open/chat/[id]"]) {
    assert.equal(isNonForwardableRoute(excluded), true);
    assert.equal(routeToForwardEntry({ name: excluded, params: { id: "1" } }), null);
  }
});

test("Inbox chat sheets preserve the existing forward entry on push and pop, while regular chats are recorded", () => {
  const tabs = { key: "root", name: "(tabs)" };
  const chat = { key: "c", name: "chat/[id]", params: { id: "prev" } };
  const sheet = { key: "s", name: "chat/[id]", params: { id: "a", sheet: "1", at: "7" } };
  const root = { routes: [tabs] };
  let history = reduceForwardHistory(initialForwardHistoryState(), { routes: [tabs, chat] });
  history = reduceForwardHistory(history, root);
  assert.deepEqual(history.stack.map(entry => entry.href), ["/chat/prev"]);
  history = reduceForwardHistory(history, { routes: [tabs, sheet] });
  assert.deepEqual(history.stack.map(entry => entry.href), ["/chat/prev"]);
  history = reduceForwardHistory(history, root);
  assert.deepEqual(history.stack.map(entry => entry.href), ["/chat/prev"]);
  assert.equal(routeToForwardEntry(sheet), null);
  assert.equal(isNonForwardableRoute(chat.name, { sheet: "0" }), false);
  assert.equal(isNonForwardableRoute("projects/[id]/index", { sheet: "1" }), false);
  assert.equal(reduceForwardHistory(history, { routes: [tabs, chat] }).stack.length, 0);
});

test("snapshotFromRootState unwraps Expo Router __root container, slices to active index, and tracks activeTab", () => {
  const wrappedRoot = {
    index: 0,
    routes: [
      {
        key: "__root-1",
        name: "__root",
        state: {
          index: 1,
          routes: [
            {
              key: "tabs-1",
              name: "(tabs)",
              state: {
                index: 1,
                routes: [
                  { key: "t-index", name: "index" },
                  { key: "t-chats", name: "chats" },
                ],
              },
            },
            { key: "chat-1", name: "chat/[id]", params: { id: "c42" } },
            // Unfocused preloaded/stale route above `index` must be sliced out.
            { key: "stale-2", name: "settings/index" },
          ],
        },
      },
    ],
  };

  const snap1 = snapshotFromRootState(wrappedRoot);
  assert.deepEqual(snap1, {
    routes: [
      { key: "tabs-1", name: "(tabs)", params: undefined },
      { key: "chat-1", name: "chat/[id]", params: { id: "c42" } },
    ],
    activeTab: "chats",
  });

  // Pop back to `(tabs)` inside `__root` records `/chat/c42` in forward history.
  const wrappedAfterPop = {
    index: 0,
    routes: [
      {
        key: "__root-1",
        name: "__root",
        state: {
          index: 0,
          routes: [
            {
              key: "tabs-1",
              name: "(tabs)",
              state: {
                index: 1,
                routes: [
                  { key: "t-index", name: "index" },
                  { key: "t-chats", name: "chats" },
                ],
              },
            },
          ],
        },
      },
    ],
  };
  let fh = initialForwardHistoryState();
  fh = reduceForwardHistory(fh, snap1!);
  fh = reduceForwardHistory(fh, snapshotFromRootState(wrappedAfterPop)!);
  assert.equal(fh.stack.length, 1);
  assert.equal(fh.stack[0]?.href, "/chat/c42");

  // Switching tab inside `__root -> (tabs)` clears forward history.
  const wrappedTabSwitch = {
    index: 0,
    routes: [
      {
        key: "__root-1",
        name: "__root",
        state: {
          index: 0,
          routes: [
            {
              key: "tabs-1",
              name: "(tabs)",
              state: {
                index: 0,
                routes: [
                  { key: "t-index", name: "index" },
                  { key: "t-chats", name: "chats" },
                ],
              },
            },
          ],
        },
      },
    ],
  };
  fh = reduceForwardHistory(fh, snapshotFromRootState(wrappedTabSwitch)!);
  assert.equal(fh.stack.length, 0);
  assert.equal(fh.lastNav?.activeTab, "index");
});

test("the tab fallback cannot consume Back ahead of a pane, sheet or editor", () => {
  const reg = createBackRegistry();
  const seen: string[] = [];
  for (const kind of ["route", "tab", "sheet", "pane"] as const) {
    reg.register(kind, kind, () => { seen.push(kind); reg.unregister(kind); });
  }
  while (reg.hasActive()) reg.dispatch();
  assert.deepEqual(seen, ["pane", "sheet", "route", "tab"]);
});

test("unified back priority closes drawer/pane first, then sheet, then route guard, then pops stack", () => {
  const reg = createBackRegistry();
  const events: string[] = [];

  assert.equal(reg.hasActive(), false);

  reg.register("route-1", "route", () => {
    events.push("route");
    reg.unregister("route-1");
  });
  reg.register("sheet-1", "sheet", () => {
    events.push("sheet");
    reg.unregister("sheet-1");
  });
  reg.register("pane-1", "pane", () => {
    events.push("pane");
    reg.unregister("pane-1");
  });

  assert.equal(reg.hasActive(), true);

  const pop = () => {
    events.push("pop");
    return true;
  };

  // Back 1: closes drawer/pane first.
  assert.equal(reg.dispatch(pop), true);
  // Back 2: closes sheet next.
  assert.equal(reg.dispatch(pop), true);
  // Back 3: runs route handler next.
  assert.equal(reg.dispatch(pop), true);
  // Now empty -> Android predictive back listener detaches!
  assert.equal(reg.hasActive(), false);
  // Back 4: falls through to stack pop.
  assert.equal(reg.dispatch(pop), true);

  assert.deepEqual(events, ["pane", "sheet", "route", "pop"]);

  // A handler returning false declines and falls through to the next lower layer.
  reg.register("route-decline", "route", () => false);
  assert.equal(reg.dispatch(pop), true);
  assert.deepEqual(events, ["pane", "sheet", "route", "pop", "pop"]);
});

test("static audit: Android predictive back, native swipe options, Reduce Motion, and accessibilityEscape are wired", () => {
  const root = join(__dirname, "..");
  const appConfig = readFileSync(join(root, "app.config.ts"), "utf8");
  const layout = readFileSync(join(root, "src/app/_layout.tsx"), "utf8");
  const screen = readFileSync(join(root, "src/ui/Screen.tsx"), "utf8");
  const drawer = readFileSync(join(root, "src/features/home/Drawer.tsx"), "utf8");
  const joinScreen = readFileSync(join(root, "src/features/pair/Join.tsx"), "utf8");
  const coordinator = readFileSync(join(root, "src/features/projects/ProjectCoordinatorPage.tsx"), "utf8");
  const profileFiles = readFileSync(join(root, "src/features/bots/ProfileFiles.tsx"), "utf8");
  const paneSheet = readFileSync(join(root, "src/features/pane/PaneSheet.tsx"), "utf8");
  const workers = readFileSync(join(root, "src/features/chat/workers.tsx"), "utf8");
  const forwardHistory = readFileSync(join(root, "src/state/forwardHistory.ts"), "utf8");

  assert.match(appConfig, /predictiveBackGestureEnabled:\s*true/);
  assert.match(layout, /screenSwipeOptions/);
  assert.match(layout, /useForwardHistoryTracker/);
  assert.match(layout, /useRootBackHandler/);
  assert.match(layout, /<EdgeSwipeHost>/);
  assert.match(layout, /useReducedMotion/);
  assert.match(screen, /onAccessibilityEscape/);
  assert.match(drawer, /useBackLayer\("pane"/);
  assert.match(drawer, /onAccessibilityEscape/);
  assert.match(drawer, /closingRef/);
  assert.match(paneSheet, /edgeStripHitSlop\("leading",\s*rtl\)/);
  // Both ways out of a Duo sheet must respect focus and the route's removal guards.
  const sheet = layout.slice(layout.indexOf("const screenLayout ="), layout.indexOf("<GestureHandlerRootView"));
  assert.match(sheet, /if \(!duoSheets \|\| !isSheet\(props\.route\.name\)\) return screen/);
  assert.match(sheet, /navigation\.isFocused\(\) && navigation\.canGoBack\(\)\) navigation\.goBack\(\)/);
  assert.match(sheet, /<Pressable[^>]+accessibilityLabel="Dismiss sheet"[^>]+onPress=\{close\}/);
  assert.match(sheet, /<SwipeAway close=\{close\}/);
  assert.match(layout, /screenLayout=\{screenLayout\}/);
  assert.match(workers, /<GestureHandlerRootView/);
  assert.match(forwardHistory, /state\.parts\.channels/);
  assert.doesNotMatch(joinScreen, /BackHandler\.addEventListener/);
  assert.match(joinScreen, /useBackLayer\(\s*"route"/);
  assert.match(coordinator, /usePreventRemove/);
  assert.match(profileFiles, /usePreventRemove/);
});
