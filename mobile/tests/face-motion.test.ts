// useFaceMotion on the phone (src/ui/faceMotion.tsx): true only while the app is in front, the page
// is on show, the element is inside its scroller, nothing covers it and motion is allowed.
import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement as el, useRef } from "react";
import { create } from "zustand";
import { mount, phoneModule } from "./render-phone";

type Box = [x: number, y: number, w: number, h: number];

function load() {
  const allowed = create(() => ({ on: true }));
  const asked: unknown[][] = [];
  const boxes: Record<string, Box> = { frame: [0, 100, 400, 600] };
  let measured = 0;
  /** The host views' refs, attached when React attaches them. */
  const nodes = {
    createNodeMock: ({ props }: { props: { name?: string } }) => ({
      measureInWindow: (then: (...b: Box) => void) => { measured++; then(...boxes[props.name ?? "frame"]!); },
    }),
  } as never;
  const gates = {
    "./useOnShow": { useOnShow: (enabled: boolean, sheetsCover: boolean) => { asked.push([enabled, sheetsCover]); return allowed((s) => s.on) && enabled; } },
    "@/state/useAppActive": { useAppActive: (enabled: boolean) => enabled },
  };
  const motion = phoneModule("../src/ui/useMotion", {
    ...gates, "./reducedMotion": { useReducedMotion: () => false }, "@/state/prefs": { usePrefs: (pick: (p: object) => unknown) => pick({ avatarAnimations: true }) },
  });
  const ui = phoneModule("../src/ui/faceMotion", { ...gates, "react-native": { View: "View" }, "./useMotion": motion }) as typeof import("../src/ui/faceMotion");
  const on: Record<string, boolean> = {};
  const Face = ({ name, enabled = true }: { name: string; enabled?: boolean }) => {
    const ref = useRef(null);
    on[name] = ui.useFaceMotion(ref, enabled);
    return el("View", { ref, name });
  };
  return { nodes, ui, Face, on, boxes, allowed, asked, measured: () => measured };
}

test("outside a scroller it follows the app, the page and the person's settings", async (t) => {
  const { nodes, Face, on, allowed, asked } = load();
  const screen = await mount(el("Root", null, el(Face, { name: "a" }), el(Face, { name: "off", enabled: false })), nodes);
  t.after(screen.unmount);
  assert.deepEqual(on, { a: true, off: false });
  assert.ok(asked.every(([, sheets]) => sheets === true), "a sheet over the page rests it too");
  await act(async () => allowed.setState({ on: false }));
  assert.equal(on.a, false);
  await act(async () => allowed.setState({ on: true }));
  assert.equal(on.a, true);
});

test("only what is inside the scroller moves, and measuring stops with the scroll", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { nodes, ui, Face, on, boxes, allowed, measured } = load();
  boxes.a = [0, 100, 400, 80];
  boxes.b = [0, 699, 400, 80];
  boxes.c = [0, 700, 400, 80];
  boxes.gone = [0, 0, 0, 0];
  let handlers: import("../src/ui/faceMotion").FaceViewportHandlers;
  const screen = await mount(el(ui.FaceViewport, { children: (given: typeof handlers) => { handlers = given; return ["a", "b", "c", "gone"].map((name) => el(Face, { key: name, name })); } }), nodes);
  t.after(screen.unmount);
  assert.deepEqual(on, { a: true, b: true, c: false, gone: false }, "one point inside counts, touching the edge doesn't");

  const scroll = async (by: number) => {
    for (const name of ["a", "b", "c"]) boxes[name]![1] -= by;
    await act(async () => { for (let i = 0; i < 5; i++) handlers.onScroll(); });
  };
  await scroll(80);
  const before = measured();
  await act(async () => t.mock.timers.tick(100));
  assert.deepEqual(on, { a: false, b: true, c: true, gone: false });
  assert.equal(measured() - before, 5, "five scroll events measure the frame and its four elements once");
  await act(async () => t.mock.timers.tick(10_000));
  assert.equal(measured() - before, 5, "nothing measures at rest");

  // In the background nothing listens, and coming back looks at where things are now.
  await act(async () => allowed.setState({ on: false }));
  assert.deepEqual(on, { a: false, b: false, c: false, gone: false });
  const resting = measured();
  await scroll(-80);
  await act(async () => t.mock.timers.tick(1000));
  assert.equal(measured(), resting);
  await act(async () => allowed.setState({ on: true }));
  assert.deepEqual(on, { a: true, b: true, c: false, gone: false });
});

test("a modal rests everything outside it, and a second modal rests the first", async (t) => {
  const { nodes, ui, Face, on } = load();
  const page = (one: boolean, two: boolean) => el("Root", null,
    el(Face, { name: "page" }),
    el(ui.FaceCover, { on: one, children: el(Face, { name: "one" }) }),
    el(ui.FaceCover, { on: two, children: el(Face, { name: "two" }) }));
  const screen = await mount(page(false, false), nodes);
  assert.equal(on.page, true);
  await act(async () => screen.root.update(page(true, false)));
  assert.deepEqual([on.page, on.one], [false, true]);
  await act(async () => screen.root.update(page(true, true)));
  assert.deepEqual([on.page, on.one, on.two], [false, false, true]);
  await act(async () => screen.root.update(page(false, true)));
  assert.deepEqual([on.page, on.two], [false, true]);
  await act(async () => screen.root.update(page(false, false)));
  assert.equal(on.page, true);
  await act(async () => screen.root.update(page(true, false)));
  await screen.unmount();
});
