// A chat's rows carry no gestures of their own (src/features/chat/FeedTouch.tsx): the list has one
// hold, one double tap and one swipe, and a row only says, when a touch begins on it, what those
// would do there. Near the screen or far from it, a mounted row has no gesture handler, no shared
// value and no animated style; the swipe's style is put on the one row being touched.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { act, createContext, createElement as el, useContext } from "react";
import { GestureStateManager } from "react-native-gesture-handler/src/v3/gestureStateManager";
import * as touchTargets from "../src/ui/touchTargets";
import { mount, phoneModule } from "./render-phone";

function world(manager?: typeof GestureStateManager) {
  const made = { hold: 0, twice: 0, pan: 0, shared: 0, styles: 0 };
  type Press = { onActivate: () => void; enabled: { changes: boolean[] } };
  type Worklet = ((event: unknown) => void) & { __workletHash?: number };
  const config = { hold: {} as Press, twice: {} as Press, pan: {} as Record<string, Worklet> };
  const state = { failed: [] as number[], activated: [] as number[] };
  const gestures = {
    GestureDetector: "GestureDetector",
    GestureStateManager: manager ?? { fail: (tag: number) => void state.failed.push(tag), activate: (tag: number) => void state.activated.push(tag) },
    useLongPressGesture: (options: never) => { made.hold++; config.hold = options; return { handlerTag: 1 }; },
    useTapGesture: (options: never) => { made.twice++; config.twice = options; return { handlerTag: 2 }; },
    usePanGesture: (options: never) => { made.pan++; config.pan = options; return { handlerTag: 3 }; },
    useCompetingGestures: (...all: unknown[]) => ({ all }),
  };
  const reanimated = {
    __esModule: true,
    default: { View: "AnimatedView" },
    useSharedValue: (value: unknown) => {
      made.shared++;
      const changes: unknown[] = [];
      return {
        changes,
        get value() { return value; },
        set value(next) { changes.push(next); value = next; },
      };
    },
    useAnimatedStyle: () => ({ animated: ++made.styles }),
    withSpring: (value: unknown) => value,
  };
  const ui = { haptic: { tap() {}, select() {} }, T: "T", useTheme: () => ({ colors: { muted: "muted" } }) };
  const feed = phoneModule("../src/features/chat/FeedTouch", {
    "react-native": { View: "View", Platform: { OS: "ios" }, useWindowDimensions: () => ({ width: 390, height: 844 }) },
    "react-native-gesture-handler": gestures,
    "react-native-reanimated": reanimated,
    "react-native-worklets": { scheduleOnRN: (fn: (...args: unknown[]) => void, ...args: unknown[]) => fn(...args) },
    "lucide-react-native": { CornerUpLeft: "CornerUpLeft" },
    "@/ui": ui,
    "@/ui/touchTargets": touchTargets,
    "@/ui/Tap": { HOLD_MS: 350 },
  });
  const hold = phoneModule("../src/ui/LinkHold", {
    "expo-clipboard": {}, "expo-router": { router: {} }, "expo-web-browser": {},
    "react-native": { Share: {}, View: "View" },
    "react-native-gesture-handler": gestures,
    "@/features/spaces/logic": {}, "@/state/store": { showToast() {}, useApp: {} },
    "../../link-host/a2ui.mjs": { parseSpaceDeepLink: () => null, resolveAccessibleSpace: () => null },
    "./haptics": ui, "./linkMenu": {}, "./Tap": { HOLD_MS: 350, InHoldMenu: createContext(false) }, "./touchTargets": touchTargets,
  });
  return { made, config, state, ...feed, MessageHold: hold.MessageHold as never, LinkHold: hold.LinkHold };
}

const ROWS = 40;

test("a gap touch cannot send a delayed state change to a chat that left the window", async (t) => {
  // RNGH's JS binding queues the change. On iOS the detector detaches before the handler is dropped,
  // even if navigation keeps the React screen mounted.
  const queued: (() => void)[] = [];
  const detached: number[] = [];
  let attached = true;
  const original = globalThis._setGestureStateAsync;
  t.after(() => { globalThis._setGestureStateAsync = original; });
  globalThis._setGestureStateAsync = (tag) => queued.push(() => { if (!attached) detached.push(tag); });
  const { FeedTouch } = world(GestureStateManager);
  const screen = await mount(el(FeedTouch, null, el("View", { testID: "gap" })));
  const root = screen.root.root.findByProps({ testID: "gap" }).parent!;
  const touchGap = () => {
    const event = { nativeEvent: {} };
    root.props.onTouchStartCapture(event);
    root.props.onTouchStart(event);
  };
  touchGap();
  attached = false;
  for (const deliver of queued.splice(0)) deliver();
  attached = true;
  touchGap();
  attached = false;
  await screen.unmount();
  for (const deliver of queued) deliver();
  assert.deepEqual(detached, [], "manual transitions reached detached handler tags");
});

test("forty mounted message rows have one hold, one double tap and one swipe between them, and no row has a gesture of its own", async (t) => {
  const { made, config, state, FeedTouch, SwipeTarget, TwiceTarget, MessageHold } = world();
  const held: (string | undefined)[][] = Array.from({ length: ROWS }, () => []);
  const twice: number[] = [];
  const replied: number[] = [];
  const rows = Array.from({ length: ROWS }, (_, n) =>
    el(SwipeTarget, { key: n, id: "m" + n, onReply: () => replied.push(n), time: 1_700_000_000_000 + n, format: (time: number) => "at " + time },
      el(MessageHold, { onHold: (link?: string) => held[n].push(link) },
        el(TwiceTarget, { id: "m" + n, onTwice: () => twice.push(n) }, el("Text", { testID: "row" + n }, "message " + n)))));
  const screen = await mount(el(FeedTouch, null, rows));
  t.after(screen.unmount);
  const tree = screen.root.root;

  assert.deepEqual({ hold: made.hold, twice: made.twice, pan: made.pan }, { hold: 1, twice: 1, pan: 1 }, "one of each for the whole list");
  assert.equal(tree.findAllByType("GestureDetector" as never).length, 1, "one detector, around the list");
  assert.ok(made.shared <= 6 && made.styles <= 3, "shared values and animated styles are the list's, not the rows': " + JSON.stringify(made));
  assert.equal(tree.findAll((node) => node.type === ("AnimatedView" as never) && !!node.props.style).length, 0, "no row has an animated style until it is touched");
  assert.equal(tree.findAll((node) => node.type === ("CornerUpLeft" as never)).length, 0, "nor the swipe's marks");

  const root = tree.find((node) => node.type === ("View" as never) && typeof node.props.onTouchStartCapture === "function");
  /** A touch that begins on a row's text: its parts hear of it innermost first, then the list. */
  const touch = async (row: number | null) => {
    const event = { nativeEvent: { timestamp: Math.random() } };
    await act(async () => {
      root.props.onTouchStartCapture(event);
      if (row !== null) {
        let node = tree.find((one) => one.props.testID === "row" + row).parent;
        while (node && node !== root) {
          if (typeof node.type === "string" && typeof node.props.onTouchStart === "function") node.props.onTouchStart(event);
          node = node.parent;
        }
      }
      root.props.onTouchStart(event);
    });
  };

  // A hold on row 7 opens row 7's drawer, and nobody else's.
  await touch(7);
  const presses = [config.hold, config.twice];
  for (const press of presses) assert.deepEqual(press.enabled.changes, [], "a claimed gesture stays enabled");
  config.hold.onActivate();
  assert.deepEqual(held.map((calls) => calls.length), held.map((_, n) => (n === 7 ? 1 : 0)));

  // A touch on no message (a gap, a button): the hold and the double tap give up at once, so a long press on a button still presses.
  await touch(null);
  for (const press of presses) assert.deepEqual(press.enabled.changes, [false, true], "cancel this touch and accept the next one");
  config.hold.onActivate();
  assert.equal(held[7].length, 1, "and nothing opens");

  // Two taps on the same message select its text; a tap on one and then another does not.
  await touch(3);
  await touch(3);
  config.twice.onActivate();
  assert.deepEqual(twice, [3]);
  await touch(3);
  await touch(4);
  config.twice.onActivate();
  assert.deepEqual(twice, [3]);

  // The swipe: its style goes on the row under the finger when the touch begins, and only there.
  // (The UI thread hears a touch begin before JS says what is under the finger.)
  for (const fn of [config.pan.onTouchesDown, config.pan.onTouchesMove]) {
    assert.equal(typeof fn.__workletHash, "number", "manual swipe transitions run in native touch worklets");
  }
  config.pan.onTouchesDown({ handlerTag: 3, allTouches: [{ absoluteX: 120, absoluteY: 400 }] });
  await touch(5);
  const moving = tree.findAll((node) => node.type === ("AnimatedView" as never) && !!node.props.style && !node.props.pointerEvents);
  assert.equal(moving.length, 1);
  assert.equal(moving[0].findAll((node) => node.props.testID === "row5").length, 1, "the touched row moves");
  assert.equal(tree.findAll((node) => node.type === ("CornerUpLeft" as never)).length, 1, "and shows the reply mark");
  config.pan.onTouchesMove({ handlerTag: 3, allTouches: [{ absoluteX: 145, absoluteY: 403 }] });
  assert.deepEqual(state.activated, [3], "a clear sideways move on a message takes the touch");
  config.pan.onUpdate({ translationX: 80, absoluteX: 200 });
  config.pan.onDeactivate({ translationX: 80, absoluteX: 200, canceled: false });
  assert.deepEqual(replied, [5]);
  // Up or down first: the list's scroll has it.
  state.failed.length = 0;
  state.activated.length = 0;
  config.pan.onTouchesDown({ handlerTag: 3, allTouches: [{ absoluteX: 120, absoluteY: 400 }] });
  await touch(6);
  config.pan.onTouchesMove({ handlerTag: 3, allTouches: [{ absoluteX: 124, absoluteY: 415 }] });
  assert.deepEqual([state.activated, state.failed], [[], [3]]);
  // A sideways move where no message is: nothing to swipe.
  state.failed.length = 0;
  config.pan.onTouchesDown({ handlerTag: 3, allTouches: [{ absoluteX: 120, absoluteY: 400 }] });
  await touch(null);
  config.pan.onTouchesMove({ handlerTag: 3, allTouches: [{ absoluteX: 150, absoluteY: 401 }] });
  assert.ok(state.failed.includes(3) && state.activated.length === 0);
  // What the last touch could do is never used for this one. A swipe on a message, then a touch
  // JS has not spoken for yet (its thread is busy): nothing is decided, neither started nor given
  // up, and the swipe starts once JS says it is on a message.
  state.failed.length = 0;
  state.activated.length = 0;
  config.pan.onTouchesDown({ handlerTag: 4, allTouches: [{ absoluteX: 120, absoluteY: 400 }] });
  await touch(5);
  config.pan.onTouchesMove({ handlerTag: 4, allTouches: [{ absoluteX: 150, absoluteY: 401 }] });
  assert.deepEqual(state.activated, [4]);
  config.pan.onTouchesDown({ handlerTag: 5, allTouches: [{ absoluteX: 120, absoluteY: 400 }] });
  config.pan.onTouchesMove({ handlerTag: 5, allTouches: [{ absoluteX: 150, absoluteY: 401 }] });
  assert.deepEqual([state.activated, state.failed], [[4], []], "not known yet: nothing decided");
  await touch(7);
  config.pan.onTouchesMove({ handlerTag: 5, allTouches: [{ absoluteX: 156, absoluteY: 401 }] });
  assert.deepEqual(state.activated, [4, 5], "a little late, not lost");
  state.activated.length = 0;
  // From the screen's left edge (the back swipe) it never starts.
  state.failed.length = 0;
  config.pan.onTouchesDown({ handlerTag: 3, allTouches: [{ absoluteX: 36, absoluteY: 400 }] });
  await touch(6);
  config.pan.onTouchesMove({ handlerTag: 3, allTouches: [{ absoluteX: 66, absoluteY: 401 }] });
  assert.ok(state.failed.includes(3) && state.activated.length === 0);
  assert.equal(made.hold + made.twice + made.pan, 3, "touching rows made no gesture");
});

test("a hold that began on a link gives that link, and outside a chat's list a message still has its own hold", async (t) => {
  const { made, config, FeedTouch, MessageHold, LinkHold } = world();
  let link: { begin: (url: string) => void } | null = null;
  const held: (string | undefined)[] = [];
  const Reader = ({ children }: { children?: never }) => el(LinkHold.Consumer, null, (api: { begin: (url: string) => void } | null) => { link = api; return children ?? null; });
  const screen = await mount(el(FeedTouch, null, el(MessageHold, { onHold: (url?: string) => held.push(url) }, el(Reader, null), el("Text", { testID: "text" }, "words"))));
  t.after(screen.unmount);
  const tree = screen.root.root;
  const root = tree.find((node) => node.type === ("View" as never) && typeof node.props.onTouchStartCapture === "function");
  const event = { nativeEvent: { timestamp: 1 } };
  await act(async () => {
    root.props.onTouchStartCapture(event);
    link!.begin("https://example.com/a");
    tree.find((node) => node.type === ("View" as never) && typeof node.props.onTouchStart === "function" && node !== root).props.onTouchStart(event);
    root.props.onTouchStart(event);
  });
  config.hold.onActivate();
  assert.deepEqual(held, ["https://example.com/a"]);
  assert.deepEqual(config.hold.enabled.changes, [], "the link claimed its hold");
  assert.deepEqual(config.twice.enabled.changes, [false, true], "only the unclaimed double tap yields");

  // No list around it (a card on another screen): the message brings its own hold, as before.
  const alone = world();
  const lone = await mount(el(alone.MessageHold, { onHold: () => {} }, el("Text", null, "words")));
  t.after(lone.unmount);
  assert.equal(alone.made.hold, 1);
  assert.equal(lone.root.root.findAllByType("GestureDetector" as never).length, 1);
  assert.equal(made.hold, 1);
});

test("the message rows' own files attach no gesture", () => {
  const messages = readFileSync(new URL("../src/features/chat/Messages.tsx", import.meta.url), "utf8");
  // The one animated thing left is the ring around a message just jumped to, mounted only for that moment.
  const atRest = messages.replace(/function BubbleHighlightRing[\s\S]*?\n}\n/g, "").replace(/^import .*$/gm, "");
  assert.ok(messages.includes("function BubbleHighlightRing"));
  assert.ok(!/GestureDetector|use(Tap|Pan|LongPress)Gesture|useSharedValue|useAnimatedStyle/.test(atRest), "Messages.tsx makes no gesture, shared value or animated style for a row at rest");
  assert.ok(!/useChatPrefs\(|usePrefs\(|useChat\(/.test(atRest.replace(/function UsageLine[\s\S]*?\n}\n/g, "")), "and a row reads the chat's settings from the list, not from a store of its own");
});

test("in a bot's Main chat a swipe on its words goes to the next bot; code, bubbles and edges keep theirs", async (t) => {
  const { config, state, FeedTouch, SwipeTarget } = world();
  const steps: number[] = [];
  const x = { value: 0 };
  const replied: number[] = [];
  const row = (id: string, turn: boolean) => el(SwipeTarget, { key: id, id, turn, onReply: () => replied.push(1), time: 1, format: String }, el("Text", { testID: id }));
  const list = el(FeedTouch, null, row("reply", true), row("mine", false));
  const screen = await mount(el(touchTargets.BotTurn.Provider, { value: { step: (by) => steps.push(by), x: x as never } }, list));
  t.after(screen.unmount);
  const tree = screen.root.root;
  const claims = (id: string, own = false) => act(async () => {
    const event = { nativeEvent: {} };
    const host = tree.findAll((node) => node.type === ("View" as never) && !!node.props.onTouchStartCapture)[0];
    const at = (y: number, start = 200) => ({ handlerTag: 3, allTouches: [{ absoluteX: start + y, absoluteY: 300 }] });
    config.pan.onTouchesDown(at(0));
    host.props.onTouchStartCapture(event);
    if (own) Code.targets?.claim(event, { own: true });
    let node = tree.findByProps({ testID: id }).parent!;
    while (!node.props.onTouchStart) node = node.parent!;
    node.props.onTouchStart(event);
    host.props.onTouchStart(event);
    config.pan.onTouchesMove(at(-40));
  });
  const Code: { targets: touchTargets.TouchTargetsApi | null } = { targets: null };
  const Spy = () => { Code.targets = useContext(touchTargets.TouchTargets); return null; };
  await act(async () => screen.root.update(el(touchTargets.BotTurn.Provider, { value: { step: (by) => steps.push(by), x: x as never } }, el(FeedTouch, null, row("reply", true), row("mine", false), el(Spy)))));
  const drag = (dx: number) => act(async () => { config.pan.onUpdate({ translationX: dx }); config.pan.onDeactivate({ translationX: dx, velocityX: 0 }); });

  await claims("reply");
  assert.equal(state.activated.length, 1);
  await act(async () => config.pan.onUpdate({ translationX: -80 }));
  assert.equal(x.value, -80, "the face follows the finger");
  await drag(-80);
  await claims("reply");
  await drag(80);
  assert.deepEqual([steps, replied, x.value], [[1, -1], [], 0]);

  state.failed.length = 0;
  await claims("reply", true);
  assert.deepEqual(state.failed.slice(-1), [3], "code and tables scroll sideways themselves");
  await claims("mine");
  await drag(80);
  assert.deepEqual([steps.length, replied.length], [2, 1], "the person's own bubble still replies");
});
