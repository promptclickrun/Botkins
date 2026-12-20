// Leading-edge (swipe right) read/unread toggle tests for Threads (ChatBoard):
// 1. Permission rules and exact flag values (canChat, view-only, routine, archived, no-access).
// 2. Swipe travel damping, trigger threshold, and gesture constants vs DRAG constants.
// 3. The mounted Threads screen: swipe trigger, short-swipe snap-back, cancelled swipe,
//    iOS left-edge guard, hold-vs-swipe coexistence, disabled rows, and accessibilityActions.
//    The swipe is one pan for the whole list (ChatBoard.tsx): a row says which chat the finger
//    came down on, and only that row wears the sliding style and the mark behind it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { act } from "react";
import { DRAG } from "../src/features/home/drag";
import { readToggleForChat, shouldTriggerSwipe, SWIPE_READ, swipeOffset } from "../src/features/chat/readSwipe";
import { applyParts } from "../src/state/store";
import { makeChat, threadsScreen } from "./threads-screen";

const useAppSettings = (settings: Record<string, unknown>) => applyParts({ settings });

test("readToggleForChat enforces permission, routine, and archived rules", () => {
  // Full chat access toggles both ways.
  assert.deepEqual(readToggleForChat({ unread: true }, { canView: true, canChat: true }), {
    nextUnread: false,
    swipeLabel: "Read",
    actionLabel: "Mark as read",
    menuImage: "envelope.open",
  });
  assert.deepEqual(readToggleForChat({ unread: false }, { canView: true, canChat: true }), {
    nextUnread: true,
    swipeLabel: "Unread",
    actionLabel: "Mark as unread",
    menuImage: "envelope.badge",
  });
  assert.deepEqual(readToggleForChat({}, { canView: false, canChat: true }), {
    nextUnread: true,
    swipeLabel: "Unread",
    actionLabel: "Mark as unread",
    menuImage: "envelope.badge",
  });

  // View-only may only mark an unread chat as read.
  assert.deepEqual(readToggleForChat({ unread: true }, { canView: true, canChat: false }), {
    nextUnread: false,
    swipeLabel: "Read",
    actionLabel: "Mark as read",
    menuImage: "envelope.open",
  });
  assert.equal(readToggleForChat({ unread: false }, { canView: true, canChat: false }), null);
  assert.equal(readToggleForChat({}, { canView: true, canChat: false }), null);

  // No view or chat permission gets no action.
  assert.equal(readToggleForChat({ unread: true }, { canView: false, canChat: false }), null);

  // Archived chats never get the action.
  assert.equal(readToggleForChat({ unread: true, archived: true }, { canView: true, canChat: true }), null);
  assert.equal(readToggleForChat({ unread: false, archived: true }, { canView: true, canChat: true }), null);
  assert.equal(readToggleForChat({ unread: true, archived: true }, { canView: true, canChat: false }), null);

  // Routine chats never get the action, even when unread.
  const routineSchedules = [{ id: "r1", routine: true, when: "daily 9am" }];
  assert.equal(readToggleForChat({ unread: true, schedules: routineSchedules }, { canView: true, canChat: true }), null);
  assert.equal(readToggleForChat({ unread: false, schedules: routineSchedules }, { canView: true, canChat: true }), null);
  assert.equal(readToggleForChat({ unread: true, schedules: routineSchedules }, { canView: true, canChat: false }), null);

  // Ordinary chats with non-routine schedules still toggle normally.
  const reminderSchedules = [{ id: "s1", routine: false, when: "tomorrow" }];
  assert.equal(readToggleForChat({ unread: true, schedules: reminderSchedules }, { canView: true, canChat: true })?.nextUnread, false);
});

test("swipeOffset and shouldTriggerSwipe enforce leading-only damped travel and threshold", () => {
  // Negative / leftward travel never shifts the row (no trailing swipe).
  assert.equal(swipeOffset(-50), 0);
  assert.equal(swipeOffset(0), 0);

  // Travel up to TRIGGER_X tracks 1:1.
  assert.equal(swipeOffset(24), 24);
  assert.equal(swipeOffset(SWIPE_READ.TRIGGER_X), SWIPE_READ.TRIGGER_X);

  // Travel past TRIGGER_X dampens monotonically and never exceeds MAX_X.
  const slightlyPast = swipeOffset(SWIPE_READ.TRIGGER_X + 20);
  const farPast = swipeOffset(SWIPE_READ.TRIGGER_X + 200);
  assert.ok(slightlyPast > SWIPE_READ.TRIGGER_X && slightlyPast < SWIPE_READ.MAX_X);
  assert.ok(farPast > slightlyPast && farPast < SWIPE_READ.MAX_X);

  // Trigger threshold boundary.
  assert.equal(shouldTriggerSwipe(SWIPE_READ.TRIGGER_X - 1), false);
  assert.equal(shouldTriggerSwipe(SWIPE_READ.TRIGGER_X), true);
  assert.equal(shouldTriggerSwipe(SWIPE_READ.TRIGGER_X + 30), true);

  // Gesture geometry invariants relative to hold-then-move drag.
  assert.ok(SWIPE_READ.ACTIVATE_X > DRAG.SWIPE_SLOP, "swipe activates past drag's quick-move fail slop");
  assert.ok(SWIPE_READ.FAIL_LEFT_X < 0, "leftward drag fails immediately");
  assert.ok(SWIPE_READ.FAIL_Y > 0, "vertical drag yields to list scroll");
  assert.ok(SWIPE_READ.EDGE_GUARD > 0, "left screen edge stays free for iOS back-swipe");
});

const WORK = [{ id: "s1", name: "Work" }];

/** A finger comes down at a point (the UI thread hears first, both pans), then the row under it tells the list. */
async function fingerDown(ctx: ReturnType<typeof threadsScreen>, view: Awaited<ReturnType<ReturnType<typeof threadsScreen>["show"]>>, tag: number, title: string | null, x = 80) {
  const { drag, swipe } = ctx.pans();
  drag.onTouchesDown?.({ handlerTag: tag + 1000, allTouches: [{ absoluteX: x, absoluteY: 120 }] });
  swipe.onTouchesDown?.({ handlerTag: tag, allTouches: [{ absoluteX: x, absoluteY: 120 }] });
  if (title) await view.touch(title);
}

/** The whole of a swipe on a chat's row: down, activate, travel, let go. */
async function swipeRow(ctx: ReturnType<typeof threadsScreen>, view: Awaited<ReturnType<ReturnType<typeof threadsScreen>["show"]>>, tag: number, title: string, travel: number, canceled = false) {
  await fingerDown(ctx, view, tag, title);
  const { swipe } = ctx.pans();
  await act(async () => {
    swipe.onActivate?.({ absoluteX: 96, absoluteY: 120 });
    swipe.onUpdate?.({ translationX: travel, absoluteX: 80 + travel, absoluteY: 120 });
    swipe.onDeactivate?.({ translationX: travel, canceled });
    swipe.onFinalize?.();
  });
}

test("Threads leading swipe triggers read/unread toggle, snaps back on short/cancelled swipe, and wires a11y action", async (t) => {
  const unreadChat = makeChat({ id: "c-unread", title: "Unread Thread", unread: true, time: 1_700_000_002_000 });
  const readChat = makeChat({ id: "c-read", title: "Read Thread", unread: false, time: 1_700_000_001_000 });
  const ctx = threadsScreen({ chats: [unreadChat, readChat], sections: WORK });
  const view = await ctx.show();
  t.after(view.unmount);

  // The list has one drag pan and one swipe pan, whatever the number of rows.
  assert.equal(ctx.panConfigs.length, 2);
  const { swipe } = ctx.pans();
  // It takes the touch itself, once JS has said the finger is on a chat it can mark: started by
  // distance alone it could start on the chips above the list before it was told to give up there.
  assert.equal(swipe.manualActivation, true);
  assert.equal(swipe.activeOffsetX, undefined);

  // No row has the mark behind it, or the sliding style, until a finger comes down on it.
  const marks = () => view.root().findAll((one) => one.type === ("Text" as never) && one.props.accessibilityRole !== "header" && (one.props.children === "Read" || one.props.children === "Unread"));
  assert.equal(marks().length, 0);

  // Short swipe below TRIGGER_X does not fire setChatFlags or haptics.
  await swipeRow(ctx, view, 10, "Unread Thread", SWIPE_READ.TRIGGER_X - 10);
  assert.equal(ctx.flagCalls.length, 0);
  assert.equal(ctx.counts.haptics, 0);
  // The touched row, and only it, has the mark: it says what letting go would do.
  assert.deepEqual(marks().map((one) => one.props.children), ["Read"]);

  // Cancelled swipe past TRIGGER_X does not fire setChatFlags.
  await swipeRow(ctx, view, 11, "Unread Thread", SWIPE_READ.TRIGGER_X + 10, true);
  assert.equal(ctx.flagCalls.length, 0);
  assert.equal(ctx.counts.haptics, 1);

  // Full swipe past TRIGGER_X on unread chat marks it read.
  await swipeRow(ctx, view, 12, "Unread Thread", SWIPE_READ.TRIGGER_X + 12);
  assert.deepEqual(ctx.flagCalls, [{ id: "c-unread", flags: { unread: false } }]);
  assert.equal(ctx.counts.haptics, 2);

  // Full swipe past TRIGGER_X on read chat marks it unread; the mark moved to that row.
  await swipeRow(ctx, view, 13, "Read Thread", SWIPE_READ.TRIGGER_X + 4);
  assert.deepEqual(ctx.flagCalls[1], { id: "c-read", flags: { unread: true } });
  assert.deepEqual(marks().map((one) => one.props.children), ["Unread"]);

  // Matching accessibilityActions ("Mark as read" / "Mark as unread") exist on the row and invoke setChatFlags.
  const unreadTap = view.row("Unread Thread");
  const readTap = view.row("Read Thread");
  assert.deepEqual(
    (unreadTap.props.accessibilityActions as { name: string; label: string }[]).find((a) => a.name === "unread"),
    { name: "unread", label: "Mark as read" },
  );
  assert.deepEqual(
    (readTap.props.accessibilityActions as { name: string; label: string }[]).find((a) => a.name === "unread"),
    { name: "unread", label: "Mark as unread" },
  );

  await act(async () => {
    unreadTap.props.onAccessibilityAction({ nativeEvent: { actionName: "unread" } });
    readTap.props.onAccessibilityAction({ nativeEvent: { actionName: "unread" } });
  });
  assert.deepEqual(ctx.flagCalls.slice(2), [
    { id: "c-unread", flags: { unread: false } },
    { id: "c-read", flags: { unread: true } },
  ]);
});

test("Threads swipe yields to iOS left-edge back-swipe and hold-then-move drag, but stays alive once active", async (t) => {
  const origNow = Date.now;
  let now = 10_000;
  Date.now = () => now;
  t.after(() => { Date.now = origNow; });

  const chat = makeChat({ id: "c1", title: "One", unread: true });
  const ctx = threadsScreen({ chats: [chat], sections: WORK });
  const view = await ctx.show();
  t.after(view.unmount);
  const { swipe } = ctx.pans();

  // Touch inside the left edge guard fails both the drag pan (1101) and swipe pan (101) immediately for iOS interactive pop.
  await fingerDown(ctx, view, 101, "One", SWIPE_READ.EDGE_GUARD - 4);
  assert.deepEqual(ctx.failedTags, [1101, 101]);

  // Holding for DRAG.HOLD_MS before the swipe activates fails it so the drag owns the movement.
  now = 20_000;
  await fingerDown(ctx, view, 102, "One");
  now = 20_000 + DRAG.HOLD_MS;
  swipe.onTouchesMove?.({ handlerTag: 102, allTouches: [{ absoluteX: 89, absoluteY: 120 }] });
  assert.deepEqual(ctx.failedTags, [1101, 101, 102]);

  // Once the swipe activates before DRAG.HOLD_MS, holding/dragging past DRAG.HOLD_MS does NOT fail it.
  now = 30_000;
  await fingerDown(ctx, view, 103, "One");
  now = 30_050;
  swipe.onActivate?.({ absoluteX: 96, absoluteY: 120 });
  now = 30_000 + DRAG.HOLD_MS + 250;
  swipe.onTouchesMove?.({ handlerTag: 103, allTouches: [{ absoluteX: 170, absoluteY: 120 }] });
  assert.deepEqual(ctx.failedTags, [1101, 101, 102], "active swipe must not fail after DRAG.HOLD_MS");
  swipe.onFinalize?.();

  // A finger that did not come down on a chat (the title, the search field, a chip) swipes nothing:
  // the pan is never started there, however far and fast it goes sideways (the chips keep their
  // own scrolling), and an activation that slips through does nothing.
  now = 40_000;
  await fingerDown(ctx, view, 104, null);
  now = 40_030;
  swipe.onTouchesMove?.({ handlerTag: 104, allTouches: [{ absoluteX: 80 + SWIPE_READ.ACTIVATE_X + 60, absoluteY: 120 }] });
  assert.deepEqual(ctx.activatedTags, [], "never started");
  assert.deepEqual(ctx.failedTags, [1101, 101, 102]);

  // On a chat it starts once the finger has gone far enough sideways; up, down or left gives up.
  now = 41_000;
  await fingerDown(ctx, view, 106, "One");
  swipe.onTouchesMove?.({ handlerTag: 106, allTouches: [{ absoluteX: 80 + SWIPE_READ.ACTIVATE_X - 2, absoluteY: 120 }] });
  assert.deepEqual(ctx.activatedTags, [], "not yet");
  swipe.onTouchesMove?.({ handlerTag: 106, allTouches: [{ absoluteX: 80 + SWIPE_READ.ACTIVATE_X, absoluteY: 121 }] });
  assert.deepEqual(ctx.activatedTags, [106]);
  now = 42_000;
  await fingerDown(ctx, view, 107, "One");
  swipe.onTouchesMove?.({ handlerTag: 107, allTouches: [{ absoluteX: 84, absoluteY: 120 + SWIPE_READ.FAIL_Y + 1 }] });
  now = 43_000;
  await fingerDown(ctx, view, 108, "One");
  swipe.onTouchesMove?.({ handlerTag: 108, allTouches: [{ absoluteX: 80 + SWIPE_READ.FAIL_LEFT_X - 1, absoluteY: 120 }] });
  assert.deepEqual(ctx.failedTags, [1101, 101, 102, 107, 108], "the page's scroll and a leftward move keep the touch");

  // The row under the finger is said from JS a moment after the touch begins. While the JS thread
  // is busy nothing is decided; the swipe starts as soon as it is known, a little late, not lost.
  now = 44_000;
  const { drag } = ctx.pans();
  drag.onTouchesDown?.({ handlerTag: 1109, allTouches: [{ absoluteX: 80, absoluteY: 120 }] });
  swipe.onTouchesDown?.({ handlerTag: 109, allTouches: [{ absoluteX: 80, absoluteY: 120 }] });
  swipe.onTouchesMove?.({ handlerTag: 109, allTouches: [{ absoluteX: 80 + SWIPE_READ.ACTIVATE_X + 4, absoluteY: 120 }] });
  assert.ok(!ctx.activatedTags.includes(109) && !ctx.failedTags.includes(109), "nothing decided while JS has not answered");
  await view.touch("One");
  swipe.onTouchesMove?.({ handlerTag: 109, allTouches: [{ absoluteX: 80 + SWIPE_READ.ACTIVATE_X + 9, absoluteY: 120 }] });
  assert.ok(ctx.activatedTags.includes(109), "started once the row was known");
  await fingerDown(ctx, view, 105, null);
  await act(async () => {
    swipe.onActivate?.({ absoluteX: 96, absoluteY: 120 });
    swipe.onUpdate?.({ translationX: SWIPE_READ.TRIGGER_X + 20, absoluteX: 200, absoluteY: 120 });
    swipe.onDeactivate?.({ translationX: SWIPE_READ.TRIGGER_X + 20, canceled: false });
    swipe.onFinalize?.();
  });
  assert.equal(ctx.flagCalls.length, 0);
  assert.equal(ctx.counts.haptics, 0);
});

test("Threads disables swipe and a11y unread action for routine, archived, and view-only read chats", async (t) => {
  const origNow = Date.now;
  let now = 10_000;
  Date.now = () => now;
  t.after(() => { Date.now = origNow; });
  const viewUnread = makeChat({ id: "c-view-unread", title: "View Unread", unread: true, time: 1_700_000_004_000 });
  const viewRead = makeChat({ id: "c-view-read", title: "View Read", unread: false, time: 1_700_000_003_000 });
  const routine = makeChat({
    id: "c-routine",
    title: "Morning Routine",
    unread: true,
    schedules: [{ id: "r1", routine: true, when: "daily 8am" }] as never,
    time: 1_700_000_002_000,
  });
  const archived = makeChat({ id: "c-archived", title: "Old Chat", unread: true, archived: true, time: 1_700_000_001_000 });

  const ctx = threadsScreen({ chats: [viewUnread, viewRead, routine, archived], sections: WORK, canView: true, canChat: false });
  const view = await ctx.show();
  t.after(view.unmount);
  // Routine chats are hidden until asked for, and archived ones sit under their row: show both.
  await act(async () => void useAppSettings({ showRoutineChats: true }));
  await act(async () => void view.root().findAll((one) => one.type === ("Tap" as never) && String(one.props.accessibilityLabel).startsWith("Archived, "))[0]!.props.onPress());
  assert.deepEqual(view.titles(), ["View Unread", "View Read", "Morning Routine", "Old Chat"]);
  const { swipe } = ctx.pans();

  // Only the unread non-routine, non-archived chat can be swiped: on the others the pan is never started.
  let tag = 200;
  const swipes = async (title: string) => {
    now += 1000;
    const mine = ++tag;
    await fingerDown(ctx, view, mine, title);
    now += 30;
    swipe.onTouchesMove?.({ handlerTag: mine, allTouches: [{ absoluteX: 80 + SWIPE_READ.ACTIVATE_X, absoluteY: 120 }] });
    return ctx.activatedTags.includes(mine);
  };
  assert.deepEqual([await swipes("View Unread"), await swipes("View Read"), await swipes("Morning Routine"), await swipes("Old Chat")], [true, false, false, false]);

  // Only the view-only unread chat exposes the "unread" accessibilityAction ("Mark as read").
  const action = (title: string) => (view.row(title).props.accessibilityActions as { name: string; label: string }[] | undefined)?.find((a) => a.name === "unread");
  assert.deepEqual(action("View Unread"), { name: "unread", label: "Mark as read" });
  assert.equal(action("View Read"), undefined);
  assert.equal(action("Morning Routine"), undefined);
  assert.equal(action("Old Chat"), undefined);

  // Swiping the view-only unread chat sends unread: false.
  await swipeRow(ctx, view, 301, "View Unread", SWIPE_READ.TRIGGER_X + 5);
  assert.deepEqual(ctx.flagCalls, [{ id: "c-view-unread", flags: { unread: false } }]);
  // A swipe that reaches a row without the action does nothing.
  await swipeRow(ctx, view, 302, "View Read", SWIPE_READ.TRIGGER_X + 5);
  assert.equal(ctx.flagCalls.length, 1);
});
