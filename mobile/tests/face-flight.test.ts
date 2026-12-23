// The handoff between Face Home and a bot's Main chat (src/features/face/FaceFlight.tsx): one
// movement each way, turned round from where it is, and the page always changes.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { act, createElement as el, Fragment, useRef } from "react";
import { create } from "zustand";
import { exitOf, FLIGHT, headerGuess, overlaps, windowOf } from "../src/features/face/flightPath";
import { mount, phoneModule } from "./render-phone";

const page = { x: 0, y: 0, width: 390, height: 844 };
const band = { x: 0, y: 300, width: 390, height: 120 };

test("the other bands leave by the edge the growing one pushes them to", () => {
  assert.deepEqual(exitOf({ x: 0, y: 0, width: 390, height: 300 }, band, page), { x: 0, y: -300 });
  assert.deepEqual(exitOf({ x: 0, y: 420, width: 390, height: 100 }, band, page), { x: 0, y: 424 });
  const cell = { x: 195, y: 300, width: 195, height: 120 };
  assert.deepEqual(exitOf(cell, { ...cell, x: 0 }, page), { x: 195, y: 0 });
  assert.deepEqual(exitOf({ ...cell, x: 0 }, cell, page), { x: -195, y: 0 });
});

test("a list has what shows ready, and one screen each way", () => {
  const cells = Array.from({ length: 100 }, (_, i) => ({ paint: { x: 0, y: i * 80, width: 390, height: 80 } }));
  assert.deepEqual(windowOf(cells, 0, 480), { first: 0, last: 11 });
  assert.deepEqual(windowOf(cells, 4000, 480), { first: 44, last: 61 });
  assert.deepEqual(windowOf([], 0, 480), { first: -1, last: -1 });
});

const bot = { id: "a", name: "Glory" };
const colors = { fill: "#ff9dbd", wash: "#fff4f8", washDark: "#1e1820" };

type Box = [number, number, number, number];
type Layer = { page?: typeof page; safe?: typeof page; fold?: typeof page | null };
async function stage(t: TestContext, moves = true, where: { boxes?: Record<string, Box>; layer?: Layer } = {}) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const motion = create(() => ({ on: moves, chat: false, layer: where.layer ?? {} as Layer }));
  const values: { value: number }[] = [];
  const boxes: Record<string, [number, number, number, number]> = { band: [0, 300, 390, 120], face: [250, 310, 100, 100], header: [165, 55, 60, 60], ...where.boxes };
  const flight = phoneModule("../src/features/face/FaceFlight", {
    "react-native": { StyleSheet: { absoluteFill: {} }, View: "View", useWindowDimensions: () => ({ width: 390, height: 844 }) },
    "react-native-reanimated": {
      __esModule: true, default: { View: "AnimatedView" }, cancelAnimation() {}, interpolateColor: () => "", makeMutable: (value: number) => { const v = { value }; values.push(v); return v; },
      Easing: { bezier: () => 0 }, useAnimatedStyle: () => ({}), withDelay: (_: number, v: number) => v, withTiming: (v: number) => v,
    },
    "@/ui": { BotAvatar: "BotAvatar", FaceCover: ({ children }: { children: never }) => children, useMotion: () => motion((s) => s.on), useOnShow: () => true, useTheme: () => ({ dark: false }) },
  }) as typeof import("../src/features/face/FaceFlight");
  const Home = () => {
    const a = useRef(null), b = useRef(null);
    flight.useFlightBand("a", a, b);
    return el(Fragment, null, el("View", { ref: a, name: "band" }), el("View", { ref: b, name: "face" }));
  };
  const Page = () => el(Fragment, null, el(Home), motion((s) => s.chat) && el(flight.FlightTarget, { bot: bot as never, colors, children: null }), el(flight.FaceFlightLayer, { top: 47, ...motion((s) => s.layer) }));
  /** Answers to layout questions, held back while `late` is a list. */
  let late: (() => void)[] | null = null;
  const nodes = { createNodeMock: ({ props }: { props: { name?: string } }) => ({ measureInWindow: (done: (...b: number[]) => void) => {
    const answer = () => done(...boxes[props.name ?? "header"]!);
    if (late) late.push(answer);
    else answer();
  } }) } as never;
  const screen = await mount(el(Page), nodes);
  t.after(screen.unmount);
  const calls: string[] = [];
  const [x, y, w, h, faceX, faceY, size, , opacity] = values;
  return {
    calls, motion, away: flight.away, settle: flight.settle, openingChat: flight.openingChat,
    flying: () => screen.root.root.findAllByType("BotAvatar" as never).length === 1,
    sheet: () => ({ x: x!.value, y: y!.value, width: w!.value, height: h!.value }),
    face: () => ({ x: faceX!.value, y: faceY!.value, size: size!.value }),
    opacity: () => opacity!.value,
    slow: () => { late = []; },
    answer: () => act(async () => { for (const answer of late ?? []) answer(); late = null; }),
    open: (wait = true) => act(async () => {
      const flown = flight.flyToChat({ bot: bot as never, colors, go: () => { calls.push("chat"); motion.setState({ chat: true }); } });
      if (wait) await flown;
    }),
    home: (wait = true) => act(async () => {
      const flown = flight.flyHome(() => { calls.push("home"); motion.setState({ chat: false }); });
      if (wait) await flown;
    }),
    tick: (ms: number) => act(async () => { t.mock.timers.tick(ms); }),
  };
}

test("a band grows into its chat, the page changes once it is covered, and the face lands on the header", async (t) => {
  const s = await stage(t);
  await s.open();
  assert.equal(s.flying(), true);
  assert.deepEqual(s.sheet(), page);
  assert.deepEqual(s.face(), headerGuess(page, 47));
  assert.equal(s.away.value, 1);
  await s.tick(FLIGHT.covered - 1);
  assert.deepEqual(s.calls, [], "the chat doesn't show around a half-grown band");
  await s.open();
  await s.tick(1);
  assert.deepEqual(s.calls, ["chat"], "a second tap changes nothing");
  await s.tick(40);
  assert.deepEqual(s.face(), { x: 165, y: 55, size: 60 }, "redirected to where the header's face really is");
  await s.tick(FLIGHT.enter);
  await s.tick(FLIGHT.handover);
  assert.equal(s.flying(), false);
  assert.equal(s.opacity(), 0);
  assert.equal(s.away.value, 0, "Home is whole again underneath");
});

test("Home brings the face back to its band", async (t) => {
  const s = await stage(t);
  await act(async () => s.motion.setState({ chat: true }));
  await s.home();
  assert.deepEqual(s.sheet(), band);
  assert.deepEqual(s.face(), { x: 250, y: 310, size: 100 });
  await s.tick(FLIGHT.lift);
  assert.deepEqual(s.calls, ["home"]);
  await s.tick(FLIGHT.home);
  await s.tick(FLIGHT.handover);
  assert.equal(s.flying(), false);
});

test("a second Home press changes nothing, before the flight starts or during it", async (t) => {
  const s = await stage(t);
  await act(async () => s.motion.setState({ chat: true }));
  s.slow();
  await s.home(false);
  await s.home(false);
  await s.answer();
  await s.tick(150);
  assert.deepEqual(s.calls, ["home"]);
  await s.home();
  assert.equal(s.flying(), true, "the picture carries on");
  assert.deepEqual(s.sheet(), band);
  await s.tick(FLIGHT.home - 151);
  assert.equal(s.flying(), true);
  await s.tick(20);
  await s.tick(FLIGHT.handover);
  assert.equal(s.flying(), false);
  assert.deepEqual(s.calls, ["home"], "the page changed once");
  await act(async () => s.motion.setState({ chat: true }));
  await s.home();
  await s.tick(FLIGHT.lift);
  assert.deepEqual(s.calls, ["home", "home"], "and the next visit goes Home again");
});

test("a band is on its way into its chat from the tap until it lands, or until Home turns it round", async (t) => {
  const s = await stage(t);
  assert.equal(s.openingChat(), false);
  s.slow();
  await s.open(false);
  assert.equal(s.openingChat(), true, "while the phone is still measuring");
  await s.open(false);
  await s.answer();
  assert.equal(s.openingChat(), true);
  await s.tick(FLIGHT.covered);
  assert.deepEqual(s.calls, ["chat"], "a second tap while measuring opens nothing more");
  await s.tick(40);
  await s.tick(FLIGHT.enter);
  await s.tick(FLIGHT.handover);
  assert.equal(s.openingChat(), false);
  await s.home();
  assert.equal(s.openingChat(), false);
  await s.tick(FLIGHT.home + 20);
  await s.tick(FLIGHT.handover);
  await s.open();
  assert.equal(s.openingChat(), true);
  await s.home();
  assert.equal(s.openingChat(), false);
});

test("Home pressed halfway turns the flight round, also before the chat has opened", async (t) => {
  const s = await stage(t);
  await s.open();
  await s.tick(100);
  await s.home();
  assert.deepEqual(s.calls, ["home"], "the chat it was going to is not opened");
  assert.equal(s.flying(), true, "one overlay carries on");
  assert.deepEqual(s.sheet(), band);
  await s.tick(FLIGHT.home + 20);
  await s.tick(FLIGHT.handover);
  assert.deepEqual(s.calls, ["home"]);
  assert.equal(s.flying(), false);
});

test("a tap still opens the chat when the flight is stopped before it begins", async (t) => {
  const s = await stage(t);
  s.slow();
  await s.open(false);
  await act(async () => s.settle());
  assert.deepEqual(s.calls, ["chat"]);
  await s.answer();
  assert.deepEqual(s.calls, ["chat"], "and only once");
  assert.equal(s.flying(), false);
});

test("a view that never says where it is doesn't hold up the chat", async (t) => {
  const s = await stage(t);
  s.slow();
  await s.open(false);
  assert.deepEqual(s.calls, []);
  await s.tick(FLIGHT.answer);
  assert.deepEqual(s.calls, ["chat"]);
  assert.equal(s.flying(), false);
});

test("leaving the app ends a flight where it was going, and Reduce Motion has none", async (t) => {
  const s = await stage(t);
  await s.open();
  await s.tick(100);
  await act(async () => s.motion.setState({ on: false }));
  assert.deepEqual(s.calls, ["chat"]);
  assert.equal(s.flying(), false);
  await s.tick(2000);
  assert.deepEqual(s.calls, ["chat"]);
  await s.home();
  assert.deepEqual(s.calls, ["chat", "home"]);
  await s.open();
  assert.deepEqual(s.calls, ["chat", "home", "chat"]);
  assert.equal(s.flying(), false);
});

// iPhone Duo in book, with its rail on the right: the chat is on the left page.
const left = { x: 0, y: 0, width: 465, height: 669 }, crease = { x: 465, y: 0, width: 21, height: 669 };
const folded = { layer: { page: left, safe: left, fold: crease } };

test("beside a fold a band grows over the chat's page only", async (t) => {
  const s = await stage(t, true, { ...folded, boxes: { band: [0, 0, 465, 669], face: [100, 200, 200, 200], header: [202, 51, 60, 60] } });
  await s.open();
  assert.deepEqual(s.sheet(), left);
  assert.equal(s.away.value, 1);
  await s.tick(FLIGHT.covered);
  await s.tick(40);
  await s.tick(FLIGHT.enter);
  await s.tick(FLIGHT.handover);
  assert.deepEqual([s.calls, s.flying()], [["chat"], false]);
  assert.ok(overlaps(left, left) && !overlaps({ x: 486, y: 0, width: 381, height: 669 }, left), "the bands on the other page make no room");
});

test("from the other side of a fold the color and the face fade in where the chat is, and nothing crosses", async (t) => {
  const s = await stage(t, true, { ...folded, boxes: { band: [486, 200, 381, 120], face: [700, 200, 100, 100], header: [202, 51, 60, 60] } });
  const still = () => {
    assert.deepEqual(s.sheet(), left);
    assert.ok(s.face().x + s.face().size <= crease.x);
    assert.equal(s.away.value, 0, "no band moves");
  };
  await s.open();
  still();
  assert.deepEqual(s.face(), headerGuess(left, 47));
  await s.tick(FLIGHT.covered);
  await s.tick(40);
  still();
  await s.tick(FLIGHT.enter);
  await s.tick(FLIGHT.handover);
  assert.deepEqual([s.calls, s.flying()], [["chat"], false]);
  // And back: the color goes where it is, once Home is under it.
  await s.home();
  still();
  await s.tick(FLIGHT.lift);
  assert.deepEqual(s.calls, ["chat", "home"]);
  still();
  await s.tick(40);
  await s.tick(FLIGHT.handover);
  still();
  assert.deepEqual([s.calls, s.flying(), s.openingChat()], [["chat", "home"], false, false]);
});

test("a fold ends a flight where it was going, also when the window keeps its size", async (t) => {
  const s = await stage(t);
  await s.open();
  await s.tick(100);
  await act(async () => s.motion.setState({ layer: folded.layer }));
  assert.deepEqual([s.calls, s.flying(), s.away.value], [["chat"], false, 0]);
});

test("beside a rail the color fills the window and the face lands in the middle of the rest", async (t) => {
  const s = await stage(t, true, { layer: { page, safe: { ...page, width: 306 }, fold: null } });
  await s.open();
  assert.deepEqual(s.sheet(), page);
  assert.equal(s.face().x, 123);
});
